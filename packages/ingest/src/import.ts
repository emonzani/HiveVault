/**
 * Bulk import from a folder or a mounted share (plan §4.4), as a durable task:
 *
 *   scan    walk the tree; one row per file in import_files (size + mtime). A file is
 *           "pending" when it is new or changed since the last scan: a rescan reads only them.
 *   store   in batches: read -> encrypted blob (dedup) -> source -> ingest task (background
 *           priority). Rate limit (files/s), time window ("19:00-07:00"), pause and cancel are
 *           checked between batches; every batch is a checkpoint.
 *
 * Sync (migration 020): a job with `syncMinutes` sleeps after the store phase and scans again.
 * A changed file replaces its earlier source (`meta.replacedBy`, deleted by `dropReplaced` once
 * the new one is ready). A file not found by a complete scan becomes "gone"; with
 * `removeMissing` its source is deleted, unless that is a mass change (`isMassChange`): then an
 * administrator confirms (`ImportService.removeMissing`), and a checkpoint is saved first.
 * A scan that could not read a folder, or found no file at all (a share not mounted), marks
 * nothing as gone.
 *
 * Safety: the root must be inside one of the allowed import roots (IMPORT_ROOTS), resolved
 * through symlinks — an admin cannot import arbitrary server files (the master key!).
 */
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, readlink, realpath, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { CheckpointStore, isMassChange, PageStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { createLogger, newId } from "@cb/shared";
import { defineTask, submitTask, type TaskDefinition, type TaskEngine } from "@cb/tasks";
import type { IngestTask } from "./pipeline.ts";
import type { SourceStore } from "./sources.ts";

const log = createLogger("ingest.import");

export interface ImportJob {
  id: string;
  vaultId: string;
  root: string;
  include: string[];
  exclude: string[];
  classification: number;
  maxFileBytes: number;
  filesPerSec: number | null;
  windowHours: string | null;
  compile: boolean;
  /** Minutes between two scans; null: the job scans once (and again on request). */
  syncMinutes: number | null;
  /** Delete the sources of files that are no longer in the folder. */
  removeMissing: boolean;
  status: "queued" | "running" | "paused" | "done" | "failed" | "cancelled";
  taskId: string | null;
  stats: ImportStats;
  error: string | null;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export interface ImportStats {
  scanned?: number;
  pending?: number;
  stored?: number;
  duplicates?: number;
  skipped?: number;
  errors?: number;
  bytes?: number;
  filesPerSec?: number;
  scanSeconds?: number;
  etaSeconds?: number | null;
  /** Files no longer in the folder (last complete scan). */
  gone?: number;
  /** Sources of gone files deleted, and held for an administrator (mass change). */
  removed?: number;
  goneHeld?: number;
  /** Earlier versions of changed files, replaced. */
  replaced?: number;
  /** The scan could not read every folder: nothing was marked as gone. */
  incomplete?: boolean;
  nextSyncAt?: string | null;
}

const JOB_COLS = `id, vault_id as "vaultId", root, include, exclude, classification, max_file_bytes as "maxFileBytes",
  files_per_sec as "filesPerSec", window_hours as "windowHours", compile, sync_minutes as "syncMinutes", remove_missing as "removeMissing", status, task_id as "taskId", stats, error,
  created_by as "createdBy", created_at as "createdAt", updated_at as "updatedAt", started_at as "startedAt", finished_at as "finishedAt"`;

/** Glob to RegExp: `**` any depth, `*` within a segment, `?` one character. Case-insensitive. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

const JUNK = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|~\$[^/]*|\.~lock\.[^/]*|\$RECYCLE\.BIN\/.*|System Volume Information\/.*)$/i;

/** "19:00-07:00": is `now` inside? (the window can cross midnight) */
function inWindow(w: string | null, now = new Date()): boolean {
  if (!w) return true;
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(w);
  if (!m) return true;
  const s = Number(m[1]) * 60 + Number(m[2]);
  const e = Number(m[3]) * 60 + Number(m[4]);
  const t = now.getHours() * 60 + now.getMinutes();
  return s <= e ? t >= s && t < e : t >= s || t < e;
}
function nextWindowStart(w: string, now = new Date()): Date {
  const m = /^(\d{1,2}):(\d{2})/.exec(w)!;
  const d = new Date(now);
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (d <= now) d.setDate(d.getDate() + 1);
  return d;
}

/** Paths compared as the default file system of the platform does: without case on Windows and macOS. */
function norm(p: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p;
}

/** `p` is inside the folder `dir`. */
function inside(p: string, dir: string): boolean {
  return norm(p).startsWith(norm(dir.endsWith(path.sep) ? dir : dir + path.sep));
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Path of an open file or folder as the kernel names it (Linux /proc); undefined without /proc. */
async function procPath(fh: FileHandle): Promise<string | undefined> {
  if (process.platform !== "linux") return undefined;
  return readlink(`/proc/self/fd/${fh.fd}`).catch(() => undefined);
}

/**
 * Linux: the folders above the open folder `dir` have the names of the components of `root`.
 * Every lookup starts from `dir` through /proc, so a folder of the path that was a symlink while
 * `dir` was opened fails the check even if it is a folder again when the check runs.
 */
async function reachedThrough(dir: FileHandle, st: BigIntStats, root: string): Promise<boolean> {
  let up = `/proc/self/fd/${dir.fd}`;
  let cur = st;
  for (const name of root.split("/").filter(Boolean).reverse()) {
    if (!sameFile(await lstat(`${up}/../${name}`, { bigint: true }), cur)) return false;
    up += "/..";
    cur = await stat(up, { bigint: true });
  }
  return sameFile(cur, await stat("/", { bigint: true }));
}

/**
 * Opens a scanned file for the store phase. The share can change after the scan: the file, a
 * folder on its path or a folder above the root can become a symlink to a file outside the
 * import (the server's .env, another share).
 *
 * The root is opened as a folder and must be the stored root, reached without a symlink. The
 * file is opened without following a final symlink and without waiting on a FIFO, and must be a
 * regular file inside the root. On Linux both paths are the kernel's names of the open handles
 * (/proc), so the letter case of the stored root does not matter. Elsewhere both are real paths,
 * compared without case on Windows and macOS.
 */
export async function openImportFile(root: string, relPath: string): Promise<FileHandle> {
  // Windows has no O_DIRECTORY / O_NOFOLLOW / O_NONBLOCK: there the path checks below refuse a symlink that leads out of the root
  const dir = await open(root, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const ds = await dir.stat({ bigint: true });
    const realRoot = await realpath(root);
    const proc = (await procPath(dir)) !== undefined;
    const isRoot =
      ds.isDirectory() && norm(realRoot) === norm(root) && sameFile(await stat(root, { bigint: true }), ds) && (!proc || (await reachedThrough(dir, ds, root)));
    if (!isRoot) throw new Error("the import folder changed after the import was created");
    const abs = path.join(root, relPath);
    const fh = await open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const st = await fh.stat({ bigint: true });
      if (!st.isFile()) throw new Error("not a regular file");
      const [file, folder] = proc ? [await procPath(fh), await procPath(dir)] : [await realPathOf(abs, st), realRoot];
      if (file === undefined || folder === undefined || !inside(file, folder)) throw new Error("the file is outside the import folder");
      return fh;
    } catch (e) {
      await fh.close();
      throw e;
    }
  } finally {
    await dir.close();
  }
}

/** Real path of `abs`, if it is still the open file with stats `st`. */
async function realPathOf(abs: string, st: BigIntStats): Promise<string> {
  const real = await realpath(abs);
  if (!sameFile(await lstat(real, { bigint: true }), st)) throw new Error("the file changed while it was opened");
  return real;
}

export interface ImportDeps {
  sql: Sql;
  store: SourceStore;
  ingestTask: IngestTask;
  /** Allowed import roots (absolute). Empty = imports disabled. */
  roots: string[];
  batch?: number;
  /** Task name (default "import-folder"). */
  name?: string;
  /** Files stored in parallel inside a batch (default 16). */
  concurrency?: number;
  /** Deletes a source with its children and compiled page (`IngestService.remove`); without it, gone files keep their sources. */
  remove?: (sourceId: string) => Promise<unknown>;
}

/**
 * True when a source must stay although one file that had it is gone: the same bytes are one
 * source, so another import file, a connector item or an upload (any other origin) may still
 * have it. Shared by the import and the connector removal.
 */
export async function sourceInUse(sql: Sql, sourceId: string): Promise<boolean> {
  const [r] = await sql<{ used: boolean }[]>`
    select exists(select 1 from import_files where source_id = ${sourceId} and status <> 'gone')
        or exists(select 1 from connector_items where source_id = ${sourceId} and status <> 'gone')
        or exists(select 1 from sources where id = ${sourceId} and origin not in ('import', 'connector')) as used`;
  return !!r?.used;
}

/**
 * Deletes the sources of the files of a job that are no longer in its folder. A removal of more
 * than a fifth of the vault (`isMassChange`) needs `confirm`; confirmed, a checkpoint of the
 * vault is saved first. A source that other pages cite stays (the error of `remove`).
 */
export async function removeMissing(
  sql: Sql,
  jobId: string,
  remove: (sourceId: string) => Promise<unknown>,
  o: { confirm?: boolean; by?: string | null } = {},
): Promise<{ removed: number; kept: number; held: number }> {
  const [j] = await sql<{ vaultId: string; root: string }[]>`select vault_id as "vaultId", root from import_jobs where id = ${jobId}`;
  if (!j) throw new ImportError("Import non trovato.");
  const gone = await sql<{ rel_path: string; source_id: string }[]>`
    select rel_path, source_id from import_files where job_id = ${jobId} and status = 'gone' and source_id is not null order by rel_path`;
  if (!gone.length) return { removed: 0, kept: 0, held: 0 };
  const [{ total }] = (await sql`select count(*)::int as total from sources where vault_id = ${j.vaultId} and parent_id is null`) as unknown as [{ total: number }];
  if (isMassChange(total, gone.length)) {
    if (!o.confirm) return { removed: 0, kept: 0, held: gone.length };
    await new CheckpointStore(sql, new PageStore(sql)).create(j.vaultId, `Prima di togliere ${gone.length} file non più presenti nella cartella importata`, { by: o.by ?? null, kind: "auto" });
  }
  let removed = 0;
  let kept = 0;
  for (const g of gone) {
    // another job, a connector or an upload may share the source (same bytes): it stays, this file lets go of it
    const shared = await sourceInUse(sql, g.source_id);
    try {
      if (!shared) {
        await remove(g.source_id);
        removed++;
      }
    } catch (e) {
      kept++;
      log.info("gone file kept", { job: jobId, path: g.rel_path, reason: String((e as Error).message ?? e) });
      await sql`update import_files set reason = ${`kept: ${String((e as Error).message ?? e)}`.slice(0, 300)} where job_id = ${jobId} and rel_path = ${g.rel_path}`;
      continue;
    }
    await sql`update import_files set source_id = null, reason = ${shared ? "shared" : "removed"} where job_id = ${jobId} and rel_path = ${g.rel_path}`;
  }
  return { removed, kept, held: 0 };
}

export type ImportTask = TaskDefinition<{ jobId: string }, { phaseStarted?: number }, { stored: number }>;

export function defineImportTask(d: ImportDeps): ImportTask {
  const batch = d.batch ?? 200;
  const sql = d.sql;
  const job = async (id: string) => (await sql<ImportJob[]>`select ${sql.unsafe(JOB_COLS)} from import_jobs where id = ${id}`)[0];
  const setStats = (id: string, s: ImportStats) => sql`update import_jobs set stats = stats || ${sql.json(s as never)}, updated_at = now() where id = ${id}`;

  return defineTask<{ jobId: string }, { phaseStarted?: number }, { stored: number }>({
    name: d.name ?? "import-folder",
    version: 1,
    firstPhase: "scan",
    maxAttempts: 10,
    initial: () => ({}),
    phases: {
      scan: async (c) => {
        const j = await job(c.task.input.jobId);
        if (!j || j.status === "cancelled") return c.done({ stored: 0 });
        if (j.status === "paused") return c.sleepUntil(new Date(Date.now() + 15_000), "scan", c.task.state);
        const run = await sql`update import_jobs set status = 'running', started_at = coalesce(started_at, now()), error = null, updated_at = now() where id = ${j.id} and status not in ('paused', 'cancelled')`;
        if (!run.count) return c.next("scan", c.task.state); // paused or cancelled just now
        const t0 = Date.now();
        // files seen by this scan get seen_at >= scanStart; the others are no longer in the folder
        const [{ scanStart }] = (await sql`select clock_timestamp() as "scanStart"`) as unknown as [{ scanStart: Date }];
        let unreadable = 0;
        const include = j.include.map(globToRegExp);
        const exclude = j.exclude.map(globToRegExp);
        let scanned = 0;
        let rows: { job_id: string; rel_path: string; size: number; mtime_ms: number; status: string; reason: string | null }[] = [];
        const flush = async () => {
          if (!rows.length) return;
          const r = rows;
          rows = [];
          await sql`
            insert into import_files ${sql(r as never)}
            on conflict (job_id, rel_path) do update set
              status = case
                when import_files.size <> excluded.size or import_files.mtime_ms <> excluded.mtime_ms then excluded.status
                -- a rescan retries errors; a file is back; the size limit may have changed
                when import_files.status in ('error', 'gone', 'skipped') then excluded.status
                else import_files.status end,
              size = excluded.size, mtime_ms = excluded.mtime_ms, reason = excluded.reason, seen_at = now()`;
          await setStats(j.id, { scanned });
        };
        const stack = [""];
        while (stack.length) {
          c.signal.throwIfAborted();
          const rel = stack.pop()!;
          let dir;
          try {
            dir = await opendir(path.join(j.root, rel));
          } catch (e) {
            log.warn("cannot read folder", { job: j.id, folder: rel, error: String(e) });
            unreadable++;
            continue;
          }
          for await (const ent of dir) {
            const p = rel ? `${rel}/${ent.name}` : ent.name;
            if (ent.isDirectory()) {
              if (!JUNK.test(`${p}/x`)) stack.push(p);
              continue;
            }
            if (!ent.isFile()) continue; // no symlinks, devices, sockets
            if (JUNK.test(p) || (include.length && !include.some((r) => r.test(p))) || exclude.some((r) => r.test(p))) continue;
            let st;
            try {
              st = await stat(path.join(j.root, p));
            } catch (e) {
              // gone since the listing, or present but not readable now: only the first is a deletion
              if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
                log.warn("cannot read file", { job: j.id, path: p, error: String(e) });
                unreadable++;
              }
              continue;
            }
            scanned++;
            const tooLarge = st.size > j.maxFileBytes;
            rows.push({ job_id: j.id, rel_path: p, size: st.size, mtime_ms: Math.floor(st.mtimeMs), status: tooLarge ? "skipped" : st.size === 0 ? "skipped" : "pending", reason: tooLarge ? "too_large" : st.size === 0 ? "empty" : null });
            if (rows.length >= 2000) await flush();
          }
        }
        await flush();
        // only a complete scan says a file is gone: an unreadable folder or an empty root (a share
        // not mounted) would else make every file of the vault look deleted
        const complete = unreadable === 0 && scanned > 0;
        if (complete) {
          await sql`update import_files set status = 'gone', reason = 'missing' where job_id = ${j.id} and seen_at < ${scanStart} and status <> 'gone'`;
        } else log.warn("incomplete scan: no file marked as gone", { job: j.id, scanned, unreadable });
        const [{ pending, gone }] = (await sql`
          select count(*) filter (where status = 'pending')::int as pending, count(*) filter (where status = 'gone')::int as gone
          from import_files where job_id = ${j.id}`) as unknown as [{ pending: number; gone: number }];
        await setStats(j.id, { scanned, pending, gone, incomplete: !complete, nextSyncAt: null, scanSeconds: Math.round((Date.now() - t0) / 1000) });
        log.info("scan done", { job: j.id, scanned, pending, gone });
        return c.next("store", { phaseStarted: Date.now() });
      },

      store: async (c) => {
        const j = await job(c.task.input.jobId);
        if (!j || j.status === "cancelled") {
          await sql`update import_jobs set finished_at = now(), updated_at = now() where id = ${c.task.input.jobId}`;
          return c.done({ stored: 0 });
        }
        if (j.status === "paused") return c.sleepUntil(new Date(Date.now() + 15_000), "store", c.task.state);
        if (!inWindow(j.windowHours)) return c.sleepUntil(nextWindowStart(j.windowHours!), "store", c.task.state);

        const files = await sql<{ rel_path: string; prev: string | null }[]>`
          select rel_path, source_id as prev from import_files where job_id = ${j.id} and status = 'pending' order by rel_path limit ${batch}`;
        if (!files.length) {
          let removal: { removed: number; held: number } = { removed: 0, held: 0 };
          if (j.removeMissing && d.remove) removal = await removeMissing(sql, j.id, d.remove);
          const s = await sql<{ status: string; n: number }[]>`select status, count(*)::int as n from import_files where job_id = ${j.id} group by status`;
          const by = Object.fromEntries(s.map((r) => [r.status, r.n]));
          const nextSync = j.syncMinutes ? new Date(Date.now() + j.syncMinutes * 60_000) : null;
          await setStats(j.id, {
            pending: 0, stored: by.stored ?? 0, skipped: by.skipped ?? 0, errors: by.error ?? 0, gone: by.gone ?? 0, etaSeconds: 0,
            removed: (j.stats.removed ?? 0) + removal.removed, goneHeld: removal.held, nextSyncAt: nextSync?.toISOString() ?? null,
          });
          const end = await sql`update import_jobs set status = 'done', finished_at = now(), updated_at = now() where id = ${j.id} and status not in ('paused', 'cancelled')`;
          if (!end.count) return c.next("store", c.task.state); // paused or cancelled just now
          await d.store.log(j.vaultId, "import", "Import completato", j.id, { ...by, ...removal }, j.classification);
          if (removal.held) await d.store.log(j.vaultId, "import", `${removal.held} file non più presenti nella cartella importata: la rimozione aspetta la conferma di un amministratore`, j.id, { held: removal.held }, j.classification);
          // sync: the same task scans again later (cancel ends it: the scan finds the job cancelled)
          if (nextSync) return c.sleepUntil(nextSync, "scan", {});
          return c.done({ stored: by.stored ?? 0 });
        }
        const t0 = Date.now();
        let stored = 0;
        let duplicates = 0;
        let replaced = 0;
        let errors = 0;
        let bytes = 0;
        // Files of a batch are stored in parallel (I/O bound: read, encrypt, write, 4 small
        // queries). With a rate limit the files go one by one, paced.
        const concurrency = j.filesPerSec ? 1 : (d.concurrency ?? 16);
        let next = 0;
        const one = async (f: { rel_path: string; prev: string | null }) => {
          c.signal.throwIfAborted();
          let fh: FileHandle | undefined;
          try {
            fh = await openImportFile(j.root, f.rel_path);
            // a job of an administrator on the server folders (IMPORT_ROOTS): it sees every source
            const { source, created } = await d.store.create(fh.createReadStream({ autoClose: false }), {
              vaultId: j.vaultId,
              name: path.basename(f.rel_path),
              origin: "import",
              path: f.rel_path,
              classification: await d.store.levelOver(j.vaultId, j.classification, f.prev ? [f.prev] : []),
              priority: 2,
              compile: j.compile,
              createdBy: j.createdBy,
              meta: { importJob: j.id },
            }, "system");
            if (created || (source.level === 0 && !source.taskId)) { // no task: a crash came right after the creation
              const t = await submitTask(sql, d.ingestTask, { sourceId: source.id }, { requestId: `ingest:${source.id}:${source.sha256}`, priority: 2 });
              await sql`update sources set task_id = ${t.id} where id = ${source.id} and task_id is null`;
            }
            if (!created) {
              duplicates++;
              // the file came back to an earlier content: that source is current again
              await sql`update sources set meta = meta - 'replacedBy' - 'keep' where id = ${source.id} and meta ? 'replacedBy'`;
            }
            // a changed file: its earlier version goes once the new one is ready (dropReplaced), unless another file still has it
            if (f.prev && f.prev !== source.id) {
              await sql`update sources set meta = meta || ${sql.json({ replacedBy: source.id } as never)}
                        where id = ${f.prev} and not exists (select 1 from import_files where source_id = ${f.prev} and status <> 'gone' and not (job_id = ${j.id} and rel_path = ${f.rel_path}))`;
              replaced++;
            }
            await sql`update import_files set status = 'stored', sha256 = ${source.sha256}, source_id = ${source.id}, reason = ${created ? null : "duplicate"} where job_id = ${j.id} and rel_path = ${f.rel_path}`;
            stored++;
            bytes += source.size;
          } catch (e) {
            errors++;
            await sql`update import_files set status = 'error', reason = ${String((e as Error).message ?? e).slice(0, 300)} where job_id = ${j.id} and rel_path = ${f.rel_path}`;
          } finally {
            await fh?.close();
          }
          if (j.filesPerSec) {
            const wait = (stored + errors) * (1000 / j.filesPerSec) - (Date.now() - t0);
            if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(concurrency, files.length) }, async () => {
            while (next < files.length) await one(files[next++]!);
          }),
        );
        const [{ pending }] = (await sql`select count(*)::int as pending from import_files where job_id = ${j.id} and status = 'pending'`) as unknown as [{ pending: number }];
        const elapsed = (Date.now() - (c.task.state.phaseStarted ?? t0)) / 1000;
        const prev = j.stats;
        const totalStored = (prev.stored ?? 0) + stored;
        const rate = elapsed > 0 ? totalStored / elapsed : 0;
        await setStats(j.id, {
          stored: totalStored,
          duplicates: (prev.duplicates ?? 0) + duplicates,
          replaced: (prev.replaced ?? 0) + replaced,
          errors: (prev.errors ?? 0) + errors,
          bytes: (prev.bytes ?? 0) + bytes,
          pending,
          filesPerSec: Math.round(rate * 10) / 10,
          etaSeconds: rate > 0 ? Math.round(pending / rate) : null,
        });
        return c.next("store", c.task.state);
      },
    },
  });
}

