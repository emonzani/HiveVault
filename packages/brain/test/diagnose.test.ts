// Why a question finds, or does not find, one page.
import { afterAll, describe, expect, it } from "vitest";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { MockEndpoint, ModelDispatcher, MOCK_EMBED_MODEL } from "@cb/models";
import { metrics, ulid } from "@cb/shared";
import { explainBranches, outcomeOf, type Facts, type Ranks } from "../src/diagnose.ts";
import { EmbeddingIndexer, PageStore, SearchEngine, VaultStore, type BranchName, type Principal } from "../src/index.ts";

const DIMS = 64;
const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const dispatcher = new ModelDispatcher({ expected: { embed: { model: MOCK_EMBED_MODEL, dimensions: DIMS } } });
await dispatcher.addEndpoint(new MockEndpoint({ kind: "embed", dimensions: DIMS }));
await dispatcher.addEndpoint(new MockEndpoint({ kind: "rerank" }));
afterAll(async () => {
  dispatcher.stop();
  await sql?.end();
});
const db = () => (sql ? it : it.skip);
const engine = (o: { models: boolean } = { models: true }) => new SearchEngine(sql!, o.models ? dispatcher : undefined, { dims: DIMS, embedModel: MOCK_EMBED_MODEL });
const md = (title: string, body: string, fm = "") => `---\ntitle: ${title}\ntype: note\n${fm}---\n${body}\n`;

describe("reasons", () => {
  const ranks: Ranks = { words: null, words_n: 9, some: null, some_n: 3, vector: null, vector_n: 200, names: null, names_n: 4, title: null, title_n: 20, part: null, parts: 0 };
  const facts: Facts = { parts: 2, vectors: 2, foreign_vectors: 0, strict: false, missing_words: [], missing_names: [], similarity: 0.4, title_like: false };
  const why = (name: BranchName, o: { ranks?: Partial<Ranks>; facts?: Partial<Facts>; in?: Partial<Parameters<typeof explainBranches>[0]> } = {}) =>
    explainBranches({
      kind: "page", names: ["Alfa"], looseWords: ["uno", "due"], candidates: 200, hasVector: true, indexed: true, minSimilarity: 0, few: 5,
      ...o.in, ranks: { ...ranks, ...o.ranks }, facts: { ...facts, ...o.facts },
    }).find((b) => b.name === name)!;

  it("gives one for every way to be missing", () => {
    expect(why("words", { ranks: { words: 3 } })).toMatchObject({ position: 3, of: 9, reason: null });
    expect(why("words", { facts: { missing_words: ["due"] } })).toMatchObject({ position: null, reason: "missing_words", detail: ["due"] });
    expect(why("words").reason).toBe("words_apart");
    expect(why("words", { facts: { strict: true } }).reason).toBe("beyond_candidates");
    expect(why("some_words", { in: { looseWords: [] } }).reason).toBe("one_word");
    expect(why("some_words", { ranks: { words: 1, words_n: 1 } }).reason).toBe("already_found");
    expect(why("some_words").reason).toBe("not_needed");
    expect(why("some_words", { ranks: { words_n: 0, some_n: 200 } }).reason).toBe("beyond_candidates");
    expect(why("some_words", { ranks: { words_n: 0 }, facts: { missing_words: ["due"] } })).toMatchObject({ reason: "few_words", detail: ["due"] });
    expect(why("vector", { in: { indexed: false } }).reason).toBe("no_index");
    expect(why("vector", { in: { hasVector: false } }).reason).toBe("model_down");
    expect(why("vector", { facts: { vectors: 0 } }).reason).toBe("no_vectors");
    expect(why("vector", { facts: { vectors: 0, foreign_vectors: 2 } }).reason).toBe("other_model");
    expect(why("vector", { in: { minSimilarity: 0.5 } })).toMatchObject({ reason: "too_far", detail: ["0.40", "0.50"] });
    expect(why("vector").reason).toBe("beyond_candidates");
    expect(why("names", { in: { names: [] } }).reason).toBe("no_name");
    expect(why("names", { facts: { missing_names: ["Alfa"] } })).toMatchObject({ reason: "name_missing", detail: ["Alfa"] });
    expect(why("names").reason).toBe("beyond_candidates");
    expect(why("titles", { in: { kind: "source" } }).reason).toBe("not_a_page");
    expect(why("titles").reason).toBe("title_differs");
    expect(why("titles", { facts: { title_like: true } }).reason).toBe("beyond_candidates");
  });

  it("names the step that took the target away", () => {
    const o = { filter: null, returned: false, before: 12, position: 12, limit: 10, anyBranch: true };
    expect(outcomeOf({ ...o, returned: true })).toBe("returned");
    expect(outcomeOf(o)).toBe("limit");
    expect(outcomeOf({ ...o, position: 4 })).toBe("budget");
    expect(outcomeOf({ ...o, before: null, position: null })).toBe("fusion_limit");
    expect(outcomeOf({ ...o, before: null, position: null, anyBranch: false })).toBe("no_branch");
    for (const filter of ["vault_filter", "type_filter", "source_filter"] as const) expect(outcomeOf({ ...o, filter })).toBe(filter);
  });
});

