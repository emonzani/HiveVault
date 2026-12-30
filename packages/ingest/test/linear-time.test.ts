/**
 * Text of a page reaches these functions in the server process (dream cycle, compiler,
 * retraction). A regular expression with quadratic time let one page of 2 MB stop the server for
 * many minutes: each case took seconds at 100 KB.
 */
import { describe, expect, it } from "vitest";
import { chunkMarkdown, documentCodes, explicitBlocks, extractCitations, firstParagraph, parseDocument } from "@cb/brain";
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

/** Texts whose parts are all different: a search that starts again from the top takes longer each time. */
const NUMBERED: Record<string, (s: (part: (n: number) => string) => string) => unknown> = {
  explicitBlocks: (s) => explicitBlocks(s((n) => `a${n} ^b${n}\n`)).map((b) => b.end - b.start).reduce((x, y) => x + y),
  // many words of one character: the time for a chunk grew with its size for each word
  chunkMarkdown: (s) => chunkMarkdown(`${s(() => "- ")}${s(() => "- ")}${s(() => "- ")}${s(() => "- ")}`),
  firstParagraph: (s) => firstParagraph(s((n) => `^[${n}]\n\n`)),
  extractCitations: (s) => extractCitations(s((n) => `^[src_${n}] `)),
  "parseDocument, keys": (s) => parseDocument(`---\n${s((n) => `k${n}: 1\n`)}---\n`),
  "parseDocument, commas": (s) => parseDocument(`---\na: [${s(() => ",")}\n---\n`),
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

  it.each(Object.keys(NUMBERED))("%s, 2 MB of different parts", (name) => {
    const t = performance.now();
    NUMBERED[name]!((part) => {
      const parts: string[] = [];
      for (let n = 0, length = 0; length < 2_000_000; n++) length += parts[parts.push(part(n)) - 1]!.length;
      return parts.join("");
    });
    // chunkMarkdown gets 8 MB: 1.3 s, 7 s with the old code; the other tests run at the same time
    expect(performance.now() - t).toBeLessThan(name === "chunkMarkdown" ? 6000 : 3000);
  }, 30_000);
});