export class ImportService {
  constructor(
    private readonly sql: Sql,
    private readonly engine: TaskEngine,
    private readonly task: ImportTask,
    private readonly roots: string[],
    private readonly remove?: (sourceId: string) => Promise<unknown>,
  ) {}

  /** Resolves the root through symlinks and checks it is inside an allowed import root. */
  async checkRoot(root: string): Promise<string> {
    if (!this.roots.length) throw new ImportError("Gli import da cartella sono disattivati: imposta IMPORT_ROOTS.");
    let real: string;
    try {
      real = await realpath(path.resolve(root));
    } catch {
      throw new ImportError(`La cartella "${root}" non esiste o non è leggibile.`);
    }
    const allowed = await Promise.all(this.roots.map((r) => realpath(path.resolve(r)).catch(() => null)));
    const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
    const ok = allowed.some((a) => a && (norm(real) === norm(a) || norm(real).startsWith(norm(a) + path.sep)));
    if (!ok) throw new ImportError("La cartella è fuori dalle radici di import consentite (IMPORT_ROOTS).");
    if (!(await stat(real)).isDirectory()) throw new ImportError("Il percorso non è una cartella.");
    return real;
  }

  async create(o: { vaultId: string; root: string; include?: string[]; exclude?: string[]; classification?: number; maxFileBytes?: number; filesPerSec?: number | null; windowHours?: string | null; compile?: boolean; syncMinutes?: number | null; removeMissing?: boolean; createdBy?: string | null }): Promise<ImportJob> {
    const root = await this.checkRoot(o.root);
    if (o.windowHours && !/^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(o.windowHours)) throw new ImportError('Finestra oraria non valida: usa il formato "19:00-07:00".');
    const id = newId("imp");
    const [j] = await this.sql<ImportJob[]>`
      insert into import_jobs (id, vault_id, root, include, exclude, classification, max_file_bytes, files_per_sec, window_hours, compile, sync_minutes, remove_missing, created_by)
      values (${id}, ${o.vaultId}, ${root}, ${o.include ?? []}, ${o.exclude ?? []}, ${o.classification ?? 1}, ${o.maxFileBytes ?? 524_288_000},
              ${o.filesPerSec ?? null}, ${o.windowHours ?? null}, ${o.compile ?? false}, ${o.syncMinutes ?? null}, ${o.removeMissing ?? false}, ${o.createdBy ?? null})
      returning ${this.sql.unsafe(JOB_COLS)}`;
    const t = await this.engine.submit(this.task, { jobId: id }, { requestId: `import:${id}:0`, priority: 2 });
    await this.sql`update import_jobs set task_id = ${t.id} where id = ${id}`;
    return { ...j!, taskId: t.id };
  }

