import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateFormats, type FormatFile } from "../../../bench/corpus/formats.ts";
import { elementText } from "../src/formats/office.ts";
import { boundedMeta, detectType, parseFile, ParserBusyError, ParserPool, parseTimeout, stripQuotes, UnsupportedFormatError } from "../src/index.ts";

let dir = "";
let files: FormatFile[] = [];
const flat = (s: string) => s.replace(/\s+/g, " ");
/** A PPTX with these slide XML bodies and, where given, speaker notes. */
const pptx = async (slides: [string, string?][]) => {
  const zip = new JSZip();
  slides.forEach(([slide, notes], i) => {
    zip.file(`ppt/slides/slide${i + 1}.xml`, `<p:sld><p:cSld><p:spTree>${slide}</p:spTree></p:cSld></p:sld>`);
    if (notes !== undefined) zip.file(`ppt/notesSlides/notesSlide${i + 1}.xml`, notes);
  });
  zip.file("[Content_Types].xml", "<Types/>");
  return zip.generateAsync({ type: "nodebuffer" });
};

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "cb-formats-"));
  files = await generateFormats(dir, 20);
}, 120_000);
afterAll(() => rm(dir, { recursive: true, force: true }));

it("a small file gets less time than a large one", () => {
  expect(parseTimeout(200_000, 120_000)).toBeLessThan(65_000);
  expect(parseTimeout(50_000_000, 120_000)).toBe(120_000);
  expect(parseTimeout(200_000, 5000)).toBe(5000);
});

it("source code with a Markdown fence in a comment stays one block", async () => {
  const code = "/**\n```ts\nuso();\n```\n## non è un titolo\n*/\nexport const a = 1;";
  const { markdown } = await parseFile(Buffer.from(code), "esempio.ts");
  expect(markdown).toBe("````typescript\n" + code + "\n````");
});

describe("parse every file of the format corpus (20 per format)", () => {
  it("extracts the marker text and the expected children from all 260 files", async () => {
    const failures: string[] = [];
    const byFormat = new Map<string, number>();
    for (const f of files) {
      try {
        const r = await parseFile(await readFile(path.join(dir, f.file)), path.basename(f.file));
        if (!flat(r.markdown).includes(flat(f.marker))) failures.push(`${f.file}: marker missing`);
        if (r.attachments.length !== f.children) failures.push(`${f.file}: ${r.attachments.length} children, expected ${f.children}`);
        byFormat.set(f.format, (byFormat.get(f.format) ?? 0) + 1);
      } catch (e) {
        failures.push(`${f.file}: ${(e as Error).message}`);
      }
    }
    expect(failures).toEqual([]);
    expect([...byFormat.values()].every((n) => n === 20)).toBe(true);
    expect(byFormat.size).toBe(13);
  }, 120_000);
});

