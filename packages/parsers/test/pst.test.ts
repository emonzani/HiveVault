import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectType, parseFile } from "../src/index.ts";

// the sample mailbox shipped with pst-extractor (a part of the public Enron corpus)
const require = createRequire(import.meta.url);
const sample = path.join(path.dirname(require.resolve("pst-extractor/package.json")), "example", "testdata", "enron.pst");
const run = existsSync(sample) ? it : it.skip;

describe("pst parser", () => {
  run("turns every mail item into an .eml child source, by folder", async () => {
    const data = readFileSync(sample);
    expect(await detectType(data, "archivio.bin")).toEqual({ mime: "application/vnd.ms-outlook-pst", kind: "pst" });
    const r = await parseFile(data, "enron.pst");
    expect(r.parser).toBe("pst");
    expect(r.attachments.length).toBeGreaterThan(10);
    expect(r.meta.messages).toBe(r.attachments.length);
    expect(r.markdown).toMatch(/^Archivio di Outlook "enron\.pst" con \d+ messaggi/);
    for (const a of r.attachments) {
      expect(a.name).toMatch(/(^|\/)messaggio-\d{5}\.eml$/);
      expect(a.mime).toBe("message/rfc822");
    }

    // a child is a well-formed message for the EML parser: sender, subject, body
    const child = r.attachments.find((a) => /^Subject: \S/m.test(a.data.toString("utf8"))) ?? r.attachments[0]!;
    const eml = await parseFile(child.data, child.name);
    expect(eml.parser).toBe("eml");
    expect(eml.markdown).toMatch(/\*\*Da:\*\* /);
    expect(eml.markdown).toMatch(/\*\*Oggetto:\*\* /);
    expect(eml.markdown.split("\n\n").slice(1).join("\n\n").trim().length).toBeGreaterThan(0);
  });

  it("encodes headers that are not ASCII", async () => {
    const { messageToEml } = await import("../src/formats/pst.ts");
    const fake = {
      numberOfRecipients: 1,
      getRecipient: () => ({ recipientType: 1, displayName: "Nicolò Rossi", smtpAddress: "n.rossi@example.it", emailAddress: "" }),
      clientSubmitTime: new Date(Date.UTC(2025, 4, 2, 9, 30)),
      messageDeliveryTime: null,
      senderName: "Società Alpi",
      senderEmailAddress: "info@alpi.example",
      displayTo: "",
      subject: "Proposta perché urgente",
      internetMessageId: "<1@alpi.example>",
      inReplyToId: "",
      body: "Testo con àccenti.\nSeconda riga.",
      bodyHTML: "",
      numberOfAttachments: 0,
    } as unknown as Parameters<typeof messageToEml>[0];
    const warnings: string[] = [];
    const eml = await parseFile(messageToEml(fake, warnings), "m.eml");
    expect(eml.title).toBe("Proposta perché urgente");
    expect(eml.markdown).toContain("**Da:** Società Alpi <info@alpi.example>");
    expect(eml.markdown).toContain("**A:** Nicolò Rossi <n.rossi@example.it>");
    expect(eml.markdown).toContain("Testo con àccenti.");
    expect(eml.meta.messageId).toBe("<1@alpi.example>");
    expect(warnings).toEqual([]);
  });

  it("keeps attached messages to three levels: a deep chain does not grow without end", async () => {
    const { messageToEml } = await import("../src/formats/pst.ts");
    const msg = (inner: unknown, n: number): unknown => ({
      numberOfRecipients: 0,
      getRecipient: () => null,
      clientSubmitTime: null,
      messageDeliveryTime: null,
      senderName: "A",
      senderEmailAddress: "a@example.it",
      displayTo: "",
      subject: `Livello ${n}`,
      internetMessageId: "",
      inReplyToId: "",
      body: "x".repeat(10_000),
      bodyHTML: "",
      numberOfAttachments: inner ? 1 : 0,
      getAttachment: () => ({ embeddedPSTMessage: inner, longFilename: `livello-${n + 1}`, filename: "", displayName: "" }),
    });
    let chain: unknown = null;
    for (let n = 20; n >= 0; n--) chain = msg(chain, n);
    const warnings: string[] = [];
    const eml = messageToEml(chain as Parameters<typeof messageToEml>[0], warnings);
    expect(warnings).toEqual(["skipped_nested:livello-4"]);
    expect(eml.length).toBeLessThan(200_000);
  });
});
