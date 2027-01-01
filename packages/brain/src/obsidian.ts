/**
 * Export and import of a vault as an Obsidian folder (plan §3.3).
 *
 *   AGENTS.md            the "Parti da qui" page of the vault, or a generated entry file
 *   CONTEXT.md           map of the folders (generated)
 *   SCHEMA.md            rules of the vault
 *   index.md             catalog by category: "- [[Title]] — tldr" (LLM-Wiki index)
 *   llms.txt             map for agents (llms.txt format)
 *   entities/…, concepts/…, decisions/…, processes/…, sources/…, syntheses/…, notes/…
 *   <folder>/CONTEXT.md  the largest pages of the folder with their cost (generated)
 *
 * AGENTS.md and the CONTEXT.md files follow the Interpretable Context Methodology (ICM, arXiv
 * 2603.16021): an agent that reads the export without the server starts at AGENTS.md, goes to
 * the map of one folder and loads only the pages it needs. Generated files carry
 * `generated: hivevault` and an import skips them.
 *
 * Obsidian resolves [[Title]] by file name, so a page is written as "<folder>/<Title>.md"
 * (characters not allowed in file names are replaced; the real title stays in the
 * frontmatter). The frontmatter keeps the page id: importing the export again updates the
 * same pages instead of creating copies.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Sql } from "@cb/db";
import { CLASSIFICATIONS, classificationLevel, PERSONAL, VISIBILITIES } from "./access.ts";
import { parseDocument, serializeDocument } from "./markdown.ts";
import { pageCols, pageFolder, PageStore, START_PAGE_PATH, type Page } from "./pages.ts";

const RESERVED = new Set(["schema.md", "index.md", "llms.txt", "log.md"]);
const FOLDER_TITLES: Record<string, string> = {
  entities: "Entità",
  concepts: "Concetti",
  decisions: "Decisioni",
  processes: "Procedure",
  sources: "Sorgenti",
  syntheses: "Sintesi",
  notes: "Note",
};

/** File name for a title: Obsidian-safe and unique in its folder. */
export function obsidianFileName(title: string): string {
  const clean = title.replace(/[\\/:*?"<>|#^[\]]/g, "-").replace(/\s+/g, " ").replace(/^\.+/, "").trim();
  // by code points: half an emoji is not a valid file name nor a valid URI
  return [...clean].slice(0, 120).join("") || "Pagina";
}

/** Frontmatter mark of the files an export writes for agents; an import skips them. */
export const GENERATED_MARK = "hivevault";
/** Pages listed in the CONTEXT.md of one folder: the map stays small, index.md has them all. */
const CONTEXT_PAGES = 100;

export interface ExportResult {
  dir: string;
  pages: number;
  files: number;
}

export async function exportVault(sql: Sql, vaultId: string, dir: string): Promise<ExportResult> {
  const [vault] = await sql<{ name: string; slug: string; schemaMd: string }[]>`
    select name, slug, schema_md as "schemaMd" from vaults where id = ${vaultId}`;
  if (!vault) throw new Error(`vault ${vaultId} not found`);
  // "personale" pages stay out: an export is made by an administrator
  const pages = await sql<Page[]>`select ${sql.unsafe(pageCols())} from pages where vault_id = ${vaultId} and classification <> ${PERSONAL} order by type, title`;
  await mkdir(dir, { recursive: true });

  // the CONTEXT.md file of each folder is its map: no page takes that name
  const used = new Set<string>(pages.map((p) => `${pageFolder(p.type)}/context`));
  const files = new Map<string, string>(); // page id -> relative file
  const start = pages.find((p) => p.path === START_PAGE_PATH);
  if (start) files.set(start.id, START_PAGE_PATH);
  for (const p of pages) {
    if (p === start) continue;
    const folder = pageFolder(p.type);
    let name = obsidianFileName(p.title);
    for (let n = 2; used.has(`${folder}/${name}`.toLowerCase()); n++) name = `${obsidianFileName(p.title)} (${n})`;
    used.add(`${folder}/${name}`.toLowerCase());
    files.set(p.id, `${folder}/${name}.md`);
  }

  for (const p of pages) {
    const fm: Record<string, unknown> = { ...(p.frontmatter as Record<string, unknown>) };
    // the mark of generated files would make the import skip this page
    if (fm.generated === GENERATED_MARK) delete fm.generated;
    fm.id = p.id;
    fm.title = p.title;
    fm.type = p.type;
    fm.tldr = p.tldr || undefined;
    fm.classification = CLASSIFICATIONS[p.classification];
    fm.visibility = VISIBILITIES[p.visibility];
    fm.updated = p.updatedAt.toISOString().slice(0, 10);
    fm.tokens = p.tokens;
    const file = path.join(dir, files.get(p.id)!);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, serializeDocument(fm, p.body.endsWith("\n") ? p.body : p.body + "\n"), "utf8");
  }

  await writeFile(path.join(dir, "SCHEMA.md"), vault.schemaMd || `# Schema del vault ${vault.name}\n\nNessuna regola definita.\n`, "utf8");

  // index.md: content-oriented catalog (LLM-Wiki), one line per page
  const byFolder = new Map<string, Page[]>();
  for (const p of pages) {
    if (p === start) continue;
    const f = pageFolder(p.type);
    const list = byFolder.get(f);
    if (list) list.push(p);
    else byFolder.set(f, [p]);
  }
  const index = [`# Indice — ${vault.name}`, "", `${pages.length} pagine.`, ""];
  const llms = [`# ${vault.name}`, "", `> Vault "${vault.slug}" di HiveVault: ${pages.length} pagine. Leggi SCHEMA.md per le convenzioni.`, ""];
  for (const [folder, ps] of [...byFolder.entries()].sort()) {
    index.push(`## ${FOLDER_TITLES[folder] ?? folder}`, "");
    llms.push(`## ${FOLDER_TITLES[folder] ?? folder}`, "");
    for (const p of ps) {
      const file = files.get(p.id)!;
      const link = path.basename(file, ".md");
      index.push(`- [[${link}${link !== p.title ? `|${p.title}` : ""}]] — ${p.tldr || "(senza sintesi)"}`);
      llms.push(`- [${p.title}](${encodeURI(file)}): ${p.tldr || p.type} (${p.tokens} token)`);
    }
    index.push("");
    llms.push("");
  }
  await writeFile(path.join(dir, "index.md"), index.join("\n"), "utf8");
  await writeFile(path.join(dir, "llms.txt"), llms.join("\n"), "utf8");
  const icm = await writeContextFiles(dir, vault, byFolder, files, !!start);
  return { dir, pages: pages.length, files: pages.length + 3 + icm };
}

/**
 * AGENTS.md (when the vault has no "Parti da qui" page), the map CONTEXT.md and one CONTEXT.md
 * per folder. Returns the number of files written.
 */
async function writeContextFiles(dir: string, vault: { name: string; slug: string }, byFolder: Map<string, Page[]>, files: Map<string, string>, hasStart: boolean): Promise<number> {
  const head = (title: string) => [`---`, `generated: ${GENERATED_MARK}`, `---`, `# ${title}`, ``];
  const folders = [...byFolder.entries()].sort();
  const write = (rel: string, lines: string[]) => writeFile(path.join(dir, rel), lines.join("\n"), "utf8");
  let n = 0;
  if (!hasStart) {
    await write(START_PAGE_PATH, [
      ...head(`${vault.name}: parti da qui`),
      `Vault "${vault.slug}" di HiveVault, esportato in Markdown.`,
      ``,
      `1. Leggi CONTEXT.md: dice cosa c'è in ogni cartella.`,
      `2. Apri il CONTEXT.md della cartella che ti serve e carica solo le pagine utili.`,
      `3. SCHEMA.md contiene le convenzioni del vault, index.md l'elenco completo delle pagine.`,
      ``,
      `Cita ogni fatto con l'id della pagina (campo id del frontmatter).`,
      ``,
    ]);
    n++;
  }
  await write("CONTEXT.md", [
    ...head(`Mappa — ${vault.name}`),
    `Ogni cartella ha un CONTEXT.md con le sue pagine e il costo in token di ognuna.${hasStart ? " Le regole del vault sono in AGENTS.md." : ""}`,
    ``,
    ...folders.map(([f, ps]) => `- [${FOLDER_TITLES[f] ?? f}](${f}/CONTEXT.md): ${ps.length} pagine, ${ps.reduce((a, p) => a + p.tokens, 0)} token`),
    ``,
  ]);
  n++;
  for (const [folder, ps] of folders) {
    // the largest pages first: in a compiled vault they are the pages with the most knowledge
    const shown = [...ps].sort((a, b) => b.tokens - a.tokens || a.title.localeCompare(b.title)).slice(0, CONTEXT_PAGES);
    await write(`${folder}/CONTEXT.md`, [
      ...head(`${FOLDER_TITLES[folder] ?? folder} — ${vault.name}`),
      `${ps.length} pagine.${ps.length > CONTEXT_PAGES ? ` Qui le ${CONTEXT_PAGES} più ampie; le altre sono in ../index.md.` : ""}`,
      ``,
      ...shown.map((p) => `- [${p.title}](${encodeURI(path.basename(files.get(p.id)!))}): ${p.tldr || p.type} (${p.tokens} token)`),
      ``,
    ]);
    n++;
  }
  return n;
}

export interface ImportResult {
  pages: number;
  created: number;
  updated: number;
  unchanged: number;
  unresolvedLinks: number;
  /** Files left out: "personale" pages, or files that would overwrite one. */
  skipped: number;
  /** Pages that keep a level higher than the one in the file. */
  levelKept: number;
}

/** Imports every Markdown file of a folder (an Obsidian vault or an export) into a vault. */
export async function importVault(sql: Sql, store: PageStore, vaultId: string, dir: string, author = "import"): Promise<ImportResult> {
  async function walk(d: string): Promise<string[]> {
    const es = await readdir(d, { withFileTypes: true });
    const nested = await Promise.all(
      es.filter((e) => !e.name.startsWith(".")).map((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])),
    );
    return nested.flat();
  }
  const files = (await walk(dir)).filter((f) => f.toLowerCase().endsWith(".md")).sort();
  const res: ImportResult = { pages: 0, created: 0, updated: 0, unchanged: 0, unresolvedLinks: 0, skipped: 0, levelKept: 0 };
  // an import never creates, overwrites or reads "personale" pages: it is an administrator's tool
  const present = await sql<{ id: string; path: string; classification: number }[]>`select id, path, classification from pages where vault_id = ${vaultId}`;
  const personal = present.filter((p) => p.classification === PERSONAL);
  const levelById = new Map(present.map((p) => [p.id, p.classification]));
  const levelByPath = new Map(present.map((p) => [p.path, p.classification]));
  const personalIds = new Set(personal.map((p) => p.id));
  const personalPaths = new Set(personal.map((p) => p.path));
  for (const f of files) {
    const rel = path.relative(dir, f).replaceAll("\\", "/");
    if (RESERVED.has(rel.toLowerCase())) {
      if (rel.toLowerCase() === "schema.md") {
        await sql`update vaults set schema_md = ${await readFile(f, "utf8")}, updated_at = now() where id = ${vaultId}`;
      }
      continue;
    }
    const markdown = await readFile(f, "utf8");
    const titleFromFile = path.basename(rel, ".md");
    // Obsidian notes often have no frontmatter title: the file name is the title.
    const doc = parseDocument(markdown);
    const fm: Record<string, unknown> = { ...doc.frontmatter, title: doc.frontmatter.title ?? titleFromFile };
    if (fm.generated === GENERATED_MARK) continue; // maps written by the export for agents
    if (classificationLevel(fm.classification, -1) === PERSONAL || personalPaths.has(rel) || (typeof fm.id === "string" && personalIds.has(fm.id))) {
      res.skipped++;
      continue;
    }
    // an older export does not lower a page whose level was raised since
    const now = (typeof fm.id === "string" ? levelById.get(fm.id) : undefined) ?? levelByPath.get(rel) ?? 0;
    if (classificationLevel(fm.classification, now) < now) {
      fm.classification = CLASSIFICATIONS[now];
      res.levelKept++;
    }
    const r = await store.upsert({ vaultId, frontmatter: fm, body: doc.body, path: rel, author });
    res.pages++;
    if (r.created) res.created++;
    else if (r.changed) res.updated++;
    else res.unchanged++;
  }
  const [{ n }] = (await sql`
    select count(*)::int as n from links where vault_id = ${vaultId} and dst_page is null and kind = 'wikilink'`) as unknown as [{ n: number }];
  res.unresolvedLinks = n;
  return res;
}

export { PageStore };
