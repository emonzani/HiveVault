import path from "node:path";
import { createLogger, type ModelsConfig } from "@cb/shared";
import { ModelDispatcher, type ConcurrencyGate } from "./dispatcher.ts";
import { LlamaEndpoint } from "./llama.ts";
import { DoclingEndpoint } from "./docling.ts";
import { MockEndpoint } from "./mock.ts";
import { LocalModelSupervisor } from "./supervisor.ts";

export * from "./types.ts";
export * from "./dispatcher.ts";
export * from "./llama.ts";
export * from "./docling.ts";
export * from "./mock.ts";
export * from "./supervisor.ts";

export interface ModelsRuntime {
  dispatcher: ModelDispatcher;
  supervisors: LocalModelSupervisor[];
  stop(): Promise<void>;
}

const log = createLogger("models");

/** Pool of the small chat models for extraction and short structured answers (M4). */
export const EXTRACT_POOL = "extract";

/**
 * Builds the dispatcher from the configuration (plan §2.4):
 * chat endpoint, local supervised processes, remote endpoints,
 * and mock fallbacks for development. With `gate` (cluster mode) every request also takes a slot
 * of its model server shared by all the nodes.
 */
export function createModelsRuntime(cfg: ModelsConfig, o: { gate?: ConcurrencyGate } = {}): ModelsRuntime {
  const supervisors: LocalModelSupervisor[] = [];
  const dispatcher = new ModelDispatcher({
    // read at every call: the console replaces the supervisors in this list
    onLocalUse: (kind) => supervisors.find((s) => s.spec.kind === kind)?.touch(),
    expected: {
      embed: { model: cfg.embed.modelId, dimensions: cfg.embed.dimensions },
      rerank: { model: cfg.rerank.modelId },
    },
    agingMs: cfg.chat.agingMs,
    offlineMode: cfg.offlineMode,
    ...(o.gate ? { gate: o.gate } : {}),
  }).start();

  const add = (ep: LlamaEndpoint | MockEndpoint | DoclingEndpoint, fallback = false, pool?: string) =>
    void dispatcher.addEndpoint(ep, { fallback, ...(pool ? { pool } : {}) }).catch((e) => log.error("add endpoint", { id: ep.id, error: String(e) }));

  if (cfg.chat.url) {
    add(
      new LlamaEndpoint({
        id: "chat",
        kind: "chat",
        origin: "remote",
        url: cfg.chat.url,
        slots: cfg.chat.parallelism,
        apiKey: cfg.apiKey,
        timeoutMs: cfg.chat.requestTimeoutMs,
        maxTokens: cfg.chat.maxTokens,
        temperature: cfg.chat.temperature,
      }),
    );
  }

  // small chat models for extraction (M4): they serve only the jobs of the pool "extract"
  cfg.chat.extractUrls.forEach((url, i) =>
    add(
      new LlamaEndpoint({
        id: `remote-extract-${i + 1}`,
        kind: "chat",
        origin: "remote",
        url,
        slots: cfg.chat.extractParallelism,
        apiKey: cfg.apiKey,
        timeoutMs: cfg.chat.requestTimeoutMs,
        maxTokens: cfg.chat.maxTokens,
        temperature: cfg.chat.temperature,
      }),
      false,
      EXTRACT_POOL,
    ),
  );

  if (cfg.local.enabled) {
    for (const kind of ["embed", "rerank"] as const) {
      const sup = new LocalModelSupervisor({
        name: `local-${kind}`,
        kind,
        bin: cfg.local.bin,
        model: path.join(cfg.local.modelsDir, kind === "embed" ? cfg.embed.modelId : cfg.rerank.modelId),
        port: kind === "embed" ? cfg.local.embedPort : cfg.local.rerankPort,
        threads: cfg.local.threads,
        schedule: cfg.local.schedule,
        offHours: cfg.local.offHours,
        extraArgs: cfg.local.extraArgs,
      });
      // looked up at every call: the console replaces the supervisors in this list
      const current = () => supervisors.find((s) => s.spec.kind === kind);
      const ep = new LlamaEndpoint({
        id: `local-${kind}`,
        kind,
        origin: "local",
        url: sup.url,
        slots: kind === "embed" ? 4 : 2,
        apiKey: () => current()?.apiKey,
        ready: () => current()?.usable === true,
      });
      supervisors.push(sup);
      add(ep);
      // When the process becomes healthy again, the dispatcher re-reads its identity.
      sup.on("status", (s) => {
        if (s === "running") void dispatcher.recheck(ep.id);
      });
      sup.start();
    }
  }

  cfg.embed.remoteUrls.forEach((url, i) =>
    add(new LlamaEndpoint({ id: `remote-embed-${i + 1}`, kind: "embed", origin: "remote", url, slots: 4, apiKey: cfg.apiKey })),
  );
  cfg.rerank.remoteUrls.forEach((url, i) =>
    add(new LlamaEndpoint({ id: `remote-rerank-${i + 1}`, kind: "rerank", origin: "remote", url, slots: 2, apiKey: cfg.apiKey })),
  );

  cfg.ocr.remoteUrls.forEach((url, i) =>
    add(new LlamaEndpoint({ id: `remote-ocr-${i + 1}`, kind: "ocr", origin: "remote", url, slots: 1, apiKey: cfg.apiKey, timeoutMs: cfg.chat.requestTimeoutMs, ocrPrompt: cfg.ocr.prompt })),
  );

  cfg.ocr.doclingUrls.forEach((url, i) =>
    add(
      new DoclingEndpoint({
        id: `remote-docling-${i + 1}`,
        url,
        timeoutMs: cfg.chat.requestTimeoutMs,
        tableMode: cfg.ocr.doclingTableMode,
        ...(cfg.ocr.doclingApiKey ? { apiKey: cfg.ocr.doclingApiKey } : {}),
        ...(cfg.ocr.doclingLang.length ? { ocrLang: cfg.ocr.doclingLang } : {}),
      }),
    ),
  );

  if (cfg.offlineMode === "mock") {
    add(new MockEndpoint({ kind: "chat", id: "mock-chat" }), true);
    add(new MockEndpoint({ kind: "embed", id: "mock-embed", dimensions: cfg.embed.dimensions }), true);
    add(new MockEndpoint({ kind: "rerank", id: "mock-rerank" }), true);
  }

  return {
    dispatcher,
    supervisors,
    async stop() {
      dispatcher.stop();
      await Promise.all(supervisors.map((s) => s.stop()));
    },
  };
}
