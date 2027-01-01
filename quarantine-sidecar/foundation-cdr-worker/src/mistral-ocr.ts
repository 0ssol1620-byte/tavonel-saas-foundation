import { RetryableError, isDocumentRejectStatus } from "./errors";
import { sha256DigestHeader } from "./hmac";
import type { OcrRoutePlan } from "./jev-ocr-skip";

/**
 * Mistral OCR 4 as the Foundation reader, selected by `TAVONEL_OCR_PROVIDER=mistral`.
 *
 * W36-08 (`ai-knowledge-compiler`, `docs/audit/ARENA_W36_08_ROUTER_DECISION_20261208.md`) made
 * `Mistral OCR 4` the only paid OCR reader after RTR-12: on the degraded stratum it scored
 * 0.8997 against RapidOCR's 0.1113, and at $0.00703 per trusted page it was the cheapest reader
 * that holds that stratum. The Foundation worker never shared that router; its OCR call is a
 * single hard-coded RunPod contract (`ocr.ts`). This module is the seam: when the provider is
 * `mistral`, `dispatchOcrAfterSanitize` hands `postToReader` a fetcher that speaks the same
 * contract (`tavonel.ocr_page_range.v1` / `tavonel.ocr_result.v2`) but is answered by Mistral.
 * Unset (`reader`, the default) leaves the RunPod path byte-for-byte as it was.
 *
 * Why the whole document is read once and sliced, not once per range: Mistral answered an 18 MiB
 * / 80-page raster PDF in **6.1 s** (measured 2026-12-09, synthetic halftone, PC egress), while
 * the RunPod load balancer gave the same document a 502 at 34 s per range. One OCR call per
 * dispatch is both cheaper (one pass = $0.001/page at most) and shorter than ten range calls. The answer is held only in this closure, which `dispatchOcrAfterSanitize` creates per
 * document, so no document text outlives its dispatch in the isolate.
 *
 * Page geometry: Mistral returns paragraph-level blocks (`include_blocks`) with pixel corners and
 * a per-block confidence. Each block becomes one region, scaled into the `bbox1000` the OCR schema
 * requires. A block with no confidence score gets the page's average score, and a page with no
 * score at all gets 0 — the schema needs a number, and an unscored region is not a trusted one.
 */

export type OcrReaderProvider = "reader" | "mistral";

export type MistralOcrEnv = {
  /** Unset or `reader` keeps the RunPod reader; `mistral` routes the same contract to Mistral. */
  TAVONEL_OCR_PROVIDER?: string;
  /** Dashboard-only secret. Required when the provider is `mistral`. */
  MISTRAL_API_KEY?: string;
  /** Defaults to `mistral-ocr-4-1`, the version-explicit ID of the OCR 4 model W36-08 admitted. */
  MISTRAL_OCR_MODEL?: string;
  /** Defaults to `https://api.mistral.ai/v1`. */
  MISTRAL_OCR_API_BASE?: string;
  /** The one OCR call. Defaults to the worker's 85 s reader budget. */
  MISTRAL_OCR_TIMEOUT_MS?: string;
};

/** A configuration that cannot be guessed. Retryable so the document is not parked on it. */
export class MistralOcrConfigError extends RetryableError {
  constructor(message: string) {
    super(message);
    this.name = "MistralOcrConfigError";
  }
}

/** Unknown values are refused, never treated as the default: a typo must not look switched on. */
export function ocrReaderProvider(env: Pick<MistralOcrEnv, "TAVONEL_OCR_PROVIDER">): OcrReaderProvider {
  const raw = (env.TAVONEL_OCR_PROVIDER ?? "").trim().toLowerCase() || "reader";
  if (raw === "reader" || raw === "mistral") return raw;
  throw new MistralOcrConfigError("TAVONEL_OCR_PROVIDER must be reader or mistral");
}

export const MISTRAL_OCR_MODEL_DEFAULT = "mistral-ocr-4-1";
export const MISTRAL_OCR_API_BASE_DEFAULT = "https://api.mistral.ai/v1";
export const MISTRAL_OCR_TIMEOUT_MS_DEFAULT = 85_000;
/** The worker plans reads up to this many pages (`ocr.ts` MAX_RANGE_DOCUMENT_PAGES). */
const MAX_DOCUMENT_PAGES = 500;
/** One region's text bound in `qualifyOcrResult`; a single longer block is not a qualified answer. */
const MAX_REGION_TEXT_CHARS = 200_000;

