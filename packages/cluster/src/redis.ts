import { Redis } from "ioredis";

export type { Redis };

/**
 * Connects to Redis and waits for the first connection: a cluster node does not start without it.
 * Commands fail at once while the connection is down (no offline queue), and after
 * `commandTimeout` when Redis stalls (network partition, overload): every request of the node
 * waits for the rate counter, so callers must be able to fall back quickly. No blocking command
 * (BLPOP, SUBSCRIBE) may use this client. The client reconnects by itself.
 */
export async function connectRedis(url: string): Promise<Redis> {
  const redis = new Redis(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
    commandTimeout: 1_000,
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
