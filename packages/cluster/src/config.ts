/**
 * Cluster mode (docs/guides/cluster.md): several nodes share one database, one Redis and one
 * S3-compatible store. Without CLUSTER_MODE a node works alone, as on a single server.
 */
import { boolEnv, numEnv, strEnv } from "@cb/shared";

export interface ClusterConfig {
  /** CLUSTER_MODE: the node is one of many. It then needs Redis and BRAIN_MASTER_KEY. */
  enabled: boolean;
  /** REDIS_URL: shared rate limit and model slots. Empty: per-process state. */
  redisUrl: string;
  /** MODELS_MAX_CONCURRENT: requests at once to one model server, for the whole cluster. */
  modelsMaxConcurrent: number;
  /** MODELS_MAX_CONCURRENT_BY_URL: `url=n,url=n`, a limit for a given server. */
  modelsMaxConcurrentByUrl: Record<string, number>;
}

/** URL of a model server as a key: no trailing slash. */
export const serverKey = (url: string): string => url.trim().replace(/\/+$/, "");

export function loadClusterConfig(): ClusterConfig {
  const byUrl: Record<string, number> = {};
  for (const entry of strEnv("MODELS_MAX_CONCURRENT_BY_URL").split(",")) {
    const i = entry.lastIndexOf("=");
    if (i <= 0) continue;
    const n = Number.parseInt(entry.slice(i + 1), 10);
    if (Number.isFinite(n) && n >= 1) byUrl[serverKey(entry.slice(0, i))] = n;
  }
  return {
    enabled: boolEnv("CLUSTER_MODE", false),
    redisUrl: strEnv("REDIS_URL"),
    modelsMaxConcurrent: numEnv("MODELS_MAX_CONCURRENT", 1, { min: 1 }),
    modelsMaxConcurrentByUrl: byUrl,
  };
}

/** Limit of one model server: its own entry, else MODELS_MAX_CONCURRENT. */
export function limitFor(c: ClusterConfig, url: string): number {
  return c.modelsMaxConcurrentByUrl[serverKey(url)] ?? c.modelsMaxConcurrent;
}

/**
 * Problems that stop a cluster node before it connects to anything. Every node of a cluster
 * must read the same documents (one master key), share counters and model slots (Redis) and
 * use the model servers only over HTTP (a node does not start llama-server processes).
 */
export function checkClusterConfig(c: ClusterConfig, o: { masterKeySet: boolean; localModels: boolean }): string[] {
  if (!c.enabled) return [];
  const problems: string[] = [];
  if (!c.redisUrl) problems.push("CLUSTER_MODE=true needs REDIS_URL (shared rate limit and model slots)");
  if (!o.masterKeySet) problems.push("CLUSTER_MODE=true needs BRAIN_MASTER_KEY, the same on every node (a key file in DATA_DIR is per node)");
  if (o.localModels) problems.push("CLUSTER_MODE=true does not start local models: set LOCAL_MODELS_ENABLED=false and give the model servers as URLs");
  return problems;
}
