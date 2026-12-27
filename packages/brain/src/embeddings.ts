/**
 * Embedding indexer (level I2): fills `chunks.embedding` for the chunks that have none.
 *
 * - Dedup: a chunk whose text hash already has a vector of the current model (in any vault)
 *   reuses it without a model call. Email threads, attachments and repeated boilerplate
 *   make this frequent in a company archive.
 * - Context: the model input is "<page title or source name> › <heading>\n\n<text>", so a
 *   short chunk keeps the meaning given by its page.
 * - Every vector records the model that produced it (AGENTS.md invariant 3).
 * - Runs through the dispatcher at background priority: interactive queries go first.
 * - Model change (`replaceStale`): chunks with a vector of another model count as pending, and
 *   the task `reembed-vault` replaces them. Search compares only vectors of the current model,
 *   so a vault being migrated answers with full-text for the chunks not yet done.
 */
import type { Sql } from "@cb/db";
import type { ModelDispatcher, Priority } from "@cb/models";
import { normalizeModelName } from "@cb/models";
import { createLogger } from "@cb/shared";
import { defineTask, submitTask } from "@cb/tasks";
import { HEADING_SEPARATOR } from "./chunker.ts";
import type { VaultStore } from "./vaults.ts";

export interface IndexerOptions {
  model: string;
  /** Texts sent to the dispatcher per call (the dispatcher splits background calls further). */
  batch?: number;
  priority?: Priority;
  /** Also replace the vectors of another model (the migration after a model change). */
  replaceStale?: boolean;
}

export interface IndexResult {
  embedded: number;
  reused: number;
  tokens: number;
  remaining: number;
}

const log = createLogger("brain.embeddings");
export const vectorLiteral = (v: number[]) => `[${v.map((x) => (Number.isFinite(x) ? x.toFixed(6) : "0")).join(",")}]`;

export function embeddingInput(context: string, heading: string, text: string): string {
  const head = [context, heading].filter(Boolean).join(HEADING_SEPARATOR);
  return head ? `${head}\n\n${text}` : text;
}

export class EmbeddingIndexer {
  private readonly model: string;
  private readonly batch: number;
  private readonly priority: Priority;
  private readonly stale: boolean;

  constructor(
    private readonly sql: Sql,
    private readonly dispatcher: ModelDispatcher,
    opts: IndexerOptions,
  ) {
    this.model = normalizeModelName(opts.model);
    this.batch = opts.batch ?? 64;
    this.priority = opts.priority ?? 2;
    this.stale = opts.replaceStale === true;
  }

  async pending(vaultId: string, sourceId?: string): Promise<number> {
    const [r] = await this.sql<{ n: number }[]>`
      select count(*)::int as n from chunks
      where vault_id = ${vaultId} and (embedding is null or (${this.stale} and embedding_model is distinct from ${this.model}))
        and (${sourceId ?? null}::text is null or source_id = ${sourceId ?? null})`;
    return r!.n;
  }

