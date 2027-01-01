/**
 * Near-duplicate documents (versions of the same contract, a report saved twice with small
 * edits): MinHash over word shingles, LSH bands to find candidates, the estimated Jaccard
 * similarity to decide. Exact copies are already one source (same SHA-256): this finds the rest.
 *
 * - The ingestion pipeline stores the signature of every source with enough text (`writeSignature`).
 * - The dream cycle pairs the sources of a vault changed since the last cycle with the other
 *   sources of the same vault (`findNearDuplicates`) and opens a curator item for each pair.
 *   Pairs never cross vaults, and "personale" sources are never paired (invariant 19).
 */
import type { Sql } from "@cb/db";
import { breathe, drain } from "@cb/shared";

/** Hash functions of a signature. */
export const MINHASH_SIZE = 64;
/** LSH: 16 bands of 4 rows. Two documents with similarity 0.8 share a band with p ≈ 0.9996; at 0.5, p ≈ 0.64. */
export const BANDS = 16;
const ROWS = MINHASH_SIZE / BANDS;
/** Words in a shingle. */
const SHINGLE = 5;
/** Characters of a part of the text read at once. */
const PART = 100_000;
/** Fewer words than this: no signature (a short note is not a "version" of another). */
export const MIN_WORDS = 50;
/** Estimated Jaccard similarity from which a pair goes to the curator. */
export const NEAR_DUPLICATE = 0.8;

const MERSENNE = 2_147_483_647; // 2^31 - 1
// fixed coefficients: signatures stay comparable across processes and releases
const COEF: [number, number][] = Array.from({ length: MINHASH_SIZE }, (_, i) => {
  let x = (i + 1) * 0x9e3779b1;
  const next = () => ((x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) >>> 0), x % (MERSENNE - 1)) + 1;
  return [next(), next()];
});

/** FNV-1a, 32 bit. */
function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/** (a·x + b) mod 2^31-1 without leaving the safe integer range. */
function mulmod(a: number, x: number, b: number): number {
  const hi = Math.floor(a / 65536);
  const lo = a % 65536;
  return ((((hi * x) % MERSENNE) * 65536 + lo * x + b) % MERSENNE);
}

