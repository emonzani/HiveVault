/**
 * Text of a page reaches these functions in the server process (dream cycle, compiler,
 * retraction). A regular expression with quadratic time let one page of 2 MB stop the server for
 * many minutes: each case took seconds at 100 KB.
 */
import { describe, expect, it } from "vitest";
import { documentCodes } from "@cb/brain";
import { crosslinkBody, extractClaims } from "@cb/hive";
import { mergePage } from "../src/extract.ts";
import { stripSources } from "../src/retract.ts";

const SIZE = 300_000;
const target = { pageId: "p2", name: "Alfa", title: "Alfa", classification: 0 };
const merge = (s: string) =>
  mergePage({
    sourceId: "src_9",
    sourceDate: null,
    citedDates: new Map(),
    linkable: new Map(),
    existing: { frontmatter: { title: "X" }, body: `# X\n\n## Stato attuale\n\n${s}` },
    entity: { title: "X", type: "entity", aliases: [], tldr: "", facts: [{ label: "Alfa", value: "12", chunk: 0 }], events: [] },
  } as Parameters<typeof mergePage>[0]);
const FUNCTIONS: Record<string, (s: string) => unknown> = {
  extractClaims: (s) => extractClaims(`## Stato attuale\n\n${s}`),
  crosslinkBody: (s) => crosslinkBody(s, "p1", [target], new Set()),
  documentCodes: (s) => documentCodes(s, s),
  stripSources: (s) => stripSources(s, new Set(["src_1"])),
  mergePage: merge,
};

describe("time grows with the length of the text, not with its square", () => {
  it.each(Object.keys(FUNCTIONS))("%s", (name) => {
    for (const unit of ["[[", "^[", "[[a|", "[a](", " ", "\n", "111 "]) {
      const text = `- a${unit.repeat(SIZE / unit.length)}b`;
      const t = performance.now();
      FUNCTIONS[name]!(text);
      expect(performance.now() - t, JSON.stringify(unit)).toBeLessThan(2000);
    }
  }, 30_000);
});
