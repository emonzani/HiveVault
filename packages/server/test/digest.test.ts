import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { AuthService, base32Decode, totp } from "@cb/auth";
import { PageStore, SearchEngine, VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { ulid } from "@cb/shared";
import { TaskEngine } from "@cb/tasks";
import { buildApp } from "../src/app.ts";
import { buildDigest, defineDigestTask, nextSendTime, renderDigest, weekKey, type Mailer } from "../src/digest.ts";

const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const auth = sql ? new AuthService(sql, { masterKey: randomBytes(32), webauthn: { rpId: "localhost", rpName: "x", origins: ["http://localhost"] } }) : undefined;
const vaults = sql ? new VaultStore(sql, 16) : undefined;
const pages = sql ? new PageStore(sql, { minTokens: 1 }) : undefined;
afterAll(async () => {
  await auth?.stop();
  await sql?.end();
});
const db = () => (sql ? it : it.skip);
const page = (title: string, classification: string) => `---\ntitle: ${title}\nclassification: ${classification}\n---\n# ${title}\n\nTesto di ${title}.\n`;

describe("digest timing", () => {
  it("keys a week by its Monday and finds the next sending hour", () => {
    expect(weekKey(new Date(2026, 11, 5, 10))).toBe("2026-11-30"); // Saturday 5 December
    expect(weekKey(new Date(2026, 10, 30, 0, 1))).toBe("2026-11-30");
    // Monday 08:00: from Saturday, the coming Monday; from Monday 08:00 itself, the next one
    expect(nextSendTime(new Date(2026, 11, 5, 10), 1, 8)).toEqual(new Date(2026, 11, 7, 8));
    expect(nextSendTime(new Date(2026, 11, 7, 8), 1, 8)).toEqual(new Date(2026, 11, 14, 8));
    expect(nextSendTime(new Date(2026, 11, 7, 7, 59), 1, 8)).toEqual(new Date(2026, 11, 7, 8));
  });

  it("writes plain text: titles grouped by vault with links, the hidden pages only counted", () => {
    const m = renderDigest(
      { pages: [{ id: "pag_1", title: "Acme <b>S.p.A.</b>", vault: "Commerciale", updatedAt: new Date(), created: true }], hidden: 2, more: 0 },
      { name: "Anna", publicUrl: "https://brain.azienda.lan", since: new Date(2026, 10, 30) },
    );
    expect(m.subject).toBe("Memoria aziendale: 3 pagine cambiate questa settimana");
    expect(m.text).toContain("Commerciale\n- nuova: Acme <b>S.p.A.</b>\n  https://brain.azienda.lan/#/p/pag_1");
    expect(m.text).toContain("2 pagine riservate cambiate: i titoli non sono nell'email.");
    expect(m.text).toContain("https://brain.azienda.lan/#/account");
  });
});

describe("weekly digest", () => {
  db()("lists the changed pages a person may read, titles up to interno only; sends once a week", async () => {
    const v = await vaults!.create({ kind: "cell", slug: `dg-${run}`, name: `Digest ${run}` });
    const other = await vaults!.create({ kind: "cell", slug: `dg2-${run}`, name: "Altro" });
    const anna = await auth!.principals.createUser({ username: `anna-${run}`, displayName: "Anna", role: "member", clearance: 3 });
    await sql!`update principals set email = ${`anna-${run}@azienda.lan`}, digest = 'weekly' where id = ${anna.id}`;
    await auth!.access.grant(anna.id, v.id, "read", null);
    const bruno = await auth!.principals.createUser({ username: `bruno-${run}`, displayName: "Bruno", role: "member", clearance: 3 });
    await sql!`update principals set digest = 'weekly' where id = ${bruno.id}`; // no email: skipped
    await auth!.access.grant(bruno.id, v.id, "read", null);

    const since = new Date(Date.now() - 60_000);
    await pages!.upsert({ vaultId: v.id, markdown: page(`Listino ${run}`, "pubblico") });
    await pages!.upsert({ vaultId: v.id, markdown: page(`Offerta ${run}`, "interno") });
    await pages!.upsert({ vaultId: v.id, markdown: page(`Stipendi ${run}`, "riservato") });
    await pages!.upsert({ vaultId: other.id, markdown: page(`Fuori ${run}`, "pubblico") });

    const reader = (await auth!.access.readerOf(anna.id))!;
    const d = await buildDigest(sql!, reader, since);
    expect(d.pages.map((p) => p.title).sort()).toEqual([`Listino ${run}`, `Offerta ${run}`]);
    expect(d.hidden).toBe(1);

    // the task, in the sending hour of the week
    const sent: { to: string; subject: string; text: string }[] = [];
    const mailer: Mailer = { send: async (m) => void sent.push(m) };
    let now = nextSendTime(new Date(), 1, 8);
    now = new Date(now.getTime() + 60_000);
    const task = defineDigestTask({ sql: sql!, readerOf: (id) => auth!.access.readerOf(id), mailer: () => mailer, publicUrl: "https://brain.azienda.lan", day: 1, hour: 8, now: () => now, name: `digest-${run}` });
    const engine = new TaskEngine(sql!, { pollMs: 50 }).register(task);
    await engine.start();
    try {
      const t = await engine.submit(task, {}, { requestId: `digest-${run}` });
      for (let i = 0; i < 200 && !sent.some((m) => m.to.startsWith(`anna-${run}`)); i++) await new Promise((r) => setTimeout(r, 50));
      const mine = sent.filter((m) => m.to === `anna-${run}@azienda.lan`);
      expect(mine).toHaveLength(1);
      expect(mine[0]!.text).toContain(`Offerta ${run}`);
      expect(mine[0]!.text).not.toContain("Stipendi");
      expect(mine[0]!.text).not.toContain("Fuori");
      expect(sent.some((m) => m.to.includes(`bruno-${run}`))).toBe(false);
      // the send is journaled first, digest_sent_at follows in the same phase: wait for it
      let at: Date | null = null;
      for (let i = 0; i < 100 && !at; i++) {
        at = (await sql!<{ at: Date | null }[]>`select digest_sent_at as at from principals where id = ${anna.id}`)[0]!.at;
        if (!at) await new Promise((r) => setTimeout(r, 50));
      }
      expect(at).not.toBeNull();
      // the same week again: no second email
      await sql!`update tasks set run_after = now() where id = ${t.id}`;
      await new Promise((r) => setTimeout(r, 600));
      expect(sent.filter((m) => m.to === `anna-${run}@azienda.lan`)).toHaveLength(1);
    } finally {
      await engine.stop();
    }
  });

  db()("a person turns the digest on only with an SMTP server and an email address", async () => {
    const app = await buildApp({ sql: sql!, auth: auth!, vaults: vaults!, search: new SearchEngine(sql!, undefined, { dims: 16, embedModel: "m" }), secureCookies: false, loginRateLimitPerMin: 10_000, digestAvailable: true });
    try {
      const p = await auth!.principals.createUser({ username: `carla-${run}`, displayName: "Carla", role: "member", clearance: 1 });
      const { code } = await auth!.totp.createEnrollment(p.id, null);
      const st = await auth!.totp.startEnrollment(code);
      const r = await auth!.enrollConfirm(code, totp(base32Decode(st.secretBase32)));
      const h = { cookie: `cb_session=${r.session.token}`, "x-cb-csrf": r.session.csrf };
      expect((await app.inject({ method: "GET", url: "/api/me/digest", headers: h })).json()).toMatchObject({ available: true, digest: "off", email: null });
      expect((await app.inject({ method: "PUT", url: "/api/me/digest", headers: h, payload: { digest: "weekly" } })).statusCode).toBe(400);
      await sql!`update principals set email = ${`carla-${run}@azienda.lan`} where id = ${p.id}`;
      expect((await app.inject({ method: "PUT", url: "/api/me/digest", headers: h, payload: { digest: "weekly" } })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/api/me/digest", headers: h })).json()).toMatchObject({ digest: "weekly", email: `carla-${run}@azienda.lan` });
    } finally {
      await app.close();
    }
  });
});
