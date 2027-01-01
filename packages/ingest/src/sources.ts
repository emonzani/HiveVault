import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import type { BlobStore } from "@cb/blobs";
import { bumpVersion, chunkMarkdownAsync, isPersonalOwner, PERSONAL, PersonalClassificationError, withReader, type ChunkOptions, type Principal } from "@cb/brain";
import type { Sql, TransactionSql } from "@cb/db";
import { estimateTokens, newId } from "@cb/shared";

export type SourceOrigin = "upload" | "import" | "link" | "attachment" | "connector";
export type SourceStatus = "stored" | "parsed" | "indexed" | "embedded" | "compiled" | "unsupported" | "failed";

export interface Source {
  id: string;
  vaultId: string;
  sha256: string;
  name: string;
  mime: string;
  size: number;
  status: SourceStatus;
  level: number;
  origin: SourceOrigin;
  path: string | null;
  parentId: string | null;
  title: string | null;
  parserVersion: string | null;
  classification: number;
  priority: number;
  compile: boolean;
  extractedSha: string | null;
  textTokens: number | null;
  taskId: string | null;
  compiledPage: string | null;
  demand: number;
  meta: Record<string, unknown>;
  error: string | null;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** First key of the advisory lock on one file of the raw store. */
const BLOB_LOCK = 727_003;

const COLS = `id, vault_id as "vaultId", sha256, name, mime, size, status, level, origin, path, parent_id as "parentId", title,
  parser_version as "parserVersion", classification, priority, compile, extracted_sha as "extractedSha", text_tokens as "textTokens",
  task_id as "taskId", compiled_page as "compiledPage", demand, meta, error, created_by as "createdBy", created_at as "createdAt",
  updated_at as "updatedAt"`;

export interface NewSource {
  vaultId: string;
  name: string;
  origin: SourceOrigin;
  path?: string | null;
  parentId?: string | null;
  classification?: number;
  priority?: number;
  compile?: boolean;
  createdBy?: string | null;
  meta?: Record<string, unknown>;
}

/** A new or known source; `source: null` is a known source the caller may not read. */
export type CreatedSource = { source: Source; created: boolean } | { source: null; created: false };

/** Parsers of email files. */
export const EMAIL_PARSERS = new Set(["eml", "msg", "mbox", "pst"]);
/** Lowest classification of an email and of its attachments: riservato. */
export const EMAIL_MIN_CLASSIFICATION = 2;
/** Files of mail programs by name: the level is set before the first read of the content. */
const MAIL_FILE = /\.(?:eml|msg|mbox|pst|ost)$/i;

/** Max nesting of attachments (an email with a ZIP with an email with ...). */
export const MAX_DEPTH = 4;
/**
 * Most that one uploaded file may become (archives, mailboxes, attachments, at every level): files,
 * bytes, and the time to read the slow ones (more than 10 s each).
 */
export const TREE_LIMITS = { files: 200_000, bytes: 10 * 1024 ** 3, ms: 60 * 60_000 };

export class SourceStore {
  constructor(
    readonly sql: Sql,
    readonly blobs: BlobStore,
  ) {}

