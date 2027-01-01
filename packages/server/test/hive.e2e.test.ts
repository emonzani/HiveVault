// Hive routes over HTTP: feeds (admins), curator queue (curators only), decisions, merges.
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { AuthService, base32Decode, totp } from "@cb/auth";
import { PageStore, SearchEngine, VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { Curator, promoteSpace, upsertCuratorItem } from "@cb/hive";
import { MockEndpoint, ModelDispatcher, MOCK_EMBED_MODEL } from "@cb/models";
import { ulid } from "@cb/shared";
import { buildApp } from "../src/app.ts";

const DIMS = 16;
const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const dispatcher = new ModelDispatcher({ expected: { embed: { model: MOCK_EMBED_MODEL, dimensions: DIMS } } });
await dispatcher.addEndpoint(new MockEndpoint({ kind: "embed", dimensions: DIMS }));
const auth = sql ? new AuthService(sql, { masterKey: randomBytes(32), webauthn: { rpId: "localhost", rpName: "x", origins: ["http://localhost"] } }) : undefined;
const vaults = sql ? new VaultStore(sql, DIMS) : undefined;
const pages = sql ? new PageStore(sql, { minTokens: 1 }) : undefined;
const curator = sql ? new Curator(sql, pages!) : undefined;
const app: FastifyInstance | undefined = sql
  ? await buildApp({
      sql,
      auth: auth!,
      vaults: vaults!,
      search: new SearchEngine(sql, dispatcher, { dims: DIMS, embedModel: MOCK_EMBED_MODEL }),
      secureCookies: false,
      loginRateLimitPerMin: 10_000,
      hive: { curator: curator!, pages: pages!, embedModel: MOCK_EMBED_MODEL },
    })
  : undefined;
afterAll(async () => {
  await app?.close();
  await auth?.stop();
  dispatcher.stop();
  await sql?.end();
});
const db = () => (sql ? it : it.skip);

class Client {
  cookie = "";
  csrf = "";
  call(method: string, url: string, payload?: unknown): Promise<LightMyRequestResponse> {
    const h: Record<string, string> = { cookie: this.cookie };
    if (method !== "GET") h["x-cb-csrf"] = this.csrf;
    return app!.inject({ method: method as "GET", url, headers: h, ...(payload !== undefined ? { payload: payload as string } : {}) });
  }
}
async function user(role: "admin" | "member", grants: [string, "read" | "write" | "curate"][] = []): Promise<Client> {
  const p = await auth!.principals.createUser({ username: `h${run}-${Math.random().toString(36).slice(2, 7)}`, displayName: "U", role, clearance: 3 });
  for (const [v, perm] of grants) await auth!.access.grant(p.id, v, perm, null);
  const { code } = await auth!.totp.createEnrollment(p.id, null);
  const st = await auth!.totp.startEnrollment(code);
  const r = await auth!.enrollConfirm(code, totp(base32Decode(st.secretBase32)));
  const c = new Client();
  c.cookie = `cb_session=${r.session.token}`;
  c.csrf = r.session.csrf;
  return c;
}
const md = (t: string, lines: string[]) => `---\ntitle: ${t}\ntype: entity/company\n---\n# ${t}\n\n## Stato attuale\n${lines.map((l) => `- ${l}`).join("\n")}\n`;

describe("hive API", () => {
  db()("feeds by admins, queue and decisions by curators only, merge of duplicates", async () => {
    const c1 = await vaults!.create({ kind: "cell", slug: `hx1-${run}`, name: "C1" });
    const c2 = await vaults!.create({ kind: "cell", slug: `hx2-${run}`, name: "C2" });
    const space = await vaults!.create({ kind: "space", slug: `hxs-${run}`, name: "Clienti" });
    await pages!.upsert({ vaultId: c1.id, markdown: md(`Omega ${run}`, ["Postazioni: 10"]) });
    await pages!.upsert({ vaultId: c2.id, markdown: md(`Omega ${run}`, ["Postazioni: 12"]) });

    const admin = await user("admin");
    const cur = await user("member", [[space.id, "curate"]]);
    const reader = await user("member", [[space.id, "read"]]);

    expect((await reader.call("PUT", `/api/admin/vaults/${space.id}/feeds`, { feeds: [{ cellId: c1.id }] })).statusCode).toBe(403);
    expect((await admin.call("PUT", `/api/admin/vaults/${c1.id}/feeds`, { feeds: [{ cellId: c2.id }] })).statusCode).toBe(400);
    const f = await admin.call("PUT", `/api/admin/vaults/${space.id}/feeds`, { feeds: [{ cellId: c1.id }, { cellId: c2.id, types: ["entity"] }] });
    expect(f.statusCode).toBe(200);
    expect(f.json()).toHaveLength(2);

    await promoteSpace(sql!, pages!, space.id);
    expect((await reader.call("GET", "/api/curator")).json()).toEqual([]);
    expect((await reader.call("GET", "/api/curator/counts")).json()).toMatchObject({ total: 0, curates: false });
    const items = (await cur.call("GET", "/api/curator")).json();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "conflict", predicate: "postazioni", vaultName: "Clienti" });
    expect((await cur.call("GET", "/api/curator/counts")).json()).toMatchObject({ total: 1, curates: true });

    expect((await reader.call("POST", `/api/curator/${items[0].id}/resolve`, { choice: "12" })).statusCode).toBe(404);
    expect((await cur.call("POST", `/api/curator/${items[0].id}/resolve`, {})).statusCode).toBe(400);
    const ok = await cur.call("POST", `/api/curator/${items[0].id}/resolve`, { custom: "12 (contratto\n- firmato) ^[pag_x]" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ status: "resolved", resolution: { custom: "12 (contratto - firmato)" } });
    const [h] = await sql!<{ body: string }[]>`select body from pages where vault_id = ${space.id} and frontmatter ? 'hive_subject'`;
    expect(h!.body).toContain("- Postazioni: 12 (contratto - firmato) · deciso da un curatore, ");
    expect((await cur.call("POST", `/api/curator/${items[0].id}/resolve`, { choice: "10" })).statusCode).toBe(400);
    const [audit] = await sql!`select action from audit_log where resource = ${items[0].id}`;
    expect(audit).toMatchObject({ action: "curator.resolve" });

    // duplicate candidates in a space: the curator merges them; links to the removed page resolve to the kept one
    const x = await pages!.upsert({ vaultId: space.id, markdown: md(`Fornitore ${run}`, ["Sede: Milano"]) });
    const y = await pages!.upsert({ vaultId: space.id, markdown: md(`Fornitore ${run} Srl`, ["Sede: Milano"]) });
    const z = await pages!.upsert({ vaultId: space.id, markdown: `---\ntitle: Nota ${run}\n---\nVedi [[Fornitore ${run} Srl]].` });
    const dup = await upsertCuratorItem(sql!, space.id, "duplicate", `dup-${run}`, `Fornitore ${run}`, null, { a: { id: x.page.id, title: x.page.title }, b: { id: y.page.id, title: y.page.title } }, 1);
    // a second candidate with the page that the merge removes
    const dup2 = await upsertCuratorItem(sql!, space.id, "duplicate", `dup2-${run}`, `Fornitore ${run} Srl`, null, { a: { id: y.page.id, title: y.page.title }, b: { id: z.page.id, title: z.page.title } }, 1);
    expect((await cur.call("POST", `/api/curator/${dup.id}/merge`, { keep: z.page.id })).statusCode).toBe(400);
    const m = await cur.call("POST", `/api/curator/${dup.id}/merge`, { keep: x.page.id });
    expect(m.statusCode).toBe(200);
    expect(m.json()).toMatchObject({ kept: x.page.id, removed: y.page.id, relinked: 1 });
    // the merge closes the other candidates of the removed page
    const [s2] = await sql!<{ status: string }[]>`select status from curator_items where id = ${dup2.id}`;
    expect(s2!.status).toBe("superseded");
    // a candidate whose page is gone: 409 and the item closes, never a 500
    const dup3 = await upsertCuratorItem(sql!, space.id, "duplicate", `dup3-${run}`, `Fornitore ${run}`, null, { a: { id: x.page.id, title: x.page.title }, b: { id: y.page.id, title: y.page.title } }, 1);
    expect((await cur.call("POST", `/api/curator/${dup3.id}/merge`, { keep: x.page.id })).statusCode).toBe(409);
    const [s3] = await sql!<{ status: string }[]>`select status from curator_items where id = ${dup3.id}`;
    expect(s3!.status).toBe("superseded");
    const [link] = await sql!<{ dst: string }[]>`select dst_page as dst from links where src_page = ${z.page.id}`;
    expect(link!.dst).toBe(x.page.id);

    // a private page is never merged into a visible one: 400, the item stays open; keeping the private page merges
    const pv = await pages!.upsert({ vaultId: space.id, markdown: md(`Sigma ${run}`, ["Sede: Bari"]) });
    const ps = await pages!.upsert({ vaultId: space.id, markdown: md(`Sigma ${run} Srl`, ["Margine: 40%"]).replace("---\n#", "visibility: privato\n---\n#") });
    const dupP = await upsertCuratorItem(sql!, space.id, "duplicate", `dupp-${run}`, `Sigma ${run}`, null, { a: { id: pv.page.id, title: pv.page.title }, b: { id: ps.page.id, title: ps.page.title } }, 1);
    const refused = await cur.call("POST", `/api/curator/${dupP.id}/merge`, { keep: pv.page.id });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.message).toContain("privata");
    expect((await sql!<{ status: string }[]>`select status from curator_items where id = ${dupP.id}`)[0]!.status).toBe("open");
    expect((await sql!`select id from pages where id = any(${[pv.page.id, ps.page.id]})`).length).toBe(2);
    const keptPrivate = await cur.call("POST", `/api/curator/${dupP.id}/merge`, { keep: ps.page.id });
    expect(keptPrivate.statusCode).toBe(200);
    expect(keptPrivate.json()).toMatchObject({ kept: ps.page.id, removed: pv.page.id });
    expect((await sql!<{ visibility: number }[]>`select visibility from pages where id = ${ps.page.id}`)[0]!.visibility).toBe(0);

    // reports and indexes: readers only
    expect((await reader.call("GET", `/api/vaults/${c1.id}/index/llms`)).statusCode).toBe(403);
    const llms = await admin.call("GET", `/api/vaults/${c1.id}/index/llms`);
    expect(llms.statusCode).toBe(200);
    expect(llms.body).toContain(`Omega ${run}`);
    expect((await reader.call("GET", "/api/dream")).statusCode).toBe(200);
  });
});

