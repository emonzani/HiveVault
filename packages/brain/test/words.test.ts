import { describe, expect, it } from "vitest";
import { ftsText, looseWords } from "../src/words.ts";

describe("words of a question", () => {
  it("leaves out the words that ask, never the ones in the query syntax", () => {
    expect(ftsText("Quando scade il contratto?").trim()).toBe("scade il contratto?");
    expect(ftsText("Who is the contact").trim()).toBe("is the contact");
    expect(ftsText("linee guida WHO")).toBe("linee guida WHO");
    expect(ftsText('"come quando fuori piove"')).toBe('"come quando fuori piove"');
    expect(ftsText("perché?")).toBe("perché?");
  });

  it("keeps the words that can match alone, codes whole", () => {
    expect(looseWords("Qual è il canone dell'offerta PRJ-2024-001 per il cliente?")).toEqual(["canone", "offerta", "PRJ-2024-001", "cliente"]);
    expect(looseWords("quando scade")).toEqual([]);
    expect(looseWords("contratto -marzo")).toEqual([]);
    expect(looseWords(Array.from({ length: 50 }, (_, i) => `parola${i}`).join(" "))).toHaveLength(12);
  });
});
