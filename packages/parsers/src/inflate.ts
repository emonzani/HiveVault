/**
 * Limits on what a compressed file becomes in memory (decompression bombs). The size a ZIP
 * declares can lie, and JSZip compares it only after the whole member is inflated: the bytes are
 * counted while they come out.
 */
import type JSZip from "jszip";

const MB = 1024 ** 2;

/** Stable text: the ingestion pipeline does not try again a file that failed with it. */
export const INFLATE_LIMIT_ERROR = "Il file supera il limite di decompressione";

/**
 * Bytes an archive may become: 20 times its size, at least 256 MB, at most 2 GB. A small file
 * cannot ask for gigabytes; a real archive of texts stays well below 20 times.
 */
export const archiveBudget = (size: number) => Math.min(2048 * MB, Math.max(256 * MB, 20 * size));

/** Archives above this size have more than the smallest budget: the pool reads them one at a time. */
export const LARGE_ARCHIVE = (256 / 20) * MB;

/** Bytes an Office document may become: its images are compressed already, its XML is not. */
export const officeBudget = (size: number) => Math.max(512 * MB, 3 * size);

/** Inflates one member. `data` is undefined when it is larger than `max`; `size`: bytes read until then. */
export function inflateMember(entry: JSZip.JSZipObject, max: number, keep = true): Promise<{ data?: Buffer; size: number }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const s = entry.nodeStream() as NodeJS.ReadableStream & { destroy(): void };
    s.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        chunks.length = 0;
        s.destroy(); // stops the inflation
        resolve({ size });
      } else if (keep) chunks.push(c);
    });
    s.on("end", () => resolve({ data: Buffer.concat(chunks), size }));
    s.on("error", reject);
  });
}

/** Refuses an Office document that expands too much, before a library reads it whole. */
export async function checkOffice(zip: JSZip, size: number): Promise<void> {
  let left = officeBudget(size);
  for (const f of Object.values(zip.files)) {
    if (f.dir) continue;
    const r = await inflateMember(f, left, false);
    if (!r.data) throw new Error(`${INFLATE_LIMIT_ERROR} (${Math.round(officeBudget(size) / MB)} MB).`);
    left -= r.size;
  }
}
