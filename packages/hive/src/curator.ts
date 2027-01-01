/**
 * Curator queue (plan §3.2, §5 step 5 and 7): conflicts between cells, duplicate candidates,
 * lint findings, low-confidence statements and pages to review. A decision on a conflict is applied to the
 * hive page at once and at every later promotion, until the values in the cells change.
 */
import type { Sql } from "@cb/db";
import { PageStore, PageVersionError } from "@cb/brain";
import { curatorText, promoteSpace, type Resolution } from "./promote.ts";

/**
 * A person confirms a page (A4): `verified_by` (display name) and `verified_at` (today) in the
 * frontmatter. The review period of the page starts again; the open "review" items of the page
 * are resolved. Generated pages (hive, `_inbox/`) are rebuilt and cannot be confirmed.
 */
export async function verifyPage(sql: Sql, pages: PageStore, pageId: string, by: string, o: { ifVersion?: number } = {}): Promise<{ id: string; version: number; verifiedAt: string }> {
  const [who] = await sql<{ name: string }[]>`select display_name as name from principals where id = ${by}`;
  const at = new Date().toISOString().slice(0, 10);
  for (let attempt = 0; ; attempt++) {
    const page = await PageStore.get(sql, pageId);
    if (!page) throw new CuratorError("La pagina non esiste più.");
    if (typeof page.frontmatter.hive_subject === "string" || page.path.startsWith("_inbox/") || page.type.split("/")[0] === "source") {
      throw new CuratorError("Questa pagina è generata e non si conferma: conferma le pagine da cui deriva.");
    }
    if (o.ifVersion !== undefined && page.version !== o.ifVersion) throw new CuratorError(`La pagina è cambiata (versione ${page.version}): rileggila prima di confermarla.`);
    try {
      const r = await pages.upsert({
        vaultId: page.vaultId,
        id: page.id,
        path: page.path,
        frontmatter: { ...page.frontmatter, verified_by: who?.name ?? by, verified_at: at },
        body: page.body,
        author: by,
        ifVersion: page.version,
      });
      await sql`
        update curator_items set status = 'resolved', resolution = ${sql.json({ verified: true, at } as never)}, resolved_by = ${by}, resolved_at = now()
        where kind = 'review' and status = 'open' and page_id = ${page.id}`;
      return { id: page.id, version: r.page.version, verifiedAt: at };
    } catch (e) {
      if (!(e instanceof PageVersionError) || attempt >= 2 || o.ifVersion !== undefined) throw e;
    }
  }
}

export interface CuratorItem {
  id: string;
  spaceId: string;
  kind: "conflict" | "duplicate" | "lint" | "low_confidence" | "proposal" | "mass_change" | "rectification" | "review" | "near_duplicate";
  subject: string;
  predicate: string | null;
  pageId: string | null;
  data: Record<string, unknown>;
  /** Highest classification of what the item shows. */
  classification: number;
  status: "open" | "resolved" | "dismissed" | "superseded";
  resolution: Resolution | Record<string, unknown> | null;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
}

const COLS = `id, space_id as "spaceId", kind, subject, predicate, page_id as "pageId", data, classification, status, resolution,
  resolved_by as "resolvedBy", resolved_at as "resolvedAt", created_at as "createdAt"`;

export class CuratorError extends Error {}

export class Curator {
  constructor(
    private readonly sql: Sql,
    private readonly pages: PageStore,
  ) {}

  async list(spaceIds: string[], o: { status?: string; kind?: string; limit?: number } = {}): Promise<CuratorItem[]> {
    if (!spaceIds.length) return [];
    return this.sql<CuratorItem[]>`
      select ${this.sql.unsafe(COLS)} from curator_items
      where space_id = any(${spaceIds}) and status = ${o.status ?? "open"} and (${o.kind ?? null}::text is null or kind = ${o.kind ?? null})
      order by created_at desc limit ${Math.min(o.limit ?? 200, 1000)}`;
  }

  /** Open items per space, of a classification up to `clearance`. */
  async counts(spaceIds: string[], clearance = 4): Promise<Record<string, number>> {
    if (!spaceIds.length) return {};
    const rows = await this.sql<{ spaceId: string; n: number }[]>`
      select space_id as "spaceId", count(*)::int as n from curator_items where space_id = any(${spaceIds}) and status = 'open' and classification <= ${clearance} group by 1`;
    return Object.fromEntries(rows.map((r) => [r.spaceId, r.n]));
  }

  async get(id: string): Promise<CuratorItem | undefined> {
    const [r] = await this.sql<CuratorItem[]>`select ${this.sql.unsafe(COLS)} from curator_items where id = ${id}`;
    return r;
  }