  /**
   * Stores the original file (L0, encrypted) and registers it. The same content in the same
   * vault is one source: `created: false` returns the existing one.
   *
   * `reader`: who asks. A person or an API account gets an existing source only when it may read
   * it (RLS); otherwise its file becomes a source of its own (`copy`), with no sign of the other
   * one, which does not change. An attachment of the same parent is the parent's own earlier
   * insert (a parse that ran again); one that is a hidden source of another parent gives
   * `{ source: null, created: false }`. "system": jobs that see every source.
   */
  create(data: Readable | Buffer, s: NewSource, reader: "system"): Promise<{ source: Source; created: boolean }>;
  create(data: Readable | Buffer, s: NewSource, reader: Principal | "system"): Promise<CreatedSource>;
  async create(data: Readable | Buffer, s: NewSource, reader: Principal | "system"): Promise<CreatedSource> {
    const [vault] = await this.sql<{ dc: number; owner: string | null }[]>`select default_classification as dc, owner from vaults where id = ${s.vaultId}`;
    if (!vault) throw new Error(`vault ${s.vaultId} not found`);
    const asked = s.classification ?? vault.dc;
    // from the first moment: until the parser runs, or when it fails, the original can be downloaded
    const classification = MAIL_FILE.test(s.name) ? Math.max(asked, EMAIL_MIN_CLASSIFICATION) : asked;
    if (classification === PERSONAL && !isPersonalOwner(vault.owner)) throw new PersonalClassificationError();
    const put = await this.blobs.put(s.vaultId, data);
    const insert = (copy: number) => this.sql<Source[]>`
      insert into sources (id, vault_id, sha256, copy, name, mime, size, origin, path, parent_id, classification, priority, compile, created_by, meta)
      values (${newId("src")}, ${s.vaultId}, ${put.sha256}, ${copy}, ${s.name.slice(0, 500)}, 'application/octet-stream', ${put.size}, ${s.origin},
              ${s.path ?? null}, ${s.parentId ?? null}, ${classification}, ${s.priority ?? 1}, ${s.compile ?? false},
              ${s.createdBy ?? null}, ${this.sql.json((s.meta ?? {}) as never)})
      on conflict (vault_id, sha256, copy) do nothing
      returning ${this.sql.unsafe(COLS)}`;
    let existing: Source | undefined;
    let copy = 0;
    // again when the known source is deleted, or another copy is added, between the statements
    for (let attempt = 0; !existing; attempt++) {
      const [row] = await insert(copy);
      if (row) {
        try {
          await this.keepBlob(s.vaultId, put.sha256, Buffer.isBuffer(data) ? data : null);
        } catch (e) {
          await this.sql`delete from sources where id = ${row.id}`;
          throw e;
        }
        return { source: row, created: true };
      }
      if (attempt >= 5) throw new Error("the source changed while it was stored");
      const known = await this.sql<(Source & { copy: number })[]>`select ${this.sql.unsafe(COLS)}, copy from sources where vault_id = ${s.vaultId} and sha256 = ${put.sha256} order by copy`;
      if (reader === "system") {
        existing = known[0];
        continue;
      }
      const seen = known.length ? new Set((await withReader(this.sql, reader, (tx) => tx<{ id: string }[]>`select id from sources where id = any(${known.map((k) => k.id)})`)).map((k) => k.id)) : new Set<string>();
      existing = known.find((k) => (s.parentId && k.parentId === s.parentId) || seen.has(k.id));
      if (existing || !known.length) continue;
      if (s.parentId) return { source: null, created: false };
      copy = known.at(-1)!.copy + 1;
    }
    // asking again to compile a known source is a request to compile it
    if (s.compile && !existing!.compile) await this.sql`update sources set compile = true where id = ${existing!.id}`;
    // an upload of bytes that an import or a connector brought: the source is now the person's,
    // and stays when that file goes from its folder (sourceInUse, dropReplaced)
    const adopted = s.origin === "upload" && (existing!.origin === "import" || existing!.origin === "connector");
    if (adopted) await this.sql`update sources set origin = 'upload' where id = ${existing!.id}`;
    return { source: { ...existing!, compile: existing!.compile || !!s.compile, origin: adopted ? "upload" : existing!.origin }, created: false };
  }

  /**
   * The level of a new version of a document: the one of its job (null: the default of the vault), and
   * never below the version it replaces, which somebody can have raised.
   */
  async levelOver(vaultId: string, level: number | null | undefined, previous: string[]): Promise<number | undefined> {
    if (!previous.length) return level ?? undefined;
    const [r] = await this.sql<{ dc: number; prev: number | null }[]>`
      select default_classification as dc, (select max(classification) from sources where vault_id = ${vaultId} and id = any(${previous})) as prev
      from vaults where id = ${vaultId}`;
    return Math.max(level ?? r?.dc ?? 0, r?.prev ?? 0);
  }

  async get(id: string): Promise<Source | undefined> {
    const [r] = await this.sql<Source[]>`select ${this.sql.unsafe(COLS)} from sources where id = ${id}`;
    return r;
  }

  async list(vaultId: string, o: { status?: string; limit?: number; beforeCreated?: Date } = {}): Promise<Source[]> {
    return this.sql<Source[]>`
      select ${this.sql.unsafe(COLS)} from sources
      where vault_id = ${vaultId} and (${o.status ?? null}::text is null or status = ${o.status ?? null})
        and (${o.beforeCreated ?? null}::timestamptz is null or created_at < ${o.beforeCreated ?? null})
      order by created_at desc limit ${Math.min(o.limit ?? 100, 1000)}`;
  }

