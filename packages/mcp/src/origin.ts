/**
 * Where a page or a document comes from, in a few words for the agent: a text that arrived
 * by email deserves less trust than one a colleague wrote.
 *
 * The ids must already be readable by the caller. The lookup runs as the owner role, because readers
 * see neither the accounts nor the parents of a document, and gives back only the kind of the origin:
 * never a name, a path or an id.
 */
import type { Sql } from "@cb/db";

const EMAIL = ["eml", "msg", "mbox", "pst"];

interface SourceRow {
  id: string;
  origin: string;
  by: string | null;
  nested: boolean;
  email: boolean;
}

function sourceLabel(r: SourceRow): string {
  const how =
    r.origin === "connector" ? "connettore"
    : r.origin === "link" ? "link web"
    : r.origin === "import" ? "importazione da cartella"
    : r.by === "api" ? "caricato da un agente o da un account API"
    : r.by === "user" ? "caricato da una persona"
    : "caricato";
  return [r.nested ? "allegato" : "", r.email ? "email" : "", how].filter(Boolean).join(", ");
}

/** The way in of a document is the one of the file that held it: an attachment follows its email. */
async function sourceOrigins(sql: Sql, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await sql<SourceRow[]>`
    with recursive up as (
      select id as leaf, id, parent_id, origin, created_by, split_part(coalesce(parser_version, ''), '@', 1) = any(${EMAIL}) as email, 0 as depth
      from sources where id = any(${ids})
      union all
      select up.leaf, s.id, s.parent_id, s.origin, s.created_by, up.email or split_part(coalesce(s.parser_version, ''), '@', 1) = any(${EMAIL}), up.depth + 1
      from sources s join up on s.id = up.parent_id where up.depth < 20)
    select up.leaf as id, up.origin, p.kind as by, up.depth > 0 as nested, up.email
    from up left join principals p on p.id = up.created_by where up.parent_id is null`;
  return new Map(rows.map((r) => [r.id, sourceLabel(r)]));
}

/** Origin of pages (`ent_…`) and documents (`src_…`), by id. */
export async function originsOf(sql: Sql, ids: string[]): Promise<Map<string, string>> {
  const out = await sourceOrigins(sql, ids.filter((i) => i.startsWith("src_")));
  const pageIds = ids.filter((i) => !i.startsWith("src_"));
  if (!pageIds.length) return out;
  const pages = await sql<{ id: string; source: string | null; night: boolean; captured: boolean; compiled: boolean; kinds: string[] }[]>`
    select p.id, (select s.id from sources s where s.compiled_page = p.id limit 1) as source,
           (p.frontmatter ? 'hive_subject' or p.path like '\\_inbox/%') as night, p.frontmatter ? 'captured_by' as captured,
           exists (select 1 from unnest(w.authors) a where a like 'compiler:%') as compiled,
           array(select distinct kind from principals where id = any(w.authors)) as kinds
    from pages p
    cross join lateral (select array(select p.created_by where p.created_by is not null union select v.author from page_versions v where v.page_id = p.id and v.author is not null) as authors) w
    where p.id = any(${pageIds})`;
  const docs = await sourceOrigins(sql, pages.map((p) => p.source).filter((s): s is string => !!s));
  for (const p of pages) {
    const doc = p.source ? docs.get(p.source) : undefined;
    if (doc) out.set(p.id, `documento (${doc})`);
    else if (p.night) out.set(p.id, "ciclo notturno, da altre pagine");
    else {
      const who = [p.compiled ? "compilata dai documenti" : "", p.captured || p.kinds.includes("api") ? "scritta da un agente" : "", p.kinds.includes("user") ? "scritta da una persona" : ""].filter(Boolean);
      out.set(p.id, who.join(", ") || "non registrata");
    }
  }
  return out;
}
