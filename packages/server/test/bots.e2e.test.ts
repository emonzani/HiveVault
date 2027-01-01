// Mattermost slash command: token, answer only to the linked user, the person's own
// vaults capped at "interno", numbered citations, audit rows with via "mattermost".
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { AuthService, base32Decode, totp } from "@cb/auth";
import { EmbeddingIndexer, PageStore, SearchEngine, VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { MockEndpoint, ModelDispatcher, MOCK_EMBED_MODEL, type ChatRequest } from "@cb/models";
import { ulid } from "@cb/shared";
import { buildApp } from "../src/app.ts";
import { renderAnswer } from "../src/routes/bots.ts";

const DIMS = 16;
const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const dispatcher = new ModelDispatcher({ expected: { embed: { model: MOCK_EMBED_MODEL, dimensions: DIMS } } });
await dispatcher.addEndpoint(new MockEndpoint({ kind: "embed", dimensions: DIMS }));
await dispatcher.addEndpoint(new MockEndpoint({ kind: "rerank" }));
let lastPrompt = "";
await dispatcher.addEndpoint(
  new MockEndpoint({
    kind: "chat",
    id: "scripted",
    script: (req: ChatRequest) => {
      lastPrompt = String(req.messages.at(-1)?.content ?? "");
      const id = /<pagina id="([^"]+)"/.exec(lastPrompt)?.[1] ?? "x";
      return { content: `Il cliente ha 120 postazioni ^[${id}] ^[inventato_1], chiedi a @tutti.`, usage: { promptTokens: 300, completionTokens: 20 } };
    },
  }),
);
const posted: { to: string; text: string }[] = [];
let delivered: () => void = () => {};
// the delivery of an answer can be held, to ask again while the first question is still open
let hold: Promise<void> = Promise.resolve();
const auth = sql ? new AuthService(sql, { masterKey: randomBytes(32), webauthn: { rpId: "localhost", rpName: "x", origins: ["http://localhost"] } }) : undefined;
const vaults = sql ? new VaultStore(sql, DIMS) : undefined;
const pages = sql ? new PageStore(sql, { minTokens: 1 }) : undefined;
const app = sql
  ? await buildApp({
      sql,
      auth: auth!,
      vaults: vaults!,
      search: new SearchEngine(sql, dispatcher, { dims: DIMS, embedModel: MOCK_EMBED_MODEL }),
      secureCookies: false,
      loginRateLimitPerMin: 10_000,
      mcp: { pages: pages!, dispatcher },
      bots: {
        publicUrl: "https://brain.test",
        mattermost: { url: "https://chat.test", tokens: ["tok-a", "tok-b"], botToken: "" },
        deliver: async (to, text) => {
          posted.push({ to, text });
          delivered();
          await hold;
        },
      },
    })
  : undefined;
afterAll(async () => {
  await app?.close();
  await auth?.stop();
  dispatcher.stop();
  await sql?.end();
});
const db = () => (sql ? it : it.skip);
const md = (t: string, cls: string, body: string) => `---\ntitle: ${t}\ntype: entity/company\nclassification: ${cls}\n---\n# ${t}\n\n${body}\n`;
const slash = (f: Record<string, string>) =>
  app!.inject({ method: "POST", url: "/api/bots/mattermost", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(f).toString() });

describe("renderAnswer", () => {
  it("numbers the known citations, drops the others, neutralizes mentions", () => {
    const out = renderAnswer("A ^[p1] e B ^[src_9] e C ^[p1#stato-attuale] ^[x] @canale", ["p1", "src_9", "p1#stato-attuale"], "https://b");
    expect(out).toContain("A [1] e B [2] e C [3] @​canale");
    expect(out).toContain("[1] https://b/#/p/p1");
    expect(out).toContain("[2] https://b/#/sorgente/src_9");
    expect(out).toContain("[3] https://b/#/p/p1/stato-attuale");
    // a section whose name starts with "c" keeps its address; a chunk (c12) has none
    expect(renderAnswer("A ^[p1#contatti]", ["p1#contatti"], "https://b")).toContain("https://b/#/p/p1/contatti");
    expect(renderAnswer("A ^[p1#c12]", ["p1#c12"], "https://b")).not.toContain("/c12");
  });
});

describe("text for the chat", () => {
  it("loads no image and opens no address the model wrote", () => {
    const out = renderAnswer("Vedi ![x](https://evil.test/p.png?d=segreto) e !![y][1] e [qui](//evil.test) o www.evil.test ^[p1]\n\n[1]: http://evil.test/y.png", ["p1"], "https://b");
    expect(out).not.toContain("![");
    expect(out.split("\n[1] https://b")[0]).not.toMatch(/\/\/|www\./);
    expect(out).toContain("[1] https://b/#/p/p1");
  });
});

