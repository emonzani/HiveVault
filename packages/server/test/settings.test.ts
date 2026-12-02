import { afterAll, describe, expect, it } from "vitest";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { Settings, type SettingsShape } from "../src/ops/settings.ts";

const sql: Sql | undefined = await setupTestDb();
const db = () => (sql ? it : it.skip);
afterAll(async () => {
  await sql?.end();
});

const defaults = (): SettingsShape => ({
  dream: { window: "22:00-06:00", minutes: 120, tokens: 1000, compilePerNight: 5, useModel: false },
  notice: { text: "" },
  defaults: { classification: 1 },
  privacy: { readRetentionDays: 30, emailIngest: true },
  "models.local": { threads: 4, schedule: "always", offHours: "19:00-07:00" },
  "models.remote": [],
  "models.overrides": {},
});

describe("Settings", () => {
  it("keeps the newest values when an older reload answers last", async () => {
    // a fake client: the first select answers late with old values, the second at once
    const answers = [
      { delay: 80, rows: [{ key: "notice", value: { text: "vecchio" } }] },
      { delay: 0, rows: [{ key: "notice", value: { text: "nuovo" } }] },
    ];
    let i = 0;
    const fake = (() => {
      const a = answers[i++]!;
      return new Promise((r) => setTimeout(() => r(a.rows), a.delay));
    }) as unknown as Sql;
    const s = new Settings(fake, defaults());
    await Promise.all([s.load(), s.load()]);
    expect(s.get("notice").text).toBe("nuovo");
  });

  db()("a change made on one node reaches the other nodes of the cluster", async () => {
    const a = new Settings(sql!, defaults());
    const b = new Settings(sql!, defaults());
    await a.load();
    await b.load();
    const changed: string[] = [];
    b.onChange((key) => changed.push(key));
    await b.watch();
    try {
      const text = `avviso ${Math.random().toString(36).slice(2)}`;
      await a.set("notice", { text }, null);
      for (let i = 0; i < 50 && b.get("notice").text !== text; i++) await new Promise((r) => setTimeout(r, 50));
      expect(b.get("notice").text).toBe(text);
      expect(changed).toContain("notice"); // the models page of node B follows its own keys
    } finally {
      await b.stop();
    }
  });
});
