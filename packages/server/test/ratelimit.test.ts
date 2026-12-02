import { describe, expect, it } from "vitest";
import { RateLimiter } from "../src/http.ts";

describe("RateLimiter", () => {
  it("limits per key on one node", async () => {
    const l = new RateLimiter();
    expect((await l.check("k", 2)).ok).toBe(true);
    expect((await l.check("k", 2)).ok).toBe(true);
    const third = await l.check("k", 2);
    expect(third.ok).toBe(false);
    expect(third.retryAfterS).toBeGreaterThan(0);
    expect((await l.check("other", 2)).ok).toBe(true);
  });

  it("uses the shared count of the cluster", async () => {
    const counts = new Map<string, number>();
    const shared = { hit: async (k: string) => counts.set(k, (counts.get(k) ?? 0) + 1).get(k)! };
    const a = new RateLimiter(shared);
    const b = new RateLimiter(shared);
    expect((await a.check("k", 2)).ok).toBe(true);
    expect((await b.check("k", 2)).ok).toBe(true);
    expect((await a.check("k", 2)).ok).toBe(false);
  });

  it("counts on this node when the shared counter fails (Redis down)", async () => {
    const l = new RateLimiter({ hit: async () => Promise.reject(new Error("connection is closed")) });
    expect((await l.check("k", 1)).ok).toBe(true);
    expect((await l.check("k", 1)).ok).toBe(false);
  });

  it("after a failure it counts on this node for a while, without asking the shared counter", async () => {
    let calls = 0;
    const l = new RateLimiter({ hit: async () => (calls++, Promise.reject(new Error("command timed out"))) }, { retryAfterMs: 100 });
    await l.check("k", 10);
    await l.check("k", 10);
    await l.check("k", 10);
    expect(calls).toBe(1); // a stalled Redis costs one timeout, not one per request
    await new Promise((r) => setTimeout(r, 150));
    await l.check("k", 10);
    expect(calls).toBe(2);
  });
});
