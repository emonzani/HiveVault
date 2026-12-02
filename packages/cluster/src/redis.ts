import { Redis } from "ioredis";

export type { Redis };

/**
 * Connects to Redis and waits for the first connection: a cluster node does not start without it.
 * Commands fail at once while the connection is down (no offline queue), so callers can fall back
 * instead of waiting. The client reconnects by itself.
 */
export async function connectRedis(url: string): Promise<Redis> {
  const redis = new Redis(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
    retryStrategy: (n) => Math.min(n * 200, 2_000),
  });
  // errors are reported by the commands that fail; without a listener ioredis prints them
  redis.on("error", () => {});
  try {
    await redis.connect();
  } catch (e) {
    redis.disconnect();
    throw new Error(`Redis at REDIS_URL does not answer: ${(e as Error).message}`);
  }
  return redis;
}
