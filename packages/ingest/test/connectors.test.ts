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
import { checkConnectorUrl, Compiler, ConnectorError, ConnectorService, davList, defineConnectorTask, defineIngestTask, SourceStore, type MailClient, type MailMessage } from "../src/index.ts";

const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const tmp = await mkdtemp(path.join(os.tmpdir(), "cb-connectors-"));
const secrets = new SecretBox(randomBytes(32), "connectors");

// --- a fake mailbox: folders of messages with UIDs, and a UIDVALIDITY that can change -------------
const mailbox = new Map<string, { uidValidity: string; messages: { uid: number; raw: string }[] }>();
const eml = (n: number, subject: string) =>
  `From: Anna Verdi <anna@cliente.example>\r\nTo: noi@azienda.example\r\nSubject: ${subject}\r\nDate: Mon, 2 Jun 2025 10:0${n % 10}:00 +0000\r\nMessage-ID: <${n}.${run}@cliente.example>\r\n\r\nMessaggio ${n} della prova ${run}: ${subject}.\r\n`;
let lastLogin = "";
const fakeMail = async (url: string, user: string, pass: string): Promise<MailClient> => ({
  async connect() {
    lastLogin = `${user}:${pass}@${new URL(url).host}`;
  },
  async messages(folder, afterUid, limit) {
    const box = mailbox.get(folder) ?? { uidValidity: "1", messages: [] };
    const found = box.messages.filter((m) => m.uid > afterUid);
    return {
      uidValidity: box.uidValidity,
      more: found.length > limit,
      messages: found.slice(0, limit).map((m): MailMessage => ({ uid: m.uid, size: m.raw.length, source: async () => Buffer.from(m.raw) })),
    };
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
const task = sql ? defineConnectorTask({ sql, store: store!, ingestTask: ingestTask!, secrets, mail: fakeMail, remove: async (id) => void removed.push(id), batch: 3, name: `connector-${run}` }) : undefined;
const engine = sql ? new TaskEngine(sql, { pollMs: 50, concurrency: 4 }).register(ingestTask!, task!) : undefined;
const hosts: string[] = [];
const service = sql ? new ConnectorService(sql, engine!, task!, secrets, { allowHost: (u) => void hosts.push(new URL(u).host), remove: async (id) => void removed.push(id) }) : undefined;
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

    // a new UIDVALIDITY: the folder is read again, the same messages are duplicates
    mailbox.set("Clienti", { uidValidity: "4", messages: [{ uid: 1, raw: eml(5, "Rinnovo") }] });
    t = Date.now();
    await service!.runNow(c.id);
    s = await waitIdle(c.id, t);
    expect(s.stats).toMatchObject({ stored: 6, duplicates: 1 });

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
    put("doc-0.md", `# Documento 0\n\nTesto rinnovato della prova ${run}.`, "v2-0");
    files.delete("/remote.php/dav/files/mario/Contratti/doc-1.md");
    t = Date.now();
    await service!.runNow(c.id);
    s = await waitIdle(c.id, t);
    const after = await item("doc-0.md");
    expect(after.source_id).not.toBe(before.source_id);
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
