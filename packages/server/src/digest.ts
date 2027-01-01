/**
 * Weekly digest by email (opt-in per person): the pages that changed in the vaults the person
 * reads, since the last digest.
 *
 * What leaves the server: titles and vault names of pages up to "interno" (classification 1),
 * the same ceiling as the cloud agent (invariant 16), and a link into the web app. Pages above
 * "interno" are only counted. A pinned question whose answer changed is named under the same rule,
 * never with its answer. The page list is read with the person's own reader (`withReader`,
 * invariant 8), so a page the person cannot read never shows.
 *
 * The task runs every hour; in the hour of the week set by DIGEST_DAY / DIGEST_HOUR it sends the
 * digest of every person who asked for it and has an email address. Every send is a journaled
 * effect (invariant 5): a restart does not send the same digest twice.
 */
import type { Principal } from "@cb/brain";
import { withReader } from "@cb/brain";
import type { Sql } from "@cb/db";
import { createLogger } from "@cb/shared";
import { defineTask } from "@cb/tasks";
import { changedAnswers } from "./pinned.ts";

const log = createLogger("digest");

/** Highest classification whose titles may go out in an email: interno. */
export const DIGEST_MAX_CLASSIFICATION = 1;

export interface DigestPage {
  id: string;
  title: string;
  vault: string;
  updatedAt: Date;
  created: boolean;
}

export interface Digest {
  pages: DigestPage[];
  /** Changed pages above "interno" (title not sent). */
  hidden: number;
  /** Pages up to "interno" beyond the list limit. */
  more: number;
  /** Pinned questions whose answer changed (the question only when its sources are up to "interno"). */
  answers?: { shown: string[]; hidden: number };
}

export async function buildDigest(sql: Sql, reader: Principal, since: Date, o: { maxItems?: number } = {}): Promise<Digest> {
  const max = o.maxItems ?? 40;
  return withReader(sql, reader, async (tx) => {
    const rows = await tx<{ id: string; title: string; vault: string; updatedAt: Date; created: boolean; classification: number }[]>`
      select p.id, p.title, v.name as vault, p.updated_at as "updatedAt", (p.created_at >= ${since}) as created, p.classification
      from pages p join vaults v on v.id = p.vault_id
      where p.updated_at >= ${since} and not p.path like '\\_inbox/%'
      order by p.updated_at desc limit ${max * 20}`;
    const open = rows.filter((r) => r.classification <= DIGEST_MAX_CLASSIFICATION);
    return {
      pages: open.slice(0, max).map(({ classification: _c, ...p }) => p),
      hidden: rows.length - open.length,
      more: Math.max(0, open.length - max),
    };
  });
}

/** Plain text only: no HTML from content ever goes into the email. */
export function renderDigest(d: Digest, o: { name: string; publicUrl: string; since: Date; locale?: string }): { subject: string; text: string } {
  const fmt = new Intl.DateTimeFormat(o.locale ?? "it-IT", { day: "numeric", month: "long" });
  const byVault = new Map<string, DigestPage[]>();
  for (const p of d.pages) byVault.set(p.vault, [...(byVault.get(p.vault) ?? []), p]);
  const lines = [`Ciao ${o.name},`, "", `ecco cosa è cambiato nella memoria aziendale dal ${fmt.format(o.since)}.`, ""];
  for (const [vault, pages] of byVault) {
    lines.push(`${vault}`);
    for (const p of pages) lines.push(`- ${p.created ? "nuova: " : ""}${p.title.replace(/\s+/g, " ").slice(0, 200)}`, `  ${o.publicUrl}/#/p/${encodeURIComponent(p.id)}`);
    lines.push("");
  }
  const asked = d.answers ?? { shown: [], hidden: 0 };
  if (asked.shown.length + asked.hidden) {
    lines.push("Domande fissate con una risposta cambiata");
    for (const a of asked.shown) lines.push(`- ${a.replace(/\s+/g, " ").slice(0, 200)}`);
    if (asked.hidden) lines.push(`- ${asked.hidden} su fonti riservate: il testo non è nell'email.`);
    lines.push(`  ${o.publicUrl}/#/domande`, "");
  }
  if (d.more) lines.push(`Altre ${d.more} pagine cambiate: le trovi nella memoria aziendale.`);
  if (d.hidden) lines.push(`${d.hidden} pagine riservate cambiate: i titoli non sono nell'email.`);
  lines.push("", `Per non ricevere più questo riepilogo: ${o.publicUrl}/#/account`);
  const n = d.pages.length + d.more + d.hidden;
  const m = asked.shown.length + asked.hidden;
  const what = [n || !m ? `${n} ${n === 1 ? "pagina cambiata" : "pagine cambiate"}` : "", m ? `${m} ${m === 1 ? "risposta cambiata" : "risposte cambiate"}` : ""].filter(Boolean).join(" e ");
  return { subject: `Memoria aziendale: ${what} questa settimana`, text: lines.join("\n") };
}