export type MistralReaderBlock = {
  type: string;
  text: string;
  bbox1000: [number, number, number, number];
  confidence: number;
};

export type MistralReaderPage = {
  index0: number;
  markdown: string;
  /** The page's own average confidence, used for a page-level fallback region. */
  confidence: number;
  blocks: MistralReaderBlock[];
  /** Set on a page read from the native text layer instead of Mistral (jev-ocr-skip.ts). */
  source?: "textlayer";
};

export type MistralReaderDocument = { pages: MistralReaderPage[] };

type OcrRegion = {
  regionId: string;
  pageIndex0: number;
  pageNumber1: number;
  order: number;
  blockType: string;
  text: string;
  bbox1000: [number, number, number, number];
  confidence: number;
  authority: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

const score = (value: unknown, fallback: number): number => {
  if (!isRecord(value)) return fallback;
  const average = value.average_content_confidence_score;
  if (finite(average) && average >= 0 && average <= 1) return average;
  return fallback;
};

const pageScore = (value: unknown): number => {
  if (!isRecord(value)) return 0;
  const average = value.average_page_confidence_score;
  return finite(average) && average >= 0 && average <= 1 ? average : 0;
};

/** A pixel coordinate as the schema's integer 0..1000, keeping a non-degenerate box. */
function toThousand(value: number, extent: number): number {
  if (!(extent > 0)) return 0;
  return Math.min(1000, Math.max(0, Math.round((value / extent) * 1000)));
}

function box1000(block: Record<string, unknown>, width: number, height: number): [number, number, number, number] | null {
  const left = block.top_left_x;
  const top = block.top_left_y;
  const right = block.bottom_right_x;
  const bottom = block.bottom_right_y;
  if (!finite(left) || !finite(top) || !finite(right) || !finite(bottom)) return null;
  let x0 = Math.min(999, toThousand(left, width));
  let y0 = Math.min(999, toThousand(top, height));
  let x1 = toThousand(right, width);
  let y1 = toThousand(bottom, height);
  if (x1 <= x0) x1 = x0 + 1;
  if (y1 <= y0) y1 = y0 + 1;
  return [x0, y0, x1, y1];
}

/**
 * The reader's document as the schema can hold it, or null.
 *
 * Page indexes must be the document's own (0..n-1, no gaps): a reader whose page numbers do not
 * identify the page cannot be trusted to answer a range about it. Blocks are optional — a page
 * whose blocks are missing falls back to its markdown as one whole-page region.
 */
export function qualifyMistralOcrResponse(payload: unknown, requested?: readonly number[]): MistralReaderDocument | null {
  if (!isRecord(payload) || !Array.isArray(payload.pages)) return null;
  if (payload.pages.length < 1 || payload.pages.length > MAX_DOCUMENT_PAGES) return null;
  // A partial request is answered by exactly the pages it named, in that order.
  if (requested && payload.pages.length !== requested.length) return null;
  const pages: MistralReaderPage[] = [];
  for (const [position, raw] of payload.pages.entries()) {
    const index0 = requested ? requested[position] : position;
    if (!isRecord(raw) || !Number.isInteger(raw.index) || raw.index !== index0) return null;
    if (typeof raw.markdown !== "string") return null;
    const dimensions = raw.dimensions;
    if (!isRecord(dimensions) || !finite(dimensions.width) || !finite(dimensions.height)
      || dimensions.width <= 0 || dimensions.height <= 0) return null;
    const confidence = pageScore(raw.confidence_scores);
    const blocks: MistralReaderBlock[] = [];
    const rawBlocks = Array.isArray(raw.blocks) ? raw.blocks : [];
    for (const entry of rawBlocks) {
      if (!isRecord(entry) || typeof entry.content !== "string") continue;
      const text = entry.content.trim();
      if (!text) continue;
      if (text.length > MAX_REGION_TEXT_CHARS) return null;
      const box = box1000(entry, dimensions.width, dimensions.height);
      if (!box) continue;
      blocks.push({
        type: typeof entry.type === "string" && entry.type.trim() ? entry.type.trim().slice(0, 64) : "unknown",
        text,
        bbox1000: box,
        confidence: score(entry.confidence_scores, confidence),
      });
    }
    pages.push({ index0, markdown: raw.markdown, confidence, blocks });
  }
  return { pages };
}

/**
 * The only block type the OCR region schema carries.
 *
 * `tavonel.ocr_result.v2`'s region has a `blockType` field, but the downstream contract admits one
 * value: the compiler's `CollectionOcrRegion.blockType` is literally `"paragraph"`
 * (`nextjs/lib/collection-compiler.ts`) and the RunPod raster readers emit the same value. It is
 * not decoration — `validateCollectionOcrInput` refuses any other string, so `POST
 * /api/v1/collections/compile` answered `422 OCR_BINDING_INVALID` for every document a reader
 * wrote another value for. Mistral's own block kinds (`title`, `text`, `list`, `table`, `footer`)
 * are reader detail the region schema has no field for; this reader records them on the reader's
 * document (`MistralReaderBlock.type`) and emits the schema's one type into the region. The
 * 2026-12-09 `TAVONEL_OCR_PROVIDER=mistral` flip shipped the raw kind here and blocked every new
 * upload at compile.
 */
const REGION_BLOCK_TYPE = "paragraph";

/**
 * The regions of pages [start0, end0), in reading order.
 *
 * A page with blocks yields one region per block. A page with markdown but no blocks yields one
 * whole-page region, because the markdown is real text even when the geometry is not. A page with
 * neither is `no_text`. Every region carries `REGION_BLOCK_TYPE`, block-derived or markdown-derived
 * alike: a region the compiler cannot read is a document that cannot be compiled.
 */
function pageRegions(document: MistralReaderDocument, start0: number, end0: number): OcrRegion[] {
  const regions: OcrRegion[] = [];
  for (let index = start0; index < end0; index += 1) {
    const page = document.pages[index];
    if (!page) continue;
    const pageNumber1 = index + 1;
    if (page.blocks.length > 0) {
      for (const [position, block] of page.blocks.entries()) {
        regions.push({
          regionId: `${page.source ?? "mistral"}-p${pageNumber1}-b${position}`,
          pageIndex0: index,
          pageNumber1,
          order: 0,
          blockType: REGION_BLOCK_TYPE,
          text: block.text,
          bbox1000: block.bbox1000,
          confidence: block.confidence,
          authority: "unknown",
        });
      }
      continue;
    }
    const markdown = page.markdown.trim();
    if (!markdown) continue;
    if (markdown.length > MAX_REGION_TEXT_CHARS) continue;
    regions.push({
      regionId: `mistral-p${pageNumber1}-markdown`,
      pageIndex0: index,
      pageNumber1,
      order: 0,
      blockType: REGION_BLOCK_TYPE,
      text: markdown,
      bbox1000: [0, 0, 1000, 1000],
      confidence: page.confidence,
      authority: "unknown",
    });
  }
  return regions.map((region, order) => ({ ...region, order }));
}

export type MistralPageRangeBody = {
  schemaVersion: "tavonel.ocr_page_range.v1";
  status: "ok";
  resultSchemaVersion: "tavonel.ocr_result.v2";
  inputSha256: string;
  pageCount: number;
  pageRange: { start0: number; end0: number };
  pages: Array<{ pageNumber1: number; pageStatus: "ok" | "no_text" }>;
  regions: OcrRegion[];
};

/** One range exactly as `qualifyOcrPageRange` reads it, or null when it cannot be one. */
export function mistralPageRangeBody(
  document: MistralReaderDocument, start0: number, size: number, inputSha256: string,
): MistralPageRangeBody | null {
  const pageCount = document.pages.length;
  if (!Number.isInteger(start0) || start0 < 0 || start0 >= pageCount) return null;
  if (!Number.isInteger(size) || size < 1) return null;
  const end0 = Math.min(start0 + size, pageCount);
  const regions = pageRegions(document, start0, end0);
  const read = new Set(regions.map((region) => region.pageIndex0));
  return {
    schemaVersion: "tavonel.ocr_page_range.v1",
    status: "ok",
    resultSchemaVersion: "tavonel.ocr_result.v2",
    inputSha256,
    pageCount,
    pageRange: { start0, end0 },
    pages: Array.from({ length: end0 - start0 }, (_unused, offset) => ({
      pageNumber1: start0 + offset + 1,
      pageStatus: read.has(start0 + offset) ? "ok" : "no_text",
    })),
    regions,
  };
}

/** The whole document as `qualifyOcrResult` reads it, or null when no page carries text. */
export function mistralWholeDocumentBody(
  document: MistralReaderDocument, inputSha256: string,
): Record<string, unknown> | null {
  const regions = pageRegions(document, 0, document.pages.length);
  if (regions.length === 0) return null;
  return {
    schemaVersion: "tavonel.ocr_result.v2",
    status: "ok",
    text: regions.map((region) => region.text).join("\n").trim(),
    pageCount: document.pages.length,
    inputSha256,
    regions,
  };
}

const refusal = (status: number, message: string, retryAfter?: string | null): Response =>
  new Response(JSON.stringify({ status: "refused", message }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...(retryAfter ? { "retry-after": retryAfter } : {}) },
  });

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

