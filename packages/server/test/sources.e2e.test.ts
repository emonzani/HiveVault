import { randomBytes } from "node:crypto";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import JSZip from "jszip";
import { AuthService, base32Decode, totp } from "@cb/auth";
import { FsBlobStore } from "@cb/blobs";
import { EmbeddingIndexer, PageStore, SearchEngine, VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { Compiler, defineIngestTask, IngestService, SourceStore } from "@cb/ingest";
import { MockEndpoint, ModelDispatcher, MOCK_EMBED_MODEL } from "@cb/models";
import { parseFile } from "@cb/parsers";
import { ulid } from "@cb/shared";
import { TaskEngine } from "@cb/tasks";
import { buildApp } from "../src/app.ts";

const DIMS = 16;
const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const tmp = await mkdtemp(path.join(os.tmpdir(), "cb-src-e2e-"));
const dispatcher = new ModelDispatcher({ expected: { embed: { model: MOCK_EMBED_MODEL, dimensions: DIMS } } });
await dispatcher.addEndpoint(new MockEndpoint({ kind: "embed", dimensions: DIMS }));
const auth = sql ? new AuthService(sql, { masterKey: randomBytes(32), webauthn: { rpId: "localhost", rpName: "x", origins: ["http://localhost"] } }) : undefined;
const vaults = sql ? new VaultStore(sql, DIMS) : undefined;
const search = sql ? new SearchEngine(sql, dispatcher, { dims: DIMS, embedModel: MOCK_EMBED_MODEL }) : undefined;
const store = sql ? new SourceStore(sql, new FsBlobStore(path.join(tmp, "blobs"), randomBytes(32))) : undefined;
const task = sql
  ? defineIngestTask({
      store: store!,
      parse: (d, n) => parseFile(d, n),
      indexer: () => new EmbeddingIndexer(sql, dispatcher, { model: MOCK_EMBED_MODEL }),
      compiler: new Compiler(sql, store!, new PageStore(sql), search!, dispatcher, { useModel: "never" }),
      chunk: { minTokens: 1 },
      name: `ingest-e2e-${run}`,
      readerOf: (id) => auth!.access.readerOf(id),
    })
  : undefined;
const engine = sql ? new TaskEngine(sql, { pollMs: 50 }).register(task!) : undefined;
const ingest = sql ? new IngestService(sql, store!, engine!, task!, undefined, { compileUploads: false }) : undefined;
await engine?.start();
const app: FastifyInstance | undefined = sql
  ? await buildApp({ sql, auth: auth!, vaults: vaults!, search: search!, ingest: ingest!, secureCookies: false, loginRateLimitPerMin: 10_000, uploadMaxBytes: 64 * 1024 })
  : undefined;
afterAll(async () => {
  await app?.close();
  await engine?.stop();
  await auth?.stop();
  dispatcher.stop();
  await rm(tmp, { recursive: true, force: true });
  await sql?.end();
});
const db = () => (sql ? it : it.skip);

class Client {
  cookie = "";
  csrf = "";
  bearer = "";
  async call(method: string, url: string, payload?: unknown, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
    const h: Record<string, string> = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    if (this.bearer) h.authorization = `Bearer ${this.bearer}`;
    if (method !== "GET" && this.csrf) h["x-cb-csrf"] = this.csrf;
    return app!.inject({ method: method as "GET", url, headers: h, ...(payload !== undefined ? { payload: payload as string } : {}) });
  }
  upload(vaultId: string, files: { name: string; data: Buffer }[], fields: Record<string, string> = {}) {
    const boundary = "----cb" + randomBytes(6).toString("hex");
    const parts: Buffer[] = [];
    for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    for (const f of files) {
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), f.data, Buffer.from("\r\n"));
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return this.call("POST", `/api/vaults/${vaultId}/sources`, Buffer.concat(parts) as unknown as string, { "content-type": `multipart/form-data; boundary=${boundary}` });
  }
}

