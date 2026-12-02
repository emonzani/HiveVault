import type { Redis } from "ioredis";

/** Counter of requests in fixed windows, shared by the nodes of a cluster. */
export interface RateCounter {
  /** Counts one request for `key` in the current window and returns the count after it. */
  hit(key: string, windowS: number): Promise<number>;
}

/** RateCounter on Redis: one key per window, removed by Redis when the window ends. */
export class RedisRateCounter implements RateCounter {
  constructor(private readonly redis: Redis) {}

  async hit(key: string, windowS: number): Promise<number> {
    const window = Math.floor(Date.now() / (windowS * 1000));
    const k = `cb:rl:${key}:${window}`;
    const r = await this.redis.multi().incr(k).expire(k, windowS + 5).exec();
    const [err, n] = r?.[0] ?? [new Error("rate counter: empty reply"), 0];
    if (err) throw err;
    return Number(n);
  }
}