describe("generated pages", () => {
  db()("hive pages: read-only for people, rectified at once by administrators", async () => {
    const c = await vaults!.create({ kind: "cell", slug: `hg1-${run}`, name: "G1" });
    const space = await vaults!.create({ kind: "space", slug: `hgs-${run}`, name: "G" });
    await pages!.upsert({ vaultId: c.id, markdown: md(`Teta ${run}`, ["Postazioni: 5"]) });
    const admin = await user("admin");
    await admin.call("PUT", `/api/admin/vaults/${space.id}/feeds`, { feeds: [{ cellId: c.id }] });
    await promoteSpace(sql!, pages!, space.id);
    const [h] = await sql!<{ id: string; version: number }[]>`select id, version from pages where vault_id = ${space.id}`;
    const member = await user("member", [[space.id, "write"]]);
    expect((await member.call("GET", `/api/pages/${h!.id}/full`)).json()).toMatchObject({ canWrite: false, generated: true, rectifiable: false });
    expect((await member.call("PUT", `/api/pages/${h!.id}`, { markdown: "# x", baseVersion: h!.version })).statusCode).toBe(409);
    expect((await member.call("DELETE", `/api/pages/${h!.id}`)).statusCode).toBe(409);
    // an administrator corrects the page now; the cited cell page and the item for the curators follow
    expect((await admin.call("GET", `/api/pages/${h!.id}/full`)).json()).toMatchObject({ canWrite: true, generated: true, rectifiable: true });
    const [cell] = await sql!<{ id: string }[]>`select id from pages where vault_id = ${c.id}`;
    const fixed = await admin.call("PUT", `/api/pages/${h!.id}`, { markdown: `---
title: Teta ${run}
hive_subject: altro
---
# Teta ${run}

- Postazioni: 6 ^[${cell!.id}]
`, baseVersion: h!.version });
    expect(fixed.statusCode).toBe(200);
    expect(fixed.json().rectification).toMatchObject({ pages: [expect.objectContaining({ id: cell!.id })] });
    const [after] = await sql!<{ body: string; frontmatter: Record<string, unknown> }[]>`select body, frontmatter from pages where id = ${h!.id}`;
    expect(after!.body).toContain("Postazioni: 6");
    expect(after!.frontmatter.hive_subject).not.toBe("altro"); // the marks of the dream cycle stay
    const [item] = await sql!<{ kind: string; status: string }[]>`select kind, status from curator_items where id = ${fixed.json().rectification.itemId}`;
    expect(item).toEqual({ kind: "rectification", status: "open" });
    // the night keeps the corrected text while the item is open
    await promoteSpace(sql!, pages!, space.id);
    expect((await sql!<{ body: string }[]>`select body from pages where id = ${h!.id}`)[0]!.body).toContain("Postazioni: 6");
    expect((await sql!`select action from audit_log where resource = ${h!.id} and action = 'page.rectify'`)).toHaveLength(1);
    expect((await admin.call("DELETE", `/api/pages/${h!.id}`)).statusCode).toBe(409);
  });
});

