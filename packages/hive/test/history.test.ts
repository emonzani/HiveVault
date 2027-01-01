// The values of a page over time, with the same access rules as the page and its documents.
import { afterAll, describe, expect, it } from "vitest";
import { PageStore, SearchEngine, VaultStore, type Principal } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { ModelDispatcher } from "@cb/models";
import { brainTimeline, type ToolContext } from "../../mcp/src/tools.ts";
import { newId, ulid } from "@cb/shared";
import { syncClaims, validOn, valueHistory } from "../src/index.ts";

const sql: Sql | undefined = await setupTestDb();
const db = () => (sql ? it : it.skip);
const run = ulid().slice(-6).toLowerCase();
const dispatcher = new ModelDispatcher({ expected: { embed: { model: "mock", dimensions: 16 } } });
afterAll(async () => {
  dispatcher.stop();
  await sql?.end();
});

async function source(vaultId: string, date: string | null, classification = 1) {
  const id = newId("src");
  await sql!`insert into sources (id, vault_id, sha256, name, mime, size, origin, meta, classification)
             values (${id}, ${vaultId}, ${id}, ${`${id}.md`}, 'text/markdown', 1, 'upload', ${sql!.json(date ? { date } : {})}, ${classification})`;
  return id;
}

async function setup(slug: string, fm = "") {
  const v = await new VaultStore(sql!, 16).create({ kind: "cell", slug: `${slug}-${run}`, name: slug });
  const pages = new PageStore(sql!, { minTokens: 1 });
  let id: string | undefined;
  const write = async (lines: string[], extra = fm) => {
    const r = await pages.upsert({ vaultId: v.id, ...(id ? { id } : {}), markdown: `---\ntitle: Cliente ${slug} ${run}\ntype: entity/company\nclassification: interno\n${extra}---\n## Stato attuale\n\n${lines.map((l) => `- ${l}`).join("\n")}\n` });
    id = r.page.id;
    await syncClaims(sql!, { vaultIds: [v.id], pageIds: [id] });
    return id;
  };
  const reader: Principal = { id: "u", vaults: [v.id], clearance: 1 };
  const ctx = { sql: sql!, pages, search: new SearchEngine(sql!, dispatcher, { dims: 16, embedModel: "mock" }), account: { id: "a", name: "a", scopes: ["read"], clearance: 4 }, vaults: new Map([[v.id, "read"]]) } as unknown as ToolContext;
  const on = async (day: string) => (await valueHistory(sql!, reader, [id!])).filter((x) => validOn(x, day) === "yes").map((x) => x.value);
  return { v, write, reader, ctx, on, pages };
}

