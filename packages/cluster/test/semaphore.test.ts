// Needs a Redis server: REDIS_TEST_URL=redis://127.0.0.1:6379 (skipped without it).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACQUIRE_SCRIPT, connectRedis, RedisRateCounter, RedisSemaphore, type Redis } from "../src/index.ts";

const url = process.env.REDIS_TEST_URL;
const d = url ? describe : describe.skip;
if (!url) console.warn("[cluster] REDIS_TEST_URL is not set: Redis tests skipped");

d("Redis semaphore and rate counter", () => {
  let redis: Redis;
  const key = () => `http://test-${Math.random().toString(36).slice(2)}:8080`;
  beforeAll(async () => {
    redis = await connectRedis(url!);
  });
  afterAll(() => redis?.disconnect());

  it("never gives more slots than the limit; a release lets the next caller in", async () => {
    const sem = new RedisSemaphore(redis, { limit: () => 2, ttlMs: 5_000 });
    const k = key();
    const a = await sem.acquire(k);
    const b = await sem.acquire(k);
    let third = false;
    const p = sem.acquire(k).then((r) => {
      third = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(third).toBe(false);
    a();
    const c = await p;
    expect(third).toBe(true);
    b();
    c();
  });

  it("frees the slot of a crashed holder after the lease time", async () => {
    const sem = new RedisSemaphore(redis, { limit: () => 1, ttlMs: 400 });
    const k = key();
    // a crashed node: a lease that nobody renews
    const set = `cb:sem:${(await import("node:crypto")).createHash("sha1").update(k).digest("hex")}`;
    const t = (await redis.time()).map(Number);
    await redis.zadd(set, t[0]! * 1000 + Math.floor(t[1]! / 1000) + 400, "crashed");
    const t0 = Date.now();
    const release = await sem.acquire(k);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    release();
  });

  it("a cancelled wait stops at once and holds no slot", async () => {
    const sem = new RedisSemaphore(redis, { limit: () => 1, ttlMs: 5_000 });
    const k = key();
    const held = await sem.acquire(k);
    const ac = new AbortController();
    const waiting = sem.acquire(k, ac.signal);
    setTimeout(() => ac.abort(new Error("cancelled")), 100);
    await expect(waiting).rejects.toThrow("cancelled");
    held();
    const again = await sem.acquire(k);
    again();
  });

  it("a retry of the same lease after a lost reply gets its slot, not a wait behind itself", async () => {
    const set = `cb:sem:test-${Math.random().toString(36).slice(2)}`;
    // the first attempt added the lease, but its reply did not arrive: the caller tries again
    expect(await redis.eval(ACQUIRE_SCRIPT, 1, set, "lease-1", "1", "5000")).toBe(1);
    expect(await redis.eval(ACQUIRE_SCRIPT, 1, set, "lease-1", "1", "5000")).toBe(1);
    expect(await redis.eval(ACQUIRE_SCRIPT, 1, set, "lease-2", "1", "5000")).toBe(0);
    expect(await redis.zcard(set)).toBe(1);
    await redis.del(set);
  });

  // a stalled Redis (network partition, overload) answers nothing: CLIENT PAUSE simulates it
  const stall = async (ms: number) => {
    const admin = await connectRedis(url!);
    await admin.call("CLIENT", "PAUSE", String(ms), "ALL");
    admin.disconnect();
  };

  it("a cancelled wait stops while Redis stalls and leaves no lease behind", async () => {
    const sem = new RedisSemaphore(redis, { limit: () => 1, ttlMs: 5_000 });
    const k = key();
    const set = `cb:sem:${(await import("node:crypto")).createHash("sha1").update(k).digest("hex")}`;
    await stall(1500);
    const t0 = Date.now();
    await expect(sem.acquire(k, AbortSignal.timeout(300))).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1000);
    await new Promise((r) => setTimeout(r, 1700)); // the stalled ACQUIRE runs when the pause ends
    expect(await redis.zcard(set)).toBe(0);
  });

  it("the rate counter fails within the command timeout while Redis stalls", async () => {
    await stall(3000);
    const t0 = Date.now();
    await expect(new RedisRateCounter(redis).hit(`t-${Math.random()}`, 60)).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(2500);
    await new Promise((r) => setTimeout(r, 2200));
  });

  it("counts requests of one window across clients", async () => {
    const a = new RedisRateCounter(redis);
    const b = new RedisRateCounter(redis);
    const k = `t-${Math.random()}`;
    expect(await a.hit(k, 60)).toBe(1);
    expect(await b.hit(k, 60)).toBe(2);
  });
});
