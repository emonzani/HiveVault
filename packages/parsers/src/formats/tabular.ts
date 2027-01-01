import ExcelJS from "exceljs";
import JSZip from "jszip";
import Papa from "papaparse";
import { checkOffice } from "../inflate.ts";
import type { Parser } from "../types.ts";
import { decodeText, describeTable } from "../util.ts";

export const csvParser: Parser = {
  id: "csv",
  // 3: a first header cell left empty moved every title one column to the left
  version: "3",
  async parse(data) {
    const text = decodeText(data);
    // blank lines around the table go; the tab of an empty first cell stays
    const r = Papa.parse<string[]>(text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd(), { delimiter: "", skipEmptyLines: true }); // "" = auto-detect ; , \t |
    const [header = [], ...rows] = r.data;
    const t = describeTable(header, rows);
    const warnings = r.errors.length ? [`csv_errors:${r.errors.length}`] : [];
    return { markdown: t.markdown, meta: { ...t.meta, delimiter: r.meta.delimiter }, attachments: [], warnings };
  },
};

function cellValue(v: ExcelJS.CellValue): unknown {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    if ("result" in v) return cellValue(v.result as ExcelJS.CellValue); // formula: its value
    if ("formula" in v) return `=${v.formula}`; // never calculated: the file has no value
    if ("sharedFormula" in v) return "";
    if ("richText" in v) return v.richText.map((t) => t.text).join("");
    if ("text" in v) return v.text; // hyperlink
    if ("error" in v) return v.error;
  }
  return v;
}

let excelRead = false;
/** exceljs read a file in this process. */
export const excelWasRead = (): boolean => excelRead;

/** Cells that merged ranges may cover in a workbook: exceljs creates each one. */
const MAX_MERGED_CELLS = 1_000_000;

const column = (letters: string): number => [...letters.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);

/** Cells of a range "A1:C10" (1 for a single cell, Infinity for what is not one). */
function area(ref: string): number {
  const m = /^\$?([A-Z]{1,3})\$?(\d{1,7})(?::\$?([A-Z]{1,3})\$?(\d{1,7}))?$/i.exec(ref.trim());
  if (!m) return Infinity;
  if (!m[3]) return 1;
  return (Math.abs(column(m[3]) - column(m[1]!)) + 1) * (Math.abs(Number(m[4]) - Number(m[2])) + 1);
}

/**
 * The workbook without the parts that we do not read and that exceljs (no longer maintained)
 * handles badly: data validations, where it makes an object for each cell of each range
 * (CVE-2026-128341), and defined names, whose sheet can be "__proto__" (CVE-2026-128336). Their tags
 * get a name of the same length that the library ignores: no XML of an unknown author is parsed here.
 */
export async function harmless(zip: JSZip, data: Buffer): Promise<Buffer> {
  let changed = false;
  let merged = 0;
  for (const f of Object.values(zip.files)) {
    if (f.dir || !/\.xml$/i.test(f.name) || !/(^|[\\/])(worksheets|workbook)/i.test(f.name)) continue;
    const xml = await f.async("nodebuffer");
    let touched = false;
    for (const tag of ["dataValidation", "definedName"]) {
      for (let at = xml.indexOf(tag); at >= 0; at = xml.indexOf(tag, at + tag.length)) {
        // "<tag", "</tag", "<x:tag": not the same word in the text of a cell
        const before = xml.subarray(Math.max(0, at - 40), at).toString("latin1");
        if (!/<\/?(?:[\w.-]+:)?$/.test(before)) continue;
        xml.write("_", at, "latin1");
        touched = true;
      }
    }
    for (let at = xml.indexOf("mergeCell"); at >= 0; at = xml.indexOf("mergeCell", at + 9)) {
      const end = xml.indexOf(">", at);
      const ref = /^mergeCell\s[^]*?\bref\s*=\s*["']([^"']*)["']/.exec(xml.subarray(at, end < 0 ? undefined : Math.min(end, at + 10_000)).toString("latin1"))?.[1];
      if (ref) merged += area(ref);
      if (merged > MAX_MERGED_CELLS) throw new Error("Analisi interrotta: il foglio unisce troppe celle.");
    }
    if (touched) {
      zip.file(f.name, xml);
      changed = true;
    }
  }
  return changed ? zip.generateAsync({ type: "nodebuffer", compression: "STORE" }) : data;
}

export const xlsxParser: Parser = {
  id: "xlsx",
  version: "2",
  async parse(data) {
    const zip = await JSZip.loadAsync(data);
    await checkOffice(zip, data.length);
    const safe = await harmless(zip, data);
    const wb = new ExcelJS.Workbook();
    excelRead = true;
    await wb.xlsx.load(safe as unknown as ArrayBuffer);
    const sections: string[] = [];
    const sheets: { name: string; rows: number; columns: number }[] = [];
    wb.eachSheet((ws) => {
      const rows: unknown[][] = [];
      ws.eachRow({ includeEmpty: false }, (row) => {
        const values = Array.from((row.values as ExcelJS.CellValue[]).slice(1), cellValue); // empty cells are holes: map skips them
        rows.push(values);
      });
      if (rows.length === 0) return;
      const [header, ...body] = rows;
      const t = describeTable(header!.map(String), body);
      sheets.push({ name: ws.name, rows: body.length, columns: t.meta.columns as number });
      sections.push(`## Foglio: ${ws.name}\n\n${t.markdown}`);
    });
    const props = wb.creator || wb.title ? { author: wb.creator || undefined, created: wb.created?.toISOString() } : {};
    return { markdown: sections.join("\n\n"), ...(wb.title ? { title: wb.title } : {}), meta: { sheets, ...props }, attachments: [], warnings: sections.length ? [] : ["empty"] };
  },
};