type MistralFetch = typeof fetch;

/** Which pages of these bytes need no OCR, or null to read them all. Must not throw. */
export type MistralRoute = (pdf: Uint8Array) => Promise<OcrRoutePlan | null>;

type MistralRun = {
  document: MistralReaderDocument;
  inputSha256: string;
};

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** Bytes per `btoa` slice. A multiple of 3, so the slices join into one valid Base64 string with no inner padding. */
const BASE64_SLICE_BYTES = 0x6000;
/** Bytes per `String.fromCharCode` call, kept well under the engine's argument limit. */
const CHAR_CODE_CHUNK = 0x2000;

/**
 * The document as Base64 text slices, in order. Joined, they are the standard Base64 of `bytes`.
 *
 * Slices, not one string: the request body is assembled as a `Blob` of these parts, so the worker
 * never holds the document as a Base64 string beside a second `JSON.stringify` copy of it.
 */
export function base64Slices(bytes: Uint8Array): string[] {
  const slices: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_SLICE_BYTES) {
    const part = bytes.subarray(offset, Math.min(offset + BASE64_SLICE_BYTES, bytes.byteLength));
    let binary = "";
    for (let index = 0; index < part.byteLength; index += CHAR_CODE_CHUNK) {
      binary += String.fromCharCode(...part.subarray(index, index + CHAR_CODE_CHUNK));
    }
    slices.push(btoa(binary));
  }
  return slices;
}

