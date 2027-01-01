/**
 * Promotion cell → hive (plan §3.2). For one hive space:
 *
 * 1. The claims of the cells that feed the space (`hive_feeds`) are synced with their pages.
 *    Only pages with visibility "team" or "azienda" are promoted: a private page never leaves
 *    its cell.
 * 2. Pages of different cells about the same subject are grouped by title and aliases. An alias that
 *    would join subjects of other cells waits for a curator (`groupPages`).
 * 3. For every predicate: one value → merged, with the number of sources; more values → a
 *    `> [!conflict]` block and an item in the curator queue. A curator decision (a value, a
 *    new value, or "both are valid") is applied at every later promotion, until the values
 *    change. Values from pages with low confidence are marked "da verificare" and queued.
 * 4. Every statement carries its provenance `^[page#block]`. The page is rebuilt from the
 *    active claims every time, so a statement retracted in a cell disappears from the hive.
 *
 * Hive pages live under `hive/` with `hive_subject` in the frontmatter; the writes are
 * idempotent (an unchanged page gets no new version).
 */
import type { Sql } from "@cb/db";
import { CLASSIFICATIONS, extractCitations, isMassChange, normalizeTitle, PageStore, slugify, stripCitations, VISIBILITIES } from "@cb/brain";
import { newId, metrics } from "@cb/shared";
import { claimHash, NOTE, syncClaims } from "./claims.ts";

export interface PromoteOptions {
  /** Only these subjects (normalized titles), e.g. after a curator decision. */
  subjects?: string[];
  /** Subjects in key order after this one (resumable batches). */
  after?: string;
  limit?: number;
  /** Below this page confidence a value is "da verificare" (default 0.6). */
  minConfidence?: number;
  /** No writes: only removes the hive pages whose subject has no active claims any more. */
  cleanup?: boolean;
  /**
   * Subjects whose removal a person confirmed (curator item "mass_change"). Without it, a cleanup
   * that would remove more than a fifth of the hive pages removes nothing and asks first.
   */
  confirmedRemovals?: string[];
}

export interface PromoteResult {
  subjects: number;
  written: number;
  unchanged: number;
  removed: number;
  /** Removals held back: too many at once, a curator item asks a person. */
  held: number;
  conflicts: number;
  decided: number;
  /** Key of the last subject handled when `limit` stopped the batch, else null. */
  next: string | null;
}

interface ClaimRow {
  id: string;
  vaultId: string;
  vaultName: string;
  pageId: string;
  pageTitle: string;
  pageType: string;
  pageUpdated: Date;
  blockId: string | null;
  predicate: string;
  value: string;
  valueNorm: string;
  observedAt: string | null;
  confidence: number | null;
  classification: number;
  visibility: number;
}

interface ValueGroup {
  value: string;
  valueNorm: string;
  claims: ClaimRow[];
}

export interface ConflictValue {
  value: string;
  valueNorm: string;
  refs: { pageId: string; blockId: string | null; vault: string; vaultName: string; observedAt: string | null }[];
}

export type Resolution = { choice: string } | { custom: string } | { keepAll: true };

const ORDER = ["postazioni", "prezzo", "rinnovo", "referente tecnico", "referente commerciale", "responsabile", "cliente", "ruolo", "database", "tecnologia", "consegna prevista"];
const orderOf = (p: string) => {
  const i = ORDER.indexOf(p);
  return i < 0 ? ORDER.length : i;
};
const label = (p: string) => p.charAt(0).toUpperCase() + p.slice(1);
const ref = (c: { pageId: string; blockId: string | null }) => `^[${c.pageId}${c.blockId ? `#${c.blockId}` : ""}]`;

export async function feedsOf(sql: Sql, spaceId: string): Promise<{ cellId: string; types: string[] }[]> {
  return sql<{ cellId: string; types: string[] }[]>`select cell_id as "cellId", types from hive_feeds where space_id = ${spaceId} order by cell_id`;
}

