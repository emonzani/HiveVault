/**
 * External links (plan §4.3): the only ingestion path with outgoing traffic. The page is
 * downloaded TO the server and stored as L0 like any upload.
 *
 * - SSRF: the host must resolve only to public addresses (no LAN, loopback, link-local or
 *   cloud metadata): "import this link" must not become a way to read internal services.
 * - The egress guard opens the host for this download only; redirects are followed by hand,
 *   each hop checked again, at most 5.
 * - Limits: 20 MB, 30 s, http/https only.
 * - The HTTP client is the `undici` of this package, not the `fetch` of Node: a site that closes the
 *   connection at a bad moment ended the process with some versions of Node (CVE-2026-141997), and
 *   `fetch` opens any Content-Encoding. Here only gzip is opened, and its size is counted.
 */
import { lookup } from "node:dns/promises";
import { pipeline } from "node:stream";
import { createGunzip } from "node:zlib";
import { isNonPublicAddress, type EgressGuard } from "@cb/shared";
import { Agent, request } from "undici";

export class LinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinkError";
  }
}

export interface FetchedLink {
  url: string;
  data: Buffer;
  contentType: string;
  name: string;
}

const MAX_BYTES = 20 * 1024 * 1024;

export async function fetchLink(rawUrl: string, guard: EgressGuard | undefined, o: { timeoutMs?: number; allowPrivate?: boolean } = {}): Promise<FetchedLink> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new LinkError("Indirizzo non valido.");
  }
  const deadline = AbortSignal.timeout(o.timeoutMs ?? 30_000);
  for (let hop = 0; hop < 6; hop++) {
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new LinkError("Sono ammessi solo link http e https.");
    if (url.username || url.password) throw new LinkError("I link con credenziali non sono ammessi.");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (!o.allowPrivate) {
      const addrs = await lookup(host, { all: true }).catch(() => {
        throw new LinkError(`Il nome "${host}" non si risolve.`);
      });
      if (addrs.some((a) => isNonPublicAddress(a.address))) throw new LinkError("Il link punta a un indirizzo della rete interna: non è ammesso.");
    }
    const agent = new Agent({ connections: 1, pipelining: 0 });
    const doFetch = () =>
      request(url, {
        dispatcher: agent,
        signal: deadline,
        headers: { "user-agent": "HiveVault/0.1 (+link import)", accept: "text/html,application/pdf,*/*;q=0.5", "accept-encoding": "gzip" },
      });
    const header = (name: string): string | undefined => {
      const v = res.headers[name];
      return Array.isArray(v) ? v[0] : v;
    };
    // the check above is a fast, clear answer; the guard checks again the address the connection uses
    const res = guard ? await guard.allowFor([host], doFetch, { publicOnly: !o.allowPrivate }) : await doFetch();
    try {
      const status = res.statusCode;
      const location = header("location");
      if (status >= 300 && status < 400 && location) {
        url = new URL(location, url);
        continue;
      }
      if (status < 200 || status >= 300) throw new LinkError(`Il sito ha risposto ${status}.`);
      if (Number(header("content-length") ?? 0) > MAX_BYTES) throw new LinkError("Il contenuto supera 20 MB.");
      const encoding = (header("content-encoding") ?? "identity").trim().toLowerCase();
      if (!["", "identity", "gzip", "x-gzip"].includes(encoding)) throw new LinkError("Il sito usa una compressione non gestita.");
      const parts: Buffer[] = [];
      let size = 0;
      const gunzip = encoding.endsWith("gzip") ? createGunzip() : null;
      // an error of the connection must reach the loop below, and the other way round
      if (gunzip) pipeline(res.body, gunzip, () => {});
      for await (const chunk of (gunzip ?? res.body) as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > MAX_BYTES) throw new LinkError("Il contenuto supera 20 MB.");
        parts.push(Buffer.from(chunk));
      }
      const contentType = header("content-type") ?? "application/octet-stream";
      let last = url.pathname.split("/").filter(Boolean).pop() ?? "";
      try {
        last = decodeURIComponent(last);
      } catch {
        // "sconto-50%": a valid address with a "%" that is not an escape
      }
      last ||= url.hostname;
      const name = /\.[a-z0-9]{2,5}$/i.test(last) ? last : `${last}.${contentType.includes("pdf") ? "pdf" : "html"}`;
      return { url: url.toString(), data: Buffer.concat(parts), contentType, name };
    } finally {
      // what is left of the answer goes with the connection
      res.body.on("error", () => {});
      res.body.destroy();
      void agent.destroy().catch(() => {});
    }
  }
  throw new LinkError("Troppi reindirizzamenti.");
}
