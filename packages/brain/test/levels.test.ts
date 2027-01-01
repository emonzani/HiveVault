// The classification of a page goes down only when somebody writes it: not when the default of the
// vault changes, nor with a restore or an import of an older copy.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { ulid } from "@cb/shared";
import { CheckpointStore, graph, importVault, MAX_TITLE, PageStore, VaultStore } from "../src/index.ts";

const sql: Sql | undefined = await setupTestDb();
afterAll(async () => {
  await sql?.end();
});
const db = () => (sql ? it : it.skip);
const run = ulid().slice(-6).toLowerCase();
const vault = (slug: string, dc = 1) => new VaultStore(sql!, 16).create({ kind: "cell", slug: `${slug}-${run}`, name: slug, defaultClassification: dc });
const level = async (id: string) => (await PageStore.get(sql!, id))!.classification;

describe("classification of a page", () => {
  db()("does not follow a default that goes down", async () => {
    const v = await vault("lv-default", 3);
    const ps = new PageStore(sql!);
    const p = (await ps.upsert({ vaultId: v.id, frontmatter: { title: "Senza livello" }, body: "Testo." })).page;
    expect(p.classification).toBe(3);
    await sql!`update vaults set default_classification = 1 where id = ${v.id}`;
    await ps.upsert({ vaultId: v.id, id: p.id, frontmatter: p.frontmatter, body: "Testo con [[Altro]]." });
    expect(await level(p.id)).toBe(3);
    await ps.upsert({ vaultId: v.id, id: p.id, frontmatter: { ...p.frontmatter, classification: "livello sbagliato" }, body: "Testo." });
    expect(await level(p.id)).toBe(3);
    await ps.upsert({ vaultId: v.id, id: p.id, frontmatter: { ...p.frontmatter, classification: "interno" }, body: "Testo." });
    expect(await level(p.id)).toBe(1);
  });

  db()("is not lowered by a restore or by the import of an older copy", async () => {
    const v = await vault("lv-restore");
    const ps = new PageStore(sql!);
    const store = new CheckpointStore(sql!, ps);
    const a = (await ps.upsert({ vaultId: v.id, path: "notes/alzata.md", frontmatter: { title: "Alzata", classification: "interno" }, body: "Prima." })).page;
    const gone = (await ps.upsert({ vaultId: v.id, frontmatter: { title: "Tolta" }, body: "Prima." })).page;
    await sql!`update pages set classification = 2 where id = ${gone.id}`;
    const cp = await store.create(v.id, "prima");
    await ps.upsert({ vaultId: v.id, id: a.id, frontmatter: { title: "Alzata", classification: "riservato" }, body: "Dopo." });
    await ps.delete(gone.id);
    const r = await store.restore(cp.id, null);
    expect(r).toMatchObject({ restored: 2, levelKept: 1 });
    expect(await PageStore.get(sql!, a.id)).toMatchObject({ classification: 2, body: "Prima." });
    expect(await level(gone.id)).toBe(2);

    const dir = await mkdtemp(path.join(tmpdir(), "cb-levels-"));
    await writeFile(path.join(dir, "copia.md"), `---\nid: ${a.id}\ntitle: Alzata\nclassification: interno\n---\nVecchia copia.\n`);
    expect(await importVault(sql!, ps, v.id, dir)).toMatchObject({ updated: 1, levelKept: 1 });
    expect(await level(a.id)).toBe(2);
    await rm(dir, { recursive: true });
  });
});

describe("names and links", () => {
  db()("a title, an alias and a summary stay on one line, and a title has a limit", async () => {
    const v = await vault("lv-title");
    const p = (await new PageStore(sql!).upsert({ vaultId: v.id, frontmatter: { title: "Prova\n\n## Sezione inserita\n\nTesto", aliases: ["uno\ndue"], tldr: "a\n# b" }, body: "x" })).page;
    expect(p).toMatchObject({ title: "Prova ## Sezione inserita Testo", tldr: "a # b" });
    const long = (await new PageStore(sql!).upsert({ vaultId: v.id, frontmatter: { title: "t".repeat(70_000) }, body: "x" })).page;
    expect(long.title).toHaveLength(MAX_TITLE);
  });

  db()("the graph does not name a page the reader cannot open", async () => {
    const v = await vault("lv-graph");
    const ps = new PageStore(sql!);
    const hidden = (await ps.upsert({ vaultId: v.id, frontmatter: { title: "Nascosta", classification: "riservato" }, body: "x" })).page;
    const open = (await ps.upsert({ vaultId: v.id, frontmatter: { title: "Aperta" }, body: "Vedi [[Nascosta]]." })).page;
    const see = (clearance: number) => graph(sql!, { id: "r", vaults: [v.id], clearance });
    expect((await see(2)).edges).toMatchObject([{ from: open.id, to: hidden.id }]);
    expect(JSON.stringify(await see(1))).not.toContain(hidden.id);
  });
});