export async function setFeeds(sql: Sql, spaceId: string, feeds: { cellId: string; types?: string[] }[]): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`delete from hive_feeds where space_id = ${spaceId}`;
    for (const f of feeds) {
      if (f.cellId === spaceId) continue;
      await tx`insert into hive_feeds (space_id, cell_id, types) values (${spaceId}, ${f.cellId}, ${f.types?.length ? f.types : ["entity"]})`;
    }
  });
}

/** One name joins subjects of several cells: a curator confirms it (curator item "mass_change", action "join"). */
interface Join {
  /** The subject whose pages have the aliases, then the ones they join (normalized titles). */
  subjects: string[];
}

/**
 * Groups the pages about one subject: the same title, or an alias of one that is a name of the
 * other. Returns page id → group root, and the joins left out.
 *
 * An alias can join the subjects of other cells: "Acme S.p.A." with the alias "Acme" is the "Acme"
 * of another cell. One name does that by itself. A page that joins two subjects which are
 * separate without it ("Acme" and "Beta" as aliases of one page) would take the page of one of them
 * out of the hive and give both the classification of the highest: those joins are left out until a
 * curator confirms them. So are the aliases that only some cells of a subject write.
 */
function groupPages(
  pages: { id: string; vaultId: string; title: string }[],
  aliases: { pageId: string; alias: string }[],
  confirmed: (j: Join) => boolean,
): { root: Map<string, string>; held: Join[] } {
  interface Group {
    pages: { id: string; vaultId: string; names: Set<string> }[];
    names: Set<string>;
  }
  const names = new Map<string, string[]>();
  for (const a of aliases) names.set(a.pageId, [...(names.get(a.pageId) ?? []), a.alias]);
  const groups = new Map<string, Group>();
  const holders = new Map<string, Set<string>>();
  for (const p of pages) {
    const key = normalizeTitle(p.title);
    const g = groups.get(key) ?? { pages: [], names: new Set([key]) };
    const own = new Set([key, ...(names.get(p.id) ?? [])]);
    g.pages.push({ id: p.id, vaultId: p.vaultId, names: own });
    for (const n of own) {
      g.names.add(n);
      const h = holders.get(n);
      if (h) h.add(key);
      else holders.set(n, new Set([key]));
    }
    groups.set(key, g);
  }

  const parent = new Map([...groups.keys()].map((k) => [k, k]));
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  const union = (a: string, b: string) => {
    const [x, y] = [find(a), find(b)];
    if (x !== y) parent.set(x < y ? y : x, x < y ? x : y);
  };
  const components = () => {
    const out = new Map<string, string[]>();
    for (const k of groups.keys()) out.set(find(k), [...(out.get(find(k)) ?? []), k]);
    return [...out.values()];
  };
  for (const h of holders.values()) {
    const [first, ...rest] = h;
    for (const k of rest) union(first!, k);
  }

  const held: Join[] = [];
  for (const keys of components()) {
    if (keys.length === 1) continue;
    // one cell decides alone what its pages are about
    if (new Set(keys.flatMap((k) => groups.get(k)!.pages.map((p) => p.vaultId))).size === 1) continue;
    const declares = new Map<string, string[]>();
    for (const k of keys.sort()) {
      const g = groups.get(k)!;
      const reach = new Map([...g.names].filter((n) => n !== k).map((n) => [n, [...holders.get(n)!].filter((o) => o !== k)] as const).filter(([, o]) => o.length));
      const all = new Set([...reach.values()].flat());
      if (!all.size) continue;
      const cells = new Set(g.pages.map((p) => p.vaultId));
      // the names that reach every one of them, written by every cell of the subject; and the title of
      // one other subject at most
      const clear = [...reach]
        .filter(([n, o]) => o.length === all.size && new Set(g.pages.filter((p) => p.names.has(n)).map((p) => p.vaultId)).size === cells.size)
        .map(([n]) => n);
      const join: Join = { subjects: [k, ...[...all].sort()] };
      if (confirmed(join)) declares.set(k, [...reach.keys()]);
      else if (clear.length && [...reach.keys()].filter((n) => groups.has(n)).length <= 1) declares.set(k, clear);
      else held.push(join);
    }
    for (const k of keys) parent.set(k, k);
    const by = new Map<string, string>();
    const join = (name: string, k: string) => {
      const o = by.get(name);
      if (o) union(o, k);
      else by.set(name, k);
    };
    for (const k of keys) {
      join(k, k);
      for (const n of declares.get(k) ?? []) join(n, k);
    }
  }
  const first = new Map<string, string>();
  const root = new Map<string, string>();
  for (const [k, g] of groups) {
    const r = find(k);
    if (!first.has(r)) first.set(r, g.pages[0]!.id);
    for (const p of g.pages) root.set(p.id, first.get(r)!);
  }
  return { root, held };
}