async function user(perm: "read" | "write" | "curate" | null, vaultId: string, clearance?: number): Promise<Client> {
  const p = await auth!.principals.createUser({ username: `s${run}-${Math.random().toString(36).slice(2, 7)}`, displayName: "U", ...(clearance !== undefined ? { clearance } : {}) });
  if (perm) await auth!.access.grant(p.id, vaultId, perm, null);
  const { code } = await auth!.totp.createEnrollment(p.id, null);
  const start = await auth!.totp.startEnrollment(code);
  const r = await auth!.enrollConfirm(code, totp(base32Decode(start.secretBase32)));
  const c = new Client();
  c.cookie = `cb_session=${r.session.token}`;
  c.csrf = r.session.csrf;
  return c;
}

async function waitLevel(c: Client, id: string, level: number) {
  for (let i = 0; i < 200; i++) {
    const s = (await c.call("GET", `/api/sources/${id}`)).json();
    // the level is saved before the task ends, and a reingest keeps the level while its new task
    // is queued: a source is still "busy" until its task is neither queued nor running
    if (s.level >= level && s.task?.status !== "running" && s.task?.status !== "queued") return s;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timeout");
}

describe("sources over HTTP", () => {
  db()("upload, status, search, original download; permissions per role", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srcapi-${run}`, name: "S" });
    const writer = await user("write", v.id);
    const reader = await user("read", v.id);
    const content = Buffer.from(`# Offerta ${run}\n\nLa fornitura Quarzo-${run} costa 31 euro per postazione.`);
    const up = await writer.upload(v.id, [{ name: "offerta.md", data: content }]);
    expect(up.statusCode).toBe(202);
    const id = up.json().sources[0].id;
    const st = await waitLevel(writer, id, 2);
    expect(st).toMatchObject({ status: "embedded", chunks: 1, task: { status: "done" } });

    const s = (await reader.call("POST", "/api/search", { query: `Quarzo-${run} postazione` })).json();
    expect(s.hits[0].id).toBe(id);
    const orig = await reader.call("GET", `/api/sources/${id}/original`);
    expect(orig.statusCode).toBe(200);
    expect(orig.rawPayload.equals(content)).toBe(true);
    expect(orig.headers["content-disposition"]).toContain("offerta.md");

    expect((await reader.upload(v.id, [{ name: "x.txt", data: Buffer.from("x") }])).statusCode).toBe(403);
    const outsider = await user(null, v.id);
    expect((await outsider.call("GET", `/api/sources/${id}`)).statusCode).toBe(404);
    expect((await outsider.call("GET", `/api/vaults/${v.id}/sources`)).statusCode).toBe(403);
    expect((await writer.call("GET", `/api/vaults/${v.id}/sources`)).json().map((x: { id: string }) => x.id)).toContain(id);
  });

  db()("documents in the pipeline: listed for readers of the vault while their task lives", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srcwork-${run}`, name: "W" });
    const writer = await user("write", v.id);
    const reader = await user("read", v.id);
    const other = await user(null, v.id);
    const id = (await writer.upload(v.id, [{ name: "lavoro.md", data: Buffer.from(`# Lavoro ${run}

Testo.`) }])).json().sources[0].id;
    await waitLevel(writer, id, 1);
    // a compile that waits for the chat model: the source stays at its level, the task lives
    const [s] = await sql!<{ taskId: string }[]>`select task_id as "taskId" from sources where id = ${id}`;
    await sql!`update tasks set status = 'sleeping', phase = 'compile', run_after = now() + interval '1 hour' where id = ${s!.taskId}`;
    const w = (await reader.call("GET", "/api/sources/working")).json();
    expect(w).toContainEqual({ id, phase: "compile", task: "sleeping", waitingModel: true });
    expect((await other.call("GET", "/api/sources/working")).json()).not.toContainEqual(expect.objectContaining({ id }));
    await sql!`update tasks set status = 'done', finished_at = now() where id = ${s!.taskId}`;
    expect((await reader.call("GET", "/api/sources/working")).json()).not.toContainEqual(expect.objectContaining({ id }));
  });

  db()("API accounts never receive original files, and need the ingest scope to upload", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srcapi2-${run}`, name: "S2" });
    const writer = await user("write", v.id);
    const id = (await writer.upload(v.id, [{ name: "a.txt", data: Buffer.from("segreto aziendale " + run) }])).json().sources[0].id;
    await waitLevel(writer, id, 1);
    const acct = await auth!.principals.createApiAccount({ name: `bot-${run}-${Math.random().toString(36).slice(2, 6)}`, scopes: ["read"] });
    await auth!.access.grant(acct.id, v.id, "write", null);
    const bot = new Client();
    bot.bearer = (await auth!.apiKeys.issue(acct.id)).key;
    expect((await bot.call("GET", `/api/sources/${id}`)).statusCode).toBe(200);
    const o = await bot.call("GET", `/api/sources/${id}/original`);
    expect(o.statusCode).toBe(403);
    expect(o.json().error.message).toMatch(/originali/);
    expect((await bot.upload(v.id, [{ name: "b.txt", data: Buffer.from("b") }])).statusCode).toBe(403); // read scope caps write
  });

  db()("refuses oversized files, internal links; compile now reaches I3", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srcapi3-${run}`, name: "S3" });
    const writer = await user("write", v.id);
    const big = await writer.upload(v.id, [{ name: "grande.txt", data: Buffer.alloc(100 * 1024, 97) }]);
    expect(big.statusCode).toBe(400);
    expect(big.json().error.message).toMatch(/supera il limite/);
    const link = await writer.call("POST", `/api/vaults/${v.id}/links`, { url: "http://192.168.1.10:8000/v1/models" });
    expect(link.statusCode).toBe(400);
    expect(link.json().error.message).toMatch(/rete interna/);
    const id = (await writer.upload(v.id, [{ name: "c.md", data: Buffer.from(`# Decisione ${run}\n\nScegliamo PostgreSQL.`) }])).json().sources[0].id;
    await waitLevel(writer, id, 2);
    expect((await writer.call("POST", `/api/sources/${id}/compile`)).statusCode).toBe(200);
    const done = await waitLevel(writer, id, 3);
    expect(done.compiledPage).toMatch(/^spg_/);
  });

  db()("review: mark as reviewed, delete with its pages and files, replace a link", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srcrev-${run}`, name: "R" });
    const writer = await user("write", v.id);
    const other = await user("write", v.id);
    const curator = await user("curate", v.id);
    const ids = async () => (await writer.call("GET", "/api/review?limit=500")).json().map((x: { id: string }) => x.id);

    // a document with little text is in the list until a person accepts it
    const id = (await writer.upload(v.id, [{ name: "poco.md", data: Buffer.from(`# Poco ${run}

Testo.`) }])).json().sources[0].id;
    await waitLevel(writer, id, 2);
    await sql!`update sources set meta = meta || '{"warnings": ["little_text"]}' where id = ${id}`;
    expect(await ids()).toContain(id);
    expect((await writer.call("POST", `/api/sources/${id}/reviewed`)).statusCode).toBe(200);
    expect(await ids()).not.toContain(id);
    expect((await writer.call("POST", `/api/sources/${id}/reingest`)).statusCode).toBe(200);
    const [m] = await sql!<{ reviewed: boolean }[]>`select meta ? 'reviewed' as reviewed from sources where id = ${id}`;
    expect(m!.reviewed).toBe(false); // a new result is reviewed again
    await waitLevel(writer, id, 2);

    // a link: only link sources have an address; a refused URL leaves the source as it is
    expect((await writer.call("POST", `/api/sources/${id}/relink`, { url: "https://example.com/" })).statusCode).toBe(400);
    await sql!`update sources set origin = 'link', path = 'https://example.com/x' where id = ${id}`;
    const bad = await writer.call("POST", `/api/sources/${id}/relink`, { url: "http://192.168.1.10:8000/v1/models" });
    expect(bad.statusCode).toBe(400);
    expect((await writer.call("GET", `/api/sources/${id}`)).statusCode).toBe(200);

    // delete: the uploader or a curator; refused while another page cites the document
    expect((await other.call("DELETE", `/api/sources/${id}`)).statusCode).toBe(403);
    const cite = await new PageStore(sql!, { minTokens: 1 }).upsert({ vaultId: v.id, markdown: `---
title: Cita ${run}
---
Vedi.^[${id}#c1]` });
    const cited = await writer.call("DELETE", `/api/sources/${id}`);
    expect(cited.statusCode).toBe(409);
    expect(cited.json().error.message).toContain(`Cita ${run}`);
    await new PageStore(sql!).delete(cite.page.id);
    expect((await writer.call("POST", `/api/sources/${id}/compile`)).statusCode).toBe(200);
    const done = await waitLevel(writer, id, 3);
    const [blob] = await sql!<{ sha: string }[]>`select sha256 as sha from sources where id = ${id}`;
    const del = await curator.call("DELETE", `/api/sources/${id}`);
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ sources: 1, pages: 1 });
    expect((await writer.call("GET", `/api/sources/${id}`)).statusCode).toBe(404);
    expect(await sql!`select 1 from pages where id = ${done.compiledPage}`).toHaveLength(0);
    expect(await sql!`select 1 from chunks where source_id = ${id}`).toHaveLength(0);
    expect(await store!.blobs.has(v.id, blob!.sha)).toBe(false);
    const [a] = await sql!<{ action: string }[]>`select action from audit_log where resource = ${id} and action = 'source.delete'`;
    expect(a).toBeTruthy();
  });

  db()("retract: a cited document leaves the pages that cite it, then goes (A1)", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srcret-${run}`, name: "Ret" });
    const writer = await user("write", v.id);
    const curator = await user("curate", v.id);
    const a = (await writer.upload(v.id, [{ name: "a.md", data: Buffer.from(`# Offerta A ${run}\n\nSede a Milano, 40 dipendenti.`) }])).json().sources[0].id as string;
    const b = (await writer.upload(v.id, [{ name: "b.md", data: Buffer.from(`# Offerta B ${run}\n\nSettore logistica, 40 dipendenti.`) }])).json().sources[0].id as string;
    await waitLevel(writer, a, 2);
    await waitLevel(writer, b, 2);
    const pages = new PageStore(sql!, { minTokens: 1 });
    const acme = `---\ntitle: Acme ${run}\ntype: entity/company\nsources: [${a}, ${b}]\n---\n# Acme ${run}\n\n## Stato attuale\n\n- Sede: Milano ^[${a}#c0]\n- Dipendenti: 40 ^[${a}#c0] ^[${b}#c0]\n- Settore: logistica ^[${b}#c0]\n\n> [!conflict] Fatturato\n> - 10 M ^[${a}#c0]\n> - 12 M ^[${b}#c0]\n`;
    const p1 = await pages.upsert({ vaultId: v.id, markdown: acme.replace("Milano", "Roma") });
    await pages.upsert({ vaultId: v.id, id: p1.page.id, markdown: acme }); // version 1 cites A too
    const p2 = await pages.upsert({ vaultId: v.id, markdown: `---\ntitle: Solo A ${run}\ntype: concept\n---\nUn fatto. ^[${a}#c0]\n` });
    const p3 = await pages.upsert({ vaultId: v.id, markdown: `---\ntitle: Nota ${run}\n---\nScritto da una persona.\n\nDetto in A. ^[${a}#c0]\n` });

    // delete refuses with a code the web app answers with the retraction
    const del = await writer.call("DELETE", `/api/sources/${a}`);
    expect(del.statusCode).toBe(409);
    expect(del.json().error.code).toBe("cited");

    const r = await curator.call("POST", `/api/sources/${a}/retract`, {});
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ sources: 1, rewritten: 2, deleted: 1, lines: 4, checkpoint: null });
    const body = (await PageStore.get(sql!, p1.page.id))!;
    expect(body.body).not.toContain(a);
    expect(body.body).not.toContain("Sede");
    expect(body.body).toContain(`- Dipendenti: 40 ^[${b}#c0]`);
    expect(body.body).toContain(`- Fatturato: 12 M ^[${b}#c0]`);
    expect(body.body).not.toContain("[!conflict]");
    expect(body.frontmatter.sources).toEqual([b]);
    expect(await PageStore.get(sql!, p2.page.id)).toBeUndefined();
    const note = (await PageStore.get(sql!, p3.page.id))!;
    expect(note.body).toContain("Scritto da una persona.");
    expect(note.body).not.toContain(a);
    // no earlier version of the rewritten pages keeps the retracted text
    expect(await sql!`select 1 from page_versions where page_id = any(${[p1.page.id, p3.page.id]}) and body like ${`%${a}%`}`).toHaveLength(0);
    expect((await writer.call("GET", `/api/sources/${a}`)).statusCode).toBe(404);
    expect(await sql!`select 1 from audit_log where resource = ${a} and action = 'source.retract'`).toHaveLength(1);

    // a retraction of more than a fifth of the vault asks again, then saves a checkpoint first
    for (let i = 0; i < 6; i++) await pages.upsert({ vaultId: v.id, markdown: `---\ntitle: Dip ${i} ${run}\ntype: concept\n---\nFatto ${i}. ^[${b}#c0]\n` });
    const mass = await curator.call("POST", `/api/sources/${b}/retract`, {});
    expect(mass.statusCode).toBe(409);
    expect(mass.json().error.code).toBe("mass_change");
    const ok = await curator.call("POST", `/api/sources/${b}/retract`, { confirm: true });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().deleted).toBe(7); // the 6 pages and Acme, which cited only B now
    expect(ok.json().checkpoint).toMatch(/^chk_/);
  });

  db()("the same bytes as a source the caller cannot read: a source of its own, no sign of the other, which does not change", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srcdup-${run}`, name: "D" });
    const writer = await user("write", v.id, 1);
    const secret = Buffer.from(`Segreto ${run}: piano di riorganizzazione.`);
    const { source: hidden } = await store!.create(secret, { vaultId: v.id, name: "piano-riservato.txt", origin: "upload", classification: 3 }, "system");
    const up = await writer.upload(v.id, [{ name: "copia.txt", data: secret }], { compile: "true" });
    expect(up.statusCode).toBe(202);
    const copy = up.json().sources[0];
    expect(copy).toMatchObject({ name: "copia.txt", created: true, classification: 1 });
    expect(copy.id).not.toBe(hidden.id);
    const rows = await sql!<{ id: string; name: string; compile: boolean; taskId: string | null }[]>`
      select id, name, compile, task_id as "taskId" from sources where vault_id = ${v.id} and sha256 = ${hidden.sha256} and id = ${hidden.id}`;
    expect(rows).toEqual([{ id: hidden.id, name: "piano-riservato.txt", compile: false, taskId: null }]);
    await auth!.audit.flush();
    const [audit] = await sql!<{ resource: string | null; data: Record<string, unknown> }[]>`
      select resource, data from audit_log where action = 'source.upload' and data->>'vault' = ${v.id}`;
    expect(audit).toMatchObject({ resource: copy.id, data: { name: "copia.txt", created: true } });
    // the same file again: the copy the caller can read
    expect((await writer.upload(v.id, [{ name: "copia.txt", data: secret }])).json().sources[0]).toMatchObject({ id: copy.id, created: false });
    // both sources have the original; one goes, the other keeps it
    await waitLevel(writer, copy.id, 2);
    await writer.call("DELETE", `/api/sources/${copy.id}`);
    expect((await store!.readBlob(v.id, hidden.sha256)).equals(secret)).toBe(true);

    // a level that is not one is refused, never ignored
    const wrong = await writer.upload(v.id, [{ name: "x.txt", data: Buffer.from(`x ${run}`) }], { classification: "Riservato" });
    expect(wrong.statusCode).toBe(400);

    // a source the caller can read: the answer names it, as before
    const open = Buffer.from(`Interno ${run}: orari della mensa.`);
    const { source: known } = await store!.create(open, { vaultId: v.id, name: "mensa.txt", origin: "upload", classification: 1 }, "system");
    const again = (await writer.upload(v.id, [{ name: "mensa-copia.txt", data: open }], { compile: "true" })).json().sources[0];
    expect(again).toMatchObject({ id: known.id, name: "mensa.txt", created: false });
    expect((await store!.get(known.id))!.compile).toBe(true);
  });

  db()("an upload-only key follows its own uploads and reads nothing else", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srcing-${run}`, name: "I" });
    const { source: other } = await store!.create(Buffer.from(`Altro ${run}`), { vaultId: v.id, name: "altro.txt", origin: "upload", classification: 1 }, "system");
    const p = await auth!.principals.createApiAccount({ name: `ing-${run}`, scopes: ["ingest"], clearance: 1 });
    await auth!.access.grant(p.id, v.id, "write", null);
    const c = new Client();
    c.bearer = (await auth!.apiKeys.issue(p.id)).key;
    const up = await c.upload(v.id, [{ name: "mio.txt", data: Buffer.from(`Mio ${run}`) }]);
    expect(up.statusCode, up.body).toBe(202);
    expect((await c.call("GET", `/api/sources/${up.json().sources[0].id}`)).statusCode).toBe(200);
    expect((await c.call("GET", `/api/sources/${other.id}`)).statusCode).toBe(404);
    expect((await c.call("GET", `/api/vaults/${v.id}/sources`)).statusCode).toBe(403);
    expect((await c.call("GET", "/api/sources/working")).statusCode).toBe(403);
  });

  db()("archive members never change a source the uploader cannot read; a readable one changes as before", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srczip-${run}`, name: "Z" });
    const writer = await user("write", v.id, 1);
    const secret = Buffer.from(`Segreto ${run}: elenco dei tagli.`);
    const open = Buffer.from(`Interno ${run}: calendario delle ferie.`);
    const { source: hidden } = await store!.create(secret, { vaultId: v.id, name: "tagli.txt", origin: "upload", classification: 3 }, "system");
    const { source: known } = await store!.create(open, { vaultId: v.id, name: "ferie.txt", origin: "upload", classification: 1 }, "system");
    const zip = new JSZip();
    zip.file("a.txt", secret);
    zip.file("b.txt", open);
    zip.file("c.txt", `Nuovo ${run}: verbale della riunione.`);
    const up = await writer.upload(v.id, [{ name: "pacchetto.zip", data: await zip.generateAsync({ type: "nodebuffer" }) }], { compile: "true" });
    const id = up.json().sources[0].id;
    await waitLevel(writer, id, 1);

    const [h] = await sql!<{ compile: boolean; parentId: string | null; taskId: string | null }[]>`
      select compile, parent_id as "parentId", task_id as "taskId" from sources where id = ${hidden.id}`;
    expect(h).toEqual({ compile: false, parentId: null, taskId: null });
    expect((await store!.get(known.id))!).toMatchObject({ compile: true, parentId: null, taskId: null });
    const children = await sql!<{ name: string }[]>`select name from sources where parent_id = ${id}`;
    expect(children.map((c) => c.name)).toEqual(["c.txt"]);

    // a parse that runs again finds its own members, also with a reader that sees nothing
    const nobody = { id: "nessuno", vaults: [], clearance: -1 };
    const retry = await store!.create(Buffer.from(`Nuovo ${run}: verbale della riunione.`), { vaultId: v.id, name: "c.txt", origin: "attachment", parentId: id }, nobody);
    expect(retry).toMatchObject({ created: false, source: { parentId: id, name: "c.txt" } });
    expect((await store!.create(secret, { vaultId: v.id, name: "a.txt", origin: "attachment", parentId: id }, nobody)).source).toBeNull();
  });

  db()("server-sent events report status changes of the caller's vaults", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srcsse-${run}`, name: "SSE" });
    const writer = await user("write", v.id);
    await app!.listen({ port: 0, host: "127.0.0.1" });
    const port = (app!.server.address() as { port: number }).port;
    const events: string[] = [];
    const req = http.get({ host: "127.0.0.1", port, path: "/api/events", headers: { cookie: writer.cookie } }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (d: string) => events.push(d));
    });
    await new Promise((r) => setTimeout(r, 300));
    await writer.upload(v.id, [{ name: "e.txt", data: Buffer.from("evento " + run) }]);
    const parsed = () =>
      events
        .join("")
        .split("\n\n")
        .filter((b) => b.startsWith("event: source"))
        .map((b) => JSON.parse(b.split("\ndata: ")[1]!) as { vault: string; level: number; status: string });
    for (let i = 0; i < 100 && !parsed().some((e) => e.level === 2); i++) await new Promise((r) => setTimeout(r, 100));
    req.destroy();
    const got = parsed();
    expect(got.length).toBeGreaterThan(0);
    expect(got.every((e) => e.vault === v.id)).toBe(true); // only the caller's vaults
    expect(got.map((e) => e.status)).toEqual(expect.arrayContaining(["stored", "indexed", "embedded"]));
  });

  db()("an upload refuses a classification sent after the file (it would not apply to it)", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srcorder-${run}`, name: "Ordine" });
    const writer = await user("write", v.id, 3);
    const b = "----cbord" + randomBytes(4).toString("hex");
    const body = Buffer.concat([
      Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="dopo.txt"\r\nContent-Type: text/plain\r\n\r\n`),
      Buffer.from(`riservato ${run}`),
      Buffer.from(`\r\n--${b}\r\nContent-Disposition: form-data; name="classification"\r\n\r\n3\r\n--${b}--\r\n`),
    ]);
    const r = await writer.call("POST", `/api/vaults/${v.id}/sources`, body as unknown as string, { "content-type": `multipart/form-data; boundary=${b}` });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toMatch(/prima dei file/);
  });

  db()("server-sent events never announce a source above the caller's clearance", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srcsse2-${run}`, name: "SSE2" });
    const writer = await user("write", v.id, 3);
    const reader = await user("read", v.id, 1);
    await app!.listen({ port: 0, host: "127.0.0.1" }).catch(() => {}); // already listening after the test above
    const port = (app!.server.address() as { port: number }).port;
    let raw = "";
    const req = http.get({ host: "127.0.0.1", port, path: "/api/events", headers: { cookie: reader.cookie } }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (d: string) => (raw += d));
    });
    await new Promise((r) => setTimeout(r, 300));
    const secret = (await writer.upload(v.id, [{ name: "segreto.txt", data: Buffer.from("riservato " + run) }], { classification: "3" })).json().sources[0].id;
    const open = (await writer.upload(v.id, [{ name: "aperto.txt", data: Buffer.from("interno " + run) }])).json().sources[0].id;
    const ids = () => raw.split("\n\n").filter((b) => b.startsWith("event: source")).map((b) => (JSON.parse(b.split("\ndata: ")[1]!) as { id: string }).id);
    for (let i = 0; i < 100 && !ids().includes(open); i++) await new Promise((r) => setTimeout(r, 100));
    await waitLevel(writer, secret, 2);
    req.destroy();
    expect(ids()).toContain(open);
    expect(ids()).not.toContain(secret);
  });

  db()("one account holds a bounded number of event streams, and gets them back when they close", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srcsse4-${run}`, name: "SSE4" });
    const reader = await user("read", v.id);
    await app!.listen({ port: 0, host: "127.0.0.1" }).catch(() => {});
    const port = (app!.server.address() as { port: number }).port;
    const open = () =>
      new Promise<{ status: number; close(): void }>((ok, no) => {
        const req = http.get({ host: "127.0.0.1", port, path: "/api/events", agent: false, headers: { cookie: reader.cookie } }, (res) => {
          res.resume();
          res.on("error", () => {});
          ok({ status: res.statusCode!, close: () => req.destroy() });
        });
        req.on("error", no);
      });
    const all = await Promise.all(Array.from({ length: 50 }, open));
    expect(all.every((s) => s.status === 200)).toBe(true);
    const over = await open();
    expect(over.status).toBe(429);
    for (const s of all) s.close();
    let again = await open();
    for (let i = 0; i < 50 && again.status !== 200; i++) {
      await new Promise((r) => setTimeout(r, 100));
      again = await open();
    }
    expect(again.status).toBe(200);
    again.close();
  });

  db()("closing the server cuts open event streams instead of waiting for them", async () => {
    const v = await vaults!.create({ kind: "space", slug: `srcsse3-${run}`, name: "SSE3" });
    const reader = await user("read", v.id);
    // its own app on one address (0.0.0.0, as in production): "localhost" adds a second
    // server whose connections close does not wait for, and the test would pass without the fix
    const own = await buildApp({ sql: sql!, auth: auth!, vaults: vaults!, search: search!, ingest: ingest!, secureCookies: false, loginRateLimitPerMin: 10_000, uploadMaxBytes: 64 * 1024 });
    await own.listen({ port: 0, host: "0.0.0.0" });
    const port = (own.server.address() as { port: number }).port;
    const ended = new Promise<void>((ok) => {
      http.get({ host: "127.0.0.1", port, path: "/api/events", headers: { cookie: reader.cookie } }, (res) => {
        res.resume();
        res.on("close", () => ok());
      });
    });
    await new Promise((r) => setTimeout(r, 300));
    const t = Date.now();
    await own.close();
    await ended;
    expect(Date.now() - t).toBeLessThan(2000);
  });
});
