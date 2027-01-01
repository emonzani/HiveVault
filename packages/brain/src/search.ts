/**
 * Hybrid search (plan §6.1), one SQL round trip inside the reader role:
 *
 *   full-text (GIN, it+en)      ─┐
 *   vectors: binary HNSW + rescoring (vaults with vector_index=binary)
 *            halfvec HNSW        (vaults with vector_index=full)      ├─ RRF (k=60) ─ group by page/source
 *            (when they find few chunks: some of the words, the rare ones first)
 *   names written in the query  ─┤  (phrases: "Alpi Sanità" in "Who is the contact for Alpi Sanità S.p.A.?")
 *   title / alias similarity    ─┘
 *
 * Then: boosts (compiled pages over raw sources, title and name matches), optional local rerank,
 * snippets, token budget. The ACL is a partition filter (`vault_id = any(...)`) plus RLS.
 * Results are cached per principal, query and vault versions: a write in any of the
 * searched vaults changes the key, so the cache is never stale.
 */
import type { Sql, TransactionSql } from "@cb/db";
import { normalizeModelName, type ModelDispatcher } from "@cb/models";
import { createLogger, estimateTokens, metrics } from "@cb/shared";
import { withReader, type Principal } from "./access.ts";
import { vectorLiteral } from "./embeddings.ts";
import { normalizeTitle } from "./markdown.ts";
import { namesInQuery } from "./names.ts";
import { ftsText, looseWords } from "./words.ts";
import { explainBranches, FACTS_SQL, RANKS_SQL, outcomeOf, type Diagnosis, type Facts, type Ranks } from "./diagnose.ts";
import { PageStore } from "./pages.ts";
import { binExpr, vecExpr, type Vault } from "./vaults.ts";

export type Level = "I1" | "I2" | "I3";

export interface SearchOptions {
  /** Restrict to some of the principal's vaults. */
  vaults?: string[];
  /** Page types ("entity", "entity/company", "decision", ...) — prefix match. Sources are excluded when set. */
  types?: string[];
  includeSources?: boolean;
  limit?: number;
  /** Budget for the returned snippets (the hit still reports the tokens of the full page). */
  maxTokens?: number;
  rerank?: boolean;
  /** Hits re-scored by the reranker (default 20). Fewer is faster on a CPU reranker. */
  rerankTop?: number;
  candidates?: number;
}

export interface SearchChunk {
  id: string;
  heading: string;
  blockId: string | null;
  snippet: string;
  score: number;
}

export interface SearchHit {
  kind: "page" | "source";
  id: string;
  vaultId: string;
  title: string;
  type: string;
  tldr: string;
  level: Level;
  classification: number;
  /** Tokens to read the whole page (or the whole source text). */
  tokens: number;
  score: number;
  /** Stable citation: page id or source id, with the best block/chunk. */
  cite: string;
  chunks: SearchChunk[];
  matchedTitle: boolean;
  /** A chunk writes one of the proper names of the query. */
  matchedName: boolean;
}

export interface SearchResult {
  query: string;
  hits: SearchHit[];
  totalTokens: number;
  /** Branches that could not run (e.g. "vector" when the embedding model is down). */
  degraded: string[];
  tookMs: number;
  cached: boolean;
}

export interface SearchEngineOptions {
  dims: number;
  embedModel: string;
  queryPrefix?: string;
  cacheSize?: number;
  cacheTtlMs?: number;
  /** Max wait for the query embedding before falling back to full-text only. */
  embedTimeoutMs?: number;
  /**
   * Max wait for the reranker, queue included, before the hits keep the fused order. Without
   * it a busy reranker makes every search wait in its queue.
   */
  rerankTimeoutMs?: number;
  /**
   * Vector candidates below this cosine similarity are dropped. Nearest neighbors always
   * exist, also for a query about something the memory does not contain: without a floor
   * they come back as noise. The right value depends on the model (calibrate with the
   * evaluation set); 0 disables the floor.
   */
  minVectorSimilarity?: number;
}

interface Row {
  vault_id: string;
  id: string;
  page_id: string | null;
  source_id: string | null;
  heading: string;
  block_id: string | null;
  text: string;
  score: number;
  title: string;
  type: string;
  tldr: string;
  tokens: number;
  classification: number;
  has_vec: boolean;
  title_hit: boolean;
  name_hit: boolean;
}

