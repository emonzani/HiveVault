import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readTrend, recordTrend, regressions, type TrendRow } from "../../bench/phase6/trend.ts";

const row = (o: Partial<TrendRow>): TrendRow => ({
  at: "2026-12-05T02:00:00.000Z",
  run: "r",
  commit: "0a1ee755d33f",
  questions: 120,
  recall5: 0.97,
  hit1: 0.8,
  mrr: 0.86,
  avgTokens: 900,
  p50Ms: 400,
  askCorrect: 0.9,
  citePrecision: 0.95,
  canaryLeaks: 0,
  aboveInterno: 0,
  models: ["remote-embed-0"],
  ...o,
});
const dir = await mkdtemp(path.join(tmpdir(), "cb-trend-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

describe("eval trend", () => {
  it("reports falls beyond the tolerance only", () => {
    expect(regressions(undefined, row({}))).toEqual([]);
    expect(regressions(row({}), row({ recall5: 0.96, hit1: 0.7, askCorrect: null }))).toEqual(["hit1 0.800 → 0.700"]);
    // walk test: rows written before it existed have no value, which is not a fall
    expect(regressions(row({}), row({ walkCorrect: 0.5 }))).toEqual([]);
    expect(regressions(row({ walkCorrect: 0.8 }), row({ walkCorrect: 0.6 }))).toEqual(["walkCorrect 0.800 → 0.600"]);
  });

  it("appends runs and renders the table with the change", async () => {
    const file = path.join(dir, "eval", "trend.jsonl");
    expect((await recordTrend(file, row({ run: "a" }))).regressions).toEqual([]);
    const second = await recordTrend(file, row({ run: "b", at: "2026-12-06T02:00:00.000Z", recall5: 0.9 }));
    expect(second.regressions).toEqual(["recall5 0.970 → 0.900"]);
    expect((await readTrend(file)).map((r) => r.run)).toEqual(["a", "b"]);
    const md = await readFile(second.report, "utf8");
    expect(second.report).toBe(path.join(dir, "eval", "trend.md"));
    expect(md).toContain("| 2026-12-06 02:00 | 0a1ee755 | 0.900 (-0.070) |");
  });
});