const joinFingerprint = (spaceId: string, j: Join) => claimHash(`${spaceId}|join|${j.subjects.join("|")}`);

/** A value written by a curator: one line, without citations (it would show the text as said by a cell). */
export const curatorText = (v: string) => stripCitations(v.replace(/\s+/g, " ")).replace(/\^+(?=\[)/g, "").trim();

/** The cited pages (not documents) that no cell shows any more: gone, private or "personale". */
async function withdrawn(sql: Sql, body: string): Promise<string[]> {
  const cited = [...new Set(extractCitations(body).map((c) => c.source))].filter((id) => !id.startsWith("src_"));
  if (!cited.length) return [];
  const live = new Set((await sql<{ id: string }[]>`select id from pages where id = any(${cited}) and visibility >= 1 and classification < 4`).map((r) => r.id));
  return cited.filter((id) => !live.has(id));
}

/**
 * The history of a hive page follows its sources: the versions that cite a page withdrawn from the
 * hive go, and the others are never below the level of the page.
 */
async function cleanHistory(sql: Sql, pageId: string, gone: string[], classification: number): Promise<void> {
  if (gone.length) await sql`delete from page_versions where page_id = ${pageId} and body like any(${gone.map((id) => `%^[${id}%`)})`;
  await sql`update page_versions set classification = ${classification} where page_id = ${pageId} and classification < ${classification}`;
}

/**
 * A page an administrator rectified keeps its text until a curator closes the item, but what the
 * cells withdraw goes at once: the lines that cite only withdrawn pages, and a lower level or a wider
 * visibility than the sources have now.
 */
async function tightenRectified(sql: Sql, pages: PageStore, pageId: string, claims: ClaimRow[]): Promise<boolean> {
  const page = await PageStore.get(sql, pageId);
  if (!page) return false;
  const gone = await withdrawn(sql, page.body);
  const lost = new Set(gone);
  const body = gone.length
    ? page.body
        .split("\n")
        .filter((l) => {
          const c = extractCitations(l);
          return !c.length || !c.every((x) => lost.has(x.source));
        })
        .join("\n")
    : page.body;
  const classification = Math.max(page.classification, ...claims.map((c) => c.classification));
  const visibility = Math.min(page.visibility, ...claims.map((c) => c.visibility));
  const changed = body !== page.body || classification !== page.classification || visibility !== page.visibility;
  if (changed) {
    await pages.upsert({
      vaultId: page.vaultId,
      id: page.id,
      path: page.path,
      frontmatter: { ...page.frontmatter, classification: CLASSIFICATIONS[classification], visibility: VISIBILITIES[visibility] },
      body,
      author: "dream:promote",
      ifVersion: page.version,
    });
  }
  await cleanHistory(sql, page.id, gone, classification);
  return changed;
}

export async function promoteSpace(sql: Sql, pages: PageStore, spaceId: string, o: PromoteOptions = {}): Promise<PromoteResult> {
  const res: PromoteResult = { subjects: 0, written: 0, unchanged: 0, removed: 0, held: 0, conflicts: 0, decided: 0, next: null };
  const feeds = await feedsOf(sql, spaceId);
  const minConfidence = o.minConfidence ?? 0.6;
  if (feeds.length) await syncClaims(sql, { vaultIds: feeds.map((f) => f.cellId) });

  const claims = feeds.length
    ? await sql<ClaimRow[]>`
        select c.id, c.vault_id as "vaultId", v.name as "vaultName", c.page_id as "pageId", p.title as "pageTitle", p.type as "pageType",
               p.updated_at as "pageUpdated", c.block_id as "blockId", c.predicate, c.value, c.value_norm as "valueNorm",
               to_char(c.observed_at, 'YYYY-MM-DD') as "observedAt", c.confidence, p.classification, p.visibility
        from claims c
        join pages p on p.id = c.page_id
        join vaults v on v.id = c.vault_id
        join hive_feeds f on f.space_id = ${spaceId} and f.cell_id = c.vault_id
        where c.status = 'active' and p.visibility >= 1 and split_part(p.type, '/', 1) = any(f.types)
        order by c.page_id, c.created_at`
    : [];
  const pageIds = [...new Set(claims.map((c) => c.pageId))];
  const aliases = pageIds.length
    ? await sql<{ pageId: string; alias: string; isTitle: boolean }[]>`select page_id as "pageId", alias_norm as alias, is_title as "isTitle" from aliases where page_id = any(${pageIds})`
    : [];
  const pageRows = [...new Map(claims.map((c) => [c.pageId, { id: c.pageId, vaultId: c.vaultId, title: c.pageTitle }])).values()];
  const confirmed = new Set(
    (await sql<{ f: string }[]>`
      select fingerprint as f from curator_items where space_id = ${spaceId} and kind = 'mass_change' and data->>'action' = 'join' and status = 'resolved'`).map((r) => r.f),
  );
  const { root, held: joins } = groupPages(pageRows, aliases, (j) => confirmed.has(joinFingerprint(spaceId, j)));
  const levelOf = (titles: string[]) => Math.max(0, ...claims.filter((c) => titles.includes(normalizeTitle(c.pageTitle))).map((c) => c.classification));

  // subject key: the most frequent title of the group (ties: the longest, e.g. with the legal form)
  const groups = new Map<string, ClaimRow[]>();
  for (const c of claims) {
    const r = root.get(c.pageId)!;
    groups.set(r, [...(groups.get(r) ?? []), c]);
  }
  const subjects = new Map<string, { title: string; claims: ClaimRow[]; aliases: Set<string> }>();
  for (const cs of groups.values()) {
    const counts = new Map<string, number>();
    for (const t of new Set(cs.map((c) => `${c.pageId}\u0000${c.pageTitle}`))) {
      const title = t.split("\u0000")[1]!;
      counts.set(title, (counts.get(title) ?? 0) + 1);
    }
    const title = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))[0]![0];
    const key = normalizeTitle(title);
    const prev = subjects.get(key);
    const names = new Set([...cs.map((c) => c.pageTitle), ...(prev?.aliases ?? [])]);
    subjects.set(key, { title: prev?.title ?? title, claims: [...(prev?.claims ?? []), ...cs], aliases: names });
  }

  const existing = await sql<{ id: string; path: string; subject: string; classification: number }[]>`
    select id, path, frontmatter->>'hive_subject' as subject, classification from pages where vault_id = ${spaceId} and frontmatter ? 'hive_subject'`;
  const bySubject = new Map(existing.map((e) => [e.subject, e]));
  // pages an administrator rectified: kept as written until a curator closes the item (the
  // sources are corrected), otherwise the old text would come back tonight
  const rectified = new Set(
    (await sql<{ pageId: string }[]>`
      select page_id as "pageId" from curator_items where space_id = ${spaceId} and kind = 'rectification' and status = 'open' and page_id is not null`).map((r) => r.pageId),
  );

  // joins that wait for a curator; the ones of earlier nights that the pages no longer ask for go
  if (!o.cleanup) {
    for (const j of joins) {
      if (o.subjects && !j.subjects.some((s) => o.subjects!.includes(s))) continue;
      await upsertItem(sql, spaceId, "mass_change", joinFingerprint(spaceId, j), `Unione di ${j.subjects.length} soggetti di celle diverse`, null, {
        action: "join",
        subjects: j.subjects,
      }, levelOf(j.subjects));
    }
    if (!o.subjects) {
      await sql`
        update curator_items set status = 'superseded'
        where space_id = ${spaceId} and kind = 'mass_change' and status = 'open' and data->>'action' = 'join'
          and fingerprint <> all(${joins.map((j) => joinFingerprint(spaceId, j))})`;
    }
  }

  let keys = [...subjects.keys()].sort();
  if (o.subjects) keys = keys.filter((k) => o.subjects!.includes(k));
  if (o.after) keys = keys.filter((k) => k > o.after!);
  const batch = o.cleanup ? [] : o.limit ? keys.slice(0, o.limit) : keys;
  if (!o.cleanup && o.limit && keys.length > o.limit) res.next = batch.at(-1)!;

  for (const key of batch) {
    const s = subjects.get(key)!;
    res.subjects++;
    const prev = bySubject.get(key);
    if (prev && rectified.has(prev.id)) {
      if (await tightenRectified(sql, pages, prev.id, s.claims)) res.written++;
      else res.unchanged++;
      continue;
    }
    const out = await buildPage(sql, spaceId, key, s, minConfidence);
    res.conflicts += out.conflicts;
    res.decided += out.decided;
    const before = prev ? await PageStore.get(sql, prev.id) : undefined;
    const w = await pages.upsert({ vaultId: spaceId, frontmatter: out.frontmatter, body: out.body, path: prev?.path ?? `hive/${slugify(s.title)}.md`, ...(prev ? { id: prev.id } : {}), author: "dream:promote" });
    if (w.changed) res.written++;
    else res.unchanged++;
    if (before && w.changed) await cleanHistory(sql, before.id, await withdrawn(sql, before.body), w.page.classification);
    metrics.inc("hive_promotions", { space: spaceId, outcome: w.changed ? "written" : "unchanged" });
    await sql`update curator_items set page_id = ${w.page.id} where space_id = ${spaceId} and subject = ${key} and page_id is null`;
  }

  // subjects without active claims any more: the hive page goes, open items are superseded
  if (o.cleanup || (!o.after && !o.limit)) {
    let gone = existing.filter((e) => !subjects.has(e.subject) && !(o.subjects && !o.subjects.includes(e.subject)));
    if (o.confirmedRemovals) {
      gone = gone.filter((e) => o.confirmedRemovals!.includes(e.subject));
    } else if (isMassChange(existing.length, gone.length)) {
      // e.g. a cell unlinked by mistake, or a broken claim extraction: ask before removing
      const list = gone.map((e) => e.subject).sort();
      const fingerprint = claimHash(`${spaceId}|remove|${list.join("|")}`);
      await upsertItem(sql, spaceId, "mass_change", fingerprint, `Rimozione di ${list.length} pagine dell'alveare su ${existing.length}`, null, {
        action: "remove",
        subjects: list,
        total: existing.length,
      }, Math.max(...gone.map((e) => e.classification)));
      // a request of an earlier night with another list is out of date
      await sql`update curator_items set status = 'superseded' where space_id = ${spaceId} and kind = 'mass_change' and status = 'open' and data->>'action' = 'remove' and fingerprint <> ${fingerprint}`;
      metrics.inc("hive_mass_change_held", { space: spaceId });
      res.held = gone.length;
      gone = [];
    } else if (!o.subjects) {
      await sql`update curator_items set status = 'superseded' where space_id = ${spaceId} and kind = 'mass_change' and status = 'open' and data->>'action' = 'remove'`;
    }
    for (const e of gone) {
      await pages.delete(e.id);
      await sql`update curator_items set status = 'superseded' where space_id = ${spaceId} and subject = ${e.subject} and status = 'open'`;
      res.removed++;
    }
  }
  return res;
}

