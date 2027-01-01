/**
 * Connectors (migration 021): a mailbox (IMAP) or a file share (WebDAV, as Nextcloud) read at
 * an interval into a vault, as a durable task that sleeps between two passes.
 *
 *   imap    every folder is opened read-only (EXAMINE: no flag changes); messages with a UID
 *           above the last one read are stored as .eml sources. A new UIDVALIDITY reads the
 *           folder again (sources are deduplicated by content).
 *   webdav  the share is listed (PROPFIND); new files and files with another ETag are stored.
 *           A changed file replaces its earlier source (`meta.replacedBy`, deleted by
 *           `dropReplaced`). With `removeMissing`, files gone from a complete listing lose their
 *           source, except a mass change (`isMassChange`), which waits for an administrator.
 *
 * Every pass does a bounded amount of work, then continues in a new phase: a restart resumes
 * from the items already stored (`connector_items`). A connection error is recorded on the
 * connector and the task sleeps until the next interval: it does not fail.
 *
 * Hosts: the server allows the host of a connector only while it resolves to a private address
 * (the company network), unless the operator lists it in CONNECTOR_PUBLIC_HOSTS (invariant 12).
 * The password is sealed with a key from the master key and never returned.
 */
import type { ConnectionOptions } from "node:tls";
import { CheckpointStore, isMassChange, PageStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { createLogger, newId } from "@cb/shared";
import { defineTask, submitTask, type TaskDefinition, type TaskEngine } from "@cb/tasks";
import type { IngestTask } from "./pipeline.ts";
import type { SourceStore } from "./sources.ts";
import { sourceInUse } from "./import.ts";

const log = createLogger("ingest.connectors");

export type ConnectorKind = "imap" | "webdav" | "smb";

export interface Connector {
  id: string;
  vaultId: string;
  kind: ConnectorKind;
  name: string;
  url: string;
  username: string;
  folders: string[];
  classification: number;
  intervalMinutes: number;
  maxFileBytes: number;
  removeMissing: boolean;
  status: "active" | "paused";
  stats: ConnectorStats;
  error: string | null;
  taskId: string | null;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  lastRunAt: Date | null;
}

export interface ConnectorStats {
  stored?: number;
  duplicates?: number;
  skipped?: number;
  errors?: number;
  replaced?: number;
  gone?: number;
  removed?: number;
  goneHeld?: number;
  nextRunAt?: string | null;
}

const COLS = `id, vault_id as "vaultId", kind, name, url, username, folders, classification, interval_minutes as "intervalMinutes",
  max_file_bytes as "maxFileBytes", remove_missing as "removeMissing", status, stats, error, task_id as "taskId",
  created_by as "createdBy", created_at as "createdAt", updated_at as "updatedAt", last_run_at as "lastRunAt"`;

/** Seals and opens the passwords (`SecretBox` of @cb/auth in the server). */
export interface SecretSealer {
  seal(plain: Buffer, aad: string): Buffer;
  open(sealed: Buffer, aad: string): Buffer;
}

// ---------------------------------------------------------------------------
// IMAP
// ---------------------------------------------------------------------------

export interface MailMessage {
  uid: number;
  size: number;
  /** Downloads the whole message (RFC 822). */
  source(): Promise<Buffer>;
}

/** What a pass needs from a mail server: tests use a fake one. */
export interface MailClient {
  connect(): Promise<void>;
  /** Opens `folder` read-only; messages with a UID above `afterUid`, at most `limit`, by UID. */
  messages(folder: string, afterUid: number, limit: number): Promise<{ uidValidity: string; messages: MailMessage[]; more: boolean }>;
  /** Opens `folder` read-only; the messages with these UIDs that still exist (retry of failed ones). */
  byUid(folder: string, uids: number[]): Promise<{ uidValidity: string; messages: MailMessage[] }>;
  close(): Promise<void>;
}

/** IMAP through imapflow. `imaps://host[:993]` uses TLS; `imap://host[:143]` requires STARTTLS. */
export async function imapClient(url: string, username: string, password: string, o: { tls?: ConnectionOptions } = {}): Promise<MailClient> {
  const { ImapFlow } = await import("imapflow");
  const u = new URL(url);
  const secure = u.protocol === "imaps:";
  const client = new ImapFlow({
    host: u.hostname,
    port: Number(u.port) || (secure ? 993 : 143),
    secure,
    doSTARTTLS: secure ? undefined : true, // the password never crosses the network in clear
    auth: { user: username, pass: password },
    logger: false,
    disableAutoIdle: true,
    socketTimeout: 120_000,
    ...(o.tls ? { tls: o.tls } : {}),
  });
  /** Sizes of the given UIDs, by UID, each with its download. */
  const take = async (uids: number[]): Promise<MailMessage[]> => {
    const found: { uid: number; size: number }[] = [];
    if (uids.length) for await (const m of client.fetch(uids.join(","), { uid: true, size: true }, { uid: true })) found.push({ uid: m.uid, size: m.size ?? 0 });
    return found
      .sort((a, b) => a.uid - b.uid)
      .map((m) => ({
        ...m,
        async source() {
          const r = await client.fetchOne(String(m.uid), { source: true }, { uid: true });
          if (!r || !r.source) throw new Error(`message ${m.uid} not found`);
          return r.source;
        },
      }));
  };
  return {
    connect: () => client.connect(),
    async messages(folder, afterUid, limit) {
      const box = await client.mailboxOpen(folder, { readOnly: true });
      // UIDs only (numbers), then the sizes of one batch: a large mailbox is not listed again
      // in full at every batch. "n:*" also returns the last UID when it is below n: filtered.
      const uids = box.exists > 0 ? ((await client.search({ uid: `${afterUid + 1}:*` }, { uid: true })) || []).filter((u) => u > afterUid).sort((a, b) => a - b) : [];
      return { uidValidity: String(box.uidValidity), more: uids.length > limit, messages: await take(uids.slice(0, limit)) };
    },
    async byUid(folder, uids) {
      const box = await client.mailboxOpen(folder, { readOnly: true });
      return { uidValidity: String(box.uidValidity), messages: box.exists > 0 ? await take(uids) : [] };
    },
    async close() {
      await client.logout().catch(() => client.close());
    },
  };
}

// ---------------------------------------------------------------------------
// WebDAV
// ---------------------------------------------------------------------------

export interface DavFile {
  /** Path below the base folder, decoded ("Contratti/2026/offerta.pdf"). */
  path: string;
  href: string;
  etag: string;
  size: number;
}

const PROPFIND = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>`;
const xmlText = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;

/** Most bytes of the listing of one folder (about 100 000 files). */
const MAX_LISTING = 64 * 1024 ** 2;

/** The body of an answer, refused as soon as it is over `max`: the server decides its length, not its header. */
async function readBody(res: Response, max: number): Promise<Buffer> {
  if (Number(res.headers.get("content-length") ?? 0) > max) {
    await res.body?.cancel().catch(() => {});
    throw new Error("too_large");
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  // leaving the loop cancels the download
  for await (const part of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > max) throw new Error("too_large");
    parts.push(part);
  }
  return Buffer.concat(parts);
}

interface DavEntry {
  folder: boolean;
  href?: string;
  getetag?: string;
  getlastmodified?: string;
  getcontentlength?: string;
}

/**
 * The entries of a PROPFIND answer. Reads every tag once, in linear time: the server of a
 * connector is not trusted to send well-formed XML. Entities of a DTD are never expanded.
 * Null when the document does not end: a cut listing must not look like deleted files.
 */
export function davEntries(xml: string): DavEntry[] | null {
  const out: DavEntry[] = [];
  let cur: DavEntry | null = null;
  let field: "href" | "getetag" | "getlastmodified" | "getcontentlength" | null = null;
  let text = "";
  for (let at = 0; ; ) {
    const lt = xml.indexOf("<", at);
    if (lt < 0) return null;
    if (field) text += xmlText(xml.slice(at, lt));
    const special = xml.startsWith("<!--", lt) ? "-->" : xml.startsWith("<![CDATA[", lt) ? "]]>" : null;
    if (special) {
      const end = xml.indexOf(special, lt + 4);
      if (end < 0) return null;
      if (field && special === "]]>") text += xml.slice(lt + 9, end);
      at = end + 3;
      continue;
    }
    const gt = xml.indexOf(">", lt);
    if (gt < 0) return null;
    at = gt + 1;
    const m = /^<(\/?)(?:[\w-]{1,100}:)?([\w-]{1,100})/.exec(xml.slice(lt, Math.min(gt, lt + 250)));
    if (!m) continue;
    const closing = m[1] === "/";
    const name = m[2]!.toLowerCase();
    if (name === "multistatus" && closing) return out;
    if (name === "response") {
      if (closing && cur) out.push(cur);
      cur = closing ? null : { folder: false };
      field = null;
    } else if (!cur) {
      continue;
    } else if (name === "collection") {
      cur.folder = true;
    } else if (name === "href" || name === "getetag" || name === "getlastmodified" || name === "getcontentlength") {
      if (closing && field === name) {
        cur[name] = text.trim();
        field = null;
      } else if (!closing && xml[gt - 1] !== "/" && cur[name] === undefined) {
        field = name;
        text = "";
      }
    }
  }
}

/**
 * Lists the files below `base` (folders read one level at a time, as Depth: infinity is often
 * refused). `complete` is false when a folder could not be read or the limit was reached: then
 * nothing may be taken as deleted. Every address stays on the host of `base`: the password of
 * the connector goes nowhere else, whatever the server answers.
 */
export async function davList(base: string, username: string, password: string, o: { maxFiles?: number; maxListing?: number; fetch?: typeof fetch } = {}): Promise<{ files: DavFile[]; complete: boolean }> {
  const f = o.fetch ?? fetch;
  const root = new URL(base.endsWith("/") ? base : `${base}/`);
  const rootPath = decodeURIComponent(root.pathname);
  const max = o.maxFiles ?? 100_000;
  /** The address of a path on the host of the connector ("//other/x" stays a path). */
  const here = (pathname: string) => {
    const u = new URL(root.origin);
    u.pathname = pathname;
    return u;
  };
  const files: DavFile[] = [];
  const queue = [root.pathname];
  const seen = new Set<string>(queue);
  let complete = true;
  for (let next = 0; next < queue.length; next++) {
    const dir = queue[next]!;
    const res = await f(here(dir), { method: "PROPFIND", headers: { Depth: "1", Authorization: basic(username, password), "Content-Type": "application/xml; charset=utf-8" }, body: PROPFIND, redirect: "error" });
    if (res.status !== 207) {
      await res.body?.cancel().catch(() => {});
      if (dir === root.pathname) throw new Error(`WebDAV: risposta ${res.status} da ${root.host}`);
      complete = false;
      log.warn("webdav folder not readable", { status: res.status });
      continue;
    }
    const entries = davEntries((await readBody(res, o.maxListing ?? MAX_LISTING)).toString("utf8"));
    if (!entries) {
      if (dir === root.pathname) throw new Error(`WebDAV: elenco non valido da ${root.host}`);
      complete = false;
      continue;
    }
    for (const e of entries) {
      if (!e.href) continue;
      let url: URL;
      let decoded: string;
      try {
        url = new URL(e.href, here(dir));
        decoded = decodeURIComponent(url.pathname);
      } catch {
        complete = false; // an address that cannot be read: one file, not the whole share
        continue;
      }
      if (url.host !== root.host) continue;
      // the folder itself, and anything outside the base folder
      if (url.pathname === dir || !decoded.startsWith(rootPath) || decoded === rootPath) continue;
      if (e.folder) {
        const sub = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
        if (seen.has(sub)) continue;
        if (seen.size >= max) {
          complete = false;
          continue;
        }
        seen.add(sub);
        queue.push(sub);
        continue;
      }
      if (files.length >= max) return { files, complete: false };
      const etag = (e.getetag ?? "").replace(/^W\//, "").replace(/"/g, "");
      files.push({ path: decoded.slice(rootPath.length), href: here(url.pathname).toString(), etag: etag || (e.getlastmodified ?? ""), size: Number(e.getcontentlength || 0) || 0 });
    }
  }
  return { files, complete };
}

export async function davGet(base: string, href: string, username: string, password: string, maxBytes: number, o: { fetch?: typeof fetch } = {}): Promise<Buffer> {
  const url = new URL(href, base);
  if (url.origin !== new URL(base).origin) throw new Error("WebDAV: indirizzo di un altro server");
  const res = await (o.fetch ?? fetch)(url, { headers: { Authorization: basic(username, password) }, redirect: "error" });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`WebDAV: risposta ${res.status}`);
  }
  return readBody(res, maxBytes);
}

// ---------------------------------------------------------------------------
// SMB (Windows shares, NAS)
// ---------------------------------------------------------------------------

/** A file of a share, below the base folder of the connector. */
export interface ShareFile {
  /** Path below the base folder, with "/" ("Contratti/2026/offerta.pdf"). */
  path: string;
  /** Changes when the file changes (last write time and size). */
  version: string;
  size: number;
}

export interface FileShare {
  /** `complete` is false when a folder could not be read or the limit was reached. */
  list(o?: { maxFiles?: number }): Promise<{ files: ShareFile[]; complete: boolean }>;
  get(path: string, maxBytes: number): Promise<Buffer>;
  close(): Promise<void>;
}

/** "DOMINIO\utente" -> domain and user name; "utente@dominio" goes as it is (NTLM accepts it). */
export function smbUser(username: string): { domain: string; username: string } {
  const back = username.indexOf("\\");
  if (back > 0) return { domain: username.slice(0, back), username: username.slice(back + 1) };
  return { domain: "", username };
}

/** `smb://host[:445]/share/folder` -> host, port, share and the folder inside the share. */
export function smbTarget(url: string): { host: string; port: number; share: string; base: string } {
  const u = new URL(url);
  const parts = decodeURIComponent(u.pathname).split("/").filter(Boolean);
  if (!parts.length) throw new ConnectorError("Manca il nome della cartella condivisa: smb://server/condivisione.");
  return { host: u.hostname, port: Number(u.port) || 445, share: parts[0]!, base: parts.slice(1).join("/") };
}

/**
 * SMB 2 through node-smb2 (pure JavaScript, so the egress guard sees the connection). NTLMv2
 * only: a server that offers only NTLMv1 is refused. SMB 2 does not encrypt the files on the
 * network: use it inside the company network.
 */
export async function smbShare(url: string, username: string, password: string): Promise<FileShare> {
  const { Client } = (await import("node-smb2")).default;
  const t = smbTarget(url);
  const client = new Client(t.host, { port: t.port, connectTimeout: 15_000, requestTimeout: 120_000 });
  client.on("error", () => {}); // a socket error fails the pending request; nothing else listens
  let session: Awaited<ReturnType<typeof client.authenticate>>;
  let tree: Awaited<ReturnType<typeof session.connectTree>>;
  try {
    session = await client.authenticate({ ...smbUser(username), password, forceNtlmVersion: "v2" });
    tree = await session.connectTree(t.share);
  } catch (e) {
    // wrong password or share: the socket must not stay open until the next pass
    await client.close().catch(() => {});
    throw e;
  }
  const full = (p: string) => [t.base, p].filter(Boolean).join("/");
  return {
    async list(o = {}) {
      const files: ShareFile[] = [];
      let complete = true;
      const queue = [""];
      while (queue.length) {
        const dir = queue.shift()!;
        let entries;
        try {
          entries = await tree.readDirectory(`/${full(dir)}`);
        } catch (e) {
          if (!dir) throw e; // the base folder itself: the pass fails
          complete = false;
          log.warn("smb folder not readable", { error: String((e as Error).message ?? e) });
          continue;
        }
        for (const e of entries) {
          // node-smb2 gives names as "./name"
          const name = e.filename.replace(/^\.\//, "");
          if (!name || name === "." || name === ".." || name.includes("/")) continue;
          const rel = dir ? `${dir}/${name}` : name;
          if (e.type === "Directory") {
            queue.push(rel);
            continue;
          }
          if (files.length >= (o.maxFiles ?? 100_000)) {
            complete = false;
            queue.length = 0;
            break;
          }
          const size = Number(e.fileSize);
          files.push({ path: rel, size, version: `${e.lastWriteTime.toISOString()}/${size}` });
        }
      }
      return { files, complete };
    },
    async get(path, maxBytes) {
      const stream = await tree.createFileReadStream(`/${full(path)}`);
      const parts: Buffer[] = [];
      let n = 0;
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        n += chunk.length;
        if (n > maxBytes) {
          stream.destroy();
          throw new Error("too_large");
        }
        parts.push(chunk);
      }
      return Buffer.concat(parts);
    },
    async close() {
      await tree.disconnect().catch(() => {});
      await session.logoff().catch(() => {});
      await client.close().catch(() => {});
    },
  };
}

// ---------------------------------------------------------------------------
// Task
// ---------------------------------------------------------------------------

export interface ConnectorDeps {
  sql: Sql;
  store: SourceStore;
  ingestTask: IngestTask;
  secrets: SecretSealer;
  /** Deletes a source with its children and compiled page (`IngestService.remove`). */
  remove?: (sourceId: string) => Promise<unknown>;
  /** Mail client of a connector (default: imapflow). */
  mail?: (url: string, username: string, password: string) => Promise<MailClient>;
  /** fetch for WebDAV (tests). */
  fetch?: typeof fetch;
  /** SMB share of a connector (default: node-smb2). */
  smb?: (url: string, username: string, password: string) => Promise<FileShare>;
  /** Items stored per phase (default 100). */
  batch?: number;
  /** Runs before every pass (`ConnectorService.syncEgress`). */
  beforePass?: () => Promise<void>;
  name?: string;
}

export type ConnectorTask = TaskDefinition<{ connectorId: string }, Record<string, never>, { stopped: string }>;

interface Pass {
  stored: number;
  duplicates: number;
  skipped: number;
  errors: number;
  replaced: number;
  /** More work is waiting: the next phase starts at once. */
  more: boolean;
  /** A mail folder that could not be opened; the others were read. */
  problem?: string;
}

export function defineConnectorTask(d: ConnectorDeps): ConnectorTask {
  const sql = d.sql;
  const batch = d.batch ?? 100;
  const get = async (id: string) => (await sql<Connector[]>`select ${sql.unsafe(COLS)} from connectors where id = ${id}`)[0];

  /** Stores one item as a source and records it; returns what happened. */
  async function storeItem(c: Connector, item: { key: string; version: string | null; name: string; path: string; prev: string | null }, data: Buffer): Promise<"stored" | "duplicate"> {
    const { source, created } = await d.store.create(
      data,
      { vaultId: c.vaultId, name: item.name, origin: "connector", path: item.path, classification: await d.store.levelOver(c.vaultId, c.classification, item.prev ? [item.prev] : []), priority: 2, compile: false, createdBy: c.createdBy, meta: { connector: c.id } },
      "system",
    );
    if (created || (source.level === 0 && !source.taskId)) { // no task: a crash came right after the creation
      const t = await submitTask(sql, d.ingestTask, { sourceId: source.id }, { requestId: `ingest:${source.id}:${source.sha256}`, priority: 2 });
      await sql`update sources set task_id = ${t.id} where id = ${source.id} and task_id is null`;
    }
    // the file came back to an earlier content: that source is current again
    if (!created) await sql`update sources set meta = meta - 'replacedBy' - 'keep' where id = ${source.id} and meta ? 'replacedBy'`;
    if (item.prev && item.prev !== source.id) {
      await sql`update sources set meta = meta || ${sql.json({ replacedBy: source.id } as never)}
                where id = ${item.prev} and not exists (select 1 from connector_items where source_id = ${item.prev} and status <> 'gone' and not (connector_id = ${c.id} and key = ${item.key}))`;
    }
    await sql`
      insert into connector_items (connector_id, key, version, source_id, status, reason, seen_at)
      values (${c.id}, ${item.key}, ${item.version}, ${source.id}, 'stored', ${created ? null : "duplicate"}, now())
      on conflict (connector_id, key) do update set version = excluded.version, source_id = excluded.source_id, status = 'stored', reason = excluded.reason, seen_at = now()`;
    return created ? "stored" : "duplicate";
  }
  async function failItem(c: Connector, key: string, version: string | null, status: "skipped" | "error", reason: string) {
    await sql`
      insert into connector_items (connector_id, key, version, status, reason) values (${c.id}, ${key}, ${version}, ${status}, ${reason.slice(0, 300)})
      on conflict (connector_id, key) do update set version = excluded.version, status = excluded.status, reason = excluded.reason, seen_at = now()`;
  }

  /** Failed messages of a folder tried again per pass. */
  const RETRY_PER_FOLDER = 10;

  async function imapPass(c: Connector, password: string, signal: AbortSignal): Promise<Pass> {
    const p: Pass = { stored: 0, duplicates: 0, skipped: 0, errors: 0, replaced: 0, more: false };
    const client = await (d.mail ?? imapClient)(c.url, c.username, password);
    try {
      await client.connect();
      const [{ state }] = (await sql`select state from connectors where id = ${c.id}`) as unknown as [{ state: Record<string, { uidValidity: string; lastUid: number }> }];
      let left = batch;
      const folders = c.folders.length ? c.folders : ["INBOX"];
      let unread = 0;
      for (const folder of folders) {
        if (left <= 0) {
          p.more = true;
          break;
        }
        signal.throwIfAborted();
        const cur = state[folder];
        let r: Awaited<ReturnType<MailClient["messages"]>>;
        try {
          r = await client.messages(folder, cur?.lastUid ?? 0, left);
          // a new UIDVALIDITY: the old UIDs mean nothing, the folder is read again
          if (cur && cur.uidValidity !== r.uidValidity && cur.lastUid > 0) r = await client.messages(folder, 0, left);
        } catch (e) {
          // a folder renamed or deleted on the server does not stop the ones after it
          if (signal.aborted || ++unread === folders.length) throw e;
          p.problem ??= `Cartella «${folder}» non letta: ${String((e as Error).message ?? e)}`.slice(0, 500);
          continue;
        }
        let last = cur && cur.uidValidity === r.uidValidity ? cur.lastUid : 0;
        const read = async (m: MailMessage, uidValidity: string) => {
          signal.throwIfAborted();
          const key = `${folder}/${uidValidity}/${m.uid}`;
          if (m.size > c.maxFileBytes) {
            await failItem(c, key, null, "skipped", "too_large");
            p.skipped++;
            return;
          }
          try {
            const what = await storeItem(c, { key, version: null, name: `${folder.replace(/[\\/]+/g, "_")}-${m.uid}.eml`, path: `${c.url.replace(/\/+$/, "")}/${folder}/${m.uid}`, prev: null }, await m.source());
            if (what === "stored") p.stored++;
            else p.duplicates++;
          } catch (e) {
            await failItem(c, key, null, "error", String((e as Error).message ?? e));
            p.errors++;
          }
        };
        for (const m of r.messages) {
          await read(m, r.uidValidity);
          last = Math.max(last, m.uid);
          left--;
        }
        // the checkpoint moves past a message that failed: it is tried again here, a few per pass
        // the rest of the key must be the UID: a subfolder named like the UIDVALIDITY shares the prefix
        const prefix = `${folder}/${r.uidValidity}/`;
        const failed = await sql<{ key: string }[]>`
          select key from connector_items where connector_id = ${c.id} and status = 'error'
            and starts_with(key, ${prefix}) and substr(key, length(${prefix}) + 1) ~ '^[0-9]+$'
          order by seen_at limit ${RETRY_PER_FOLDER}`;
        if (failed.length) {
          const again = await client.byUid(folder, failed.map((f) => Number(f.key.slice(f.key.lastIndexOf("/") + 1))));
          if (again.uidValidity === r.uidValidity) {
            for (const m of again.messages) await read(m, again.uidValidity);
            // deleted from the server since: nothing to read any more
            const still = new Set(again.messages.map((m) => `${folder}/${again.uidValidity}/${m.uid}`));
            for (const f of failed) if (!still.has(f.key)) await failItem(c, f.key, null, "skipped", "missing");
          }
        }
        // checkpoint of the folder: the next pass starts after the last message read
        await sql`update connectors set state = state || ${sql.json({ [folder]: { uidValidity: r.uidValidity, lastUid: last } } as never)} where id = ${c.id}`;
        if (r.more) p.more = true;
      }
    } finally {
      await client.close();
    }
    return p;
  }

  /** One pass over a file share (WebDAV or SMB): new and changed files stored, deleted ones marked. */
  async function filePass(c: Connector, list: { files: ShareFile[]; complete: boolean }, get: (path: string) => Promise<Buffer>, where: (path: string) => string, signal: AbortSignal): Promise<Pass> {
    const p: Pass = { stored: 0, duplicates: 0, skipped: 0, errors: 0, replaced: 0, more: false };
    const known = new Map(
      (await sql<{ key: string; version: string | null; source_id: string | null; status: string; reason: string | null; seen_at: Date }[]>`select key, version, source_id, status, reason, seen_at from connector_items where connector_id = ${c.id}`).map((r) => [r.key, r]),
    );
    // new files, and files with another version
    const fresh = list.files.filter((f) => {
      const k = known.get(f.path);
      return !k || k.status === "gone" || (k.status !== "error" && k.version !== f.version);
    });
    // then, in the room left, the errors (oldest first) and the files a higher limit lets in now:
    // files that always fail never keep the new ones waiting
    const again = list.files
      .filter((f) => {
        const k = known.get(f.path);
        return k?.status === "error" || (k?.status === "skipped" && k.reason === "too_large" && k.version === f.version && f.size > 0 && f.size <= c.maxFileBytes);
      })
      .sort((a, b) => known.get(a.path)!.seen_at.getTime() - known.get(b.path)!.seen_at.getTime());
    for (const f of [...fresh, ...again].slice(0, batch)) {
      signal.throwIfAborted();
      if (f.size > c.maxFileBytes) {
        await failItem(c, f.path, f.version, "skipped", "too_large");
        p.skipped++;
        continue;
      }
      const prev = known.get(f.path)?.source_id ?? null;
      try {
        const data = await get(f.path);
        const what = await storeItem(c, { key: f.path, version: f.version, name: f.path.split("/").pop() || f.path, path: where(f.path), prev }, data);
        if (what === "stored") p.stored++;
        else p.duplicates++;
        if (prev) p.replaced++;
      } catch (e) {
        const msg = String((e as Error).message ?? e);
        await failItem(c, f.path, msg === "too_large" ? f.version : null, msg === "too_large" ? "skipped" : "error", msg);
        if (msg === "too_large") p.skipped++;
        else p.errors++;
      }
    }
    if (fresh.length > batch) {
      p.more = true;
      return p;
    }
    // a complete listing says which files are gone (an empty one may be a share not reachable)
    if (list.complete && list.files.length > 0) {
      const present = list.files.map((f) => f.path);
      await sql`update connector_items set status = 'gone', reason = 'missing' where connector_id = ${c.id} and status <> 'gone' and not (key = any(${present}))`;
    }
    return p;
  }

  async function davPass(c: Connector, password: string, signal: AbortSignal): Promise<Pass> {
    const f = d.fetch ? { fetch: d.fetch } : {};
    const list = await davList(c.url, c.username, password, f);
    const href = new Map(list.files.map((x) => [x.path, x.href]));
    return filePass(
      c,
      { files: list.files.map((x) => ({ path: x.path, version: x.etag, size: x.size })), complete: list.complete },
      (path) => davGet(c.url, href.get(path)!, c.username, password, c.maxFileBytes, f),
      (path) => new URL(href.get(path)!, c.url).toString(),
      signal,
    );
  }

  async function smbPass(c: Connector, password: string, signal: AbortSignal): Promise<Pass> {
    const share = await (d.smb ?? smbShare)(c.url, c.username, password);
    try {
      const list = await share.list();
      const base = c.url.endsWith("/") ? c.url : `${c.url}/`;
      return await filePass(c, list, (path) => share.get(path, c.maxFileBytes), (path) => base + path.split("/").map(encodeURIComponent).join("/"), signal);
    } finally {
      await share.close();
    }
  }

  return defineTask<{ connectorId: string }, Record<string, never>, { stopped: string }>({
    name: d.name ?? "connector-sync",
    version: 1,
    firstPhase: "pass",
    maxAttempts: 10,
    initial: () => ({}),
    phases: {
      pass: async (c) => {
        const conn = await get(c.task.input.connectorId);
        if (!conn) return c.done({ stopped: "deleted" });
        // another task of the same connector (a newer one): this one ends
        const [owner] = await sql<{ taskId: string | null }[]>`select task_id as "taskId" from connectors where id = ${conn.id}`;
        if (owner?.taskId && owner.taskId !== c.task.id) return c.done({ stopped: "replaced" });
        const next = new Date(Date.now() + conn.intervalMinutes * 60_000);
        if (conn.status === "paused") return c.sleepUntil(next, "pass", {});
        let pass: Pass;
        try {
          await d.beforePass?.();
          const password = d.secrets.open(((await sql<{ s: Buffer }[]>`select secret_enc as s from connectors where id = ${conn.id}`)[0]!).s, conn.id).toString("utf8");
          pass = conn.kind === "imap" ? await imapPass(conn, password, c.signal) : conn.kind === "smb" ? await smbPass(conn, password, c.signal) : await davPass(conn, password, c.signal);
        } catch (e) {
          if (c.signal.aborted) throw e;
          const msg = String((e as Error).message ?? e).slice(0, 500);
          log.warn("connector pass failed", { connector: conn.id, kind: conn.kind, error: msg });
          await sql`update connectors set error = ${msg}, last_run_at = now(), stats = stats || ${sql.json({ nextRunAt: next.toISOString() } as never)}, updated_at = now() where id = ${conn.id}`;
          return c.sleepUntil(next, "pass", {});
        }
        let removal = { removed: 0, held: 0 };
        if (!pass.more && conn.removeMissing && d.remove) removal = await removeMissingItems(sql, conn.id, d.remove);
        const [{ gone }] = (await sql`select count(*)::int as gone from connector_items where connector_id = ${conn.id} and status = 'gone'`) as unknown as [{ gone: number }];
        const s = conn.stats;
        const stats: ConnectorStats = {
          stored: (s.stored ?? 0) + pass.stored,
          duplicates: (s.duplicates ?? 0) + pass.duplicates,
          skipped: (s.skipped ?? 0) + pass.skipped,
          errors: (s.errors ?? 0) + pass.errors,
          replaced: (s.replaced ?? 0) + pass.replaced,
          removed: (s.removed ?? 0) + removal.removed,
          goneHeld: removal.held,
          gone,
          nextRunAt: pass.more ? null : next.toISOString(),
        };
        await sql`update connectors set stats = stats || ${sql.json(stats as never)}, error = ${pass.problem ?? null}, last_run_at = now(), updated_at = now() where id = ${conn.id}`;
        if (pass.stored || removal.removed) await d.store.log(conn.vaultId, "connector", `${conn.name}: ${pass.stored} nuovi, ${removal.removed} tolti`, conn.id, { ...pass, ...removal }, conn.classification);
        if (removal.held) await d.store.log(conn.vaultId, "connector", `${conn.name}: ${removal.held} file non più presenti, la rimozione aspetta la conferma di un amministratore`, conn.id, { held: removal.held }, conn.classification);
        return pass.more ? c.next("pass", {}) : c.sleepUntil(next, "pass", {});
      },
    },
  });
}

/** Deletes the sources of items gone from a share; a mass change needs `confirm` and saves a checkpoint first. */
export async function removeMissingItems(sql: Sql, connectorId: string, remove: (sourceId: string) => Promise<unknown>, o: { confirm?: boolean; by?: string | null } = {}): Promise<{ removed: number; kept: number; held: number }> {
  const [c] = await sql<{ vaultId: string; name: string }[]>`select vault_id as "vaultId", name from connectors where id = ${connectorId}`;
  if (!c) throw new ConnectorError("Connettore non trovato.");
  const gone = await sql<{ key: string; source_id: string }[]>`select key, source_id from connector_items where connector_id = ${connectorId} and status = 'gone' and source_id is not null order by key`;
  if (!gone.length) return { removed: 0, kept: 0, held: 0 };
  const [{ total }] = (await sql`select count(*)::int as total from sources where vault_id = ${c.vaultId} and parent_id is null`) as unknown as [{ total: number }];
  if (isMassChange(total, gone.length)) {
    if (!o.confirm) return { removed: 0, kept: 0, held: gone.length };
    await new CheckpointStore(sql, new PageStore(sql)).create(c.vaultId, `Prima di togliere ${gone.length} file non più presenti in ${c.name}`.slice(0, 200), { by: o.by ?? null, kind: "auto" });
  }
  let removed = 0;
  let kept = 0;
  for (const g of gone) {
    // the same bytes from another connector, an import or an upload are the same source: it stays
    const shared = await sourceInUse(sql, g.source_id);
    try {
      if (!shared) {
        await remove(g.source_id);
        removed++;
      }
      await sql`update connector_items set source_id = null, reason = ${shared ? "shared" : "removed"} where connector_id = ${connectorId} and key = ${g.key}`;
    } catch (e) {
      kept++;
      await sql`update connector_items set reason = ${`kept: ${String((e as Error).message ?? e)}`.slice(0, 300)} where connector_id = ${connectorId} and key = ${g.key}`;
    }
  }
  return { removed, kept, held: 0 };
}

// ---------------------------------------------------------------------------
// Service (admin console, CLI)
// ---------------------------------------------------------------------------

export interface NewConnector {
  vaultId: string;
  kind: ConnectorKind;
  name: string;
  url: string;
  username: string;
  password: string;
  folders?: string[];
  classification?: number;
  intervalMinutes?: number;
  maxFileBytes?: number;
  removeMissing?: boolean;
  createdBy?: string | null;
}

/** The address of a connector: the scheme of its kind, a host, no credentials in it. */
export function checkConnectorUrl(kind: ConnectorKind, raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new ConnectorError("Indirizzo non valido.");
  }
  const schemes = kind === "imap" ? ["imaps:", "imap:"] : kind === "smb" ? ["smb:"] : ["https:", "http:"];
  if (!schemes.includes(u.protocol))
    throw new ConnectorError(kind === "imap" ? "Usa un indirizzo imaps:// (o imap:// con STARTTLS)." : kind === "smb" ? "Usa un indirizzo smb://server/condivisione/cartella." : "Usa un indirizzo https:// della cartella WebDAV.");
  if (kind === "smb") smbTarget(u.toString());
  if (!u.hostname) throw new ConnectorError("L'indirizzo non ha un host.");
  if (u.username || u.password) throw new ConnectorError("Scrivi utente e password nei loro campi, non nell'indirizzo.");
  return u;
}