describe("SearchEngine.diagnose", () => {
  const setup = async (slug: string, docs: string[], o: { index?: boolean; vectorIndex?: "none" } = {}) => {
    const v = await new VaultStore(sql!, DIMS).create({ kind: "space", slug: `dia-${slug}-${run}`, name: slug, ...(o.vectorIndex ? { vectorIndex: o.vectorIndex } : {}) });
    const store = new PageStore(sql!, { minTokens: 1 });
    const ids: string[] = [];
    for (const d of docs) ids.push((await store.upsert({ vaultId: v.id, markdown: d })).page.id);
    if (o.index !== false) await new EmbeddingIndexer(sql!, dispatcher, { model: MOCK_EMBED_MODEL }).run(v.id);
    return { v, ids, p: { id: "u", vaults: [v.id], clearance: 1 } as Principal };
  };

  db()("tells the places of a page that is found, equal to the real search", async () => {
    const { ids, p } = await setup("trovata", [md("Contratto Brezza", "Il contratto Brezza vale 40 licenze."), md("Altro", "Il contratto di un altro cliente, senza licenze."), md("Terza", "Ferie e permessi.")]);
    const query = "licenze del contratto Brezza";
    for (const rerank of [false, true]) {
      const r = await engine().search(p, query, { rerank });
      for (const id of ids) {
        const d = (await engine().diagnose(p, query, id, { rerank }))!;
        const at = r.hits.findIndex((h) => h.id === id) + 1;
        expect(d.outcome === "returned").toBe(at > 0);
        if (at) expect(d.position).toBe(at);
        expect(d.rerank.applied).toBe(rerank && at > 0);
      }
    }
    const d = (await engine().diagnose(p, query, "Contratto Brezza"))!; // by title
    expect(d).toMatchObject({ target: { id: ids[0], kind: "page" }, outcome: "returned", position: 1, vectors: { parts: 1, ready: 1, otherModel: 0 }, degraded: [] });
    const by = Object.fromEntries(d.branches.map((b) => [b.name, b]));
    expect(by.words).toMatchObject({ position: 1, reason: null });
    expect(by.names!.position).toBe(1);
    expect(d.fusion.factors.map((f) => f.name)).toContain("page");
    expect(d.fusion.base! * d.fusion.factors.reduce((x, f) => x * f.value, 1)).toBeCloseTo(d.fusion.score!, 8);
  });

  db()("tells what is missing: words, vectors, model, index", async () => {
    const { ids, p } = await setup("manca", [md("Ponte", "Manutenzione del ponte ogni due anni."), md("Vino", "Cantina e botti.")], { index: false });
    const d = (await engine().diagnose(p, "manutenzione ascensore", ids[0]!))!;
    const by = Object.fromEntries(d.branches.map((b) => [b.name, b]));
    expect(by.words).toMatchObject({ position: null, reason: "missing_words", detail: ["ascensore"] });
    expect(by.vector!.reason).toBe("no_vectors");
    expect(d.vectors).toEqual({ parts: 1, ready: 0, otherModel: 0 });
    expect((await engine().diagnose(p, "manutenzione ascensore", ids[1]!))!.outcome).toBe("no_branch");
    const off = (await engine({ models: false }).diagnose(p, "ponte", ids[1]!, { rerank: true }))!;
    expect(off.degraded).toContain("vector");
    expect(off.branches.find((b) => b.name === "vector")!.reason).toBe("model_down");
    const none = await setup("senza", [md("Faro", "Il faro del porto.")], { index: false, vectorIndex: "none" });
    expect((await engine().diagnose(none.p, "montagna", none.ids[0]!))!.branches.find((b) => b.name === "vector")!.reason).toBe("no_index");
  });

  db()("tells the limit, the budget and the filters", async () => {
    const { v, ids, p } = await setup("limiti", Array.from({ length: 6 }, (_, i) => md(`Scheda ${i}`, `Valvola di sicurezza numero ${i}. ${"Pressione e taratura della valvola. ".repeat(i + 1)}`)));
    const all = await engine().search(p, "valvola sicurezza", { maxTokens: 50_000 });
    const last = all.hits.at(-1)!.id;
    expect(all.hits).toHaveLength(6);
    expect(await engine().diagnose(p, "valvola sicurezza", last, { limit: 2 })).toMatchObject({ outcome: "limit", position: 6, limit: 2 });
    expect(await engine().diagnose(p, "valvola sicurezza", last, { maxTokens: 1 })).toMatchObject({ outcome: "budget", position: 6 });
    expect((await engine().diagnose(p, "valvola sicurezza", ids[0]!, { types: ["decision"] }))!.outcome).toBe("type_filter");
    const other = await setup("altro", [md("Fuori", "Valvola di sicurezza.")]);
    const both = { ...p, vaults: [v.id, other.v.id] };
    expect(await engine().diagnose(both, "valvola sicurezza", other.ids[0]!, { vaults: [v.id] })).toMatchObject({ outcome: "vault_filter", branches: [] });
  });

  db()("a page the caller does not read and a page that does not exist give the same answer", async () => {
    const { v, ids, p } = await setup("nascosta", [md("Stipendi", "Tabella degli stipendi.", "classification: riservato\n")]);
    const cell = await new VaultStore(sql!, DIMS).create({ kind: "cell", slug: `dia-cella-${run}`, name: "Cella", owner: "user:qualcuno" });
    const { page } = await new PageStore(sql!, { minTokens: 1 }).upsert({ vaultId: cell.id, markdown: md("Diario", "Testo del diario.", "classification: personale\n") });
    const admin: Principal = { id: "adm", vaults: [v.id, cell.id], clearance: 3 };
    expect(await engine().diagnose(p, "stipendi", ids[0]!)).toBeUndefined();
    expect(await engine().diagnose(p, "stipendi", "Stipendi")).toBeUndefined();
    expect(await engine().diagnose(p, "stipendi", "pag_inesistente")).toBeUndefined();
    expect(await engine().diagnose(admin, "diario", page.id)).toBeUndefined();
    expect(await engine().diagnose(admin, "diario", "Diario")).toBeUndefined();
    expect((await engine().diagnose(admin, "stipendi", ids[0]!))!.outcome).toBe("returned");
  });

  db()("leaves no trace in the metrics of the search", async () => {
    const { ids, p } = await setup("metriche", [md("Nota", "Una nota qualsiasi.")]);
    metrics.reset();
    await engine().diagnose(p, "parolasegretissima nota", ids[0]!);
    const out = metrics.prometheus();
    expect(out).not.toMatch(/parolasegretissima|search_/);
    expect(out).not.toContain(ids[0]!);
  });
});
