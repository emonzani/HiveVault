// Worker thread entry of ParserPool: parses one file, or renders PDF pages for OCR. An unsupported
// format is returned as a value: a thrown custom error loses its class across the thread boundary.
import { parseFile } from "./index.ts";
import { renderPdfPages } from "./render.ts";
import { UnsupportedFormatError, type ParseResult } from "./types.ts";

export type ParseOutcome = ParseResult | { unsupported: string };

type Task = { op?: "parse"; data: ArrayBuffer; name: string; maxChars?: number } | { op: "render"; data: ArrayBuffer; pages: number[]; scale?: number };

export default async function run(task: Task) {
  if (task.op === "render") return renderPdfPages(Buffer.from(task.data), task.pages, task.scale);
  try {
    return await parseFile(Buffer.from(task.data), task.name, task.maxChars ? { maxChars: task.maxChars } : {});
  } catch (e) {
    if (e instanceof UnsupportedFormatError) return { unsupported: e.mime };
    throw e;
  }
}
