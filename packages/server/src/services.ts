import { readFileSync } from "node:fs";
import path from "node:path";
import { AuthService, SecretBox } from "@cb/auth";
import { createS3Client, FsBlobStore, loadBlobConfig, loadMasterKey, S3BlobStore, type BlobStore } from "@cb/blobs";
import { checkClusterConfig, connectRedis, limitFor, loadClusterConfig, RedisRateCounter, RedisSemaphore, serverKey, type RateCounter, type Redis } from "@cb/cluster";
import { defineReembedVaultTask, EmbeddingIndexer, PageStore, SearchEngine, VaultStore, type ReembedVaultTask } from "@cb/brain";
import { createDb, migrate, type Sql } from "@cb/db";
import { Curator, defineDreamScheduler, defineDreamTask, defineLinkTask, type DreamTask } from "@cb/hive";
import { Compiler, ConnectorService, defineConnectorTask, defineIdleCompileTask, defineImportTask, defineIngestTask, ImportService, IngestService, SourceStore, type IngestTask } from "@cb/ingest";
import { MetricsService } from "@cb/metrics";
import { createModelsRuntime, EXTRACT_POOL, type ModelsRuntime } from "@cb/models";
import { PARSER_VERSIONS, ParserPool } from "@cb/parsers";
import { createLogger, databaseUrl, EgressGuard, loadModelsConfig, metrics as registry, setInternalNetworks } from "@cb/shared";
import { TaskEngine } from "@cb/tasks";
import type { ServerConfig } from "./config.ts";
import { defineDigestTask, smtpMailer, type Mailer } from "./digest.ts";
import { registerCollectors } from "./ops/collectors.ts";
import { PinnedQuestions } from "./pinned.ts";
import { ModelsAdmin } from "./ops/models.ts";
import { Settings } from "./ops/settings.ts";

export interface Services {
  sql: Sql;
  auth: AuthService;
  vaults: VaultStore;
  search: SearchEngine;
  models: ModelsRuntime;
  ingest: IngestService;
  ingestTask: IngestTask;
  /** The compiler of the ingest pipeline (benchmarks call it directly). */
  compiler: Compiler;
  imports: ImportService;
  connectors: ConnectorService;
  engine: TaskEngine;
  egress: EgressGuard;
  curator: Curator;
  pages: PageStore;
  /** The raw store (L0): DATA_DIR/blobs, or S3 (BLOB_STORE=s3). The server renames the older names of the file store after it starts. */
  blobs: BlobStore;
  /** The file store when it is the raw store (null with S3). */
  fsBlobs: FsBlobStore | null;
  /** Request counter shared by the nodes (Redis); null without REDIS_URL. */
  sharedRateCounter: RateCounter | null;
  dream: DreamTask;
  reembed: ReembedVaultTask;
  embedModel: string;
  /** An SMTP server is configured: people can turn the weekly digest on. */
  digestAvailable: boolean;
  /** Questions people keep, with the answers the night updates. */
  pinned: PinnedQuestions;
  settings: Settings;
  metrics: MetricsService;
  modelsAdmin: ModelsAdmin;
  /** `step` wraps each part of the stop (default: runs it). */
  stop(step?: (name: string, f: () => unknown) => Promise<void>): Promise<void>;
}

const log = createLogger("services");

/**
 * Wires the long-lived services. The server runs the task workers (`workers: true`); the
 * CLI uses the same services without workers and without local model processes.
 */