describe("Mattermost bot", () => {
  db()("answers as the person, up to interno, with a direct message to the linked user", async () => {
    const v = await vaults!.create({ kind: "space", slug: `botv-${run}`, name: "Clienti bot" });
    const acme = await pages!.upsert({ vaultId: v.id, markdown: md(`Acme ${run}`, "interno", `## Stato attuale\n- Postazioni: 120 ^[src_fake#c0]`) });
    await pages!.upsert({ vaultId: v.id, markdown: md(`Riservato ${run}`, "riservato", `Acme ${run} postazioni: margine del 40%.`) });
    await new EmbeddingIndexer(sql!, dispatcher, { model: MOCK_EMBED_MODEL }).run(v.id);
    const person = await auth!.principals.createUser({ username: `bot${run}`, displayName: "Mario", role: "member", clearance: 3 });
    await auth!.access.grant(person.id, v.id, "read", null);
    const { code: enrol } = await auth!.totp.createEnrollment(person.id, null);
    const st = await auth!.totp.startEnrollment(enrol);
    const session = (await auth!.enrollConfirm(enrol, totp(base32Decode(st.secretBase32)))).session;
    const me = (method: "GET" | "POST" | "DELETE", url: string) =>
      app!.inject({ method, url, headers: { cookie: `cb_session=${session.token}`, ...(method !== "GET" ? { "x-cb-csrf": session.csrf } : {}) } });
    const base = { token: "tok-b", user_id: `mm${run}`, user_name: `bot${run}`, response_url: "https://chat.test/hooks/commands/abc" };

    expect((await slash({ ...base, token: "tok-x", text: "ciao" })).statusCode).toBe(401);
    expect((await slash({ ...base, text: "aiuto" })).json().text).toContain("/memoria");
    expect((await slash({ ...base, user_id: "", text: "ciao" })).statusCode).toBe(400);
    // the user name alone is never trusted: a Mattermost user can rename itself
    const unknown = await slash({ ...base, text: "ciao" });
    expect(unknown.json()).toMatchObject({ response_type: "ephemeral" });
    expect(unknown.json().text).toContain("non è collegato");
    expect(posted).toHaveLength(0);

    // link: a code from "My account", sent once from Mattermost
    expect((await me("GET", "/api/me/bots/mattermost")).json().linked).toBeNull();
    const { code } = (await me("POST", "/api/me/bots/mattermost/code")).json() as { code: string };
    expect(code).toMatch(/^[A-Z2-7]{8}$/);
    expect((await slash({ ...base, text: "collega ZZZZZZZZ" })).json().text).toContain("non è valido");
    expect((await slash({ ...base, text: `collega ${code.toLowerCase()}` })).json().text).toContain("Account collegato");
    expect((await slash({ ...base, user_id: "altro", text: `collega ${code}` })).json().text).toContain("non è valido"); // used once
    expect((await me("GET", "/api/me/bots/mattermost")).json().linked).toMatchObject({ name: `bot${run}` });
    // another Mattermost account with the same user name is not the person
    expect((await slash({ ...base, user_id: "impostore", text: "ciao" })).json().text).toContain("non è collegato");

    let release: () => void = () => {};
    hold = new Promise<void>((r) => (release = r));
    const done = new Promise<void>((r) => (delivered = r));
    const r = await slash({ ...base, text: `Quante postazioni ha Acme ${run}?` });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ response_type: "ephemeral", text: "Cerco nella memoria aziendale: la risposta arriva in un messaggio diretto del bot." });
    await done;
    // one question at a time per person: the first answer is still being delivered
    expect((await slash({ ...base, text: "e i referenti?" })).json().text).toContain("ancora rispondendo");
    release();
    await new Promise((res) => setTimeout(res, 50));
    // whoever calls with the id of the person gets nothing: the answer goes to the person
    expect(posted[0]!.to).toBe(base.user_id);
    expect(posted[0]!.text).toContain("120 postazioni [1]");
    expect(posted[0]!.text).toContain(`[1] https://brain.test/#/p/${acme.page.id}`);
    expect(posted[0]!.text).not.toContain("inventato_1");
    expect(posted[0]!.text).toContain("@​tutti");
    // clearance 3, but the bot reads only up to interno
    expect(lastPrompt).not.toContain("margine del 40%");

    await auth!.audit.flush?.();
    await new Promise((res) => setTimeout(res, 1200));
    const audit = await sql!<{ action: string; via: string | null }[]>`
      select action, data->>'via' as via from audit_log where principal_id = ${person.id} order by id`;
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["me.bot.code", "bot.link", "bot.ask"]));
    expect(audit.some((a) => a.via === "mattermost")).toBe(true);

    // unlink: the next question is refused
    expect((await me("DELETE", "/api/me/bots/mattermost")).json().linked).toBeNull();
    expect((await slash({ ...base, text: "ciao" })).json().text).toContain("non è collegato");
  });
});