  /** Embeds up to `limit` pending chunks of a vault. */
  /** `sourceId`: only the chunks of that source (the ingestion pipeline embeds what it indexed). */
  async run(vaultId: string, limit = 10_000, signal?: AbortSignal, sourceId?: string): Promise<IndexResult> {
    const result: IndexResult = { embedded: 0, reused: 0, tokens: 0, remaining: 0 };
    while (result.embedded + result.reused < limit) {
      signal?.throwIfAborted();
      const rows = await this.sql<{ id: string; hash: string; text: string; heading: string; context: string }[]>`
        select c.id, c.hash, c.text, c.heading, coalesce(p.title, s.name, '') as context
        from chunks c
        left join pages p on p.id = c.page_id
        left join sources s on s.id = c.source_id
        where c.vault_id = ${vaultId} and (c.embedding is null or (${this.stale} and c.embedding_model is distinct from ${this.model}))
          and (${sourceId ?? null}::text is null or c.source_id = ${sourceId ?? null})
        order by c.id
        limit ${Math.min(this.batch, limit - result.embedded - result.reused)}`;
      if (rows.length === 0) break;

      // 1. reuse vectors of identical text
      const known = await this.sql<{ hash: string; embedding: string }[]>`
        select distinct on (hash) hash, embedding::text as embedding
        from chunks where hash = any(${rows.map((r) => r.hash)}) and embedding_model = ${this.model} and embedding is not null`;
      const byHash = new Map(known.map((k) => [k.hash, k.embedding]));

      // 2. embed the rest (one model input per distinct hash)
      const todo = rows.filter((r) => !byHash.has(r.hash));
      const unique = [...new Map(todo.map((r) => [r.hash, r])).values()];
      if (unique.length) {
        const res = await this.dispatcher.embed(
          unique.map((r) => embeddingInput(r.context, r.heading, r.text)),
          { priority: this.priority, ...(signal ? { signal } : {}) },
        );
        if (normalizeModelName(res.model) !== this.model) {
          throw new Error(`embedding model ${res.model} is not the configured ${this.model}`);
        }
        unique.forEach((r, i) => byHash.set(r.hash, vectorLiteral(res.vectors[i]!)));
        result.tokens += res.tokens;
        result.embedded += unique.length;
      }
      result.reused += rows.length - unique.length;

      const ids = rows.map((r) => r.id);
      const hashes = rows.map((r) => r.hash);
      const vecs = rows.map((r) => byHash.get(r.hash)!);
      await this.sql`
        update chunks c set embedding = u.e::halfvec, embedding_model = ${this.model}
        from unnest(${ids}::text[], ${hashes}::text[], ${vecs}::text[]) as u(id, h, e)
        -- same text: a page saved during the model call reuses the ids of its chunks
        where c.vault_id = ${vaultId} and c.id = u.id and c.hash = u.h
          and (c.embedding is null or (${this.stale} and c.embedding_model is distinct from ${this.model}))`;
    }
    result.remaining = await this.pending(vaultId, sourceId);
    if (result.embedded || result.reused) log.info("indexed", { vaultId, ...result });
    return result;
  }
}

/**
 * Durable task: embeds a vault in rounds of `perRound` chunks, with a checkpoint after each
 * round. A restart continues with the chunks still without a vector.
 */
export function defineEmbedVaultTask(make: () => EmbeddingIndexer, perRound = 2000) {
  return defineTask<{ vaultId: string }, { embedded: number; reused: number; tokens: number }, { embedded: number; reused: number; tokens: number }>({
    name: "embed-vault",
    version: 1,
    firstPhase: "round",
    maxAttempts: 20,
    initial: () => ({ embedded: 0, reused: 0, tokens: 0 }),
    phases: {
      round: async (c) => {
        const r = await make().run(c.task.input.vaultId, perRound, c.signal);
        const state = { embedded: c.task.state.embedded + r.embedded, reused: c.task.state.reused + r.reused, tokens: c.task.state.tokens + r.tokens };
        return r.remaining > 0 && r.embedded + r.reused > 0 ? c.next("round", state) : c.done(state);
      },
    },
  });
}

export interface EmbeddingStatus {
  /** Chunks with a vector of the current model. */
  current: number;
  /** Chunks with a vector of another model: search ignores them until `reembed-vault` replaces them. */
  stale: number;
  missing: number;
  /** Models of the stale vectors. */
  staleModels: string[];
}

/** Vectors of a vault by model: what a migration has still to do. */
export async function embeddingStatus(sql: Sql, vaultId: string, model: string): Promise<EmbeddingStatus> {
  const m = normalizeModelName(model);
  const rows = await sql<{ model: string | null; n: number }[]>`
    select case when embedding is null then null else embedding_model end as model, count(*)::int as n
    from chunks where vault_id = ${vaultId} group by 1`;
  const out: EmbeddingStatus = { current: 0, stale: 0, missing: 0, staleModels: [] };
  for (const r of rows) {
    if (r.model === null) out.missing += r.n;
    else if (r.model === m) out.current += r.n;
    else {
      out.stale += r.n;
      out.staleModels.push(r.model);
    }
  }
  return out;
}

