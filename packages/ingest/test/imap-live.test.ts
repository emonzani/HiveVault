// Needs an IMAP server: IMAP_TEST_URL=imaps://127.0.0.1:3993 (docker compose --profile test up -d greenmail).
// Skipped without it. The test server has a self-signed certificate (and an antivirus that signs
// mail connections again may stand between): the test turns certificate checks off, except in the
// last test, which checks that the default options refuse such a server.
import type { ConnectionOptions } from "node:tls";
import { ImapFlow } from "imapflow";
import { beforeAll, describe, expect, it } from "vitest";
import { imapClient } from "../src/connectors.ts";

const url = process.env.IMAP_TEST_URL;
if (!url) console.warn("[ingest] IMAP_TEST_URL is not set: IMAP server tests skipped");
const run = Date.now().toString(36);
const user = `connettore-${run}`;
let pinned: ConnectionOptions = {};


const eml = (n: number) =>
  `From: Cliente ${n} <c${n}@cliente.example>\r\nTo: ${user}@azienda.lan\r\nSubject: Ordine ${n}\r\nDate: Mon, 1 Dec 2026 10:0${n}:00 +0100\r\nMessage-ID: <ordine-${n}-${run}@cliente.example>\r\n\r\nTesto dell'ordine ${n}.\r\n`;

/** A second client that writes the mailbox, as the mail server of the company would. */
async function admin(): Promise<ImapFlow> {
  const u = new URL(url!);
  const c = new ImapFlow({ host: u.hostname, port: Number(u.port) || 993, secure: true, auth: { user, pass: "pw" }, logger: false, tls: pinned });
  await c.connect();
  return c;
}

beforeAll(async () => {
  if (!url) return;
  pinned = { rejectUnauthorized: false };
  const a = await admin();
  for (const n of [1, 2, 3]) await a.append("INBOX", eml(n));
  await a.mailboxCreate("Clienti");
  await a.append("Clienti", eml(4));
  await a.logout();
});

describe.skipIf(!url)("IMAP adapter against a real server", () => {
  it("reads messages in UID order, in batches, after a UID, without marking them read", async () => {
    const c = await imapClient(url!, user, "pw", { tls: pinned });
    await c.connect();
    try {
      const first = await c.messages("INBOX", 0, 2);
      expect(first.messages).toHaveLength(2);
      expect(first.more).toBe(true);
      expect(first.uidValidity).toMatch(/^\d+$/);
      const raw = (await first.messages[0]!.source()).toString("utf8");
      expect(raw).toContain("Subject: Ordine 1");
      const rest = await c.messages("INBOX", first.messages[1]!.uid, 10);
      expect(rest.more).toBe(false);
      expect(rest.messages.map((m) => m.uid)).toEqual([first.messages[1]!.uid + 1]);
      // "n:*" past the last UID returns the last message on the server: the adapter drops it
      expect((await c.messages("INBOX", rest.messages[0]!.uid, 10)).messages).toEqual([]);
      expect((await c.messages("Clienti", 0, 10)).messages).toHaveLength(1);
    } finally {
      await c.close();
    }
    // read-only: the messages stay unread for the people who use the mailbox
    const a = await admin();
    try {
      await a.mailboxOpen("INBOX", { readOnly: true });
      for await (const m of a.fetch("1:*", { flags: true })) expect(m.flags?.has("\Seen")).toBe(false);
    } finally {
      await a.logout();
    }
  });


  it("refuses a server certificate it does not trust", async () => {
    const c = await imapClient(url!, user, "pw");
    await expect(c.connect()).rejects.toThrow();
  });
});
