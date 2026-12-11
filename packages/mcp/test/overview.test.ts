import { describe, expect, it } from "vitest";
import { clipTokens } from "../src/tools.ts";

describe("clipTokens", () => {
  it("keeps a text within the budget", () => {
    expect(clipTokens("uno\ndue", 10, 600)).toEqual({ text: "uno\ndue", cut: false });
  });

  it("cuts a longer text at a line end", () => {
    const text = Array.from({ length: 100 }, (_, i) => `riga ${i} con qualche parola in più`).join("\n");
    const r = clipTokens(text, 1000, 100);
    expect(r.cut).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(text.length / 10 + 2);
    expect(r.text).toMatch(/più …$/);
  });
});
