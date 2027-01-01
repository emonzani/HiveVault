import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SecretBox } from "@cb/auth";
import { FsBlobStore } from "@cb/blobs";
import { PageStore, SearchEngine, VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { parseFile } from "@cb/parsers";
import { ulid } from "@cb/shared";
import { TaskEngine } from "@cb/tasks";
import { checkConnectorUrl, Compiler, ConnectorError, ConnectorService, davGet, davList, defineConnectorTask, defineIngestTask, smbTarget, smbUser, SourceStore, type FileShare, type MailClient, type MailMessage } from "../src/index.ts";

const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const tmp = await mkdtemp(path.join(os.tmpdir(), "cb-connectors-"));
const secrets = new SecretBox(randomBytes(32), "connectors");

// --- a fake mailbox: folders of messages with UIDs, and a UIDVALIDITY that can change -------------
const mailbox = new Map<string, { uidValidity: string; messages: { uid: number; raw: string }[] }>();
/** UIDs whose download fails once (a dropped connection), then works. */
const failOnce = new Set<number>();
const download = (m: { uid: number; raw: string }) => async () => {
  if (failOnce.delete(m.uid)) throw new Error("connection reset");
  return Buffer.from(m.raw);
};
const eml = (n: number, subject: string) =>
  `From: Anna Verdi <anna@cliente.example>\r\nTo: noi@azienda.example\r\nSubject: ${subject}\r\nDate: Mon, 2 Jun 2025 10:0${n % 10}:00 +0000\r\nMessage-ID: <${n}.${run}@cliente.example>\r\n\r\nMessaggio ${n} della prova ${run}: ${subject}.\r\n`;
let lastLogin = "";
const fakeMail = async (url: string, user: string, pass: string): Promise<MailClient> => ({
  async connect() {
    lastLogin = `${user}:${pass}@${new URL(url).host}`;
  },
  async messages(folder, afterUid, limit) {
    if (folder === "Sparita") throw new Error("Mailbox doesn't exist");
    const box = mailbox.get(folder) ?? { uidValidity: "1", messages: [] };
    const found = box.messages.filter((m) => m.uid > afterUid);
    return {
      uidValidity: box.uidValidity,
      more: found.length > limit,
      messages: found.slice(0, limit).map((m): MailMessage => ({ uid: m.uid, size: m.raw.length, source: download(m) })),
    };
  },
  async byUid(folder, uids) {
    const box = mailbox.get(folder) ?? { uidValidity: "1", messages: [] };
    return { uidValidity: box.uidValidity, messages: box.messages.filter((m) => uids.includes(m.uid)).map((m): MailMessage => ({ uid: m.uid, size: m.raw.length, source: download(m) })) };
  },
  async close() {},
});

// --- a WebDAV share on loopback --------------------------------------------------------------------
const files = new Map<string, { body: string; etag: string }>();
const dav = http.createServer((req, res) => {
  if (req.headers.authorization !== `Basic ${Buffer.from("mario:segreta").toString("base64")}`) {
    res.writeHead(401).end();
    return;
  }
  const p = decodeURIComponent(new URL(req.url!, "http://x").pathname);
  if (req.method === "GET") {
    const f = files.get(p);
    if (!f) return void res.writeHead(404).end();
    res.writeHead(200, { "content-length": Buffer.byteLength(f.body) }).end(f.body);
    return;
  }
  if (req.method !== "PROPFIND") return void res.writeHead(405).end();
  const dir = p.endsWith("/") ? p : `${p}/`;
  const children = new Set<string>();
  for (const k of files.keys()) {
    if (!k.startsWith(dir)) continue;
    const rest = k.slice(dir.length);
    children.add(rest.includes("/") ? `${dir}${rest.split("/")[0]}/` : k);
  }
  const resp = (href: string, inner: string) => `<d:response><d:href>${encodeURI(href)}</d:href><d:propstat><d:prop>${inner}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const body = [
    resp(dir, "<d:resourcetype><d:collection/></d:resourcetype>"),
    ...[...children].map((c) => (c.endsWith("/") ? resp(c, "<d:resourcetype><d:collection/></d:resourcetype>") : resp(c, `<d:resourcetype/><d:getetag>"${files.get(c)!.etag}"</d:getetag><d:getcontentlength>${Buffer.byteLength(files.get(c)!.body)}</d:getcontentlength>`))),
  ].join("");
  res.writeHead(207, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${body}</d:multistatus>`);
});
await new Promise<void>((r) => dav.listen(0, "127.0.0.1", r));
const davBase = `http://127.0.0.1:${(dav.address() as AddressInfo).port}/remote.php/dav/files/mario/Contratti/`;
const put = (rel: string, body: string, etag: string) => files.set(`/remote.php/dav/files/mario/Contratti/${rel}`, { body, etag });

