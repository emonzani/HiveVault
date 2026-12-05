// Needs an SMB server: SMB_TEST_URL=smb://127.0.0.1:4445/dati (docker compose --profile test up -d samba;
// user mario, password nas-pw). Skipped without it.
import smb2 from "node-smb2";
import { beforeAll, describe, expect, it } from "vitest";
import { smbShare, smbTarget } from "../src/connectors.ts";

const url = process.env.SMB_TEST_URL;
if (!url) console.warn("[ingest] SMB_TEST_URL is not set: SMB server tests skipped");
const run = Date.now().toString(36);
const base = `prova-${run}`;

beforeAll(async () => {
  if (!url) return;
  // the files of the share, written as a person of the company would
  const t = smbTarget(url);
  const client = new smb2.Client(t.host, { port: t.port });
  const session = await client.authenticate({ domain: "", username: "mario", password: "nas-pw", forceNtlmVersion: "v2" });
  const tree = await session.connectTree(t.share);
  await tree.createDirectory(`/${base}`);
  await tree.createDirectory(`/${base}/Clienti`);
  await tree.createFile(`/${base}/listino.md`, "# Listino\n\nPrezzi 2026.");
  await tree.createFile(`/${base}/Clienti/offerta àè.md`, "# Offerta\n\nQuaranta postazioni.");
  await tree.createFile(`/${base}/grande.bin`, Buffer.alloc(300_000, 7));
  await client.close();
});

describe.skipIf(!url)("SMB adapter against a real server", () => {
  it("lists the folder recursively, reads files, refuses files above the limit", async () => {
    const share = await smbShare(`${url}/${base}`, "mario", "nas-pw");
    try {
      const l = await share.list();
      expect(l.complete).toBe(true);
      expect(l.files.map((f) => f.path).sort()).toEqual(["Clienti/offerta àè.md", "grande.bin", "listino.md"]);
      const f = l.files.find((x) => x.path === "listino.md")!;
      expect(f.size).toBe(Buffer.byteLength("# Listino\n\nPrezzi 2026."));
      expect(f.version).toMatch(/^\d{4}-\d\d-\d\dT.*\/\d+$/);
      expect((await share.get("Clienti/offerta àè.md", 1000)).toString("utf8")).toContain("Quaranta postazioni");
      expect((await share.get("grande.bin", 1_000_000)).length).toBe(300_000);
      await expect(share.get("grande.bin", 100_000)).rejects.toThrow("too_large");
      expect((await share.list({ maxFiles: 1 })).complete).toBe(false);
    } finally {
      await share.close();
    }
  });

  it("refuses a wrong password", async () => {
    await expect(smbShare(url!, "mario", "sbagliata")).rejects.toThrow();
  });
});