export interface Mailer {
  send(m: { to: string; subject: string; text: string }): Promise<void>;
}

/** SMTP through nodemailer. `smtps://` uses TLS, `smtp://` requires STARTTLS. */
export async function smtpMailer(o: { url: string; user?: string; password?: string; from: string }): Promise<Mailer> {
  const nodemailer = (await import("nodemailer")).default;
  const u = new URL(o.url);
  const secure = u.protocol === "smtps:";
  const transport = nodemailer.createTransport({
    host: u.hostname,
    port: Number(u.port) || (secure ? 465 : 587),
    secure,
    requireTLS: !secure, // the digest never crosses the network in clear
    ...(o.user ? { auth: { user: o.user, pass: o.password ?? "" } } : {}),
    connectionTimeout: 30_000,
    socketTimeout: 60_000,
  });
  return {
    async send(m) {
      await transport.sendMail({ from: o.from, to: m.to, subject: m.subject, text: m.text });
    },
  };
}

/** Monday of the ISO week of `t`, as YYYY-MM-DD (server time zone): the key of one digest. */
export function weekKey(t: Date): string {
  const d = new Date(t.getFullYear(), t.getMonth(), t.getDate());
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The next start of the sending hour (day 0 = Sunday … 6 = Saturday), after `t`. */
export function nextSendTime(t: Date, day: number, hour: number): Date {
  const n = new Date(t.getFullYear(), t.getMonth(), t.getDate(), hour, 0, 0, 0);
  n.setDate(n.getDate() + ((day - n.getDay() + 7) % 7));
  if (n <= t) n.setDate(n.getDate() + 7);
  return n;
}

export interface DigestDeps {
  sql: Sql;
  /** The reader of a person (`Access.readerOf`), null when the person no longer acts. */
  readerOf: (principalId: string) => Promise<Principal | null>;
  /** null: no SMTP server configured; the task sleeps. */
  mailer: () => Mailer | null;
  publicUrl: string;
  day: number;
  hour: number;
  now?: () => Date;
  name?: string;
}

export function defineDigestTask(d: DigestDeps) {
  const now = d.now ?? (() => new Date());
  return defineTask<Record<string, never>, { weeks: number }, null>({
    name: d.name ?? "weekly-digest",
    version: 1,
    firstPhase: "tick",
    initial: () => ({ weeks: 0 }),
    phases: {
      async tick(ctx) {
        const t = now();
        const at = nextSendTime(new Date(t.getTime() - 3_600_000), d.day, d.hour);
        // outside the sending hour: sleep until it starts
        if (t < at) return ctx.sleepUntil(at, "tick", ctx.task.state);
        const mailer = d.mailer();
        const week = weekKey(t);
        if (mailer) {
          const people = await d.sql<{ id: string; name: string; email: string; since: Date | null }[]>`
            select id, display_name as name, email, digest_sent_at as since from principals
            where kind = 'user' and status = 'active' and digest = 'weekly' and email like '%@%'
              and (digest_sent_at is null or digest_sent_at < ${new Date(t.getTime() - 6 * 86_400_000)})
            order by id`;
          let sent = 0;
          for (const p of people) {
            ctx.signal.throwIfAborted();
            const reader = await d.readerOf(p.id);
            if (!reader) continue;
            const since = p.since ?? new Date(t.getTime() - 7 * 86_400_000);
            const answers = await changedAnswers(d.sql, reader, since, DIGEST_MAX_CLASSIFICATION);
            const digest = { ...(await buildDigest(d.sql, reader, since)), answers };
            const total = digest.pages.length + digest.hidden + answers.shown.length + answers.hidden;
            try {
              // nothing changed: no email, the week still counts as done
              if (total) {
                const m = renderDigest(digest, { name: p.name, publicUrl: d.publicUrl, since });
                await ctx.effect(`mail:${p.id}:${week}`, () => mailer.send({ to: p.email, ...m }), { replaySafe: false });
                sent++;
              }
              await d.sql`update principals set digest_sent_at = ${t} where id = ${p.id}`;
            } catch (e) {
              // one address refused: the others still get theirs; this one is tried next week
              log.warn("digest not sent", { principal: p.id, error: String((e as Error).message ?? e).slice(0, 300) });
            }
          }
          ctx.log.info("weekly digest", { week, people: people.length, sent });
        }
        return ctx.sleepUntil(nextSendTime(t, d.day, d.hour), "tick", { weeks: ctx.task.state.weeks + 1 });
      },
    },
  });
}
