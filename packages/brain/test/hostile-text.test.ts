// Texts written to stop the server: one of these arrives with an email or a page, and they are
// read in the main process. Time and output must grow with the text, not with its square.
import { describe, expect, it } from "vitest";
import { chunkMarkdown, chunkMarkdownAsync } from "../src/chunker.ts";
import { maskCode, maskFencesSolid, sections } from "../src/markdown.ts";
import type { Page } from "../src/pages.ts";
import { parseProcess } from "../src/process.ts";
import { cut } from "../src/read.ts";

const size = (chunks: { text: string; heading: string }[]) => chunks.reduce((n, c) => n + c.text.length + c.heading.length, 0);

describe("hostile texts", () => {
  it("masks a long run of marks without a newline in linear time", () => {
    for (const mark of ["`", "~"]) {
      for (const body of [`Testo.\n\n${mark.repeat(500_000)}`, `${mark.repeat(500_000)}\ntesto\n${mark.repeat(499_999)}`]) {
        const t = performance.now();
        expect(maskFencesSolid(body).length).toBe(body.length);
        expect(maskCode(body).length).toBe(body.length);
        chunkMarkdown(body);
        expect(performance.now() - t).toBeLessThan(3000);
      }
    }
  });

  it("finds the limits of every block", () => {
    const solid = (s: string) => maskFencesSolid(s);
    expect(solid("a\n```ts\nx\n```\nb")).toBe(`a\n${"x".repeat(11)}\nb`);
    expect(solid("```\nx\n````\nb")).toBe(`${"x".repeat(10)}\nb`); // a longer fence closes
    expect(solid("````\n```\nx\n````\nb")).toBe(`${"x".repeat(15)}\nb`); // a shorter one does not
    expect(solid("~~~\n```\n~~~\nb")).toBe(`${"x".repeat(11)}\nb`);
    expect(solid("a\n```\nb\nc")).toBe(`a\n${"x".repeat(7)}`); // not closed: to the end
    expect(solid("```\n")).toBe("xxxx");
    expect(solid("a\n```")).toBe("a\n```"); // no line after it: not a block
    expect(solid(" ```\nb\n``")).toBe(" ```\nb\n``");
    expect(solid("```\r\nx\r\n```\r\nb")).toBe(`${"x".repeat(12)}\nb`);
    expect(maskCode("```\nab\n```\n`c` d")).toBe("   \n  \n   \n    d");
  });

  it("does not copy a huge table header or fence line into every part", () => {
    const long = "x".repeat(200_000);
    const rows = Array.from({ length: 2000 }, (_, i) => `| r${i} |`).join("\n");
    const code = Array.from({ length: 2000 }, (_, i) => `riga${i}`).join("\n");
    const marks = "`".repeat(100_000);
    for (const body of [`| ${long} |\n|---|\n${rows}`, `~~~${long}\n${code}\n~~~`, `${marks}\n${code}\n${marks}`]) {
      const chunks = chunkMarkdown(body);
      expect(size(chunks)).toBeLessThan(body.length * 2);
      // nothing is lost: the header is in the text once
      const all = chunks.map((c) => c.text).join("\n");
      expect(all.includes(body.slice(0, 50_000))).toBe(true);
      expect(all.includes(body.includes("| r0 |") ? "| r1999 |" : "riga1999")).toBe(true);
    }
  });

  it("does not copy a huge title into every section", () => {
    const body = `# ${"t".repeat(300_000)}\n\n${Array.from({ length: 3000 }, (_, i) => `## a${i}\n\nb\n`).join("\n")}`;
    const secs = sections(body);
    expect(secs.length).toBe(3001);
    expect(secs[0]!.title.length).toBe(300_000);
    for (const s of secs) expect(s.headingPath.join("").length).toBeLessThan(500);
    expect(size(chunkMarkdown(body))).toBeLessThan(body.length * 3);
    // a title of normal length stays whole
    expect(sections("# Uno\n\na\n\n## Due\n\nb")[1]!.headingPath).toEqual(["Uno", "Due"]);
  });

  it("keeps the text of the headings past the limit of sections", () => {
    const body = Array.from({ length: 25_000 }, (_, i) => `## s${i}\n\ntesto${i}\n`).join("\n");
    const secs = sections(body);
    expect(secs.length).toBe(20_000);
    expect(secs.at(-1)!.end).toBe(body.length);
    expect(chunkMarkdown(body).at(-1)!.text).toContain("testo24999");
  });

  it("reads a page with a very long timeline, and a process with many steps, in linear time", () => {
    const page = (body: string) => ({ id: "p", vaultId: "v", title: "P", type: "note", tldr: "", body, classification: 1, version: 1, updatedAt: new Date(), tokens: 0 }) as unknown as Page;
    const t = performance.now();
    const r = cut(page(`## Cronologia\n${"a\n".repeat(200_000)}`), { maxTokens: 50_000 });
    expect(r.truncated).toBe(true);
    expect(r.contentTokens).toBeLessThanOrEqual(50_010);
    const steps = parseProcess(Array.from({ length: 19_000 }, (_, i) => `## ${i % 999}. Passo\n\n- Output: o${i}\n`).join("\n"));
    expect(steps.length).toBe(19_000);
    expect(steps[5]!.output).toBe("o5");
    expect(performance.now() - t).toBeLessThan(3000);
  });

  it("leaves the event loop free while it cuts a long text, with the same result", async () => {
    const body = "a b c d e f g h ".repeat(250_000);
    let longest = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 5);
    const chunks = await chunkMarkdownAsync(body);
    clearInterval(timer);
    expect(longest).toBeLessThan(1000);
    expect(chunks).toEqual(chunkMarkdown(body));
  });
});
