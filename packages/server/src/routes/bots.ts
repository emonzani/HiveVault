/**
 * Chat bot for a self-hosted Mattermost: the slash command `/memoria <domanda>` answers from the
 * company memory with citations, as the person who asks.
 *
 * - Mattermost calls POST /api/bots/mattermost with the token of the slash command. Only a token
 *   listed in BOT_MATTERMOST_TOKENS is accepted (timing-safe compare).
 * - The person is found by the Mattermost user id, never by the user name (a Mattermost user can
 *   change it). The id is linked once: the person creates a code in "My account"
 *   (POST /api/me/bots/mattermost/code, valid 15 minutes) and sends `/memoria collega <code>`.
 *   The answer uses that person's vaults and clearance, capped at "interno" like the cloud agent
 *   (invariant 16), and never the person's personal vaults.
 * - The answer is ephemeral (only the person sees it). It goes back through the `response_url` of
 *   the command, which must be on the Mattermost server of BOT_MATTERMOST_URL (no other host).
 * - The question is audited (`bot.ask`), every page read too (`via: "mattermost"`).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { base32Encode, isUsable, requireLiveSession, type AuthService } from "@cb/auth";
import type { PageStore, SearchEngine } from "@cb/brain";
import type { Sql } from "@cb/db";
import { brainAskRaw, ToolError } from "@cb/mcp";
import type { ModelDispatcher } from "@cb/models";
import { createLogger } from "@cb/shared";
import { meta, requireUser } from "../http.ts";

const log = createLogger("bot");

export interface BotDeps {
  sql: Sql;
  auth: AuthService;
  search: SearchEngine;
  pages: PageStore;
  dispatcher?: ModelDispatcher;
  publicUrl: string;
  mattermost: { tokens: string[]; url: string };
  /** Sends the delayed answer (tests); default: fetch. */
  post?: (url: string, body: unknown) => Promise<void>;
}

interface SlashCommand {
  token?: string;
  user_id?: string;
  user_name?: string;
  text?: string;
  response_url?: string;
}

/** Minutes a link code is valid. */
export const LINK_CODE_MINUTES = 15;
const hashCode = (code: string) => createHash("sha256").update(code.trim().toUpperCase()).digest("hex");

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Citations ^[id] as numbered links, and the list of sources under the answer. */
export function renderAnswer(answer: string, citations: string[], publicUrl: string): string {
  const order: string[] = [];
  // linear time on a long run of spaces or of unclosed "^[" (see `extractCitations`)
  const text = answer.replace(/(?<![ \t])[ \t]*\^\[([^\]\n]+)(\])?/g, (m, id: string, close?: string) => {
    if (!close) return m;
    const c = id.trim();
    if (!citations.includes(c)) return "";
    if (!order.includes(c)) order.push(c);
    return ` [${order.indexOf(c) + 1}]`;
  });
  const link = (c: string) => {
    const [base, anchor] = c.split("#") as [string, string | undefined];
    return base.startsWith("src_") ? `${publicUrl}/#/sorgente/${encodeURIComponent(base)}` : `${publicUrl}/#/p/${encodeURIComponent(base)}${anchor && !/^c\d+$/.test(anchor) ? `/${encodeURIComponent(anchor)}` : ""}`;
  };
  // mentions in a model answer must not notify anybody
  const safe = text.replace(/@(?=[\w.-])/g, "@​").trim();
  return order.length ? `${safe}\n\n${order.map((c, i) => `[${i + 1}] ${link(c)}`).join("\n")}` : safe;
}