describe("format details", () => {
  const parse = async (file: string) => parseFile(await readFile(path.join(dir, file)), path.basename(file));

  it("email: Italian header, no quoted history, no signature, thread ids, attachment", async () => {
    const r = await parse("eml/messaggio-3.eml");
    expect(r.markdown).toMatch(/^\*\*Da:\*\* .+\n\*\*A:\*\* .+/);
    expect(r.markdown).toContain("**Oggetto:** Re: rinnovo");
    expect(r.markdown).not.toContain("Testo citato");
    expect(r.markdown).not.toContain("Cordiali saluti\n--");
    expect(r.meta).toMatchObject({ messageId: "<m3.11@example.com>", inReplyTo: "<m3.0@example.com>" });
    expect(r.attachments[0]).toMatchObject({ name: "ordini-3.csv" });
    expect(r.title).toBe("Re: rinnovo " + r.title!.split("rinnovo ")[1]);
  });

  it("mailbox: tiny messages stop at the limit", async () => {
    const head = "From a@b.it Mon Jan  1 00:00:00 2026\nSubject: x\n\n";
    const r = await parseFile(Buffer.from(head + "From a\nx\n".repeat(300_000)), "casella.mbox");
    expect(r.attachments).toHaveLength(200_000);
    expect(r.warnings).toContain("archive_limit_reached");
  });

  it("mailbox: one child per message, mboxrd '>From' unescaped", async () => {
    const r = await parse("mbox/casella-2.mbox");
    expect(r.attachments).toHaveLength(5);
    const first = await parseFile(r.attachments[0]!.data, r.attachments[0]!.name);
    expect(first.markdown).toContain("From the beginning: this line starts with From.");
    expect(first.meta).toMatchObject({ messageId: "<mb2.0@example.com>" });
  });

  it("pptx: one section per slide with title and speaker notes", async () => {
    const r = await parse("pptx/stato-1.pptx");
    expect(r.markdown).toMatch(/## Slide 1 — Stato Progetto/);
    expect(r.markdown).toMatch(/## Slide 2/);
    expect(r.markdown).toMatch(/> Note del relatore: Ricordare a .+ il rinnovo\./);
    expect(r.meta).toMatchObject({ slides: 2 });
  });

  it("pptx: a real title placeholder wins over the first line", async () => {
    const zip = new JSZip();
    const sp = (ph: string, text: string) => `<p:sp><p:nvSpPr><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
    zip.file("ppt/slides/slide1.xml", `<p:sld><p:cSld><p:spTree>${sp("", "Testo prima")}${sp('<p:ph type="title"/>', "Titolo vero &amp; unico")}</p:spTree></p:cSld></p:sld>`);
    zip.file("[Content_Types].xml", "<Types/>");
    const r = await parseFile(await zip.generateAsync({ type: "nodebuffer" }), "deck.pptx");
    expect(r.markdown).toMatch(/^## Slide 1 — Titolo vero & unico\n\n- Testo prima/);
  });

  it("pptx: titles, text and notes of well-formed and malformed slides stay as before", async () => {
    const p = (text: string) => `<a:p><a:r><a:t>${text}</a:t></a:r></a:p>`;
    const sp = (ph: string, body: string) => `<p:sp><p:nvSpPr><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:txBody>${body}</p:txBody></p:sp>`;
    const deck = await pptx([
      [sp('<p:ph type="ctrTitle"/>', p("Piano &amp; budget")) + sp('<p:ph type="subTitle" idx="1"/>', p("Sottotitolo")), `<p:notes>${p("1")}${p(" Ricordare &lt;la&gt; data ")}</p:notes>`],
      // an unclosed shape before the title shape: the title runs from the unclosed <p:sp>
      ["<p:sp>" + p("Orfano") + sp('<p:ph type="title"/>', p("Titolo")) + sp("", p("Corpo"))],
      [sp("", p("Primo")) + sp('<p:ph type="title"/>', p("Secondo")) + sp('<p:ph type="body"/>', p("Terzo"))],
      [p("Uno") + p("Due") + "<a:p><a:r><a:t>Perso</a:t>"],
      // nested <a:p>; a title placeholder in a shape that never closes
      ["<a:p><a:t>A</a:t><a:p><a:t>B</a:t></a:p></a:p>" + p("C") + '<p:sp><p:ph type="title"/>' + p("Senza chiusura")],
      // the title shape removed from inside a paragraph
      ["<a:p><a:t>Prima</a:t>" + sp('<p:ph type="title"/>', p("T")) + "</a:p>" + p("Dopo")],
      ['<p:ph type="title"/></p:sp>' + sp("", p("Fuori")) + "<p:sp><p:ph type='title'/>" + p("Apici") + "</p:sp>", "<p:notes><a:p><a:t>nota senza chiusura</a:t></p:notes>"],
      [sp('<p:ph type="title"/>', "<a:p></a:p><a:p><a:t> </a:t></a:p>") + p("Corpo &#233;")],
    ]);
    const r = await parseFile(deck, "deck.pptx");
    expect(r.markdown).toBe(
      "## Slide 1 — Piano & budget\n\n- Sottotitolo\n\n> Note del relatore: Ricordare <la> data\n\n## Slide 2 — Orfano Titolo\n\n- Corpo\n\n" +
        "## Slide 3 — Secondo\n\n- Primo\n- Terzo\n\n## Slide 4 — Uno\n\n- Due\n\n## Slide 5 — AB\n\n- C\n- Senza chiusura\n\n" +
        "## Slide 6 — T\n\n- Prima\n- Dopo\n\n## Slide 7 — Fuori\n\n- Apici\n\n## Slide 8\n\n- Corpo é",
    );
    expect(r.meta).toMatchObject({ slides: 8 });
  });

  it("xlsx: one section per sheet, formulas as their values", async () => {
    const r = await parse("xlsx/listino-0.xlsx");
    expect(r.markdown).toMatch(/## Foglio: Ordini/);
    expect(r.markdown).toMatch(/## Foglio: Note/);
    const firstRow = /\| (.+?) \| (\d+) \| (\d+) \| (\d+) \|/.exec(r.markdown)!;
    expect(Number(firstRow[4])).toBe(Number(firstRow[2]) * Number(firstRow[3]));
  });

  it("csv: small tables in full, large tables summarized with column statistics", async () => {
    const small = await parse("csv/ordini-1.csv");
    expect(small.meta).toMatchObject({ rows: 30, columns: 5, delimiter: ";" });
    const big = await parse("csv/ordini-0.csv");
    expect(big.meta).toMatchObject({ rows: 1500, summarized: true });
    expect(big.markdown).toMatch(/\| postazioni \| numero \| 1500 \|/);
  });

  it("csv: an empty first header cell keeps the titles over their columns", async () => {
    const r = await parseFile(Buffer.from("\n\tQ1\tQ2\nRossi\t1\t2\n"), "trimestri.tsv");
    expect(r.markdown).toBe("| Colonna 1 | Q1 | Q2 |\n|---|---|---|\n| Rossi | 1 | 2 |");
  });

  it("pptx: numeric entities are decoded, an invalid one does not stop the file", async () => {
    const zip = new JSZip();
    zip.file("[Content_Types].xml", "<Types/>");
    zip.file("ppt/slides/slide1.xml", "<p:sld><a:p><a:t>Uno &#x2013; due &#8211; &#9999999; tre</a:t></a:p></p:sld>");
    expect((await parseFile(await zip.generateAsync({ type: "nodebuffer" }), "a.pptx")).markdown).toContain("Uno – due – &#9999999; tre");
  });

  it("pdf: one section per page, metadata", async () => {
    const r = await parse("pdf/verbale-0.pdf");
    expect(r.markdown).toMatch(/## Pagina 1[\s\S]*## Pagina 2/);
    expect(r.meta).toMatchObject({ pages: 2 });
    expect(r.warnings).not.toContain("needs_ocr");
  });

  it("html: the article only, no script, navigation or footer", async () => {
    const r = await parse("html/pagina-0.html");
    expect(r.title).toMatch(/^Notizia /);
    expect(r.markdown).not.toMatch(/var x|menu home|copyright/);
  });

  it("docx: headings, table and author", async () => {
    const r = await parse("docx/analisi-0.docx");
    expect(r.markdown).toMatch(/^# Analisi tecnica/m);
    expect(r.markdown).toMatch(/## Architettura/);
    expect(r.markdown).toMatch(/\| Database \| /);
    expect(r.meta.author).toBeTruthy();
  });

  it("code: kept verbatim in a fenced block, language detected, not stemmed", async () => {
    const r = await parse("code/servizio-0.ts");
    expect(r.markdown.startsWith("```typescript")).toBe(true);
    expect(r.lang).toBe("simple");
    expect(r.meta).toMatchObject({ language: "typescript" });
  });

  it("zip: members become children, OS junk is skipped", async () => {
    const r = await parse("zip/archivio-0.zip");
    expect(r.attachments.map((a) => a.name).sort()).toEqual(["dentro/dati-0.csv", "dentro/nota-0.txt"]);
  });

  it("image without OCR: stored and flagged", async () => {
    const r = await parse("image/scansione-0.png");
    expect(r.warnings).toContain("ocr_unavailable");
  });

  it("language: Italian and English text get their stemmer", async () => {
    expect((await parseFile(Buffer.from("Il cliente ha confermato che la consegna della fornitura è prevista per la fine del mese."), "a.txt")).lang).toBe("italian");
    expect((await parseFile(Buffer.from("The customer confirmed that the delivery of the order is planned for the end of the month."), "a.txt")).lang).toBe("english");
  });
});

describe("office core properties (docProps/core.xml)", () => {
  const TAGS = ["dc:title", "dc:creator", "dcterms:created", "dcterms:modified"];
  // The regex the parser used before; it is quadratic, so only short inputs here.
  const reference = (xml: string, t: string) => new RegExp(`<${t}[^>]*>([^<]*)</${t}>`).exec(xml)?.[1];
  const deck = async (core: string | undefined) => {
    const zip = new JSZip();
    zip.file("ppt/slides/slide1.xml", "<p:sld><p:cSld><p:spTree></p:spTree></p:cSld></p:sld>");
    zip.file("[Content_Types].xml", "<Types/>");
    if (core !== undefined) zip.file("docProps/core.xml", core);
    const r = await parseFile(await zip.generateAsync({ type: "nodebuffer" }), "deck.pptx");
    return { title: r.title, meta: r.meta };
  };
  const head = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`;

  it("keeps the metadata of well-formed and malformed core.xml", async () => {
    const cases: [string | undefined, { title?: string; meta: Record<string, unknown> }][] = [
      [
        head +
          `<dc:title>Analisi &amp; &lt;piano&gt;</dc:title><dc:creator> Mario Rossi </dc:creator>` +
          `<dcterms:created xsi:type="dcterms:W3CDTF">2026-01-02T03:04:05Z</dcterms:created>` +
          `<dcterms:modified xsi:type="dcterms:W3CDTF">2026-02-03T04:05:06Z</dcterms:modified></cp:coreProperties>`,
        { title: "Analisi & <piano>", meta: { author: "Mario Rossi", created: "2026-01-02T03:04:05Z", modified: "2026-02-03T04:05:06Z", slides: 1 } },
      ],
      [undefined, { meta: { slides: 1 } }],
      ["", { meta: { slides: 1 } }],
      [`<dc:title></dc:title><dc:creator>  </dc:creator><dc:title/>`, { meta: { slides: 1 } }],
      [`<dc:title><dc:title>Secondo</dc:title><dc:title>Terzo</dc:title>`, { title: "Secondo", meta: { slides: 1 } }],
      [`<dc:titleX>Prefisso</dc:title><dc:creator a="<b">Autore</dc:creator>`, { title: "Prefisso", meta: { author: "Autore", slides: 1 } }],
      [`<dc:title>Aperto<dcterms:created>2026</dcterms:created>`, { meta: { created: "2026", slides: 1 } }],
      [`<dc:creator/><dc:creator>Dopo</dc:creator><dcterms:modified>&#65;&amp;lt;</dcterms:modified>`, { meta: { author: "Dopo", modified: "A&lt;", slides: 1 } }],
      [`<dc:title`, { meta: { slides: 1 } }],
      [`<dc:title>coda`, { meta: { slides: 1 } }],
    ];
    for (const [core, expected] of cases) expect(await deck(core), String(core)).toEqual(expected);
  });

  it("finds the same element text as the old regex (all strings of up to 5 tokens)", () => {
    const tokens = ["<dc:title", ">", "<", "</dc:title>", "</dc:title", "x", "/", "<dc:titl", "e"];
    let strings = 0;
    const mismatches: string[] = [];
    const walk = (s: string, depth: number) => {
      strings++;
      for (const t of TAGS) if (elementText(s, t) !== reference(s, t)) mismatches.push(`${t}: ${JSON.stringify(s)}`);
      if (depth > 0) for (const tok of tokens) walk(s + tok, depth - 1);
    };
    walk("", 5);
    expect(mismatches).toEqual([]);
    expect(strings).toBe(66_430);
  });

  it("parses a hostile core.xml in linear time", async () => {
    // Thousands of "<dc:title" before one far ">": the old regex rescanned to it from each one.
    const hostile = "<dc:title".repeat(400_000) + "><x/><dc:title>Titolo</dc:title>";
    const started = performance.now();
    expect(elementText(hostile, "dc:title")).toBe("Titolo");
    for (const t of TAGS) expect(elementText(`<${t}`.repeat(400_000) + "><b>", t)).toBeUndefined();
    expect(await deck(hostile)).toEqual({ title: "Titolo", meta: { slides: 1 } });
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("detection and safety", () => {
  it("detects the format from the content, not the name", async () => {
    const pdf = await readFile(path.join(dir, "pdf/verbale-0.pdf"));
    expect((await detectType(pdf, "fattura.txt")).kind).toBe("pdf");
    expect((await detectType(Buffer.from("From: a@b.it\nTo: c@d.it\nSubject: x\nMessage-ID: <1@b>\n\nciao"), "senza-estensione")).kind).toBe("eml");
  });

  it("reads Windows-1252 text and refuses unknown binaries", async () => {
    const latin = Buffer.from([0x43, 0x69, 0x74, 0x74, 0xe0, 0x20, 0x80]); // "Città €" in Windows-1252
    expect((await parseFile(latin, "a.txt")).markdown).toBe("Città €");
    await expect(parseFile(Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00]), "x.bin")).rejects.toBeInstanceOf(UnsupportedFormatError);
  });

  it("truncates huge text with a warning", async () => {
    const r = await parseFile(Buffer.from("parola ".repeat(10_000)), "a.txt", { maxChars: 1000 });
    expect(r.markdown.length).toBeLessThan(1200);
    expect(r.warnings).toContain("truncated");
  });

  it("limits ZIP members (zip bomb protection) and skips nothing below the limits", async () => {
    const zip = new JSZip();
    for (let i = 0; i < 3; i++) zip.file(`f${i}.txt`, "x");
    const r = await parseFile(await zip.generateAsync({ type: "nodebuffer" }), "a.zip");
    expect(r.attachments).toHaveLength(3);
  });

  it("pptx: unclosed shapes and paragraphs take linear time", async () => {
    // The old regexes rescanned to the end of the slide from every opener: about 40 s here.
    // Slide 3 checks that the title placeholder search does not rescan for each shape.
    const n = 100_000;
    const deck = await pptx([
      ["<p:sp>".repeat(n)],
      ["<p:sp>".repeat(n) + "</p:sp>"],
      ["<p:sp></p:sp>".repeat(n) + '<p:ph type="title"/>'],
      ["<a:p>".repeat(n), "<a:p>".repeat(n)],
    ]);
    const start = performance.now();
    const r = await parseFile(deck, "deck.pptx");
    expect(performance.now() - start).toBeLessThan(2000);
    expect(r.markdown).toBe("## Slide 1\n\n## Slide 2\n\n## Slide 3\n\n## Slide 4");
  });

  it("removes quoted replies in Italian and English", () => {
    expect(stripQuotes("Va bene.\n\nIl giorno 3 marzo 2026, Nome CognomeDDD ha scritto:\n> testo vecchio")).toBe("Va bene.");
    expect(stripQuotes("OK\n\nOn Tue, 3 Mar 2026 John wrote:\n> old")).toBe("OK");
    expect(stripQuotes("Sì.\n\n-----Messaggio originale-----\nDa: x")).toBe("Sì.");
  });
});

/** A ZIP whose member `name` inflates to `mb` MB; with `lie` both headers declare 10 bytes. */
const bomb = async (name: string, mb: number, lie: boolean) => {
  const zip = new JSZip();
  zip.file(name, Buffer.alloc(mb * 1024 ** 2, 32));
  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 1 } });
  if (lie) {
    buf.writeUInt32LE(10, 22); // local header
    buf.writeUInt32LE(10, buf.lastIndexOf("PK\x01\x02", undefined, "latin1") + 24); // central directory
  }
  return buf;
};
/** A PDF whose page draws the same stream of `mb` MB twenty times. */
const pdfBomb = (mb: number) => {
  const stream = deflateSync(Buffer.alloc(mb * 1024 ** 2, 32), { level: 1 });
  const objs = ["<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Kids[3 0 R]/Count 1>>", `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents[${"4 0 R ".repeat(20)}]>>`];
  const head = "%PDF-1.4\n" + objs.map((o, i) => `${i + 1} 0 obj${o}endobj\n`).join("") + `4 0 obj<</Length ${stream.length}/Filter/FlateDecode>>stream\n`;
  return Buffer.concat([Buffer.from(head), stream, Buffer.from("\nendstream endobj\ntrailer<</Size 5/Root 1 0 R>>\n%%EOF")]);
};

