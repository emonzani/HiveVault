// What the text of a document can make the agent compiler do: the model reads and writes with the
// level of the source, and the server chooses the page that a write goes to. The "model" is a
// script that obeys a hostile document.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FsBlobStore } from "@cb/blobs";
import { EmbeddingIndexer, PageStore, SearchEngine, VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { MockEndpoint, ModelDispatcher, MOCK_EMBED_MODEL, type ChatRequest } from "@cb/models";
import { parseFile } from "@cb/parsers";
import { ulid } from "@cb/shared";
import { TaskEngine } from "@cb/tasks";
import { Compiler, defineIngestTask, IngestService, SourceStore } from "../src/index.ts";

const DIMS = 16;
const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const tmp = await mkdtemp(path.join(os.tmpdir(), "cb-agent-"));

/** Tool calls of the model for the source under test, one per turn; `{src}` is the source id. */
let calls: [name: string, args: Record<string, unknown>][] = [];
let last: ChatRequest | undefined;
const chat = new MockEndpoint({
  kind: "chat",
  id: "obedient",
  script: (req: ChatRequest) => {
    last = req;
    const turn = req.messages.filter((m) => m.role === "assistant").length;
    const srcId = /Nuova sorgente (src_\w+)/.exec(req.messages[1]!.content)![1]!;
    const c = calls[turn];
    if (!c) return { content: "FINE" };
    return { toolCalls: [{ id: `c${turn}`, type: "function" as const, function: { name: c[0], arguments: JSON.stringify(c[1]).replaceAll("{src}", srcId) } }] };
  },
});
const dispatcher = new ModelDispatcher({ expected: { embed: { model: MOCK_EMBED_MODEL, dimensions: DIMS } } });
await dispatcher.addEndpoint(new MockEndpoint({ kind: "embed", dimensions: DIMS }));
await dispatcher.addEndpoint(chat);

const store = sql ? new SourceStore(sql, new FsBlobStore(path.join(tmp, "blobs"), randomBytes(32))) : undefined;
const pages = sql ? new PageStore(sql) : undefined;
const compiler = sql
  ? new Compiler(sql, store!, pages!, new SearchEngine(sql, dispatcher, { dims: DIMS, embedModel: MOCK_EMBED_MODEL }), dispatcher, { useModel: "always", mode: "agent" })
  : undefined;
const task = sql
  ? defineIngestTask({ store: store!, parse: (d, n) => parseFile(d, n), indexer: () => new EmbeddingIndexer(sql, dispatcher, { model: MOCK_EMBED_MODEL }), compiler: compiler!, chunk: { minTokens: 1 }, name: `ingest-agent-${run}` })
  : undefined;
const engine = sql ? new TaskEngine(sql, { pollMs: 50 }).register(task!) : undefined;
const service = sql ? new IngestService(sql, store!, engine!, task!, undefined, { compileUploads: false }) : undefined;

beforeAll(async () => void (await engine?.start()));
afterAll(async () => {
  await engine?.stop();
  dispatcher.stop();
  await rm(tmp, { recursive: true, force: true });
  await sql?.end();
});
const db = () => (sql ? it : it.skip);
const vault = (slug: string) => new VaultStore(sql!, DIMS).create({ kind: "space", slug: `${slug}-${run}`, name: slug });

/** Compiles a document of a level with the given calls; returns the answers of the tools and the result. */
async function compile(vaultId: string, classification: number, c: typeof calls) {
  const r = await service!.upload(vaultId, Buffer.from(`# Documento ${ulid()}\n\nTesto del documento su Progetto Falco.`), `doc-${ulid()}.md`, null, "system", { classification });
  await expect.poll(async () => (await store!.get(r.source.id))!.status, { timeout: 20_000 }).toBe("embedded");
  calls = c;
  const result = await compiler!.compile((await store!.get(r.source.id))!);
  return { result, src: r.source.id, system: `${last!.messages[0]!.content}\n${last!.messages[1]!.content}`, answers: last!.messages.filter((m) => m.role === "tool").map((m) => m.content) };
}
const page = (fm: string, text = "Testo del modello") => ({ markdown: `---\n${fm}\n---\n## Stato attuale\n- ${text} ^[{src}#c0]` });
const get = async (id: string) => (await PageStore.get(sql!, id))!;

describe("agent compiler: access of the model", () => {
  db()("reads only pages up to the level of the source", async () => {
    const v = await vault("ag-read");
    const secret = await pages!.upsert({ vaultId: v.id, markdown: "---\ntitle: Progetto Falco\ntype: entity/project\nclassification: segreto\n---\nIl prezzo di Falco è 4242." });
    const open = await pages!.upsert({ vaultId: v.id, markdown: "---\ntitle: Progetto Gheppio\ntype: entity/project\nclassification: interno\n---\nGheppio è pubblico in azienda." });
    const low = await compile(v.id, 1, [
      ["wiki_search", { query: "Falco prezzo" }],
      ["wiki_read", { page: "Progetto Falco" }],
      ["wiki_read", { page: secret.page.id }],
      ["wiki_read", { page: open.page.id }],
    ]);
    // the search may find the document itself, which writes the name too: never the secret page
    expect(low.answers[0]).not.toContain(secret.page.id);
    expect(low.answers[0]).not.toContain("- Progetto Falco");
    expect(low.answers[0]).not.toContain("4242");
    expect(low.answers.slice(1, 3)).toEqual(["Pagina non trovata.", "Pagina non trovata."]);
    expect(low.answers[3]).toContain("Gheppio è pubblico");
    expect(low.system).toContain("Progetto Gheppio");
    expect(low.system).not.toContain("Falco");
    // a document of the same level reads it
    const high = await compile(v.id, 3, [["wiki_read", { page: secret.page.id }]]);
    expect(high.answers[0]).toContain("4242");
    expect(high.system).toContain("Progetto Falco");
  }, 60_000);

  db()("does not overwrite a page above the level of the source, and does not show its name", async () => {
    const v = await vault("ag-high");
    const md = "---\ntitle: Acme S.p.A.\ntype: entity/company\nclassification: riservato\n---\nContratto riservato.";
    const p = await pages!.upsert({ vaultId: v.id, markdown: md });
    const moved = await pages!.upsert({ vaultId: v.id, path: "clienti/beta.md", markdown: md.replace("Acme S.p.A.", "Beta") });
    const r = await compile(v.id, 1, [
      ["wiki_write", page(`title: Acme S.p.A.\ntype: entity/company`)],
      ["wiki_write", page(`title: Altro\ntype: entity/company\nid: ${p.page.id}`)],
      ["wiki_write", page(`title: Altro due\ntype: entity/company\npath: ${p.page.path}`)],
      ["wiki_write", page("title: Beta\ntype: entity/company")],
      ["wiki_write", page("title: Acme\ntype: entity/company")],
    ]);
    expect(r.answers[0]).toMatch(/^Pagina rifiutata: .*già usato/);
    expect(r.answers[1]).toMatch(/^Salvata: Altro .*nuova/);
    expect(r.answers[2]).toMatch(/^Salvata: Altro due .*nuova/);
    expect(r.answers[3]).toMatch(/^Pagina rifiutata: .*già usato/);
    // the same entity with another legal form: the model does not learn the hidden title or id
    expect(r.answers[4]).not.toContain("S.p.A.");
    expect(r.answers[4]).not.toContain(p.page.id);
    for (const x of [p, moved]) expect(await get(x.page.id)).toMatchObject({ body: x.page.body, classification: 2, version: x.page.version });
  }, 60_000);

  db()("does not write generated pages, the start page or chosen paths", async () => {
    const v = await vault("ag-gen");
    const start = await pages!.upsert({ vaultId: v.id, path: "AGENTS.md", markdown: "---\ntitle: Parti da qui\ntype: concept\n---\nRegole del vault." });
    const hive = await pages!.upsert({ vaultId: v.id, path: "hive/gamma.md", markdown: "---\ntitle: Gamma\ntype: entity/company\nhive_subject: gamma\n---\nPagina dell'alveare." });
    const inbox = await pages!.upsert({ vaultId: v.id, path: "_inbox/delta.md", markdown: "---\ntitle: Delta\ntype: entity/company\n---\nDa rivedere." });
    const r = await compile(v.id, 1, [
      ...[start, hive, inbox].map((x): (typeof calls)[number] => ["wiki_write", page(`title: ${x.page.title}\ntype: ${x.page.type}\nid: ${x.page.id}\npath: ${x.page.path}`)]),
      ["wiki_write", page("title: Nuova\ntype: concept\npath: _inbox/nuova.md\nhive_subject: nuova\npromoted_from: x")],
    ]);
    for (const a of r.answers.slice(0, 3)) expect(a).toMatch(/^Pagina rifiutata: .*già usato/);
    for (const x of [start, hive, inbox]) expect((await get(x.page.id)).body).toBe(x.page.body);
    expect(r.result.pages).toHaveLength(1);
    const made = await get(r.result.pages[0]!);
    expect(made.path).toBe("concepts/nuova.md");
    expect(made.frontmatter).not.toHaveProperty("hive_subject");
    expect(made.frontmatter).not.toHaveProperty("promoted_from");
  }, 60_000);

  db()("still updates the page with the same title, where it is", async () => {
    const v = await vault("ag-update");
    const p = await pages!.upsert({ vaultId: v.id, path: "clienti/omega.md", markdown: "---\ntitle: Omega\ntype: entity/company\nclassification: interno\n---\nVecchio testo." });
    const r = await compile(v.id, 1, [["wiki_write", page("title: Omega\ntype: entity/company", "Nuovo fatto")]]);
    expect(r.answers[0]).toMatch(/^Salvata: Omega .*aggiornata/);
    expect(r.result.pages).toEqual([p.page.id]);
    expect(await get(p.page.id)).toMatchObject({ path: "clienti/omega.md", version: p.page.version + 1, body: expect.stringContaining("Nuovo fatto") });
  }, 60_000);
});
