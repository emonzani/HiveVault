/**
 * Nightly refresh of a link whose content goes back to an earlier version. The older source with
 * those bytes becomes current again: it must lose its "replaced" mark, or the two sources replace
 * each other and the cleanup deletes both.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { FsBlobStore } from "@cb/blobs";
import { VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { ulid } from "@cb/shared";
import { defineTask, TaskEngine } from "@cb/tasks";

let page = "";
vi.mock("../src/links.ts", async (original) => ({
  ...(await original<typeof import("../src/links.ts")>()),
  fetchLink: async (url: string) => ({ url, name: "pagina.html", contentType: "text/html", data: Buffer.from(page) }),
}));
const { IngestService, SourceStore } = await import("../src/index.ts");
type IngestTask = import("../src/index.ts").IngestTask;

const sql: Sql | undefined = await setupTestDb();
const run = ulid().slice(-6).toLowerCase();
const tmp = await mkdtemp(path.join(os.tmpdir(), "cb-refresh-"));
const store = sql ? new SourceStore(sql, new FsBlobStore(path.join(tmp, "blobs"), randomBytes(32))) : undefined;
// the engine never starts: the test sets the result of the pipeline itself
const task = defineTask({ name: `ingest-refresh-${run}`, version: 1, firstPhase: "parse", initial: () => ({}), phases: { parse: async (ctx) => ctx.done(null) } }) as unknown as IngestTask;
const engine = sql ? new TaskEngine(sql, { pollMs: 50 }).register(task) : undefined;
const service = sql ? new IngestService(sql, store!, engine!, task, undefined, { compileUploads: false }) : undefined;

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
  await sql?.end();
});

describe("refresh of a link that goes back to an earlier version", () => {
  it.skipIf(!sql).each(["embedded", "failed"])("keeps the current source (the older one was %s)", async (status) => {
    const v = await new VaultStore(sql!, 16).create({ kind: "cell", slug: `rfr-${status}-${run}`, name: "Refresh" });
    const url = `https://example.com/${status}-${run}`;
    page = `versione uno ${status} ${run}`;
    const old = (await service!.link(v.id, url, null, "system")).source!;
    const finish = (id: string) => sql!`update tasks set status = 'done' where id = (select task_id from sources where id = ${id})`;
    await finish(old.id);
    await sql!`update sources set status = 'embedded', level = 2 where id = ${old.id}`;

    page = `versione due ${status} ${run}`;
    expect(await service!.refresh(old.id)).toBe("changed");
    const next = (await store!.get((await store!.get(old.id))!.meta.replacedBy as string))!;
    await finish(next.id);
    await sql!`update sources set status = ${status} where id = ${old.id}`;

    // the site shows the first version again
    page = `versione uno ${status} ${run}`;
    expect(await service!.refresh(next.id)).toBe("changed");
    expect((await store!.get(old.id))!.meta.replacedBy).toBeUndefined();
    expect((await store!.get(next.id))!.meta.replacedBy).toBe(old.id);

    // both processed: the cleanup deletes only the version that is no longer current
    await finish(old.id);
    await sql!`update sources set status = 'embedded', level = 2 where vault_id = ${v.id}`;
    await service!.dropReplaced(v.id);
    const left = await sql!<{ id: string; sha256: string }[]>`select id, sha256 from sources where vault_id = ${v.id}`;
    expect(left).toEqual([{ id: old.id, sha256: createHash("sha256").update(page).digest("hex") }]);
  });
});