  async depth(id: string): Promise<number> {
    const [r] = await this.sql<{ d: number }[]>`
      with recursive up(id, parent_id, d) as (
        select id, parent_id, 0 from sources where id = ${id}
        union all select s.id, s.parent_id, up.d + 1 from sources s join up on s.id = up.parent_id where up.d < 20)
      select max(d)::int as d from up`;
    return r?.d ?? 0;
  }

  /** The first ancestor of `id` with the files and bytes its tree has produced so far (itself included). */
  async tree(id: string): Promise<{ root: string; files: number; bytes: number; ms: number }> {
    const [r] = await this.sql<{ root: string; files: number; bytes: string; ms: string }[]>`
      with recursive up(id, parent_id, d) as (
        select id, parent_id, 0 from sources where id = ${id}
        union all select s.id, s.parent_id, up.d + 1 from sources s join up on s.id = up.parent_id where up.d < 20)
      select s.id as root, 1 + coalesce((s.meta->'tree'->>'files')::int, 0) as files,
             s.size + coalesce((s.meta->'tree'->>'bytes')::bigint, 0) as bytes, coalesce((s.meta->'tree'->>'ms')::bigint, 0) as ms
      from up join sources s on s.id = up.id order by up.d desc limit 1`;
    return { root: r?.root ?? id, files: r?.files ?? 1, bytes: Number(r?.bytes ?? 0), ms: Number(r?.ms ?? 0) };
  }

  /**
   * Counts files produced from `root`. A counter, not a count of the rows: a mailbox has a
   * message for each task, and each would read the whole tree again.
   */
  async growTree(root: string, files: number, bytes: number): Promise<void> {
    await this.sql`
      update sources set meta = meta || jsonb_build_object('tree', coalesce(meta->'tree', '{}') || jsonb_build_object(
        'files', coalesce((meta->'tree'->>'files')::int, 0) + ${files}::int,
        'bytes', coalesce((meta->'tree'->>'bytes')::bigint, 0) + ${bytes}::bigint))
      where id = ${root}`;
  }

  /** Adds the time taken to read a file of the tree of `root`. */
  async spend(root: string, ms: number): Promise<void> {
    await this.sql`
      update sources set meta = meta || jsonb_build_object('tree', coalesce(meta->'tree', '{}') || jsonb_build_object(
        'ms', greatest(0, coalesce((meta->'tree'->>'ms')::bigint, 0) + ${Math.round(ms)}::bigint)))
      where id = ${root}`;
  }

  async update(id: string, patch: Partial<Record<"status" | "level" | "mime" | "parser_version" | "title" | "extracted_sha" | "text_tokens" | "task_id" | "compiled_page" | "error" | "compile", unknown>>, meta?: Record<string, unknown>): Promise<void> {
    const set: Record<string, unknown> = { ...patch, updated_at: new Date() };
    await this.sql`update sources set ${this.sql(set as never)} where id = ${id}`;
    if (meta) await this.sql`update sources set meta = meta || ${this.sql.json(meta as never)} where id = ${id}`;
  }

  /** Classification of a source and of its chunks (search and RLS read the chunks). */
  async setClassification(id: string, classification: number): Promise<void> {
    await this.sql.begin(async (tx) => {
      const [s] = await tx<{ vaultId: string }[]>`update sources set classification = ${classification}, updated_at = now() where id = ${id} returning vault_id as "vaultId"`;
      if (s) await tx`update chunks set classification = ${classification} where vault_id = ${s.vaultId} and source_id = ${id}`;
    });
  }

  /**
   * The files of the sources `ids` in the raw store: original, extracted text, and the pieces an
   * unfinished task left (OCR parts, a text replaced by a newer one).
   */
  async blobsOf(ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    const rows = await this.sql<{ sha: string }[]>`
      select sha256 as sha from sources where id = any(${ids})
      union select extracted_sha from sources where id = any(${ids}) and extracted_sha is not null
      union select jsonb_array_elements_text(coalesce(t.state->'ocr'->'parts', '[]') || coalesce(t.state->'leftover', '[]'))
        from tasks t where t.input->>'sourceId' = any(${ids})`;
    return rows.map((r) => r.sha);
  }

  private async lockBlob(tx: TransactionSql, vaultId: string, sha: string): Promise<void> {
    await tx`select pg_advisory_xact_lock(${BLOB_LOCK}::int, hashtext(${`${vaultId}/${sha}`}))`;
  }