  /**
   * Changes the settings of a job. The phases read the job row at every step: speed, window,
   * classification and compilation apply at once; include and exclude at the next scan.
   */
  async update(
    id: string,
    o: { include?: string[]; exclude?: string[]; classification?: number; maxFileBytes?: number; filesPerSec?: number | null; windowHours?: string | null; compile?: boolean; syncMinutes?: number | null; removeMissing?: boolean },
  ): Promise<ImportJob> {
    if (o.windowHours && !/^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(o.windowHours)) throw new ImportError('Finestra oraria non valida: usa il formato "19:00-07:00".');
    const has = (k: keyof typeof o) => k in o;
    const [j] = await this.sql<ImportJob[]>`
      update import_jobs set
        include = case when ${has("include")} then ${o.include ?? []}::text[] else include end,
        exclude = case when ${has("exclude")} then ${o.exclude ?? []}::text[] else exclude end,
        classification = coalesce(${o.classification ?? null}::int, classification),
        max_file_bytes = coalesce(${o.maxFileBytes ?? null}::bigint, max_file_bytes),
        files_per_sec = case when ${has("filesPerSec")} then ${o.filesPerSec ?? null}::float8 else files_per_sec end,
        window_hours = case when ${has("windowHours")} then ${o.windowHours ?? null} else window_hours end,
        compile = coalesce(${o.compile ?? null}::boolean, compile),
        sync_minutes = case when ${has("syncMinutes")} then ${o.syncMinutes ?? null}::int else sync_minutes end,
        remove_missing = coalesce(${o.removeMissing ?? null}::boolean, remove_missing),
        updated_at = now()
      where id = ${id}
      returning ${this.sql.unsafe(JOB_COLS)}`;
    if (!j) throw new ImportError("Import non trovato.");
    // a job that now syncs and has finished: its task scans again at the next interval
    if (has("syncMinutes") && j.syncMinutes && j.status === "done") await this.wake(j, new Date(Date.now() + j.syncMinutes * 60_000));
    return j;
  }

