import { afterAll, describe, expect, it } from "vitest";
import type { Sql } from "@cb/db";
import { setupTestDb } from "@cb/db/testing";
import { MockEndpoint, ModelDispatcher, MOCK_EMBED_MODEL } from "@cb/models";
import { ulid } from "@cb/shared";
import { TaskEngine } from "@cb/tasks";
import { defineEmbedVaultTask, defineReembedVaultTask, EmbeddingIndexer, embeddingStatus, PageStore, VaultStore } from "../src/index.ts";

const sql: Sql | undefined = await setupTestDb();
const ep = new MockEndpoint({ kind: "embed", id: "mock", dimensions: 16, slots: 4 });
const dispatcher = new ModelDispatcher({ expected: { embed: { model: MOCK_EMBED_MODEL, dimensions: 16 } } });
await dispatcher.addEndpoint(ep);
const engines: TaskEngine[] = [];
afterAll(async () => {
  dispatcher.stop();
  await Promise.all(engines.map((e) => e.stop()));
  await sql?.end();
});
const db = () => (sql ? it : it.skip);
const run = ulid().slice(-6).toLowerCase();

describe("EmbeddingIndexer", () => {
  db()("embeds pending chunks, reuses identical text and records the model", async () => {
    const v = await new VaultStore(sql!, 16).create({ kind: "space", slug: `emb-${run}`, name: "emb" });
    const ps = new PageStore(sql!, { minTokens: 1 });
    const shared = `Testo identico ripetuto in due pagine diverse, esecuzione ${run}.`;
    await ps.upsert({ vaultId: v.id, markdown: `# Uno\n\n${shared}\n\n## Altro\n\nSolo nella prima ${run}.` });
    await ps.upsert({ vaultId: v.id, markdown: `# Due\n\n${shared}` });
    const indexer = new EmbeddingIndexer(sql!, dispatcher, { model: MOCK_EMBED_MODEL, batch: 1 });
    const before = ep.calls;
    const r = await indexer.run(v.id);
    expect(r.remaining).toBe(0);
    expect(r.embedded + r.reused).toBe(3);
    expect(r.reused).toBe(1); // the second copy of `shared`
    expect(ep.calls - before).toBe(2);
    const rows = await sql!<{ m: string; dims: number }[]>`
      select distinct embedding_model as m, vector_dims(embedding) as dims from chunks where vault_id = ${v.id}`;
    expect(rows).toEqual([{ m: MOCK_EMBED_MODEL, dims: 16 }]);
  });

  db()("runs as a durable task in rounds", async () => {
    const v = await new VaultStore(sql!, 16).create({ kind: "space", slug: `embt-${run}`, name: "embt" });
    const ps = new PageStore(sql!, { minTokens: 1, targetTokens: 20, maxTokens: 40 });
    for (let i = 0; i < 5; i++) {
      await ps.upsert({ vaultId: v.id, markdown: `# Pagina ${i}\n\n${Array.from({ length: 6 }, (_, k) => `Paragrafo ${k} della pagina ${i} con parole diverse ${i * 7 + k}.`).join("\n\n")}` });
    }
    const Task = defineEmbedVaultTask(() => new EmbeddingIndexer(sql!, dispatcher, { model: MOCK_EMBED_MODEL, batch: 4 }), 5);
    const engine = new TaskEngine(sql!, { pollMs: 50 }).register(Task);
    engines.push(engine);
    await engine.start();
    const { id } = await engine.submit(Task, { vaultId: v.id }, { requestId: `embed:${v.id}` });
    const t = await engine.waitFor(id, 20_000);
    expect(t.status).toBe("done");
    const [{ n }] = (await sql!`select count(*)::int as n from chunks where vault_id = ${v.id} and embedding is null`) as unknown as [{ n: number }];
    expect(n).toBe(0);
    const rounds = await sql!`select count(*)::int as n from task_events where task_id = ${id} and kind = 'phase_done'`;
    expect((rounds[0] as { n: number }).n).toBeGreaterThan(1);
  });

  db()("migrates a vault to a new model with other dimensions, rebuilding its vector index", async () => {
    const v = await new VaultStore(sql!, 16).create({ kind: "space", slug: `reemb-${run}`, name: "reemb" });
    const ps = new PageStore(sql!, { minTokens: 1 });
    for (let i = 0; i < 4; i++) await ps.upsert({ vaultId: v.id, markdown: `# Pagina ${i}

Testo della pagina ${i} per la migrazione ${run}.` });
    await new EmbeddingIndexer(sql!, dispatcher, { model: MOCK_EMBED_MODEL }).run(v.id);
    expect(await new VaultStore(sql!, 16).vectorIndexDims(v.id)).toBe(16);

    // the new model: other name, 8 dimensions
    const NEW = "new-embed-v2";
    const d2 = new ModelDispatcher({ expected: { embed: { model: NEW, dimensions: 8 } } });
    await d2.addEndpoint(new MockEndpoint({ kind: "embed", id: "new", dimensions: 8, modelName: NEW }));
    try {
      // the normal indexer leaves the vectors of the old model alone
      expect((await new EmbeddingIndexer(sql!, d2, { model: NEW }).run(v.id)).embedded).toBe(0);
      expect(await embeddingStatus(sql!, v.id, NEW)).toMatchObject({ current: 0, stale: 4, missing: 0, staleModels: [MOCK_EMBED_MODEL] });

      const Task = defineReembedVaultTask({ vaults: () => new VaultStore(sql!, 8), dims: 8, make: () => new EmbeddingIndexer(sql!, d2, { model: NEW, batch: 2, replaceStale: true }), perRound: 2 });
      const engine = new TaskEngine(sql!, { pollMs: 50 }).register(Task);
      engines.push(engine);
      await engine.start();
      const { id } = await engine.submit(Task, { vaultId: v.id, model: NEW }, { requestId: `reembed:${v.id}` });
      const t = await engine.waitFor(id, 20_000);
      expect(t.status).toBe("done");
      expect(t.result).toMatchObject({ embedded: 4, indexRebuilt: true });
      expect(await embeddingStatus(sql!, v.id, NEW)).toMatchObject({ current: 4, stale: 0, missing: 0 });
      const dims = await sql!<{ d: number }[]>`select distinct vector_dims(embedding) as d from chunks where vault_id = ${v.id}`;
      expect(dims).toEqual([{ d: 8 }]);
      expect(await new VaultStore(sql!, 8).vectorIndexDims(v.id)).toBe(8);
    } finally {
      d2.stop();
    }
  });
});
