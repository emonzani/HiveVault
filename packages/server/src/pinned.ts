/**
 * Pinned questions: a person keeps a question, the local model answers it, and the night
 * answers it again when its sources change.
 *
 * - The answer uses what the person may read, up to "segreto": "personale" content never enters a
 *   stored answer (invariant 19). Every read checks the sources again under the person's rights: a
 *   sentence whose source they no longer read comes back without its text.
 * - A sentence without a valid citation is not stored (invariant 13).
 * - The night compares a fingerprint made with SQL only (versions of the cited sources, and of what
 *   else talks about the same subject): when it is equal, no model runs, not even the embeddings.
 */
import { createHash } from "node:crypto";
import type { AuditLog } from "@cb/auth";
import { DATA_RULE, dataBlock, ftsText, namesInQuery, readPage, withReader, type Principal, type SearchEngine } from "@cb/brain";
import type { Sql, TransactionSql } from "@cb/db";
import { inWindow, nextWindowStart, nightOf } from "@cb/hive";
import type { ModelDispatcher } from "@cb/models";
import { createLogger, newId } from "@cb/shared";
import { defineTask, submitTask } from "@cb/tasks";

const log = createLogger("pinned");

/** Questions one person can keep. */
export const MAX_PINNED = 20;
/** "segreto": the highest level of a source of a stored answer. */
const MAX_LEVEL = 3;
/** Tokens of pages and documents given to the model for one question. */
const CONTEXT_TOKENS = 3000;
/** Pages and documents about the subject that the fingerprint follows (the newest). */
const WATCHED = 500;

export class PinnedError extends Error {
  constructor(readonly code: "limit" | "vaults", message: string) {
    super(message);
  }
}

export interface PinnedSentence {
  /** null: a source was withdrawn, or the person no longer reads it. */
  text: string | null;
  state: "current" | "changed" | "withdrawn";
  cites: { id: string; kind: "page" | "source"; part: string | null; title: string }[];
}
export interface PinnedQuestion {
  id: string;
  question: string;
  vaults: string[];
  status: "waiting" | "answered" | "unknown" | "failed";
  createdAt: Date;
  checkedAt: Date | null;
  answeredAt: Date | null;
  changedAt: Date | null;
  sentences: PinnedSentence[];
}

interface Cite {
  ref: string;
  part: string | null;
  version: string;
}
interface Ref {
  id: string;
  kind: "page" | "source";
  title: string;
  version: string;
  classification: number;
}

/** What a stored answer may use of the rights of a person. */
const readerFor = (r: Principal, vaults: string[] = []): Principal => ({
  id: r.id,
  vaults: vaults.length ? r.vaults.filter((v) => vaults.includes(v)) : r.vaults,
  clearance: Math.min(r.clearance, MAX_LEVEL),
});

/** Cited pages and documents the reader sees now. */
async function refs(tx: TransactionSql, ids: string[]): Promise<Map<string, Ref>> {
  if (!ids.length) return new Map();
  const rows = await tx<Ref[]>`
    select id, 'page' as kind, title, version::text, classification from pages where id = any(${ids})
    union all
    select id, 'source', coalesce(title, name), coalesce(extracted_sha, sha256), classification from sources where id = any(${ids})`;
  return new Map(rows.map((r) => [r.id, r]));
}

/** The end of an abbreviation or an initial, not of a sentence: "Alfa S.p.A. Roma", "art. 5". */
const ABBREVIATION = /(?:^|[\s(])(?:(?:\p{L}\.){2,}|(?:\p{L}+\.)+\p{L}\.|\p{Lu}\.|(?:sig|sigg|dott|ing|avv|geom|art|artt|n|nr|num|pag|cfr|ca|es|tel|soc|spett)\.)$/iu;
const CITE = /\^\[([^\]\n]+)\]/g;
const segmenter = new Intl.Segmenter("it", { granularity: "sentence" });