  /** The task of a finished job scans again at `at` (at once by default). A finished task gets a new one. */
  private async wake(j: ImportJob, at = new Date()): Promise<void> {
    const r = await this.sql`update tasks set run_after = ${at}, updated_at = now() where id = ${j.taskId} and status = 'sleeping'`;
    if (r.count) return;
    const t = await this.engine.submit(this.task, { jobId: j.id }, { requestId: `import:${j.id}:${Date.now()}`, priority: 2, runAfter: at });
    await this.sql`update import_jobs set task_id = ${t.id} where id = ${j.id}`;
  }

  /** Deletes the sources of the files no longer in the folder; a mass change needs `confirm` (see `removeMissing`). */
  async removeMissing(id: string, o: { confirm?: boolean; by?: string | null } = {}): Promise<{ removed: number; kept: number; held: number }> {
    if (!this.remove) throw new ImportError("La rimozione non è disponibile in questo processo.");
    const r = await removeMissing(this.sql, id, this.remove, o);
    if (r.held) throw new ImportError(`La rimozione toglierebbe ${r.held} documenti, più di un quinto del vault. Conferma di nuovo: prima viene salvato un punto di ripristino.`);
    await this.sql`update import_jobs set stats = stats || ${this.sql.json({ goneHeld: 0 } as never)} || jsonb_build_object('removed', coalesce((stats->>'removed')::int, 0) + ${r.removed}::int), updated_at = now() where id = ${id}`;
    return r;
  }

