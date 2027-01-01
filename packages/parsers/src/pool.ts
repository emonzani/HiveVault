/**
 * Process pool for parsing (plan §4.2 step 2). PDF and Office parsing are CPU-bound and
 * synchronous in places: in the main thread they would freeze the HTTP server.
 *
 * Processes, not worker threads: a file made to exhaust the memory (a 300 KB PDF can ask for
 * gigabytes) ends the process that reads it, and V8 ends the whole process when a thread runs out
 * of heap in a large allocation. Each child watches its own memory (`worker.ts`) and gets no
 * secret of the server in its environment.
 */
import { fork, type ChildProcess } from "node:child_process";
import { availableParallelism, totalmem } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { archiveBudget, LARGE_ARCHIVE } from "./inflate.ts";
import { UnsupportedFormatError, type Attachment, type ParseResult } from "./types.ts";
import type { Reply, Task } from "./worker.ts";

const MB = 1024 ** 2;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IDLE_MS = 60_000;
/** Variables a child needs to run Node and find its temporary folder. */
const CHILD_ENV = ["PATH", "Path", "HOME", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "TZ", "LOG_LEVEL"];

/** A large archive is being read, and the caller did not want to wait for it (`parse` with `wait: false`). */
export class ParserBusyError extends Error {
  constructor() {
    super("another large archive is being read");
    this.name = "ParserBusyError";
  }
}

export interface PoolOptions {
  /** Parser processes at most. */
  threads?: number;
  /** Max time for the largest files (a broken PDF can loop): the process is killed after it. See `parseTimeout`. */
  timeoutMs?: number;
  maxChars?: number;
  /** Memory of one process, in MB. Default: half of the host's memory shared by all, from 1 to 4 GB. */
  memoryMb?: number;
}

/**
 * Time to parse a file of `bytes`: a minute, plus 10 s for each MB, up to `max`. A small file made
 * to be slow does not hold a process as long as a large one.
 */
export const parseTimeout = (bytes: number, max: number) => Math.min(max, 60_000 + Math.round((bytes / MB) * 10_000));

interface Done {
  value: unknown;
  attachments: Attachment[];
}

interface Job {
  task: Task;
  name: string;
  timeoutMs: number;
  resolve(v: Done): void;
  reject(e: Error): void;
}

interface Slot {
  child: ChildProcess;
  busy: boolean;
  idle?: NodeJS.Timeout;
}

const buffer = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength);

export class ParserPool {
  private readonly slots = new Set<Slot>();
  private readonly queue: Job[] = [];
  private readonly max: number;
  private readonly memoryMb: number;
  private readonly timeoutMs: number;
  private readonly maxChars: number | undefined;
  private completed = 0;
  private closed = false;
  /** End of the last large archive in the queue. */
  private largeArchive: Promise<unknown> = Promise.resolve();
  private largeWaiting = 0;

  constructor(o: PoolOptions = {}) {
    this.max = o.threads ?? Math.max(2, Math.min(8, availableParallelism() - 2));
    this.memoryMb = o.memoryMb ?? Math.round(Math.min(4096, Math.max(1024, totalmem() / MB / 2 / this.max)));
    this.timeoutMs = o.timeoutMs ?? 120_000;
    this.maxChars = o.maxChars;
  }

  /**
   * `wait: false`: a large archive that would wait for another one throws ParserBusyError at once.
   * A task comes back later instead of holding its worker: a few slow files stopped every task.
   */
  async parse(data: Buffer, name: string, o: { wait?: boolean } = {}): Promise<ParseResult> {
    // "PK": archives and Office documents. One that may become very large waits for the others.
    const large = data[0] === 0x50 && data[1] === 0x4b && data.length > LARGE_ARCHIVE;
    if (large && o.wait === false && this.largeWaiting > 0) throw new ParserBusyError();
    // the file itself, and what an archive may become, come on top of the memory for the work
    const memoryMb = this.memoryMb + Math.round((2 * data.length + (large ? 2 * archiveBudget(data.length) : 0)) / MB);
    const run = () => this.run({ op: "parse", data, name, memoryMb, ...(this.maxChars ? { maxChars: this.maxChars } : {}) }, name, parseTimeout(data.length, this.timeoutMs));
    const turn = large ? this.largeArchive.then(run) : run();
    if (large) {
      this.largeWaiting++;
      this.largeArchive = turn.catch(() => {}).finally(() => this.largeWaiting--);
    }
    const { value, attachments } = await turn;
    return { ...(value as Omit<ParseResult, "attachments">), attachments };
  }