// --- a fake SMB share: files below smb://nas.azienda.lan/dati/Commerciale ---------------------------
const smbFiles = new Map<string, { body: string; at: Date }>();
let smbLogin = "";
let smbClosed = 0;
const fakeSmb = async (url: string, user: string, pass: string): Promise<FileShare> => {
  smbLogin = `${user}:${pass}@${smbTarget(url).host}/${smbTarget(url).share}`;
  if (pass !== "nas-pw") throw new Error("STATUS_LOGON_FAILURE");
  return {
    async list() {
      return { files: [...smbFiles].map(([path, f]) => ({ path, size: Buffer.byteLength(f.body), version: `${f.at.toISOString()}/${Buffer.byteLength(f.body)}` })), complete: true };
    },
    async get(path) {
      return Buffer.from(smbFiles.get(path)!.body);
    },
    async close() {
      smbClosed++;
    },
  };
};

const removed: string[] = [];
const store = sql ? new SourceStore(sql, new FsBlobStore(path.join(tmp, "blobs"), randomBytes(32))) : undefined;
const ingestTask = sql
  ? defineIngestTask({
      store: store!,
      parse: (d, n) => parseFile(d, n),
      indexer: () => null,
      compiler: new Compiler(sql, store!, new PageStore(sql), new SearchEngine(sql, undefined, { dims: 16, embedModel: "m" }), undefined, { useModel: "never" }),
      chunk: { minTokens: 1 },
      name: `ingest-con-${run}`,
    })
  : undefined;
const task = sql ? defineConnectorTask({ sql, store: store!, ingestTask: ingestTask!, secrets, mail: fakeMail, smb: fakeSmb, remove: async (id) => void removed.push(id), batch: 3, name: `connector-${run}` }) : undefined;
const engine = sql ? new TaskEngine(sql, { pollMs: 50, concurrency: 4 }).register(ingestTask!, task!) : undefined;
const open = new Map<string, string>(); // connector id -> host the egress guard lets through
const hosts: string[] = [];
const egress = {
  open: (id: string, u: string) => {
    open.set(id, new URL(u).host);
    hosts.push(new URL(u).host);
  },
  close: (id: string) => void open.delete(id),
  ids: () => [...open.keys()],
};
const service = sql ? new ConnectorService(sql, engine!, task!, secrets, { egress, remove: async (id) => void removed.push(id) }) : undefined;
await engine?.start();
afterAll(async () => {
  await engine?.stop();
  dav.close();
  await rm(tmp, { recursive: true, force: true });
  await sql?.end();
});
const db = () => (sql ? it : it.skip);