export function words(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** The words of a long text, a part at a time: each part ends at a space or a new line. */
function* allWords(text: string): Generator<void, string[]> {
  const out: string[] = [];
  for (let from = 0; from < text.length; ) {
    let to = from + PART;
    while (to < text.length && to < from + 2 * PART && !/\s/.test(text[to]!)) to++;
    for (const w of words(text.slice(from, to))) out.push(w);
    from = to;
    yield;
  }
  return out;
}

/** MinHash signature of a text, or null with fewer than MIN_WORDS words. */
export const minhash = (text: string) => drain(signing(text));

function* signing(text: string): Generator<void, { signature: number[]; words: number } | null> {
  const w = yield* allWords(text);
  if (w.length < MIN_WORDS) return null;
  const sig = new Array<number>(MINHASH_SIZE).fill(MERSENNE);
  const seen = new Set<number>();
  for (let i = 0; i + SHINGLE <= w.length; i++) {
    if (i % 5000 === 0) yield;
    const h = fnv(w.slice(i, i + SHINGLE).join(" ")) % MERSENNE;
    if (seen.has(h)) continue;
    seen.add(h);
    for (let k = 0; k < MINHASH_SIZE; k++) {
      const v = mulmod(COEF[k]![0], h, COEF[k]![1]);
      if (v < sig[k]!) sig[k] = v;
    }
  }
  return { signature: sig, words: w.length };
}

/** One hash per band (bigint-safe as a JS number below 2^53). */
export function bands(signature: number[]): number[] {
  const out: number[] = [];
  for (let b = 0; b < BANDS; b++) {
    const h = fnv(signature.slice(b * ROWS, (b + 1) * ROWS).join(","));
    out.push(b * 2 ** 32 + h);
  }
  return out;
}

/** Estimated Jaccard similarity of two signatures. */
export function similarity(a: number[], b: number[]): number {
  let same = 0;
  for (let i = 0; i < MINHASH_SIZE; i++) if (a[i] === b[i]) same++;
  return same / MINHASH_SIZE;
}

/** Stores (or removes, for a short text) the signature and bands of a source. */
export async function writeSignature(sql: Sql, src: { id: string; vaultId: string }, text: string): Promise<boolean> {
  // a document can have 20 million characters: the server answers meanwhile
  const m = await breathe(signing(text));
  await sql.begin(async (tx) => {
    await tx`delete from source_bands where source_id = ${src.id}`;
    if (!m) {
      await tx`delete from source_signatures where source_id = ${src.id}`;
      return;
    }
    await tx`
      insert into source_signatures (source_id, vault_id, minhash, words, updated_at) values (${src.id}, ${src.vaultId}, ${m.signature}, ${m.words}, now())
      on conflict (source_id) do update set minhash = excluded.minhash, words = excluded.words, updated_at = now()`;
    const bs = bands(m.signature);
    await tx`insert into source_bands (vault_id, band_hash, source_id) select ${src.vaultId}, unnest(${bs}::bigint[]), ${src.id}`;
  });
  return !!m;
}

export interface NearPair {
  a: { id: string; name: string; title: string | null };
  b: { id: string; name: string; title: string | null };
  similarity: number;
  /** Highest classification of the two sources. */
  classification: number;
}

/**
 * Pairs of near-duplicate sources of a vault: the sources whose signature changed after `since`
 * (all with null), after the cursor, against every other source of the vault. Skipped: "personale"
 * sources, a source that replaced the other (`meta.replacedBy`), children of the same parent
 * (the messages of one mailbox), and pairs already in the curator queue in any status.
 */
export async function findNearDuplicates(sql: Sql, vaultId: string, o: { since?: Date | null; after?: string; limit?: number } = {}): Promise<{ pairs: NearPair[]; next: string | null }> {
  const limit = o.limit ?? 200;
  const todo = await sql<{ id: string; minhash: number[] }[]>`
    select g.source_id as id, g.minhash from source_signatures g join sources s on s.id = g.source_id
    where g.vault_id = ${vaultId} and s.classification <> 4 and g.source_id > ${o.after ?? ""}
      and (${o.since ?? null}::timestamptz is null or g.updated_at >= ${o.since ?? null})
    order by g.source_id limit ${limit}`;
  const pairs: NearPair[] = [];
  const done = new Set<string>();
  for (const s of todo) {
    const cands = await sql<{ id: string; minhash: number[] }[]>`
      select distinct g.source_id as id, g.minhash
      from source_bands b
      join source_bands o on o.vault_id = b.vault_id and o.band_hash = b.band_hash and o.source_id <> b.source_id
      join source_signatures g on g.source_id = o.source_id
      join sources x on x.id = o.source_id
      join sources me on me.id = b.source_id
      where b.vault_id = ${vaultId} and b.source_id = ${s.id} and x.classification <> 4
        and coalesce(x.meta->>'replacedBy', '') <> ${s.id} and coalesce(me.meta->>'replacedBy', '') <> x.id
        and not (x.parent_id is not null and x.parent_id = me.parent_id)
      limit 50`;
    for (const c of cands) {
      const key = [s.id, c.id].sort().join("|");
      if (done.has(key)) continue;
      done.add(key);
      const sim = similarity(s.minhash, c.minhash);
      if (sim < NEAR_DUPLICATE) continue;
      pairs.push({ a: { id: s.id, name: "", title: null }, b: { id: c.id, name: "", title: null }, similarity: Math.round(sim * 100) / 100, classification: 3 });
    }
  }
  if (pairs.length) {
    const ids = [...new Set(pairs.flatMap((p) => [p.a.id, p.b.id]))];
    const rows = new Map((await sql<{ id: string; name: string; title: string | null; classification: number }[]>`select id, name, title, classification from sources where id = any(${ids})`).map((r) => [r.id, r]));
    for (const p of pairs) {
      const [a, b] = [rows.get(p.a.id), rows.get(p.b.id)];
      if (!a || !b) continue;
      p.a = { id: a.id, name: a.name, title: a.title };
      p.b = { id: b.id, name: b.name, title: b.title };
      p.classification = Math.max(a.classification, b.classification);
    }
  }
  return { pairs, next: todo.length === limit ? todo[todo.length - 1]!.id : null };
}