describe("embeddings of a vault", () => {
  db()("admins read the vectors by model and the last migration; members cannot", async () => {
    const admin = await user("admin");
    const member = await user("member");
    const v = await vaults!.create({ kind: "cell", slug: `emb-${run}`, name: "Embedding" });
    await pages!.upsert({ vaultId: v.id, markdown: md(`Pagina ${run}`, ["Testo della pagina."]) });
    await sql!`update chunks set embedding_model = 'vecchio-modello', embedding = array_fill(0.1::real, array[${DIMS}::int])::vector where vault_id = ${v.id}`;
    const r = await admin.call("GET", `/api/admin/vaults/${v.id}/embeddings`);
    expect(r.statusCode).toBe(200);
    const e = r.json();
    expect(e.model).toBe(MOCK_EMBED_MODEL);
    expect(e.stale).toBeGreaterThan(0);
    expect(e.staleModels).toEqual(["vecchio-modello"]);
    expect(e.task).toBeNull();
    // the migration needs the task engine, which this app has not
    expect((await admin.call("POST", `/api/admin/vaults/${v.id}/reembed`)).statusCode).toBe(400);
    expect((await member.call("GET", `/api/admin/vaults/${v.id}/embeddings`)).statusCode).toBe(403);
  });
});

describe("near-duplicate pairs in the curator queue", () => {
  db()("a pair the curator cannot read is not listed, not counted, not decided", async () => {
    const v = await vaults!.create({ kind: "space", slug: `hnd-${run}`, name: "ND" });
    const cur = await user("member", [[v.id, "curate"]]);
    const before = (await cur.call("GET", "/api/curator/counts")).json().byVault[v.id] ?? 0;
    // sources the caller cannot read (here: not in the vault at all)
    const it = await upsertCuratorItem(sql!, v.id, "near_duplicate", `near|x-${run}`, "Contratto", null, { a: { id: `src_x1${run}` }, b: { id: `src_x2${run}` }, similarity: 0.9 }, 1);
    expect(it.created).toBe(true);
    expect((await upsertCuratorItem(sql!, v.id, "near_duplicate", `near|x-${run}`, "Contratto", null, {}, 1)).created).toBe(false);
    expect((await cur.call("GET", `/api/curator?vault=${v.id}`)).json()).toHaveLength(0);
    expect((await cur.call("GET", "/api/curator/counts")).json().byVault[v.id] ?? 0).toBe(before);
    expect((await cur.call("POST", `/api/curator/${it.id}/dismiss`, {})).statusCode).toBe(404);
  });

  db()("an item on a page above the curator's clearance is not counted either", async () => {
    const v = await vaults!.create({ kind: "space", slug: `hct-${run}`, name: "CT" });
    const cur = await user("member", [[v.id, "curate"]]); // clearance 3
    const p = await pages!.upsert({ vaultId: v.id, markdown: md(`Riservata ${run}`, ["Sede: Bari"]) });
    const it = await upsertCuratorItem(sql!, v.id, "review", `rev-${run}`, "Riservata", null, { pageId: p.page.id }, 1);
    await sql!`update curator_items set page_id = ${p.page.id} where id = ${it.id}`;
    const state = async () => [(await cur.call("GET", `/api/curator?vault=${v.id}`)).json().length, (await cur.call("GET", "/api/curator/counts")).json().byVault[v.id] ?? 0];
    expect(await state()).toEqual([1, 1]);
    await sql!`update principals set clearance = 1 where name like ${`h${run}-%`}`;
    await sql!`update pages set classification = 2 where id = ${p.page.id}`;
    expect(await state()).toEqual([0, 0]);
  });

  db()("an item keeps the level of what it shows: without a page, and after its page is gone", async () => {
    const v = await vaults!.create({ kind: "space", slug: `hcl-${run}`, name: "CL" });
    const cur = await user("member", [[v.id, "curate"]]);
    await sql!`update principals set clearance = 1 where id = (select principal_id from vault_grants where vault_id = ${v.id})`;
    const mass = await upsertCuratorItem(sql!, v.id, "mass_change", `mass-${run}`, "Rimozione", null, { action: "remove", subjects: ["titolo riservato"], total: 9 }, 2);
    const p = await pages!.upsert({ vaultId: v.id, markdown: md(`Segreta ${run}`, ["Sede: Bari"]).replace("---\n#", "classification: segreto\n---\n#") });
    const low = await upsertCuratorItem(sql!, v.id, "low_confidence", `low-${run}`, "Segreta", null, { title: p.page.title, value: "Bari" }, p.page.classification);
    await sql!`update curator_items set page_id = ${p.page.id} where id = ${low.id}`;
    await pages!.delete(p.page.id);
    expect((await cur.call("GET", `/api/curator?vault=${v.id}`)).json()).toEqual([]);
    expect((await cur.call("GET", "/api/curator/counts")).json().total).toBe(0);
    for (const i of [mass, low]) expect((await cur.call("POST", `/api/curator/${i.id}/dismiss`, {})).statusCode).toBe(404);
  });
});
