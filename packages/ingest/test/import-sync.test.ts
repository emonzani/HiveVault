import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FsBlobStore } from "@cb/blobs";
import { PageStore, SearchEngine, VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { parseFile } from "@cb/parsers";
import { ulid } from "@cb/shared";
import { TaskEngine } from "@cb/tasks";
import { Compiler, defineImportTask, defineIngestTask, ImportError, ImportService, IngestService, SourceStore, sourceInUse } from "../src/index.ts";

const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const tmp = await mkdtemp(path.join(os.tmpdir(), "cb-import-sync-"));
const root = path.join(tmp, "condivisa");
const share = path.join(root, "contratti");
await mkdir(share, { recursive: true });
const file = (i: number) => path.join(share, `contratto-${i}.md`);
for (let i = 0; i < 12; i++) await writeFile(file(i), `# Contratto ${i}\n\nTesto del contratto numero ${i}, esecuzione ${run}.\n`);

const removed: string[] = [];
const remove = async (id: string) => {
  removed.push(id);
};
const store = sql ? new SourceStore(sql, new FsBlobStore(path.join(tmp, "blobs"), randomBytes(32))) : undefined;
const ingestTask = sql
  ? defineIngestTask({
      store: store!,
      parse: (d, n) => parseFile(d, n),
      indexer: () => null,
      compiler: new Compiler(sql, store!, new PageStore(sql), new SearchEngine(sql, undefined, { dims: 16, embedModel: "m" }), undefined, { useModel: "never" }),
      chunk: { minTokens: 1 },
      name: `ingest-sync-${run}`,
    })
  : undefined;
const importTask = sql ? defineImportTask({ sql, store: store!, ingestTask: ingestTask!, roots: [root], name: `import-sync-${run}`, remove }) : undefined;
const engine = sql ? new TaskEngine(sql, { pollMs: 50, concurrency: 4 }).register(ingestTask!, importTask!) : undefined;
const imports = sql ? new ImportService(sql, engine!, importTask!, [root], remove) : undefined;
await engine?.start();
afterAll(async () => {
  await engine?.stop();
  await rm(tmp, { recursive: true, force: true });
  await sql?.end();
});
const db = () => (sql ? it : it.skip);

async function waitDone(id: string, after: number) {
  for (let i = 0; i < 600; i++) {
    const j = (await imports!.get(id))!;
    if (j.status === "failed") throw new Error(`import failed: ${j.error}`);
    if (j.status === "done" && j.finishedAt && j.finishedAt.getTime() >= after) return j;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("import did not finish");
}
const sourceOf = async (jobId: string, rel: string) =>
  (await sql!<{ source_id: string | null; status: string }[]>`select source_id, status from import_files where job_id = ${jobId} and rel_path = ${rel}`)[0]!;

describe("import sync", () => {
  db()("scans again: a changed file replaces its source, a deleted file goes, a mass removal waits", async () => {
    const v = await new VaultStore(sql!, 16).create({ kind: "space", slug: `sync-${run}`, name: "sync" });
    let t = Date.now();
    const job = await imports!.create({ vaultId: v.id, root: share, syncMinutes: 60, removeMissing: true });
    let j = await waitDone(job.id, t);
    expect(j.stats.stored).toBe(12);
    expect(j.stats.nextSyncAt).toBeTruthy();
    // the task sleeps until the next sync instead of ending (the job is marked done just before)
    let status = "";
    for (let i = 0; i < 100 && status !== "sleeping"; i++) {
      status = (await sql!<{ status: string }[]>`select status from tasks where id = ${j.taskId}`)[0]!.status;
      if (status !== "sleeping") await new Promise((r) => setTimeout(r, 50));
    }
    expect(status).toBe("sleeping");

    // a changed file and a deleted file
    const before = await sourceOf(job.id, "contratto-0.md");
    const gone = await sourceOf(job.id, "contratto-1.md");
    await writeFile(file(0), `# Contratto 0\n\nTesto rinnovato del contratto 0, esecuzione ${run}.\n`);
    await utimes(file(0), new Date(), new Date(Date.now() + 5000));
    await unlink(file(1));
    t = Date.now();
    const taskId = await imports!.rescan(job.id);
    expect(taskId).toBe(j.taskId); // the sleeping task woke up: no second task
    j = await waitDone(job.id, t);
    const after = await sourceOf(job.id, "contratto-0.md");
    expect(after.source_id).not.toBe(before.source_id);
    const [old] = await sql!<{ meta: { replacedBy?: string } }[]>`select meta from sources where id = ${before.source_id}`;
    expect(old!.meta.replacedBy).toBe(after.source_id);
    expect((await sourceOf(job.id, "contratto-1.md")).status).toBe("gone");
    expect(removed).toEqual([gone.source_id]);
    expect(j.stats).toMatchObject({ gone: 1, removed: 1, goneHeld: 0, replaced: 1, incomplete: false });

    // the file goes back to its first text: that source is current again, the second one is replaced
    await writeFile(file(0), `# Contratto 0\n\nTesto del contratto numero 0, esecuzione ${run}.\n`);
    await utimes(file(0), new Date(), new Date(Date.now() + 10_000));
    t = Date.now();
    await imports!.rescan(job.id);
    await waitDone(job.id, t);
    expect((await sourceOf(job.id, "contratto-0.md")).source_id).toBe(before.source_id);
    const metaOf = async (id: string | null) => (await sql!<{ meta: { replacedBy?: string } }[]>`select meta from sources where id = ${id}`)[0]!.meta;
    expect(await metaOf(before.source_id)).not.toHaveProperty("replacedBy");
    expect((await metaOf(after.source_id)).replacedBy).toBe(before.source_id);

    // six files at once: more than a fifth of the vault, the removal waits for a person
    for (let i = 2; i < 8; i++) await unlink(file(i));
    t = Date.now();
    await imports!.rescan(job.id);
    j = await waitDone(job.id, t);
    expect(j.stats.goneHeld).toBe(6);
    expect(removed).toHaveLength(1);
    await expect(imports!.removeMissing(job.id)).rejects.toBeInstanceOf(ImportError);
    const [{ n: cps }] = (await sql!`select count(*)::int as n from vault_checkpoints where vault_id = ${v.id}`) as unknown as [{ n: number }];
    const r = await imports!.removeMissing(job.id, { confirm: true, by: null });
    expect(r).toEqual({ removed: 6, kept: 0, held: 0 });
    expect(removed).toHaveLength(7);
    const [{ n: cps2 }] = (await sql!`select count(*)::int as n from vault_checkpoints where vault_id = ${v.id}`) as unknown as [{ n: number }];
    expect(cps2).toBe(cps + 1);

    // an empty folder (a share not mounted) marks nothing as gone
    for (const i of [0, 8, 9, 10, 11]) await unlink(file(i));
    t = Date.now();
    await imports!.rescan(job.id);
    j = await waitDone(job.id, t);
    expect(j.stats.incomplete).toBe(true);
    expect((await sourceOf(job.id, "contratto-9.md")).status).toBe("stored");

    // a syncing job between two scans can be cancelled
    await imports!.setStatus(job.id, "cancelled");
    expect((await imports!.get(job.id))!.status).toBe("cancelled");
  });
});

describe("shared sources", () => {
  db()("a gone file lets go of a source that another file, a connector item or an upload still has", async () => {
    const v = await new VaultStore(sql!, 16).create({ kind: "space", slug: `shared-${run}`, name: "shared" });
    const up = (await store!.create(Buffer.from(`caricato ${run}`), { vaultId: v.id, name: "a.txt", origin: "upload" }, "system")).source!;
    const imp = (await store!.create(Buffer.from(`importato ${run}`), { vaultId: v.id, name: "b.txt", origin: "import" }, "system")).source!;
    expect(await sourceInUse(sql!, up.id)).toBe(true); // an upload: never removed by a sync
    expect(await sourceInUse(sql!, imp.id)).toBe(false);
    // the same bytes also come from a connector that still has them
    const [con] = await sql!<{ id: string }[]>`
      insert into connectors (id, vault_id, kind, name, url, username, secret_enc) values (${`con_s${run}`}, ${v.id}, 'webdav', 'nas', 'https://nas.example.test/x', 'u', ${Buffer.from([0])})
      returning id`;
    await sql!`insert into connector_items (connector_id, key, source_id, status) values (${con!.id}, 'b.txt', ${imp.id}, 'stored')`;
    expect(await sourceInUse(sql!, imp.id)).toBe(true);
    await sql!`update connector_items set status = 'gone' where connector_id = ${con!.id}`;
    expect(await sourceInUse(sql!, imp.id)).toBe(false);
    // a person uploads the same bytes: the source is now theirs
    const again = await store!.create(Buffer.from(`importato ${run}`), { vaultId: v.id, name: "b.txt", origin: "upload" }, "system");
    expect(again).toMatchObject({ created: false, source: { id: imp.id, origin: "upload" } });
    expect(await sourceInUse(sql!, imp.id)).toBe(true);
  });

  db()("a replaced version stays while another file still has it", async () => {
    const v = await new VaultStore(sql!, 16).create({ kind: "space", slug: `replaced-${run}`, name: "replaced" });
    const old = (await store!.create(Buffer.from(`vecchio ${run}`), { vaultId: v.id, name: "c.txt", origin: "import" }, "system")).source!;
    const next = (await store!.create(Buffer.from(`nuovo ${run}`), { vaultId: v.id, name: "c.txt", origin: "import" }, "system")).source!;
    await sql!`update sources set level = 1 where id = ${next.id}`;
    await sql!`update sources set meta = meta || ${sql!.json({ replacedBy: next.id } as never)} where id = ${old.id}`;
    const [con] = await sql!<{ id: string }[]>`
      insert into connectors (id, vault_id, kind, name, url, username, secret_enc) values (${`con_r${run}`}, ${v.id}, 'webdav', 'nas', 'https://nas.example.test/y', 'u', ${Buffer.from([0])})
      returning id`;
    await sql!`insert into connector_items (connector_id, key, source_id, status) values (${con!.id}, 'c.txt', ${old.id}, 'stored')`;
    const svc = new IngestService(sql!, store!, engine!, ingestTask!, undefined, { compileUploads: false });
    expect(await svc.dropReplaced(v.id)).toBe(0);
    await sql!`update connector_items set status = 'gone' where connector_id = ${con!.id}`;
    expect(await svc.dropReplaced(v.id)).toBe(1);
    expect(await store!.get(old.id)).toBeUndefined();
  });
});
