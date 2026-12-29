/*
  s56: pages of a CDR sanitized.pdf as PNG, for the Ask vision reader. Nothing is stored.

  The CDR rasterizes at scale 1.5 (about 108 dpi), so rendering at the same scale gives back its pixels.
  pdfjs and the canvas are imported on first use: with vision off neither is loaded.

  In the server bundle pdfjs cannot find its worker or the canvas by path, so both are imported here by
  name and handed to it. Listing pdfjs-dist in serverExternalPackages instead breaks the client viewers.
*/

export const VISION_RENDER_SCALE = 1.5;
export const VISION_MAX_LONG_EDGE_PX = 2_000;
/** Cap on one image as sent, that is on its base64 text. */
export const VISION_MAX_IMAGE_BASE64_BYTES = 5 * 1024 * 1024;

async function loadRenderer() {
  const canvas = await import("@napi-rs/canvas");
  const globals = globalThis as Record<string, unknown>;
  globals.DOMMatrix ??= canvas.DOMMatrix;
  globals.ImageData ??= canvas.ImageData;
  globals.Path2D ??= canvas.Path2D;
  // pdfjs runs a worker found here on the calling thread.
  // @ts-expect-error pdfjs ships no types for its worker module.
  globals.pdfjsWorker ??= await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  class CanvasFactory {
    create(width: number, height: number) {
      const created = canvas.createCanvas(width, height);
      return { canvas: created, context: created.getContext("2d") };
    }
    reset(target: { canvas: { width: number; height: number } }, width: number, height: number) {
      target.canvas.width = width;
      target.canvas.height = height;
    }
    destroy(target: { canvas: { width: number; height: number } | null; context: unknown }) {
      if (target.canvas) this.reset({ canvas: target.canvas }, 0, 0);
      target.canvas = null;
      target.context = null;
    }
  }
  return { pdfjs, CanvasFactory, createCanvas: canvas.createCanvas };
}

/** Cap on one card preview, on its base64 text. Two of them ride in one tool result. */
export const PREVIEW_MAX_IMAGE_BASE64_BYTES = 200 * 1024;
/** Tried in order until one is under the cap. */
const PREVIEW_STEPS = [{ longEdge: 1_100, quality: 72 }, { longEdge: 800, quality: 60 }] as const;

type Render = { longEdge: number; maxScale: number; cap: number; encode: "image/png" | { quality: number } };

/** One base64 PNG per requested page; null where the page does not exist or its image is over the cap. */
export async function renderVisionPages(bytes: Uint8Array, pageNumbers: readonly number[]): Promise<(string | null)[]> {
  return renderPages(bytes, pageNumbers, [{ longEdge: VISION_MAX_LONG_EDGE_PX, maxScale: VISION_RENDER_SCALE, cap: VISION_MAX_IMAGE_BASE64_BYTES, encode: "image/png" }]);
}

/** One base64 JPEG per requested page, small enough for an MCP tool result; null as above. */
export async function renderPagePreviews(bytes: Uint8Array, pageNumbers: readonly number[]): Promise<(string | null)[]> {
  return renderPages(bytes, pageNumbers, PREVIEW_STEPS.map(({ longEdge, quality }) => (
    { longEdge, maxScale: VISION_RENDER_SCALE, cap: PREVIEW_MAX_IMAGE_BASE64_BYTES, encode: { quality } }
  )));
}

async function renderPages(bytes: Uint8Array, pageNumbers: readonly number[], steps: readonly Render[]): Promise<(string | null)[]> {
  const { pdfjs, CanvasFactory, createCanvas } = await loadRenderer();
  const task = pdfjs.getDocument({ data: bytes.slice(), CanvasFactory, verbosity: 0 });
  try {
    const document = await task.promise;
    const images: (string | null)[] = [];
    for (const pageNumber of pageNumbers) {
      if (pageNumber < 1 || pageNumber > document.numPages) {
        images.push(null);
        continue;
      }
      const page = await document.getPage(pageNumber);
      const natural = page.getViewport({ scale: 1 });
      let image: string | null = null;
      for (const step of steps) {
        const viewport = page.getViewport({ scale: Math.min(step.maxScale, step.longEdge / Math.max(natural.width, natural.height)) });
        const canvas = createCanvas(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
        // The napi canvas stands in for the DOM one pdfjs is typed against.
        await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport }).promise;
        const encoded = step.encode === "image/png" ? canvas.toBuffer("image/png") : canvas.toBuffer("image/jpeg", step.encode.quality);
        const base64 = encoded.toString("base64");
        if (base64.length <= step.cap) { image = base64; break; }
      }
      images.push(image);
    }
    return images;
  } finally {
    await task.destroy();
  }
}
