import { afterEach, describe, expect, it } from "vitest";
import { checkClusterConfig, limitFor, loadClusterConfig } from "../src/index.ts";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe("cluster config", () => {
  it("is off by default and has no problems", () => {
    delete process.env.CLUSTER_MODE;
    const c = loadClusterConfig();
    expect(c.enabled).toBe(false);
    expect(c.modelsMaxConcurrent).toBe(1);
    expect(checkClusterConfig(c, { masterKeySet: false, localModels: true })).toEqual([]);
  });

  it("reports each missing requirement of a cluster node", () => {
    process.env.CLUSTER_MODE = "true";
    delete process.env.REDIS_URL;
    const problems = checkClusterConfig(loadClusterConfig(), { masterKeySet: false, localModels: true });
    expect(problems).toHaveLength(3);
    expect(problems.join("\n")).toMatch(/REDIS_URL/);
    expect(problems.join("\n")).toMatch(/BRAIN_MASTER_KEY/);
    expect(problems.join("\n")).toMatch(/LOCAL_MODELS_ENABLED/);
    process.env.REDIS_URL = "redis://10.0.0.5:6379";
    expect(checkClusterConfig(loadClusterConfig(), { masterKeySet: true, localModels: false })).toEqual([]);
  });

  it("reads the limit of each model server", () => {
    process.env.MODELS_MAX_CONCURRENT = "2";
    process.env.MODELS_MAX_CONCURRENT_BY_URL = "http://a:8080/=4, http://b:8081=x,bad";
    const c = loadClusterConfig();
    expect(limitFor(c, "http://a:8080")).toBe(4);
    expect(limitFor(c, "http://a:8080/")).toBe(4);
    expect(limitFor(c, "http://b:8081")).toBe(2);
  });
});
