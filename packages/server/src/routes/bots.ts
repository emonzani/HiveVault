/**
 * Chat bot for a self-hosted Mattermost: the slash command `/memoria <domanda>` answers from the
 * company memory with citations, as the person who asks.
 *
 * - Mattermost calls POST /api/bots/mattermost with the token of the slash command. Only a token
 *   listed in BOT_MATTERMOST_TOKENS is accepted (timing-safe compare).
 * - The Mattermost user name must be the HiveVault user name of an active person: the answer
 *   uses that person's vaults and clearance, capped at "interno" like the cloud agent
 *   (invariant 16), and never the person's personal vaults.
 * - The answer is ephemeral (only the person sees it). It goes back through the `response_url` of
 *   the command, which must be on the Mattermost server of BOT_MATTERMOST_URL (no other host).
 * - The question is audited (`bot.ask`), every page read too (`via: "mattermost"`).
 */
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { AuthService } from "@cb/auth";
import type { PageStore, SearchEngine } from "@cb/brain";
import type { Sql } from "@cb/db";
import { brainAskRaw, ToolError } from "@cb/mcp";
import type { ModelDispatcher } from "@cb/models";
import { createLogger } from "@cb/shared";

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
  user_name?: string;
  text?: string;
  response_url?: string;
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Citations ^[id] as numbered links, and the list of sources under the answer. */
export function renderAnswer(answer: string, citations: string[], publicUrl: string): string {
  const order: string[] = [];
  const text = answer.replace(/[ \t]*\^\[([^\]\n]+)\]/g, (_m, id: string) => {
    const c = id.trim();
    if (!citations.includes(c)) return "";
    if (!order.includes(c)) order.push(c);
    return ` [${order.indexOf(c) + 1}]`;
  });
  const link = (c: string) => {
    const [base, anchor] = c.split("#") as [string, string | undefined];
    return base.startsWith("src_") ? `${publicUrl}/#/sorgente/${encodeURIComponent(base)}` : `${publicUrl}/#/p/${encodeURIComponent(base)}${anchor && !anchor.startsWith("c") ? `/${encodeURIComponent(anchor)}` : ""}`;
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
        return ephemeral("Scrivi `/memoria` e una domanda, per esempio `/memoria chi è il referente acquisti di Acme?`. La risposta usa i vault che puoi leggere, fino a «interno», e cita le fonti.");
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

      const principal = b.user_name ? await d.auth.principals.getByName(b.user_name.toLowerCase()) : undefined;
      if (!principal || principal.kind !== "user" || principal.status !== "active") {
        return ephemeral(`Il nome utente «${(b.user_name ?? "").slice(0, 64)}» non corrisponde a una persona attiva della memoria aziendale. Chiedi a un amministratore di usare lo stesso nome utente.`);
      }
      const ctx = await d.auth.access.context(principal);
      const vaults = new Map([...ctx.vaults.entries()].filter(([v]) => !ctx.personal.includes(v)));
      d.auth.audit.write({ principalId: principal.id, action: "bot.ask", resource: "mattermost", ip: req.ip, data: { chars: question.length } });

      // the model may take a while: the answer follows through response_url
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
      })();
      return ephemeral("Cerco nella memoria aziendale…");
    });
  });
}