/**
 * Reads the document once, handing it to `/ocr` inline; the caller gets the qualified document.
 *
 * The document travels as a Base64 `data:` URI inside the OCR request itself. This worker never
 * calls `/files` (neither upload nor delete): the provider's Zero Data Retention terms apply to
 * `/ocr` with a URL or inline document and exclude the Files API, so a file id would put the
 * sanitized PDF outside them. `mistral-ocr.test.ts` pins that no request leaves this module for
 * any URL but `{base}/ocr`.
 *
 * A failure is classified the way the worker classifies a reader: a Mistral answer about the
 * document (413, 415, 422) is a refusal, while every other status is the request or the provider
 * failing and stays retryable. A 429 stays a 429; the rest of those become a 502.
 */
async function readWholeDocument(
  env: MistralOcrEnv, fetcher: MistralFetch, source: Blob, declaredDigest: string, signal?: AbortSignal,
  route?: MistralRoute,
): Promise<MistralRun | Response> {
  const key = (env.MISTRAL_API_KEY ?? "").trim();
  if (!key) return refusal(502, "MISTRAL_API_KEY is not configured for the mistral OCR provider");
  const base = ((env.MISTRAL_OCR_API_BASE ?? "").trim() || MISTRAL_OCR_API_BASE_DEFAULT).replace(/\/+$/u, "");
  const model = (env.MISTRAL_OCR_MODEL ?? "").trim() || MISTRAL_OCR_MODEL_DEFAULT;
  const configured = Number((env.MISTRAL_OCR_TIMEOUT_MS ?? "").trim() || MISTRAL_OCR_TIMEOUT_MS_DEFAULT);
  const timeoutMs = Number.isFinite(configured) && configured >= 1 ? configured : MISTRAL_OCR_TIMEOUT_MS_DEFAULT;
  const withTimeout = (ms: number) => signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

  // One read of the source serves both the digest check and the Base64 body, and the raw copy is
  // unreachable once this block ends: what stays alive through the call is the request Blob (about
  // 4/3 of the source), not the raw bytes as well. The Blob's parts are the JSON text around the
  // Base64 slices, so no `JSON.stringify` copy of the whole document is ever built.
  let requestBody: Blob;
  let plan: OcrRoutePlan | null = null;
  let requested: number[] | undefined;
  {
    const bytes = new Uint8Array(await source.arrayBuffer());
    const digest = await sha256DigestHeader(bytes);
    if (digest !== declaredDigest) return refusal(422, "OCR source digest does not match the uploaded body");
    plan = route ? await route(bytes) : null;
    if (plan && plan.textPages.size > 0) {
      requested = Array.from({ length: plan.pageCount }, (_unused, index) => index).filter((index) => !plan!.textPages.has(index));
      // Every page is native: there is nothing to ask Mistral.
      if (requested.length === 0) return { document: { pages: [...plan.textPages.values()] }, inputSha256: declaredDigest };
    }
    const prefix = `{"model":${JSON.stringify(model)},"document":{"type":"document_url","document_url":"data:application/pdf;base64,`;
    const suffix = '"},"include_blocks":true,"confidence_scores_granularity":"block","table_format":"markdown"'
      + (requested ? `,"pages":${JSON.stringify(requested)}}` : "}");
    requestBody = new Blob([prefix, ...base64Slices(bytes), suffix], { type: "application/json" });
  }

  let answer: Response;
  try {
    answer = await fetcher(`${base}/ocr`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: requestBody,
      signal: withTimeout(timeoutMs),
    });
  } catch {
    return refusal(502, "Mistral OCR did not answer");
  }
  if (!answer.ok) {
    // A throttle is passed through with its wait, so the queue can space the next delivery by it.
    if (answer.status === 429) return refusal(429, "Mistral OCR returned HTTP 429", answer.headers.get("retry-after"));
    return refusal(isDocumentRejectStatus(answer.status) ? 422 : 502, `Mistral OCR returned HTTP ${answer.status}`);
  }
  let document = qualifyMistralOcrResponse(await readJson(answer), requested);
  if (!document) return refusal(502, "Mistral OCR response does not hold the reader contract");
  if (plan && requested) {
    document = { pages: [...document.pages, ...plan.textPages.values()].sort((a, b) => a.index0 - b.index0) };
  }
  if (document.pages.every((page) => page.blocks.length === 0 && !page.markdown.trim())) {
    // Same answer the RunPod reader gives a document with no text at all: refused, not empty.
    return refusal(422, "OCR found no text on any page");
  }
  return { document, inputSha256: declaredDigest };
}