describe("values over time", () => {
  db()("a value changed twice, back to the first one, has the right value for each day", async () => {
    const { v, write, on, ctx } = await setup("storia");
    const [a, b, c] = [await source(v.id, "2025-01-10"), await source(v.id, "2025-03-05"), await source(v.id, "2025-09-01")];
    await write([`Postazioni: 120 ^[${a}#c0]`]);
    await write([`Postazioni: 150 ^[${b}#c0]`]);
    const id = await write([`Postazioni: 120 ^[${c}#c1]`]);
    expect(await on("2025-01-09")).toEqual([]);
    expect(await on("2025-01-10")).toEqual(["120"]);
    expect(await on("2025-03-04")).toEqual(["120"]);
    expect(await on("2025-03-05")).toEqual(["150"]);
    expect(await on("2025-08-31")).toEqual(["150"]);
    expect(await on("2025-09-01")).toEqual(["120"]);

    const day = await brainTimeline(ctx, { entity: id, date: "2025-04-01" });
    expect(day).toContain(`- postazioni: 150 (dal 2025-03-05 al 2025-09-01) ^[${b}#c0]`);
    expect(day).not.toContain("120");
    expect(await brainTimeline(ctx, { entity: id, date: "2024-01-01" })).toContain("nessun valore documentato per quel giorno");
    const allOf = await brainTimeline(ctx, { entity: id });
    expect(allOf).toContain("- postazioni: 120 (dal 2025-01-10 al 2025-03-05, sostituito da 150)");
    expect(allOf).toContain("- postazioni: 120 (dal 2025-09-01, ancora valido)");
    await expect(brainTimeline(ctx, { date: "2025-04-01" })).rejects.toThrow("entity");
    await expect(brainTimeline(ctx, { entity: id, date: "2025-02-30" })).rejects.toThrow("non esiste");
  });

  db()("an unknown period is said, and a date in the value is not its period", async () => {
    const { v, write, ctx, on } = await setup("ignoto");
    const s = await source(v.id, null);
    await write([`Scadenza: 2026-03-31 ^[${s}#c0]`]);
    const id = await write([`Scadenza: 2027-03-31 ^[${s}#c0]`]);
    expect(await on("2026-05-01")).toEqual([]);
    const r = await brainTimeline(ctx, { entity: id, date: "2026-05-01" });
    expect(r).toContain("rinnovo: forse 2026-03-31, il periodo non è noto");
    expect(r).toContain("rinnovo: forse 2027-03-31, il periodo non è noto");
  });

  db()("a newer value from an older document does not invent an end", async () => {
    const { v, write, reader } = await setup("inverso");
    const id = await write([`Sede: Forlì ^[${await source(v.id, "2025-06-01")}#c0]`]);
    await write([`Sede: Cesena ^[${await source(v.id, "2024-06-01")}#c0]`]);
    const old = (await valueHistory(sql!, reader, [id])).find((x) => x.value === "Forlì")!;
    expect(old).toMatchObject({ from: "2025-06-01", to: null, current: false });
    expect(validOn(old, "2025-07-01")).toBe("unknown");
  });

  db()("a removed bullet is not replaced, and with more values no one is chosen", async () => {
    const { v, write, reader, ctx } = await setup("tolto");
    const s = await source(v.id, "2025-01-10");
    await write([`Postazioni: 120 ^[${s}#c0]`, `Sede: Forlì ^[${s}#c1]`, `Sede: Rimini ^[${s}#c1]`]);
    const id = await write([`Sede: Ravenna ^[${s}#c1]`]);
    const h = await valueHistory(sql!, reader, [id]);
    for (const x of h.filter((y) => !y.current)) expect(x).toMatchObject({ to: null, replacedBy: null });
    expect(validOn(h.find((x) => x.value === "120")!, "2025-05-01")).toBe("unknown");
    const t = await brainTimeline(ctx, { entity: id });
    expect(t).toMatch(/postazioni: 120 \(dal 2025-01-10, fine non nota .*nessun sostituto noto\)/);
    expect(t).not.toContain("sostituito da");
  });

  db()("values of withdrawn, raised and personal content are not readable through the history", async () => {
    const { v, write, reader, ctx } = await setup("chiuso");
    const a = await source(v.id, "2025-01-10");
    const b = await source(v.id, "2025-02-10");
    await write([`Canone: 111 ^[${a}#c0]`]);
    await write([`Canone: 222 ^[${b}#c0]`]);
    const id = await write([`Canone: 333 ^[${await source(v.id, "2025-03-10")}#c0]`]);
    const values = async (p = reader) => (await valueHistory(sql!, p, [id])).map((x) => x.value).sort();
    expect(await values()).toEqual(["111", "222", "333"]);
    // other vaults
    expect(await values({ ...reader, vaults: [] })).toEqual([]);
    // the document is raised: its value goes at once, without waiting for the night
    await sql!`update sources set classification = 2 where id = ${a}`;
    expect(await values()).toEqual(["222", "333"]);
    expect(await values({ ...reader, clearance: 2 })).toEqual(["111", "222", "333"]);
    // the MCP never goes above "interno", whatever the account has
    expect(await brainTimeline(ctx, { entity: id })).not.toContain("111");
    // the document is withdrawn: nothing stays in the table
    await sql!`delete from sources where id = ${b}`;
    expect(await values({ ...reader, clearance: 3 })).toEqual(["111", "333"]);
    expect(await sql!`select 1 from claim_history where page_id = ${id} and value = '222'`).toHaveLength(0);
    // a page raised and then lowered: the old values keep the higher level
    await sql!`update sources set classification = 1 where id = ${a}`;
    await write([`Canone: 444 ^[${await source(v.id, "2025-04-10")}#c0]`], "");
    await sql!`update pages set classification = 2 where id = ${id}`;
    expect(await values()).toEqual([]);
    await syncClaims(sql!, { vaultIds: [v.id], pageIds: [id] });
    await sql!`update pages set classification = 1 where id = ${id}`;
    await syncClaims(sql!, { vaultIds: [v.id], pageIds: [id] });
    expect(await values()).toEqual(["444"]);
    await sql!`update pages set classification = 4 where id = ${id}`;
    await syncClaims(sql!, { vaultIds: [v.id], pageIds: [id] });
    expect(await sql!`select 1 from claim_history where page_id = ${id}`).toHaveLength(0);
  });

  db()("a hive page has no history of its own: it shows the one of the readable pages it cites", async () => {
    const { v, write, ctx, pages } = await setup("cella");
    const s1 = await source(v.id, "2025-01-10");
    await write([`Postazioni: 120 ^[${s1}#c0]`]);
    const id = await write([`Postazioni: 150 ^[${await source(v.id, "2025-03-05")}#c0]`]);
    const space = await new VaultStore(sql!, 16).create({ kind: "space", slug: `alveare-${run}`, name: "Alveare" });
    const hive = await pages.upsert({ vaultId: space.id, markdown: `---\ntitle: Cliente alveare ${run}\ntype: entity/company\nclassification: interno\nhive_subject: cliente alveare\n---\n## Stato attuale\n\n- Postazioni: 150 ^[${id}#stato-attuale]\n` });
    await syncClaims(sql!, { vaultIds: [space.id] });
    expect(await sql!`select 1 from claim_history where page_id = ${hive.page.id}`).toHaveLength(0);
    const both = { ...ctx, vaults: new Map([[v.id, "read"], [space.id, "read"]]) } as ToolContext;
    expect(await brainTimeline(both, { entity: hive.page.id, date: "2025-02-01" })).toContain("postazioni: 120");
    const only = { ...ctx, vaults: new Map([[space.id, "read"]]) } as ToolContext;
    expect(await brainTimeline(only, { entity: hive.page.id, date: "2025-02-01" })).toContain("Nessun valore registrato");
  });
});
