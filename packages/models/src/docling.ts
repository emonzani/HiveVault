/**
 * docling-serve as an OCR endpoint: page images in, Markdown out, with the structure of tables
 * and complex layouts (TableFormer). It runs on a server of the company network; the dispatcher
 * queues its requests like those of any other model (invariant 2).
 *
 *   POST /v1/convert/file   multipart, one image per request (field "files")
 *   GET  /health            liveness
 *   GET  /version           versions (identity of the endpoint)
 */
import { Agent, fetch, FormData } from "undici";
import { EndpointError } from "./llama.ts";
import type { Endpoint, EndpointOrigin, ModelIdentity, OcrRequest, OcrResponse } from "./types.ts";

export interface DoclingEndpointOptions {
  id: string;
  url: string;
  origin?: EndpointOrigin;
  /** Sent as X-Api-Key (DOCLING_SERVE_API_KEY of the server). */
  apiKey?: string;
  timeoutMs?: number;
  /** BCP-47 languages for the OCR, in order of preference (e.g. ["it", "en"]). */
  ocrLang?: string[];
  tableMode?: "fast" | "accurate";
  /** Requests served at the same time (the docling-serve worker count). */
  slots?: number;
}

interface ConvertResponse {
  document?: { md_content?: string };
  status?: string;
  errors?: unknown[];
}

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/tiff": "tiff", "image/bmp": "bmp", "image/webp": "webp" };

export class DoclingEndpoint implements Endpoint {
  readonly id: string;
  readonly kind = "ocr" as const;
  readonly origin: EndpointOrigin;
  readonly url: string;
  readonly slots: number;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly agent: Agent;
  private cachedIdentity: ModelIdentity | undefined;

  constructor(private readonly o: DoclingEndpointOptions) {
    this.id = o.id;
    this.origin = o.origin ?? "remote";
    this.url = o.url.replace(/\/+$/, "");
    this.slots = o.slots ?? 1;
    this.apiKey = o.apiKey || undefined;
    this.timeoutMs = o.timeoutMs ?? 300_000;
    this.agent = new Agent({ headersTimeout: this.timeoutMs, bodyTimeout: this.timeoutMs });
  }

  private async call(path: string, init: { body?: FormData }, signal?: AbortSignal, timeoutMs = this.timeoutMs) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await fetch(this.url + path, {
      method: init.body ? "POST" : "GET",
      headers: { accept: "application/json", ...(this.apiKey ? { "x-api-key": this.apiKey } : {}) },
      ...(init.body ? { body: init.body } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      dispatcher: this.agent,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new EndpointError(`${this.id} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`, res.status);
    }
    return res;
  }

  async health(signal?: AbortSignal): Promise<boolean> {
    try {
      await this.call("/health", {}, signal, 3000);
      return true;
    } catch {
      return false;
    }
  }

  /** "docling-serve-<version>" from /version; "docling-serve" when the server hides it. */
  async identity(signal?: AbortSignal): Promise<ModelIdentity> {
    if (this.cachedIdentity) return this.cachedIdentity;
    let model = "docling-serve";
    try {
      const v = (await (await this.call("/version", {}, signal, 5000)).json()) as Record<string, unknown>;
      const ver = v["docling-serve"] ?? v["docling_serve"] ?? v.version;
      if (typeof ver === "string" && ver) model = `docling-serve-${ver}`.toLowerCase();
    } catch (e) {
      // version info turned off (403/404): the generic name, kept; a network error or a timeout
      // is not cached, so the version is read again once the server answers
      const status = e instanceof EndpointError ? e.status : undefined;
      if (status !== 403 && status !== 404) return { model };
    }
    this.cachedIdentity = { model };
    return this.cachedIdentity;
  }

  /** One request per image: docling reads a page image as a document of one page. */
  async ocr(req: OcrRequest, signal?: AbortSignal): Promise<OcrResponse> {
    const pages: string[] = [];
    for (const [i, img] of req.images.entries()) {
      const form = new FormData();
      form.append("files", new Blob([new Uint8Array(img.data)], { type: img.mime }), `pagina-${i + 1}.${EXT[img.mime] ?? "png"}`);
      form.append("to_formats", "md");
      form.append("do_ocr", "true");
      form.append("force_ocr", "true");
      form.append("table_mode", this.o.tableMode ?? "accurate");
      form.append("image_export_mode", "placeholder");
      for (const l of this.o.ocrLang ?? []) form.append("ocr_lang", l);
      const r = (await (await this.call("/v1/convert/file", { body: form }, signal)).json()) as ConvertResponse;
      if (r.status !== "success" && r.status !== "partial_success") {
        throw new EndpointError(`${this.id}: conversione ${r.status ?? "senza stato"} ${JSON.stringify(r.errors ?? []).slice(0, 200)}`);
      }
      // the placeholder of a picture says nothing about the text: dropped
      pages.push((r.document?.md_content ?? "").replace(/^<!-- image -->\s*$/gm, "").replace(/\n{3,}/g, "\n\n").trim());
    }
    const id = await this.identity(signal);
    return { pages, model: id.model, usage: { promptTokens: 0, completionTokens: 0 } };
  }
}
