/**
 * Text-layer-first page routing for the Mistral reader. Off unless TAVONEL_JEV_OCR_SKIP_ENABLED
 * is "1".
 *
 * A page goes to Mistral when it has under 50 native characters, images over 5% of its area or 2%
 * or more garbled characters, or when it carries an annotation other than a link (the raster shows
 * it, the text layer does not). Otherwise ocr.json takes the page's lines from text-layer.json and
 * Mistral is not asked about it (`pages` request parameter).
 *
 * Fail closed: a layer that is missing, unreadable, malformed or about another source, a page whose
 * metrics are absent or out of range, a path other than `textlayer`, or lines that do not hold
 * exactly the page's text all send the page (or the whole document) to OCR.
 *
 * ADR-2026-11-02 §3.5 requires a same-document OCR witness before the layer replaces OCR. The flag
 * stays unset until that witness passes; the D2 shadow records each page's `routeReason` beside its
 * `charDice` for it.
 */
import { inspectPdf } from "./pdf-page-slicer";
import { textLayerSiblingKey } from "./text-layer-shadow";
import type { MistralReaderBlock, MistralReaderPage } from "./mistral-ocr";

export const JEV_OCR_SKIP_FLAG = "TAVONEL_JEV_OCR_SKIP_ENABLED";
export const JEV_OCR_ROUTE_SCHEMA = "tavonel.jev_ocr_route.v1";
export const JEV_OCR_SKIP_RULE = { minNativeChars: 50, imageCoverage: 0.05, garbledRatio: 0.02 } as const;
const MAX_TEXT_LAYER_BYTES = 24 * 1024 * 1024;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu;

export type OcrRouteReason =
  | "NATIVE_CLEAN" | "METRIC_MISSING" | "NATIVE_CHARS_LOW" | "IMAGE_COVERAGE" | "GARBLED_TEXT"
  | "DRAWN_ANNOTATIONS" | "LAYER_NOT_TEXTLAYER" | "TEXT_LINES_UNUSABLE";

export type OcrRoutePage = {
  pageNumber1: number;
  path: "textlayer" | "ocr";
  reason: OcrRouteReason;
  nativeChars: number | null;
  imageCoverage: number | null;
  garbledRatio: number | null;
};

export type OcrRoutePlan = {
  pageCount: number;
  /** Pages served from the layer, by 0-based index. */
  textPages: ReadonlyMap<number, MistralReaderPage>;
  pages: OcrRoutePage[];
  inputSha256: string;
  sourceSha256: string;
  textLayerSha256: string;
};

export type OcrRouteBucket = {
  get(key: string): Promise<{ size?: number; arrayBuffer(): Promise<ArrayBuffer> } | null>;
  put(key: string, value: Uint8Array, options: {
    httpMetadata: { contentType: string }; customMetadata: { stage: string }; onlyIf: { etagDoesNotMatch: string };
  }): Promise<unknown>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const ratio = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
const squash = (text: string) => text.replace(CONTROL, "").replace(/\s+/gu, "");

export function jevOcrSkipEnabled(env: object): boolean {
  return ((env as { TAVONEL_JEV_OCR_SKIP_ENABLED?: string }).TAVONEL_JEV_OCR_SKIP_ENABLED ?? "").trim() === "1";
}

export function ocrRouteLog(outcome: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ log: "jev_ocr_route", outcome, ...fields }));
}

/** The layer's lines as reader blocks, or null unless together they hold exactly the page's text. */
function lineBlocks(page: Record<string, unknown>): MistralReaderBlock[] | null {
  if (typeof page.text !== "string" || !Array.isArray(page.lines)) return null;
  const blocks: MistralReaderBlock[] = [];
  for (const line of page.lines) {
    if (!isRecord(line) || typeof line.text !== "string" || !Array.isArray(line.bbox1000) || line.bbox1000.length !== 4
      || !line.bbox1000.every((value) => Number.isInteger(value) && value >= 0 && value <= 1000)) return null;
    const text = line.text.replace(CONTROL, "").trim();
    if (!text) continue;
    if (text.length > 200_000) return null;
    const [left, top, right, bottom] = line.bbox1000 as number[];
    const x0 = Math.min(999, left);
    const y0 = Math.min(999, top);
    // Native characters, not a recognition estimate.
    blocks.push({ type: "text", text, bbox1000: [x0, y0, Math.max(right, x0 + 1), Math.max(bottom, y0 + 1)], confidence: 1 });
  }
  return blocks.length > 0 && squash(blocks.map((block) => block.text).join("")) === squash(page.text) ? blocks : null;
}

/** One layer page's decision. `blocks` is set only when the page is served from the layer. */
export function routePage(page: unknown, pageNumber1: number): OcrRoutePage & { blocks: MistralReaderBlock[] | null } {
  const record = isRecord(page) ? page : {};
  const metrics = isRecord(record.routeMetrics) ? record.routeMetrics : {};
  const nativeChars = Number.isSafeInteger(metrics.nativeChars) && (metrics.nativeChars as number) >= 0
    ? metrics.nativeChars as number : null;
  const imageCoverage = ratio(metrics.imageCoverage);
  const garbledRatio = ratio(metrics.garbledRatio);
  const annotations = Number.isSafeInteger(metrics.drawnAnnotations) && (metrics.drawnAnnotations as number) >= 0
    ? metrics.drawnAnnotations as number : null;
  const decide = (reason: OcrRouteReason, blocks: MistralReaderBlock[] | null = null) => ({
    pageNumber1, path: blocks ? "textlayer" as const : "ocr" as const, reason, nativeChars, imageCoverage, garbledRatio, blocks,
  });
  if (nativeChars === null || imageCoverage === null || garbledRatio === null || annotations === null) {
    return decide("METRIC_MISSING");
  }
  if (nativeChars < JEV_OCR_SKIP_RULE.minNativeChars) return decide("NATIVE_CHARS_LOW");
  if (imageCoverage >= JEV_OCR_SKIP_RULE.imageCoverage) return decide("IMAGE_COVERAGE");
  if (garbledRatio >= JEV_OCR_SKIP_RULE.garbledRatio) return decide("GARBLED_TEXT");
  if (annotations > 0) return decide("DRAWN_ANNOTATIONS");
  if (record.path !== "textlayer") return decide("LAYER_NOT_TEXTLAYER");
  const blocks = lineBlocks(record);
  return blocks ? decide("NATIVE_CLEAN", blocks) : decide("TEXT_LINES_UNUSABLE");
}

