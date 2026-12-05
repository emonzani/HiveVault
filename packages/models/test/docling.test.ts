import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { DoclingEndpoint, ModelDispatcher } from "../src/index.ts";

// --- a docling-serve on loopback -------------------------------------------------------------------
const seen: { key: string | undefined; fields: Record<string, string[]>; file: { name: string; type: string; size: number } }[] = [];
let mode: "ok" | "failure" | "noversion" = "ok";
const server = http.createServer(async (req, res) => {
  const path = new URL(req.url!, "http://x").pathname;
  if (path === "/health") return void res.end(JSON.stringify({ status: "ok" }));
  if (path === "/version") {
    if (mode === "noversion") return void res.writeHead(403).end();
    return void res.end(JSON.stringify({ "docling-serve": "1.42.0", docling: "2.70.0" }));
  }
  if (path !== "/v1/convert/file" || req.method !== "POST") return void res.writeHead(404).end();
  const body: Buffer[] = [];
  for await (const c of req) body.push(c as Buffer);
  const form = await new Request("http://x", { method: "POST", headers: req.headers as Record<string, string>, body: Buffer.concat(body) }).formData();
  const fields: Record<string, string[]> = {};
  let file = { name: "", type: "", size: 0 };
  for (const [k, v] of form.entries()) {
    if (typeof v === "string") (fields[k] ??= []).push(v);
    else file = { name: v.name, type: v.type, size: v.size };
  }
  seen.push({ key: req.headers["x-api-key"] as string | undefined, fields, file });
  if (mode === "failure") return void res.end(JSON.stringify({ document: { md_content: "" }, status: "failure", errors: [{ message: "bad image" }] }));
  res.end(JSON.stringify({ document: { md_content: `## Offerta ${seen.length}\n\n<!-- image -->\n\n| Voce | Prezzo |\n|---|---|\n| Licenze | 40 |\n` }, status: "success", errors: [] }));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
afterAll(() => new Promise((r) => server.close(r)));

const png = (n: number) => ({ data: Buffer.alloc(100 + n, n), mime: "image/png" });

describe("docling-serve OCR endpoint", () => {
  it("sends every page image as a file with the options, keeps the tables, drops image placeholders", async () => {
    seen.length = 0;
    const ep = new DoclingEndpoint({ id: "d1", url, apiKey: "chiave-docling", ocrLang: ["it", "en"], tableMode: "accurate" });
    expect(await ep.health()).toBe(true);
    const r = await ep.ocr({ images: [png(1), png(2)] });
    expect(r.pages).toHaveLength(2);
    expect(r.pages[1]).toBe("## Offerta 2\n\n| Voce | Prezzo |\n|---|---|\n| Licenze | 40 |");
    expect(r.model).toBe("docling-serve-1.42.0");
    expect(seen).toHaveLength(2);
    expect(seen[0]!.key).toBe("chiave-docling");
    expect(seen[0]!.file).toEqual({ name: "pagina-1.png", type: "image/png", size: 101 });
    expect(seen[0]!.fields).toMatchObject({ to_formats: ["md"], do_ocr: ["true"], force_ocr: ["true"], table_mode: ["accurate"], image_export_mode: ["placeholder"], ocr_lang: ["it", "en"] });
  });

  it("a failed conversion is an error; a hidden version gives the generic name", async () => {
    mode = "failure";
    await expect(new DoclingEndpoint({ id: "d2", url }).ocr({ images: [png(1)] })).rejects.toThrow(/failure/);
    mode = "noversion";
    expect((await new DoclingEndpoint({ id: "d3", url }).identity()).model).toBe("docling-serve");
    mode = "ok";
  });

  it("goes through the dispatcher like any OCR endpoint", async () => {
    const d = new ModelDispatcher({ expected: {} });
    await d.addEndpoint(new DoclingEndpoint({ id: "d4", url }));
    try {
      const r = await d.ocr({ images: [png(3)] }, { priority: 1 });
      expect(r.pages[0]).toContain("| Licenze | 40 |");
      expect(d.snapshot().endpoints.find((e) => e.id === "d4")?.kind).toBe("ocr");
    } finally {
      d.stop();
    }
  });
});
