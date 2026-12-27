/**
 * Dependency check: `npm audit` against the accepted advisories in `audit-allow.json`.
 *
 *   npm run deps:audit              report; exit 1 on an advisory that is not accepted,
 *                                   or on an acceptance that has expired
 *   npm run deps:audit -- --json    the same result as JSON (for CI artifacts)
 *
 * An accepted advisory needs a reason (why the vulnerable code is not reachable here) and a date
 * until which it holds: after that date the check fails again and somebody looks at it once more.
 * Advisories below `minSeverity` (default "moderate") are only listed.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type Severity = "info" | "low" | "moderate" | "high" | "critical";
const ORDER: Severity[] = ["info", "low", "moderate", "high", "critical"];

export interface Acceptance {
  /** GHSA id, e.g. GHSA-c6wh-w8c3-cv3g. */
  id: string;
  package: string;
  reason: string;
  /** YYYY-MM-DD: the acceptance holds up to and including this day. */
  until: string;
}

export interface AllowFile {
  minSeverity?: Severity;
  accepted: Acceptance[];
}

export interface Advisory {
  id: string;
  package: string;
  severity: Severity;
  title: string;
  url: string;
  /** Installed packages that pull it in. */
  via: string[];
}

export interface AuditResult {
  failing: Advisory[];
  accepted: (Advisory & { until: string; reason: string })[];
  expired: (Advisory & { until: string; reason: string })[];
  below: Advisory[];
  /** Acceptances that match no advisory any more: remove them. */
  unused: Acceptance[];
  ok: boolean;
}

interface NpmAudit {
  vulnerabilities?: Record<string, { name: string; effects?: string[]; via: (string | { name: string; title: string; url: string; severity: Severity })[] }>;
}

const ghsa = (url: string) => /GHSA-[\w-]+/i.exec(url)?.[0]?.toUpperCase() ?? url;

/** The advisories of an `npm audit --json` report, one per id and package. */
export function advisories(report: NpmAudit): Advisory[] {
  const out = new Map<string, Advisory>();
  // without the registry npm prints {"message", "error"}: no report is not "nothing found"
  if (!report.vulnerabilities) throw new Error(`npm audit gave no report: ${(report as { message?: string }).message ?? "unknown error"}`);
  const vulns = report.vulnerabilities;
  for (const v of Object.values(vulns)) {
    for (const x of v.via) {
      if (typeof x === "string") continue;
      const key = `${ghsa(x.url)}|${x.name}`;
      const a = out.get(key) ?? { id: ghsa(x.url), package: x.name, severity: x.severity, title: x.title, url: x.url, via: [] };
      out.set(key, a);
    }
  }
  // the packages that pull in a vulnerable one: walk "effects" upwards from it
  for (const a of out.values()) {
    const seen = new Set<string>();
    const todo = [...(vulns[a.package]?.effects ?? [])];
    while (todo.length) {
      const n = todo.pop()!;
      if (seen.has(n)) continue;
      seen.add(n);
      todo.push(...(vulns[n]?.effects ?? []));
    }
    a.via = [...seen].sort();
  }
  return [...out.values()].sort((a, b) => ORDER.indexOf(b.severity) - ORDER.indexOf(a.severity) || a.id.localeCompare(b.id));
}

export function evaluate(report: NpmAudit, allow: AllowFile, today = new Date().toISOString().slice(0, 10)): AuditResult {
  const min = ORDER.indexOf(allow.minSeverity ?? "moderate");
  const r: AuditResult = { failing: [], accepted: [], expired: [], below: [], unused: [], ok: true };
  const used = new Set<Acceptance>();
  for (const a of advisories(report)) {
    if (ORDER.indexOf(a.severity) < min) {
      r.below.push(a);
      continue;
    }
    const acc = allow.accepted.find((x) => x.id.toUpperCase() === a.id && x.package === a.package);
    if (!acc) r.failing.push(a);
    else {
      used.add(acc);
      (acc.until >= today ? r.accepted : r.expired).push({ ...a, until: acc.until, reason: acc.reason });
    }
  }
  r.unused = allow.accepted.filter((x) => !used.has(x));
  r.ok = !r.failing.length && !r.expired.length;
  return r;
}

export function format(r: AuditResult): string {
  const line = (a: Advisory) => `  - ${a.severity.padEnd(8)} ${a.id} ${a.package}: ${a.title}${a.via.length ? ` (via ${a.via.join(", ")})` : ""}`;
  const parts: string[] = [];
  if (r.failing.length) parts.push("Not accepted:", ...r.failing.map(line));
  if (r.expired.length) parts.push("Acceptance expired:", ...r.expired.map((a) => `${line(a)} [until ${a.until}]`));
  if (r.accepted.length) parts.push("Accepted:", ...r.accepted.map((a) => `${line(a)} [until ${a.until}: ${a.reason}]`));
  if (r.below.length) parts.push("Below the threshold:", ...r.below.map(line));
  if (r.unused.length) parts.push("Acceptances to remove (no such advisory now):", ...r.unused.map((x) => `  - ${x.id} ${x.package}`));
  parts.push(r.ok ? "Dependency check: ok." : "Dependency check: FAILED.");
  return parts.join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  let raw: string;
  try {
    raw = execSync("npm audit --json", { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 ** 2, stdio: ["ignore", "pipe", "ignore"] });
  } catch (e) {
    // npm audit exits 1 when it finds something: the report is still on stdout
    raw = String((e as { stdout?: string }).stdout ?? "");
    if (!raw.trim()) throw e;
  }
  const allow = JSON.parse(readFileSync(new URL("../audit-allow.json", import.meta.url), "utf8")) as AllowFile;
  const r = evaluate(JSON.parse(raw) as NpmAudit, allow);
  console.log(process.argv.includes("--json") ? JSON.stringify(r, null, 2) : format(r));
  process.exitCode = r.ok ? 0 : 1;
}
