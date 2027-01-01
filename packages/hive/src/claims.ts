/**
 * Claims (plan §3.2, §3.5): atomic statements taken from the "Stato attuale" (compiled truth)
 * of a page. One bullet gives one claim:
 *
 *   - Referente tecnico: [[Nome Cognome]] ^[src#c0]              → predicate "referente tecnico"
 *   - Usa [[Azienda esempio]] con **250 postazioni** ^[…]        → predicate "postazioni", value "250"
 *   - Il cliente valuta il rinnovo anticipato                     → note (predicate "_"): never a conflict
 *
 * The extraction is deterministic: compiled pages follow the "Label: value" convention of the
 * compiler prompt, so the same page gives the same claims every night. `syncClaims` keeps the
 * table equal to the pages: new bullets become claims, removed bullets are retracted, and the
 * retraction reaches the hive at the next promotion.
 */
import { createHash } from "node:crypto";
import type { Sql } from "@cb/db";
import { extractCitations, maskCode, normalizeTitle, PERSONAL, sections, stripCitations } from "@cb/brain";
import { createLogger, newId } from "@cb/shared";
import { recordHistory } from "./history.ts";

const log = createLogger("claims");

export const NOTE = "_";

export interface ExtractedClaim {
  blockId: string;
  predicate: string;
  /** Value as written (wikilinks kept, citations and emphasis removed). */
  value: string;
  valueNorm: string;
  cites: string[];
  observedAt: string | null;
}

const LINE_BREAK = /[\n\r\u2028\u2029]/;
/** Characters of a predicate and of a normalized value: both are in an index, whose entries have a limit. */
const MAX_PREDICATE = 120;
const MAX_NORM = 500;

/** The value as compared and indexed: a long one is cut and keeps its hash, so two long values differ. */
const indexed = (norm: string) => (norm.length <= MAX_NORM ? norm : `${norm.slice(0, MAX_NORM - 25)} ${claimHash(norm)}`);

const CURRENT = /^(stato attuale|stato|current state|summary|sintesi)$/i;

/** Labels with the same meaning share one predicate. */
const SYNONYMS: Record<string, string> = {
  "numero di postazioni": "postazioni",
  "posti": "postazioni",
  "licenze": "postazioni",
  "seats": "postazioni",
  "rinnovo del contratto": "rinnovo",
  "scadenza del contratto": "rinnovo",
  "scadenza": "rinnovo",
  "data di rinnovo": "rinnovo",
  "referente it": "referente tecnico",
  "contatto tecnico": "referente tecnico",
  "contatto commerciale": "referente commerciale",
  "responsabile del progetto": "responsabile",
  "project manager": "responsabile",
  "pm": "responsabile",
  "db": "database",
  "consegna": "consegna prevista",
  "data di consegna": "consegna prevista",
};

/**
 * Synonyms of more than one word also as the start of a label (M18): the extraction writes the
 * product in the label of a contract fact ("Numero di postazioni Orbit Analytics"), which is the
 * predicate "postazioni orbit analytics" of "Postazioni Orbit Analytics". One-word synonyms stay
 * exact: "posti auto" is not "postazioni auto".
 */
const PREFIXES = Object.keys(SYNONYMS)
  .filter((k) => k.includes(" "))
  .sort((a, b) => b.length - a.length);

