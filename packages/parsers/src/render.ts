/**
 * Page images of a PDF for OCR (plan §4.3). Runs in a parser worker: rendering is CPU-bound.
 * PNG at `scale` × 72 dpi (2 = 144 dpi: enough for OCR models, small enough for one request).
 */
import { getDocumentProxy, renderPageAsImage } from "unpdf";

/** Pixels of one image inside a PDF: a larger one is left out (pdf.js). An A0 scan at 300 dpi has 139 million. */
export const MAX_PDF_IMAGE = 150_000_000;
/** Pixels of one rendered page: A0 at 144 dpi has 32 million. The page size is a number in the file. */
const MAX_PAGE_PIXELS = 40_000_000;

export async function renderPdfPages(data: Buffer, pages: number[], scale = 2): Promise<Buffer[]> {
  const pdf = await getDocumentProxy(new Uint8Array(data), { maxImageSize: MAX_PDF_IMAGE });
  const out: Buffer[] = [];
  for (const n of pages) {
    const { width, height } = (await pdf.getPage(n)).getViewport({ scale: 1 });
    const fit = Math.min(scale, Math.sqrt(MAX_PAGE_PIXELS / (width * height)));
    const png = await renderPageAsImage(pdf, n, { canvasImport: () => import("@napi-rs/canvas"), scale: fit });
    out.push(Buffer.from(png));
  }
  return out;
}