describe("decompression bombs", () => {
  it("a ZIP stops at its budget, also when it lies about the size of its members", async () => {
    const lying = await parseFile(await bomb("a.txt", 300, true), "a.zip");
    expect(lying.attachments).toEqual([]);
    expect(lying.warnings).toEqual(["archive_limit_reached"]);
    const declared = await parseFile(await bomb("a.txt", 300, false), "a.zip");
    expect(declared.attachments).toEqual([]);
    expect(declared.warnings).toEqual(["skipped_large:a.txt"]);
  }, 60_000);

  it.each([
    ["docx", "word/document.xml"],
    ["xlsx", "xl/workbook.xml"],
    ["pptx", "ppt/slides/slide1.xml"],
  ])("a %s that expands too much is refused before it is read", async (ext, member) => {
    await expect(parseFile(await bomb(member, 520, true), `a.${ext}`)).rejects.toThrow("limite di decompressione");
  }, 60_000);

  it("a PDF that asks for gigabytes ends its own process: the pool goes on", async () => {
    const pool = new ParserPool({ threads: 1, memoryMb: 600 });
    try {
      const [bad, good] = await Promise.allSettled([pool.parse(pdfBomb(100), "bomba.pdf"), pool.parse(Buffer.from("testo buono"), "a.txt")]);
      expect(bad).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining("troppa memoria") } });
      expect(good).toMatchObject({ status: "fulfilled", value: { markdown: "testo buono" } });
    } finally {
      await pool.close();
    }
  }, 60_000);
});

