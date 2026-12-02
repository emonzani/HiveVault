import { createHash, randomBytes } from "node:crypto";
import type { Redis } from "ioredis";
import { createLogger } from "@cb/shared";

const log = createLogger("cluster.semaphore");

/**
 * Takes a free slot (score = expiry in ms, Redis clock): expired leases of crashed nodes are
 * removed first. Returns 1 when the lease was added, 0 when every slot is taken. A lease that
 * already exists is this caller's own: an earlier attempt added it and its reply was lost, so it
 * counts as taken (else the caller would wait behind its own lease until it expires).
 */
export const ACQUIRE_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local ttl = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZSCORE', KEYS[1], ARGV[1]) or redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[2]) then
  redis.call('ZADD', KEYS[1], now + ttl, ARGV[1])
  redis.call('PEXPIRE', KEYS[1], ttl * 2)
  return 1
end
return 0`;

/** Extends a lease that still exists. Returns 0 when it expired (another node may hold the slot). */
const RENEW = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local ttl = tonumber(ARGV[2])
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then
  redis.call('ZADD', KEYS[1], now + ttl, ARGV[1])
  redis.call('PEXPIRE', KEYS[1], ttl * 2)
  return 1
end
return 0`;

export interface SemaphoreOptions {
  /** Slots of a key (the URL of a model server). */
  limit: (key: string) => number;
  /** A lease not renewed for this long is free again (crashed node). */
  ttlMs?: number;
  /** Longest pause between two attempts while every slot is taken. */
  maxWaitStepMs?: number;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Rejects when `signal` aborts, without waiting for `p` (a Redis reply that may never come). */
const abortable = <T>(p: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) return p;
  p.catch(() => {}); // a late failure after the abort is not unhandled
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
};

/**
 * Counting semaphore on Redis, one per model server, shared by every node of the cluster
 * (`ConcurrencyGate` of the model dispatcher). A held slot is a lease: a heartbeat renews it,
 * so a node that crashes frees its slots after `ttlMs`. While Redis does not answer the caller
 * keeps waiting (the limit of a model server is never exceeded); a cancelled call stops at once.
 */
export class RedisSemaphore {
  private readonly ttlMs: number;
  private readonly maxStep: number;
  private lastWarn = 0;

  constructor(
    private readonly redis: Redis,
    private readonly o: SemaphoreOptions,
  ) {
    this.ttlMs = o.ttlMs ?? 30_000;
    this.maxStep = o.maxWaitStepMs ?? 500;
  }

  private setKey(key: string): string {
    return `cb:sem:${createHash("sha1").update(key).digest("hex")}`;
  }

  async acquire(key: string, signal?: AbortSignal): Promise<() => void> {
    const set = this.setKey(key);
    // one id for every attempt: a retry after a lost reply finds its own lease (ACQUIRE_SCRIPT)
    const id = `${process.pid}:${randomBytes(8).toString("hex")}`;
    let step = 25;
    try {
      for (;;) {
        if (signal?.aborted) throw signal.reason;
        try {
          const ok = await abortable(this.redis.eval(ACQUIRE_SCRIPT, 1, set, id, String(Math.max(1, this.o.limit(key))), String(this.ttlMs)), signal);
          if (ok === 1) return this.lease(set, id, key);
        } catch (e) {
          if (signal?.aborted) throw signal.reason;
          if (Date.now() - this.lastWarn > 60_000) {
            this.lastWarn = Date.now();
            log.warn("model slot: Redis does not answer, waiting", { error: String((e as Error).message ?? e) });
          }
        }
        await sleep(step + Math.floor(Math.random() * step), signal);
        step = Math.min(step * 2, this.maxStep);
      }
    } catch (e) {
      // an attempt without a reply may still add the lease: remove it, or the slot stays taken
      // until the lease expires. Redis runs the commands of one connection in order, so this
      // ZREM comes after that attempt.
      this.redis.zrem(set, id).catch(() => {});
      throw e;
    }
  }

  private lease(set: string, id: string, key: string): () => void {
    const timer = setInterval(() => {
      this.redis
        .eval(RENEW, 1, set, id, String(this.ttlMs))
        .then((ok) => {
          if (ok !== 1) log.warn("model slot lease expired while in use", { server: key });
        })
        .catch(() => {
          /* Redis down: the next beat tries again, or the lease expires */
        });
    }, Math.max(10, Math.floor(this.ttlMs / 3)));
    timer.unref?.();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      clearInterval(timer);
      // a failed release is not lost: the lease expires after ttlMs
      this.redis.zrem(set, id).catch(() => {});
    };
  }
}
