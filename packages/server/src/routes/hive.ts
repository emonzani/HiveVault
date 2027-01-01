/**
 * Hive and dream cycle: curator queue (decisions on conflicts, duplicate merges), cells that
 * feed a space, reports of the nightly cycle, generated indexes (llms.txt), manual start.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Access, AuthError, type AuthService } from "@cb/auth";
import { embeddingStatus, PageVersionError, startReembed, withReader, type PageStore, type ReembedVaultTask } from "@cb/brain";
import type { Sql } from "@cb/db";
import { Curator, CuratorError, DreamBusyError, DreamVaultError, feedsOf, mergePages, MergeVisibilityError, renderIndexes, setFeeds, startDream, type DreamTask } from "@cb/hive";
import type { TaskEngine } from "@cb/tasks";
import { meta, requireAction, requireAuth, requireUser } from "../http.ts";

const str = (max = 200) => ({ type: "string", minLength: 1, maxLength: max }) as const;

export interface HiveDeps {
  curator: Curator;
  pages: PageStore;
  engine?: TaskEngine;
  dream?: DreamTask;
  dreamWindow?: string;
  /** Migration to the configured embedding model, and that model. */
  reembed?: ReembedVaultTask;
  embedModel?: string;
}

export function hiveRoutes(app: FastifyInstance, sql: Sql, auth: AuthService, d: HiveDeps): void {
  /** An API account reads only with the scope "read", as in the other read routes. */
  const apiMayRead = (req: FastifyRequest) => {
    const a = requireAuth(req);
    if (a.principal.kind === "api" && !a.principal.scopes.includes("read")) throw new AuthError("forbidden", "Questo account API non ha l'ambito di lettura.");
    return a;
  };

  /** Vaults where the caller curates (curate or admin permission). */
  const curated = (req: FastifyRequest) => {
    const a = requireUser(req);
    return { a, ids: [...a.ctx.vaults.keys()].filter((v) => Access.can(a.ctx, "vault.curate", v)) };
  };

  /** Pages whose titles or values an item shows, when it is not tied to one page. */
  type PageRef = { id?: string; pageId?: string };
  const shownPages = (i: { kind: string; data: Record<string, unknown> }): string[] => {
    const refs: (PageRef | undefined)[] =
      i.kind === "duplicate"
        ? [i.data.a as PageRef | undefined, i.data.b as PageRef | undefined]
        : i.kind === "conflict"
          ? ((i.data.values as { refs?: PageRef[] }[] | undefined) ?? []).flatMap((v) => v.refs ?? [])
          : [];
    return refs.map((r) => r?.id ?? r?.pageId).filter((x): x is string => !!x);
  };
  const PAIR_KINDS = ["near_duplicate", "duplicate", "conflict"];

  /**
   * Items above the caller: near-duplicates whose two sources they may not both read, duplicates
   * and conflicts with a page above their clearance. Only the classification counts for pages: the
   * curator of a space sees the conflicts of cells they are not in.
   */
  async function hiddenPairs(a: ReturnType<typeof requireUser>, items: { id: string; kind: string; data: Record<string, unknown> }[]): Promise<Set<string>> {
    const near = items.filter((i) => i.kind === "near_duplicate");
    const ids = near.flatMap((i) => [(i.data.a as { id?: string } | undefined)?.id, (i.data.b as { id?: string } | undefined)?.id]).filter((x): x is string => !!x);
    const reader = Access.toReader(a.ctx);
    const pageIds = [...new Set(items.flatMap(shownPages))];
    const above = new Set(
      pageIds.length
        ? (await sql<{ id: string }[]>`select id from pages where id = any(${pageIds}) and classification > ${reader.clearance}`).map((r) => r.id)
        : [],
    );
    const hidden = new Set(items.filter((i) => shownPages(i).some((x) => above.has(x))).map((i) => i.id));
    if (!ids.length) return new Set([...hidden, ...near.map((i) => i.id)]);
    const readable = new Set(
      (await withReader(sql, reader, (tx) => tx<{ id: string }[]>`select id from sources where id = any(${ids})`)).map((r) => r.id),
    );
    const both = (i: (typeof near)[number]) => readable.has((i.data.a as { id?: string } | undefined)?.id ?? "") && readable.has((i.data.b as { id?: string } | undefined)?.id ?? "");
    return new Set([...hidden, ...near.filter((i) => !both(i)).map((i) => i.id)]);
  }

  async function item(req: FastifyRequest, id: string) {
    const a = requireUser(req);
    const it = await d.curator.get(id);
    if (!it || !Access.can(a.ctx, "vault.curate", it.spaceId) || it.classification > a.ctx.clearance || (await hiddenPairs(a, [it])).size) throw new AuthError("not_found", "Voce non trovata.");
    // as in the list: an item tied to a page the caller cannot read does not exist for them
    if (it.pageId && !(await withReader(sql, Access.toReader(a.ctx), (tx) => tx`select 1 from pages where id = ${it.pageId!}`)).length) throw new AuthError("not_found", "Voce non trovata.");
    return { a, it };
  }

  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof PageVersionError) throw new AuthError("conflict", "La pagina è cambiata in questo momento: ricarica e riprova.");
      if (e instanceof CuratorError || e instanceof MergeVisibilityError) throw new AuthError("invalid_request", e.message);
      throw e;
    }
  };

  app.get<{ Querystring: { status?: string; kind?: string; vault?: string } }>(
    "/api/curator",
    { schema: { querystring: { type: "object", properties: { status: { enum: ["open", "resolved", "dismissed", "superseded"] }, kind: str(20), vault: str(64) } } } },
    async (req) => {
      const { a, ids } = curated(req);
      const spaces = req.query.vault ? ids.filter((v) => v === req.query.vault) : ids;
      const items = await d.curator.list(spaces, { ...(req.query.status ? { status: req.query.status } : {}), ...(req.query.kind ? { kind: req.query.kind } : {}) });
      // an item tied to a page the caller cannot read (classification) is not shown
      const pageIds = [...new Set(items.map((i) => i.pageId).filter((x): x is string => !!x))];
      const visible = new Set(
        pageIds.length
          ? (await withReader(sql, Access.toReader(a.ctx), (tx) => tx<{ id: string }[]>`select id from pages where id = any(${pageIds})`)).map((r) => r.id)
          : [],
      );
      const names = new Map((await sql<{ id: string; name: string }[]>`select id, name from vaults where id = any(${spaces})`).map((v) => [v.id, v.name]));
      // rectifications list the cited pages and documents: only those the caller may read
      type Ref = { id: string };
      const rect = items.filter((i) => i.kind === "rectification");
      const refIds = rect.flatMap((i) => [...((i.data.pages as Ref[] | undefined) ?? []), ...((i.data.sources as Ref[] | undefined) ?? [])].map((r) => r.id));
      // near-duplicates, duplicates and conflicts: only when the caller may read what they show
      const hidden = await hiddenPairs(a, items);
      const readable = new Set(
        refIds.length
          ? (await withReader(sql, Access.toReader(a.ctx), (tx) => tx<{ id: string }[]>`
              select id from pages where id = any(${refIds}) union select id from sources where id = any(${refIds})`)).map((r) => r.id)
          : [],
      );
      const only = (list: unknown) => ((list as Ref[] | undefined) ?? []).filter((r) => readable.has(r.id));
      return items
        .filter((i) => i.classification <= a.ctx.clearance && (!i.pageId || visible.has(i.pageId)))
        .filter((i) => !hidden.has(i.id))
        .map((i) => ({
          ...i,
          ...(i.kind === "rectification" ? { data: { ...i.data, pages: only(i.data.pages), sources: only(i.data.sources) } } : {}),
          vaultName: names.get(i.spaceId) ?? i.spaceId,
        }));
    },
  );

  app.get("/api/curator/counts", async (req) => {
    const { a, ids } = curated(req);
    const counts = await d.curator.counts(ids, a.ctx.clearance);
    // the open items the caller cannot read are not counted (the list hides them)
    const pairs = (await Promise.all(PAIR_KINDS.map((kind) => d.curator.list(ids, { status: "open", kind, limit: 1000 })))).flat().filter((i) => i.classification <= a.ctx.clearance);
    const hidden = await hiddenPairs(a, pairs);
    // the same for items tied to a page: one above the caller's clearance is not in their list
    const tied = await sql<{ id: string; spaceId: string; pageId: string }[]>`
      select id, space_id as "spaceId", page_id as "pageId" from curator_items where space_id = any(${ids}) and status = 'open' and page_id is not null and classification <= ${a.ctx.clearance}`;
    const tiedPages = [...new Set(tied.map((i) => i.pageId))];
    const visible = new Set(
      tiedPages.length ? (await withReader(sql, Access.toReader(a.ctx), (tx) => tx<{ id: string }[]>`select id from pages where id = any(${tiedPages})`)).map((r) => r.id) : [],
    );
    const unseen = new Map([...pairs.filter((i) => hidden.has(i.id)), ...tied.filter((i) => !visible.has(i.pageId))].map((i) => [i.id, i.spaceId]));
    for (const space of unseen.values()) if (counts[space]) counts[space]!--;
    return { total: Object.values(counts).reduce((a, b) => a + b, 0), byVault: counts, curates: ids.length > 0 };
  });

  app.post<{ Params: { id: string }; Body: { choice?: string; custom?: string; keepAll?: boolean } }>(
    "/api/curator/:id/resolve",
    { schema: { body: { type: "object", properties: { choice: str(500), custom: str(500), keepAll: { type: "boolean" } }, additionalProperties: false } } },
    async (req) => {
      const { a, it } = await item(req, req.params.id);
      const b = req.body;
      const decision = b.choice ? { choice: b.choice } : b.custom ? { custom: b.custom.trim() } : b.keepAll ? { keepAll: true as const } : null;
      if (!decision && it.kind === "conflict") throw new AuthError("invalid_request", "Scegli un valore, scrivine uno o tieni tutti i valori.");
      const r = await wrap(() => d.curator.resolve(it.id, decision ?? { done: true }, a.principal.id));
      await auth.audit.writeNow({ principalId: a.principal.id, action: "curator.resolve", resource: it.id, ...meta(req), data: { space: it.spaceId, kind: it.kind, decision } });
      return r;
    },
  );

  app.post<{ Params: { id: string }; Body: { note?: string } }>(
    "/api/curator/:id/dismiss",
    { schema: { body: { type: "object", properties: { note: { type: "string", maxLength: 500 } }, additionalProperties: false } } },
    async (req) => {
      const { a, it } = await item(req, req.params.id);
      const r = await wrap(() => d.curator.dismiss(it.id, a.principal.id, req.body?.note));
      await auth.audit.writeNow({ principalId: a.principal.id, action: "curator.dismiss", resource: it.id, ...meta(req), data: { space: it.spaceId, kind: it.kind } });
      return r;
    },
  );

  /** Duplicate candidates: merge the two pages, keeping the one the curator chose. */
  app.post<{ Params: { id: string }; Body: { keep: string } }>(
    "/api/curator/:id/merge",
    { schema: { body: { type: "object", required: ["keep"], properties: { keep: str(64) }, additionalProperties: false } } },
    async (req) => {
      const { a, it } = await item(req, req.params.id);
      if (it.kind !== "duplicate" || it.status !== "open") throw new AuthError("invalid_request", "Questa voce non è un duplicato da unire.");
      const ids = [(it.data.a as { id: string }).id, (it.data.b as { id: string }).id];
      if (!ids.includes(req.body.keep)) throw new AuthError("invalid_request", "La pagina da tenere non fa parte della coppia.");
      Access.require(a.ctx, "vault.write", it.spaceId);
      const found = await sql<{ id: string }[]>`select id from pages where id = any(${ids}) and vault_id = ${it.spaceId}`;
      if (found.length < 2) {
        await sql`update curator_items set status = 'superseded' where id = ${it.id} and status = 'open'`;
        throw new AuthError("conflict", "Una delle due pagine non esiste più (già unita o rimossa). La voce è chiusa.");
      }
      const r = await wrap(() => mergePages(sql, d.pages, req.body.keep, ids.find((x) => x !== req.body.keep)!, `curator:${a.principal.id}`));
      await d.curator.resolve(it.id, { done: true, note: `unite in ${r.kept}` }, a.principal.id);
      await auth.audit.writeNow({ principalId: a.principal.id, action: "curator.merge", resource: it.id, ...meta(req), data: { kept: r.kept, removed: r.removed } });
      return r;
    },
  );

  /** Edits proposed by the cloud agent: applied by a person with write permission on the vault. */
  app.post<{ Params: { id: string } }>("/api/curator/:id/apply", async (req) => {
    const { a, it } = await item(req, req.params.id);
    if (it.kind !== "proposal") throw new AuthError("invalid_request", "Questa voce non è una proposta di modifica.");
    Access.require(a.ctx, "vault.write", it.spaceId);
    const r = await wrap(() => d.curator.applyProposal(it.id, a.principal.id));
    await auth.audit.writeNow({ principalId: a.principal.id, action: "curator.apply", resource: it.id, ...meta(req), data: r });
    return r;
  });

  // ---------------------------------------------------------------------------
  // Feeds of a space (administrators)
  // ---------------------------------------------------------------------------
  app.get<{ Params: { id: string } }>("/api/admin/vaults/:id/feeds", async (req) => {
    requireAction(req, "admin.vaults");
    return feedsOf(sql, req.params.id);
  });

  app.put<{ Params: { id: string }; Body: { feeds: { cellId: string; types?: string[] }[] } }>(
    "/api/admin/vaults/:id/feeds",
    {
      schema: {
        body: {
          type: "object",
          required: ["feeds"],
          properties: {
            feeds: {
              type: "array",
              maxItems: 1000,
              items: { type: "object", required: ["cellId"], properties: { cellId: str(64), types: { type: "array", maxItems: 10, items: str(40) } }, additionalProperties: false },
            },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const a = requireAction(req, "admin.vaults");
      const ids = [req.params.id, ...req.body.feeds.map((f) => f.cellId)];
      const found = await sql<{ id: string; kind: string }[]>`select id, kind from vaults where id = any(${ids})`;
      const space = found.find((v) => v.id === req.params.id);
      if (!space) throw new AuthError("not_found", "Vault non trovato.");
      if (space.kind !== "space") throw new AuthError("invalid_request", "Solo uno spazio dell'alveare riceve informazioni dalle celle.");
      if (req.body.feeds.some((f) => !found.some((v) => v.id === f.cellId && v.kind === "cell"))) throw new AuthError("invalid_request", "Ogni sorgente deve essere una cella esistente.");
      await setFeeds(sql, req.params.id, req.body.feeds);
      await auth.audit.writeNow({ principalId: a.principal.id, action: "admin.vault.feeds", resource: req.params.id, ...meta(req), data: { feeds: req.body.feeds } });
      return feedsOf(sql, req.params.id);
    },
  );

  /** Starts the cycle of a vault now (outside the window too); the budget still applies. Body `{ full: true }`: every page, not only the changed ones. */
  app.post<{ Params: { id: string }; Body: { full?: unknown } | undefined }>(
    "/api/admin/vaults/:id/dream",
    async (req, reply) => {
      const a = requireAction(req, "admin.vaults");
      if (!d.engine || !d.dream) throw new AuthError("invalid_request", "Il ciclo notturno non è attivo in questo processo.");
      const full = req.body?.full === true;
      try {
        const r = await startDream(sql, d.dream, { vaultId: req.params.id, window: d.dreamWindow ?? "22:00-06:00", full });
        await auth.audit.writeNow({ principalId: a.principal.id, action: "admin.vault.dream", resource: r.vaultId, data: { full }, ...meta(req) });
        return reply.status(202).send({ taskId: r.taskId, night: r.night });
      } catch (e) {
        if (e instanceof DreamBusyError) throw new AuthError("conflict", e.message);
        if (e instanceof DreamVaultError) throw new AuthError("not_found", e.message);
        throw e;
      }
    },
  );

  /** Vectors of a vault by model: current, of another model (to migrate), missing. */
  app.get<{ Params: { id: string } }>("/api/admin/vaults/:id/embeddings", async (req) => {
    requireAction(req, "admin.vaults");
    if (!d.embedModel) throw new AuthError("invalid_request", "Nessun modello di embedding configurato.");
    const [v] = await sql<{ id: string }[]>`select id from vaults where id = ${req.params.id}`;
    if (!v) throw new AuthError("not_found", "Vault non trovato.");
    // the migration of this vault to the configured model (its request id, the unique index of
    // tasks: the console polls this while it runs): its phase, or its result when done
    const [task] = await sql<{ id: string; status: string; phase: string; error: string | null; updatedAt: Date }[]>`
      select id, status, phase, error, updated_at as "updatedAt" from tasks where request_id = ${`reembed:${v.id}:${d.embedModel}`}`;
    return { model: d.embedModel, ...(await embeddingStatus(sql, v.id, d.embedModel)), task: task ?? null };
  });

  /** Starts the migration of a vault to the configured embedding model (after a model change). */
  app.post<{ Params: { id: string } }>("/api/admin/vaults/:id/reembed", async (req, reply) => {
    const a = requireAction(req, "admin.vaults");
    if (!d.engine || !d.reembed || !d.embedModel) throw new AuthError("invalid_request", "La migrazione degli embedding non è attiva in questo processo.");
    const [v] = await sql<{ id: string }[]>`select id from vaults where id = ${req.params.id}`;
    if (!v) throw new AuthError("not_found", "Vault non trovato.");
    const r = await startReembed(sql, d.reembed, v.id, d.embedModel);
    await auth.audit.writeNow({ principalId: a.principal.id, action: "admin.vault.reembed", resource: v.id, data: { model: d.embedModel, created: r.created }, ...meta(req) });
    return reply.status(202).send({ taskId: r.taskId, created: r.created, ...r.status });
  });

  // ---------------------------------------------------------------------------
  // Reports and indexes (readers of the vault)
  // ---------------------------------------------------------------------------
  app.get<{ Querystring: { limit?: number } }>("/api/dream", { schema: { querystring: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 200 } } } } }, async (req) => {
    const a = apiMayRead(req);
    return withReader(sql, Access.toReader(a.ctx), (tx) => tx`
      select r.vault_id as "vaultId", v.name as "vaultName", v.kind, to_char(r.night, 'YYYY-MM-DD') as night, r.status, r.step, r.report, r.tokens,
             r.started_at as "startedAt", r.finished_at as "finishedAt"
      from dream_runs r join vaults v on v.id = r.vault_id
      order by r.night desc, v.kind, v.name limit ${req.query.limit ?? 60}`);
  });

  app.get<{ Params: { vaultId: string; name: string } }>("/api/vaults/:vaultId/index/:name", async (req, reply) => {
    requireAction(req, "vault.read", req.params.vaultId);
    if (!["index", "llms"].includes(req.params.name)) throw new AuthError("not_found", "Indice non trovato.");
    const a = apiMayRead(req);
    // built under the caller's clearance: titles and summaries above it never appear
    const r = await withReader(sql, Access.toReader(a.ctx, [req.params.vaultId]), (tx) => renderIndexes(tx, req.params.vaultId));
    if (!r) throw new AuthError("not_found", "Vault non trovato.");
    reply.header("content-type", req.params.name === "llms" ? "text/plain; charset=utf-8" : "text/markdown; charset=utf-8");
    return req.params.name === "llms" ? r.llms : r.index;
  });
}