const log = createLogger("brain.search");
const RRF_K = 60;
/** The full-text branch asks for all the words of the query. With fewer chunks than this, some of the words are enough. */
export const FEW_STRICT = 5;
/** Characters of the best chunk given to the reranker and shown; the other chunks show 240. */
const BEST_PASSAGE = 480;
/** Chunks examined by the search for some of the words: a word is used while the sum of their chunks stays below. */
const LOOSE_CHUNKS = 2000;
/** A chunk must hold at least this share of the weight of the words (rare words weigh more): one common word is noise. */
const LOOSE_MIN_WEIGHT = 0.35;
/** Score factor of a hit that writes a proper name of the query (lookup questions name their subject). */
const NAME_BOOST = 1.5;
/** Score factors of a compiled page, and of a hit whose title is like the query. */
const PAGE_BOOST = 1.15;
const TITLE_BOOST = 1.1;

/** Last part of the search query: the chunks with their page or document. */
const ROWS_SQL = `select r.vault_id, r.id, r.page_id, r.source_id, r.heading, r.block_id, r.text,
             (r.score + coalesce(t.s, 0) * 0.05)::float8 as score, r.has_vec,
             coalesce(p.title, s.name) as title, coalesce(p.type, 'source/' || s.mime) as type,
             coalesce(p.tldr, '') as tldr, coalesce(p.tokens, 0) as tokens,
             coalesce(p.classification, s.classification) as classification,
             (t.s is not null) as title_hit, r.name_hit
      from ranked r
      left join pages p on p.id = r.page_id
      left join sources s on s.id = r.source_id
      left join titles t on t.vault_id = r.vault_id and t.page_id = r.page_id
      where (p.id is not null or s.id is not null)
        and ($9::text[] is null or (p.id is not null and p.type like any($9)))
        and ($10 or r.page_id is not null)
      union all
      -- pages that match only by title (no chunk in the top candidates)
      select t.vault_id, p.id || ':title', p.id, null, '', null, p.tldr,
             (t.s * 0.05)::float8 as score, false, p.title, p.type, p.tldr, p.tokens, p.classification, true, false
      from titles t join pages p on p.id = t.page_id
      where not exists (select 1 from ranked r where r.page_id = t.page_id)
        and ($9::text[] is null or p.type like any($9))
      -- group() adds the chunks of a page in this order: without it the score of a page
      -- would depend on the plan
      order by score desc, id`;

export class SearchEngine {
  private readonly cache = new Map<string, { at: number; result: SearchResult }>();
  private vaultInfo = new Map<string, Pick<Vault, "id" | "vectorIndex">>();
  private vaultInfoAt = 0;

  constructor(
    private readonly sql: Sql,
    private readonly dispatcher: ModelDispatcher | undefined,
    private readonly o: SearchEngineOptions,
  ) {
    if (!Number.isInteger(o.dims) || o.dims <= 0 || o.dims > 4096) throw new Error(`invalid dims ${o.dims}`);
  }

  async search(p: Principal, query: string, opts: SearchOptions = {}): Promise<SearchResult> {
    const t0 = performance.now();
    const q = query.trim();
    const vaults = (opts.vaults ? opts.vaults.filter((v) => p.vaults.includes(v)) : p.vaults).slice().sort();
    const empty = (degraded: string[] = []): SearchResult => ({ query: q, hits: [], totalTokens: 0, degraded, tookMs: performance.now() - t0, cached: false });
    if (!q || vaults.length === 0) return empty();

    const versions = await this.sql<{ id: string; version: number }[]>`select id, version from vaults where id = any(${vaults}) order by id`;
    const key = JSON.stringify([p.clearance, (p.personal ?? []).filter((v) => vaults.includes(v)).sort(), vaults, versions.map((v) => Number(v.version)), q.replace(/\s+/g, " "), opts]);
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < (this.o.cacheTtlMs ?? 10 * 60_000)) {
      this.cache.delete(key);
      this.cache.set(key, hit); // LRU: move to the end
      metrics.inc("search_requests", { cache: "hit", result: hit.result.hits.length ? "hits" : "empty" });
      metrics.observe("search_ms", performance.now() - t0, { branch: "total" });
      return { ...hit.result, cached: true, tookMs: performance.now() - t0 };
    }

    const degraded: string[] = [];
    const info = await this.vaultIndexes(vaults);
    const vectorVaults = vaults.filter((v) => info.get(v)?.vectorIndex !== "none");
    let qvec: string | null = null;
    const tEmbed = performance.now();
    if (vectorVaults.length && this.dispatcher) {
      try {
        qvec = await this.embedQuery(q);
      } catch (err) {
        degraded.push("vector");
        log.warn("query embedding unavailable: full-text only", { error: String((err as Error).message ?? err) });
      }
    } else if (vectorVaults.length) {
      degraded.push("vector");
    }

