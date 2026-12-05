// Mattermost slash command: token, response_url on the configured server, the person's own
// vaults capped at "interno", numbered citations, audit rows with via "mattermost".
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { AuthService } from "@cb/auth";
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
const posted: { url: string; body: { text: string; response_type: string } }[] = [];
let delivered: () => void = () => {};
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
        mattermost: { url: "https://chat.test", tokens: ["tok-a", "tok-b"] },
        post: async (url, body) => {
          posted.push({ url, body: body as { text: string; response_type: string } });
          delivered();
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
  });
});

describe("Mattermost bot", () => {
  db()("answers as the person, up to interno, through response_url", async () => {
    const v = await vaults!.create({ kind: "space", slug: `botv-${run}`, name: "Clienti bot" });
    const acme = await pages!.upsert({ vaultId: v.id, markdown: md(`Acme ${run}`, "interno", `## Stato attuale\n- Postazioni: 120 ^[src_fake#c0]`) });
    await pages!.upsert({ vaultId: v.id, markdown: md(`Riservato ${run}`, "riservato", `Acme ${run} postazioni: margine del 40%.`) });
    await new EmbeddingIndexer(sql!, dispatcher, { model: MOCK_EMBED_MODEL }).run(v.id);
    const person = await auth!.principals.createUser({ username: `bot${run}`, displayName: "Mario", role: "member", clearance: 3 });
    await auth!.access.grant(person.id, v.id, "read", null);
    const base = { token: "tok-b", user_name: `Bot${run}`, response_url: "https://chat.test/hooks/commands/abc" };

    expect((await slash({ ...base, token: "tok-x", text: "ciao" })).statusCode).toBe(401);
    expect((await slash({ ...base, response_url: "https://evil.test/x", text: "ciao" })).statusCode).toBe(400);
    expect((await slash({ ...base, text: "aiuto" })).json().text).toContain("/memoria");
    const unknown = await slash({ ...base, user_name: "nessuno", text: "ciao" });
    expect(unknown.json()).toMatchObject({ response_type: "ephemeral" });
    expect(unknown.json().text).toContain("non corrisponde");
    expect(posted).toHaveLength(0);

    const done = new Promise<void>((r) => (delivered = r));
    const r = await slash({ ...base, text: `Quante postazioni ha Acme ${run}?` });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ response_type: "ephemeral", text: "Cerco nella memoria aziendale…" });
    await done;
    expect(posted[0]!.url).toBe(base.response_url);
    expect(posted[0]!.body.response_type).toBe("ephemeral");
    expect(posted[0]!.body.text).toContain("120 postazioni [1]");
    expect(posted[0]!.body.text).toContain(`[1] https://brain.test/#/p/${acme.page.id}`);
    expect(posted[0]!.body.text).not.toContain("inventato_1");
    expect(posted[0]!.body.text).toContain("@​tutti");
    // clearance 3, but the bot reads only up to interno
    expect(lastPrompt).not.toContain("margine del 40%");

    await auth!.audit.flush?.();
    await new Promise((res) => setTimeout(res, 1200));
    const audit = await sql!<{ action: string; via: string | null }[]>`
      select action, data->>'via' as via from audit_log where principal_id = ${person.id} order by id`;
    expect(audit.map((a) => a.action)).toContain("bot.ask");
    expect(audit.some((a) => a.via === "mattermost")).toBe(true);
  });
});
