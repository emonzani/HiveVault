import { describe, expect, it } from "vitest";
import { documentCodes, namesInQuery, shortForms } from "../src/index.ts";

describe("document codes", () => {
  it("takes the code before the title of a standard, and the issuer the text writes before it", () => {
    const title = "EN 319 522-2 - V1.2.1 - Electronic Signatures and Infrastructures (ESI); Electronic Registered Delivery Services; Part 2: Semantic contents";
    const text = "ETSI EN 319 522-2 V1.2.1 (2024-01) Electronic Signatures and Infrastructures (ESI) EUROPEAN STANDARD";
    expect(documentCodes(title, text)).toEqual(["EN 319 522-2", "ETSI EN 319 522-2"]);
  });

  it("does not take the code of another part named in the text", () => {
    const title = "EN 319 522-4-2 - V1.1.1 - Electronic Registered Delivery Services; Part 4: Bindings";
    const text = "See ETSI EN 319 522-1 and ETSI EN 319 522-4-2V1.1.1. Also ETSI EN 319 522-4-2 V1.1.1.";
    expect(documentCodes(title, text)).toEqual(["EN 319 522-4-2", "ETSI EN 319 522-4-2"]);
  });

  it("keeps an issuer already in the title and adds the short form", () => {
    expect(documentCodes("UNI EN ISO 9001 - Sistemi di gestione per la qualità", "")).toEqual(["UNI EN ISO 9001", "EN ISO 9001", "ISO 9001"]);
  });

  it("gives nothing for titles that are not a code", () => {
    expect(documentCodes("Verbale della riunione - marzo", "")).toEqual([]);
    expect(documentCodes("Contratto 2024 - Acme", "")).toEqual([]); // "Contratto 2024" is a title, not a code
    expect(documentCodes("ETSI EN 319 522-1", "ETSI EN 319 522-1")).toEqual([]); // the title is already the code
    expect(documentCodes("RFC 2045 - MIME Part One", "")).toEqual(["RFC 2045"]);
  });

  it("short forms still drop the issuing bodies", () => {
    expect(shortForms("ETSI EN 319 522-2")).toEqual(["EN 319 522-2"]);
  });
});

describe("names in a query", () => {
  it("takes runs of capitalized words, without the legal form and the first word", () => {
    expect(namesInQuery("Who is the technical contact for Alpi Sanità S.p.A.?")).toEqual(["Alpi Sanità"]);
    expect(namesInQuery("Chi è il referente tecnico di Ligure Costruzioni S.r.l.?")).toEqual(["Ligure Costruzioni"]);
    expect(namesInQuery("Quante postazioni di Company example 5 ha Tirrena Assicurazioni Group?")).toEqual(["Company", "Tirrena Assicurazioni Group"]);
    expect(namesInQuery("Chi è il project manager del Progetto Iride?")).toEqual(["Progetto Iride"]);
    expect(namesInQuery("Banca di Roma e Rossi & Figli SpA")).toEqual(["Banca di Roma", "Rossi & Figli"]);
  });

  it("finds no name in a question without capitals or with only the first word", () => {
    expect(namesInQuery("quante postazioni abbiamo venduto")).toEqual([]);
    expect(namesInQuery("Quante postazioni abbiamo venduto?")).toEqual([]);
    expect(namesInQuery("")).toEqual([]);
  });

  it("keeps a name of two words at the start, and at most four names", () => {
    expect(namesInQuery("Alpi Sanità quante postazioni ha?")).toEqual(["Alpi Sanità"]);
    expect(namesInQuery("x Aaa bb Ccc dd Eee ff Ggg hh Iii")).toHaveLength(4);
  });
});
