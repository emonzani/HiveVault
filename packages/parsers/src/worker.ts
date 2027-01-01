// Entry of a process of ParserPool: parses one file at a time, or renders PDF pages for OCR. An
// unsupported format is returned as a value: an error loses its class between processes.
import { Worker } from "node:worker_threads";
import { parseFile } from "./index.ts";
import { excelWasRead } from "./formats/tabular.ts";
import { renderPdfPages } from "./render.ts";
import { UnsupportedFormatError, type Attachment } from "./types.ts";

/** `memoryMb`: the process ends when it holds more. */
export type Task = { memoryMb: number; data: Uint8Array } & ({ op: "parse"; name: string; maxChars?: number } | { op: "render"; pages: number[]; scale?: number });
type End = { value: unknown } | { unsupported: string } | { error: string };
/** Attachments first, one message each; then the end of the task. `heavy`: the process ends after it (much memory held, or a workbook read). */
export type Reply = { attachment: Omit<Attachment, "data"> & { data: Uint8Array } } | (End & { heavy: boolean });

// The memory of the whole process (heap, byte arrays, native images) is checked by a thread of its
// own: the parsers are synchronous, and no timer of this thread runs while one of them works.
const limit = new Int32Array(new SharedArrayBuffer(8)); // [MB allowed now (0: no task), never written]
new Worker(
  `const l = require("node:worker_threads").workerData;
  for (;;) {
    const mb = Atomics.load(l, 0);
    if (!mb) Atomics.wait(l, 0, 0);
    else if (process.memoryUsage.rss() > mb * 1048576) process.kill(process.pid, "SIGKILL");
    else Atomics.wait(l, 1, 0, 20);
  }`,
  { eval: true, workerData: limit, execArgv: [] },
).unref();
const allow = (mb: number) => {
  Atomics.store(limit, 0, mb);
  Atomics.notify(limit, 0);
};

const reply = (m: Reply) => new Promise<void>((res, rej) => process.send!(m, undefined, undefined, (e) => (e ? rej(e) : res())));

async function run(task: Task): Promise<End> {
  try {
    const data = Buffer.from(task.data.buffer, task.data.byteOffset, task.data.byteLength);
    if (task.op === "render") return { value: await renderPdfPages(data, task.pages, task.scale) };
    const { attachments, ...value } = await parseFile(data, task.name, task.maxChars ? { maxChars: task.maxChars } : {});
    for (const attachment of attachments) await reply({ attachment });
    return { value };
  } catch (e) {
    return e instanceof UnsupportedFormatError ? { unsupported: e.mime } : { error: String((e as Error)?.message ?? e) };
  }
}

process.on("message", async (task: Task) => {
  allow(task.memoryMb);
  const end = await run(task);
  // exceljs lets a workbook write on the shared prototypes (CVE-2026-128336, 128337): the process that
  // read one does not read the file of somebody else
  const heavy = excelWasRead() || process.memoryUsage.rss() > (task.memoryMb * 1024 ** 2) / 2;
  allow(0); // before the answer: the next task may arrive right after it
  await reply({ ...end, heavy }).catch(() => process.exit(1));
});
// the server decides when to stop: a signal to the whole group must not fail the file in progress
process.on("SIGTERM", () => {});
process.on("SIGINT", () => {});
process.on("disconnect", () => process.exit(0));