  /**
   * Decides an item. Conflicts: `choice` (one of the values), `custom` (a value written by the
   * curator) or `keepAll` (all the values are right, e.g. two sites). Other kinds: `done`.
   * A mass change confirmed with `done` runs now; dismissed, the pages stay.
   */
  async resolve(id: string, asked: Resolution | { done: true; note?: string }, by: string): Promise<CuratorItem> {
    const decision = "custom" in asked ? { custom: curatorText(asked.custom) } : asked;
    const item = await this.get(id);
    if (!item) throw new CuratorError("Voce non trovata.");
    if (item.status !== "open") throw new CuratorError("La voce non è più aperta.");
    if (item.kind === "conflict") {
      if ("done" in decision) throw new CuratorError("Per un conflitto scegli un valore.");
      if ("choice" in decision) {
        const values = (item.data.values as { valueNorm: string }[] | undefined) ?? [];
        if (!values.some((v) => v.valueNorm === decision.choice)) throw new CuratorError("Il valore scelto non è tra quelli in conflitto.");
      }
      if ("custom" in decision && !decision.custom) throw new CuratorError("Scrivi il valore corretto.");
    }
    const r = await this.sql`
      update curator_items set status = 'resolved', resolution = ${this.sql.json(decision as never)}, resolved_by = ${by}, resolved_at = now()
      where id = ${id} and status = 'open'`;
    if (!r.count) throw new CuratorError("La voce non è più aperta."); // another curator decided meanwhile
    if (item.kind === "conflict") await promoteSpace(this.sql, this.pages, item.spaceId, { subjects: [item.subject] });
    // a page to review, confirmed: it counts as checked from today
    if (item.kind === "review" && typeof item.data.pageId === "string") await verifyPage(this.sql, this.pages, item.data.pageId, by).catch((e) => (e instanceof CuratorError ? null : Promise.reject(e)));
    if (item.kind === "mass_change" && item.data.action === "remove") {
      await promoteSpace(this.sql, this.pages, item.spaceId, { cleanup: true, confirmedRemovals: (item.data.subjects as string[] | undefined) ?? [] });
    }
    if (item.kind === "mass_change" && item.data.action === "join") {
      // the subjects become one: the pages of the others go, as the curator confirmed
      const subjects = (item.data.subjects as string[] | undefined) ?? [];
      await promoteSpace(this.sql, this.pages, item.spaceId, { subjects, confirmedRemovals: subjects });
    }
    return (await this.get(id))!;
  }

  /**
   * Applies an edit proposed by the cloud agent. The page must still be at the version the proposal was
   * written on; otherwise the proposal is superseded and must be made again.
   */
  async applyProposal(id: string, by: string): Promise<{ pageId: string; version: number }> {
    const item = await this.get(id);
    if (!item || item.kind !== "proposal") throw new CuratorError("Proposta non trovata.");
    if (item.status !== "open") throw new CuratorError("La proposta non è più aperta.");
    const d = item.data as { pageId: string; baseVersion: number; body: string };
    const page = await PageStore.get(this.sql, d.pageId);
    if (!page) throw new CuratorError("La pagina non esiste più.");
    if (page.version !== d.baseVersion) {
      await this.sql`update curator_items set status = 'superseded' where id = ${id}`;
      throw new CuratorError(`La pagina è cambiata dopo la proposta (versione ${page.version}, la proposta era sulla ${d.baseVersion}).`);
    }
    const r = await this.pages
      .upsert({ vaultId: page.vaultId, id: page.id, path: page.path, frontmatter: page.frontmatter, body: d.body, author: by, ifVersion: page.version })
      .catch((e) => Promise.reject(e instanceof PageVersionError ? new CuratorError("La pagina è cambiata in questo momento: rileggi la proposta e riprova.") : e));
    await this.sql`
      update curator_items set status = 'resolved', resolution = ${this.sql.json({ applied: true, version: r.page.version } as never)}, resolved_by = ${by}, resolved_at = now()
      where id = ${id}`;
    return { pageId: page.id, version: r.page.version };
  }

  async dismiss(id: string, by: string, note?: string): Promise<CuratorItem> {
    const item = await this.get(id);
    if (!item) throw new CuratorError("Voce non trovata.");
    if (item.status !== "open") throw new CuratorError("La voce non è più aperta.");
    // a dismissed conflict keeps every value, like `keepAll`
    const r = await this.sql`
      update curator_items set status = ${item.kind === "conflict" ? "resolved" : "dismissed"},
             resolution = ${this.sql.json((item.kind === "conflict" ? { keepAll: true, note: note ?? null } : { note: note ?? null }) as never)},
             resolved_by = ${by}, resolved_at = now()
      where id = ${id} and status = 'open'`;
    if (!r.count) throw new CuratorError("La voce non è più aperta.");
    if (item.kind === "conflict") await promoteSpace(this.sql, this.pages, item.spaceId, { subjects: [item.subject] });
    return (await this.get(id))!;
  }
}