/** The egress guard as the connectors see it: one revocable entry per connector. */
export interface ConnectorEgress {
  /** Opens the host of a connector (private addresses, or a listed public host). */
  open(connectorId: string, url: string): void;
  close(connectorId: string): void;
  /** Connectors with an open entry. */
  ids(): string[];
}

export class ConnectorService {
  constructor(
    private readonly sql: Sql,
    private readonly engine: TaskEngine,
    private readonly task: ConnectorTask,
    private readonly secrets: SecretSealer,
    private readonly o: {
      egress: ConnectorEgress;
      remove?: (sourceId: string) => Promise<unknown>;
    },
  ) {}

  /**
   * Makes the egress guard of this process match the connectors table: the host of every
   * connector open, the host of a deleted one closed. Runs at the start and before every pass,
   * so a node also follows connectors created or deleted on another node.
   */
  async syncEgress(): Promise<void> {
    const rows = await this.sql<{ id: string; url: string }[]>`select id, url from connectors`;
    const ids = new Set(rows.map((r) => r.id));
    for (const r of rows) this.o.egress.open(r.id, r.url);
    for (const id of this.o.egress.ids()) if (!ids.has(id)) this.o.egress.close(id);
  }

  async create(n: NewConnector): Promise<Connector> {
    const url = checkConnectorUrl(n.kind, n.url).toString();
    if (!n.password) throw new ConnectorError("Manca la password.");
    const id = newId("con");
    const [c] = await this.sql<Connector[]>`
      insert into connectors (id, vault_id, kind, name, url, username, secret_enc, folders, classification, interval_minutes, max_file_bytes, remove_missing, created_by)
      values (${id}, ${n.vaultId}, ${n.kind}, ${n.name.trim()}, ${url}, ${n.username}, ${this.secrets.seal(Buffer.from(n.password, "utf8"), id)},
              ${n.folders ?? []}, ${n.classification ?? 1}, ${n.intervalMinutes ?? 60}, ${n.maxFileBytes ?? 524_288_000}, ${n.removeMissing ?? false}, ${n.createdBy ?? null})
      returning ${this.sql.unsafe(COLS)}`;
    this.o.egress.open(id, url);
    return { ...c!, taskId: await this.start(id) };
  }

