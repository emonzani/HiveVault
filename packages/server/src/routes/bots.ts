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
 * - Nobody but Mattermost can say who asks: the slash command carries a user id that whoever has the
 *   token can write. So the answer never goes back to the caller (`response_url`): a bot account of
 *   Mattermost (BOT_MATTERMOST_BOT_TOKEN) sends it as a direct message to the linked user, on the
 *   server of BOT_MATTERMOST_URL. Without that account the command answers no question.
 * - The text of the model cannot load or open anything outside: no images, addresses as plain text.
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
  mattermost: { tokens: string[]; url: string; botToken: string };
  /** Sends a direct message to a Mattermost user (tests); default: the API of the server. */
  deliver?: (userId: string, text: string) => Promise<void>;
}

interface SlashCommand {
  token?: string;
  user_id?: string;
  user_name?: string;
  text?: string;
}

/** Minutes a link code is valid. */
export const LINK_CODE_MINUTES = 15;
const hashCode = (code: string) => createHash("sha256").update(code.trim().toUpperCase()).digest("hex");

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Text for Mattermost that loads nothing and opens nothing: a document can ask the model to write
 * an image or a link whose address carries what the model read. No image syntax, no address that
 * Mattermost turns into a link or a preview, no mention that notifies somebody.
 */
export function inert(text: string): string {
  const gap = String.fromCharCode(0x200b); // zero width space
  return text
    .replace(/!+\[/g, "[")
    .replace(/\/(?=\/)/g, `/${gap}`)
    .replace(/\b(www)\./gi, `$1${gap}.`)
    .replace(/\b(mailto|tel|data|javascript|mattermost):/gi, `$1${gap}:`)
    .replace(/@(?=[\w.-])/g, `@${gap}`);
}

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
  const safe = inert(text).trim();
  return order.length ? `${safe}\n\n${order.map((c, i) => `[${i + 1}] ${link(c)}`).join("\n")}` : safe;
}

export function botRoutes(app: FastifyInstance, d: BotDeps): void {
  const base = new URL(d.mattermost.url);
  const api = async <T>(path: string, body?: unknown): Promise<T> => {
    const r = await fetch(new URL(`${base.pathname.replace(/\/$/, "")}/api/v4${path}`, base), {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${d.mattermost.botToken}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      throw new Error(`Mattermost: HTTP ${r.status}`);
    }
    return (await r.json()) as T;
  };
  let botId = "";
  const deliver =
    d.deliver ??
    (async (userId: string, message: string) => {
      botId ||= (await api<{ id: string }>("/users/me")).id;
      const channel = await api<{ id: string }>("/channels/direct", [botId, userId]);
      await api("/posts", { channel_id: channel.id, message: message.slice(0, 16_000) });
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
        return ephemeral("Scrivi `/memoria` e una domanda, per esempio `/memoria chi è il referente acquisti di Acme?`. La risposta usa i vault che puoi leggere, fino a «interno», cita le fonti e arriva in un messaggio diretto. La prima volta collega il tuo account: crea un codice in «Il mio account» e scrivi `/memoria collega <codice>`.");
      }
      if (question.length > 2000) return ephemeral("La domanda è troppo lunga (al massimo 2000 caratteri).");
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
      if (!d.deliver && !d.mattermost.botToken) return ephemeral("Il bot non può rispondere: un amministratore deve configurare il suo account Mattermost (BOT_MATTERMOST_BOT_TOKEN).");
      if (asking.has(principal.id)) return ephemeral("Sto ancora rispondendo alla tua domanda precedente: aspetta la risposta.");
      const ctx = await d.auth.access.context(principal);
      const vaults = new Map([...ctx.vaults.entries()].filter(([v]) => !ctx.personal.includes(v)));
      d.auth.audit.write({ principalId: principal.id, action: "bot.ask", resource: "mattermost", ip: req.ip, data: { chars: question.length } });

      // the model may take a while: the answer follows as a direct message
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
          text = `**${inert(question.slice(0, 300).replace(/\s+/g, " "))}**\n\n${renderAnswer(r.answer, r.citations, d.publicUrl)}`;
        } catch (e) {
          text = e instanceof ToolError ? e.message : "La memoria non ha potuto rispondere. Riprova tra poco.";
          if (!(e instanceof ToolError)) log.warn("bot answer failed", { error: String((e as Error).message ?? e).slice(0, 300) });
        }
        await deliver(userId, text).catch((e) => log.warn("bot answer not delivered", { error: String((e as Error).message ?? e).slice(0, 200) }));
      })().finally(() => asking.delete(principal.id));
      return ephemeral("Cerco nella memoria aziendale: la risposta arriva in un messaggio diretto del bot.");
    });
  });
}