    const limit = opts.limit ?? 10;
    const cand = opts.candidates ?? 200;
    const binVaults = qvec ? vaults.filter((v) => info.get(v)?.vectorIndex === "binary") : [];
    const fullVaults = qvec ? vaults.filter((v) => info.get(v)?.vectorIndex === "full") : [];
    const typePrefixes = opts.types?.map((t) => `${t}%`) ?? null;
    const includeSources = opts.includeSources ?? !opts.types;

    if (qvec) metrics.observe("search_ms", performance.now() - tEmbed, { branch: "embed" });
    const tSql = performance.now();
    const rows = await withReader(this.sql, { ...p, vaults }, (tx) =>
      this.query(tx, { q, qvec, vaults, binVaults, fullVaults, cand, typePrefixes, includeSources, limit }),
    );

    metrics.observe("search_ms", performance.now() - tSql, { branch: "sql" });
    let hits = this.group(rows, q);
    if (opts.rerank && hits.length > 1 && this.dispatcher) {
      const tRerank = performance.now();
      try {
        hits = await this.reranked(hits, q, opts);
        metrics.observe("search_ms", performance.now() - tRerank, { branch: "rerank" });
      } catch {
        degraded.push("rerank");
      }
    }

    const { out, used } = this.withinBudget(hits, limit, opts.maxTokens ?? 4000);
    const result: SearchResult = { query: q, hits: out, totalTokens: used, degraded, tookMs: performance.now() - t0, cached: false };
    metrics.inc("search_requests", { cache: "miss", result: out.length ? "hits" : "empty" });
    metrics.observe("search_ms", result.tookMs, { branch: "total" });
    for (const d of degraded) metrics.inc("search_degraded", { branch: d });
    // a fallback result is not kept: the model can be back at the next request
    if (!degraded.length) this.remember(key, result);
    return result;
  }

  private async embedQuery(q: string): Promise<string> {
    const r = await this.dispatcher!.embed([(this.o.queryPrefix ?? "") + q], { priority: 0, signal: AbortSignal.timeout(this.o.embedTimeoutMs ?? 3000) });
    return vectorLiteral(r.vectors[0]!);
  }

  /** The first hits in the order of the reranker, then the others. */
  private async reranked(hits: SearchHit[], q: string, opts: SearchOptions): Promise<SearchHit[]> {
    const n = Math.max(2, opts.rerankTop ?? 20);
    const top = hits.slice(0, n);
    const r = await this.dispatcher!.rerank(q, top.map((h) => `${h.title}\n${h.chunks[0]?.snippet.replace(/[«»]/g, "") ?? h.tldr}`), {
      priority: 0,
      signal: AbortSignal.timeout(this.o.rerankTimeoutMs ?? 5000),
    });
    top.forEach((h, i) => (h.score = r.scores[i]!));
    return [...top.sort((a, b) => b.score - a.score), ...hits.slice(n)];
  }

  /** Token budget: whole hits, best first; at least one hit is always returned. */
  private withinBudget(hits: SearchHit[], limit: number, budget: number): { out: SearchHit[]; used: number } {
    const out: SearchHit[] = [];
    let used = 0;
    for (const h of hits.slice(0, limit)) {
      const cost = estimateTokens(h.title + h.tldr + h.chunks.map((c) => c.snippet).join(" ")) + 12;
      if (out.length && used + cost > budget) break;
      out.push(h);
      used += cost;
    }
    return { out, used };
  }

  /**
   * Why a page (or a document) is, or is not, among the results of a question: the same
   * steps as `search`, without the cache and the metrics, and the place of the target after each one.
   * undefined when the principal does not read the target: a hidden page and a page that does not
   * exist give the same answer, before any other work.
   */
  async diagnose(p: Principal, query: string, target: string, opts: SearchOptions = {}): Promise<Diagnosis | undefined> {
    const q = query.trim();
    const found = await withReader(this.sql, p, async (tx) => {
      const page = (await PageStore.get(tx, target)) ?? (await PageStore.resolve(tx, p.vaults, target))[0];
      if (page) return { id: page.id, kind: "page" as const, title: page.title, type: page.type, vaultId: page.vaultId };
      const [s] = await tx<{ id: string; title: string; vaultId: string; mime: string }[]>`select id, coalesce(title, name) as title, vault_id as "vaultId", mime from sources where id = ${target}`;
      return s && { id: s.id, kind: "source" as const, title: s.title, type: `source/${s.mime}`, vaultId: s.vaultId };
    });
    if (!found) return undefined;
    const vaults = (opts.vaults ? opts.vaults.filter((v) => p.vaults.includes(v)) : p.vaults).slice().sort();
    const limit = opts.limit ?? 10;
    const includeSources = opts.includeSources ?? !opts.types;
    const filter = !vaults.includes(found.vaultId)
      ? ("vault_filter" as const)
      : found.kind === "source" && !includeSources
        ? ("source_filter" as const)
        : opts.types && !opts.types.some((t) => found.type.startsWith(t))
          ? ("type_filter" as const)
          : null;
    const info = await this.vaultIndexes([...new Set([...vaults, found.vaultId])]);
    const degraded: string[] = [];
    let qvec: string | null = null;
    if (q && vaults.some((v) => info.get(v)?.vectorIndex !== "none")) {
      if (this.dispatcher) qvec = await this.embedQuery(q).catch(() => null);
      if (!qvec) degraded.push("vector");
    }
    const a = {
      q, qvec, vaults, limit, includeSources,
      binVaults: qvec ? vaults.filter((v) => info.get(v)?.vectorIndex === "binary") : [],
      fullVaults: qvec ? vaults.filter((v) => info.get(v)?.vectorIndex === "full") : [],
      cand: opts.candidates ?? 200,
      typePrefixes: opts.types?.map((t) => `${t}%`) ?? null,
    };
    const names = namesInQuery(q);
    const words = looseWords(q);
    const r = await withReader(this.sql, { ...p, vaults: [...new Set([...vaults, found.vaultId])] }, async (tx) => ({
      rows: vaults.length ? await this.query(tx, a) : [],
      ranks: vaults.length ? ((await this.query(tx, a, { target: found.id })) as unknown as Ranks[])[0]! : null,
      facts: (
        await tx.unsafe<Facts[]>(FACTS_SQL(this.o.dims), [found.vaultId, found.id, ftsText(q), names, words.length ? words : [ftsText(q)], qvec, normalizeModelName(this.o.embedModel), normalizeTitle(q)] as never[])
      )[0]!,
    }));

    let hits = this.group(r.rows, q);
    const at = (list: SearchHit[]) => list.findIndex((h) => h.id === found.id) + 1 || null;
    const hit = hits.find((h) => h.id === found.id);
    const before = at(hits);
    const factors = hit
      ? [
          ...(hit.kind === "page" ? [{ name: "page" as const, value: PAGE_BOOST }] : []),
          ...(hit.matchedTitle ? [{ name: "title" as const, value: TITLE_BOOST }] : []),
          ...(hit.matchedName ? [{ name: "name" as const, value: NAME_BOOST }] : []),
        ]
      : [];
    const score = hit ? hit.score : null;
    let after: number | null = null;
    const rerankTop = Math.max(2, opts.rerankTop ?? 20);
    if (opts.rerank && hits.length > 1) {
      try {
        if (!this.dispatcher) throw new Error("no reranker");
        hits = await this.reranked(hits, q, opts);
        after = at(hits);
      } catch {
        degraded.push("rerank");
      }
    }
    const { out } = this.withinBudget(hits, limit, opts.maxTokens ?? 4000);
    // outside the chosen vaults no branch looked at it: its places would mean nothing
    const branches = filter === "vault_filter" ? [] : explainBranches({
      kind: found.kind, ranks: r.ranks, facts: r.facts, names, looseWords: words, candidates: a.cand, hasVector: qvec !== null,
      indexed: info.get(found.vaultId)?.vectorIndex !== "none", minSimilarity: this.o.minVectorSimilarity ?? 0, few: FEW_STRICT,
    });
    return {
      target: { id: found.id, kind: found.kind, title: found.title, vaultId: found.vaultId },
      outcome: outcomeOf({ filter, returned: out.some((h) => h.id === found.id), before, position: after ?? before, limit, anyBranch: branches.some((b) => b.position !== null) }),
      position: after ?? before,
      limit,
      branches,
      fusion: { part: r.ranks?.part ?? null, parts: r.ranks?.parts ?? 0, kept: Math.max(limit * 8, 50), score, base: score === null ? null : score / factors.reduce((x, f) => x * f.value, 1), factors },
      rerank: { before, after, top: rerankTop, asked: !!opts.rerank, applied: after !== null && before !== null && before <= rerankTop },
      vectors: { parts: r.facts.parts, ready: r.facts.vectors, otherModel: r.facts.foreign_vectors },
      degraded,
    };
  }

  private remember(key: string, result: SearchResult): void {
    this.cache.set(key, { at: Date.now(), result });
    const max = this.o.cacheSize ?? 1000;
    while (this.cache.size > max) this.cache.delete(this.cache.keys().next().value!);
  }

  private async vaultIndexes(ids: string[]): Promise<Map<string, Pick<Vault, "id" | "vectorIndex">>> {
    if (Date.now() - this.vaultInfoAt > 30_000 || ids.some((id) => !this.vaultInfo.has(id))) {
      const rows = await this.sql<Pick<Vault, "id" | "vectorIndex">[]>`select id, vector_index as "vectorIndex" from vaults`;
      this.vaultInfo = new Map(rows.map((r) => [r.id, r]));
      this.vaultInfoAt = Date.now();
    }
    return this.vaultInfo;
  }

  /**
   * Diagnostics: the execution plan of the search query for this principal and text
   * (EXPLAIN ANALYZE, run inside the reader role like a real search).
   */
  async explain(p: Principal, query: string, opts: SearchOptions = {}): Promise<string[]> {
    const vaults = (opts.vaults ? opts.vaults.filter((v) => p.vaults.includes(v)) : p.vaults).slice().sort();
    const info = await this.vaultIndexes(vaults);
    let qvec: string | null = null;
    if (this.dispatcher) qvec = vectorLiteral((await this.dispatcher.embed([(this.o.queryPrefix ?? "") + query], { priority: 0 })).vectors[0]!);
    const binVaults = qvec ? vaults.filter((v) => info.get(v)?.vectorIndex === "binary") : [];
    const fullVaults = qvec ? vaults.filter((v) => info.get(v)?.vectorIndex === "full") : [];
    const rows = await withReader(this.sql, { ...p, vaults }, (tx) =>
      this.query(tx, { q: query.trim(), qvec, vaults, binVaults, fullVaults, cand: opts.candidates ?? 200, typePrefixes: opts.types?.map((t) => `${t}%`) ?? null, includeSources: opts.includeSources ?? !opts.types, limit: opts.limit ?? 10 }, "explain"),
    );
    return (rows as unknown as Record<string, string>[]).map((r) => r["QUERY PLAN"]!);
  }

  private async query(
    tx: TransactionSql,
    a: { q: string; qvec: string | null; vaults: string[]; binVaults: string[]; fullVaults: string[]; cand: number; typePrefixes: string[] | null; includeSources: boolean; limit: number },
    /** The plan of the query, or the places of one page or document in each branch, instead of the rows. */
    mode: "rows" | "explain" | { target: string } = "rows",
  ): Promise<Row[]> {
    const D = this.o.dims;
    // The compilation of a query with this many partitions takes ~0.5 s, more than the search itself
    await tx`select set_config('jit', 'off', true)`;
    if (a.qvec) {
      // Every partition runs its own HNSW scan and the results are merged: with many vaults
      // each one needs to contribute only a share of the candidates. ef_search is the cost
      // of each scan, so it scales down with the number of partitions (floor 40).
      const partitions = Math.max(1, a.binVaults.length + a.fullVaults.length);
      const ef = Math.max(40, Math.min(400, Math.ceil((a.cand * 2) / partitions)));
      await tx`select set_config('hnsw.ef_search', ${String(ef)}, true),
                     set_config('hnsw.iterative_scan', 'relaxed_order', true)`;
    }
    const vecQ = `$2::halfvec(${D})`;
    /** The query in the three configurations of the chunks. */
    const tsq = (fn: string, param: string) => `(${["italian", "english", "simple"].map((c) => `${fn}('${c}', ${param})`).join(" || ")})`;
    const strict = tsq("websearch_to_tsquery", "$1");
    // One phrase per proper name of the query, written inline like the full-text query (an
    // index condition only so). The names are parameters $14.. : never text in the SQL.
    const names = namesInQuery(a.q);
    const nameQ = names.map((_, i) => tsq("phraseto_tsquery", `$${14 + i}`)).join(" || ");
    const namesCte = names.length
      ? `select c.vault_id, c.id, row_number() over (order by ts_rank_cd(c.tsv, ${nameQ}, 32) desc, c.id) as r
        from chunks c
        where c.vault_id = any($3) and c.tsv @@ (${nameQ})
        order by ts_rank_cd(c.tsv, ${nameQ}, 32) desc, c.id
        limit $6`
      : `select c.vault_id, c.id, 0::bigint as r from chunks c where false`;
    // Some of the words of the query, one index scan per word, all written inline for the same
    // reason. The scans run only when the search for all the words finds little (a condition on
    // no column is checked once, before the scan), and stop at LOOSE_CHUNKS.
    const words = looseWords(a.q);
    const wordQ = words.map((_, i) => tsq("plainto_tsquery", `$${14 + names.length + i}`));
    const looseCte = words.length
      ? `word_hits as materialized (
        ${wordQ
          .map(
            (w, i) => `(select ${i} as w, c.vault_id, c.id from chunks c
          where (select count(*) from fts) < ${FEW_STRICT} and c.vault_id = any($3) and c.tsv @@ ${w}
          limit ${LOOSE_CHUNKS + 1})`,
          )
          .join("\n        union all\n        ")}
      ),
      word_df as (
        select g.w, count(h.w) as df from generate_series(0, ${words.length - 1}) g(w) left join word_hits h on h.w = g.w group by g.w
      ),
      -- rare words say what the question is about; a word of no document counts too, so a question
      -- about something unknown does not match on its common words
      word_weight as (
        select w, df, ln(1 + ${LOOSE_CHUNKS}::float8 / greatest(df, 1)) as weight, sum(df) over (order by df, w) as examined from word_df
      ),
      loose_ids as (
        select distinct h.vault_id, h.id from word_hits h join word_weight w using (w) where w.examined <= ${LOOSE_CHUNKS}
      ),
      loose_scored as (
        -- the title says what every chunk of a page is about, and most of them do not repeat it
        select i.vault_id, i.id, c.tokens, (${wordQ.map((w, i) => `case when x.words @@ ${w} then (select weight from word_weight where w = ${i}) else 0 end`).join(" + ")}) as s
        from loose_ids i join chunks c on c.vault_id = i.vault_id and c.id = i.id
        left join pages p on p.id = c.page_id
        cross join lateral (select c.tsv || to_tsvector('italian', coalesce(p.title, '')) || to_tsvector('simple', coalesce(p.title, '')) as words) x
      ),
      loose as (
        -- after the chunks with all the words; with equal words the shorter text is more about them
        select l.vault_id, l.id, (select count(*) from fts) + row_number() over (order by l.s desc, l.tokens, l.id) as r,
               l.s / (select sum(weight) from word_weight) as share
        from loose_scored l
        where l.s >= ${LOOSE_MIN_WEIGHT} * (select sum(weight) from word_weight)
          and not exists (select 1 from fts f where f.vault_id = l.vault_id and f.id = l.id)
        order by l.s desc, l.tokens, l.id
        limit $6
      )`
      : `loose as (select c.vault_id, c.id, 0::bigint as r, 0::float8 as share from chunks c where false)`;
    const sqlText = `
      with fts as materialized (
        -- the tsquery must be written inline: taken from a joined subquery it is not an index
        -- condition, and Postgres scans every partition sequentially (phase 1 benchmark: 0.9 s)
        -- equal scores are common: the id orders them, or the plan would (and results would
        -- change with the statistics of the partition and from node to node)
        select c.vault_id, c.id,
               row_number() over (order by ts_rank_cd(c.tsv, ${strict}, 32) desc, c.id) as r
        from chunks c
        where c.vault_id = any($3)
          and c.tsv @@ ${strict}
        order by ts_rank_cd(c.tsv, ${strict}, 32) desc, c.id
        limit $6
      ),
      ${looseCte},
      vbin as (
        select vault_id, id, ${vecExpr(D)} <=> ${vecQ} as d from (
          select c.vault_id, c.id, c.embedding from chunks c
          where c.vault_id = any($4) and $11 and c.embedding_model = $13
          order by ${binExpr(D).replaceAll("embedding", "c.embedding")} <~> binary_quantize(${vecQ})
          limit $6
        ) x
      ),
      vfull as (
        select c.vault_id, c.id, ${vecExpr(D).replaceAll("embedding", "c.embedding")} <=> ${vecQ} as d from chunks c
        where c.vault_id = any($5) and $11 and c.embedding_model = $13
        order by ${vecExpr(D).replaceAll("embedding", "c.embedding")} <=> ${vecQ}
        limit $6
      ),
      vec as (
        select vault_id, id, row_number() over (order by d, id) as r
        from (select * from vbin union all select * from vfull) v
        where d <= $12
        order by d, id limit $6
      ),
      names as (
        ${namesCte}
      ),
      titles as (
        select a.vault_id, a.page_id, max(similarity(a.alias_norm, $7)) as s
        from aliases a
        where a.vault_id = any($3) and a.alias_norm % $7
        group by a.vault_id, a.page_id
        order by s desc, a.page_id limit 20
      ),
      fused as (
        select vault_id, id, sum(w / (${RRF_K} + r)) as score, bool_or(src = 'v') as has_vec, bool_or(src = 'n') as name_hit
        from (select vault_id, id, r, 'f' as src, 1::float8 as w from fts
              -- a chunk with some of the words counts for the part it holds
              union all select vault_id, id, r, 'f', share from loose
              union all select vault_id, id, r, 'v', 1 from vec
              union all select vault_id, id, r, 'n', 1 from names) u
        group by vault_id, id
      ),
      ranked as (
        select f.*, c.page_id, c.source_id, c.heading, c.block_id, c.text
        from fused f join chunks c on c.vault_id = f.vault_id and c.id = f.id
        order by f.score desc, f.id
        limit $8
      )
      ${typeof mode === "object" ? RANKS_SQL(`$${14 + names.length + words.length}`) : ROWS_SQL}`;
    return tx.unsafe<Row[]>((mode === "explain" ? "explain (analyze, costs off, summary on) " : "") + sqlText, [
      ftsText(a.q),
      a.qvec,
      a.vaults,
      a.binVaults,
      a.fullVaults,
      a.cand,
      normalizeTitle(a.q),
      Math.max(a.limit * 8, 50),
      a.typePrefixes,
      a.includeSources,
      a.qvec !== null,
      1 - (this.o.minVectorSimilarity ?? 0),
      // invariant 3: only vectors of the query's model are compared (a vault indexed by another
      // model, or with other dimensions, would make the cast to halfvec(D) fail)
      normalizeModelName(this.o.embedModel),
      ...names,
      ...words,
      ...(typeof mode === "object" ? [mode.target] : []),
    ] as never[]);
    // Not prepared on purpose: Postgres switches prepared statements to a generic plan, and the
    // generic plan of this partitioned query was 2-3x slower in the phase 1 benchmark.
  }

  /** Groups chunk rows into page/source hits, with boosts and snippets. */
  private group(rows: Row[], q: string): SearchHit[] {
    const terms = termWeights(queryTerms(q), rows.map((r) => r.text));
    const byKey = new Map<string, SearchHit>();
    for (const r of rows) {
      const kind = r.page_id ? "page" : "source";
      const id = (r.page_id ?? r.source_id)!;
      let h = byKey.get(id);
      if (!h) {
        h = {
          kind,
          id,
          vaultId: r.vault_id,
          title: r.title,
          type: r.type,
          tldr: r.tldr,
          level: kind === "page" ? "I3" : r.has_vec ? "I2" : "I1",
          classification: r.classification,
          tokens: kind === "page" ? r.tokens : 0,
          score: 0,
          cite: id,
          chunks: [],
          matchedTitle: false,
          matchedName: false,
        };
        byKey.set(id, h);
      }
      h.matchedTitle ||= r.title_hit;
      h.matchedName ||= r.name_hit;
      if (!r.id.endsWith(":title")) {
        h.chunks.push({ id: r.id, heading: r.heading, blockId: r.block_id, snippet: r.text, score: Number(r.score) });
        if (kind === "source") h.tokens += estimateTokens(r.text);
      }
      // A page collects the evidence of its chunks: best chunk + a share of the others.
      h.score = Math.max(h.score, Number(r.score)) + (h.chunks.length > 1 ? Number(r.score) * 0.25 : 0);
    }
    for (const h of byKey.values()) {
      h.chunks.sort((a, b) => b.score - a.score);
      // the best chunk shows more: it is the one that answers, and the one the reranker reads
      h.chunks = h.chunks.slice(0, 3).map((c, i) => ({ ...c, snippet: mark(passage(c.snippet, terms, i ? 240 : BEST_PASSAGE), [...terms.keys()]) }));
      if (h.chunks[0]?.blockId) h.cite = `${h.id}#${h.chunks[0].blockId}`;
      // Compiled pages are the preferred answer; raw sources remain the evidence.
      if (h.kind === "page") h.score *= PAGE_BOOST;
      if (h.matchedTitle) h.score *= TITLE_BOOST;
      if (h.matchedName) h.score *= NAME_BOOST;
    }
    return [...byKey.values()].sort((a, b) => b.score - a.score);
  }
}