export type OcrRouteInput = {
  bucket: OcrRouteBucket;
  immutablePdfKey: string;
  /** Digest of the sanitized PDF the reader would be sent. */
  inputSha256: string;
  /** Digest of the original source, which the layer was read from. */
  sourceSha256: string;
  pdf: Uint8Array;
  /** Told why there is no plan. */
  onFullOcr?: (reason: string) => void;
};

/** The plan, or null for full OCR (the reason is logged). Never throws. */
export async function loadOcrRoutePlan(input: OcrRouteInput): Promise<OcrRoutePlan | null> {
  const full = (reason: string) => { ocrRouteLog("full_ocr", { reason }); input.onFullOcr?.(reason); return null; };
  try {
    const object = await input.bucket.get(textLayerSiblingKey(input.immutablePdfKey, "text-layer.json"));
    if (!object) return full("text_layer_missing");
    if ((object.size ?? 0) > MAX_TEXT_LAYER_BYTES) return full("text_layer_too_large");
    const bytes = await object.arrayBuffer();
    const layer: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!isRecord(layer) || layer.schemaVersion !== "tavonel.cdr_text_layer.v1" || layer.status !== "extracted"
      || layer.inputSha256 !== input.sourceSha256 || !Array.isArray(layer.pages)
      || !layer.pages.every((page, index) => isRecord(page) && page.pageNumber1 === index + 1)) {
      return full("text_layer_invalid");
    }
    // The pages sent to the reader are numbered in the sanitized PDF, so it must have the layer's count.
    const { parentPageCount } = await inspectPdf({
      size: input.pdf.byteLength,
      read: async (offset, length) => input.pdf.subarray(offset, offset + length),
    });
    if (layer.pages.length !== parentPageCount) return full("page_count_mismatch");

    const textPages = new Map<number, MistralReaderPage>();
    const pages = layer.pages.map((page, index) => {
      const { blocks, ...decision } = routePage(page, index + 1);
      if (blocks) textPages.set(index, { index0: index, markdown: "", confidence: 1, blocks, source: "textlayer" });
      return decision;
    });
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const textLayerSha256 = `sha256:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    return {
      pageCount: parentPageCount, textPages, pages, textLayerSha256,
      inputSha256: input.inputSha256, sourceSha256: input.sourceSha256,
    };
  } catch {
    return full("route_failed");
  }
}

/** Logs the decisions and writes `jev-ocr-route.json` create-once beside ocr.json. Never throws. */
export async function recordOcrRoute(
  bucket: OcrRouteBucket, immutablePdfKey: string, plan: OcrRoutePlan, ocrJsonSha256: string | undefined,
): Promise<void> {
  const receipt = {
    schemaVersion: JEV_OCR_ROUTE_SCHEMA,
    rule: JEV_OCR_SKIP_RULE,
    inputSha256: plan.inputSha256,
    sourceSha256: plan.sourceSha256,
    textLayerSha256: plan.textLayerSha256,
    ocrJsonSha256: ocrJsonSha256 ?? null,
    pageCount: plan.pageCount,
    servedPages: plan.textPages.size,
    ocrPages: plan.pageCount - plan.textPages.size,
    pages: plan.pages,
  };
  ocrRouteLog("routed", receipt);
  await putReceipt(bucket, immutablePdfKey, receipt);
}

/**
 * The same receipt for a document no page of which could be routed. Without it a flag that is on
 * and a layer that never arrives leave nothing in the bucket, and the skip looks switched off.
 */
export async function recordOcrRouteFallback(
  bucket: OcrRouteBucket, immutablePdfKey: string,
  fallback: { inputSha256: string | null; sourceSha256: string; reason: string; textLayerFailure: string | null },
  ocrJsonSha256: string | undefined,
): Promise<void> {
  await putReceipt(bucket, immutablePdfKey, {
    schemaVersion: JEV_OCR_ROUTE_SCHEMA,
    status: "full_ocr",
    ...fallback,
    rule: JEV_OCR_SKIP_RULE,
    ocrJsonSha256: ocrJsonSha256 ?? null,
    servedPages: 0,
  });
}

async function putReceipt(bucket: OcrRouteBucket, immutablePdfKey: string, receipt: Record<string, unknown>): Promise<void> {
  try {
    await bucket.put(textLayerSiblingKey(immutablePdfKey, "jev-ocr-route.json"), new TextEncoder().encode(JSON.stringify(receipt)), {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { stage: "jev-ocr-route" },
      onlyIf: { etagDoesNotMatch: "*" },
    });
  } catch {
    ocrRouteLog("receipt_not_stored");
  }
}
