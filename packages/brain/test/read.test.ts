import { describe, expect, it } from "vitest";
import { cut, type Page } from "../src/index.ts";

const page = (body: string, tldr = ""): Page => ({
  id: "ent_x",
  vaultId: "vlt_x",
  path: "x",
  title: "Titolo",
  type: "entity/company",
  tldr,
  body,
  frontmatter: {},
  tags: [],
  visibility: 1,
  classification: 1,
  confidence: null,
  tokens: 0,
  hash: "",
  version: 1,
  updatedAt: new Date(0),
});

const count = (s: string, sub: string) => s.split(sub).length - 1;

describe("a section larger than the budget", () => {
  const long = Array.from({ length: 300 }, (_, i) => `- Sede ${i}: ${100 + i} postazioni`).join("\n");
  it("gives its start, not an empty page, and says what is left", () => {
    for (const o of [{ maxTokens: 800 }, { maxTokens: 800, sections: ["stato-attuale"] }, { maxTokens: 800, query: "postazioni" }]) {
      const r = cut(page(`# Titolo\n\n## Stato attuale\n${long}\n\n## Note\nFine.`), o);
      expect(r.content).toContain("- Sede 0: 100 postazioni");
      expect(count(r.content, "- Sede 0:")).toBe(1);
      expect(r.contentTokens).toBeGreaterThan(500);
      expect(r.contentTokens).toBeLessThanOrEqual(810);
      expect(r.truncated).toBe(true);
      expect(r.omitted.map((s) => s.id)).toContain("stato-attuale");
    }
    // text without line ends too
    expect(cut(page("parola ".repeat(5000)), { maxTokens: 500 }).contentTokens).toBeGreaterThan(300);
  });
});

describe("cut header", () => {
  it("omits an empty tldr and does not repeat a body H1 equal to the title", () => {
    const r = cut(page("# Titolo\n\n## Stato attuale\n- dato"), {});
    expect(r.content).not.toContain(">");
    expect(count(r.content, "# Titolo")).toBe(1);
    expect(r.content).toContain("## Stato attuale\n- dato");
    expect(r.included.map((s) => s.title)).toEqual(["Stato attuale"]);
    expect(r.truncated).toBe(false);
  });

  it("keeps the intro under a duplicate H1, without the heading line", () => {
    const r = cut(page("# Titolo\n\nTesto introduttivo.\n\n## Stato attuale\n- dato", "Riassunto"), {});
    expect(count(r.content, "# Titolo")).toBe(1);
    expect(r.content).toContain("> Riassunto");
    expect(r.content).toContain("Testo introduttivo.");
    expect(r.content).toContain("## Stato attuale");
  });

  it("adds the title to a body without H1", () => {
    const r = cut(page("## Stato attuale\n- dato"), {});
    expect(r.content.startsWith("# Titolo\n")).toBe(true);
    expect(r.content).toContain("## Stato attuale");
  });

  it("keeps a body H1 that differs from the title", () => {
    const r = cut(page("# Altro\n\n## Stato attuale\n- dato"), {});
    expect(r.content).toContain("# Altro");
  });
});
