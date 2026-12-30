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

export const xlsxParser: Parser = {
  id: "xlsx",
  version: "2",
  async parse(data) {
    await checkOffice(await JSZip.loadAsync(data), data.length);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(data as unknown as ArrayBuffer);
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