/**
 * The sentences of an answer, each with its citations. A citation written after the full stop
 * belongs to the sentence before it.
 */
export function splitAnswer(answer: string): { text: string; cites: string[] }[] {
  const out: { text: string; cites: string[] }[] = [];
  for (const raw of answer.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, "").split(/\n+/)) {
    // the citation goes before the full stop, so that the two are not split apart
    const line = raw
      .replace(/^\s*(?:[-*•]|\d+[.)]|#+)\s+/, "")
      .replace(/([.!?]+)((?:\s*\^\[[^\]\n]+\])+)/g, (_, end: string, cites: string) => `${cites}${end} `);
    let part = "";
    const close = () => {
      const cites = [...part.matchAll(CITE)].map((m) => m[1]!.trim());
      const text = part.replace(CITE, "").replace(/\*\*|__|`/g, "").replace(/\s+([.,;:!?])/g, "$1").replace(/\s+/g, " ").trim();
      if (/[\p{L}\p{N}]/u.test(text)) out.push({ text: text.slice(0, 1000), cites: [...new Set(cites)] });
      part = "";
    };
    for (const { segment } of segmenter.segment(line)) {
      part += segment;
      if (!ABBREVIATION.test(part.replace(CITE, "").trimEnd())) close();
    }
    close();
  }
  return out;
}

export interface PinnedDeps {
  sql: Sql;
  search: SearchEngine;
  dispatcher: ModelDispatcher;
  /** The reader of a person (`Access.readerOf`), null when the person no longer acts. */
  readerOf: (principalId: string) => Promise<Principal | null>;
  audit?: Pick<AuditLog, "write">;
  /** Window and budget of the night, the same as the dream cycle. */
  night: () => { window: string; minutes: number; tokens: number; useModel: boolean };
  now?: () => Date;
  /** Questions of one person (default 20). */
  max?: number;
  /** Task names (tests). */
  names?: { answer: string; night: string };
}

type Outcome = { result: "gone" | "same" | "no_model" | "answered" | "unknown"; tokens: number };

export class PinnedQuestions {
  private busy = false;
  readonly answerTask;
  readonly nightTask;

  constructor(private readonly d: PinnedDeps) {
    this.answerTask = this.defineAnswer();
    this.nightTask = this.defineNight();
  }

  // -------------------------------------------------------------------------
  // For the person
  // -------------------------------------------------------------------------

  async pin(reader: Principal, question: string, vaults: string[] = []): Promise<string> {
    const mine = readerFor(reader);
    if (vaults.some((v) => !mine.vaults.includes(v))) throw new PinnedError("vaults", "Vault non trovato o non accessibile.");
    const id = newId("pin");
    const max = this.d.max ?? MAX_PINNED;
    await this.d.sql.begin(async (tx) => {
      // the lock makes two requests at the same time count each other
      await tx`select id from principals where id = ${reader.id} for update`;
      const [c] = await tx<{ n: number }[]>`select count(*)::int as n from pinned_questions where principal_id = ${reader.id}`;
      if (c!.n >= max) throw new PinnedError("limit", `Puoi fissare al massimo ${max} domande. Togline una per aggiungerne un'altra.`);
      await tx`insert into pinned_questions (id, principal_id, question, vaults) values (${id}, ${reader.id}, ${question}, ${[...new Set(vaults)]})`;
    });
    await submitTask(this.d.sql, this.answerTask, { id }, { requestId: `pinned:${id}`, priority: 2 });
    return id;
  }

  async unpin(principalId: string, id: string): Promise<boolean> {
    const r = await this.d.sql`delete from pinned_questions where id = ${id} and principal_id = ${principalId}`;
    return r.count > 0;
  }

  /** The questions of a person with their answers, each source checked again under the rights the person has now. */
  async list(reader: Principal): Promise<PinnedQuestion[]> {
    const rows = await this.d.sql<Omit<PinnedQuestion, "sentences">[]>`
      select id, question, vaults, status, created_at as "createdAt", checked_at as "checkedAt", answered_at as "answeredAt", changed_at as "changedAt"
      from pinned_questions where principal_id = ${reader.id} order by created_at, id`;
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const sentences = await this.d.sql<{ q: string; seq: number; text: string }[]>`
      select question_id as q, seq, text from pinned_sentences where question_id = any(${ids}) order by question_id, seq`;
    const cites = await this.d.sql<(Cite & { q: string; seq: number })[]>`
      select question_id as q, seq, ref, part, version from pinned_cites where question_id = any(${ids}) order by question_id, seq, ord`;
    const seen = await withReader(this.d.sql, readerFor(reader), (tx) => refs(tx, [...new Set(cites.map((c) => c.ref))]));
    return rows.map((r) => ({
      ...r,
      sentences: sentences
        .filter((s) => s.q === r.id)
        .map((s) => {
          const own = cites.filter((c) => c.q === r.id && c.seq === s.seq);
          const gone = !own.length || own.some((c) => !seen.has(c.ref));
          return {
            text: gone ? null : s.text,
            state: gone ? ("withdrawn" as const) : own.some((c) => seen.get(c.ref)!.version !== c.version) ? ("changed" as const) : ("current" as const),
            cites: own.flatMap((c) => {
              const x = seen.get(c.ref);
              return x ? [{ id: x.id, kind: x.kind, part: c.part, title: x.title }] : [];
            }),
          };
        }),
    }));
  }

  // -------------------------------------------------------------------------
  // The answer
  // -------------------------------------------------------------------------

  private modelUp(): boolean {
    return this.d.dispatcher.snapshot().endpoints.some((e) => e.kind === "chat" && e.status === "up");
  }

  /**
   * Versions of the cited sources and of every other page or document about the subject: the words of
   * the question, its proper names, the titles of the cited pages. null when one changed after `since`.
   */
  private async fingerprint(reader: Principal, question: string, cited: string[], since?: Date): Promise<string | null> {
    return withReader(this.d.sql, reader, async (tx) => {
      const known = await refs(tx, cited);
      const phrases = [...new Set([...namesInQuery(question), ...[...known.values()].filter((r) => r.kind === "page").map((r) => r.title)])].filter((p) => p.length > 2).slice(0, 20);
      const match = (fn: string, n: number) => ["italian", "english", "simple"].map((c) => `${fn}('${c}', $${n})`).join(" || ");
      // written inline: only so the full-text index is used (see search.ts)
      const q = [match("websearch_to_tsquery", 2), ...phrases.map((_, i) => match("phraseto_tsquery", 3 + i))].join(" || ");
      const rows = await tx.unsafe<{ id: string; version: string; at: Date }[]>(
        `with hit as (select distinct page_id, source_id from chunks where vault_id = any($1) and tsv @@ (${q}))
         select p.id, p.version::text, p.updated_at as at from pages p where p.id in (select page_id from hit)
         union all
         select s.id, coalesce(s.extracted_sha, s.sha256), s.created_at from sources s where s.id in (select source_id from hit)
         order by 1 desc limit ${WATCHED}`,
        [reader.vaults, ftsText(question), ...phrases] as never[],
      );
      if (since && rows.some((r) => r.at >= since)) return null;
      const all = [...cited.map((id) => `${id}=${known.get(id)?.version ?? "-"}`), ...rows.map((r) => `${r.id}=${r.version}`)];
      return createHash("sha256").update([...new Set(all)].sort().join("\n")).digest("hex");
    });
  }

  /** Pages and parts of documents for the model, with the version of each one. */
  private async gather(reader: Principal, question: string, questionId: string) {
    const blocks: string[] = [];
    const sources = new Map<string, Cite>();
    const found = await this.d.search.search(reader, question, { limit: 8, maxTokens: 4000, rerank: true });
    let used = 0;
    for (const h of found.hits) {
      if (used >= CONTEXT_TOKENS) break;
      if (h.kind === "page") {
        const page = await readPage(this.d.sql, reader, h.id, { maxTokens: Math.min(1200, CONTEXT_TOKENS - used), query: question });
        if (!page) continue;
        blocks.push(dataBlock("pagina", page.content, { id: page.id }));
        sources.set(page.id, { ref: page.id, part: null, version: String(page.version) });
        used += page.contentTokens;
        this.d.audit?.write({ principalId: reader.id, action: "page.read", resource: page.id, data: { classification: page.classification, tokens: page.contentTokens, via: "pinned", question: questionId } });
      } else {
        const ids = h.chunks.slice(0, 2).map((c) => c.id);
        const parts = await withReader(this.d.sql, reader, (tx) => tx<{ id: string; text: string; tokens: number; version: string }[]>`
          select c.id, c.text, c.tokens, coalesce(s.extracted_sha, s.sha256) as version from chunks c join sources s on s.id = c.source_id
          where c.vault_id = any(${reader.vaults}) and c.id = any(${ids}) order by c.ord`);
        for (const p of parts) {
          const cite = p.id.replace(/:(\d+)$/, "#c$1");
          blocks.push(dataBlock("fonte", p.text, { id: cite, documento: h.title }));
          sources.set(cite, { ref: h.id, part: cite.split("#")[1] ?? null, version: p.version });
          used += p.tokens;
        }
        if (parts.length) this.d.audit?.write({ principalId: reader.id, action: "source.read", resource: h.id, data: { classification: h.classification, via: "pinned", question: questionId } });
      }
    }
    return { blocks, sources };
  }

  /** Answers a question again when its sources changed. */
  async refresh(id: string, signal?: AbortSignal): Promise<Outcome> {
    const now = this.d.now ?? (() => new Date());
    const [q] = await this.d.sql<{ principalId: string; question: string; vaults: string[]; status: string; fingerprint: string | null }[]>`
      select principal_id as "principalId", question, vaults, status, fingerprint from pinned_questions where id = ${id}`;
    const person = q && (await this.d.readerOf(q.principalId));
    if (!q || !person) return { result: "gone", tokens: 0 };
    const reader = readerFor(person, q.vaults);
    const old = await this.d.sql<{ text: string; refs: string[] | null }[]>`
      select s.text, array_agg(c.ref) filter (where c.ref is not null) as refs from pinned_sentences s left join pinned_cites c using (question_id, seq)
      where s.question_id = ${id} group by s.seq, s.text order by s.seq`;
    const started = new Date();
    const oldRefs = [...new Set(old.flatMap((s) => s.refs ?? []))].sort();
    if (q.fingerprint && q.fingerprint === (await this.fingerprint(reader, q.question, oldRefs))) {
      await this.d.sql`update pinned_questions set checked_at = ${now()} where id = ${id}`;
      return { result: "same", tokens: 0 };
    }
    if (!this.modelUp()) return { result: "no_model", tokens: 0 };

    const { blocks, sources } = reader.vaults.length ? await this.gather(reader, q.question, id) : { blocks: [], sources: new Map<string, Cite>() };
    let tokens = 0;
    let answer: { text: string; cites: Cite[] }[] = [];
    if (blocks.length) {
      const res = await this.d.dispatcher.chat(
        {
          messages: [
            {
              role: "system",
              content:
                "Rispondi alla domanda solo con le informazioni fornite tra i tag. Scrivi una frase per riga, senza titoli né elenchi. " +
                "Ogni frase finisce con la citazione della sua fonte, ^[id], con l'id del tag da cui viene: una frase senza citazione viene scartata. " +
                "Se le fonti riportano valori diversi per la stessa informazione, dillo e indica il valore più recente. Se la risposta non c'è, scrivi solo: NON SO. Rispondi in italiano, in modo breve. " + DATA_RULE,
            },
            { role: "user", content: `${blocks.join("\n\n")}\n\nDomanda: ${q.question}` },
          ],
          maxTokens: 700,
          temperature: 0,
          thinking: false,
        },
        { priority: 2, ...(signal ? { signal } : {}) },
      );
      tokens = res.usage.promptTokens + res.usage.completionTokens;
      answer = splitAnswer(res.content).flatMap((s) => {
        const cites = s.cites.flatMap((c) => sources.get(c) ?? sources.get(c.split("#")[0]!) ?? []);
        return cites.length ? [{ text: s.text, cites: [...new Set(cites)] }] : [];
      });
    }

    const cited = [...new Set(answer.flatMap((s) => s.cites.map((c) => c.ref)))].sort();
    // what arrived while the model was writing is looked at the next night
    const fingerprint = await this.fingerprint(reader, q.question, cited, started);
    const changed = q.status !== "waiting" && q.status !== "failed" && old.map((s) => s.text).join("\n") !== answer.map((s) => s.text).join("\n");
    const status = answer.length ? "answered" : "unknown";
    const at = now();
    const saved = await this.d.sql.begin(async (tx) => {
      const r = await tx`
        update pinned_questions set status = ${status}, fingerprint = ${fingerprint}, checked_at = ${at}, answered_at = ${at},
               changed_at = case when ${changed} then ${at}::timestamptz else changed_at end
        where id = ${id}`;
      if (!r.count) return false; // taken away meanwhile
      await tx`delete from pinned_sentences where question_id = ${id}`;
      for (const [seq, s] of answer.entries()) {
        await tx`insert into pinned_sentences (question_id, seq, text) values (${id}, ${seq}, ${s.text})`;
        for (const [ord, c] of s.cites.entries()) {
          await tx`insert into pinned_cites (question_id, seq, ord, ref, part, version) values (${id}, ${seq}, ${ord}, ${c.ref}, ${c.part}, ${c.version})`;
        }
      }
      // a source deleted while the model was writing: its trigger ran before these rows existed
      await tx`
        update pinned_sentences s set text = '' from pinned_cites c
        where s.question_id = ${id} and c.question_id = s.question_id and c.seq = s.seq
          and not exists (select 1 from pages p where p.id = c.ref) and not exists (select 1 from sources x where x.id = c.ref)`;
      return true;
    });
    return { result: saved ? status : "gone", tokens };
  }

  // -------------------------------------------------------------------------
  // Tasks
  // -------------------------------------------------------------------------

  /** The first answer, soon after the question. One at a time: the chat model serves everybody. */
  private defineAnswer() {
    return defineTask<{ id: string }, Record<string, never>, { result: string }>({
      name: this.d.names?.answer ?? "pinned-answer",
      version: 1,
      firstPhase: "answer",
      maxAttempts: 3,
      initial: () => ({}),
      phases: {
        answer: async (ctx) => {
          if (this.busy) return ctx.sleepUntil(new Date(Date.now() + 5_000), "answer", {});
          this.busy = true;
          try {
            // without a chat model the question waits for the night
            return ctx.done({ result: (await this.refresh(ctx.task.input.id, ctx.signal)).result });
          } finally {
            this.busy = false;
          }
        },
      },
    });
  }

  /**
   * One task for the whole installation: in every night window it looks at all the questions, the
   * ones not checked for longest first, within the time and the tokens of a night. What is left
   * comes first the next night.
   */
  private defineNight() {
    const now = this.d.now ?? (() => new Date());
    interface Night {
      night: string | null;
      start: string | null;
      tokens: number;
    }
    return defineTask<Record<string, never>, Night, null>({
      name: this.d.names?.night ?? "pinned-night",
      version: 1,
      firstPhase: "tick",
      initial: () => ({ night: null, start: null, tokens: 0 }),
      phases: {
        tick: async (ctx) => {
          const t = now();
          const n = this.d.night();
          const later = () => ctx.sleepUntil(nextWindowStart(t, n.window), "tick", ctx.task.state);
          if (!inWindow(t, n.window) || !n.useModel) return later();
          const night = nightOf(t, n.window);
          let s = ctx.task.state.night === night ? ctx.task.state : { night, start: null, tokens: 0 };
          if (!s.start) {
            // after the cycles of the vaults, which compile the documents of the day; they can take
            // the whole night, so the questions do not wait beyond the half of the window
            const [d] = await this.d.sql<{ n: number }[]>`select count(*)::int as n from dream_runs where status = 'running' and night = ${night}`;
            const half = new Date(t.getTime() + (nextWindowStart(t, n.window).getTime() - t.getTime() - 86_400_000) + windowMs(n.window) / 2);
            if (d!.n && t < half) return ctx.sleepUntil(new Date(Math.min(half.getTime(), t.getTime() + 600_000)), "tick", s);
            s = { ...s, start: t.toISOString() };
          }
          const start = new Date(s.start!);
          for (let i = 0; i < 25; i++) {
            ctx.signal.throwIfAborted();
            if (!inWindow(now(), n.window) || now().getTime() - start.getTime() > n.minutes * 60_000 || s.tokens > n.tokens) return ctx.sleepUntil(nextWindowStart(now(), n.window), "tick", s);
            const [q] = await this.d.sql<{ id: string }[]>`
              select id from pinned_questions where checked_at is null or checked_at < ${start} order by checked_at nulls first, id limit 1`;
            if (!q) return ctx.sleepUntil(nextWindowStart(now(), n.window), "tick", s);
            let out: Outcome = { result: "gone", tokens: 0 };
            try {
              out = await this.refresh(q.id, ctx.signal);
            } catch (e) {
              ctx.signal.throwIfAborted();
              log.warn("pinned question not answered", { id: q.id, error: String((e as Error).message ?? e).slice(0, 300) });
              await this.d.sql`update pinned_questions set status = case when answered_at is null then 'failed' else status end where id = ${q.id}`;
            }
            // a model that is down can come back in the same night
            if (out.result === "no_model") return ctx.sleepUntil(new Date(now().getTime() + 900_000), "tick", s);
            // every other outcome counts as looked at, or the night would stop on this question
            await this.d.sql`update pinned_questions set checked_at = ${now()} where id = ${q.id} and (checked_at is null or checked_at < ${start})`;
            if (out.tokens) return ctx.next("tick", { ...s, tokens: s.tokens + out.tokens });
          }
          return ctx.next("tick", s);
        },
      },
    });
  }
}

