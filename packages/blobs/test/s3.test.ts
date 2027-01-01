import { randomBytes } from "node:crypto";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyFsToS3, FsBlobStore, readAll, S3BlobStore, type S3Like } from "../src/index.ts";

/** In-memory S3: the four commands the store sends. */
class FakeS3 implements S3Like {
  readonly objects = new Map<string, Buffer>();
  async send(cmd: unknown): Promise<unknown> {
    const name = (cmd as object).constructor.name;
    const input = (cmd as { input: { Bucket: string; Key: string; Body?: AsyncIterable<Buffer> } }).input;
    const id = `${input.Bucket}/${input.Key}`;
    const missing = () => Object.assign(new Error("not found"), { name: name === "HeadObjectCommand" ? "NotFound" : "NoSuchKey", $metadata: { httpStatusCode: 404 } });
    switch (name) {
      case "HeadObjectCommand":
        if (!this.objects.has(id)) throw missing();
        return {};
      case "GetObjectCommand": {
        const b = this.objects.get(id);
        if (!b) throw missing();
        // several chunks, as a network stream delivers them
        const chunks: Buffer[] = [];
        for (let i = 0; i < b.length; i += 7001) chunks.push(b.subarray(i, i + 7001));
        return { Body: (async function* () { yield* chunks; })() };
      }
      case "PutObjectCommand": {
        const parts: Buffer[] = [];
        for await (const c of input.Body!) parts.push(Buffer.from(c));
        this.objects.set(id, Buffer.concat(parts));
        return {};
      }
      case "DeleteObjectCommand":
        this.objects.delete(id);
        return {};
    }
    throw new Error(`unexpected command ${name}`);
  }
}

describe("S3BlobStore", () => {
  const master = randomBytes(32);
  let tmp: string;
  beforeAll(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "cb-s3-test-"));
  });
  afterAll(() => rm(tmp, { recursive: true, force: true }));

  it("stores and reads back blobs of any size, encrypted", async () => {
    const s3 = new FakeS3();
    const store = new S3BlobStore(s3, "brain", master, { prefix: "cb", tmpDir: tmp });
    for (const data of [Buffer.alloc(0), Buffer.from("x"), randomBytes(3 * 1024 * 1024)]) {
      const r = await store.put("v1", data);
      expect(r.created).toBe(true);
      expect(r.size).toBe(data.length);
      expect((await readAll(await store.get("v1", r.sha256))).equals(data)).toBe(true);
    }
    const plain = Buffer.from("documento riservato");
    const { sha256 } = await store.put("v1", plain);
    for (const [key, bytes] of s3.objects) {
      expect(key.startsWith("brain/cb/v1/k/")).toBe(true);
      expect(key.includes(sha256)).toBe(false);
      expect(bytes.includes(plain)).toBe(false);
    }
  });

  it("stores the same content once per vault", async () => {
    const s3 = new FakeS3();
    const store = new S3BlobStore(s3, "brain", master, { tmpDir: tmp });
    const a = await store.put("v1", "stesso file");
    const b = await store.put("v1", "stesso file");
    expect(b).toEqual({ ...a, created: false });
    expect(s3.objects.size).toBe(1);
    expect((await store.put("v2", "stesso file")).created).toBe(true);
  });

  it("has, delete and a missing blob", async () => {
    const store = new S3BlobStore(new FakeS3(), "brain", master, { tmpDir: tmp });
    const { sha256 } = await store.put("v1", "da cancellare");
    expect(await store.has("v1", sha256)).toBe(true);
    expect(await store.delete("v1", sha256)).toBe(true);
    expect(await store.delete("v1", sha256)).toBe(false);
    expect(await store.has("v1", sha256)).toBe(false);
    await expect(store.get("v1", sha256)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails to read a changed or truncated blob", async () => {
    const s3 = new FakeS3();
    const store = new S3BlobStore(s3, "brain", master, { tmpDir: tmp });
    const { sha256 } = await store.put("v1", randomBytes(20_000));
    const [key, bytes] = [...s3.objects][0]!;
    const changed = Buffer.from(bytes);
    changed[100] = changed[100]! ^ 1;
    s3.objects.set(key, changed);
    await expect(readAll(await store.get("v1", sha256))).rejects.toThrow();
    s3.objects.set(key, bytes.subarray(0, 20));
    await expect(readAll(await store.get("v1", sha256))).rejects.toThrow(/truncated/);
  });

  it("refuses another blob of the vault in place of the one asked for, and leaves no temporary file", async () => {
    const s3 = new FakeS3();
    const mine = await mkdtemp(path.join(tmp, "swap-"));
    const store = new S3BlobStore(s3, "brain", master, { tmpDir: mine });
    const a = await store.put("v1", "contratto vero");
    const [keyA] = [...s3.objects.keys()];
    await store.put("v1", "altro contratto");
    const other = [...s3.objects].find(([k]) => k !== keyA)![1];
    s3.objects.set(keyA!, other);
    await expect(readAll(await store.get("v1", a.sha256))).rejects.toThrow(/not the one of its name/);
    expect(await readdir(mine)).toEqual([]);
  });

  it("reads the blobs of the file store after a copy (same names, same bytes)", async () => {
    const root = path.join(tmp, "fs");
    const fs = new FsBlobStore(root, master);
    const a = await fs.put("v1", "primo");
    const b = await fs.put("v2", randomBytes(50_000));
    const s3 = new S3BlobStore(new FakeS3(), "brain", master, { tmpDir: tmp });
    expect(await copyFsToS3(fs, s3)).toEqual({ copied: 2, present: 0 });
    expect(await copyFsToS3(fs, s3)).toEqual({ copied: 0, present: 2 });
    expect((await readAll(await s3.get("v1", a.sha256))).toString()).toBe("primo");
    expect((await readAll(await s3.get("v2", b.sha256))).equals(await readAll(await fs.get("v2", b.sha256)))).toBe(true);
    expect((await s3.put("v1", "primo")).created).toBe(false);
  });
});