  /**
   * After a row that names a file already in the store: `dropBlobs` of an earlier source with the
   * same content may have found the file unused just before, and deleted it. Then `data` is stored
   * again (null: a stream already read, the caller must send it again).
   */
  async keepBlob(vaultId: string, sha: string, data: Buffer | string | null): Promise<void> {
    await this.sql.begin(async (tx) => {
      await this.lockBlob(tx, vaultId, sha);
      if (await this.blobs.has(vaultId, sha)) return;
      if (data === null) throw new Error("Lo stesso file veniva eliminato in questo momento: caricalo di nuovo.");
      await this.blobs.put(vaultId, data);
    });
  }

  /** Deletes the blobs that no source of the vault uses any more; returns how many. */
  async dropBlobs(vaultId: string, shas: string[]): Promise<number> {
    let n = 0;
    for (const sha of shas) {
      await this.sql.begin(async (tx) => {
        await this.lockBlob(tx, vaultId, sha);
        const used = await tx`select 1 from sources where vault_id = ${vaultId} and (sha256 = ${sha} or extracted_sha = ${sha}) limit 1`;
        if (used.length) return;
        await this.blobs.delete(vaultId, sha);
        n++;
      });
    }
    return n;
  }

  async readBlob(vaultId: string, sha: string): Promise<Buffer> {
    const s = await this.blobs.get(vaultId, sha);
    const parts: Buffer[] = [];
    for await (const c of s) parts.push(c as Buffer);
    return Buffer.concat(parts);
  }

  /**
   * Replaces the chunks of a source (I1). Embeddings of unchanged text are kept. One
   * transaction, then the vault version changes (search caches see the new text).
   *
   * The version is bumped after the commit, not inside the transaction: the vault row is a
   * hot row (every ingest task of the vault updates it); inside the transaction its lock
   * would serialize all concurrent ingestions of a vault for the whole chunk write.
   */
  async writeChunks(src: Source, markdown: string, lang: string, opts: ChunkOptions = {}): Promise<number> {
    const chunks = await chunkMarkdownAsync(markdown, opts);
    const n = await this.sql.begin(async (tx) => {
      // the classification of now, not the one the caller read: it can be raised meanwhile. The
      // lock makes a change wait, and then find these chunks
      const [cur] = await tx<{ classification: number }[]>`select classification from sources where id = ${src.id} for share`;
      const classification = cur?.classification ?? src.classification;
      const old = await tx<{ hash: string; embedding: string | null; embedding_model: string | null }[]>`
        delete from chunks where vault_id = ${src.vaultId} and source_id = ${src.id}
        returning hash, embedding::text as embedding, embedding_model`;
      const kept = new Map(old.filter((o) => o.embedding).map((o) => [o.hash, o]));
      const regconfig = lang === "english" ? "english" : lang === "simple" ? "simple" : "italian";
      const rows = chunks.map((c) => {
        const hash = createHash("sha256").update(c.text).digest("hex");
        const k = kept.get(hash);
        return {
          vault_id: src.vaultId,
          id: `${src.id}:${c.ord}`,
          source_id: src.id,
          block_id: c.blockId,
          heading: c.heading,
          ord: c.ord,
          text: c.text,
          tokens: c.tokens,
          lang: regconfig,
          hash,
          classification,
          embedding: k?.embedding ?? null,
          embedding_model: k?.embedding_model ?? null,
        };
      });
      for (let i = 0; i < rows.length; i += 500) await tx`insert into chunks ${tx(rows.slice(i, i + 500) as never)}`;
      return rows.length;
    });
    await bumpVersion(this.sql, src.vaultId);
    return n as number;
  }

  async chunks(src: Source): Promise<{ id: string; ord: number; heading: string; text: string; tokens: number; hash: string }[]> {
    return this.sql`
      select id, ord, heading, text, tokens, hash from chunks where vault_id = ${src.vaultId} and source_id = ${src.id} order by ord`;
  }

  /** A row of the vault timeline; `classification`: of what the title names (readers see only what they may). */
  async log(vaultId: string, kind: string, title: string, ref: string | null, data: Record<string, unknown> | undefined, classification: number): Promise<void> {
    await this.sql`
      insert into vault_log (vault_id, kind, title, ref, data, classification)
      values (${vaultId}, ${kind}, ${title.slice(0, 300)}, ${ref}, ${data ? this.sql.json(data as never) : null}, ${classification})`;
  }
}

export const estimate = estimateTokens;