/** Query words for snippets: lower case, no accents, 3+ characters, 5-letter prefixes (≈ stems). The words that ask are left out. */
export function queryTerms(q: string): string[] {
  const words = (s: string) => [...new Set(normalizeTitle(s).split(" ").filter((w) => w.length >= 3).map((w) => w.slice(0, 5)))];
  const subject = words(looseWords(q).join(" "));
  return subject.length ? subject : words(q);
}

/** Lower case without accents: the same length as the text, or "" when a letter has no such form. */
const plain = (text: string) => {
  const n = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return n.length === text.length ? n : "";
};
const termRe = (t: string) => new RegExp(`(?<![\\p{L}\\p{N}])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "u");

/** Weight of each word: the fewer texts of the result hold it, the more it says which part answers. */
export function termWeights(terms: string[], texts: string[]): Map<string, number> {
  const norm = texts.map((t) => plain(t) || t.toLowerCase());
  return new Map(terms.map((t) => [t, Math.log(1 + Math.max(1, texts.length) / Math.max(1, norm.filter((x) => termRe(t).test(x)).length))]));
}

/**
 * The parts of a text that answer the query, within `width` characters: the lines (or the sentences
 * of a long line) with the rarest words, then the ones next to the best, in the order of the text.
 */
export function passage(text: string, terms: Map<string, number>, width: number): string {
  const whole = text.replace(/\s+/g, " ").trim();
  if (whole.length <= width) return whole;
  const units = text
    .split(/\n+/)
    .flatMap((l) => (l.length > 200 ? l.split(/(?<=[.!?;])\s+/) : [l]))
    .map((u) => u.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const res = [...terms].map(([t, w]) => ({ re: termRe(t), w }));
  const score = units.map((u) => {
    const n = plain(u) || u.toLowerCase();
    return res.reduce((a, t) => a + (t.re.test(n) ? t.w : 0), 0);
  });
  const best = score.indexOf(Math.max(...score));
  // one long sentence, or a table row: the window around the words
  if (units[best]!.length > width) return snippet(units[best]!, [...terms.keys()], width, false);
  const chosen = new Set([best]);
  let left = width - units[best]!.length;
  const take = (i: number) => {
    if (i < 0 || i >= units.length || chosen.has(i) || units[i]!.length + 3 > left) return;
    chosen.add(i);
    left -= units[i]!.length + 3;
  };
  for (const i of units.map((_, i) => i).filter((i) => score[i]! > 0).sort((a, b) => score[b]! - score[a]! || a - b)) take(i);
  for (let d = 1; d < units.length && left > 20; d++) {
    take(best + d);
    take(best - d);
  }
  const order = [...chosen].sort((a, b) => a - b);
  return order.map((i, k) => (k === 0 ? (i > 0 ? "… " : "") : order[k - 1] === i - 1 ? " " : " … ") + units[i]).join("") + (order.at(-1)! < units.length - 1 ? " …" : "");
}

/** A ~240-character window around the densest group of query words; matches marked «...». */
export function snippet(text: string, terms: string[], width = 240, marked = true): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= width && terms.length === 0) return flat;
  const norm = flat.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const positions: number[] = [];
  for (const t of terms) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "gu");
    for (const m of norm.matchAll(re)) positions.push(m.index!);
  }
  positions.sort((a, b) => a - b);
  let start = 0;
  if (positions.length) {
    let best = 0;
    let bestCount = 0;
    for (let i = 0; i < positions.length; i++) {
      let j = i;
      while (j < positions.length && positions[j]! - positions[i]! < width * 0.7) j++;
      if (j - i > bestCount) {
        bestCount = j - i;
        best = positions[i]!;
      }
    }
    start = Math.max(0, best - Math.floor(width * 0.2));
    const space = flat.lastIndexOf(" ", start);
    start = space > 0 && start - space < 20 ? space + 1 : start;
  }
  let out = flat.slice(start, start + width);
  if (start + width < flat.length) out = out.replace(/\s+\S*$/, "") + "…";
  if (start > 0) out = "…" + out;
  return marked ? mark(out, terms) : out;
}

/** The query words of a text between «…». */
function mark(out: string, terms: string[]): string {
  if (terms.length) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])((?:${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})[\\p{L}\\p{N}]*)`, "giu");
    // match on the accent-free copy, mark on the original (same length after NFD folding of Latin text)
    const normOut = out.normalize("NFD").replace(/[̀-ͯ]/g, "");
    if (normOut.length === out.length) {
      let marked = "";
      let last = 0;
      for (const m of normOut.matchAll(re)) {
        marked += out.slice(last, m.index!) + "«" + out.slice(m.index!, m.index! + m[0].length) + "»";
        last = m.index! + m[0].length;
      }
      out = marked + out.slice(last);
    }
  }
  return out;
}
