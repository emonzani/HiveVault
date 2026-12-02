// Needs a Redis server: REDIS_TEST_URL=redis://127.0.0.1:6379 (skipped without it).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectRedis, RedisRateCounter, RedisSemaphore, type Redis } from "../src/index.ts";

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

  it("counts requests of one window across clients", async () => {
    const a = new RedisRateCounter(redis);
    const b = new RedisRateCounter(redis);
    const k = `t-${Math.random()}`;
    expect(await a.hit(k, 60)).toBe(1);
    expect(await b.hit(k, 60)).toBe(2);
  });
});