  /** PNG images of PDF pages (1-based numbers), for the OCR phase of the pipeline. */
  async render(data: Buffer, pages: number[], scale?: number): Promise<Buffer[]> {
    const memoryMb = this.memoryMb + Math.round((2 * data.length) / MB);
    const { value } = await this.run({ op: "render", data, pages, memoryMb, ...(scale ? { scale } : {}) }, "PDF");
    return (value as Uint8Array[]).map(buffer);
  }

  get stats() {
    return { threads: this.slots.size, queued: this.queue.length, completed: this.completed };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const j of this.queue.splice(0)) j.reject(new Error("parser pool closed"));
    await Promise.all(
      [...this.slots].map(
        (s) =>
          new Promise<void>((res) => {
            clearTimeout(s.idle);
            if (s.child.exitCode !== null || s.child.signalCode !== null) return res();
            s.child.once("exit", () => res());
            s.child.kill("SIGKILL");
          }),
      ),
    );
  }

  private run(task: Task, name: string, timeoutMs = this.timeoutMs): Promise<Done> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("parser pool closed"));
      this.queue.push({ task, name, timeoutMs, resolve, reject });
      this.next();
    });
  }

  private next(): void {
    if (!this.queue.length) return;
    const free = [...this.slots].find((s) => !s.busy);
    if (!free && this.slots.size >= this.max) return;
    this.work(free ?? this.start(), this.queue.shift()!);
  }

  private start(): Slot {
    const env = Object.fromEntries(CHILD_ENV.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]])));
    // the child loads TypeScript through tsx, like the main process
    const child = fork(path.join(HERE, "worker.ts"), [], { cwd: HERE, env, serialization: "advanced", execArgv: ["--import", "tsx", `--max-old-space-size=${this.memoryMb}`] });
    const slot: Slot = { child, busy: false };
    this.slots.add(slot);
    child.on("exit", () => this.drop(slot));
    child.on("error", () => this.drop(slot));
    return slot;
  }

  private drop(slot: Slot): void {
    clearTimeout(slot.idle);
    this.slots.delete(slot);
  }

  private retire(slot: Slot): void {
    this.drop(slot);
    slot.child.kill("SIGKILL");
  }

  private work(slot: Slot, job: Job): void {
    const { child } = slot;
    clearTimeout(slot.idle);
    slot.busy = true;
    child.ref();
    child.channel?.ref();
    const attachments: Attachment[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, job.timeoutMs);
    const settle = (f: () => void) => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
      f();
      this.next();
    };
    const onMessage = (m: Reply) => {
      if ("attachment" in m) {
        // the raw store takes a plain Uint8Array for a stream
        attachments.push({ ...m.attachment, data: buffer(m.attachment.data) });
        return;
      }
      this.completed++;
      slot.busy = false;
      // an idle process does not keep the server (or a command) from ending
      child.unref();
      child.channel?.unref();
      // memory not given back yet would count against the next file
      if (m.heavy) this.retire(slot);
      else slot.idle = setTimeout(() => this.retire(slot), IDLE_MS).unref();
      settle(() => {
        if ("unsupported" in m) job.reject(new UnsupportedFormatError(m.unsupported));
        else if ("error" in m) job.reject(new Error(m.error));
        else job.resolve({ value: m.value, attachments });
      });
    };
    const onExit = (_code: number | null, signal: NodeJS.Signals | null) => {
      this.drop(slot);
      settle(() => {
        if (this.closed) job.reject(new Error("parser pool closed"));
        else if (timedOut) job.reject(new Error(`Analisi interrotta: "${job.name}" ha superato ${Math.round(job.timeoutMs / 1000)} s.`));
        else if (signal === "SIGTERM" || signal === "SIGINT") job.reject(new Error("parser process stopped"));
        else job.reject(new Error(`Analisi interrotta: "${job.name}" richiede troppa memoria.`));
      });
    };
    const onError = (e: Error) => {
      this.retire(slot);
      settle(() => job.reject(e));
    };
    child.on("message", onMessage);
    child.on("exit", onExit);
    child.on("error", onError);
    // not sent (the process is gone, or goes now): `onExit` answers
    child.send(job.task, (e) => void (e && child.kill("SIGKILL")));
  }
}