/**
 * A `fetcher` for `postToReader` that answers the Foundation OCR contract from Mistral.
 *
 * It is created per dispatch and keeps one qualified document for its lifetime, so the ten range
 * requests of an 80-page source cost one OCR call. The request's own headers are
 * never forwarded: `RUNPOD_API_KEY` and the RunPod HMAC are for the RunPod reader and must not
 * reach another provider.
 */
export function createMistralOcrTransport(env: MistralOcrEnv, fetcher: MistralFetch, route?: MistralRoute): MistralFetch {
  let pending: Promise<MistralRun | Response> | null = null;
  let pendingDigest = "";

  return (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const form = init?.body instanceof FormData ? init.body : null;
    const source = form?.get("source");
    if (!(source instanceof Blob)) return refusal(422, "OCR request carries no source document");
    const requestHeaders = new Headers(init?.headers);
    const digest = (requestHeaders.get("x-tavonel-input-sha256") ?? "").trim();
    if (!/^sha256:[a-f0-9]{64}$/u.test(digest)) return refusal(422, "OCR request carries no qualified source digest");
    const rangeHeader = requestHeaders.get("x-tavonel-ocr-page-range");
    const range = rangeHeader === null ? null : /^(\d{1,6})-(\d{1,6})$/u.exec(rangeHeader.trim());

    if (!pending || pendingDigest !== digest) {
      pendingDigest = digest;
      pending = readWholeDocument(env, fetcher, source, digest, init?.signal ?? undefined, route);
    }
    const run = await pending;
    if (run instanceof Response) {
      // A refusal that is this document's answer must be answered again for this call; the
      // cached promise would otherwise hand a stale status to a later range.
      pending = null;
      return run;
    }
    if (range === null) {
      const body = mistralWholeDocumentBody(run.document, run.inputSha256);
      return body ? jsonResponse(body) : refusal(422, "OCR found no text on any page");
    }
    const start0 = Number(range[1]);
    const end0 = Number(range[2]);
    if (!(end0 > start0)) return refusal(422, "OCR page range is invalid");
    const body = mistralPageRangeBody(run.document, start0, end0 - start0, run.inputSha256);
    return body ? jsonResponse(body) : refusal(422, "OCR page range is outside the document");
  }) as MistralFetch;
}
