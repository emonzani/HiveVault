// Pinned questions, answered again by the night when their sources change.
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { AuthService } from "@cb/auth";
import { PageStore, SearchEngine, VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { MockEndpoint, ModelDispatcher, MOCK_EMBED_MODEL } from "@cb/models";
import { ulid } from "@cb/shared";
import { TaskEngine } from "@cb/tasks";
import { changedAnswers, PinnedQuestions, splitAnswer } from "../src/pinned.ts";

const DIMS = 16;
const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const auth = sql ? new AuthService(sql, { masterKey: randomBytes(32), webauthn: { rpId: "localhost", rpName: "x", origins: ["http://localhost"] } }) : undefined;
const vaults = sql ? new VaultStore(sql, DIMS) : undefined;
const pages = sql ? new PageStore(sql, { minTokens: 1 }) : undefined;
const calls = { chat: 0, embed: 0 };
const prompts: string[] = [];
let script: (user: string) => string = () => "NON SO.";
const dispatcher = new ModelDispatcher({ expected: { embed: { model: MOCK_EMBED_MODEL, dimensions: DIMS } } });
await dispatcher.addEndpoint(new MockEndpoint({ kind: "embed", dimensions: DIMS }));
await dispatcher.addEndpoint(new MockEndpoint({ kind: "rerank" }));
await dispatcher.addEndpoint(
  new MockEndpoint({
    kind: "chat",
    id: "pinned",
    script: (req) => {
      calls.chat++;
      const user = String(req.messages[1]!.content);
      prompts.push(user);
      return { content: script(user), usage: { promptTokens: 100, completionTokens: 10 } };
    },
  }),
);
const requests = () => dispatcher.snapshot().endpoints.reduce((n, e) => n + e.requests, 0);
const search = sql ? new SearchEngine(sql, dispatcher, { dims: DIMS, embedModel: MOCK_EMBED_MODEL }) : undefined;
const make = (o: Partial<ConstructorParameters<typeof PinnedQuestions>[0]> = {}) =>
  new PinnedQuestions({
    sql: sql!,
    search: search!,
    dispatcher,
    readerOf: (id) => auth!.access.readerOf(id),
    night: () => ({ window: "00:00-00:00", minutes: 60, tokens: 1e6, useModel: true }),
    names: { answer: `pinned-answer-${run}`, night: `pinned-night-${run}` },
    ...o,
  });
afterAll(async () => {
  await auth?.stop();
  dispatcher.stop();
  await sql?.end();
});
const db = () => (sql ? it : it.skip);
const page = (title: string, body: string, classification = "interno") => `---\ntitle: ${title}\nclassification: ${classification}\n---\n# ${title}\n\n${body}\n`;

let n = 0;
async function setup(clearance = 2) {
  const k = `${run}-${++n}`;
  const v = await vaults!.create({ kind: "space", slug: `pin-${k}`, name: `Fissate ${k}` });
  const u = await auth!.principals.createUser({ username: `pin-${k}`, displayName: "Anna", role: "member", clearance });
  await auth!.access.grant(u.id, v.id, "read", null);
  const reader = async () => (await auth!.access.readerOf(u.id))!;
  return { v, u, reader };
}
/** The mock model: one sentence for each page or document it received. */
const quoteAll = (user: string) => [...user.matchAll(/<(?:pagina|fonte) id="([^"]+)"[^>]*>([\s\S]*?)<\/(?:pagina|fonte)>/g)].map((m) => `${m[2]!.trim().split("\n").filter((l) => l && !/^[#>]/.test(l)).at(-1)} ^[${m[1]}]`).join("\n");

describe("sentences of an answer", () => {
  it("gives each sentence its citations, also after the full stop, and keeps abbreviations whole", () => {
    expect(splitAnswer("<think>boh</think>- Il cliente è **Alfa S.p.A. Roma** ^[pag_1]. Il rinnovo è il 3.5.2027. ^[pag_2] ^[src_1#c3]\nSenza fonte. Vale l'art. 5 ^[pag_1].")).toEqual([
      { text: "Il cliente è Alfa S.p.A. Roma.", cites: ["pag_1"] },
      { text: "Il rinnovo è il 3.5.2027.", cites: ["pag_2", "src_1#c3"] },
      { text: "Senza fonte.", cites: [] },
      { text: "Vale l'art. 5.", cites: ["pag_1"] },
    ]);
  });
});

describe("pinned questions", () => {
  db()("stores only sentences with a valid citation, from what the person reads", async () => {
    const { v, u, reader } = await setup(1);
    const other = await vaults!.create({ kind: "space", slug: `pin-alt-${run}`, name: "Altro" });
    const { page: p } = await pages!.upsert({ vaultId: v.id, markdown: page(`Zefiro ${run}`, `Il cliente Zefiro ${run} ha 120 postazioni.`) });
    await pages!.upsert({ vaultId: v.id, markdown: page(`Zefiro margini ${run}`, `Zefiro ${run}: margine SEGRETISSIMO.`, "riservato") });
    await pages!.upsert({ vaultId: other.id, markdown: page(`Zefiro fuori ${run}`, `Zefiro ${run}: FUORI.`) });
    script = () => `Zefiro ha 120 postazioni ^[${p.id}]. Ha anche una sede a Roma. Paga tardi ^[pag_inventata].`;
    const pinned = make();
    await expect(pinned.pin(await reader(), "postazioni?", [other.id])).rejects.toThrow("Vault non trovato");
    const id = await pinned.pin(await reader(), `Zefiro ${run}`);
    expect((await pinned.list(await reader()))[0]).toMatchObject({ id, status: "waiting", sentences: [] });
    expect((await pinned.refresh(id)).result).toBe("answered");
    expect(prompts.at(-1)).toContain("120 postazioni");
    expect(prompts.at(-1)).not.toMatch(/SEGRETISSIMO|FUORI/);
    const [a] = await pinned.list(await reader());
    expect(a!.sentences).toEqual([{ text: "Zefiro ha 120 postazioni.", state: "current", cites: [{ id: p.id, kind: "page", part: null, title: `Zefiro ${run}` }] }]);
    // another person neither sees nor removes it
    const b = await setup();
    expect(await pinned.list(await b.reader())).toEqual([]);
    expect(await pinned.unpin(b.u.id, id)).toBe(false);
    expect(await pinned.unpin(u.id, id)).toBe(true);
  });

  db()("never uses personal content, not even of the person who asks", async () => {
    const { u, reader } = await setup();
    const cell = await vaults!.create({ kind: "cell", slug: `pin-cella-${run}`, name: "Cella", owner: `user:${u.id}` });
    await pages!.upsert({ vaultId: cell.id, markdown: page(`Ostro ${run}`, `Ostro ${run}: diario PRIVATISSIMO.`, "personale") });
    script = quoteAll;
    const pinned = make();
    const id = await pinned.pin(await reader(), `Ostro ${run}`);
    expect((await pinned.refresh(id)).result).toBe("unknown");
    expect(prompts.join("\n")).not.toContain("PRIVATISSIMO");
  });

  db()("calls no model while the sources are the same, and answers again when they change", async () => {
    const { v, u, reader } = await setup();
    script = quoteAll;
    const one = await pages!.upsert({ vaultId: v.id, markdown: page(`Grecale ${run}`, `Grecale ${run} ha 10 sedi.`) });
    const pinned = make();
    const id = await pinned.pin(await reader(), `Grecale ${run}`, [v.id]);
    await pinned.refresh(id);
    // a source written in the moment of the answer is looked at once more
    await new Promise((r) => setTimeout(r, 20));
    await pinned.refresh(id);
    await pages!.upsert({ vaultId: v.id, markdown: page("Altro argomento", "Niente a che vedere.") });
    let before = requests();
    expect(await pinned.refresh(id)).toEqual({ result: "same", tokens: 0 });
    expect(requests()).toBe(before);
    expect((await pinned.list(await reader()))[0]!.changedAt).toBeNull();

    // the cited page changed: the old sentence is marked until the night answers again
    await pages!.upsert({ id: one.page.id, vaultId: v.id, markdown: page(`Grecale ${run}`, `Grecale ${run} ha 12 sedi.`) });
    expect((await pinned.list(await reader()))[0]!.sentences[0]).toMatchObject({ text: `Grecale ${run} ha 10 sedi.`, state: "changed" });
    const since = new Date(Date.now() - 1000);
    expect((await pinned.refresh(id)).result).toBe("answered");
    const now = (await pinned.list(await reader()))[0]!;
    expect(now.sentences[0]).toMatchObject({ text: `Grecale ${run} ha 12 sedi.`, state: "current" });
    expect(now.changedAt).not.toBeNull();
    expect(await changedAnswers(sql!, await reader(), since, 1)).toEqual({ shown: [`Grecale ${run}`], hidden: 0 });

    // a new document about the same subject
    await pages!.upsert({ vaultId: v.id, markdown: page(`Verbale ${run}`, `Riunione con Grecale ${run}: apre una sede a Bari.`, "riservato") });
    before = calls.chat;
    await pinned.refresh(id);
    expect(calls.chat).toBe(before + 1);
    expect((await pinned.list(await reader()))[0]!.sentences.map((s) => s.text).join(" ")).toContain("Bari");
    // it now rests on a confidential page: the email only counts it
    expect(await changedAnswers(sql!, await reader(), since, 1)).toEqual({ shown: [], hidden: 1 });
    expect((await auth!.access.readerOf(u.id))!.clearance).toBe(2);
  });

  db()("checks the sources at every read: withdrawn, raised, vault no longer granted", async () => {
    const { v, u, reader } = await setup(1);
    const mk = async (name: string) => {
      script = (user) => quoteAll(user).split("\n").filter((l) => l.startsWith(name)).join("\n");
      const { page: p } = await pages!.upsert({ vaultId: v.id, markdown: page(`${name} ${run}`, `${name} ${run} vale molto.`) });
      const id = await pinned.pin(await reader(), `${name} ${run}`);
      await pinned.refresh(id);
      return { p, id };
    };
    const pinned = make();
    const raised = await mk("Ponente");
    const deleted = await mk("Levante");
    const kept = await mk("Libeccio");
    await sql!`update pages set classification = 2 where id = ${raised.p.id}`;
    await pages!.delete(deleted.p.id);
    const get = async () => Object.fromEntries((await pinned.list(await reader())).map((x) => [x.id, x.sentences]));
    let s = await get();
    const gone = [{ text: null, state: "withdrawn", cites: [] }];
    expect(s[raised.id]).toEqual(gone);
    expect(s[deleted.id]).toEqual(gone);
    expect(s[kept.id]![0]!.state).toBe("current");
    // the text of a deleted page does not stay in the database either
    expect((await sql!`select text from pinned_sentences where question_id = ${deleted.id}`)[0]!.text).toBe("");
    await auth!.access.revoke(u.id, v.id);
    s = await get();
    expect(s[kept.id]).toEqual(gone);
  });

  db()("limits the questions of a person, also with requests at the same time", async () => {
    const { reader } = await setup();
    const pinned = make({ max: 2 });
    const r = await reader();
    const out = await Promise.allSettled([1, 2, 3, 4].map((i) => pinned.pin(r, `domanda ${i}`)));
    expect(out.filter((x) => x.status === "fulfilled")).toHaveLength(2);
    expect(String((out.find((x) => x.status === "rejected") as PromiseRejectedResult).reason)).toContain("al massimo 2");
  });

  db()("the tasks answer a new question soon, and stop at the budget of the night", async () => {
    await sql!`delete from pinned_questions`;
    const { v, reader } = await setup();
    script = quoteAll;
    for (const w of ["Maestrale", "Scirocco"]) await pages!.upsert({ vaultId: v.id, markdown: page(`${w} ${run}`, `${w} ${run} soffia forte.`) });
    // a day no other test has a nightly cycle on
    const pinned = make({ now: () => new Date(2031, 2, 4, 13), night: () => ({ window: "00:00-00:00", minutes: 60, tokens: 0, useModel: true }) });
    const engine = new TaskEngine(sql!, { pollMs: 50 }).register(pinned.answerTask, pinned.nightTask);
    const status = async () => (await pinned.list(await reader())).map((x) => x.status).sort();
    const first = await pinned.pin(await reader(), `Maestrale ${run}`);
    await engine.start();
    try {
      await expect.poll(status, { timeout: 15_000 }).toEqual(["answered"]);
      // as if their first answer had not run: only the night can answer
      await sql!`update pinned_questions set status = 'waiting', fingerprint = null, checked_at = null where id = ${first}`;
      await sql!`insert into pinned_questions (id, principal_id, question) select 'pin_z' || id, principal_id, ${`Scirocco ${run}`} from pinned_questions where id = ${first}`;
      const t = await engine.submit(pinned.nightTask, {}, { requestId: `pinned-night-${run}` });
      await expect.poll(async () => (await engine.get(t.id))!.status, { timeout: 15_000 }).toBe("sleeping");
      // the first one used the tokens of the night, the other comes first the next one
      expect(await status()).toEqual(["answered", "waiting"]);
    } finally {
      await engine.stop();
    }
  });
});
