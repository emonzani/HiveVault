import { describe, expect, it } from "vitest";
import { LlamaEndpoint, MockEndpoint, ModelDispatcher, MOCK_EMBED_MODEL, type ModelsRuntime } from "@cb/models";
import { loadModelsConfig } from "@cb/shared";
import { ModelsAdmin } from "../src/ops/models.ts";
import type { RemoteEndpointSetting, Settings } from "../src/ops/settings.ts";

// Another node of the cluster: its console did not make the change, it only reads the stored
// settings (reloaded by the cb_settings notification) and must bring its dispatcher in line.
const ENV_RERANK = "http://192.168.250.240:9";

async function node() {
  const dispatcher = new ModelDispatcher({ expected: { embed: { model: MOCK_EMBED_MODEL, dimensions: 16 } } });
  await dispatcher.addEndpoint(new MockEndpoint({ kind: "embed", dimensions: 16 }), { fallback: true });
  await dispatcher.addEndpoint(new LlamaEndpoint({ id: "remote-rerank-1", kind: "rerank", origin: "remote", url: ENV_RERANK, timeoutMs: 200 })).catch(() => {});
  const stored: { "models.remote": RemoteEndpointSetting[]; "models.overrides": Record<string, string>; "models.local": unknown } = {
    "models.remote": [],
    "models.overrides": {},
    "models.local": { threads: 4, schedule: "always", offHours: "" },
  };
  const settings = { get: (k: keyof typeof stored) => stored[k] } as unknown as Settings;
  const cfg = { ...loadModelsConfig(), rerank: { ...loadModelsConfig().rerank, remoteUrls: [ENV_RERANK] } };
  const runtime: ModelsRuntime = { dispatcher, supervisors: [], stop: async () => {} };
  const admin = new ModelsAdmin(runtime, settings, null, undefined, cfg, ["192.168.250.241", "192.168.250.242", "192.168.250.243"]);
  const url = (id: string) => dispatcher.snapshot().endpoints.find((e) => e.id === id)?.url;
  return { dispatcher, stored, admin, url };
}

describe("ModelsAdmin.sync", () => {
  it("applies endpoints added, moved and removed on another node, and .env overrides", async () => {
    const n = await node();
    try {
      n.stored["models.remote"] = [{ id: "console-embed-1-ab", kind: "embed", url: "http://192.168.250.241:9" }];
      n.stored["models.overrides"] = { "remote-rerank-1": "http://192.168.250.242:9" };
      await n.admin.sync();
      expect(n.url("console-embed-1-ab")).toBe("http://192.168.250.241:9");
      expect(n.url("remote-rerank-1")).toBe("http://192.168.250.242:9");

      n.stored["models.remote"] = [{ id: "console-embed-1-ab", kind: "embed", url: "http://192.168.250.243:9" }];
      await n.admin.sync();
      expect(n.url("console-embed-1-ab")).toBe("http://192.168.250.243:9");

      // stored before the list of .env changed: not used any more
      n.stored["models.remote"] = [{ id: "console-embed-1-ab", kind: "embed", url: "http://192.168.250.249:9" }];
      n.stored["models.overrides"] = { "remote-rerank-1": "http://192.168.250.249:9" };
      await n.admin.sync();
      expect(n.url("console-embed-1-ab")).toBeUndefined();
      expect(n.url("remote-rerank-1")).toBe(ENV_RERANK);

      n.stored["models.remote"] = [];
      n.stored["models.overrides"] = {};
      await n.admin.sync();
      expect(n.url("console-embed-1-ab")).toBeUndefined();
      expect(n.url("remote-rerank-1")).toBe(ENV_RERANK);
      expect(n.url("mock-embed")).toBeDefined(); // not a remote endpoint: left alone
    } finally {
      n.dispatcher.stop();
    }
  });

  it("changes nothing when the dispatcher already matches the settings", async () => {
    const n = await node();
    try {
      n.stored["models.overrides"] = { "remote-rerank-1": "http://192.168.250.242:9" };
      await n.admin.sync();
      const before = n.dispatcher.snapshot().endpoints.find((e) => e.id === "remote-rerank-1");
      await n.admin.sync();
      const after = n.dispatcher.snapshot().endpoints.find((e) => e.id === "remote-rerank-1");
      expect(after?.requests).toBe(before?.requests);
      expect(n.url("remote-rerank-1")).toBe("http://192.168.250.242:9");
    } finally {
      n.dispatcher.stop();
    }
  });
});
