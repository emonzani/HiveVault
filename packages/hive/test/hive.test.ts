// Acceptance of phase 5 (plan §10): two cells with agreeing and disagreeing information give a
// hive page with provenance and an open conflict; a curator decision is applied; a statement
// retracted in a cell leaves the hive; private pages never leave their cell.
import { afterAll, describe, expect, it } from "vitest";
import { PageStore, VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { ulid } from "@cb/shared";
import { crosslinkBatch, Curator, extractClaims, mergePages, MergeVisibilityError, openRectification, promoteSpace, setFeeds, syncClaims } from "../src/index.ts";

const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
afterAll(async () => {
  await sql?.end();
});
const db = () => (sql ? it : it.skip);
const pages = sql ? new PageStore(sql, { minTokens: 1 }) : undefined;
const vaults = sql ? new VaultStore(sql, 16) : undefined;
const curatorId = `usr_hive_${run}`;
if (sql) await sql`insert into principals (id, kind, name, display_name, role) values (${curatorId}, 'user', ${`cur-${run}`}, 'Curatore', 'curator')`;

const page = (title: string, current: string[], extra = "", type = "entity/company") =>
  `---\ntitle: ${title}\ntype: ${type}\n${extra}---\n# ${title}\n\n## Stato attuale\n${current.map((c) => `- ${c}`).join("\n")}\n`;

async function hivePage(spaceId: string) {
  const [p] = await sql!<{ id: string; title: string; body: string; frontmatter: Record<string, unknown>; version: number; classification: number }[]>`
    select id, title, body, frontmatter, version, classification from pages where vault_id = ${spaceId} and frontmatter ? 'hive_subject'`;
  return p;
}

describe("hive promotion", () => {
  db()("agreeing values merge with their sources, different values open a conflict, decisions and retractions propagate", async () => {
    const a = await vaults!.create({ kind: "cell", slug: `hca-${run}`, name: "Cella di Nome CognomeKKK" });
    const b = await vaults!.create({ kind: "cell", slug: `hcb-${run}`, name: "Cella di Nome CognomeNNN" });
    const space = await vaults!.create({ kind: "space", slug: `hsp-${run}`, name: "Clienti" });
    const acme = `Acme ${run} S.p.A.`;
    const pa = await pages!.upsert({
      vaultId: a.id,
      markdown: page(acme, ["Usa [[Company example 2]] con **250 postazioni** ^[src_x#c1]", "Referente tecnico: [[Nome CognomeAAA]] ^[src_x#c2]", "Rinnovo: 01/03/2027 ^[src_x#c1]"], `aliases: [Acme ${run}]\n`),
    });
    const pb = await pages!.upsert({
      vaultId: b.id,
      markdown: page(`Acme ${run}`, ["Postazioni: 250", "Referente tecnico: [[Nome CognomeNNN]]", "Ha chiesto una revisione della sicurezza"]),
    });
    // a private page and a page of a type that the feed does not take
    await pages!.upsert({ vaultId: a.id, markdown: page(`Segreto ${run}`, ["Budget: 1 milione"], "visibility: privato\n") });
    await pages!.upsert({ vaultId: a.id, markdown: page(`Idea ${run}`, ["Stato: bozza"], "", "note") });
    await setFeeds(sql!, space.id, [{ cellId: a.id }, { cellId: b.id }]);

    const r1 = await promoteSpace(sql!, pages!, space.id);
    expect(r1).toMatchObject({ subjects: 1, written: 1, conflicts: 1 });
    const h = (await hivePage(space.id))!;
    expect(h.title).toBe(acme);
    expect(h.frontmatter).toMatchObject({ hive_subject: expect.stringContaining("acme"), promoted_from: [a.id, b.id].sort(), sources_count: 2 });
    // agreeing: one line, both sources, provenance ^[page#block]
    expect(h.body).toContain(`- Postazioni: 250 ^[${pa.page.id}#stato-attuale] ^[${pb.page.id}#stato-attuale] · 2 fonti concordi`);
    expect(h.body).toContain(`- Rinnovo: 01/03/2027 ^[${pa.page.id}#stato-attuale]`);
    // disagreeing: a conflict block with both values and their cells
    expect(h.body).toContain("> [!conflict] Referente tecnico");
    expect(h.body).toContain(`> - [[Nome CognomeAAA]] ^[${pa.page.id}#stato-attuale] — Cella di Nome CognomeKKK`);
    expect(h.body).toContain(`> - [[Nome CognomeNNN]] ^[${pb.page.id}#stato-attuale] — Cella di Nome CognomeNNN`);
    expect(h.body).toContain("## Altre informazioni\n- Ha chiesto una revisione della sicurezza");
    expect(h.body).toContain("## Provenienza\n- Cella di Nome CognomeKKK");
    // private and unfed pages stay in their cell
    expect(h.body).not.toContain("Budget");
    expect(h.body).not.toContain("bozza");
    const [{ n: hiveCount }] = (await sql!`select count(*)::int as n from pages where vault_id = ${space.id}`) as unknown as [{ n: number }];
    expect(hiveCount).toBe(1);

    const curator = new Curator(sql!, pages!);
    const open = await curator.list([space.id]);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: "conflict", predicate: "referente tecnico", pageId: h.id, status: "open" });

    // idempotent: the same claims give no new version and no new item
    const r2 = await promoteSpace(sql!, pages!, space.id);
    expect(r2).toMatchObject({ written: 0, unchanged: 1 });
    expect((await hivePage(space.id))!.version).toBe(h.version);
    expect(await curator.list([space.id])).toHaveLength(1);

    // the curator chooses a value: the page shows it at once, without the conflict block
    await expect(curator.resolve(open[0]!.id, { choice: "nessuno" }, curatorId)).rejects.toThrow(/non è tra/);
    await curator.resolve(open[0]!.id, { choice: "nome cognomeaaa" }, curatorId);
    let hb = (await hivePage(space.id))!.body;
    expect(hb).toContain(`- Referente tecnico: [[Nome CognomeAAA]] ^[${pa.page.id}#stato-attuale] · deciso da un curatore`);
    expect(hb).not.toContain("[!conflict]");
    // the decision holds at the next promotion
    await promoteSpace(sql!, pages!, space.id);
    expect((await hivePage(space.id))!.body).toContain("deciso da un curatore");

    // a new value in a cell: the old decision does not apply, a new conflict opens
    await pages!.upsert({ vaultId: b.id, id: pb.page.id, markdown: page(`Acme ${run}`, ["Postazioni: 300", "Referente tecnico: [[Nome CognomeAAA]]", "Ha chiesto una revisione della sicurezza"]) });
    await promoteSpace(sql!, pages!, space.id);
    hb = (await hivePage(space.id))!.body;
    expect(hb).toContain(`- Referente tecnico: [[Nome CognomeAAA]] ^[${pa.page.id}#stato-attuale] ^[${pb.page.id}#stato-attuale] · 2 fonti concordi`);
    expect(hb).toContain("> [!conflict] Postazioni");
    expect((await curator.list([space.id])).map((i) => i.predicate)).toEqual(["postazioni"]);

    // retraction: the cell removes the renewal date, the hive loses it
    await pages!.upsert({ vaultId: a.id, id: pa.page.id, markdown: page(acme, ["Usa [[Company example 2]] con **250 postazioni**", "Referente tecnico: [[Nome CognomeAAA]]"], `aliases: [Acme ${run}]\n`) });
    await promoteSpace(sql!, pages!, space.id);
    hb = (await hivePage(space.id))!.body;
    expect(hb).not.toContain("Rinnovo");
    const [{ status }] = (await sql!`select status from claims where page_id = ${pa.page.id} and predicate = 'rinnovo'`) as unknown as [{ status: string }];
    expect(status).toBe("retracted");

    // the curator keeps both values (two sites): no conflict, both listed
    const [postazioni] = await curator.list([space.id]);
    await curator.dismiss(postazioni!.id, curatorId, "due sedi");
    hb = (await hivePage(space.id))!.body;
    expect(hb).toMatch(/- Postazioni: 250 \^\[[^\]]+\] · 300 \^\[[^\]]+\]/);

    // both cells delete their pages: the hive page goes too
    await pages!.delete(pa.page.id);
    await pages!.delete(pb.page.id);
    const r3 = await promoteSpace(sql!, pages!, space.id);
    expect(r3.removed).toBe(1);
    expect(await hivePage(space.id)).toBeUndefined();
  });

  db()("a conflict that the cells solve by themselves leaves the queue, and comes back with the same values", async () => {
    const a = await vaults!.create({ kind: "cell", slug: `hra-${run}`, name: "RA" });
    const b = await vaults!.create({ kind: "cell", slug: `hrb-${run}`, name: "RB" });
    const space = await vaults!.create({ kind: "space", slug: `hrs-${run}`, name: "R" });
    const name = `Risolta ${run}`;
    await pages!.upsert({ vaultId: a.id, markdown: page(name, ["Postazioni: 10", "Sede: Lecce"]) });
    const pb = await pages!.upsert({ vaultId: b.id, markdown: page(name, ["Postazioni: 12", "Sede: Bari"]) });
    await setFeeds(sql!, space.id, [{ cellId: a.id }, { cellId: b.id }]);
    const curator = new Curator(sql!, pages!);
    const open = async () => (await curator.list([space.id], { kind: "conflict" })).map((i) => i.predicate).sort();
    await promoteSpace(sql!, pages!, space.id);
    expect(await open()).toEqual(["postazioni", "sede"]);
    // one value agrees now, the other is gone from a cell
    const write = (lines: string[]) => pages!.upsert({ vaultId: b.id, id: pb.page.id, markdown: page(name, lines) });
    await write(["Postazioni: 10"]);
    await promoteSpace(sql!, pages!, space.id);
    expect((await hivePage(space.id))!.body).not.toContain("[!conflict]");
    expect(await open()).toEqual([]);
    await write(["Postazioni: 12"]);
    await promoteSpace(sql!, pages!, space.id);
    expect(await open()).toEqual(["postazioni"]);
    // two curators at once: one decision holds, the other is refused
    const [item] = await curator.list([space.id]);
    const both = await Promise.allSettled([curator.resolve(item!.id, { choice: "10" }, curatorId), curator.resolve(item!.id, { choice: "12" }, curatorId)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  db()("many hive pages going at once wait for a curator; confirmed, they go", async () => {
    const cell = await vaults!.create({ kind: "cell", slug: `hcm-${run}`, name: "Cella M" });
    const space = await vaults!.create({ kind: "space", slug: `hsm-${run}`, name: "M" });
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push((await pages!.upsert({ vaultId: cell.id, markdown: page(`Ditta ${i} ${run}`, [`Sede: città ${i}`]) })).page.id);
    await setFeeds(sql!, space.id, [{ cellId: cell.id }]);
    expect(await promoteSpace(sql!, pages!, space.id)).toMatchObject({ written: 8 });

    // the cell loses 7 pages of 8 (e.g. emptied by mistake): nothing is removed yet
    for (const id of ids.slice(1)) await pages!.delete(id);
    const r = await promoteSpace(sql!, pages!, space.id);
    expect(r).toMatchObject({ removed: 0, held: 7 });
    const [{ n }] = (await sql!`select count(*)::int as n from pages where vault_id = ${space.id}`) as unknown as [{ n: number }];
    expect(n).toBe(8);
    const curator = new Curator(sql!, pages!);
    const [item] = await curator.list([space.id], { kind: "mass_change" });
    expect(item).toMatchObject({ subject: "Rimozione di 7 pagine dell'alveare su 8", data: { action: "remove", total: 8 } });
    expect((item!.data.subjects as string[]).length).toBe(7);
    // the next night asks nothing new
    await promoteSpace(sql!, pages!, space.id);
    expect(await curator.list([space.id], { kind: "mass_change" })).toHaveLength(1);
    // one page comes back: the old request is out of date, a new one replaces it
    const back = await pages!.upsert({ vaultId: cell.id, markdown: page(`Ditta 1 ${run}`, ["Sede: città 1"]) });
    expect(await promoteSpace(sql!, pages!, space.id)).toMatchObject({ held: 6 });
    const open = await curator.list([space.id], { kind: "mass_change" });
    expect(open).toHaveLength(1);
    expect(open[0]!.id).not.toBe(item!.id);
    expect((await curator.get(item!.id))!.status).toBe("superseded");

    await curator.resolve(open[0]!.id, { done: true }, curatorId);
    const left = await sql!<{ title: string }[]>`select title from pages where vault_id = ${space.id} order by title`;
    expect(left.map((p) => p.title)).toEqual([`Ditta 0 ${run}`, `Ditta 1 ${run}`]);
    expect(back.page.id).toBeTruthy();
  });

  db()("classification of the hive page is the highest of its sources; low confidence is queued", async () => {
    const a = await vaults!.create({ kind: "cell", slug: `hcc-${run}`, name: "C" });
    const b = await vaults!.create({ kind: "cell", slug: `hcd-${run}`, name: "D" });
    const space = await vaults!.create({ kind: "space", slug: `hsq-${run}`, name: "S" });
    await pages!.upsert({ vaultId: a.id, markdown: page(`Zeta ${run}`, ["Prezzo: 31 euro"], "classification: riservato\n") });
    await pages!.upsert({ vaultId: b.id, markdown: page(`Zeta ${run}`, ["Database: PostgreSQL"], "confidence: 0.4\n") });
    await setFeeds(sql!, space.id, [{ cellId: a.id }, { cellId: b.id }]);
    await promoteSpace(sql!, pages!, space.id);
    const h = (await hivePage(space.id))!;
    expect(h.classification).toBe(2);
    expect(h.body).toContain("- Database: PostgreSQL ^[");
    expect(h.body).toContain("· da verificare");
    const items = await new Curator(sql!, pages!).list([space.id]);
    expect(items.map((i) => i.kind)).toEqual(["low_confidence"]);
  });

  db()("claims sync only the pages changed since the last sync", async () => {
    const a = await vaults!.create({ kind: "cell", slug: `hce-${run}`, name: "E" });
    const p = await pages!.upsert({ vaultId: a.id, markdown: page(`Eta ${run}`, ["Postazioni: 10"]) });
    expect((await syncClaims(sql!, { vaultIds: [a.id] })).added).toBe(1);
    expect((await syncClaims(sql!, { vaultIds: [a.id] })).pages).toBe(0);
    await pages!.upsert({ vaultId: a.id, id: p.page.id, markdown: page(`Eta ${run}`, ["Postazioni: 12"]) });
    expect(await syncClaims(sql!, { vaultIds: [a.id] })).toMatchObject({ pages: 1, added: 1, retracted: 1 });
  });
});

describe("hostile cells", () => {
  const cell = (slug: string) => vaults!.create({ kind: "cell", slug: `${slug}-${run}`, name: slug });
  const space = async (slug: string, cells: string[]) => {
    const s = await vaults!.create({ kind: "space", slug: `${slug}-${run}`, name: slug });
    await setFeeds(sql!, s.id, cells.map((cellId) => ({ cellId })));
    return s.id;
  };
  const hive = (spaceId: string) => sql!<{ id: string; title: string; body: string; classification: number }[]>`
    select id, title, body, classification from pages where vault_id = ${spaceId} and frontmatter ? 'hive_subject' order by title`;

  it("a bullet with a long run of spaces takes linear time", () => {
    const sep = String.fromCharCode(0x2028);
    const t0 = performance.now();
    extractClaims(`## Stato attuale\n- ${" ".repeat(200_000)}x${sep}x\n-${" ".repeat(200_000)}\n- Sede: ${" ".repeat(200_000)}x${sep}x\n`);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  db()("one page with the names of two subjects as aliases does not join them until a curator confirms", async () => {
    const [a, b, x] = [await cell("ja"), await cell("jb"), await cell("jx")];
    const s = await space("js", [a.id, b.id, x.id]);
    const [acme, beta] = [`Acme ${run}`, `Beta ${run}`];
    await pages!.upsert({ vaultId: a.id, markdown: page(acme, ["Sede: Bari"]) });
    await pages!.upsert({ vaultId: b.id, markdown: page(beta, ["Sede: Lecce"]) });
    await promoteSpace(sql!, pages!, s);
    await pages!.upsert({ vaultId: x.id, markdown: page(`Ponte ${run}`, ["Nota: ponte"], `aliases: [${acme}, ${beta}]\nclassification: segreto\n`) });
    // the page of the third cell under the name of one subject, with the other as alias: the same
    await pages!.upsert({ vaultId: x.id, markdown: page(beta, ["Nota: ponte"], `aliases: [${acme}]\nclassification: segreto\n`), path: "altro/beta.md" });
    await promoteSpace(sql!, pages!, s);
    const now = await hive(s);
    expect(now.map((p) => p.title)).toEqual([acme, beta, `Ponte ${run}`]);
    expect(now[0]!.classification).toBe(1);
    const curator = new Curator(sql!, pages!);
    const open = await curator.list([s], { kind: "mass_change" });
    expect(open).toHaveLength(2);
    expect(open[0]).toMatchObject({ classification: 3, data: { action: "join" } });
    // confirmed: one subject
    await curator.resolve(open.find((i) => (i.data.subjects as string[])[0]!.startsWith("ponte"))!.id, { done: true }, curatorId);
    expect((await hive(s)).length).toBe(1);
    await promoteSpace(sql!, pages!, s);
    expect((await hive(s)).length).toBe(1);
  });

  db()("a value too long for the index does not stop the other pages", async () => {
    const a = await cell("la");
    const s = await space("ls2", [a.id]);
    let seed = 1;
    const noise = Array.from({ length: 8000 }, () => String.fromCharCode(97 + ((seed = (seed * 48271) % 2147483647) % 26))).join("");
    await pages!.upsert({ vaultId: a.id, markdown: page(`Lunga ${run}`, [`Nota: ${noise}`, `${"1"} ${noise}`]) });
    await pages!.upsert({ vaultId: a.id, markdown: page(`Breve ${run}`, ["Sede: Bari"]) });
    expect(await syncClaims(sql!, { vaultIds: [a.id] })).toMatchObject({ pages: 2, added: 3, failed: 0 });
    await promoteSpace(sql!, pages!, s);
    expect((await hive(s)).length).toBe(2);
  });

  db()("a rectified page loses what the cells withdraw, in its history too, and takes a higher level", async () => {
    const [a, b] = [await cell("ra1"), await cell("rb1")];
    const s = await space("rs1", [a.id, b.id]);
    const name = `Rettificata ${run}`;
    const pa = await pages!.upsert({ vaultId: a.id, markdown: page(name, ["Sede: Bari"]) });
    const pb = await pages!.upsert({ vaultId: b.id, markdown: page(name, ["Margine: 40%"]) });
    await promoteSpace(sql!, pages!, s);
    const [h] = await hive(s);
    const full = (await PageStore.get(sql!, h!.id))!;
    const fixed = await pages!.upsert({ vaultId: s, id: h!.id, path: full.path, frontmatter: full.frontmatter, body: full.body.replace("Bari", "Taranto") });
    await openRectification(sql!, fixed.page, curatorId, { pages: [], sources: [] });
    await pages!.upsert({ vaultId: b.id, id: pb.page.id, markdown: page(name, ["Margine: 40%"], "visibility: privato\n") });
    await pages!.upsert({ vaultId: a.id, id: pa.page.id, markdown: page(name, ["Sede: Bari"], "classification: riservato\n") });
    await promoteSpace(sql!, pages!, s);
    const [after] = await hive(s);
    expect(after!.body).toContain("Taranto");
    expect(after!.body).not.toContain("40%");
    expect(after!.classification).toBe(2);
    const versions = await sql!<{ body: string; classification: number }[]>`select body, classification from page_versions where page_id = ${h!.id}`;
    expect(versions.filter((v) => v.body.includes("40%") || v.classification < 2)).toEqual([]);
  });
});

describe("merge of duplicates", () => {
  db()("keeps an alias written as one string whole, not letter by letter", async () => {
    const v = await vaults!.create({ kind: "space", slug: `merge-${run}`, name: "M" });
    const keep = await pages!.upsert({ vaultId: v.id, markdown: `---\ntitle: Gruppo Orsa ${run}\ntype: entity/company\n---\nCliente.` });
    const drop = await pages!.upsert({ vaultId: v.id, markdown: `---\ntitle: Orsa ${run}\ntype: entity/company\naliases: Orsa Spa ${run}\n---\nFornitore.` });
    await mergePages(sql!, pages!, keep.page.id, drop.page.id);
    const [p] = await sql!<{ aliases: string[] }[]>`select frontmatter->'aliases' as aliases from pages where id = ${keep.page.id}`;
    expect([...p!.aliases].sort()).toEqual([`Orsa ${run}`, `Orsa Spa ${run}`].sort());
  });

  db()("never moves a private page into a page that is not private; a private page can keep a visible one", async () => {
    const v = await vaults!.create({ kind: "cell", slug: `mergev-${run}`, name: "MV" });
    const mk = (t: string, vis: string, line: string) => pages!.upsert({ vaultId: v.id, markdown: page(t, [line], vis ? `visibility: ${vis}\n` : "") });
    const state = async (id: string) => (await sql!<{ body: string; visibility: number; version: number }[]>`select body, visibility, version from pages where id = ${id}`)[0];
    // private page removed, visible page kept: refused before any write
    const visible = await mk(`Lince ${run} srl`, "", "Sede: Bari");
    const secret = await mk(`Lince ${run} S.r.l.`, "privato", "Margine: 40%");
    for (const vis of ["azienda", "team"]) {
      if (vis === "team") await pages!.upsert({ vaultId: v.id, id: visible.page.id, markdown: page(`Lince ${run} srl`, ["Sede: Bari"], "visibility: team\n") });
      const before = await state(visible.page.id);
      await expect(mergePages(sql!, pages!, visible.page.id, secret.page.id)).rejects.toBeInstanceOf(MergeVisibilityError);
      expect(await state(visible.page.id)).toEqual(before);
      expect(await state(secret.page.id)).toBeDefined();
    }
    // the other direction merges as before and the kept page stays private
    const r = await mergePages(sql!, pages!, secret.page.id, visible.page.id);
    expect(r).toMatchObject({ kept: secret.page.id, removed: visible.page.id });
    expect(await state(visible.page.id)).toBeUndefined();
    const kept = await state(secret.page.id);
    expect(kept!.visibility).toBe(0);
    expect(kept!.body).toContain("Sede: Bari");
    // two private pages merge as before
    const p2 = await mk(`Puma ${run} srl`, "privato", "Sede: Lecce");
    const p3 = await mk(`Puma ${run} S.r.l.`, "privato", "Rinnovo: 2027");
    await mergePages(sql!, pages!, p2.page.id, p3.page.id);
    expect(await state(p3.page.id)).toBeUndefined();
    expect((await state(p2.page.id))!.visibility).toBe(0);
  });
});

describe("crosslink and aliases", () => {
  db()("an alias that would link more than a fifth of the pages waits for a curator", async () => {
    const v = await vaults!.create({ kind: "cell", slug: `hal-${run}`, name: "Alias" });
    const t = await pages!.upsert({ vaultId: v.id, markdown: page(`Ditta ${run}`, ["Sede: Roma"], "aliases: [Contratto quadro]\n") });
    for (let i = 0; i < 8; i++) await pages!.upsert({ vaultId: v.id, markdown: page(`Cliente ${i} ${run}`, [`Firma: il Contratto quadro del 202${i}`], "", "concept") });
    const pass = async (since: string | null) => {
      for (let c: Parameters<typeof crosslinkBatch>[3] = null; ; ) {
        const r = await crosslinkBatch(sql!, pages!, v.id, c, since);
        if (r.done) return r.cursor.until!;
        c = r.cursor;
      }
    };
    const linked = async () => (await sql!`select 1 from links where dst_page = ${t.page.id}`).length;
    const until = await pass(null);
    expect(await linked()).toBe(0);
    const [item] = await sql!<{ id: string; kind: string; data: Record<string, unknown> }[]>`select id, kind, data from curator_items where space_id = ${v.id} and data->>'action' = 'link'`;
    expect(item).toMatchObject({ kind: "mass_change", data: { name: "Contratto quadro", count: 8, total: 9 } });
    // one changed page alone does not get the link either
    await pages!.upsert({ vaultId: v.id, markdown: page(`Cliente nuovo ${run}`, ["Firma: il Contratto quadro"], "", "concept") });
    const next = await pass(until);
    expect(await linked()).toBe(0);
    await new Curator(sql!, pages!).resolve(item!.id, { done: true }, curatorId);
    await pass(next);
    expect(await linked()).toBe(9);
  });
});
