/**
 * The values of a page over time. `syncClaims` calls `recordHistory` with what the page
 * says now: a new value opens a period, a value that is gone closes its own. Hive pages and
 * `_inbox/` pages have no history: they are rebuilt from the cells, whose pages have it.
 *
 * Nothing is guessed: a period starts at the date of the cited document or is unknown, and a value
 * replaces another one only when the page had one value for that label and now has another one.
 */
import type { Sql } from "@cb/db";
import { withReader, type Principal } from "@cb/brain";
import { newId } from "@cb/shared";

export interface CurrentValue {
  predicate: string;
  value: string;
  valueNorm: string;
  cites: string[];
  /** Date of the newest cited document, null when no document has one. */
  documentDate: string | null;
}

/** The documents and the pages of some citations, without the part (`#c3`, `:12`). */
export const refsOf = (cites: string[]) => [...new Set(cites.map((c) => c.split(/[#:]/)[0]!))];

function byLabel<T extends { predicate: string }>(list: T[]): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const c of list) m.set(c.predicate, [...(m.get(c.predicate) ?? []), c]);
  return m;
}

export async function recordHistory(tx: Sql, page: { id: string; vaultId: string; classification: number }, now: CurrentValue[]): Promise<void> {
  const open = await tx<{ id: string; predicate: string; valueNorm: string }[]>`
    select id, predicate, value_norm as "valueNorm" from claim_history where page_id = ${page.id} and ended_at is null`;
  const key = (c: { predicate: string; valueNorm: string }) => JSON.stringify([c.predicate, c.valueNorm]);
  const gone = new Map(open.map((c) => [key(c), c]));
  const added = new Map<string, string>();
  for (const c of now) {
    const prev = gone.get(key(c));
    gone.delete(key(c));
    if (prev) {
      // the same value: the period started when it was first documented
      await tx`
        update claim_history set value = ${c.value}, cites = ${c.cites}, refs = ${refsOf(c.cites)}, valid_from = coalesce(valid_from, ${c.documentDate}::date),
               classification = ${page.classification}
        where id = ${prev.id}`;
      continue;
    }
    const id = newId("clh");
    await tx`
      insert into claim_history (id, vault_id, page_id, predicate, value, value_norm, cites, refs, valid_from, classification)
      values (${id}, ${page.vaultId}, ${page.id}, ${c.predicate}, ${c.value}, ${c.valueNorm}, ${c.cites}, ${refsOf(c.cites)}, ${c.documentDate}, ${page.classification})`;
    added.set(c.predicate, id);
  }
  const before = byLabel(open);
  const after = byLabel(now);
  for (const c of gone.values()) {
    const one = before.get(c.predicate)!.length === 1 && after.get(c.predicate)?.length === 1;
    await tx`update claim_history set ended_at = now(), replaced_by = ${one ? added.get(c.predicate)! : null} where id = ${c.id}`;
  }
  // a page that was raised takes its old values up with it; they never come down
  await tx`update claim_history set classification = ${page.classification} where page_id = ${page.id} and ended_at is not null and classification < ${page.classification}`;
}

export interface ValuePeriod {
  id: string;
  pageId: string;
  predicate: string;
  value: string;
  cites: string[];
  from: string | null;
  /** Start of the value that replaced it: null when still valid or not known. */
  to: string | null;
  /** Still on the page. */
  current: boolean;
  /** Day the value was found gone from the page. */
  ended: string | null;
  /** The value that replaced it, when it is known and readable. */
  replacedBy: string | null;
}

/** The periods the reader may read, of some pages: by label, oldest first. */
export async function valueHistory(sql: Sql, p: Principal, pageIds: string[]): Promise<ValuePeriod[]> {
  if (!pageIds.length) return [];
  const rows = await withReader(sql, p, (tx) => tx<ValuePeriod[]>`
    select h.id, h.page_id as "pageId", h.predicate, h.value, h.cites, to_char(h.valid_from, 'YYYY-MM-DD') as "from",
           to_char(n.valid_from, 'YYYY-MM-DD') as "to", h.ended_at is null as current, to_char(h.ended_at, 'YYYY-MM-DD') as ended, n.value as "replacedBy"
    from claim_history h left join claim_history n on n.id = h.replaced_by
    where h.page_id = any(${pageIds}) and h.vault_id = any(${p.vaults})
    order by h.predicate, h.recorded_at, h.id limit 2000`);
  // the newer document came first: the dates do not say when the value ended
  return rows.map((r) => (r.to && r.from && r.to <= r.from ? { ...r, to: null } : r));
}

/** Was the value the one of that day? "unknown" when the documents do not say it. */
export function validOn(v: ValuePeriod, day: string): "yes" | "no" | "unknown" {
  if (v.to && day >= v.to) return "no";
  if (!v.from) return "unknown";
  if (day < v.from) return "no";
  return v.current || v.to ? "yes" : "unknown";
}