describe("hostile workbooks", () => {
  /** A workbook with three columns; `edit` changes the XML of its parts. */
  const workbook = async (edit: Record<string, (xml: string) => string> = {}) => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Dati");
    ws.addRow(["Nome", "Ruolo", "Sede"]);
    ws.addRow(["Anna", "CTO", "definedName Roma"]);
    const zip = await JSZip.loadAsync(await wb.xlsx.writeBuffer());
    for (const [name, f] of Object.entries(edit)) zip.file(name, f(await zip.file(name)!.async("string")));
    return zip.generateAsync({ type: "nodebuffer" });
  };
  const SHEET = "xl/worksheets/sheet1.xml";
  const names = (x: string) => x.replace("</sheets>", '</sheets><definedNames><definedName name="n">__proto__!$A$1:$A$3</definedName></definedNames>');
  const validations = (x: string) => x.replace("</sheetData>", `</sheetData><dataValidations count="1"><dataValidation type="list" sqref="${Array.from({ length: 40 }, () => "A1:Z1048576").join(" ")}"><formula1>"a"</formula1></dataValidation></dataValidations>`);

  it("reads the cells in a moment whatever the validations say, and leaves the prototypes alone", async () => {
    const clean = (await parseFile(await workbook(), "a.xlsx")).markdown;
    const t0 = Date.now();
    const r = await parseFile(await workbook({ [SHEET]: validations, "xl/workbook.xml": names }), "a.xlsx");
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(r.markdown).toBe(clean);
    expect(r.markdown).toContain("definedName Roma");
    expect(Object.keys(Object.prototype)).toEqual([]);
  }, 30_000);

  it("refuses merged ranges of millions of cells", async () => {
    const merged = (x: string) => x.replace("</sheetData>", '</sheetData><mergeCells count="1"><mergeCell ref="A1:XFD1048576"/></mergeCells>');
    await expect(parseFile(await workbook({ [SHEET]: merged }), "a.xlsx")).rejects.toThrow(/troppe celle/);
  });

  it("the process that read a workbook does not read the next file, and a busy pool says so", async () => {
    const pool = new ParserPool({ threads: 1 });
    try {
      await pool.parse(await workbook(), "a.xlsx");
      expect(pool.stats.threads).toBe(0);
      const zip = new JSZip();
      zip.file("a.bin", randomBytes(13 * 1024 ** 2));
      const large = await zip.generateAsync({ type: "nodebuffer" });
      const first = pool.parse(large, "a.zip", { wait: false });
      await expect(pool.parse(large, "b.zip", { wait: false })).rejects.toBeInstanceOf(ParserBusyError);
      await first;
      await pool.parse(large, "b.zip", { wait: false });
    } finally {
      await pool.close();
    }
  }, 60_000);
});