  /** A new task for the connector, now (the task of an earlier one ends when it sees it is no longer the owner). */
  private async start(id: string, at = new Date()): Promise<string> {
    const t = await this.engine.submit(this.task, { connectorId: id }, { requestId: `connector:${id}:${Date.now()}`, priority: 3, runAfter: at });
    await this.sql`update connectors set task_id = ${t.id} where id = ${id}`;
    return t.id;
  }

  async list(vaultId?: string): Promise<Connector[]> {
    return this.sql<Connector[]>`select ${this.sql.unsafe(COLS)} from connectors where (${vaultId ?? null}::text is null or vault_id = ${vaultId ?? null}) order by created_at desc`;
  }

  async get(id: string): Promise<Connector | undefined> {
    return (await this.sql<Connector[]>`select ${this.sql.unsafe(COLS)} from connectors where id = ${id}`)[0];
  }

  /** Changes the settings; a new password is sealed again. The address and the kind stay (create another connector). */
  async update(id: string, o: { name?: string; username?: string; password?: string; folders?: string[]; classification?: number; intervalMinutes?: number; maxFileBytes?: number; removeMissing?: boolean; status?: "active" | "paused" }): Promise<Connector> {
    const has = (k: keyof typeof o) => k in o;
    const [c] = await this.sql<Connector[]>`
      update connectors set
        name = coalesce(${o.name?.trim() || null}, name),
        username = coalesce(${o.username ?? null}, username),
        secret_enc = case when ${!!o.password} then ${o.password ? this.secrets.seal(Buffer.from(o.password, "utf8"), id) : null}::bytea else secret_enc end,
        folders = case when ${has("folders")} then ${o.folders ?? []}::text[] else folders end,
        classification = coalesce(${o.classification ?? null}::int, classification),
        interval_minutes = coalesce(${o.intervalMinutes ?? null}::int, interval_minutes),
        max_file_bytes = coalesce(${o.maxFileBytes ?? null}::bigint, max_file_bytes),
        remove_missing = coalesce(${o.removeMissing ?? null}::boolean, remove_missing),
        status = coalesce(${o.status ?? null}, status),
        error = case when ${!!o.password} then null else error end,
        updated_at = now()
      where id = ${id}
      returning ${this.sql.unsafe(COLS)}`;
    if (!c) throw new ConnectorError("Connettore non trovato.");
    // resumed, a new password or a new interval: the next pass runs now
    if (o.status === "active" || o.password || has("intervalMinutes") || has("folders")) await this.runNow(id);
    return c;
  }