export interface ReembedResult {
  embedded: number;
  reused: number;
  tokens: number;
  /** The vector index was built again for the dimensions of the new model. */
  indexRebuilt: boolean;
}

/**
 * Durable task: moves a vault to the configured embedding model (plan §2.4, invariant 3).
 *
 * 1. `prepare`: when the vector index of the partition is for other dimensions, it is dropped
 *    first: the index expression casts every vector to the old dimensions and would refuse the
 *    new ones. Until the end, the vault answers with full-text only.
 * 2. `round`: chunks without a vector or with a vector of another model get a new one, in
 *    rounds with a checkpoint each; a restart continues where it stopped.
 * 3. `index`: the dropped index is built for the new dimensions.
 */
export function defineReembedVaultTask(o: { vaults: () => VaultStore; dims: number; make: () => EmbeddingIndexer | null; perRound?: number }) {
  return defineTask<{ vaultId: string; model: string }, ReembedResult & { dropped: boolean }, ReembedResult>({
    name: "reembed-vault",
    version: 1,
    firstPhase: "prepare",
    maxAttempts: 20,
    initial: () => ({ embedded: 0, reused: 0, tokens: 0, indexRebuilt: false, dropped: false }),
    phases: {
      prepare: async (c) => {
        const vaults = o.vaults();
        const v = await vaults.get(c.task.input.vaultId);
        if (!v) return c.done({ embedded: 0, reused: 0, tokens: 0, indexRebuilt: false });
        const dims = v.vectorIndex === "none" ? null : await vaults.vectorIndexDims(v.id);
        const dropped = v.vectorIndex !== "none" && dims !== o.dims;
        if (dropped) await vaults.dropVectorIndex(v.id);
        return c.next("round", { ...c.task.state, dropped });
      },
      round: async (c) => {
        const indexer = o.make();
        if (!indexer) throw new Error("no embedding model is configured");
        const r = await indexer.run(c.task.input.vaultId, o.perRound ?? 2000, c.signal);
        const state = { ...c.task.state, embedded: c.task.state.embedded + r.embedded, reused: c.task.state.reused + r.reused, tokens: c.task.state.tokens + r.tokens };
        return r.remaining > 0 && r.embedded + r.reused > 0 ? c.next("round", state) : c.next("index", state);
      },
      index: async (c) => {
        const { dropped, ...result } = c.task.state;
        const vaults = o.vaults();
        const v = await vaults.get(c.task.input.vaultId);
        let rebuilt = false;
        // also an index left missing by a migration interrupted between drop and create
        if (v && v.vectorIndex !== "none" && (dropped || (await vaults.vectorIndexDims(v.id)) !== o.dims)) {
          await vaults.setVectorIndex(v.id, v.vectorIndex);
          rebuilt = true;
        }
        log.info("vault re-embedded", { vaultId: c.task.input.vaultId, model: c.task.input.model, ...result, indexRebuilt: rebuilt });
        return c.done({ ...result, indexRebuilt: rebuilt });
      },
    },
  });
}
export type ReembedVaultTask = ReturnType<typeof defineReembedVaultTask>;

/** Starts the migration of a vault (id or slug) to `model`; one task per vault and model. */
export async function startReembed(sql: Sql, task: ReembedVaultTask, vault: string, model: string): Promise<{ taskId: string; vaultId: string; created: boolean; status: EmbeddingStatus }> {
  const [v] = await sql<{ id: string }[]>`select id from vaults where id = ${vault} or slug = ${vault}`;
  if (!v) throw new Error(`Vault sconosciuto: ${vault}.`);
  const m = normalizeModelName(model);
  const status = await embeddingStatus(sql, v.id, m);
  // an ended migration runs again when there is work left (it failed, or the vault moved to another model since)
  const t = await submitTask(sql, task, { vaultId: v.id, model: m }, {
    requestId: `reembed:${v.id}:${m}`,
    priority: 3,
    ...(status.stale || status.missing ? { restart: ["done", "failed", "cancelled"] } : {}),
  });
  return { taskId: t.id, vaultId: v.id, created: t.created, status };
}