/** Waits for a pass that ends after `after` with nothing more to do (the task sleeps until the next interval). */
async function waitIdle(id: string, after: number) {
  for (let i = 0; i < 400; i++) {
    const c = (await service!.get(id))!;
    const [t] = await sql!<{ status: string }[]>`select status from tasks where id = ${c.taskId}`;
    if (c.lastRunAt && c.lastRunAt.getTime() >= after && c.stats.nextRunAt && t?.status === "sleeping") return c;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("connector pass did not finish");
}

describe("connector addresses", () => {
  it("accepts the scheme of the kind, refuses credentials in the address", () => {
    expect(checkConnectorUrl("imap", "imaps://posta.azienda.lan").host).toBe("posta.azienda.lan");
    expect(() => checkConnectorUrl("imap", "https://posta.azienda.lan")).toThrow(ConnectorError);
    expect(() => checkConnectorUrl("webdav", "https://mario:pw@cloud.azienda.lan/dav/")).toThrow(ConnectorError);
    expect(() => checkConnectorUrl("webdav", "ftp://cloud.azienda.lan/")).toThrow(ConnectorError);
  });
});

describe("IMAP connector", () => {
  db()("reads new messages of every folder, once, and starts again on a new UIDVALIDITY", async () => {
    const v = await new VaultStore(sql!, 16).create({ kind: "space", slug: `imap-${run}`, name: "imap" });
    mailbox.set("INBOX", { uidValidity: "7", messages: [1, 2, 3, 4].map((n) => ({ uid: n * 10, raw: eml(n, `Ordine ${n}`) })) });
    mailbox.set("Clienti", { uidValidity: "3", messages: [{ uid: 5, raw: eml(5, "Rinnovo") }] });
    let t = Date.now();
    const c = await service!.create({ vaultId: v.id, kind: "imap", name: "Posta commerciale", url: "imaps://posta.azienda.lan", username: "commerciale", password: "pw-segreta", folders: ["INBOX", "Clienti"], classification: 1 });
    expect(hosts).toContain("posta.azienda.lan");
    expect(JSON.stringify(c)).not.toContain("pw-segreta");
    const [row] = await sql!<{ s: Buffer }[]>`select secret_enc as s from connectors where id = ${c.id}`;
    expect(row!.s.toString("latin1")).not.toContain("pw-segreta");

    let s = await waitIdle(c.id, t);
    expect(lastLogin).toBe("commerciale:pw-segreta@posta.azienda.lan");
    // batch of 3: the first pass leaves work, the next phase continues at once
    expect(s.stats.stored).toBe(5);
    const [{ state }] = (await sql!`select state from connectors where id = ${c.id}`) as unknown as [{ state: Record<string, { uidValidity: string; lastUid: number }> }];
    expect(state).toEqual({ INBOX: { uidValidity: "7", lastUid: 40 }, Clienti: { uidValidity: "3", lastUid: 5 } });
    const srcs = await sql!<{ origin: string; name: string }[]>`select origin, name from sources where vault_id = ${v.id} and parent_id is null order by name`;
    expect(srcs.map((x) => x.origin)).toEqual(Array(5).fill("connector"));

    // a new message, and the same folder again: only the new one
    mailbox.get("INBOX")!.messages.push({ uid: 50, raw: eml(6, "Ordine 6") });
    t = Date.now();
    await service!.runNow(c.id);
    s = await waitIdle(c.id, t);
    expect(s.stats.stored).toBe(6);

    // a download that fails: the checkpoint moves on, and the failed message is tried again
    // after the folder (here at once, in the same pass), not left behind
    mailbox.get("INBOX")!.messages.push({ uid: 60, raw: eml(7, "Ordine 7") }, { uid: 70, raw: eml(8, "Ordine 8") });
    failOnce.add(60);
    t = Date.now();
    await service!.runNow(c.id);
    s = await waitIdle(c.id, t);
    expect(s.stats).toMatchObject({ stored: 8, errors: 1 });
    const [item] = await sql!<{ status: string }[]>`select status from connector_items where connector_id = ${c.id} and key = 'INBOX/7/60'`;
    expect(item!.status).toBe("stored");

    // a new UIDVALIDITY: the folder is read again, the same messages are duplicates
    mailbox.set("Clienti", { uidValidity: "4", messages: [{ uid: 1, raw: eml(5, "Rinnovo") }] });
    t = Date.now();
    await service!.runNow(c.id);
    s = await waitIdle(c.id, t);
    expect(s.stats).toMatchObject({ stored: 8, duplicates: 1 });

    // emails become at least "riservato" when the ingestion runs (the email rule of the pipeline)
    for (let i = 0; i < 200; i++) {
      const [{ open }] = (await sql!`select count(*)::int as open from sources s join tasks t on t.id = s.task_id where s.vault_id = ${v.id} and t.status not in ('done', 'failed', 'cancelled')`) as unknown as [{ open: number }];
      if (!open) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const cls = await sql!<{ c: number }[]>`select distinct classification as c from sources where vault_id = ${v.id} and parent_id is null`;
    expect(cls).toEqual([{ c: 2 }]);
  });
});

describe("IMAP connector, a folder that is gone", () => {
  db()("reads the other folders and says which one it could not read", async () => {
    const v = await new VaultStore(sql!, 16).create({ kind: "space", slug: `imap2-${run}`, name: "imap2" });
    mailbox.set("Vendite", { uidValidity: "1", messages: [{ uid: 1, raw: eml(9, "Vendite") }] });
    const t = Date.now();
    const c = await service!.create({ vaultId: v.id, kind: "imap", name: "Posta", url: "imaps://posta.azienda.lan", username: "u", password: "p", folders: ["Sparita", "Vendite"] });
    const s = await waitIdle(c.id, t);
    expect(s.stats.stored).toBe(1);
    expect(s.error).toContain("Sparita");
  });
});

it("a WebDAV address that cannot be decoded does not stop the listing", async () => {
  const r = (href: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>"1"</d:getetag></d:prop></d:propstat></d:response>`;
  const fake = (async () => new Response(`<d:multistatus xmlns:d="DAV:">${r("/base/100%.txt")}${r("/base/ok.txt")}</d:multistatus>`, { status: 207 })) as unknown as typeof fetch;
  const l = await davList("http://nas.azienda.lan/base/", "u", "p", { fetch: fake });
  expect(l.files.map((f) => f.path)).toEqual(["ok.txt"]);
  expect(l.complete).toBe(false); // nothing is taken as deleted
});

it("a hostile WebDAV answer ends quickly and the password stays on the host of the connector", async () => {
  const answer = (body: string) => (async () => new Response(body, { status: 207 })) as unknown as typeof fetch;
  const t0 = Date.now();
  await expect(davList("http://nas.azienda.lan/base/", "u", "p", { fetch: answer("<d:response>".repeat(90_000)) })).rejects.toThrow(/non valido/);
  await expect(davList("http://nas.azienda.lan/base/", "u", "p", { fetch: answer("<d:href".repeat(150_000)) })).rejects.toThrow(/non valido/);
  expect(Date.now() - t0).toBeLessThan(1000);
  await expect(davList("http://nas.azienda.lan/base/", "u", "p", { fetch: answer("x".repeat(5000)), maxListing: 1000 })).rejects.toThrow("too_large");

  // "//other:port/x" after the base: a path, never another host
  const asked: string[] = [];
  const fake = (async (u: URL | string) => {
    asked.push(new URL(u).host);
    const r = (href: string, inner: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${inner}</d:prop></d:propstat></d:response>`;
    return new Response(`<d:multistatus xmlns:d="DAV:">${r("http://nas.azienda.lan//127.0.0.1:9999/a.txt", "<d:resourcetype/>")}${r("http://nas.azienda.lan//127.0.0.1:9999/sub/", "<d:resourcetype><d:collection/></d:resourcetype>")}${r("http://altro.example/x.txt", "<d:resourcetype/>")}</d:multistatus>`, { status: 207 });
  }) as unknown as typeof fetch;
  const l = await davList("http://nas.azienda.lan/", "u", "p", { fetch: fake });
  expect(l.files.every((f) => new URL(f.href).host === "nas.azienda.lan")).toBe(true);
  await davGet("http://nas.azienda.lan/", l.files[0]!.href, "u", "p", 1e6, { fetch: fake });
  expect(new Set(asked)).toEqual(new Set(["nas.azienda.lan"]));
  await expect(davGet("http://nas.azienda.lan/", "//127.0.0.1:9999/a.txt", "u", "p", 1e6, { fetch: fake })).rejects.toThrow(/altro server/);

  // the size is checked while the body arrives, whatever the header says
  const endless = (async () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(65_536)) }))) as unknown as typeof fetch;
  await expect(davGet("http://nas.azienda.lan/", "/f", "u", "p", 1e6, { fetch: endless })).rejects.toThrow("too_large");
});

