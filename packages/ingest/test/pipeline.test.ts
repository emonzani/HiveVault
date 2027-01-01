import { randomBytes } from "node:crypto";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { afterAll, describe, expect, it } from "vitest";
import { FsBlobStore } from "@cb/blobs";
import { EmbeddingIndexer, PageStore, SearchEngine, VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { MockEndpoint, ModelDispatcher, MOCK_EMBED_MODEL, type ChatRequest } from "@cb/models";
import { parseFile, ParserBusyError, UnsupportedFormatError } from "@cb/parsers";
import { brainSearch, type ToolContext } from "@cb/mcp";
import { ulid } from "@cb/shared";
import { TaskEngine } from "@cb/tasks";
import { generateFormats } from "../../../bench/corpus/formats.ts";
import { Compiler, defineIngestTask, fetchLink, IngestService, LinkError, SourceStore } from "../src/index.ts";

const DIMS = 16;
const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const tmp = await mkdtemp(path.join(os.tmpdir(), "cb-ingest-"));
const corpus = path.join(tmp, "corpus");
await generateFormats(corpus, 1, 21);

// Scripted "model": reads the source, sends a call with broken JSON arguments, searches,
// writes one page without citation (refused), then a correct entity page citing chunk 0 of the source.
let scriptCalls = 0;
const chat = new MockEndpoint({
  kind: "chat",
  id: "scripted",
  script: (req: ChatRequest, turn: number) => {
    scriptCalls++;
    // like llama-server: the arguments of earlier tool calls must be valid JSON
    for (const m of req.messages) for (const c of m.tool_calls ?? []) JSON.parse(c.function.arguments);
    const srcId = /Nuova sorgente (src_\w+)/.exec(req.messages[1]!.content)![1]!;
    const call = (name: string, args: unknown) => ({ toolCalls: [{ id: `c${turn}`, type: "function" as const, function: { name, arguments: JSON.stringify(args) } }] });
    switch (turn % 6) {
      case 0:
        return call("source_read", { part: 0 });
      case 1:
        return { toolCalls: [{ id: `c${turn}`, type: "function" as const, function: { name: "wiki_write", arguments: '{"markdown": "---\ntitle: Tronca' } }] };
      case 2:
        return call("wiki_search", { query: "Alpi Sanità" });
      case 3:
        return call("wiki_write", { markdown: "---\ntitle: Pagina senza fonti\ntype: concept\n---\n## Stato attuale\n- Un fatto senza citazione." });
      case 4:
        return call("wiki_write", {
          markdown: `---\ntitle: Cliente ${run}\ntype: entity/company\ntldr: Cliente citato nella sorgente.\n---\n## Stato attuale\n- Ha un contratto attivo ^[${srcId}#c0]\n\n## Timeline\n- 2026-02-01 · Rinnovo discusso ^[${srcId}#c0]`,
        });
      default:
        return { content: "FINE" };
    }
  },
});
const dispatcher = new ModelDispatcher({ expected: { embed: { model: MOCK_EMBED_MODEL, dimensions: DIMS } } });
await dispatcher.addEndpoint(new MockEndpoint({ kind: "embed", dimensions: DIMS }));
await dispatcher.addEndpoint(chat);

const blobs = new FsBlobStore(path.join(tmp, "blobs"), randomBytes(32));
const store = sql ? new SourceStore(sql, blobs) : undefined;
const search = sql ? new SearchEngine(sql, dispatcher, { dims: DIMS, embedModel: MOCK_EMBED_MODEL }) : undefined;
const pages = sql ? new PageStore(sql) : undefined;
const compiler = sql ? new Compiler(sql, store!, pages!, search!, dispatcher, { useModel: "always", mode: "agent" }) : undefined;
const task = sql
  ? defineIngestTask({ store: store!, parse: (d, n) => parseFile(d, n), indexer: () => new EmbeddingIndexer(sql, dispatcher, { model: MOCK_EMBED_MODEL }), compiler: compiler!, chunk: { minTokens: 1 }, name: `ingest-pipe-${run}` })
  : undefined;
const engine = sql ? new TaskEngine(sql, { pollMs: 50, concurrency: 8 }).register(task!) : undefined;
const service = sql ? new IngestService(sql, store!, engine!, task!, undefined, { compileUploads: false, demandThreshold: 2 }) : undefined;
await engine?.start();

afterAll(async () => {
  await engine?.stop();
  dispatcher.stop();
  await rm(tmp, { recursive: true, force: true });
  await sql?.end();
});
const db = () => (sql ? it : it.skip);
const vault = async (slug: string) => new VaultStore(sql!, DIMS).create({ kind: "space", slug: `${slug}-${run}`, name: slug });

/** Waits until a source and all its descendants have finished their task. */
async function settle(vaultId: string, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    // first the sources without a task: one that gets its task between the two reads is seen open below
    const [u] = await sql!<{ n: number }[]>`select count(*)::int as n from sources where vault_id = ${vaultId} and task_id is null`;
    const [r] = await sql!<{ open: number }[]>`
      select count(*)::int as open from sources s join tasks t on t.id = s.task_id
      where s.vault_id = ${vaultId} and t.status not in ('done', 'failed', 'cancelled')`;
    if (r!.open === 0 && u!.n === 0) return;
    if (Date.now() > end) throw new Error("ingestion did not finish");
    await new Promise((res) => setTimeout(res, 100));
  }
}

