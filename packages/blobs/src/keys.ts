/**
 * Keys, names and file format shared by every blob store (file system, S3): a blob written by one
 * store has the same name and the same bytes in the other, so a store is copied without decrypting.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, type DecipherGCM, hkdfSync, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { PassThrough, type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export const MAGIC = Buffer.from("CBB1");
export const IV_LEN = 12;
export const TAG_LEN = 16;
export const HEADER_LEN = MAGIC.length + IV_LEN;
export const SHA_RE = /^[a-f0-9]{64}$/;
export const VAULT_RE = /^[\w-]+$/;

export class BlobKeys {
  private readonly keys = new Map<string, Buffer>();
  private readonly nameKeys = new Map<string, Buffer>();

  constructor(private readonly masterKey: Buffer) {
    if (masterKey.length !== 32) throw new Error("master key must be 32 bytes");
  }

  /** Content key of a vault (AES-256-GCM). */
  vaultKey(vaultId: string): Buffer {
    let k = this.keys.get(vaultId);
    if (!k) {
      k = Buffer.from(hkdfSync("sha256", this.masterKey, Buffer.from("cb-blob-v1"), Buffer.from(vaultId), 32));
      this.keys.set(vaultId, k);
    }
    return k;
  }

  /** Key of the file names of a vault: separate from the content key (another HKDF salt). */
  private nameKey(vaultId: string): Buffer {
    let k = this.nameKeys.get(vaultId);
    if (!k) {
      k = Buffer.from(hkdfSync("sha256", this.masterKey, Buffer.from("cb-blob-name-v1"), Buffer.from(vaultId), 32));
      this.nameKeys.set(vaultId, k);
    }
    return k;
  }

  check(vaultId: string, sha: string): void {
    if (!SHA_RE.test(sha)) throw new Error(`invalid sha256: ${sha}`);
    if (!VAULT_RE.test(vaultId)) throw new Error(`invalid vault id: ${vaultId}`);
  }

  /** Name of a blob: HMAC of its sha256 with the name key of the vault (hex). */
  name(vaultId: string, sha: string): string {
    this.check(vaultId, sha);
    return createHmac("sha256", this.nameKey(vaultId)).update(Buffer.from(sha, "hex")).digest("hex");
  }
}

/** Relative path of a blob under its keyed name: `<vault>/k/<ab>/<cd>/<name>` (with `/`). */
export const keyedPath = (vaultId: string, name: string): string => `${vaultId}/k/${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`;

/**
 * Encrypts `source` into `file` ("CBB1" | IV | ciphertext | tag) and hashes the plaintext on the
 * way. The file is removed when the stream fails.
 */
export async function encryptToFile(source: Readable, key: Buffer, file: string): Promise<{ sha256: string; size: number }> {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const hash = createHash("sha256");
  let size = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      size += chunk.length;
      cb(null, chunk);
    },
  });
  try {
    // header | ciphertext | tag: the tag exists only after the cipher has flushed
    await pipeline(
      source,
      tap,
      cipher,
      async function* (encrypted: AsyncIterable<Buffer>) {
        yield Buffer.concat([MAGIC, iv]);
        for await (const c of encrypted) yield c;
        yield cipher.getAuthTag();
      },
      // on disk before the rename: a power loss must not leave an empty blob at its address
      createWriteStream(file, { flush: true }),
    );
  } catch (err) {
    await rm(file, { force: true });
    throw err;
  }
  return { sha256: hash.digest("hex"), size };
}

/**
 * Decrypts a blob read as one stream from its start (an S3 object). The GCM tag is the last 16
 * bytes, so they are held back until the input ends; a changed or truncated blob fails at the end.
 * `sha256`: the plaintext must have it, or another blob of the vault took the place of this one.
 */
export function decryptStream(input: AsyncIterable<Buffer | Uint8Array>, key: Buffer, label: string, sha256?: string): Readable {
  const hash = createHash("sha256");
  const out = new PassThrough();
  const run = async function* () {
    let head = Buffer.alloc(0);
    let tail = Buffer.alloc(0);
    let decipher: DecipherGCM | null = null;
    for await (const raw of input) {
      let chunk = Buffer.from(raw);
      if (!decipher) {
        head = Buffer.concat([head, chunk]);
        if (head.length < HEADER_LEN) continue;
        if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error(`blob ${label}: unknown format`);
        decipher = createDecipheriv("aes-256-gcm", key, head.subarray(MAGIC.length, HEADER_LEN));
        chunk = head.subarray(HEADER_LEN);
      }
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > TAG_LEN) {
        const body = tail.subarray(0, tail.length - TAG_LEN);
        tail = Buffer.from(tail.subarray(tail.length - TAG_LEN));
        const plain = decipher.update(body);
        if (plain.length) {
          hash.update(plain);
          yield plain;
        }
      }
    }
    if (!decipher || tail.length < TAG_LEN) throw new Error(`blob ${label} is truncated`);
    decipher.setAuthTag(tail);
    const last = decipher.final();
    hash.update(last);
    if (sha256 && hash.digest("hex") !== sha256) throw new Error(`blob ${label}: the content is not the one of its name`);
    if (last.length) yield last;
  };
  pipeline(run, out).catch((err) => out.destroy(err));
  return out;
}