describe("WebDAV connector", () => {
  it("lists a share recursively and stays below the base folder", async () => {
    files.clear();
    put("a.md", "# A", "e1");
    put("Clienti/Alpi/b.md", "# B", "e2");
    files.set("/remote.php/dav/files/mario/Altro/x.md", { body: "fuori", etag: "x" });
    const r = await davList(davBase, "mario", "segreta");
    expect(r.complete).toBe(true);
    expect(r.files.map((f) => f.path).sort()).toEqual(["Clienti/Alpi/b.md", "a.md"]);
    await expect(davList(davBase, "mario", "sbagliata")).rejects.toThrow(/401/);
  });

  db()("stores new and changed files, and removes deleted ones unless that is a mass change", async () => {
    files.clear();
    for (let i = 0; i < 8; i++) put(`doc-${i}.md`, `# Documento ${i}\n\nTesto ${i} della prova ${run}.`, `v1-${i}`);
    const v = await new VaultStore(sql!, 16).create({ kind: "space", slug: `dav-${run}`, name: "dav" });
    let t = Date.now();
    const c = await service!.create({ vaultId: v.id, kind: "webdav", name: "Nextcloud contratti", url: davBase, username: "mario", password: "segreta", removeMissing: true });
    let s = await waitIdle(c.id, t);
    expect(s.stats.stored).toBe(8);

    // one file changed, one deleted
    const item = async (key: string) => (await sql!<{ source_id: string | null; status: string }[]>`select source_id, status from connector_items where connector_id = ${c.id} and key = ${key}`)[0]!;
    const before = await item("doc-0.md");
    const gone = await item("doc-1.md");
    await sql!`update sources set classification = 3 where id = ${before.source_id}`; // raised by an administrator
    put("doc-0.md", `# Documento 0\n\nTesto rinnovato della prova ${run}.`, "v2-0");
    files.delete("/remote.php/dav/files/mario/Contratti/doc-1.md");
    t = Date.now();
    await service!.runNow(c.id);
    s = await waitIdle(c.id, t);
    const after = await item("doc-0.md");
    expect(after.source_id).not.toBe(before.source_id);
    expect((await store!.get(after.source_id!))!.classification).toBe(3);
    const [old] = await sql!<{ meta: { replacedBy?: string } }[]>`select meta from sources where id = ${before.source_id}`;
    expect(old!.meta.replacedBy).toBe(after.source_id);
    expect((await item("doc-1.md")).status).toBe("gone");
    expect(removed).toContain(gone.source_id);
    expect(s.stats).toMatchObject({ replaced: 1, removed: 1, goneHeld: 0 });

    // six of the files go at once: more than a fifth of the vault, the removal waits
    const n = removed.length;
    for (let i = 2; i < 8; i++) files.delete(`/remote.php/dav/files/mario/Contratti/doc-${i}.md`);
    t = Date.now();
    await service!.runNow(c.id);
    s = await waitIdle(c.id, t);
    expect(s.stats.goneHeld).toBe(6);
    expect(removed).toHaveLength(n);
    await expect(service!.removeMissing(c.id)).rejects.toBeInstanceOf(ConnectorError);
    expect(await service!.removeMissing(c.id, { confirm: true })).toEqual({ removed: 6, kept: 0, held: 0 });

    // a wrong password: the error is recorded, the task sleeps until the next interval
    t = Date.now();
    await service!.update(c.id, { password: "sbagliata" });
    for (let i = 0; i < 200 && !(await service!.get(c.id))!.error; i++) await new Promise((r) => setTimeout(r, 50));
    expect((await service!.get(c.id))!.error).toMatch(/401/);
  });
});

