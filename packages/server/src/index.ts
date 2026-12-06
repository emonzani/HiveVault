// HiveVault server entry point: `npm start`.
import "../../db/src/env.ts";
import { mkdirSync } from "node:fs";
import { createLogger } from "@cb/shared";
import { buildApp } from "./app.ts";
import { loadServerConfig } from "./config.ts";
import { createServices } from "./services.ts";

const log = createLogger("server");
const cfg = loadServerConfig();
mkdirSync(cfg.dataDir, { recursive: true });
const services = await createServices(cfg, { workers: true });
const app = await buildApp({
  ...services,
  secureCookies: !!cfg.tls || cfg.publicUrl.startsWith("https://"),
  rateLimitPerMin: cfg.rateLimitPerMin,
  loginRateLimitPerMin: cfg.loginRateLimitPerMin,
  ...(services.sharedRateCounter ? { rateCounter: services.sharedRateCounter } : {}),
  trustProxy: cfg.trustProxy,
  https: cfg.tls,
  uploadMaxBytes: cfg.uploadMaxBytes,
  imports: services.imports,
  connectors: services.connectors,
  webDir: cfg.webDir || null,
  mcp: { pages: services.pages, dispatcher: services.models.dispatcher },
  ...(cfg.bots.mattermost.url && cfg.bots.mattermost.tokens.length ? { bots: { publicUrl: cfg.publicUrl, mattermost: cfg.bots.mattermost } } : {}),
  hive: { curator: services.curator, pages: services.pages, engine: services.engine, dream: services.dream, dreamWindow: cfg.dream.window, reembed: services.reembed, embedModel: services.embedModel },
  ops: {
    metrics: services.metrics,
    engine: services.engine,
    pages: services.pages,
    models: services.modelsAdmin,
    settings: services.settings,
    dataDir: cfg.dataDir,
    blobs: services.blobs,
    metricsToken: cfg.metricsToken,
  },
});

await app.listen({ host: cfg.host, port: cfg.port });
log.info("listening", { url: `${cfg.tls ? "https" : "http"}://${cfg.host}:${cfg.port}`, publicUrl: cfg.publicUrl, rpId: cfg.rpId });
if ((await services.auth.principals.countAdmins()) === 0) {
  log.warn("no administrator yet: run `npm run cb -- admin create <username>`");
}
// blob names of older releases become keyed names (one way). In the background after the
// server listens: the health check of a deploy does not wait for a large store.
services.fsBlobs?.migrateNames().catch((e: NodeJS.ErrnoException) => log.error("blob name migration stopped", { errorCode: e?.code ?? "unknown" }));

// Each step of the stop is logged with its time. A stop that does not end in time logs the step
// still running and the handles that keep the process alive, then exits: systemd would wait
// 90 s and kill the process without a word.
const STOP_DEADLINE_MS = 20_000;
let stopping = false;
let current = "";
const step = async (name: string, f: () => unknown): Promise<void> => {
  current = name;
  const t = Date.now();
  await f();
  log.info("stopped", { step: name, ms: Date.now() - t });
};
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    log.info("stopping", { signal: sig });
    setTimeout(() => {
      const handles: Record<string, number> = {};
      for (const h of process.getActiveResourcesInfo()) handles[h] = (handles[h] ?? 0) + 1;
      log.error("stop timed out", { step: current, afterMs: STOP_DEADLINE_MS, handles });
      process.exit(1);
    }, STOP_DEADLINE_MS).unref();
    try {
      await step("http", () => app.close());
      await services.stop(step);
    } catch (e) {
      log.error("stop failed", { step: current, error: String((e as Error)?.message ?? e) });
      process.exit(1);
    }
    process.exit(0);
  });
}
