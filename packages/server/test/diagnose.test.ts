// The diagnosis of the search is for administrators, under their own rights.
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { AuthService } from "@cb/auth";
import { PageStore, SearchEngine, VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { ulid } from "@cb/shared";
import { buildApp } from "../src/app.ts";

const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const auth = sql ? new AuthService(sql, { masterKey: randomBytes(32), webauthn: { rpId: "localhost", rpName: "x", origins: ["http://localhost"] } }) : undefined;
const vaults = sql ? new VaultStore(sql, 16) : undefined;
const app = sql ? await buildApp({ sql, auth: auth!, vaults: vaults!, search: new SearchEngine(sql, undefined, { dims: 16, embedModel: "m" }), secureCookies: false }) : undefined;
afterAll(async () => {
  await app?.close();
  await auth?.stop();
  await sql?.end();
});

describe("POST /api/admin/search/diagnose", () => {
  (sql ? it : it.skip)("answers administrators only, and hides what they do not read", async () => {
    const v = await vaults!.create({ kind: "space", slug: `diag-${run}`, name: "Diagnosi" });
    const store = new PageStore(sql!, { minTokens: 1 });
    const add = async (title: string, level: string) => (await store.upsert({ vaultId: v.id, markdown: `---\ntitle: ${title}\nclassification: ${level}\n---\nTesto di ${title}.\n` })).page.id;
    const open = await add(`Corrente ${run}`, "interno");
    const secret = await add(`Riservata ${run}`, "segreto");
    const call = async (role: "admin" | "member", target: string) => {
      const u = await auth!.principals.createUser({ username: `diag-${ulid().slice(-8).toLowerCase()}`, displayName: "x", role, clearance: 1 });
      if (role === "member") await auth!.access.grant(u.id, v.id, "read", null);
      const s = await auth!.sessions.create(u.id, "totp", {});
      return app!.inject({
        method: "POST", url: "/api/admin/search/diagnose", payload: { query: `corrente ${run}`, target, as: "app" },
        headers: { cookie: `cb_session=${s.token}; cb_csrf=${s.csrf}`, "x-cb-csrf": s.csrf },
      });
    };
    expect((await call("member", open)).statusCode).toBe(403);
    const ok = await call("admin", open);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ target: { id: open }, outcome: "returned" });
    const [hidden, missing] = [await call("admin", secret), await call("admin", "pag_che_non_esiste")];
    expect(hidden.statusCode).toBe(404);
    expect(hidden.body).toBe(missing.body);
  });
});