async function buildPage(
  sql: Sql,
  spaceId: string,
  key: string,
  s: { title: string; claims: ClaimRow[]; aliases: Set<string> },
  minConfidence: number,
): Promise<{ frontmatter: Record<string, unknown>; body: string; conflicts: number; decided: number }> {
  const byPredicate = new Map<string, Map<string, ValueGroup>>();
  for (const c of s.claims) {
    const m = byPredicate.get(c.predicate) ?? new Map<string, ValueGroup>();
    const g = m.get(c.valueNorm) ?? { value: c.value, valueNorm: c.valueNorm, claims: [] };
    g.claims.push(c);
    m.set(c.valueNorm, g);
    byPredicate.set(c.predicate, m);
  }
  const preds = [...byPredicate.keys()].filter((p) => p !== NOTE).sort((a, b) => orderOf(a) - orderOf(b) || a.localeCompare(b));
  const pagesIn = [...new Map(s.claims.map((c) => [c.pageId, c])).values()];
  const cells = [...new Map(s.claims.map((c) => [c.vaultId, c.vaultName])).entries()];
  const refsOf = (g: ValueGroup) => [...new Map(g.claims.map((c) => [`${c.pageId}#${c.blockId}`, c])).values()];
  const sources = (g: ValueGroup) => new Set(g.claims.map((c) => c.pageId)).size;
  const lowConf = (g: ValueGroup) => g.claims.every((c) => c.confidence !== null && c.confidence < minConfidence);

  const classification = Math.max(...s.claims.map((c) => c.classification));

  const current: string[] = [];
  const conflictBlocks: string[] = [];
  let conflicts = 0;
  let decided = 0;
  /** Conflicts and low-confidence values of today: the other open items of the subject are out of date. */
  const currentItems: string[] = [];

  for (const p of preds) {
    const values = [...byPredicate.get(p)!.values()].sort((a, b) => sources(b) - sources(a) || a.valueNorm.localeCompare(b.valueNorm));
    if (values.length === 1) {
      const g = values[0]!;
      const n = sources(g);
      current.push(`- ${label(p)}: ${g.value} ${refsOf(g).map(ref).join(" ")}${n > 1 ? ` · ${n} fonti concordi` : ""}${lowConf(g) ? " · da verificare" : ""}`);
      if (lowConf(g)) {
        const low = claimHash(`${spaceId}|${key}|${p}|${g.valueNorm}|low`);
        currentItems.push(low);
        await upsertItem(sql, spaceId, "low_confidence", low, key, p, { title: s.title, value: g.value, confidence: g.claims[0]!.confidence }, classification);
      }
      continue;
    }
    // different values for the same predicate
    const fingerprint = claimHash(`${spaceId}|${key}|${p}|${values.map((v) => v.valueNorm).sort().join("|")}`);
    const conflictValues: ConflictValue[] = values.map((g) => ({
      value: g.value,
      valueNorm: g.valueNorm,
      refs: refsOf(g).map((c) => ({ pageId: c.pageId, blockId: c.blockId, vault: c.vaultId, vaultName: c.vaultName, observedAt: c.observedAt })),
    }));
    const item = await upsertItem(sql, spaceId, "conflict", fingerprint, key, p, { title: s.title, predicate: p, values: conflictValues }, classification);
    currentItems.push(fingerprint);
    const r = item.status === "resolved" ? (item.resolution as Resolution | null) : null;
    if (r && "choice" in r && values.some((v) => v.valueNorm === r.choice)) {
      const g = values.find((v) => v.valueNorm === r.choice)!;
      current.push(`- ${label(p)}: ${g.value} ${refsOf(g).map(ref).join(" ")} · deciso da un curatore`);
      decided++;
    } else if (r && "custom" in r) {
      // a person wrote it, no cell says it: one line, with the name of who decided
      current.push(`- ${label(p)}: ${curatorText(r.custom)} · deciso da un curatore${item.by ? `, ${curatorText(item.by).replace(/[[\]]/g, "")}` : ""} (${values.length} valori nelle celle)`);
      decided++;
    } else if (r && "keepAll" in r) {
      current.push(`- ${label(p)}: ${values.map((g) => `${g.value} ${refsOf(g).map(ref).join(" ")}`).join(" · ")}`);
      decided++;
    } else {
      conflicts++;
      conflictBlocks.push(
        [
          `> [!conflict] ${label(p)}`,
          `> Le celle riportano valori diversi. Un curatore sceglie il valore corretto.`,
          ...values.map((g) => {
            const where = [...new Set(g.claims.map((c) => c.vaultName))].join(", ");
            const when = g.claims.map((c) => c.observedAt).filter(Boolean).sort().at(-1);
            return `> - ${g.value} ${refsOf(g).map(ref).join(" ")} — ${where}${when ? `, ${when}` : ""}`;
          }),
        ].join("\n"),
      );
    }
  }

  // the values changed, the cells agree now, or the information is gone: nothing left to decide
  await sql`
    update curator_items set status = 'superseded'
    where space_id = ${spaceId} and subject = ${key} and kind in ('conflict', 'low_confidence') and status = 'open'
      and fingerprint <> all(${currentItems}) and coalesce(data->>'origin', '') <> 'lint'`;

  const notes = byPredicate.get(NOTE);
  const other = notes ? [...notes.values()].map((g) => `- ${g.value} ${refsOf(g).map(ref).join(" ")}`) : [];
  const types = new Map<string, number>();
  for (const c of pagesIn) types.set(c.pageType, (types.get(c.pageType) ?? 0) + 1);
  const type = [...types.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
  const visibility = Math.min(...pagesIn.map((c) => c.visibility));
  const statements = preds.length + other.length;

  const fm = {
    title: s.title,
    type,
    aliases: [...s.aliases].filter((a) => normalizeTitle(a) !== key).sort(),
    tags: ["alveare"],
    tldr: `${s.title}: ${statements} ${statements === 1 ? "informazione" : "informazioni"} da ${cells.length} ${cells.length === 1 ? "cella" : "celle"}${conflicts ? `, ${conflicts} in conflitto` : ""}.`,
    classification: CLASSIFICATIONS[classification],
    visibility: VISIBILITIES[visibility],
    hive_subject: key,
    promoted_from: cells.map(([id]) => id).sort(),
    sources_count: pagesIn.length,
  };
  const body = [
    `# ${s.title}`,
    ``,
    `> [!info] Pagina dell'alveare`,
    `> Costruita dalle celle ${cells.map(([, n]) => n).join(", ")}. Ogni informazione cita la pagina di origine.`,
    ``,
    `## Stato attuale`,
    ...(current.length ? current : ["- Nessuna informazione concorde."]),
    ``,
    ...(conflictBlocks.length ? [conflictBlocks.join("\n\n"), ""] : []),
    ...(other.length ? [`## Altre informazioni`, ...other, ``] : []),
    `## Provenienza`,
    ...pagesIn
      .sort((a, b) => a.vaultName.localeCompare(b.vaultName) || a.pageTitle.localeCompare(b.pageTitle))
      .map((c) => `- ${c.vaultName} · «${c.pageTitle}» · aggiornata ${c.pageUpdated.toISOString().slice(0, 10)} ^[${c.pageId}]`),
  ].join("\n");
  // as values, not as YAML text: a frontmatter that cannot be read again would lose the classification
  return { frontmatter: fm, body: `${body}\n`, conflicts, decided };
}

/** Creates the item if new; returns its current status and resolution. */
async function upsertItem(
  sql: Sql,
  spaceId: string,
  kind: "conflict" | "low_confidence" | "duplicate" | "lint" | "proposal" | "mass_change" | "rectification" | "review" | "near_duplicate",
  fingerprint: string,
  subject: string,
  predicate: string | null,
  data: Record<string, unknown>,
  /** Highest classification of what the item shows: a curator below it does not see the item. */
  classification: number,
): Promise<{ id: string; status: string; resolution: unknown; by: string | null; created: boolean }> {
  const [row] = await sql<{ id: string; status: string; resolution: unknown; by: string | null; created: boolean }[]>`
    insert into curator_items (id, space_id, kind, fingerprint, subject, predicate, data, classification)
    values (${newId("cur")}, ${spaceId}, ${kind}, ${fingerprint}, ${subject}, ${predicate}, ${sql.json(data as never)}, ${classification})
    on conflict (space_id, fingerprint) do update
      set data = excluded.data, classification = excluded.classification,
          -- an item superseded earlier comes back when the same values return; so does a removal
          -- confirmed before, when the same pages have to go again (it runs only when confirmed)
          status = case when curator_items.status = 'superseded' or (curator_items.kind = 'mass_change' and curator_items.status = 'resolved' and excluded.data->>'action' = 'remove')
                        then 'open' else curator_items.status end
    returning id, status, resolution, (select display_name from principals p where p.id = resolved_by) as by, (xmax = 0) as created`;
  return row!;
}

export { upsertItem as upsertCuratorItem };