describe("ParserPool", () => {
  it("parses in child processes, many files at once", async () => {
    const pool = new ParserPool({ threads: 3 });
    try {
      const pick = files.filter((f) => ["pdf", "docx", "xlsx", "pptx"].includes(f.format)).slice(0, 24);
      const results = await Promise.all(pick.map(async (f) => pool.parse(await readFile(path.join(dir, f.file)), path.basename(f.file))));
      results.forEach((r, i) => expect(flat(r.markdown)).toContain(flat(pick[i]!.marker)));
      expect(pool.stats.completed).toBeGreaterThanOrEqual(24);
    } finally {
      await pool.close();
    }
  }, 120_000);

  it("gives attachments as Buffers and keeps the class of an unsupported format", async () => {
    const pool = new ParserPool({ threads: 1 });
    try {
      for (const format of ["eml", "zip"]) {
        const f = files.find((x) => x.format === format && x.children > 0)!;
        const r = await pool.parse(await readFile(path.join(dir, f.file)), path.basename(f.file));
        expect(r.attachments).toHaveLength(f.children);
        for (const a of r.attachments) expect(Buffer.isBuffer(a.data), `${format} ${a.name}`).toBe(true);
      }
      await expect(pool.parse(Buffer.from([0, 1, 2, 3, 0xff, 0xfe, 0, 9]), "dati.bin")).rejects.toBeInstanceOf(UnsupportedFormatError);
    } finally {
      await pool.close();
    }
  }, 60_000);

  it("renders PDF pages as PNG images in a worker (OCR of scans)", async () => {
    const pool = new ParserPool({ threads: 1 });
    try {
      const pngs = await pool.render(await readFile(path.join(dir, "pdf/verbale-0.pdf")), [2, 1], 1);
      expect(pngs).toHaveLength(2);
      for (const p of pngs) expect(p.subarray(1, 4).toString("latin1")).toBe("PNG");
    } finally {
      await pool.close();
    }
  }, 60_000);
});

it("metadata from a file is bounded: a few compressed bytes cannot become a huge row", () => {
  const big = "a".repeat(5_000_000);
  const m = boundedMeta({ author: big, [big]: 1, sheets: [{ name: big }], pages: 3, names: Array.from({ length: 5000 }, () => "x"), deep: { a: { b: { c: { d: { e: big } } } } } });
  expect(JSON.stringify(m).length).toBeLessThan(10_000);
  expect(m).toMatchObject({ pages: 3, author: "a".repeat(1000) });
});
