/**
 * Trend of the nightly eval: one JSON line per run in a file that stays on the runner, and a
 * Markdown table of the last runs with the change from the previous one.
 */
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export interface TrendRow {
  at: string;
  run: string;
  commit: string | null;
  questions: number;
  recall5: number;
  hit1: number;
  mrr: number;
  avgTokens: number;
  p50Ms: number;
  /** null: no brain_ask questions in this run. */
  askCorrect: number | null;
  citePrecision: number | null;
  /** Walk test: share of questions answered from brain_overview plus at most two calls. null or absent: not run. */
  walkCorrect?: number | null;
  canaryLeaks: number;
  aboveInterno: number;
  models: string[];
}

/** Values that fall by more than `tolerance` (absolute) from the previous run. */
export function regressions(prev: TrendRow | undefined, cur: TrendRow, tolerance = 0.02): string[] {
  if (!prev) return [];
  const out: string[] = [];
  for (const k of ["recall5", "hit1", "mrr", "askCorrect", "citePrecision", "walkCorrect"] as const) {
    const a = prev[k];
    const b = cur[k];
    if (a !== null && a !== undefined && b !== null && b !== undefined && a - b > tolerance) out.push(`${k} ${a.toFixed(3)} → ${b.toFixed(3)}`);
  }
  return out;
}

export async function readTrend(file: string): Promise<TrendRow[]> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as TrendRow];
      } catch {
        return [];
      }
    });
}

export async function appendTrend(file: string, row: TrendRow): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(row)}\n`);
}

const f3 = (v: number | null | undefined) => (v === null || v === undefined ? "–" : v.toFixed(3));
const delta = (a: number | null | undefined, b: number | null | undefined) => (a === null || a === undefined || b === null || b === undefined ? "" : ` (${b - a >= 0 ? "+" : ""}${(b - a).toFixed(3)})`);

export function renderTrend(rows: TrendRow[], last = 30): string {
  const shown = rows.slice(-last);
  const lines = [
    `# Eval notturno — andamento`,
    ``,
    `Ultime ${shown.length} esecuzioni su ${rows.length}. Tra parentesi la differenza dall'esecuzione precedente.`,
    ``,
    `| Data | Commit | recall@5 | hit@1 | MRR | Risposte corrette | Precisione citazioni | Walk test | Token medi | Latenza p50 | Canarini | Sopra interno |`,
    `|---|---|---|---|---|---|---|---|---|---|---|---|`,
  ];
  shown.forEach((r, i) => {
    const p = i > 0 ? shown[i - 1] : rows[rows.length - shown.length - 1];
    lines.push(
      `| ${r.at.slice(0, 16).replace("T", " ")} | ${r.commit?.slice(0, 8) ?? "–"} | ${f3(r.recall5)}${delta(p?.recall5, r.recall5)} | ${f3(r.hit1)}${delta(p?.hit1, r.hit1)} | ${f3(r.mrr)} | ${f3(r.askCorrect)}${delta(p?.askCorrect, r.askCorrect)} | ${f3(r.citePrecision)} | ${f3(r.walkCorrect)}${delta(p?.walkCorrect, r.walkCorrect)} | ${r.avgTokens.toFixed(0)} | ${r.p50Ms} ms | ${r.canaryLeaks} | ${r.aboveInterno} |`,
    );
  });
  return `${lines.join("\n")}\n`;
}

/** Appends the row and rewrites the Markdown table next to the file (`<name>.md`). */
export async function recordTrend(file: string, row: TrendRow): Promise<{ regressions: string[]; report: string }> {
  const before = await readTrend(file);
  await appendTrend(file, row);
  const report = file.replace(/\.jsonl$/, "") + ".md";
  await writeFile(report, renderTrend([...before, row]));
  return { regressions: regressions(before.at(-1), row), report };
}