/** Wikilinks become their label. No part of a link holds "[": a run of unclosed "[[" is read once. */
const linkText = (s: string) => s.replace(/!?\[\[([^[\]|#]*)(?:#[^[\]|]*)?(?:\|([^[\]]*))?\]\]/g, (_m, t: string, d?: string) => d ?? t);

export function normalizePredicate(label: string): string {
  const n = normalizeTitle(linkText(label));
  if (SYNONYMS[n]) return SYNONYMS[n];
  const k = PREFIXES.find((p) => n.startsWith(`${p} `));
  return k ? `${SYNONYMS[k]}${n.slice(k.length)}` : n;
}

/** Plain text of a value: wikilinks become their label, numbers lose thousand separators. */
export function normalizeValue(value: string): string {
  const plain = linkText(value)
    .replace(/(\d)[.\s](?=\d{3}\b)/g, "$1")
    .replace(/(\d),(\d)/g, "$1.$2");
  return normalizeTitle(plain);
}

const ISO = /\b(\d{4})-(\d{2})-(\d{2})\b/;
const IT = /\b(\d{2})\/(\d{2})\/(\d{4})\b/;
/** The day when it exists in the calendar: "2024-13-45" is a code, and Postgres refuses it as a date. */
function realDate(y: string, m: string, d: string): string | null {
  const day = `${y}-${m}-${d}`;
  const t = new Date(`${day}T00:00:00Z`);
  return y !== "0000" && !Number.isNaN(t.getTime()) && t.toISOString().startsWith(day) ? day : null;
}
function dateOf(text: string): string | null {
  const a = ISO.exec(text);
  if (a) return realDate(a[1]!, a[2]!, a[3]!);
  const b = IT.exec(text);
  return b ? realDate(b[3]!, b[2]!, b[1]!) : null;
}

/** "250 postazioni", "1.200 utenti": a number followed by a counted noun. */
const COUNT = /(?<![\w.,])(\d{1,3}(?:[.\s]\d{3}){1,8}|\d+)\s+(?:\*\*)?([a-zàèéìòù][a-zàèéìòù]{3,})/i;
/** Nouns that follow a number but do not name what is counted. */
const NOT_COUNTED = new Set(["euro", "mese", "mesi", "anni", "anno", "giorni", "giorno", "volte", "percento", "circa", "settimane", "ore"]);

export function extractClaims(body: string): ExtractedClaim[] {
  const masked = maskCode(body);
  const out: ExtractedClaim[] = [];
  const seen = new Set<string>();
  for (const s of sections(masked)) {
    if (!CURRENT.test(s.title)) continue;
    const text = body.slice(s.start, s.end);
    // every line break of a regex, so that "." takes the rest of the line at the first try: the
    // spaces are not read again for each of them (linear time on a long run of spaces)
    for (const line of text.split(LINE_BREAK)) {
      const m = /^[-*+]\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(line.trimStart());
      if (!m) continue;
      const raw = m[1]!;
      const cites = extractCitations(raw).map((c) => c.ref);
      const clean = stripCitations(raw)
        .replace(/\*\*|__/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!clean) continue;
      let predicate = NOTE;
      let value = clean;
      const kv = /^([^:[\]]{2,60}?):\s+(.+)$/.exec(clean);
      if (kv) {
        predicate = normalizePredicate(kv[1]!);
        value = kv[2]!.trim();
      } else {
        const c = COUNT.exec(clean);
        if (c && !NOT_COUNTED.has(c[2]!.toLowerCase())) {
          predicate = normalizePredicate(c[2]!);
          value = c[1]!;
        }
      }
      predicate = predicate.slice(0, MAX_PREDICATE).trim();
      const valueNorm = indexed(normalizeValue(value));
      if (!predicate || !valueNorm) continue;
      const key = `${predicate}\u0000${valueNorm}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ blockId: s.id, predicate, value, valueNorm, cites, observedAt: dateOf(clean) });
    }
  }
  return out;
}

export interface SyncResult {
  pages: number;
  added: number;
  retracted: number;
  kept: number;
  /** Pages the database refused (e.g. a value it cannot store): logged, and tried again next time. */
  failed: number;
}

/** An error the data causes, not the connection: bad value (22), constraint (23), limit such as an index entry too long (54). */
export function isDataError(e: unknown): boolean {
  return /^(22|23|54)[0-9A-Z]{3}$/.test(String((e as { code?: unknown } | null)?.code ?? ""));
}

/**
 * Brings the claims of some pages in line with their text. Pages: explicit ids, or the pages
 * of the vaults changed since their last sync (`pages.claims_at`, partial index).
 */
export async function syncClaims(sql: Sql, o: { vaultIds: string[]; pageIds?: string[]; limit?: number }): Promise<SyncResult> {
  const res: SyncResult = { pages: 0, added: 0, retracted: 0, kept: 0, failed: 0 };
  type Row = { id: string; vaultId: string; title: string; body: string; classification: number; visibility: number; confidence: number | null; updatedAt: string; generated: boolean };
  const pages = o.pageIds
    ? await sql<Row[]>`
        select id, vault_id as "vaultId", title, body, classification, visibility, confidence, updated_at::text as "updatedAt",
               (frontmatter ? 'hive_subject' or path like '\\_inbox/%') as generated
        from pages where id = any(${o.pageIds})`
    : await sql<Row[]>`
        select id, vault_id as "vaultId", title, body, classification, visibility, confidence, updated_at::text as "updatedAt",
               (frontmatter ? 'hive_subject' or path like '\\_inbox/%') as generated
        from pages
        where vault_id = any(${o.vaultIds}) and (claims_at is null or claims_at < updated_at)
        order by id limit ${o.limit ?? 5000}`;
  // claims of deleted pages go with them (on delete cascade)
  for (const p of pages) {
    res.pages++;
    // "personale": never promoted, no claims at all (not even retracted ones with its text)
    if (p.classification === PERSONAL) {
      const r = await sql`delete from claims where page_id = ${p.id}`;
      res.retracted += r.count;
      await sql`delete from claim_history where page_id = ${p.id}`;
      await sql`update pages set claims_at = ${p.updatedAt}::text::timestamptz where id = ${p.id}`;
      continue;
    }
    const extracted = extractClaims(p.body);
    const found = await withSourceDates(sql, extracted);
    const values = p.generated ? [] : extracted.filter((c) => c.predicate !== NOTE);
    const written = await documentDates(sql, values.flatMap((c) => c.cites));
    const write = sql.begin(async (tx) => {
      const old = await tx<{ id: string; predicate: string; valueNorm: string; status: string }[]>`
        select id, predicate, value_norm as "valueNorm", status from claims where page_id = ${p.id}`;
      const byKey = new Map(old.map((c) => [`${c.predicate}\u0000${c.valueNorm}`, c]));
      const subjectNorm = normalizeTitle(p.title);
      for (const c of found) {
        const prev = byKey.get(`${c.predicate}\u0000${c.valueNorm}`);
        byKey.delete(`${c.predicate}\u0000${c.valueNorm}`);
        if (prev) {
          await tx`
            update claims set status = 'active', value = ${c.value}, block_id = ${c.blockId}, cites = ${c.cites}, observed_at = ${c.observedAt},
                   subject = ${p.title}, subject_norm = ${subjectNorm}, classification = ${p.classification}, visibility = ${p.visibility},
                   confidence = ${p.confidence}, updated_at = now()
            where id = ${prev.id}`;
          res.kept++;
        } else {
          await tx`
            insert into claims (id, vault_id, page_id, block_id, subject, subject_norm, predicate, value, value_norm, cites, observed_at,
                                confidence, classification, visibility)
            values (${newId("clm")}, ${p.vaultId}, ${p.id}, ${c.blockId}, ${p.title}, ${subjectNorm}, ${c.predicate}, ${c.value}, ${c.valueNorm},
                    ${c.cites}, ${c.observedAt}, ${p.confidence}, ${p.classification}, ${p.visibility})`;
          res.added++;
        }
      }
      // bullets no longer on the page: retracted (kept for the history of the conflicts)
      const gone = [...byKey.values()].filter((c) => c.status === "active").map((c) => c.id);
      if (gone.length) {
        await tx`update claims set status = 'retracted', updated_at = now() where id = any(${gone})`;
        res.retracted += gone.length;
      }
      await recordHistory(tx as unknown as Sql, p, values.map((c) => ({ ...c, documentDate: newest(c.cites, written) })));
      // the page is synced as of the text read above (a later edit is picked up next time);
      // the time goes back as text: a timestamptz parameter would pass through a JS Date and lose the microseconds
      await tx`update pages set claims_at = ${p.updatedAt}::text::timestamptz where id = ${p.id}`;
    });
    try {
      await write;
    } catch (e) {
      // the text of one page does not stop the others
      if (!isDataError(e)) throw e;
      res.failed++;
      log.warn("claims of a page not written", { pageId: p.id, error: (e as Error).message.slice(0, 200) });
    }
  }
  return res;
}

export const claimHash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);

/**
 * M18: a claim without a date in its text is observed when its newest cited document was written
 * (`sources.meta.date` or `meta.created`, the dates the compiler orders values by). The conflict
 * blocks of the hive then say which value is more recent.
 */
export async function withSourceDates(sql: Sql, claims: ExtractedClaim[]): Promise<ExtractedClaim[]> {
  const dates = await documentDates(sql, claims.filter((c) => !c.observedAt).flatMap((c) => c.cites), true);
  return claims.map((c) => {
    const d = c.observedAt ? null : newest(c.cites, dates);
    return d ? { ...c, observedAt: d } : c;
  });
}

/** Dates of the cited documents by id. `uploads`: a document without a date of its own has the day it arrived. */
async function documentDates(sql: Sql, cites: string[], uploads = false): Promise<Map<string, string>> {
  const ids = [...new Set(cites.map((r) => r.split("#")[0]!).filter((r) => r.startsWith("src_")))];
  const dates = new Map<string, string>();
  if (!ids.length) return dates;
  for (const r of await sql<{ id: string; own: string | null; arrived: string }[]>`
    select id, coalesce(meta->>'date', meta->>'created') as own, to_char(created_at, 'YYYY-MM-DD') as arrived from sources where id = any(${ids})`) {
    // a date after the arrival of the document is not the day it was written
    const d = r.own && r.own.slice(0, 10) <= r.arrived ? r.own : uploads ? r.arrived : "";
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d);
    const day = m && realDate(m[1]!, m[2]!, m[3]!);
    if (day) dates.set(r.id, day);
  }
  return dates;
}

const newest = (cites: string[], dates: Map<string, string>): string | null =>
  cites.map((r) => dates.get(r.split("#")[0]!)).filter((x): x is string => !!x).sort().at(-1) ?? null;
