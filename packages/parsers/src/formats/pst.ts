/**
 * Outlook data file (.pst, .ost in the PST format): every message becomes a child source in
 * RFC 822 form, parsed by the EML parser like the messages of a mailbox. So quotes, signatures,
 * thread ids and attachments follow one path for every mail format.
 *
 * - The child name keeps the folder ("Posta in arrivo/Clienti/messaggio-00012.eml").
 * - Items that are not mail (appointments, contacts, tasks) are counted, not imported.
 * - Limits as for ZIP archives: at most `MAX_MESSAGES` messages and `MAX_TOTAL` bytes.
 * - A message attached to a message is kept to `MAX_NESTING` levels: every level is encoded again
 *   in base64 (a third larger), so a deep chain would grow geometrically.
 */
import { randomBytes } from "node:crypto";
import { PSTFile, type PSTAttachment, type PSTFolder, type PSTMessage } from "pst-extractor";
import type { Attachment, Parser } from "../types.ts";
import { MAX_MESSAGES } from "./mail.ts";

// the same total as ZIP archives (archive.ts): the messages stay in memory until stored
const MAX_TOTAL = 2 * 1024 ** 3;
const MAX_ATTACHMENT = 200 * 1024 ** 2;
const MAX_NESTING = 3;

/** RFC 2047 encoded word for header text that is not plain ASCII. */
const encodeWord = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?utf-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);
const oneLine = (s: string | null | undefined) => (s ?? "").replace(/[\r\n]+/g, " ").trim();
const base64Lines = (b: Buffer) => b.toString("base64").replace(/.{76}/g, "$&\r\n");
const folderPart = (s: string) => oneLine(s).replace(/[\\/:*?"<>|]+/g, "_").slice(0, 80) || "cartella";

function address(name: string, email: string): string {
  const n = oneLine(name);
  const e = oneLine(email);
  if (!e) return encodeWord(n);
  return n && n !== e ? `${encodeWord(n)} <${e}>` : e;
}

function attachmentData(a: PSTAttachment): Buffer | null {
  const s = a.fileInputStream;
  if (!s) return null;
  const n = s.length.toNumber();
  if (n > MAX_ATTACHMENT) return null;
  const buf = Buffer.alloc(n);
  s.readCompletely(buf);
  return buf;
}

/** One message as an RFC 822 document: headers, the body (text or HTML) and the attachments. */
export function messageToEml(m: PSTMessage, warnings: string[], depth = 0): Buffer {
  const recipients: { to: string[]; cc: string[] } = { to: [], cc: [] };
  for (let i = 0; i < m.numberOfRecipients; i++) {
    const r = m.getRecipient(i);
    if (!r) continue;
    // MAPI recipient types: 1 to, 2 cc, 3 bcc (left out, as in a received message)
    if (r.recipientType === 2) recipients.cc.push(address(r.displayName, r.smtpAddress || r.emailAddress));
    else if (r.recipientType === 1) recipients.to.push(address(r.displayName, r.smtpAddress || r.emailAddress));
  }
  const date = m.clientSubmitTime ?? m.messageDeliveryTime;
  const boundary = `cb-${randomBytes(12).toString("hex")}`;
  const headers = [
    `From: ${address(m.senderName, m.senderEmailAddress)}`,
    ...(recipients.to.length ? [`To: ${recipients.to.join(", ")}`] : m.displayTo ? [`To: ${encodeWord(oneLine(m.displayTo))}`] : []),
    ...(recipients.cc.length ? [`Cc: ${recipients.cc.join(", ")}`] : []),
    `Subject: ${encodeWord(oneLine(m.subject))}`,
    ...(date ? [`Date: ${date.toUTCString().replace("GMT", "+0000")}`] : []),
    ...(oneLine(m.internetMessageId) ? [`Message-ID: ${oneLine(m.internetMessageId)}`] : []),
    ...(oneLine(m.inReplyToId) ? [`In-Reply-To: ${oneLine(m.inReplyToId)}`, `References: ${oneLine(m.inReplyToId)}`] : []),
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ];
  const text = m.body?.trim() ? m.body : "";
  const html = text ? "" : (m.bodyHTML ?? "");
  const parts = [
    [`Content-Type: ${text || !html ? "text/plain" : "text/html"}; charset=utf-8`, "Content-Transfer-Encoding: base64", "", base64Lines(Buffer.from(text || html, "utf8"))].join("\r\n"),
  ];
  for (let i = 0; i < m.numberOfAttachments; i++) {
    let a: PSTAttachment;
    try {
      a = m.getAttachment(i);
    } catch {
      warnings.push("attachment_unreadable");
      continue;
    }
    const inner = a.embeddedPSTMessage;
    const name = oneLine(a.longFilename || a.filename || a.displayName) || `allegato-${i + 1}`;
    if (inner && depth >= MAX_NESTING) {
      warnings.push(`skipped_nested:${name}`);
      continue;
    }
    const data = inner ? messageToEml(inner, warnings, depth + 1) : attachmentData(a);
    if (!data) {
      warnings.push(`skipped_large:${name}`);
      continue;
    }
    const mime = inner ? "message/rfc822" : oneLine(a.mimeTag) || "application/octet-stream";
    const file = inner ? `${name.replace(/\.eml$/i, "")}.eml` : name;
    parts.push(
      [
        `Content-Type: ${mime}; name="${encodeWord(file)}"`,
        `Content-Disposition: attachment; filename="${encodeWord(file)}"`,
        "Content-Transfer-Encoding: base64",
        "",
        base64Lines(data),
      ].join("\r\n"),
    );
  }
  const body = parts.map((p) => `--${boundary}\r\n${p}\r\n`).join("") + `--${boundary}--\r\n`;
  return Buffer.from(`${headers.join("\r\n")}\r\n\r\n${body}`, "utf8");
}

export const pstParser: Parser = {
  id: "pst",
  // 2: the files inside were lost by the worker pool; parsing again stores them
  version: "2",
  async parse(data, ctx) {
    const pst = new PSTFile(data);
    const warnings: string[] = [];
    const attachments: Attachment[] = [];
    const folders: { path: string; messages: number }[] = [];
    let other = 0;
    let total = 0;
    let stopped = false;

    const walk = (folder: PSTFolder, path: string[]) => {
      if (stopped) return;
      let count = 0;
      if (folder.contentCount > 0) {
        for (let item = folder.getNextChild() as PSTMessage | null; item; item = folder.getNextChild() as PSTMessage | null) {
          // mail items: IPM.Note and its variants (IPM.Note.SMIME, receipts are IPM.Report)
          if (!/^IPM\.Note/i.test(item.messageClass || "IPM.Note")) {
            other++;
            continue;
          }
          if (attachments.length >= MAX_MESSAGES || total > MAX_TOTAL) {
            warnings.push("archive_limit_reached");
            stopped = true;
            return;
          }
          const eml = messageToEml(item, warnings);
          total += eml.length;
          count++;
          attachments.push({ name: `${[...path, `messaggio-${String(attachments.length + 1).padStart(5, "0")}.eml`].join("/")}`, data: eml, mime: "message/rfc822" });
        }
      }
      if (count) folders.push({ path: path.join("/") || "(radice)", messages: count });
      if (folder.hasSubfolders) for (const sub of folder.getSubFolders()) walk(sub, [...path, folderPart(sub.displayName)]);
    };
    walk(pst.getRootFolder(), []);

    return {
      markdown: [
        `Archivio di Outlook "${ctx.name}" con ${attachments.length} messaggi${other ? ` (e ${other} elementi non di posta: appuntamenti, contatti, attività)` : ""}.`,
        "",
        ...folders.slice(0, 500).map((f) => `- ${f.path}: ${f.messages} messaggi`),
      ].join("\n"),
      title: ctx.name,
      meta: { messages: attachments.length, folders: folders.length, otherItems: other },
      attachments,
      warnings: [...new Set(warnings)],
    };
  },
};