describe("SMB connector", () => {
  it("reads share, folder and domain from the address and the user name", () => {
    expect(smbTarget("smb://nas.azienda.lan/dati/Commerciale/Offerte")).toEqual({ host: "nas.azienda.lan", port: 445, share: "dati", base: "Commerciale/Offerte" });
    expect(smbTarget("smb://10.0.0.5:4445/pubblica")).toEqual({ host: "10.0.0.5", port: 4445, share: "pubblica", base: "" });
    expect(() => checkConnectorUrl("smb", "smb://nas.azienda.lan/")).toThrow(ConnectorError);
    expect(() => checkConnectorUrl("smb", "https://nas.azienda.lan/dati")).toThrow(ConnectorError);
    expect(smbUser("AZIENDA\\mario")).toEqual({ domain: "AZIENDA", username: "mario" });
    expect(smbUser("mario@azienda.lan")).toEqual({ domain: "", username: "mario@azienda.lan" });
  });

  db()("stores the files of a share, a changed file again, and closes the connection", async () => {
    smbFiles.clear();
    smbFiles.set("listino.md", { body: `# Listino ${run}

Prezzi 2026.`, at: new Date("2026-11-01T10:00:00Z") });
    smbFiles.set("Clienti/Alpi/offerta.md", { body: `# Offerta Alpi ${run}

Quaranta postazioni.`, at: new Date("2026-11-02T10:00:00Z") });
    const v = await new VaultStore(sql!, 16).create({ kind: "space", slug: `smb-${run}`, name: "smb" });
    let t = Date.now();
    const c = await service!.create({ vaultId: v.id, kind: "smb", name: "NAS commerciale", url: "smb://nas.azienda.lan/dati/Commerciale", username: "AZIENDA\\mario", password: "nas-pw" });
    expect(open.get(c.id)).toBe("nas.azienda.lan");
    let s = await waitIdle(c.id, t);
    expect(smbLogin).toBe("AZIENDA\\mario:nas-pw@nas.azienda.lan/dati");
    expect(s.stats.stored).toBe(2);
    const [src] = await sql!<{ path: string; origin: string }[]>`select path, origin from sources where vault_id = ${v.id} and name = 'offerta.md'`;
    expect(src).toEqual({ path: "smb://nas.azienda.lan/dati/Commerciale/Clienti/Alpi/offerta.md", origin: "connector" });
    expect(smbClosed).toBeGreaterThan(0);

    smbFiles.set("listino.md", { body: `# Listino ${run}

Prezzi 2027.`, at: new Date("2026-12-01T10:00:00Z") });
    t = Date.now();
    await service!.runNow(c.id);
    s = await waitIdle(c.id, t);
    expect(s.stats.replaced).toBe(1);

    t = Date.now();
    await service!.update(c.id, { password: "sbagliata" });
    for (let i = 0; i < 200 && !(await service!.get(c.id))!.error; i++) await new Promise((r) => setTimeout(r, 50));
    expect((await service!.get(c.id))!.error).toMatch(/LOGON_FAILURE/);
    await service!.delete(c.id);
  });
});

describe("egress of connectors", () => {
  db()("a deleted connector closes its host; syncEgress follows connectors created or deleted elsewhere", async () => {
    const v = await new VaultStore(sql!, 16).create({ kind: "space", slug: `egress-${run}`, name: "egress" });
    const c = await service!.create({ vaultId: v.id, kind: "imap", name: "Da chiudere", url: "imaps://chiusa.azienda.lan", username: "u", password: "p" });
    expect(open.get(c.id)).toBe("chiusa.azienda.lan");
    await service!.update(c.id, { status: "paused" });
    expect(await service!.delete(c.id)).toBe(true);
    expect(open.has(c.id)).toBe(false);

    // another node: an entry for a connector that no longer exists is closed, a missing one opened
    open.set("con_sparito", "vecchio.azienda.lan");
    const d = await service!.create({ vaultId: v.id, kind: "imap", name: "Altro nodo", url: "imaps://altro.azienda.lan", username: "u", password: "p" });
    await service!.update(d.id, { status: "paused" });
    open.delete(d.id);
    await service!.syncEgress();
    expect(open.has("con_sparito")).toBe(false);
    expect(open.get(d.id)).toBe("altro.azienda.lan");
    await service!.delete(d.id);
  });
});