describe("ingestion pipeline", () => {
  db()("ingests one file of every format: I2 reached, children created, unsupported marked", async () => {
    const v = await vault("ing-all");
    const formats = ["md", "txt", "csv", "docx", "xlsx", "pptx", "pdf", "eml", "html", "code", "zip", "image", "mbox"];
    const ext: Record<string, string> = { md: "nota-0.md", txt: "appunti-0.txt", csv: "ordini-0.csv", docx: "analisi-0.docx", xlsx: "listino-0.xlsx", pptx: "stato-0.pptx", pdf: "verbale-0.pdf", eml: "messaggio-0.eml", html: "pagina-0.html", code: "servizio-0.ts", zip: "archivio-0.zip", image: "scansione-0.png", mbox: "casella-0.mbox" };
    for (const f of formats) await service!.upload(v.id, await readFile(path.join(corpus, f, ext[f]!)), ext[f]!, null, "system");
    await service!.upload(v.id, Buffer.from([0, 1, 2, 3, 0xff, 0xfe, 0, 9]), "dati.bin", null, "system");
    await settle(v.id);

    const rows = await sql!<{ name: string; status: string; level: number; origin: string; parent: string | null }[]>`
      select name, status, level, origin, parent_id as parent from sources where vault_id = ${v.id} order by name`;
    const top = rows.filter((r) => r.origin === "upload");
    expect(top.filter((r) => r.name !== "dati.bin").every((r) => r.level === 2 && r.status === "embedded")).toBe(true);
    expect(top.find((r) => r.name === "dati.bin")).toMatchObject({ status: "unsupported", level: 0 });
    const children = rows.filter((r) => r.origin === "attachment");
    // eml: 1 attachment, zip: 2 members, mbox: 5 messages
    expect(children).toHaveLength(8);
    expect(children.every((c) => c.level === 2)).toBe(true);
    const [{ n }] = (await sql!`select count(*)::int as n from chunks where vault_id = ${v.id} and embedding is null`) as unknown as [{ n: number }];
    expect(n).toBe(0);
    const log = await sql!<{ kind: string }[]>`select kind from vault_log where vault_id = ${v.id}`;
    expect(log.filter((l) => l.kind === "ingest").length).toBeGreaterThanOrEqual(21);
  }, 120_000);

  db()("the content is searchable at once and the original stays encrypted on disk", async () => {
    const v = await vault("ing-search");
    const r = await service!.upload(v.id, Buffer.from(`# Verbale ${run}\n\nIl progetto Zeffiro-${run} ha una consegna il 12 marzo.`), "verbale.md", null, "system");
    await settle(v.id);
    const s = await search!.search({ id: "u", vaults: [v.id], clearance: 3 }, `Zeffiro-${run} consegna`);
    expect(s.hits[0]).toMatchObject({ kind: "source", id: r.source.id, level: "I2" });
    const files = (await readdir(path.join(tmp, "blobs", v.id), { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
    expect(files.length).toBeGreaterThan(0);
    expect(files.some((f) => f.name === r.source.sha256)).toBe(false); // keyed file names
    for (const f of files) expect((await readFile(path.join(f.parentPath, f.name))).includes(Buffer.from("Zeffiro"))).toBe(false);
  });

  db()("emails are at least riservato with their attachments; switched off, they stop as unsupported", async () => {
    const v = await vault("ing-mail");
    const eml = await readFile(path.join(corpus, "eml", "messaggio-0.eml"));
    const r = await service!.upload(v.id, eml, "messaggio-0.eml", null, "system", { classification: 1 });
    await settle(v.id);
    const rows = await sql!<{ origin: string; classification: number }[]>`select origin, classification from sources where vault_id = ${v.id} order by origin`;
    expect(rows).toEqual([{ origin: "attachment", classification: 2 }, { origin: "upload", classification: 2 }]);
    const chunks = await sql!<{ c: number }[]>`select distinct classification as c from chunks where vault_id = ${v.id}`;
    expect(chunks).toEqual([{ c: 2 }]);
    expect(r.source.id).toBeTruthy();

    // email off (console setting): the pipeline refuses the file
    const off = defineIngestTask({ store: store!, parse: (d, n) => parseFile(d, n), indexer: () => null, compiler: compiler!, email: () => false, name: `ingest-nomail-${run}` });
    const engine2 = new TaskEngine(sql!, { pollMs: 50 }).register(off);
    await engine2.start();
    try {
      const w = await vault("ing-nomail");
      const svc = new IngestService(sql!, store!, engine2, off, undefined, { compileUploads: false });
      const s = await svc.upload(w.id, eml, "messaggio-0.eml", null, "system");
      await settle(w.id);
      expect(await store!.get(s.source.id)).toMatchObject({ status: "unsupported", error: expect.stringContaining("email") });
      expect(await sql!`select 1 from sources where parent_id = ${s.source.id}`).toHaveLength(0);
    } finally {
      await engine2.stop();
    }
  });

  db()("an email is riservato before it is parsed and when the parser fails, also under another name", async () => {
    const v = await vault("ing-mailfail");
    const eml = await readFile(path.join(corpus, "eml", "messaggio-0.eml"));
    const { source } = await store!.create(eml, { vaultId: v.id, name: "Posta.EML", origin: "upload", classification: 1 }, "system");
    expect(source!.classification).toBe(2);
    const broken = defineIngestTask({ store: store!, parse: async () => { throw new UnsupportedFormatError("x"); }, indexer: () => null, compiler: compiler!, name: `ingest-broken-${run}` });
    const engine2 = new TaskEngine(sql!, { pollMs: 50 }).register(broken);
    await engine2.start();
    try {
      const w = await vault("ing-mailname");
      const s = await new IngestService(sql!, store!, engine2, broken, undefined, { compileUploads: false }).upload(w.id, eml, "documento.bin", null, "system", { classification: 1 });
      await settle(w.id);
      expect(await store!.get(s.source!.id)).toMatchObject({ status: "unsupported", classification: 2 });
    } finally {
      await engine2.stop();
    }
  });

  db()("the same file twice is one source", async () => {
    const v = await vault("ing-dedup");
    const a = await service!.upload(v.id, Buffer.from("stesso contenuto " + run), "a.txt", null, "system");
    const b = await service!.upload(v.id, Buffer.from("stesso contenuto " + run), "copia.txt", null, "system");
    expect(a.created).toBe(true);
    expect(b).toMatchObject({ created: false, source: { id: a.source.id } });
  });

  db()("compiles a source: extractive page + model pages, a page without citations is refused", async () => {
    const v = await vault("ing-compile");
    scriptCalls = 0;
    const r = await service!.upload(v.id, await readFile(path.join(corpus, "eml", "messaggio-0.eml")), "messaggio-0.eml", null, "system", { compile: true });
    await settle(v.id);
    const src = (await store!.get(r.source.id))!;
    expect(src).toMatchObject({ level: 3, status: "compiled" });
    const sp = (await PageStore.get(sql!, src.compiledPage!))!;
    expect(sp.type).toBe("source");
    expect(sp.body).toContain(`^[${src.id}#c0]`);
    expect(sp.body).toMatch(/## Metadati[\s\S]*- Da: /);
    const entity = await sql!<{ title: string; body: string }[]>`select title, body from pages where vault_id = ${v.id} and type = 'entity/company'`;
    expect(entity).toHaveLength(1);
    // the email and its attachment are both compiled: the last one wrote the entity page
    const cited = /\^\[(src_\w+)#c0\]/.exec(entity[0]!.body)![1]!;
    const family = await sql!<{ id: string }[]>`select id from sources where id = ${src.id} or parent_id = ${src.id}`;
    expect(family.map((f) => f.id)).toContain(cited);
    const refused = await sql!`select 1 from pages where vault_id = ${v.id} and title = 'Pagina senza fonti'`;
    expect(refused).toHaveLength(0);
    expect(scriptCalls).toBeGreaterThanOrEqual(6);
    // the attachment of the email was compiled too (it inherits the flag)
    const child = await sql!<{ level: number }[]>`select level from sources where parent_id = ${src.id}`;
    expect(child.every((c) => c.level === 3)).toBe(true);
  }, 60_000);

  db()("a reingest that extracts the same text skips the model (M20); the queue knows the time of a compile (M14)", async () => {
    const v = await vault("ing-same");
    const r = await service!.upload(v.id, Buffer.from(`# Nota ${run}\n\nIl fornitore Gamma ${run} consegna ogni martedì.`), `nota-${run}.md`, null, "system", { compile: true });
    await settle(v.id);
    const first = (await store!.get(r.source.id))!;
    expect(first).toMatchObject({ level: 3, status: "compiled" });
    expect(first.meta).toMatchObject({ compiledWith: "agent", compiledSha: first.extractedSha, compileMs: expect.any(Number) });
    const q = await service!.compileQueue();
    expect(q.measured).toBeGreaterThanOrEqual(1);
    expect(q.secondsPerSource).not.toBeNull();
    expect(q.waitMinutes).toBe(Math.ceil((q.waiting * q.secondsPerSource!) / 60));

    const calls = scriptCalls;
    await service!.reingest(r.source.id);
    await settle(v.id);
    expect(await store!.get(r.source.id)).toMatchObject({ level: 3, status: "compiled", compiledPage: first.compiledPage });
    expect(scriptCalls).toBe(calls);
    const [log] = await sql!<{ data: { unchanged?: boolean } }[]>`select data from vault_log where vault_id = ${v.id} and kind = 'compile' order by id desc limit 1`;
    expect(log!.data.unchanged).toBe(true);
  }, 60_000);

  db()("a compile gives its worker back while the chat model is busy; a deleted source ends the task", async () => {
    // own task and engine: the chat model is "busy" until the test says otherwise
    let busy = true;
    const t2 = defineIngestTask({
      store: store!, parse: (d, n) => parseFile(d, n), indexer: () => null, compiler: compiler!, chunk: { minTokens: 1 },
      name: `ingest-busy-${run}`, chatBusy: () => busy, compileRetryMs: 200,
    });
    const e2 = new TaskEngine(sql!, { pollMs: 50, concurrency: 2 }).register(t2);
    await e2.start();
    try {
      const svc = new IngestService(sql!, store!, e2, t2, undefined, { compileUploads: true });
      const v = await vault("ing-busy");
      const state = async (id: string) =>
        (await sql!<{ status: string; phase: string; error: string | null; attempts: number }[]>`select status, phase, error, attempts from tasks where id = ${id}`)[0]!;
      const until = async (id: string, ok: (x: Awaited<ReturnType<typeof state>>) => boolean) => {
        for (let i = 0; i < 300; i++) {
          const x = await state(id);
          if (ok(x)) return x;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`task ${id}: ${JSON.stringify(await state(id))}`);
      };

      const a = await svc.upload(v.id, Buffer.from("# Nota\n\nRinnovo del contratto con il cliente Alfa per 40 postazioni."), "nota.md", null, "system", { compile: true });
      // I1 is reached; then the task waits in the compile phase without holding a worker
      const sleeping = await until(a.taskId!, (x) => x.phase === "compile" && x.status === "sleeping");
      expect(sleeping.attempts).toBe(0);
      expect((await store!.get(a.source.id))!.level).toBe(1);
      // a second document is read meanwhile: the busy chat model does not block it
      const b = await svc.upload(v.id, Buffer.from("# Altra nota\n\nTesto breve."), "altra.md", null, "system", { compile: false });
      await until(b.taskId!, (x) => x.status === "done");

      busy = false;
      await until(a.taskId!, (x) => x.status === "done");
      expect((await store!.get(a.source.id))!).toMatchObject({ level: 3, status: "compiled" });

      // the source goes away while its compile waits: the task ends with a clear error
      busy = true;
      const c = await svc.upload(v.id, Buffer.from("# Terza\n\nDa eliminare prima della compilazione."), "terza.md", null, "system", { compile: true });
      await until(c.taskId!, (x) => x.phase === "compile" && x.status === "sleeping");
      await sql!`delete from chunks where source_id = ${c.source.id}`;
      await sql!`delete from sources where id = ${c.source.id}`;
      busy = false;
      expect(await until(c.taskId!, (x) => x.status === "failed")).toMatchObject({ phase: "compile", error: "source deleted" });
    } finally {
      await e2.stop();
    }
  });

  db()("compiles on demand after repeated search hits", async () => {
    const v = await vault("ing-demand");
    const r = await service!.upload(v.id, Buffer.from(`Relazione sul fornitore Vortice-${run}: consegne puntuali.`), "relazione.txt", null, "system");
    await settle(v.id);
    const hit = { kind: "source" as const, id: r.source.id, level: "I2" as const };
    await service!.onSearchHits([hit]);
    expect((await store!.get(r.source.id))!.level).toBe(2);
    await service!.onSearchHits([hit]);
    await settle(v.id);
    expect((await store!.get(r.source.id))!).toMatchObject({ level: 3, compile: true });
  }, 60_000);

  db()("counts the searches of the agents too, not the answers from the cache", async () => {
    const v = await vault("ing-demand-mcp");
    const r = await service!.upload(v.id, Buffer.from(`Relazione sul fornitore Turbine-${run}: consegne in ritardo.`), "relazione.txt", null, "system");
    await settle(v.id);
    const hit = { kind: "source", id: r.source.id, vaultId: v.id, title: "relazione.txt", type: "source/text", tldr: "", level: "I2", classification: 1, tokens: 10, score: 1, cite: r.source.id, chunks: [], matchedTitle: false, matchedName: false };
    let cached = false;
    const ctx = (ingest: unknown) =>
      ({
        sql: sql!,
        search: { search: async () => ({ query: "q", hits: [hit], totalTokens: 10, degraded: [], tookMs: 1, cached }) },
        account: { id: "agent", name: "agent", scopes: ["read"], clearance: 1 },
        vaults: new Map([[v.id, "read"]]),
        ingest,
      }) as unknown as ToolContext;
    const demand = async () => (await sql!<{ demand: number }[]>`select demand from sources where id = ${r.source.id}`)[0]!.demand;

    expect(await brainSearch(ctx(service!), { query: "consegne" })).toContain(r.source.id);
    await expect.poll(demand).toBe(1);
    cached = true;
    await brainSearch(ctx(service!), { query: "consegne" });
    cached = false;
    // a counter that fails does not fail the search
    expect(await brainSearch(ctx({ onSearchHits: () => Promise.reject(new Error("no database")) }), { query: "consegne" })).toContain(r.source.id);
    expect(await demand()).toBe(1);
    // the threshold: queued once, whatever comes after
    await Promise.all([1, 2, 3].map(() => brainSearch(ctx(service!), { query: "consegne" })));
    await expect.poll(async () => (await store!.get(r.source.id))!.level, { timeout: 30_000 }).toBe(3);
    const [n] = await sql!<{ n: number }[]>`select count(*)::int as n from tasks where request_id = ${`compile:${r.source.id}`}`;
    expect(n!.n).toBe(1);
  }, 60_000);
});

describe("links", () => {
  it("refuses links to the internal network (SSRF), credentials and other schemes", async () => {
    await expect(fetchLink("http://127.0.0.1:8000/", undefined)).rejects.toBeInstanceOf(LinkError);
    await expect(fetchLink("http://192.168.1.10:8000/v1/models", undefined)).rejects.toThrow(/rete interna/);
    await expect(fetchLink("file:///etc/passwd", undefined)).rejects.toThrow(/http e https/);
    await expect(fetchLink("http://user:pw@example.com/", undefined)).rejects.toThrow(/credenziali/);
  });

  db()("downloads a page (local test server) and follows a redirect", async () => {
    const server = http.createServer((q, s) => {
      if (q.url === "/vecchio") {
        s.writeHead(301, { location: "/articolo" });
        return s.end();
      }
      if (q.url === "/gzip") {
        s.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
        return s.end(gzipSync("testo compresso"));
      }
      if (q.url === "/bomba") {
        s.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
        return s.end(gzipSync(Buffer.alloc(30 * 1024 ** 2)));
      }
      if (q.url === "/br") {
        s.writeHead(200, { "content-type": "text/plain", "content-encoding": "br" });
        return s.end("x");
      }
      if (q.url === "/tronco") {
        s.writeHead(200, { "content-type": "text/plain", "content-length": "1000" });
        s.write("inizio");
        return setTimeout(() => s.destroy(), 50);
      }
      s.writeHead(200, { "content-type": "text/html" });
      s.end(`<html><head><title>Articolo ${run}</title></head><body><article><h1>Articolo</h1><p>${"Contenuto importante dell'articolo. ".repeat(20)}</p></article></body></html>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const f = await fetchLink(`http://127.0.0.1:${port}/vecchio`, undefined, { allowPrivate: true });
    expect(f.url).toBe(`http://127.0.0.1:${port}/articolo`);
    expect(f.name).toBe("articolo.html");
    const get = (p: string) => fetchLink(`http://127.0.0.1:${port}${p}`, undefined, { allowPrivate: true });
    expect((await get("/gzip")).data.toString()).toBe("testo compresso");
    await expect(get("/bomba")).rejects.toThrow(/20 MB/);
    await expect(get("/br")).rejects.toThrow(/compressione/);
    await expect(get("/tronco")).rejects.toThrow();
    await new Promise((r) => server.close(r));
  });
});

describe("sources after a failure or a change", () => {
  db()("the same file uploaded again after a failure is processed again", async () => {
    const v = await vault("ing-again");
    const data = Buffer.from(`# Ripresa ${run}\n\nTesto da leggere.`);
    const first = await service!.upload(v.id, data, "ripresa.md", null, "system");
    await settle(v.id);
    await sql!`update tasks set status = 'failed' where id = ${first.taskId}`;
    await sql!`update sources set status = 'failed', level = 0 where id = ${first.source.id}`;
    await sql!`delete from chunks where vault_id = ${v.id}`;
    const again = await service!.upload(v.id, data, "ripresa.md", null, "system");
    expect(again.source.id).toBe(first.source.id);
    await settle(v.id);
    expect(await store!.get(first.source.id)).toMatchObject({ status: "embedded", level: 2 });
    expect((await sql!`select 1 from chunks where vault_id = ${v.id}`).length).toBeGreaterThan(0);
  });

  db()("archives inside archives stop at the limit of the whole tree", async () => {
    const v = await vault("ing-tree");
    const zipOf = async (files: Record<string, string | Buffer>) => {
      const z = new JSZip();
      for (const [n, d] of Object.entries(files)) z.file(n, d);
      return z.generateAsync({ type: "nodebuffer" });
    };
    const inner = (k: string) => zipOf(Object.fromEntries([1, 2, 3].map((i) => [`${k}${i}.txt`, `Testo ${k} ${i} ${run}`])));
    const outer = await zipOf({ "a.zip": await inner("a"), "b.zip": await inner("b") });
    const limited = defineIngestTask({ store: store!, parse: (d, n) => parseFile(d, n), indexer: () => null, compiler: compiler!, name: `ingest-tree-${run}`, treeLimits: { files: 5, bytes: 1024 ** 3 } });
    const own = new TaskEngine(sql!, { pollMs: 50, concurrency: 1 }).register(limited);
    await own.start();
    try {
      await new IngestService(sql!, store!, own, limited, undefined, { compileUploads: false }).upload(v.id, outer, "fuori.zip", null, "system");
      await settle(v.id);
      // the outer archive, the two inside it, and the two files left by the limit of five
      const rows = await sql!<{ name: string; warnings: string[] | null }[]>`select name, meta->'warnings' as warnings from sources where vault_id = ${v.id}`;
      expect(rows).toHaveLength(5);
      expect(rows.some((r) => r.warnings?.includes("tree_limit"))).toBe(true);
    } finally {
      await own.stop();
    }
  });

  db()("a file that waits for its turn gives the worker back; an archive too slow in all stops", async () => {
    const v = await vault("ing-turn");
    const order: string[] = [];
    let busy = 2;
    const queued = defineIngestTask({
      store: store!,
      parse: async (d, n) => {
        if (n === "grande.txt" && busy-- > 0) throw new ParserBusyError();
        order.push(n);
        return parseFile(d, n);
      },
      indexer: () => null,
      compiler: compiler!,
      name: `ingest-busy-${run}`,
      treeLimits: { files: 100, bytes: 1024 ** 3, ms: 1000 },
    });
    const own = new TaskEngine(sql!, { pollMs: 50, concurrency: 1 }).register(queued);
    await own.start();
    try {
      const svc = new IngestService(sql!, store!, own, queued, undefined, { compileUploads: false });
      const big = await svc.upload(v.id, Buffer.from(`grande ${run}`), "grande.txt", null, "system");
      await svc.upload(v.id, Buffer.from(`piccolo ${run}`), "piccolo.txt", null, "system");
      for (let i = 0; i < 100 && !order.length; i++) await new Promise((r) => setTimeout(r, 50));
      expect(order).toEqual(["piccolo.txt"]);
      const zip = new JSZip();
      zip.file("dentro.txt", `dentro ${run}`);
      const { source: z } = await store!.create(await zip.generateAsync({ type: "nodebuffer" }), { vaultId: v.id, name: "lento.zip", origin: "upload" }, "system");
      await store!.spend(z.id, 5000);
      const { source: child } = await store!.create(Buffer.from(`figlio ${run}`), { vaultId: v.id, name: "figlio.txt", origin: "attachment", parentId: z.id }, "system");
      expect((await store!.tree(child.id)).ms).toBe(5000);
      await own.submit(queued, { sourceId: child.id }, { requestId: `busy-${run}` });
      for (let i = 0; i < 200 && (await store!.get(child.id))!.status !== "failed"; i++) await new Promise((r) => setTimeout(r, 50));
      expect((await store!.get(child.id))!.error).toMatch(/tempo di lettura/);
      await sql!`update tasks set run_after = now() where id = ${big.taskId}`;
      for (let i = 0; i < 400 && !order.includes("grande.txt"); i++) {
        await sql!`update tasks set run_after = now() where id = ${big.taskId} and status = 'sleeping'`;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(order).toContain("grande.txt");
    } finally {
      await own.stop();
    }
  }, 60_000);

  db()("a file stopped for its time or memory is not tried again", async () => {
    const v = await vault("ing-stop");
    let calls = 0;
    const slow = defineIngestTask({
      store: store!,
      parse: async () => {
        calls++;
        throw new Error('Analisi interrotta: "lento.pdf" ha superato 60 s.');
      },
      indexer: () => null,
      compiler: compiler!,
      name: `ingest-stop-${run}`,
    });
    const own = new TaskEngine(sql!, { pollMs: 50, concurrency: 1 }).register(slow);
    await own.start();
    try {
      const { source } = await new IngestService(sql!, store!, own, slow, undefined, { compileUploads: false }).upload(v.id, Buffer.from(`x ${run}`), "lento.pdf", null, "system");
      await settle(v.id);
      expect((await store!.get(source!.id))!.status).toBe("failed");
      expect(calls).toBe(1);
    } finally {
      await own.stop();
    }
  });

  db()("a file stored again while its earlier copy is deleted keeps its original", async () => {
    const v = await vault("ing-blob");
    const data = Buffer.from(`stesso contenuto ${run}`);
    const first = await store!.create(data, { vaultId: v.id, name: "a.txt", origin: "upload" }, "system");
    await sql!`delete from sources where id = ${first.source.id}`;
    // the deletion found the file unused; it is about to delete it
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    let reached!: () => void;
    const deleting = new Promise<void>((r) => (reached = r));
    const slow = new SourceStore(sql!, { put: (a, b) => blobs.put(a, b), get: (a, b) => blobs.get(a, b), has: (a, b) => blobs.has(a, b), delete: async (a, b) => (reached(), await gate, blobs.delete(a, b)) });
    const drop = slow.dropBlobs(v.id, [first.source.sha256]);
    await deleting;
    const again = store!.create(data, { vaultId: v.id, name: "b.txt", origin: "upload" }, "system");
    await new Promise((r) => setTimeout(r, 300));
    go();
    await drop;
    const { source } = await again;
    expect((await store!.readBlob(v.id, source.sha256)).equals(data)).toBe(true);
  });

  db()("a container read again does not count its files twice", async () => {
    const v = await vault("ing-reread");
    const z = new JSZip();
    for (const n of [1, 2, 3]) z.file(`f${n}.txt`, `File ${n} ${run} ing-again`);
    const limited = defineIngestTask({ store: store!, parse: (d, n) => parseFile(d, n), indexer: () => null, compiler: compiler!, name: `ingest-again-${run}`, treeLimits: { files: 5, bytes: 1024 ** 3 } });
    const own = new TaskEngine(sql!, { pollMs: 50, concurrency: 1 }).register(limited);
    await own.start();
    try {
      const svc = new IngestService(sql!, store!, own, limited, undefined, { compileUploads: false });
      const { source } = await svc.upload(v.id, await z.generateAsync({ type: "nodebuffer" }), "tre.zip", null, "system");
      await settle(v.id);
      await svc.reingest(source!.id);
      await settle(v.id);
      expect((await store!.get(source!.id))!.meta.warnings ?? []).not.toContain("tree_limit");
    } finally {
      await own.stop();
    }
  });

  db()("a mailbox and the attachments of its messages count for the limit of the tree", async () => {
    const v = await vault("ing-tree-mail");
    const message = (n: number) =>
      [`From a@b.it Mon Jan  1 00:00:00 2026`, "From: a@b.it", `Subject: Messaggio ${n} ${run}`, "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="x"', "", "--x", "Content-Type: text/plain", "", `Corpo ${n}`,
        ...[1, 2, 3].flatMap((k) => ["--x", `Content-Type: text/plain; name="n${n}-${k}.txt"`, `Content-Disposition: attachment; filename="n${n}-${k}.txt"`, "", `Allegato ${n} ${k} ${run}`]), "--x--", ""].join("\n");
    const limited = defineIngestTask({ store: store!, parse: (d, n) => parseFile(d, n), indexer: () => null, compiler: compiler!, name: `ingest-tree-mail-${run}`, treeLimits: { files: 6, bytes: 1024 ** 3 } });
    const own = new TaskEngine(sql!, { pollMs: 50, concurrency: 1 }).register(limited);
    await own.start();
    try {
      const svc = new IngestService(sql!, store!, own, limited, undefined, { compileUploads: false });
      // the mailbox, two messages, and three of their six attachments
      await svc.upload(v.id, Buffer.from(message(1) + message(2)), "casella.mbox", null, "system");
      await settle(v.id);
      expect((await sql!`select 1 from sources where vault_id = ${v.id}`).length).toBe(6);
      // a mailbox with more messages than the limit
      const w = await vault("ing-tree-mbox");
      await svc.upload(w.id, Buffer.from([11, 12, 13, 14, 15, 16, 17, 18].map(message).join("")), "grande.mbox", null, "system");
      await settle(w.id);
      expect((await sql!`select 1 from sources where vault_id = ${w.id}`).length).toBe(6);
    } finally {
      await own.stop();
    }
  });

  db()("a title chosen by a person stays, also when it changes while the document is read", async () => {
    const v = await vault("titolo");
    const t = defineIngestTask({
      store: store!,
      parse: async (d, n) => {
        // a person renames the document in the console while the parser works
        if (n === "rinominato.md") await sql!`update sources set title = 'Scelto da una persona', meta = meta || '{"titleByPerson":true}' where vault_id = ${v.id} and name = ${n}`;
        return parseFile(d, n);
      },
      indexer: () => null,
      compiler: compiler!,
      name: `ingest-title-${run}`,
    });
    const own = new TaskEngine(sql!, { pollMs: 50, concurrency: 1 }).register(t);
    await own.start();
    try {
      const up = new IngestService(sql!, store!, own, t, undefined, { compileUploads: false });
      for (const name of ["rinominato.md", "intatto.md"]) await up.upload(v.id, Buffer.from(`# Titolo ${name}\n\nContenuto ${run}.`), name, null, "system");
      await settle(v.id);
      const titles = async () => (await sql!<{ title: string }[]>`select title from sources where vault_id = ${v.id} order by name`).map((r) => r.title);
      expect(await titles()).toEqual(["Titolo intatto.md", "Scelto da una persona"]);
      // "Riprova": read again, the title of a person stays and the one of the file comes back where nobody chose
      await sql!`update sources set title = 'Titolo di un lettore vecchio' where vault_id = ${v.id} and name = 'intatto.md'`;
      for (const s of await sql!<{ id: string }[]>`select id from sources where vault_id = ${v.id}`) await up.reingest(s.id);
      await settle(v.id);
      expect(await titles()).toEqual(["Titolo intatto.md", "Scelto da una persona"]);
    } finally {
      await own.stop();
    }
  });

  db()("chunks take the classification of the source now, not the one read when the phase began", async () => {
    const v = await vault("ing-race");
    const { source } = await service!.upload(v.id, Buffer.from(`# Gara ${run}\n\nTesto.`), "gara.md", null, "system");
    await settle(v.id);
    const stale = (await store!.get(source.id))!;
    await sql!`update sources set classification = 3 where id = ${source.id}`;
    await store!.writeChunks(stale, "# Gara\n\nTesto riscritto.", "italian", { minTokens: 1 });
    const levels = await sql!<{ c: number }[]>`select distinct classification as c from chunks where vault_id = ${v.id} and source_id = ${source.id}`;
    expect(levels.map((l) => l.c)).toEqual([3]);
  });

  db()("the refusal to delete a cited source does not name pages the caller may not read", async () => {
    const v = await vault("ing-cited");
    const { source } = await service!.upload(v.id, Buffer.from(`# Citata ${run}\n\nTesto.`), "citata.md", null, "system");
    await settle(v.id);
    await pages!.upsert({ vaultId: v.id, markdown: `---\ntitle: Operazione Segreta ${run}\ntype: note\nclassification: segreto\n---\nFatto ^[${source.id}#c0].` });
    const msg = (reader: Parameters<IngestService["remove"]>[1]) => service!.remove(source.id, reader).then(() => "", (e: Error) => e.message);
    expect(await msg("system")).toContain("Operazione Segreta");
    const seen = await msg({ id: "u", vaults: [v.id], clearance: 1 });
    expect(seen).toContain("citato");
    expect(seen).not.toContain("Operazione Segreta");

    // A retraction does not change a page its caller cannot read, it asks the curators
    const [p] = await sql!<{ id: string; version: number }[]>`select id, version from pages where vault_id = ${v.id} and title like 'Operazione%'`;
    await expect(service!.retract(source.id, { by: "u", reader: { id: "u", vaults: [v.id], clearance: 1 } })).rejects.toMatchObject({ code: "review" });
    expect((await PageStore.get(sql!, p!.id))!.version).toBe(p!.version);
    const items = await sql!`select kind, classification, data->>'action' as action from curator_items where space_id = ${v.id}`;
    expect([...items]).toEqual([{ kind: "lint", classification: 3, action: "retract" }]);
    expect(await service!.retract(source.id, { by: "c", reader: { id: "c", vaults: [v.id], clearance: 3 } })).toMatchObject({ rewritten: 1 });
  });

  db()("a citation in another vault does not keep a document: the curators of that vault are told", async () => {
    const a = await vault("ing-own");
    const b = await vault("ing-other");
    const { source } = await service!.upload(a.id, Buffer.from(`# Propria ${run}\n\nTesto.`), "propria.md", null, "system");
    await settle(a.id);
    const other = await pages!.upsert({ vaultId: b.id, markdown: `---\ntitle: Altrui ${run}\ntype: note\n---\nFatto ^[${source!.id}#c0].` });
    await service!.remove(source!.id, { id: "u", vaults: [a.id], clearance: 1 });
    expect(await store!.get(source!.id)).toBeUndefined();
    expect((await PageStore.get(sql!, other.page.id))!.version).toBe(other.page.version);
    const items = await sql!`select page_id as "pageId", data->>'action' as action from curator_items where space_id = ${b.id}`;
    expect([...items]).toEqual([{ pageId: other.page.id, action: "source_gone" }]);
  });
});