/** Length of the night window. */
function windowMs(w: string): number {
  const [a = 0, b = 0] = w.split("-").map((x) => Number(x.split(":")[0]) * 60 + Number(x.split(":")[1]));
  return (((b - a + 1440) % 1440) || 1440) * 60_000;
}

/** Answers that changed since a date, for the digest: the question only when all its sources are up to `max`. */
export async function changedAnswers(sql: Sql, reader: Principal, since: Date, max: number): Promise<{ shown: string[]; hidden: number }> {
  const rows = await sql<{ id: string; question: string; refs: string[] | null }[]>`
    select q.id, q.question, array_agg(distinct c.ref) filter (where c.ref is not null) as refs
    from pinned_questions q left join pinned_cites c on c.question_id = q.id
    where q.principal_id = ${reader.id} and q.changed_at >= ${since} group by q.id order by q.created_at`;
  if (!rows.length) return { shown: [], hidden: 0 };
  const seen = await withReader(sql, readerFor(reader), (tx) => refs(tx, [...new Set(rows.flatMap((r) => r.refs ?? []))]));
  const shown = rows.filter((r) => (r.refs ?? []).every((x) => (seen.get(x)?.classification ?? Infinity) <= max)).map((r) => r.question);
  return { shown, hidden: rows.length - shown.length };
}