export function botRoutes(app: FastifyInstance, d: BotDeps): void {
  const base = new URL(d.mattermost.url);
  const post =
    d.post ??
    (async (url: string, body: unknown) => {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error" });
      if (!r.ok) throw new Error(`Mattermost: HTTP ${r.status}`);
    });

  // the person's side of the link: a code to send from Mattermost, the linked account, unlink
  app.get("/api/me/bots/mattermost", async (req) => {
    const a = requireUser(req);
    const [l] = await d.sql<{ name: string | null; at: Date }[]>`
      select external_name as name, linked_at as at from bot_links where provider = 'mattermost' and principal_id = ${a.principal.id}`;
    return { available: true, linked: l ? { name: l.name, at: l.at } : null, codeMinutes: LINK_CODE_MINUTES };
  });

  app.post("/api/me/bots/mattermost/code", async (req) => {
    const a = requireUser(req);
    const code = base32Encode(randomBytes(5)); // 8 characters, 40 bits, valid for minutes
    const expiresAt = new Date(Date.now() + LINK_CODE_MINUTES * 60_000);
    await d.sql.begin(async (tx) => {
      if (a.session) await requireLiveSession(tx, a.session.id);
      await tx`delete from bot_link_codes where principal_id = ${a.principal.id} or expires_at < now()`;
      await tx`insert into bot_link_codes (code_hash, provider, principal_id, expires_at) values (${hashCode(code)}, 'mattermost', ${a.principal.id}, ${expiresAt})`;
    });
    await d.auth.audit.writeNow({ principalId: a.principal.id, action: "me.bot.code", resource: "mattermost", ...meta(req) });
    return { code, expiresAt };
  });

  app.delete("/api/me/bots/mattermost", async (req) => {
    const a = requireUser(req);
    await d.sql`delete from bot_links where provider = 'mattermost' and principal_id = ${a.principal.id}`;
    await d.auth.audit.writeNow({ principalId: a.principal.id, action: "me.bot.unlink", resource: "mattermost", ...meta(req) });
    return { linked: null };
  });

  // one question at a time per person: the chat model serves one request at a time (invariant 2)
  // and a burst of slash commands would hold back the compilation of everybody else
  const asking = new Set<string>();

  void app.register(async (sub) => {
    // Mattermost sends slash commands as a form
    sub.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 16_384 }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    });

    sub.post<{ Body: SlashCommand }>("/api/bots/mattermost", async (req, reply) => {
      const b = req.body ?? {};
      if (!b.token || !d.mattermost.tokens.some((t) => same(t, b.token!))) return reply.status(401).send({ text: "Token non valido." });
      const ephemeral = (text: string) => ({ response_type: "ephemeral", text });
      const question = (b.text ?? "").trim();
      if (!question || /^(aiuto|help)$/i.test(question)) {
        return ephemeral("Scrivi `/memoria` e una domanda, per esempio `/memoria chi è il referente acquisti di Acme?`. La risposta usa i vault che puoi leggere, fino a «interno», e cita le fonti. La prima volta collega il tuo account: crea un codice in «Il mio account» e scrivi `/memoria collega <codice>`.");
      }
      if (question.length > 2000) return ephemeral("La domanda è troppo lunga (al massimo 2000 caratteri).");
      // the delayed answer goes only to the Mattermost server of the configuration
      let target: URL;
      try {
        target = new URL(b.response_url ?? "");
      } catch {
        return reply.status(400).send(ephemeral("Manca response_url."));
      }
      if (target.origin !== base.origin) return reply.status(400).send(ephemeral("response_url non è sul server Mattermost configurato."));

      const userId = (b.user_id ?? "").trim();
      if (!userId || userId.length > 64) return reply.status(400).send(ephemeral("Manca user_id."));

      // `/memoria collega <codice>`: links this Mattermost account to the person who made the code
      const link = /^collega\s+(\S{4,32})$/i.exec(question);
      if (link) {
        // one transaction: a reset of the account waits for the code, then removes the link too
        const code = await d.sql.begin(async (tx) => {
          const [c] = await tx<{ principalId: string }[]>`
            delete from bot_link_codes where code_hash = ${hashCode(link[1]!)} and provider = 'mattermost' and expires_at > now()
            returning principal_id as "principalId"`;
          if (!c) return null;
          await tx`delete from bot_links where provider = 'mattermost' and (external_id = ${userId} or principal_id = ${c.principalId})`;
          await tx`insert into bot_links (provider, external_id, principal_id, external_name) values ('mattermost', ${userId}, ${c.principalId}, ${(b.user_name ?? "").slice(0, 64) || null})`;
          return c;
        });
        if (!code) {
          d.auth.audit.write({ principalId: null, action: "bot.link", resource: "mattermost", outcome: "denied", ip: req.ip, data: { mattermostUser: userId } });
          return ephemeral("Il codice non è valido o è scaduto. Crea un codice nuovo in «Il mio account».");
        }
        await d.auth.audit.writeNow({ principalId: code.principalId, action: "bot.link", resource: "mattermost", ip: req.ip, data: { mattermostUser: userId } });
        return ephemeral("Account collegato. Ora scrivi `/memoria` e una domanda.");
      }

      const [linked] = await d.sql<{ principalId: string }[]>`select principal_id as "principalId" from bot_links where provider = 'mattermost' and external_id = ${userId}`;
      const principal = linked ? await d.auth.principals.get(linked.principalId) : undefined;
      if (!principal || principal.kind !== "user" || !isUsable(principal)) {
        return ephemeral("Il tuo account Mattermost non è collegato alla memoria aziendale. In HiveVault apri «Il mio account», crea un codice per Mattermost e scrivi `/memoria collega <codice>`.");
      }
      if (asking.has(principal.id)) return ephemeral("Sto ancora rispondendo alla tua domanda precedente: aspetta la risposta.");
      const ctx = await d.auth.access.context(principal);
      const vaults = new Map([...ctx.vaults.entries()].filter(([v]) => !ctx.personal.includes(v)));
      d.auth.audit.write({ principalId: principal.id, action: "bot.ask", resource: "mattermost", ip: req.ip, data: { chars: question.length } });

      // the model may take a while: the answer follows through response_url
      asking.add(principal.id);
      void (async () => {
        let text: string;
        try {
          const r = await brainAskRaw(
            {
              sql: d.sql,
              search: d.search,
              pages: d.pages,
              ...(d.dispatcher ? { dispatcher: d.dispatcher } : {}),
              audit: d.auth.audit,
              account: { id: principal.id, name: principal.name, scopes: ["read"], clearance: ctx.clearance },
              vaults,
              via: "mattermost",
            },
            { question },
          );
          text = `**${question.slice(0, 300)}**\n\n${renderAnswer(r.answer, r.citations, d.publicUrl)}`;
        } catch (e) {
          text = e instanceof ToolError ? e.message : "La memoria non ha potuto rispondere. Riprova tra poco.";
          if (!(e instanceof ToolError)) log.warn("bot answer failed", { error: String((e as Error).message ?? e).slice(0, 300) });
        }
        await post(target.toString(), ephemeral(text)).catch((e) => log.warn("bot answer not delivered", { error: String((e as Error).message ?? e).slice(0, 200) }));
      })().finally(() => asking.delete(principal.id));
      return ephemeral("Cerco nella memoria aziendale…");
    });
  });
}