  async get(id: string): Promise<(ImportJob & { ingest: Record<string, number> }) | undefined> {
    const [j] = await this.sql<ImportJob[]>`select ${this.sql.unsafe(JOB_COLS)} from import_jobs where id = ${id}`;
    if (!j) return undefined;
    // progress of the ingestion of the stored files, by level reached
    const lv = await this.sql<{ level: number; n: number }[]>`
      select s.level, count(*)::int as n from import_files f join sources s on s.id = f.source_id
      where f.job_id = ${id} group by s.level`;
    return { ...j, ingest: Object.fromEntries(lv.map((r) => [`I${r.level}`, r.n])) };
  }

  async list(vaultId?: string): Promise<ImportJob[]> {
    return this.sql<ImportJob[]>`
      select ${this.sql.unsafe(JOB_COLS)} from import_jobs where (${vaultId ?? null}::text is null or vault_id = ${vaultId ?? null}) order by created_at desc limit 200`;
  }

  async setStatus(id: string, status: "paused" | "running" | "cancelled"): Promise<void> {
    // a syncing job between two scans can be cancelled: its task ends at the next scan
    const r = await this.sql`
      update import_jobs set status = ${status}, updated_at = now()
      where id = ${id} and (status in ('queued', 'running', 'paused') or (${status} = 'cancelled' and status = 'done' and sync_minutes is not null))`;
    if (!r.count) throw new ImportError("L'import non è in corso.");
  }

  /** Scans again: only new or changed files are read. */
  async rescan(id: string): Promise<string> {
    const j = await this.get(id);
    if (!j) throw new ImportError("Import non trovato.");
    if (j.status === "running" || j.status === "queued") throw new ImportError("L'import è ancora in corso.");
    await this.checkRoot(j.root);
    await this.sql`update import_jobs set status = 'queued', finished_at = null, stats = stats - 'etaSeconds', updated_at = now() where id = ${id}`;
    // a syncing job has a sleeping task: it scans now instead of a second task
    await this.wake(j);
    const [row] = await this.sql<{ taskId: string }[]>`select task_id as "taskId" from import_jobs where id = ${id}`;
    return row!.taskId;
  }
}

export class ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportError";
  }
}
