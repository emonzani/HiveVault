/**
 * Raw store (L0) on an S3-compatible object store inside the company network (MinIO, Ceph RGW):
 * the store of a cluster, where every node reads the same documents.
 *
 * Same names and same bytes as `FsBlobStore` (keys.ts): object `<prefix><vault>/k/<ab>/<cd>/<name>`,
 * content "CBB1" | IV | AES-256-GCM ciphertext | tag. The object store sees neither the plaintext
 * nor its SHA-256. The S3 host must resolve to a private address (EgressGuard `privateOnly`):
 * documents never leave the company network (AGENTS.md invariant 1).
 */
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { boolEnv, strEnv } from "@cb/shared";
import type { BlobStore, FsBlobStore, PutResult } from "./index.ts";
import { BlobKeys, decryptStream, encryptToFile, keyedPath, VAULT_RE } from "./keys.ts";

/** The part of the S3 client the store uses (an `S3Client`, or a fake in tests). */
export interface S3Like {
  send(command: unknown): Promise<unknown>;
}

export interface BlobConfig {
  /** BLOB_STORE: "fs" (DATA_DIR/blobs, default) or "s3". */
  store: "fs" | "s3";
  s3: { endpoint: string; bucket: string; region: string; accessKeyId: string; secretAccessKey: string; prefix: string; forcePathStyle: boolean };
}

export function loadBlobConfig(): BlobConfig {
  const store = strEnv("BLOB_STORE", "fs").toLowerCase();
  if (store !== "fs" && store !== "s3") throw new Error(`BLOB_STORE must be "fs" or "s3", not "${store}"`);
  const c: BlobConfig = {
    store,
    s3: {
      endpoint: strEnv("S3_ENDPOINT"),
      bucket: strEnv("S3_BUCKET"),
      region: strEnv("S3_REGION", "us-east-1"),
      accessKeyId: strEnv("S3_ACCESS_KEY_ID"),
      secretAccessKey: strEnv("S3_SECRET_ACCESS_KEY"),
      prefix: strEnv("S3_PREFIX"),
      // MinIO and Ceph serve buckets as paths, not as host names
      forcePathStyle: boolEnv("S3_FORCE_PATH_STYLE", true),
    },
  };
  if (store === "s3") {
    const missing = (["endpoint", "bucket", "accessKeyId", "secretAccessKey"] as const).filter((k) => !c.s3[k]);
    if (missing.length) throw new Error(`BLOB_STORE=s3 needs ${missing.map((k) => ({ endpoint: "S3_ENDPOINT", bucket: "S3_BUCKET", accessKeyId: "S3_ACCESS_KEY_ID", secretAccessKey: "S3_SECRET_ACCESS_KEY" })[k]).join(", ")}`);
  }
  return c;
}

export function createS3Client(c: BlobConfig["s3"]): S3Client {
  return new S3Client({
    endpoint: c.endpoint,
    region: c.region,
    forcePathStyle: c.forcePathStyle,
    credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey },
  });
}

const notFound = (e: unknown): boolean => {
  const x = e as { name?: string; $metadata?: { httpStatusCode?: number } };
  return x?.name === "NotFound" || x?.name === "NoSuchKey" || x?.$metadata?.httpStatusCode === 404;
};

export class S3BlobStore implements BlobStore {
  private readonly keys: BlobKeys;
  private readonly prefix: string;
  private readonly tmpDir: string;

  constructor(
    private readonly client: S3Like,
    private readonly bucket: string,
    masterKey: Buffer,
    o: { prefix?: string; tmpDir?: string } = {},
  ) {
    this.keys = new BlobKeys(masterKey);
    this.prefix = o.prefix ? o.prefix.replace(/\/*$/, "/") : "";
    this.tmpDir = o.tmpDir ?? os.tmpdir();
  }

  private objectKey(vaultId: string, sha: string): string {
    return this.prefix + keyedPath(vaultId, this.keys.name(vaultId, sha));
  }

  private async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (e) {
      if (notFound(e)) return false;
      throw e;
    }
  }

  private async upload(key: string, file: string): Promise<void> {
    const { size } = await stat(file);
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: createReadStream(file), ContentLength: size, ContentType: "application/octet-stream" }));
  }

  /**
   * Encrypts to a local temporary file first: the object name comes from the SHA-256 of the
   * plaintext, known only at the end, and the upload needs its length. The file never holds plaintext.
   */
  async put(vaultId: string, data: Readable | Buffer | string): Promise<PutResult> {
    if (!VAULT_RE.test(vaultId)) throw new Error(`invalid vault id: ${vaultId}`);
    const source = typeof data === "string" || Buffer.isBuffer(data) ? Readable.from([Buffer.from(data)]) : data;
    await mkdir(this.tmpDir, { recursive: true });
    // a folder of our own (mode 700, a name nobody knows before): in a shared one another user of the
    // host could put another file in place of this one before the upload
    const dir = await mkdtemp(path.join(this.tmpDir, "cb-blob-"));
    const tmp = path.join(dir, "blob");
    try {
      const { sha256, size } = await encryptToFile(source, this.keys.vaultKey(vaultId), tmp);
      const key = this.objectKey(vaultId, sha256);
      if (await this.exists(key)) return { sha256, size, created: false };
      await this.upload(key, tmp);
      return { sha256, size, created: true };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async get(vaultId: string, sha256: string): Promise<Readable> {
    let body: AsyncIterable<Uint8Array>;
    try {
      const r = (await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.objectKey(vaultId, sha256) }))) as { Body?: AsyncIterable<Uint8Array> };
      if (!r.Body) throw Object.assign(new Error(`blob ${sha256} not found`), { code: "ENOENT" });
      body = r.Body;
    } catch (e) {
      // the same error as a missing file of FsBlobStore
      if (notFound(e)) throw Object.assign(new Error(`blob ${sha256} not found`), { code: "ENOENT" });
      throw e;
    }
    return decryptStream(body, this.keys.vaultKey(vaultId), sha256, sha256);
  }

  has(vaultId: string, sha256: string): Promise<boolean> {
    return this.exists(this.objectKey(vaultId, sha256));
  }

  async delete(vaultId: string, sha256: string): Promise<boolean> {
    const key = this.objectKey(vaultId, sha256);
    if (!(await this.exists(key))) return false;
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    return true;
  }

  /** Stores an already encrypted blob under its relative keyed path (copy from FsBlobStore). */
  async putEncrypted(relKey: string, file: string): Promise<boolean> {
    const key = this.prefix + relKey;
    if (await this.exists(key)) return false;
    await this.upload(key, file);
    return true;
  }
}

/**
 * Copies the file store to S3 as it is: the encrypted bytes under the same names, no decryption.
 * It can run again: objects already in S3 are skipped. The blobs of older releases must have
 * their keyed names first (the server renames them at start, `migrateNames`).
 */
export async function copyFsToS3(fs: FsBlobStore, s3: S3BlobStore, onProgress?: (n: { copied: number; present: number }) => void): Promise<{ copied: number; present: number }> {
  const legacy = await fs.legacyCount();
  if (legacy > 0) throw new Error(`${legacy} blobs still have the names of an older release: start the server once on this folder (it renames them), then copy`);
  const r = { copied: 0, present: 0 };
  for await (const b of fs.keyedFiles()) {
    if (await s3.putEncrypted(b.key, b.file)) r.copied++;
    else r.present++;
    if ((r.copied + r.present) % 500 === 0) onProgress?.(r);
  }
  return r;
}