  /** The next pass runs now. */
  async runNow(id: string): Promise<string> {
    const c = await this.get(id);
    if (!c) throw new ConnectorError("Connettore non trovato.");
    const r = await this.sql`update tasks set run_after = now(), updated_at = now() where id = ${c.taskId} and status = 'sleeping'`;
    if (r.count) return c.taskId!;
    const [busy] = await this.sql`select 1 from tasks where id = ${c.taskId} and status in ('queued', 'running')`;
    return busy ? c.taskId! : this.start(id);
  }

  /** Deletes the connector; the sources it stored stay in the vault. */
  async delete(id: string): Promise<boolean> {
    const r = await this.sql`delete from connectors where id = ${id}`;
    this.o.egress.close(id);
    return r.count > 0;
  }

  async removeMissing(id: string, o: { confirm?: boolean; by?: string | null } = {}): Promise<{ removed: number; kept: number; held: number }> {
    if (!this.o.remove) throw new ConnectorError("La rimozione non è disponibile in questo processo.");
    const r = await removeMissingItems(this.sql, id, this.o.remove, o);
    if (r.held) throw new ConnectorError(`La rimozione toglierebbe ${r.held} documenti, più di un quinto del vault. Conferma di nuovo: prima viene salvato un punto di ripristino.`);
    await this.sql`update connectors set stats = stats || jsonb_build_object('goneHeld', 0, 'removed', coalesce((stats->>'removed')::int, 0) + ${r.removed}::int), updated_at = now() where id = ${id}`;
    return r;
  }
}

export class ConnectorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectorError";
  }
}