export async function createServices(cfg: ServerConfig, o: { models?: boolean; workers?: boolean } = {}): Promise<Services> {
  const modelsCfg = loadModelsConfig();
  // cluster mode (docs/guides/cluster.md): checked before any connection
  const clusterCfg = loadClusterConfig();
  const problems = checkClusterConfig(clusterCfg, { masterKeySet: !!process.env.BRAIN_MASTER_KEY?.trim(), localModels: modelsCfg.local.enabled });
  if (problems.length) throw new Error(`Cluster configuration:\n- ${problems.join("\n- ")}`);
  const blobCfg = loadBlobConfig();
  const sql = createDb({ max: 20, application: "cb-server" });
  // Ingestion and import workers: their task phases are idempotent, so their commits do not
  // wait for the WAL flush (3.7x faster ingestion in the phase 3 benchmark). Logins, sessions,
  // admin changes and audit stay on the synchronous pool.
  const workerSql = createDb({ max: 20, application: "cb-workers", synchronousCommit: false });

  // Outgoing connections: database, model servers and configured hosts only (invariant 1).
  let auth: AuthService | undefined;
  setInternalNetworks(cfg.internalNetworks);
  const egress = new EgressGuard({
    allow: cfg.egressAllow,
    onBlocked: (e) => {
      registry.inc("egress_blocked");
      auth?.audit.write({ action: "egress.blocked", resource: `${e.host}:${e.port}`, outcome: "denied" });
    },
  });
  egress.allowUrls([databaseUrl(), modelsCfg.chat.url, ...modelsCfg.chat.extractUrls, ...modelsCfg.embed.remoteUrls, ...modelsCfg.rerank.remoteUrls, ...modelsCfg.ocr.remoteUrls, ...modelsCfg.ocr.doclingUrls]);
  // Redis and the object store are inside the company network: allowed only on private addresses
  // (the documents never leave it, invariant 1)
  egress.allowUrls([clusterCfg.redisUrl, ...(blobCfg.store === "s3" ? [blobCfg.s3.endpoint] : [])].filter(Boolean), { privateOnly: true });
  // the SMTP server of the digest: set by the operator, like the database and the model servers
  if (cfg.smtp.url) egress.allowUrls([cfg.smtp.url]);
  if (cfg.bots.mattermost.url) egress.allowUrls([cfg.bots.mattermost.url]);
  egress.install();
  const redis: Redis | null = clusterCfg.redisUrl ? await connectRedis(clusterCfg.redisUrl) : null;

  await migrate(sql);
  const settings = new Settings(sql, {
    dream: { window: cfg.dream.window, minutes: cfg.dream.minutes, tokens: cfg.dream.tokens, compilePerNight: cfg.dream.compilePerNight, useModel: cfg.dream.useModel },
    notice: { text: "" },
    defaults: { classification: 1 },
    privacy: { readRetentionDays: cfg.privacy.readRetentionDays, emailIngest: cfg.privacy.emailIngest },
    "models.local": { threads: modelsCfg.local.threads, schedule: modelsCfg.local.schedule, offHours: modelsCfg.local.offHours },
    "models.remote": [],
    "models.overrides": {},
  });
  await settings.load();
  // the console of any node changes the settings: every node follows them
  await settings.watch();
  // with Redis, every request to a model server takes one of its slots, shared by all the nodes
  const semaphore = redis ? new RedisSemaphore(redis, { limit: (url) => limitFor(clusterCfg, url) }) : null;
  const gate = semaphore ? { acquire: (url: string, signal?: AbortSignal) => semaphore.acquire(serverKey(url), signal) } : undefined;
  const models = createModelsRuntime(o.models === false ? { ...modelsCfg, local: { ...modelsCfg.local, enabled: false } } : modelsCfg, gate ? { gate } : {});
  const masterKey = loadMasterKey(cfg.dataDir, { required: clusterCfg.enabled });
  auth = new AuthService(sql, {
    masterKey,
    webauthn: { rpId: cfg.rpId, rpName: "HiveVault", origins: [cfg.publicUrl, ...cfg.extraOrigins] },
    session: { idleMs: cfg.sessionIdleMs, maxMs: cfg.sessionMaxMs },
    clientCaPems: cfg.clientCaFile ? [readFileSync(cfg.clientCaFile, "utf8")] : [],
  });
  // recovery codes stored as plain SHA-256 by earlier versions get the keyed hash (they stay valid)
  await auth.totp.upgradeRecoveryCodes();
  const dims = modelsCfg.embed.dimensions;
  const vaults = new VaultStore(sql, dims);
  const search = new SearchEngine(sql, models.dispatcher, { dims, embedModel: modelsCfg.embed.modelId });

  const fsBlobs = blobCfg.store === "fs" ? new FsBlobStore(path.join(cfg.dataDir, "blobs"), masterKey) : null;
  const blobs: BlobStore = fsBlobs ?? new S3BlobStore(createS3Client(blobCfg.s3), blobCfg.s3.bucket, masterKey, { prefix: blobCfg.s3.prefix });
  const store = new SourceStore(workerSql, blobs);
  const pool = new ParserPool({ threads: cfg.parserThreads });
  const compiler = new Compiler(workerSql, store, new PageStore(workerSql), search, models.dispatcher, { mode: cfg.compileMode });
  const embedConfigured = modelsCfg.offlineMode === "mock" || modelsCfg.local.enabled || modelsCfg.embed.remoteUrls.length > 0;
  const ingestTask = defineIngestTask({
    store,
    parse: (data, name) => pool.parse(data, name, { wait: false }),
    indexer: () => (embedConfigured ? new EmbeddingIndexer(workerSql, models.dispatcher, { model: modelsCfg.embed.modelId }) : null),
    compiler,
    email: () => settings.get("privacy").emailIngest,
    readerOf: (id) => auth!.access.readerOf(id),
    // extraction runs on the pool "extract" when one is up (M4); the agent always on the main model
    chatBusy: () => models.dispatcher.busy("chat", cfg.compileMode === "extract" ? EXTRACT_POOL : undefined),
    ocr: () => {
      const eps = models.dispatcher.snapshot().endpoints.filter((e) => e.kind === "ocr");
      if (!eps.length) return null;
      return {
        render: (data, pageNumbers) => pool.render(data, pageNumbers, modelsCfg.ocr.scale),
        read: (images, priority) => models.dispatcher.ocr({ images }, { priority: Math.min(2, priority) as 0 | 1 | 2 }),
        ready: () => models.dispatcher.snapshot().endpoints.some((e) => e.kind === "ocr" && e.status === "up"),
        pagesPerRequest: modelsCfg.ocr.pagesPerRequest,
        maxPages: modelsCfg.ocr.maxPages,
      };
    },
  });
  // sources of files deleted from an import folder (sync with removeMissing); `ingest` exists when the task runs
  const importTask = defineImportTask({ sql: workerSql, store, ingestTask, roots: cfg.importRoots, remove: (id) => ingest.remove(id) });
  const pages = new PageStore(workerSql);
  const dreamTask = defineDreamTask({
    sql: workerSql,
    pages,
    dispatcher: models.dispatcher,
    useModel: cfg.dream.useModel,
    indexer: () => (embedConfigured ? new EmbeddingIndexer(workerSql, models.dispatcher, { model: modelsCfg.embed.modelId }) : null),
    reingest: (id) => ingest.reingest(id),
    compileNow: (id, priority) => ingest.compileNow(id, priority),
    parserVersions: PARSER_VERSIONS,
    ocrAvailable: () => models.dispatcher.snapshot().endpoints.some((e) => e.kind === "ocr" && e.status === "up"),
    readBlob: (vaultId, sha) => store.readBlob(vaultId, sha),
    window: cfg.dream.window,
    budget: { minutes: cfg.dream.minutes, tokens: cfg.dream.tokens },
    compilePerNight: cfg.dream.compilePerNight,
    // A6: links downloaded again through the egress guard, one user-requested address at a time
    refreshLink: (id) => ingest.refresh(id),
    dropReplaced: (vaultId) => ingest.dropReplaced(vaultId),
    linkRefreshDays: cfg.dream.linkRefreshDays,
    live: () => settings.get("dream"),
  });
  const dreamScheduler = defineDreamScheduler({ sql: workerSql, dream: dreamTask, window: cfg.dream.window, liveWindow: () => settings.get("dream").window, retention: () => ({ auditDays: cfg.dream.auditDays, taskDays: cfg.dream.taskDays, readDays: settings.get("privacy").readRetentionDays }) });
  // migration to the configured embedding model (after a model change), started by an administrator
  const reembedTask = defineReembedVaultTask({
    vaults: () => new VaultStore(workerSql, dims),
    dims,
    make: () => (embedConfigured ? new EmbeddingIndexer(workerSql, models.dispatcher, { model: modelsCfg.embed.modelId, replaceStale: true }) : null),
  });
  // mailboxes and file shares read at an interval; the password sealed with a key of the master key
  const connectorSecrets = new SecretBox(masterKey, "connectors");
  const connectorTask = defineConnectorTask({ sql: workerSql, store, ingestTask, secrets: connectorSecrets, remove: (id) => ingest.remove(id), beforePass: () => connectors.syncEgress() });
  const linkTask = defineLinkTask({ sql: workerSql, pages: new PageStore(workerSql), intervalMs: cfg.linkIntervalMinutes * 60_000 });
  // imports compiled while the chat model is free (M3): only a real model, never the extractive page alone
  const idleTask = defineIdleCompileTask({
    sql: workerSql,
    compileNow: (id, priority) => ingest.compileNow(id, priority),
    ready: () => compiler.modelAvailable() && !models.dispatcher.busy("chat", cfg.compileMode === "extract" ? EXTRACT_POOL : undefined),
    intervalMs: 60_000,
  });
  // a periodic task turned off in the configuration is not registered: a row left by an earlier run stays asleep
  let mailer: Mailer | null = null;
  if (cfg.smtp.url) {
    if (!cfg.smtp.from) throw new Error("SMTP_FROM is required with SMTP_URL.");
    mailer = await smtpMailer({ url: cfg.smtp.url, from: cfg.smtp.from, ...(cfg.smtp.user ? { user: cfg.smtp.user, password: cfg.smtp.password } : {}) });
  }
  const digestTask = defineDigestTask({ sql: workerSql, readerOf: (id) => auth!.access.readerOf(id), mailer: () => mailer, publicUrl: cfg.publicUrl, day: cfg.digest.day, hour: cfg.digest.hour });
  const pinned = new PinnedQuestions({
    sql: workerSql,
    search,
    dispatcher: models.dispatcher,
    readerOf: (id) => auth!.access.readerOf(id),
    audit: auth.audit,
    night: () => settings.get("dream"),
  });
  const engine = new TaskEngine(workerSql, { concurrency: cfg.ingestWorkers }).register(
    ingestTask, importTask, dreamTask, reembedTask, connectorTask, digestTask, pinned.answerTask,
    ...(cfg.dream.enabled ? [dreamScheduler, pinned.nightTask] : []), ...(cfg.linkIntervalMinutes > 0 ? [linkTask] : []), ...(cfg.idleCompile ? [idleTask] : []),
  );
  const imports = new ImportService(workerSql, engine, importTask, cfg.importRoots, (id) => ingest.remove(id));
  // a connector host: only while it resolves to a private address, unless the operator listed it (invariant 12);
  // one revocable entry per connector, closed when the connector is deleted
  const connectors = new ConnectorService(workerSql, engine, connectorTask, connectorSecrets, {
    egress: {
      open: (id, url) => egress.grant(`connector:${id}`, [url], { privateOnly: !cfg.connectorPublicHosts.includes(new URL(url).hostname.toLowerCase()) }),
      close: (id) => void egress.revoke(`connector:${id}`),
      ids: () => egress.grantKeys("connector:").map((k) => k.slice("connector:".length)),
    },
    remove: (id) => ingest.remove(id),
  });
  await connectors.syncEgress();
  const ingest = new IngestService(workerSql, store, engine, ingestTask, egress, { compileUploads: cfg.compileUploads });
  const modelsAdmin = new ModelsAdmin(models, settings, egress, modelsCfg.apiKey || undefined, modelsCfg, cfg.modelsAllowedHosts);
  const metricsService = new MetricsService(sql);
  registerCollectors(metricsService, { sql, models, dataDir: cfg.dataDir });
  if (o.workers) {
    await modelsAdmin.sync();
    // an endpoint changed in the console of another node: this dispatcher follows it
    settings.onChange((key) => {
      if (key === "*" || key.startsWith("models.")) void modelsAdmin.sync().catch((e) => log.warn("models settings not applied", { error: String((e as Error).message ?? e) }));
    });
    // the server writes metrics; the leader among the processes also samples and rolls up
    metricsService.start();
    await engine.start();
    // the tasks below never end by themselves: one that failed starts again with the server
    // one scheduler for the whole installation: it sleeps until every night window
    if (cfg.dream.enabled) await engine.submit(dreamScheduler, {}, { requestId: "dream-scheduler", restart: ["failed"], priority: 5 });
    if (cfg.dream.enabled) await engine.submit(pinned.nightTask, {}, { requestId: "pinned-night", restart: ["failed"], priority: 5 });
    // links of the pages written during the day: minutes after a compilation, not the next night
    if (cfg.linkIntervalMinutes > 0) await engine.submit(linkTask, {}, { requestId: "links", restart: ["failed"], priority: 4 });
    if (cfg.idleCompile) await engine.submit(idleTask, {}, { requestId: "idle-compile", restart: ["failed"], priority: 4 });
    // weekly digest by email: only with an SMTP server
    if (mailer) await engine.submit(digestTask, {}, { requestId: "weekly-digest", restart: ["failed"], priority: 5 });
  }

  return {
    sql,
    auth,
    models,
    vaults,
    search,
    ingest,
    ingestTask,
    compiler,
    imports,
    connectors,
    engine,
    egress,
    pages,
    blobs,
    fsBlobs,
    sharedRateCounter: redis ? new RedisRateCounter(redis) : null,
    dream: dreamTask,
    reembed: reembedTask,
    embedModel: modelsCfg.embed.modelId,
    digestAvailable: !!mailer,
    curator: new Curator(workerSql, pages),
    pinned,
    settings,
    metrics: metricsService,
    modelsAdmin,
    async stop(step: (name: string, f: () => unknown) => Promise<void> = async (_n, f) => void (await f())) {
      await step("metrics", () => metricsService.stop());
      await step("tasks", () => engine.stop());
      await step("parsers", () => pool.close());
      await step("auth", () => auth!.stop());
      await step("models", () => models.stop());
      await step("settings", () => settings.stop());
      await step("redis", () => redis?.disconnect());
      await step("db-worker", () => workerSql.end({ timeout: 5 }));
      await step("db", () => sql.end({ timeout: 5 }));
      egress.uninstall();
    },
  };
}
