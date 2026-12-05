import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FsBlobStore } from "@cb/blobs";
import { PageStore, VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { findNearDuplicates, minhash, similarity, STEPS, writeSignature } from "@cb/hive";
import { ulid } from "@cb/shared";
import { SourceStore } from "../src/index.ts";

const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const tmp = await mkdtemp(path.join(os.tmpdir(), "cb-neardup-"));
const store = sql ? new SourceStore(sql, new FsBlobStore(path.join(tmp, "blobs"), randomBytes(32))) : undefined;
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
  await sql?.end();
});
const db = () => (sql ? it : it.skip);

// a contract of ~300 words; the second version changes a few words and adds a clause
const clauses = Array.from({ length: 30 }, (_, i) => `Articolo ${i + 1}. Il fornitore garantisce il servizio numero ${i + 1} secondo le condizioni del presente contratto e degli allegati tecnici concordati.`);
const v1 = clauses.join("\n");
const v2 = clauses.map((c, i) => (i === 7 ? c.replace("garantisce", "assicura") : c)).join("\n") + "\nArticolo 31. Il contratto si rinnova ogni anno salvo disdetta scritta.";
const other = Array.from({ length: 40 }, (_, i) => `Verbale della riunione ${i}: il gruppo vendite discute il budget ${i * 7} del trimestre e le azioni del marketing.`).join("\n");

describe("MinHash", () => {
  it("finds versions of the same text similar, different texts not, short texts not at all", () => {
    const a = minhash(v1)!;
    const b = minhash(v2)!;
    const c = minhash(other)!;
    expect(similarity(a.signature, b.signature)).toBeGreaterThanOrEqual(0.8);
    expect(similarity(a.signature, c.signature)).toBeLessThan(0.2);
    expect(similarity(a.signature, minhash(v1.toUpperCase())!.signature)).toBe(1); // case and accents do not count
    expect(minhash("Una nota breve di poche parole.")).toBeNull();
  });
});

describe("near-duplicate documents", () => {
  db()("pairs versions of a document inside a vault, never personal ones, never across vaults; the dream step queues them", async () => {
    const vaults = new VaultStore(sql!, 16);
    const v = await vaults.create({ kind: "cell", slug: `nd-${run}`, name: "nd" });
    const w = await vaults.create({ kind: "cell", slug: `nd2-${run}`, name: "nd2" });
    const add = async (vaultId: string, name: string, text: string) => {
      const r = await store!.create(Buffer.from(`${text}\n${name}`), { vaultId, name, origin: "upload" }, "system");
      await writeSignature(sql!, { id: r.source!.id, vaultId }, text);
      return r.source!;
    };
    const a = await add(v.id, "contratto-2025.pdf", v1);
    const b = await add(v.id, "contratto-2026.pdf", v2);
    await add(v.id, "verbale.pdf", other);
    await add(w.id, "copia-altrove.pdf", v1); // another vault: never paired
    const short = await add(v.id, "nota.txt", "Nota breve.");
    expect((await sql!`select 1 from source_signatures where source_id = ${short.id}`).length).toBe(0);

    const { pairs } = await findNearDuplicates(sql!, v.id);
    expect(pairs).toHaveLength(1);
    expect([pairs[0]!.a.name, pairs[0]!.b.name].sort()).toEqual(["contratto-2025.pdf", "contratto-2026.pdf"]);
    expect(pairs[0]!.similarity).toBeGreaterThanOrEqual(0.8);

    // the newer version that replaced the older one (a folder sync) is not a pair to decide
    await sql!`update sources set meta = meta || ${sql!.json({ replacedBy: b.id } as never)} where id = ${a.id}`;
    expect((await findNearDuplicates(sql!, v.id)).pairs).toHaveLength(0);
    await sql!`update sources set meta = meta - 'replacedBy' where id = ${a.id}`;
    // a "personale" source is never paired (invariant 19)
    await sql!`update sources set classification = 4 where id = ${b.id}`;
    expect((await findNearDuplicates(sql!, v.id)).pairs).toHaveLength(0);
    await sql!`update sources set classification = 1 where id = ${b.id}`;

    // the dream step: one curator item per pair, the same pair again does not open a second one
    const step = STEPS.find((s) => s.name === "neardup")!;
    const deps = { sql: sql!, pages: new PageStore(sql!) };
    const ctx = { deps, vaultId: v.id, kind: "cell" as const, cursor: null, since: null, signal: new AbortController().signal, night: "2026-12-05" };
    expect((await step.run(ctx)).report).toEqual({ coppie: 1 });
    const items = await sql!<{ kind: string; data: { a: { id: string }; b: { id: string } } }[]>`select kind, data from curator_items where space_id = ${v.id}`;
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe("near_duplicate");
    // found again while open: not counted a second time
    expect((await step.run(ctx)).report).toEqual({ coppie: 0 });
    await sql!`update curator_items set status = 'dismissed' where space_id = ${v.id}`;
    expect((await step.run(ctx)).report).toEqual({ coppie: 0 });
    expect(await sql!`select 1 from curator_items where space_id = ${v.id}`).toHaveLength(1);
  });
});
