import { describe, expect, it } from "vitest";
import { advisories, evaluate } from "../deps-audit.ts";

const report = {
  vulnerabilities: {
    glob: { name: "glob", effects: ["archiver-utils", "rimraf"], via: [{ name: "glob", title: "Ignore bypass", url: "https://github.com/advisories/GHSA-c6wh-w8c3-cv3g", severity: "moderate" as const }] },
    "archiver-utils": { name: "archiver-utils", effects: ["archiver"], via: ["glob"] },
    archiver: { name: "archiver", effects: ["exceljs"], via: ["archiver-utils"] },
    exceljs: { name: "exceljs", effects: [], via: ["archiver"] },
    rimraf: { name: "rimraf", effects: [], via: ["glob"] },
    ws: { name: "ws", effects: [], via: [{ name: "ws", title: "DoS", url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc", severity: "high" as const }] },
    debug: { name: "debug", effects: [], via: [{ name: "debug", title: "ReDoS", url: "https://github.com/advisories/GHSA-dddd-eeee-ffff", severity: "low" as const }] },
  },
};

describe("dependency check", () => {
  it("lists every advisory once, with the packages that pull it in", () => {
    const a = advisories(report);
    expect(a.map((x) => x.id)).toEqual(["GHSA-AAAA-BBBB-CCCC", "GHSA-C6WH-W8C3-CV3G", "GHSA-DDDD-EEEE-FFFF"]);
    expect(a[1]!.via).toEqual(["archiver", "archiver-utils", "exceljs", "rimraf"]);
  });

  it("fails on an advisory not accepted, passes an accepted one, lists the low ones", () => {
    const r = evaluate(report, { accepted: [{ id: "GHSA-c6wh-w8c3-cv3g", package: "glob", reason: "not reachable", until: "2027-03-05" }] }, "2026-12-05");
    expect(r.failing.map((x) => x.package)).toEqual(["ws"]);
    expect(r.accepted.map((x) => x.package)).toEqual(["glob"]);
    expect(r.below.map((x) => x.package)).toEqual(["debug"]);
    expect(r.ok).toBe(false);
  });

  it("an expired acceptance fails again; an acceptance with no advisory is reported for removal", () => {
    const r = evaluate(report, {
      minSeverity: "critical",
      accepted: [
        { id: "GHSA-c6wh-w8c3-cv3g", package: "glob", reason: "x", until: "2026-12-04" },
        { id: "GHSA-zzzz-zzzz-zzzz", package: "old", reason: "x", until: "2027-01-01" },
      ],
    }, "2026-12-05");
    expect(r.failing).toEqual([]);
    expect(r.expired).toEqual([]); // glob is below "critical"
    expect(r.unused.map((x) => x.package)).toEqual(["glob", "old"]);
    const r2 = evaluate(report, { accepted: [{ id: "GHSA-C6WH-W8C3-CV3G", package: "glob", reason: "x", until: "2026-12-04" }, { id: "GHSA-AAAA-BBBB-CCCC", package: "ws", reason: "x", until: "2026-12-05" }] }, "2026-12-05");
    expect(r2.expired.map((x) => x.package)).toEqual(["glob"]);
    expect(r2.accepted.map((x) => x.package)).toEqual(["ws"]); // the last day still holds
    expect(r2.ok).toBe(false);
  });
});

describe("npm audit without the registry", () => {
  it("is an error, not a report with nothing in it", () => {
    expect(() => advisories({ message: "request to registry failed" } as never)).toThrow(/no report/);
  });
});
