import {
  cdrRequestSignature, hmacSecretIsConfigured, jevGateRequestSignature,
  sha256DigestHeader, sha256Hex,
} from "./hmac";
import { hasForbiddenPath, intakeCeilingStage, ocrPageRangeSiblingKey, ocrProgressSiblingKey, ocrSiblingKey } from "./keys";
import { createMistralOcrTransport, ocrReaderProvider, type MistralOcrEnv } from "./mistral-ocr";
import { RetryableError, isDocumentRejectStatus, parseRetryAfterSeconds } from "./errors";
import { PdfSliceError, buildPdfChunk, planPdfChunks, type PdfByteSource, type PdfSlicePlan } from "./pdf-page-slicer";
import { streamSha256Header } from "./stream-sha256";
import { jevEscalationLog, jevTextEscalationEnabled, runJevTextEscalation } from "./jev-text-escalation";
import { jevOcrSkipEnabled, loadOcrRoutePlan, recordOcrRoute, recordOcrRouteFallback, type OcrRoutePlan } from "./jev-ocr-skip";
import { parseReaderBinding, readerBindingSha256 } from "../../../shared/completedReadReceipt";

type OcrR2Bucket = {
  get(
    key: string,
    options?: { range: { offset: number; length: number } },
  ): Promise<{ size?: number; body?: ReadableStream<Uint8Array>; arrayBuffer(): Promise<ArrayBuffer> } | null>;
  put(
    key: string,
    value: ArrayBuffer | Uint8Array,
    options: {
      httpMetadata: { contentType: string };
      customMetadata: { stage: string };
      onlyIf?: { etagDoesNotMatch: string };
    },
  ): Promise<unknown>;
};

export type OcrDispatchStatus = "skipped" | "written" | "exists" | "failed";
export type OcrFailureCode =
  | "OCR_REVIEW_ALREADY_EXISTS"
  | "OCR_SOURCE_MISSING"
  | "OCR_SOURCE_EMPTY"
  | "OCR_TIMEOUT_OR_NETWORK"
  | "OCR_HTTP_UNAVAILABLE"
  | "OCR_HTTP_REJECTED"
  | "OCR_RESPONSE_NOT_JSON"
  | "OCR_RESPONSE_INVALID"
  | "OCR_PERSISTED_RESULT_INVALID"
  | "OCR_RESULT_WRITE_FAILED"
  | "OCR_PAGES_INCOMPLETE";

/**
 * A pod that died and a model that was wrong are different problems.
 *
 * Every failure above used to end the same way: two credits charged, a create-once
 * `explicit_operator_only` receipt written, and the document parked forever. That is right for a
 * reader that answered wrongly and wrong for a socket that closed -- and since the receipt is
 * create-once, the first cold start slower than the request budget parked the document
 * permanently and billed the customer for it.
 *
 * So each code says which kind it is. `transport` costs nothing, writes no receipt, and is left
 * to the queue's own bounded retry (`wrangler.jsonc`: max_retries 10 with backoff); `semantic`
 * keeps the receipt and the operator gate, because the reader did run and its answer did not
 * hold. The category names are the ones the scheduler already uses --
 * `core-integration/services/scheduler/src/akc_scheduler/retry_policy.py` -- so the two trees
 * classify a failure the same way instead of inventing a second taxonomy.
 */
export type OcrFailureKind = "transport" | "semantic";
/** The subset of `retry_policy.RetryCategory` that OCR dispatch can actually produce. */
export type OcrRetryCategory = "download_timeout" | "provider_5xx" | "invalid_output" | "unsupported_file";

export const OCR_FAILURE_CATEGORY: Record<OcrFailureCode, { kind: OcrFailureKind; retryCategory: OcrRetryCategory }> = {
  // The request never produced an answer: no reader ran, so nothing is owed and nothing is known.
  OCR_TIMEOUT_OR_NETWORK: { kind: "transport", retryCategory: "download_timeout" },
  OCR_HTTP_UNAVAILABLE: { kind: "transport", retryCategory: "provider_5xx" },
  OCR_SOURCE_MISSING: { kind: "transport", retryCategory: "download_timeout" },
  OCR_RESULT_WRITE_FAILED: { kind: "transport", retryCategory: "provider_5xx" },
  // A page range has no durable answer yet, so nothing was assembled. The ranges that were read
  // stay stored create-once, and the next delivery asks only for the missing ones.
  OCR_PAGES_INCOMPLETE: { kind: "transport", retryCategory: "download_timeout" },
  // The reader answered, or the source itself is the problem. A person decides what happens next.
  OCR_HTTP_REJECTED: { kind: "semantic", retryCategory: "unsupported_file" },
  OCR_SOURCE_EMPTY: { kind: "semantic", retryCategory: "unsupported_file" },
  OCR_RESPONSE_NOT_JSON: { kind: "semantic", retryCategory: "invalid_output" },
  OCR_RESPONSE_INVALID: { kind: "semantic", retryCategory: "invalid_output" },
  OCR_PERSISTED_RESULT_INVALID: { kind: "semantic", retryCategory: "invalid_output" },
  OCR_REVIEW_ALREADY_EXISTS: { kind: "semantic", retryCategory: "invalid_output" },
};

/** Unknown codes are semantic on purpose: never silently free, never silently retried. */
export function ocrFailureKind(code: OcrFailureCode | undefined): OcrFailureKind {
  return code ? OCR_FAILURE_CATEGORY[code]?.kind ?? "semantic" : "semantic";
}

export type OcrDispatchResult = {
  status: OcrDispatchStatus;
  key?: string;
  reason?: string;
  /** The reader answered 429. Never persisted: it only chooses how the queue waits. */
  rateLimited?: boolean;
  retryAfterSeconds?: number;
  reasonCode?: OcrFailureCode;
  requestId?: string;
  inputSha256?: string;
  outputSha256?: string;
  observedPageCount?: number;
  readerRevision?: string;
  readerBindingSha256?: string;
  /**
   * Set only when the range reader ran: every range stored durably so far, in page order, each by
   * the digest of its stored bytes. On a written or exists result the list covers every page and
   * `outputSha256` is the assembled ocr.json; on a failure it is what is stored, and there is no
   * `outputSha256`. An ocr.json that already passes the whole-document check, and a replayed
   * review receipt, return without it.
   */
  pageRanges?: OcrPageRangeReceipt[];
  computeCredits: 0 | 2;
};

export type OcrPageRangeReceipt = { start0: number; end0: number; sha256: string };

export type OcrDispatchEnv = {
  FOUNDATION_QUARANTINE: OcrR2Bucket;
  FOUNDATION_OCR_URL?: string;
  TAVONEL_OCR_HMAC?: string;
  TAVONEL_CDR_HMAC?: string;
  RUNPOD_API_KEY?: string;
  FOUNDATION_R2_BUCKET: string;
  FOUNDATION_COMPLETED_READ_ENABLED?: string;
  FOUNDATION_COMPLETED_READ_BINDING?: string;
  /** Opt-in only for a pinned v3 reader; a v2 create-once winner cannot satisfy it. */
  FOUNDATION_OCR_CONFLICT_V3_REQUIRED?: string;
  /**
   * Pages per OCR request. Unset keeps the one whole-document request. Set, the PDF is read range
   * by range and `ocr.json` is assembled from the ranges. The reader must have
   * `TAVONEL_OCR_PAGE_RANGES_ENABLED`. There is no default in code: the size comes from a measured
   * seconds-per-page figure, and `wrangler.jsonc` says which measurement chose its value.
   */
  FOUNDATION_OCR_PAGE_RANGE_SIZE?: string;
  /** The reader behind the OCR contract: unset/`reader` is RunPod, `mistral` is Mistral OCR 4. */
  TAVONEL_OCR_PROVIDER?: MistralOcrEnv["TAVONEL_OCR_PROVIDER"];
  /** Dashboard-only secret for the Mistral reader; never a var, never logged. */
  MISTRAL_API_KEY?: MistralOcrEnv["MISTRAL_API_KEY"];
  MISTRAL_OCR_MODEL?: MistralOcrEnv["MISTRAL_OCR_MODEL"];
  MISTRAL_OCR_API_BASE?: MistralOcrEnv["MISTRAL_OCR_API_BASE"];
  MISTRAL_OCR_TIMEOUT_MS?: MistralOcrEnv["MISTRAL_OCR_TIMEOUT_MS"];
  /** D1 intake ceiling stage, "0" (unset), "1" or "1b": selects the OCR result bounds below. */
  TAVONEL_INTAKE_CEILING_STAGE?: string;
  /**
   * Jev gate dispatch endpoint on foundation
   * (POST /api/internal/jev-gate/dispatch). Unset (or the HMAC below unset)
   * keeps every dispatch champion, byte-identical to today.
   */
  FOUNDATION_JEV_GATE_URL?: string;
  /** Dashboard-only secret shared with foundation for the gate dispatch HMAC. */
  FOUNDATION_JEV_GATE_HMAC?: string;
  /**
   * Split transmission switch. Only the value "1" lets the Jev shadow leg cut a sanitized PDF over JEV_SHADOW_MAX_PDF_BYTES into
   * chunks; unset or anything else keeps today's behaviour (that PDF is skipped, reason `chunked_disabled`). Read by name only.
   * Deploy order: the Foundation that accepts `chunk` first and verified live, then the worker with this unset, then
   * `--var TAVONEL_JEV_CHUNKED:1` (keep-vars flow). Rollback is the same var, no redeploy of code.
   */
  TAVONEL_JEV_CHUNKED?: string;
  /**
   * JEVRESP forward switch, the SAME name as foundation's TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED. Only the value "true" makes
   * `complete` carry the reader's `gatewayMode` / `gatewaySummary`; unset or anything else lifts them out of the answer and
   * drops them, so `complete` is byte-identical to before. Set nowhere; read by name only.
   */
  TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED?: string;
};

/** Must stay retryable even after the queue's cold-start retry budget. */
export class OcrEvidenceRetryableError extends RetryableError {}
export type OcrBounds = { pages: number; textChars: number; regions: number; persistedBytes: number };
/*
  The bounds one OCR result is held to, per intake ceiling stage (shared/intakeCeiling.ts). Stage 0
  is sized for an 80-page source. Stage 1 (PROGRAM-2026-11-04 §4.D, 200 pages) is the same bounds
  per page times 200: derived, not measured. The stored ocr.json bound is also the compile's read
  bound (nextjs/lib/r2-objects.ts MAX_DERIVED_JSON_BYTES, #189); intake-ceiling-cross-tree.test.ts
  pins both rows against it.
*/
const STAGE_0_OCR_BOUNDS: OcrBounds = { pages: 80, textChars: 4_000_000, regions: 50_000, persistedBytes: 24 * 1024 * 1024 };
const STAGE_1_OCR_BOUNDS: OcrBounds = { pages: 200, textChars: 10_000_000, regions: 125_000, persistedBytes: 60 * 1024 * 1024 };
const MAX_PERSISTED_OCR_BYTES = STAGE_0_OCR_BOUNDS.persistedBytes;

/** A stage this worker cannot name refuses the read (retryable): a guessed bound is a hidden limit. */
export function ocrBounds(env: Pick<OcrDispatchEnv, "TAVONEL_INTAKE_CEILING_STAGE">): OcrBounds {
  const stage = intakeCeilingStage(env);
  if (!stage) throw new OcrEvidenceRetryableError("TAVONEL_INTAKE_CEILING_STAGE must be 0, 1 or 1b");
  // "1b" is 80 pages: the stage-0 bounds, whatever the source bytes.
  return stage === "1" ? STAGE_1_OCR_BOUNDS : STAGE_0_OCR_BOUNDS;
}

async function inspectPersistedOcr(
  env: OcrDispatchEnv, immutablePdfKey: string, inputSha256: string, status: "exists" | "written",
): Promise<OcrDispatchResult> {
  const key = ocrSiblingKey(immutablePdfKey);
  const bounds = ocrBounds(env);
  let object: Awaited<ReturnType<OcrR2Bucket["get"]>>;
  let bytes: ArrayBuffer;
  try {
    object = await env.FOUNDATION_QUARANTINE.get(key);
    if (!object) throw new Error("missing");
    if (object.size !== undefined && (object.size < 1 || object.size > bounds.persistedBytes)) {
      return { status: "failed", key, inputSha256, reasonCode: "OCR_PERSISTED_RESULT_INVALID", computeCredits: 2 };
    }
    bytes = await object.arrayBuffer();
  } catch {
    throw new OcrEvidenceRetryableError("persisted OCR cannot be read; retry required");
  }
  try {
    if (bytes.byteLength < 1 || bytes.byteLength > bounds.persistedBytes
      || (object.size !== undefined && bytes.byteLength !== object.size)) throw new Error("size");
    const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const result = qualifyOcrResult(payload, inputSha256, "persisted", bounds);
    if (!result || payload.sourceImmutableKey !== immutablePdfKey) throw new Error("contract");
    if (env.FOUNDATION_OCR_CONFLICT_V3_REQUIRED === "true" && result.schemaVersion !== OCR_RESULT_SCHEMA_V3) {
      throw new OcrEvidenceRetryableError("persisted v2 OCR lacks required v3 conflict evidence");
    }
    const outputSha256 = await sha256DigestHeader(bytes);
    const facts: OcrDispatchResult = { status, key, inputSha256, outputSha256,
      observedPageCount: result.pageCount, computeCredits: 2 };
    // Legacy objects have no provenance. Never stamp them with today's configured revision.
    if (env.FOUNDATION_COMPLETED_READ_ENABLED === "true" || result.schemaVersion === OCR_RESULT_SCHEMA_V3) {
      const binding = parseReaderBinding(env.FOUNDATION_COMPLETED_READ_BINDING, (env.FOUNDATION_OCR_URL ?? "").trim());
      if (!binding || payload.readerRevision !== binding.readerRevision
        || payload.readerBindingSha256 !== await readerBindingSha256(binding)) {
        throw new OcrEvidenceRetryableError("persisted OCR reader provenance is not qualified");
      }
      facts.readerRevision = payload.readerRevision;
      facts.readerBindingSha256 = payload.readerBindingSha256;
    }
    return facts;
  } catch (error) {
    if (error instanceof OcrEvidenceRetryableError) throw error;
    return { status: "failed", key, inputSha256, reasonCode: "OCR_PERSISTED_RESULT_INVALID",
      reason: "persisted OCR does not match the sanitized source", computeCredits: 2 };
  }
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{16,160}$/;
const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;
const PROD_MARKERS = ["tavonel-pdf-cdr", "tavonel-prod", "tavonel-quarantine-sidecar"];
const OCR_RESULT_SCHEMA_V2 = "tavonel.ocr_result.v2";
const OCR_RESULT_SCHEMA_V3 = "tavonel.ocr_result.v3";
const RECOGNIZER_IDENTITIES: Record<string, string> = {
  "general-ppocrv6": "sha256:6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884",
  "korean-ppocrv5": "sha256:cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b",
};
const AUTHORITY_CLASSES = new Set(["unknown", "informal", "official", "contractual"]);
// RunPod cold starts have been observed at roughly 30 seconds. Keep the champion's request below
// the 90-second execution ceiling while leaving enough room for startup and one-page OCR.
//
// It stays at 85 s even though a queue consumer may run for 15 minutes of wall time. A longer
// single request would hold the invocation open while a scaled-to-zero GPU boots and would still
// have no answer when the boot is slower than the guess. The consumer redelivers the message
// after a delay instead (OCR_COLD_START_RETRY_DELAYS_S in index.ts), which costs nothing while
// it waits and keeps the request inside the approved ceiling.
//
// That ceiling governs the champion's requests only. The Jev shadow leg (dispatchJevShadowLeg) is
// not a champion request: it runs after the champion has settled and ACKed, so it takes its own
// request ceiling from the wall time left in the invocation (jevShadowLegTimeoutMs, the formula
// Pungsol approved on 2026-12-14), never more than JEV_SHADOW_MAX_TIMEOUT_MS, and is skipped when
// less than this value is left.
export const OCR_REQUEST_TIMEOUT_MS = 85_000;
/** One JSON document per line. Matches the worker's `tavonel.ocr_progress.v1` stream. */
const OCR_PROGRESS_SCHEMA = "tavonel.ocr_progress.v1";
const NDJSON_MEDIA_TYPE = "application/x-ndjson";
/** The separator is the contract, so it is named rather than inlined. */
const LINE_SEPARATOR = String.fromCharCode(10);

export type OcrProgressPage = {
  pageNumber1: number;
  pageCount: number;
  path: string;
  regionCount: number;
  meanConfidence: number;
  boxes: Array<{ bbox1000: number[]; confidence: number; text: string; regionId: string }>;
};

/**
 * What is written to the progress object while a document is being read.
 *
 * This carries the lines that were read, and it is worth being precise about why that is safe.
 * The property the product actually promises is that the *application server* never carries file
 * bytes -- and it does not: this object is written by the worker to the bucket, and the browser
 * reads it from the bucket with a signed URL the application issues without ever seeing the
 * content. Text living here is the customer's own document travelling from their storage to
 * their screen, which is the same trip the original file already makes.
 *
 * Two limits keep it honest anyway. Only a rolling window of pages is retained, so the object
 * never becomes a second copy of the document; and `ocr.json` is still the only record, still
 * written create-once. This object is a view, expires, and is evidence of nothing.
 */
export type OcrProgressDocument = {
  schemaVersion: typeof OCR_PROGRESS_SCHEMA;
  sourceImmutableKey: string;
  inputSha256: string;
  state: "reading" | "read" | "refused";
  pagesRead: number;
  pageCount: number | null;
  regionsFound: number;
  pages: OcrProgressPage[];
};

/** Keeps the object small no matter how long the document is. The counts stay exact. */
const PROGRESS_PAGE_WINDOW = 12;

export function qualifyProgressPage(line: unknown): OcrProgressPage | null {
  if (!line || typeof line !== "object") return null;
  const page = line as Record<string, unknown>;
  if (page.schemaVersion !== OCR_PROGRESS_SCHEMA || page.type !== "page") return null;
  if (typeof page.pageNumber1 !== "number" || page.pageNumber1 < 1) return null;
  if (typeof page.pageCount !== "number" || page.pageCount < 1) return null;
  if (page.pageNumber1 > page.pageCount) return null;
  if (typeof page.regionCount !== "number" || page.regionCount < 0) return null;
  if (typeof page.meanConfidence !== "number" || page.meanConfidence < 0 || page.meanConfidence > 1) return null;
  if (typeof page.path !== "string") return null;
  const boxes = Array.isArray(page.boxes) ? page.boxes : [];
  return {
    pageNumber1: page.pageNumber1,
    pageCount: page.pageCount,
    path: page.path,
    regionCount: page.regionCount,
    meanConfidence: page.meanConfidence,
    boxes: boxes.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const box = entry as Record<string, unknown>;
      const bbox = Array.isArray(box.bbox1000) ? box.bbox1000 : [];
      if (bbox.length !== 4 || bbox.some((value) => typeof value !== "number" || value < 0 || value > 1000)) return [];
      const confidence = typeof box.confidence === "number" ? box.confidence : 0;
      return [{
        bbox1000: bbox as number[],
        confidence: Math.max(0, Math.min(1, confidence)),
        text: typeof box.text === "string" ? box.text.slice(0, 400) : "",
        regionId: typeof box.regionId === "string" ? box.regionId.slice(0, 256) : "",
      }];
    }),
  };
}

/**
 * Reads an NDJSON body line by line, reporting each qualified page and returning the last line.
 *
 * The last line is the OCR result and is handed back untouched, so the same qualifier that
 * guarded the buffered response guards this one. A line that does not qualify as a page is not an
 * error -- it is simply not reported -- because the only line that decides anything is the last.
 */
export async function readOcrStream(
  body: ReadableStream<Uint8Array>,
  onPage: (page: OcrProgressPage) => Promise<void> | void,
  maxBytes = MAX_PERSISTED_OCR_BYTES,
): Promise<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let last: unknown = null;
  let receivedBytes = 0;

  const consume = async (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const page = qualifyProgressPage(parsed);
    if (page) {
      await onPage(page);
      return;
    }
    // Not a page: this is either the result or a refusal. Either way it is the answer, and the
    // last one to arrive wins.
    last = parsed;
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    receivedBytes += value.byteLength;
    if (receivedBytes > maxBytes) {
      await reader.cancel();
      throw new Error("OCR stream exceeds the result bound");
    }
    buffered += decoder.decode(value, { stream: true });
    let newline = buffered.indexOf(LINE_SEPARATOR);
    while (newline >= 0) {
      await consume(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf(LINE_SEPARATOR);
    }
  }
  buffered += decoder.decode();
  await consume(buffered);
  return last;
}

async function readBoundedOcrJson(response: Response, maxBytes = MAX_PERSISTED_OCR_BYTES): Promise<unknown> {
  if (!response.body) throw new Error("missing OCR body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel(); throw new Error("OCR response exceeds the result bound"); }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}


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
  recognitionConflict?: {
    sourceSha256: string;
    regionId: string;
    pageIndex0: number;
    bbox1000: [number, number, number, number];
    candidates: Array<{
      engineId: "general-ppocrv6" | "korean-ppocrv5";
      modelSha256: string;
      text: string;
      confidence: number;
      polygon: number[][];
    }>;
  };
};

type QualifiedOcrResult = {
  schemaVersion: typeof OCR_RESULT_SCHEMA_V2 | typeof OCR_RESULT_SCHEMA_V3;
  status: "ok";
  text: string;
  pageCount: number;
  inputSha256: string;
  regions: OcrRegion[];
  recognitionConflictCount?: number;
};

const exactKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).sort().join(",") === [...keys].sort().join(",");

function polygonBounds(points: number[][]): [number, number, number, number] {
  return [Math.min(...points.map((p) => p[0])), Math.min(...points.map((p) => p[1])),
    Math.max(...points.map((p) => p[0])), Math.max(...points.map((p) => p[1]))];
}

function polygonBoxIoU(left: number[][], right: number[][]): number {
  const a = polygonBounds(left), b = polygonBounds(right);
  const areaA = (a[2] - a[0]) * (a[3] - a[1]);
  const areaB = (b[2] - b[0]) * (b[3] - b[1]);
  if (areaA <= 0 || areaB <= 0) return 0;
  const intersection = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
    Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return intersection / (areaA + areaB - intersection);
}

export function qualifyOcrResult(
  payload: unknown, expectedInputSha256: string, location: "response" | "persisted" = "response",
  bounds: OcrBounds = STAGE_0_OCR_BOUNDS,
): QualifiedOcrResult | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const result = payload as Partial<QualifiedOcrResult>;
  const v3 = result.schemaVersion === OCR_RESULT_SCHEMA_V3;
  if (!v3 && (Object.hasOwn(payload, "recognitionConflict") || Object.hasOwn(payload, "recognitionConflicts"))) return null;
  if (v3 && !exactKeys(payload as Record<string, unknown>, [
    "schemaVersion", "status", "text", "pageCount", "inputSha256", "regions", "recognitionConflictCount",
    ...(location === "persisted" ? ["sourceImmutableKey", "readerRevision", "readerBindingSha256"] : []),
  ])) return null;
  if (
    (result.schemaVersion !== OCR_RESULT_SCHEMA_V2 && !v3) ||
    result.status !== "ok" ||
    typeof result.text !== "string" ||
    result.text.length < 1 ||
    result.text.length > bounds.textChars ||
    !Number.isInteger(result.pageCount) ||
    Number(result.pageCount) < 1 ||
    Number(result.pageCount) > bounds.pages ||
    result.inputSha256 !== expectedInputSha256 ||
    !SHA256_PATTERN.test(result.inputSha256) ||
    !Array.isArray(result.regions) ||
    result.regions.length < 1 ||
    result.regions.length > bounds.regions
  ) return null;
  if (v3 && (!Number.isInteger(result.recognitionConflictCount) ||
    Number(result.recognitionConflictCount) < 0 || Number(result.recognitionConflictCount) > 128)) return null;

  const regionIds = new Set<string>();
  const orders = new Set<number>();
  let conflictCount = 0;
  for (const region of result.regions) {
    if (!region || typeof region !== "object" || Array.isArray(region)) return null;
    if (v3 && !exactKeys(region as unknown as Record<string, unknown>, [
      "regionId", "pageIndex0", "pageNumber1", "order", "blockType", "text",
      "bbox1000", "confidence", "authority", ...(region.recognitionConflict ? ["recognitionConflict"] : []),
    ])) return null;
    if (!v3 && Object.hasOwn(region, "recognitionConflict")) return null;
    const bbox = region.bbox1000;
    if (
      typeof region.regionId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(region.regionId) ||
      regionIds.has(region.regionId) ||
      !Number.isInteger(region.pageIndex0) ||
      region.pageIndex0 < 0 ||
      region.pageIndex0 >= Number(result.pageCount) ||
      region.pageNumber1 !== region.pageIndex0 + 1 ||
      !Number.isInteger(region.order) ||
      region.order < 0 ||
      orders.has(region.order) ||
      typeof region.blockType !== "string" ||
      typeof region.text !== "string" ||
      region.text.trim().length < 1 ||
      region.text.length > 200_000 ||
      !Array.isArray(bbox) ||
      bbox.length !== 4 ||
      bbox.some((coordinate) => !Number.isInteger(coordinate) || coordinate < 0 || coordinate > 1000) ||
      bbox[0] >= bbox[2] ||
      bbox[1] >= bbox[3] ||
      typeof region.confidence !== "number" ||
      !Number.isFinite(region.confidence) ||
      region.confidence < 0 ||
      region.confidence > 1 ||
      !AUTHORITY_CLASSES.has(region.authority)
    ) return null;
    if (v3 && region.recognitionConflict !== undefined) {
      conflictCount += 1;
      if (conflictCount > 128) return null;
      const conflict = region.recognitionConflict as Record<string, unknown>;
      if (!conflict || typeof conflict !== "object" || Array.isArray(conflict) ||
        !exactKeys(conflict, ["sourceSha256", "regionId", "pageIndex0", "bbox1000", "candidates"]) ||
        conflict.sourceSha256 !== expectedInputSha256 || conflict.regionId !== region.regionId ||
        conflict.pageIndex0 !== region.pageIndex0 ||
        !Array.isArray(conflict.bbox1000) ||
        conflict.bbox1000.length !== 4 || conflict.bbox1000.some((x, i) => x !== bbox[i]) ||
        !Array.isArray(conflict.candidates) || conflict.candidates.length !== 2) return null;
      const engines = new Set<string>();
      let selectedMatches = 0;
      const texts = new Set<string>();
      const polygons: number[][][] = [];
      for (const item of conflict.candidates) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return null;
        const candidate = item as Record<string, unknown>;
        if (!exactKeys(candidate, ["engineId", "modelSha256", "text", "confidence", "polygon"]) ||
          typeof candidate.engineId !== "string" ||
          candidate.modelSha256 !== RECOGNIZER_IDENTITIES[candidate.engineId] ||
          engines.has(candidate.engineId) ||
          typeof candidate.text !== "string" || !candidate.text.trim() || candidate.text.length > 2000 ||
          typeof candidate.confidence !== "number" || !Number.isFinite(candidate.confidence) ||
          candidate.confidence < 0 || candidate.confidence > 1 ||
          !Array.isArray(candidate.polygon) || candidate.polygon.length < 3 || candidate.polygon.length > 8 ||
          candidate.polygon.some((point) => !Array.isArray(point) || point.length !== 2 ||
            point.some((n) => typeof n !== "number" || !Number.isFinite(n) || n < 0))) return null;
        engines.add(candidate.engineId);
        texts.add(candidate.text);
        polygons.push(candidate.polygon as number[][]);
        if (candidate.text === region.text && candidate.confidence === region.confidence) selectedMatches += 1;
      }
      if (engines.size !== 2 || texts.size !== 2 || selectedMatches !== 1 ||
        polygonBoxIoU(polygons[0], polygons[1]) < 0.45) return null;
    }
    regionIds.add(region.regionId);
    orders.add(region.order);
  }
  if (result.regions.some((_region, index) => !orders.has(index))) return null;
  if (v3 && conflictCount !== result.recognitionConflictCount) return null;
  if (v3 && (location === "persisted" && (
      typeof (payload as Record<string, unknown>).sourceImmutableKey !== "string" ||
      !SHA256_PATTERN.test((payload as Record<string, unknown>).readerRevision as string) ||
      !SHA256_PATTERN.test((payload as Record<string, unknown>).readerBindingSha256 as string)
    ))) return null;
  if (result.text !== result.regions.map((region) => region.text).join("\n").trim()) return null;
  return result as QualifiedOcrResult;
}

export function ocrUrlHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function isForbiddenOcrUrl(url: string): boolean {
  const host = ocrUrlHost(url);
  const haystack = `${host} ${url}`.toLowerCase();
  return PROD_MARKERS.some((marker) => haystack.includes(marker));
}

export function looksLikeFoundationOcrUrl(url: string): boolean {
  const trimmed = (url || "").trim();
  if (!trimmed || isForbiddenOcrUrl(trimmed)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const local = host === "localhost" || host === "127.0.0.1";
  if (parsed.protocol !== "https:" && !local) {
    return false;
  }
  const path = parsed.pathname.toLowerCase();
  return host.includes("ocr") || host.includes("foundation") || path.includes("/v1/ocr");
}

export function shouldDispatchOcr(url: string | undefined | null): boolean {
  return looksLikeFoundationOcrUrl((url || "").trim());
}

/*
 * Jev gate dispatch (K2 wiring, 2026-12-13). Single whole-document dispatch
 * to the RunPod reader only: the ranges path and the Mistral provider path
 * stay champion and never see gate headers. Before postToReader the worker
 * asks foundation (POST /api/internal/jev-gate/dispatch, action prepare) for
 * a signed gate context; foundation reads admission facts from its DB --
 * this worker asserts none -- and either answers champion (dispatch exactly
 * as today) or gate headers to merge into the reader request. After the
 * reader answers, complete settles from the payload gateReceipts; when the
 * dispatch never reached the reader, release frees the reserve.
 *
 * Env unset/short/invalid, identity unparseable, prepare refused, or any
 * failure at any step = champion: no gate headers, and when the env is
 * unset not even a prepare call, so the champion request is byte-identical.
 * Complete/release are best-effort and never fail the OCR result.
 */
const JEV_GATE_CONTEXT_HEADER = "x-tavonel-ocr-gate-context";
const JEV_GATE_SIGNATURE_HEADER = "x-tavonel-ocr-gate-signature";
const JEV_GATE_TIMEOUT_MS = 10_000;
const WORKSPACE_KEY_PATTERN = /^pilot-[A-Za-z0-9]{1,16}$/;
const CAP_RESERVATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

type JevGateSession = {
  workspaceKey: string;
  documentId: string;
  inputSha256: string;
  capReservationId: string;
  reservedMicro: number;
  headers: Record<string, string>;
};

function jevGateEndpoint(env: OcrDispatchEnv): { url: string; secret: string } | null {
  const url = (env.FOUNDATION_JEV_GATE_URL || "").trim();
  const secret = (env.FOUNDATION_JEV_GATE_HMAC || "").trim();
  if (!url || !hmacSecretIsConfigured(secret)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !local) return null;
  return { url, secret };
}

/** immutable/<workspace>/<workspace>/<document>/<version>/sanitized.pdf */
function immutableIdentity(
  immutablePdfKey: string,
): { workspaceKey: string; documentId: string } | null {
  const parts = immutablePdfKey.split("/");
  if (parts.length !== 6 || parts[0] !== "immutable" || parts[5] !== "sanitized.pdf"
      || parts[1] !== parts[2] || !WORKSPACE_KEY_PATTERN.test(parts[1])
      || !parts[3] || parts[3].length > 200) {
    return null;
  }
  return { workspaceKey: parts[1], documentId: parts[3] };
}

async function callJevGate(
  env: OcrDispatchEnv,
  fetcher: typeof fetch,
  now: () => Date,
  body: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const raw = await callJevGateRaw(env, fetcher, now, body);
  return raw && raw.ok ? raw.answer : null;
}

/** Same call, but the HTTP status and the (possibly absent) JSON body are kept: the chunk guard needs them. null = no answer at all. */
async function callJevGateRaw(
  env: OcrDispatchEnv,
  fetcher: typeof fetch,
  now: () => Date,
  body: Record<string, unknown>,
): Promise<{ status: number; ok: boolean; answer: Record<string, unknown> | null } | null> {
  const endpoint = jevGateEndpoint(env);
  if (!endpoint) return null;
  try {
    const bodyText = JSON.stringify(body);
    const timestamp = now().toISOString();
    const bodySha256 = await sha256Hex(new TextEncoder().encode(bodyText));
    const signature = await jevGateRequestSignature(endpoint.secret, timestamp, bodySha256);
    // Called unbound, as postToReader calls its fetcher.
    const response = await fetcher(endpoint.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tavonel-jev-gate-timestamp": timestamp,
        "x-tavonel-jev-gate-signature": signature,
      },
      body: bodyText,
      signal: AbortSignal.timeout(JEV_GATE_TIMEOUT_MS),
    });
    const action = typeof body.action === "string" ? body.action : "unknown";
    if (!response.ok) {
      ocrLog({ log: "jev_gate_call", action, status: response.status, ok: false });
      let failed: unknown = null;
      try { failed = await response.json(); } catch { /* no JSON body */ }
      return { status: response.status, ok: false, answer: failed && typeof failed === "object" && !Array.isArray(failed) ? failed as Record<string, unknown> : null };
    }
    // A body-read failure (timeout/abort) is still a transport failure and propagates to the
    // outer catch (null); an HTTP answer whose body is not JSON stays an answer, with no object.
    const responseText = await response.text();
    let payload: unknown = null;
    try {
      payload = responseText ? JSON.parse(responseText) as unknown : null;
    } catch {
      payload = null;
    }
    const answer = payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : null;
    // Diagnostics only (2026-12-14, zero-receipts leg): the HTTP status and the counts/codes the control plane answered, never a body.
    const field = (key: string) => {
      const value = answer?.[key];
      return typeof value === "number" || typeof value === "boolean" || (typeof value === "string" && value.length <= 48) ? value : undefined;
    };
    ocrLog({ log: "jev_gate_call", action, status: response.status, ok: true, code: field("code"), receiptsRecorded: field("receiptsRecorded"), receiptsRefused: field("receiptsRefused"), ...(answer && Object.hasOwn(answer, "chunkCode") ? { chunkCode: field("chunkCode") ?? null } : {}) });
    return { status: response.status, ok: true, answer };
  } catch {
    return null;
  }
}

async function prepareJevGate(
  env: OcrDispatchEnv,
  fetcher: typeof fetch,
  now: () => Date,
  input: {
    workspaceKey: string;
    documentId: string;
    inputSha256: string;
    timestamp: string;
    requestId: string;
    /** Set only where the reader's answer becomes ocr.json: lets foundation sign an "active" context. */
    applyRouting?: true;
  },
): Promise<JevGateSession | null> {
  const payload = await callJevGate(env, fetcher, now, { action: "prepare", ...input });
  if (!payload || payload.kind !== "gate") return null;
  const headers = payload.headers;
  const capReservationId = payload.capReservationId;
  const reservedMicro = payload.reservedMicro;
  const valid = headers && typeof headers === "object" && !Array.isArray(headers)
    && Object.keys(headers).sort().join(",")
      === [JEV_GATE_CONTEXT_HEADER, JEV_GATE_SIGNATURE_HEADER].sort().join(",")
    && typeof (headers as Record<string, unknown>)[JEV_GATE_CONTEXT_HEADER] === "string"
    && typeof (headers as Record<string, unknown>)[JEV_GATE_SIGNATURE_HEADER] === "string"
    && ((headers as Record<string, string>)[JEV_GATE_CONTEXT_HEADER]).length <= 4096
    && ((headers as Record<string, string>)[JEV_GATE_SIGNATURE_HEADER]).length <= 4096
    && typeof capReservationId === "string"
    && CAP_RESERVATION_ID_PATTERN.test(capReservationId)
    && Number.isSafeInteger(reservedMicro) && (reservedMicro as number) >= 0;
  if (!valid) {
    // A reservation may exist behind a malformed answer: free it, then
    // dispatch champion. Headers we cannot validate never reach the reader.
    if (typeof capReservationId === "string" && CAP_RESERVATION_ID_PATTERN.test(capReservationId)) {
      await callJevGate(env, fetcher, now, {
        action: "release",
        workspaceKey: input.workspaceKey,
        documentId: input.documentId,
        inputSha256: input.inputSha256,
      });
    }
    return null;
  }
  return {
    workspaceKey: input.workspaceKey,
    documentId: input.documentId,
    inputSha256: input.inputSha256,
    capReservationId: capReservationId as string,
    reservedMicro: reservedMicro as number,
    headers: headers as Record<string, string>,
  };
}

/**
 * Why a complete was not accepted and what to do about its reservation, from what the control plane (PR #437,
 * jev-gate-dispatch-handler.ts complete) is known to have done:
 *  - "none":    the full reserve is already settled (200 with a chunkCode, 422, 400 WITH chunkCode, an unsupported old Foundation):
 *               release would only be a CAP_STATE no-op, so nothing is sent.
 *  - "release": the complete was refused BEFORE any settle (400 IDENTITY_INVALID / COMPLETE_INVALID, other 4xx, or no answer at
 *               all on the single path): the reserve is still open and release frees it.
 *  - "settle":  the reader ALREADY RAN (spend happened) and the complete did not land (503 after its one retry, other 5xx, no
 *               answer): release would erase that spend from the cap sum, so the full reserve is settled instead, see
 *               settleFullJevGate.
 *  - "hold":    the control plane answered HTTP 200 but NOT `ok: true` (explicit `ok: false`, or a 200 body we cannot parse /
 *               that lacks a boolean `ok`). The endpoint was reached but settlement is not proven and spend may have occurred,
 *               so release would erase it: leave the reserve open fail-closed for the control plane / expire sweep, and log.
 */
export type JevCompleteAck = { ok: true; /** Single dispatch: receipts the control plane says it stored. */ recorded?: number } | { ok: false; reason: string; then: "none" | "release" | "settle" | "hold" };
/** One retry of a retryable 503 (the control plane makes it non-settling), then it is a failure. */
export const JEV_COMPLETE_RETRY_DELAY_MS = 2_000;

/**
 * Settle a reservation in full, with no receipts and no chunk: the same `complete` body the single path sends when the reader ran
 * but gave no usable answer ({action, workspaceKey, documentId, inputSha256, capReservationId, reservedMicro}, no `gateReceipts`,
 * no `chunk`). The control plane then takes parseGateReceipts(undefined) = null, so the amount is the whole reserve and no receipt
 * rows are written; with no `chunk` it also never reads the chunk store, which is what a 503 was about. If the reservation was
 * settled already, the same amount is a REPLAY and a different one is refused, both harmless. Best-effort: when this fails the
 * reservation stays open and the expire sweep owns it.
 */
async function settleFullJevGate(env: OcrDispatchEnv, fetcher: typeof fetch, now: () => Date, session: JevGateSession): Promise<void> {
  await completeJevGate(env, fetcher, now, session, undefined);
}

/** The two optional fields of a `complete` body that carry the reader's Decision Gateway run (JEVRESP). */
export type JevGatewayExtra = { gatewayMode?: string; gatewaySummary?: Record<string, unknown> };

const JEV_GATEWAY_SUMMARY_SCHEMA = "tavonel.jev_gateway_run_summary.v1";
/** Exact key sets of the reader's jev_gateway_run_summary.v1 (workers/foundation-ocr-gpu/jev_pageflags_gateway.py summary()). */
export const JEV_GATEWAY_SUMMARY_KEYS = [
  "capReservationCoversExtraCalls", "capReservationId", "core8", "extraCalls", "extraInputTokens", "extraSpendMicroUsd",
  "extraSpendUnknownRows", "gatewayRows", "placement", "refusedBatches", "schemaVersion", "settleFailures",
] as const;
export const JEV_GATEWAY_CORE8_KEYS = ["providerCalls", "scoredPages", "spendMicroUsd"] as const;
const JEV_GATEWAY_MODES: ReadonlySet<string> = new Set(["DISABLED", "SHADOW"]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]) => {
  const own = Object.keys(value).sort();
  return own.length === keys.length && own.every((key, index) => key === keys[index]);
};
const isCounter = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Shape check only (exact keys, value classes); the control plane owns every bound and cross-check. */
function wellFormedGatewaySummary(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value) || !hasExactKeys(value, JEV_GATEWAY_SUMMARY_KEYS)) return false;
  const core8 = value.core8;
  return value.schemaVersion === JEV_GATEWAY_SUMMARY_SCHEMA && value.placement === "PAGEFLAGS-12"
    && typeof value.capReservationId === "string" && value.capReservationId.length >= 1 && value.capReservationId.length <= 128
    && typeof value.capReservationCoversExtraCalls === "boolean"
    && ["extraCalls", "extraInputTokens", "extraSpendMicroUsd", "extraSpendUnknownRows", "gatewayRows", "refusedBatches", "settleFailures"]
      .every((key) => isCounter(value[key]))
    && isPlainRecord(core8) && hasExactKeys(core8, JEV_GATEWAY_CORE8_KEYS) && Object.values(core8).every(isCounter);
}

/**
 * What to forward from a reader answer's `gatewayMode` / `gatewaySummary` (the answer itself is lifted by the caller, so the
 * OCR result still qualifies exact-key). Switch off: nothing, ever (lenient: unknown extra fields are ignored). Switch on: a mode
 * outside DISABLED/SHADOW is dropped; a summary that fails the shape check is NOT forwarded, so under SHADOW the control plane
 * refuses with GATEWAY_SUMMARY_MISSING and books the full reserve (fail closed, never a guessed number). Counters-only log.
 */
export function jevGatewayExtra(answer: Record<string, unknown>, env: OcrDispatchEnv): JevGatewayExtra | undefined {
  const present = Object.hasOwn(answer, "gatewayMode") || Object.hasOwn(answer, "gatewaySummary");
  if (!present) return undefined;
  if (env.TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED !== "true") {
    ocrLog({ log: "jev_gateway_summary", outcome: "dropped_switch_off" });
    return undefined;
  }
  const mode = typeof answer.gatewayMode === "string" && JEV_GATEWAY_MODES.has(answer.gatewayMode) ? answer.gatewayMode : undefined;
  const summaryPresent = Object.hasOwn(answer, "gatewaySummary");
  const summary = wellFormedGatewaySummary(answer.gatewaySummary) ? answer.gatewaySummary : undefined;
  ocrLog({ log: "jev_gateway_summary", outcome: summary ? "forwarded" : summaryPresent ? "invalid_not_forwarded" : "no_summary", mode: mode ?? null });
  if (!mode && !summary) return undefined;
  return { ...(mode ? { gatewayMode: mode } : {}), ...(summary ? { gatewaySummary: summary } : {}) };
}

async function completeJevGate(
  env: OcrDispatchEnv,
  fetcher: typeof fetch,
  now: () => Date,
  session: JevGateSession,
  gateReceipts: unknown,
  chunk?: JevChunkMeta,
  sleep?: (ms: number) => Promise<void>,
  gateway?: JevGatewayExtra,
): Promise<JevCompleteAck> {
  const body = {
    action: "complete",
    workspaceKey: session.workspaceKey,
    documentId: session.documentId,
    inputSha256: session.inputSha256,
    capReservationId: session.capReservationId,
    reservedMicro: session.reservedMicro,
    ...(gateReceipts !== undefined ? { gateReceipts } : {}),
    ...(chunk ? { chunk } : {}),
    ...(gateway ?? {}),
  };
  if (!chunk) {
    // Single dispatch: no answer at all (transport failure/timeout/throw) or a non-200 answer is
    // unacknowledged, so the caller releases the reserve whole. An HTTP 200 that is not
    // `ok: true` is an explicit answer from the control plane: spend may have occurred and the
    // settlement is not proven, so hold the reserve fail-closed instead of releasing it.
    const raw = await callJevGateRaw(env, fetcher, now, body);
    if (!raw) return { ok: false, reason: "complete_unreachable", then: "release" };
    if (raw.status === 200) {
      if (raw.answer?.ok === true) return { ok: true, ...(raw.answer.receiptsRefused !== true && typeof raw.answer.receiptsRecorded === "number" ? { recorded: raw.answer.receiptsRecorded } : {}) };
      const reason = raw.answer && typeof raw.answer.ok === "boolean"
        ? "complete_not_ok" : "complete_200_malformed";
      ocrLog({ log: "jev_gate", outcome: "complete_hold", reason, status: raw.status,
        inputSha256: digestPrefix(session.inputSha256) });
      return { ok: false, reason, then: "hold" };
    }
    return { ok: false, reason: `complete_http_${raw.status}`, then: "release" };
  }
  const expectedReceipts = Array.isArray(gateReceipts) ? gateReceipts.length : null;
  // Sender guard (PR #437 review D1): a Foundation that predates chunk acceptance answers 200 and silently ignores `chunk`.
  // The new control plane always answers with `chunkCode` (null on success), so its absence is "unsupported", not success.
  for (let attempt = 0; ; attempt += 1) {
    const raw = await callJevGateRaw(env, fetcher, now, body);
    if (!raw) return { ok: false, reason: "complete_unreachable", then: "settle" };
    if (raw.status === 200) {
      if (!raw.answer || !Object.hasOwn(raw.answer, "chunkCode")) return { ok: false, reason: "chunk_unsupported_by_control_plane", then: "none" };
      const code = raw.answer.chunkCode;
      if (code !== null) return { ok: false, reason: `chunk_code_${typeof code === "string" ? code.slice(0, 48) : "invalid"}`, then: "none" };
      // A chunk whose receipts the control plane refused or stored fewer of than were sent is not a completed chunk.
      if (raw.answer.ok === false) return { ok: false, reason: "complete_not_ok", then: "none" };
      const recorded = raw.answer.receiptsRecorded;
      if ((gateReceipts !== undefined && raw.answer.receiptsRefused === true) || (expectedReceipts !== null && typeof recorded === "number" && recorded < expectedReceipts)) {
        return { ok: false, reason: "receipts_refused", then: "none" };
      }
      return { ok: true };
    }
    if (raw.status === 503 && attempt === 0) {
      await (sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(JEV_COMPLETE_RETRY_DELAY_MS);
      continue;
    }
    const chunkCode = raw.answer && typeof raw.answer.chunkCode === "string" ? raw.answer.chunkCode.slice(0, 48) : null;
    // 422 is final: the control plane rejected this chunk and has settled the full reserve.
    if (raw.status === 422) return { ok: false, reason: "complete_422", then: "none" };
    // 400 WITH a chunkCode is the chunk refusal (CHUNK_INVALID / CHUNK_SHA_MISMATCH), settled in full. 400 without one
    // (IDENTITY_INVALID, COMPLETE_INVALID) is refused before any settle: a bad request from this sender, release applies.
    if (raw.status === 400) return chunkCode ? { ok: false, reason: `chunk_code_${chunkCode}`, then: "none" } : { ok: false, reason: "complete_400_sender_bug", then: "release" };
    // 5xx (503 after its retry included): the reader already ran, settle the reserve in full rather than erase it.
    if (raw.status >= 500) return { ok: false, reason: `complete_http_${raw.status}`, then: "settle" };
    return { ok: false, reason: `complete_http_${raw.status}`, then: "release" };
  }
}

async function releaseJevGate(
  env: OcrDispatchEnv,
  fetcher: typeof fetch,
  now: () => Date,
  session: JevGateSession,
): Promise<void> {
  await callJevGate(env, fetcher, now, {
    action: "release",
    workspaceKey: session.workspaceKey,
    documentId: session.documentId,
    inputSha256: session.inputSha256,
  });
}

export async function dispatchOcrAfterSanitize(
  env: OcrDispatchEnv,
  immutablePdfKey: string,
  fetcher: typeof fetch = fetch,
  now: () => Date = () => new Date(),
  newRequestId: () => string = () => crypto.randomUUID(),
  timeoutMs = OCR_REQUEST_TIMEOUT_MS,
  /** Digest of the original source; only with it can the Mistral path serve pages from text-layer.json. */
  sourceSha256?: string,
  /** Why text-layer.json could not be fetched, for the route receipt. */
  textLayerFailure: string | null = null,
): Promise<OcrDispatchResult> {
  const provider = ocrReaderProvider(env);
  const url = (env.FOUNDATION_OCR_URL || "").trim();
  // The prod-bucket refusal holds for every reader: this worker never writes a prod bucket.
  if ((env.FOUNDATION_R2_BUCKET || "").includes("tavonel-prod")) {
    return { status: "skipped", reason: "OCR bucket is not a Foundation target", computeCredits: 0 };
  }
  if (provider === "mistral") {
    // The Mistral reader needs a key and no URL; the RunPod URL, RunPod HMAC and completed-read
    // binding are attributes of the other reader and are neither read nor sent on this path.
    if (!(env.MISTRAL_API_KEY || "").trim()) {
      throw new OcrEvidenceRetryableError("TAVONEL_OCR_PROVIDER=mistral requires MISTRAL_API_KEY");
    }
    if (env.FOUNDATION_COMPLETED_READ_ENABLED === "true") {
      throw new OcrEvidenceRetryableError("completed-read reader binding cannot attest a Mistral answer");
    }
    if (env.FOUNDATION_OCR_CONFLICT_V3_REQUIRED === "true") {
      throw new OcrEvidenceRetryableError("v3 recognition conflicts are not produced by the Mistral reader");
    }
  } else {
    if (!url) {
      return { status: "skipped", reason: "FOUNDATION_OCR_URL is unset", computeCredits: 0 };
    }
    if (isForbiddenOcrUrl(url)) {
      return { status: "skipped", reason: "OCR URL is not a Foundation target", computeCredits: 0 };
    }
    if (!looksLikeFoundationOcrUrl(url)) {
      return { status: "skipped", reason: "OCR URL is not a Foundation target", computeCredits: 0 };
    }
  }
  // Planned only when the reader is actually asked, from the bytes it would be sent.
  let routePlan: OcrRoutePlan | null = null;
  let fullOcrReason: string | null = null;
  const route = sourceSha256 && jevOcrSkipEnabled(env)
    ? async (pdfBytes: Uint8Array) => (routePlan = await loadOcrRoutePlan({
      bucket: env.FOUNDATION_QUARANTINE, immutablePdfKey, inputSha256: await sha256DigestHeader(pdfBytes as Uint8Array<ArrayBuffer>),
      sourceSha256, pdf: pdfBytes, onFullOcr: (reason) => { fullOcrReason = reason; },
    }))
    : undefined;
  const recordRoute = async (result: OcrDispatchResult) => {
    if (result.status !== "written") return result;
    if (routePlan) {
      await recordOcrRoute(env.FOUNDATION_QUARANTINE, immutablePdfKey, routePlan, result.outputSha256);
    } else if (fullOcrReason && sourceSha256) {
      await recordOcrRouteFallback(env.FOUNDATION_QUARANTINE, immutablePdfKey, {
        inputSha256: result.inputSha256 ?? null, sourceSha256, reason: fullOcrReason, textLayerFailure,
      }, result.outputSha256);
    }
    return result;
  };
  const transport = provider === "mistral" ? createMistralOcrTransport(env, fetcher, route) : fetcher;
  const rangeSize = ocrPageRangeSize(env);
  const bounds = ocrBounds(env);

  const ocrKey = ocrSiblingKey(immutablePdfKey);
  let existingOcr: Awaited<ReturnType<OcrR2Bucket["get"]>>;
  let pdf: Awaited<ReturnType<OcrR2Bucket["get"]>>;
  try {
    existingOcr = await env.FOUNDATION_QUARANTINE.get(ocrKey);
    pdf = await env.FOUNDATION_QUARANTINE.get(immutablePdfKey);
  } catch {
    throw new OcrEvidenceRetryableError("OCR source or existence lookup cannot be read; retry required");
  }
  if (!pdf) {
    return { status: "failed", key: ocrKey, reasonCode: "OCR_SOURCE_MISSING", reason: "immutable PDF is not readable for OCR", computeCredits: 0 };
  }

  let bytes: ArrayBuffer | null;
  try {
    bytes = await pdf.arrayBuffer();
  } catch {
    throw new OcrEvidenceRetryableError("OCR source body cannot be read; retry required");
  }
  if (bytes.byteLength < 1) {
    return { status: "failed", key: ocrKey, reasonCode: "OCR_SOURCE_EMPTY", reason: "immutable PDF is empty", computeCredits: 0 };
  }

  const inputSha256 = await sha256DigestHeader(bytes);
  // One copy into a Blob, sent as is by every range request (postToReader used to copy the ArrayBuffer into a
  // new Blob per request); the ArrayBuffer is released here so a 44 MiB PDF is held once, not twice.
  const pdfBlob = new Blob([bytes], { type: "application/pdf" });
  bytes = null;
  let rangeReadOnly = false;
  if (existingOcr) {
    const persisted = await inspectPersistedOcr(env, immutablePdfKey, inputSha256, "exists");
    if (rangeSize === null || persisted.status !== "failed") return persisted;
    // A document longer than one reader answer fails the whole-document check by its page count
    // alone. It is proven against its stored ranges instead, without asking the reader again.
    rangeReadOnly = true;
  }
  const binding = env.FOUNDATION_COMPLETED_READ_ENABLED === "true"
    ? parseReaderBinding(env.FOUNDATION_COMPLETED_READ_BINDING, url) : null;
  if (env.FOUNDATION_OCR_CONFLICT_V3_REQUIRED === "true" && !binding) {
    throw new OcrEvidenceRetryableError("v3 OCR requires a qualified completed-read binding");
  }
  if (env.FOUNDATION_COMPLETED_READ_ENABLED === "true" && !binding) {
    throw new OcrEvidenceRetryableError("qualified immutable OCR reader binding is missing");
  }
  const reader: ReaderPost = { env, url, ocrKey, bytes: pdfBlob, inputSha256, binding, fetcher: transport, now, newRequestId, timeoutMs };
  // The worker learns the page count only from the reader's first answer, never before it asks.
  ocrLog({ log: "ocr_dispatch", provider, mode: rangeSize === null ? "single" : "ranges", rangeSize, pageCountKnown: false,
    readOnly: rangeReadOnly, inputSha256: digestPrefix(inputSha256), bytes: pdfBlob.size });
  if (rangeSize !== null) {
    return recordRoute(await dispatchOcrRanges({ ...reader, immutablePdfKey, size: rangeSize, readOnly: rangeReadOnly,
      provenance: binding ? { readerRevision: binding.readerRevision, readerBindingSha256: await readerBindingSha256(binding) } : {} }));
  }
  // Jev gate, single dispatch to the RunPod reader only. The ranges path
  // returned above and the Mistral provider never reaches here with a gate:
  // its transport must not see gate headers. The binding timestamp/requestId
  // are allocated before prepare because the gate context signature binds
  // them; unconfigured, postToReader allocates exactly as today.
  let gate: JevGateSession | null = null;
  const gateIdentity = provider !== "mistral" && jevGateEndpoint(env)
    ? immutableIdentity(immutablePdfKey)
    : null;
  const ocrHmac = (env.TAVONEL_OCR_HMAC || env.TAVONEL_CDR_HMAC || "").trim();
  if (gateIdentity && hmacSecretIsConfigured(ocrHmac)) {
    const timestamp = now().toISOString();
    const gateRequestId = newRequestId();
    if (REQUEST_ID_PATTERN.test(gateRequestId)) {
      reader.timestamp = timestamp;
      reader.requestId = gateRequestId;
      gate = await prepareJevGate(env, fetcher, now, {
        ...gateIdentity, inputSha256, timestamp, requestId: gateRequestId, applyRouting: true,
      });
      if (gate) reader.extraHeaders = gate.headers;
      ocrLog({ log: "jev_gate", outcome: gate ? "admitted" : "champion",
        inputSha256: digestPrefix(inputSha256) });
    }
  }
  let gateReceipts: unknown;
  let gatewayExtra: JevGatewayExtra | undefined;
  // One close per admitted gate: complete (then release only if complete was not
  // acknowledged by the control plane; an HTTP 200 without ok:true is held
  // fail-closed), or release alone. A second call is a no-op: never twice, never zero.
  let gateClosed = false;
  const closeGate = async (mode: "complete" | "release") => {
    const session = gate;
    if (!session || gateClosed) return;
    gateClosed = true;
    if (mode === "release") {
      await releaseJevGate(env, fetcher, now, session);
      return;
    }
    let ack: JevCompleteAck;
    try {
      ack = await completeJevGate(env, fetcher, now, session, gateReceipts, undefined, undefined, gatewayExtra);
    } catch {
      ack = { ok: false, reason: "complete_threw", then: "release" };
    }
    // "hold" (HTTP 200 without ok:true): fail-closed; completeJevGate logged it and
    // the reserve is left open for the control plane / expire sweep, never released.
    if (!ack.ok && ack.then === "release") await releaseJevGate(env, fetcher, now, session);
  };
  const finishGate = () => closeGate("complete");
  // Ask for the per-page view. A worker that does not implement it ignores this and answers
  // with JSON exactly as before, which is why there is no capability check here.
  let posted: Awaited<ReturnType<typeof postToReader>>;
  try {
    posted = await postToReader(reader, `${NDJSON_MEDIA_TYPE}, application/json`);
  } catch (error) {
    await closeGate("release");
    throw error;
  }
  if ("failed" in posted) {
    // No reach (transport/throw) releases the reserve; an HTTP answer means the
    // reader ran, so complete settles (full reserve without receipts).
    await closeGate(posted.failed.reasonCode === "OCR_TIMEOUT_OR_NETWORK" ? "release" : "complete");
    return posted.failed;
  }
  const { response, requestId } = posted;

  /*
   * Two ways to read the same answer.
   *
   * A streamed response is read line by line so the reading can be watched while it happens; a
   * buffered one is read as it always was. Both end at `qualifyOcrResult` with the same object,
   * because the worker builds the last line of the stream and the body of the JSON response from
   * one function. Nothing below this point knows or cares which path was taken.
   */
  const progressKey = ocrProgressSiblingKey(immutablePdfKey);
  let payload: unknown;
  const streamed = (response.headers.get("content-type") || "").toLowerCase().includes(NDJSON_MEDIA_TYPE);
  if (streamed && response.body) {
    const progress: OcrProgressDocument = {
      schemaVersion: OCR_PROGRESS_SCHEMA,
      sourceImmutableKey: immutablePdfKey,
      inputSha256,
      state: "reading",
      pagesRead: 0,
      pageCount: null,
      regionsFound: 0,
      pages: [],
    };
    const writeProgress = async () => {
      try {
        await env.FOUNDATION_QUARANTINE.put(progressKey, new TextEncoder().encode(JSON.stringify(progress)), {
          httpMetadata: { contentType: "application/json" },
          customMetadata: { stage: "ocr-progress" },
        });
      } catch {
        // A progress write is a convenience. Losing one must never cost the read.
      }
    };
    try {
      payload = await readOcrStream(response.body, async (page) => {
        progress.pagesRead = Math.max(progress.pagesRead, page.pageNumber1);
        progress.pageCount = page.pageCount;
        progress.regionsFound += page.regionCount;
        progress.pages = [...progress.pages, page].slice(-PROGRESS_PAGE_WINDOW);
        await writeProgress();
      }, bounds.persistedBytes);
    } catch {
      await finishGate();
      return { status: "failed", key: ocrKey, reasonCode: "OCR_TIMEOUT_OR_NETWORK", reason: "OCR stream ended before a result", requestId, inputSha256, computeCredits: 0 };
    }
    progress.state = "read";
    await writeProgress();
  } else {
    try {
      payload = await readBoundedOcrJson(response, bounds.persistedBytes);
    } catch {
      await finishGate();
      return { status: "failed", key: ocrKey, reasonCode: "OCR_RESPONSE_NOT_JSON", reason: "OCR response is not JSON", requestId, inputSha256, computeCredits: 2 };
    }
  }
  if (gate && payload && typeof payload === "object" && !Array.isArray(payload)
      && Object.hasOwn(payload, "gateReceipts")) {
    // Receipts are control-plane evidence, not part of the OCR result: lift
    // them out before qualification (a v3 answer is exact-key) and settle.
    gateReceipts = (payload as Record<string, unknown>).gateReceipts;
    gatewayExtra = jevGatewayExtra(payload as Record<string, unknown>, env);
    const { gateReceipts: _lifted, gatewayMode: _mode, gatewaySummary: _summary, ...rest } = payload as Record<string, unknown>;
    payload = rest;
  }
  // A gate-skipped (partial) read is never complete customer evidence; a v2 answer is not exact-key checked.
  if (payload && typeof payload === "object" && !Array.isArray(payload)
      && (Object.hasOwn(payload, "gatePartial") || Object.hasOwn(payload, "gateSkippedPages"))) {
    await finishGate();
    return { status: "failed", key: ocrKey, reasonCode: "OCR_RESPONSE_INVALID", reason: "OCR response is a partial gate read", requestId, inputSha256, computeCredits: 2 };
  }
  const qualified = qualifyOcrResult(payload, inputSha256, "response", bounds);
  if (!qualified) {
    await finishGate();
    return { status: "failed", key: ocrKey, reasonCode: "OCR_RESPONSE_INVALID", reason: "OCR response contract is invalid", requestId, inputSha256, computeCredits: 2 };
  }
  try {
    await assertReaderAnswer(env, payload, qualified.schemaVersion, binding);
  } catch (error) {
    await finishGate();
    throw error;
  }

  const persistedBytes = await persistedOcrBody(qualified, immutablePdfKey, binding);
  if (persistedBytes.byteLength > bounds.persistedBytes) {
    await finishGate();
    return { status: "failed", key: ocrKey, reasonCode: "OCR_RESPONSE_INVALID", computeCredits: 2 };
  }
  let result: OcrDispatchResult;
  try {
    result = await putOcrJsonCreateOnce(env, ocrKey, persistedBytes, { requestId, inputSha256 },
      (status) => inspectPersistedOcr(env, immutablePdfKey, inputSha256, status));
  } catch (error) {
    await closeGate("release");
    throw error;
  }
  await finishGate();
  return recordRoute(result);
}

/*
 * Jev shadow leg (prep, 2026-12-14). An ADDITIONAL RunPod single dispatch that runs after the
 * champion has durably written ocr.json, for a worker whose champion is Mistral. The in-line gate in
 * dispatchOcrAfterSanitize can never fire there (provider is mistral, and ranges are on), so this
 * leg asks the same foundation control plane (allowlist row, mode, daily cap ledger) and, only if
 * it answers with a gate context, posts the sanitized PDF whole to the RunPod reader with the gate
 * headers. The reader's OCR answer is DISCARDED: nothing is written to R2, ocr.json and its
 * siblings are never touched, only gateReceipts are lifted and settled with the control plane.
 *
 * Off (no network call, no R2 read) unless: provider is mistral, FOUNDATION_JEV_GATE_URL and
 * FOUNDATION_JEV_GATE_HMAC are valid, the key is a pilot-* immutable key, the RunPod URL is a
 * Foundation target and the OCR HMAC is configured. Prepare refused / failed = champion only.
 * Never throws: the champion result is already durable and this must not cost its delivery.
 *
 * It runs AFTER the champion's settlement and ACK (index.ts handleQueue, via ctx.waitUntil), so a
 * slow or dead leg can neither delay a customer's settlement nor trigger a redelivery. The caller
 * passes the wall time still left in the invocation; the leg's request ceiling is derived from it
 * (jevShadowLegTimeoutMs) and a leg that cannot fit is "skipped" before anything is read or reserved.
 * ponytail: whether waitUntil work shares the 15-minute consumer wall is not verified, so the
 * budget assumes it does (the safe direction).
 *
 * remainingWallMs = CONSUMER_WALL_MS - (time since handleQueue began), measured by the caller on
 * the same clock; a leg never gets a fresh wall. CONSUMER_WALL_MS is an ASSUMPTION: 15 minutes is
 * only stated in a wrangler.jsonc comment and in index.ts; wrangler configures no value. Less than
 * margin + one ordinary OCR request left means the leg is skipped, so fetch is never given a zero
 * or negative timeout.
 *
 * ACCEPTED SHADOW-ONLY LOSS MODE (Pungsol 2026-12-14): after the ACK nothing redelivers. If the
 * invocation dies mid-leg, or the leg is abandoned at its ceiling, the Jev result is lost, the
 * reservation is swept by jev_gate_expire (TTL 900 s), and the RunPod reader may still finish a
 * request the ledger has already released or expired (spend incurred, ledger not charged). That is
 * a measurement loss on a shadow path, never a customer-path failure: the champion's ocr.json,
 * settlement and ACK are already durable before the leg starts.
 *
 * Memory (a model, NOT measured; how workerd copies a Blob into FormData and when V8 collects are assumptions): the leg re-reads the
 * immutable PDF (<= JEV_SHADOW_MAX_PDF_BYTES = S; larger goes to the chunked path below, whose peak is 3C), copies it ONCE into a Blob and sends (and retries) from that Blob.
 * Request phase: Blob S + serialized body S = 2S (62 MiB at S = 31 MiB) once the ArrayBuffer is collected, but nothing forces a
 * collection, so the worst case is 3S (93 MiB at S = 31 MiB) of the 128 MiB isolate, before the JS heap and the bundle. Answer phase:
 * Blob S + up to min(ocrBounds().persistedBytes, JEV_SHADOW_MAX_RESPONSE_BYTES) = 12 MiB raw, plus the string/JSON.parse expansion
 * (unmeasured). The leg does not overlap the champion's buffers of the SAME invocation, but the isolate is shared (wrangler.jsonc
 * max_concurrency 3), so another invocation's buffers (a champion holds up to 18-45 MiB) add to this. Margin unproven: canary one
 * large document with wrangler tail for exceededMemory before relying on it.
 */
/** The consumer invocation's wall time (wrangler.jsonc comment; there is no configured value). */
export const CONSUMER_WALL_MS = 900_000;
/** Held back from the wall: gate prepare + complete/release (2 x JEV_GATE_TIMEOUT_MS) and the R2 read. */
export const JEV_SHADOW_WALL_MARGIN_MS = 60_000;
/** Provisional ceiling on one leg request; the wall, not this, is the usual bound. Pungsol-approved formula, 2026-12-14. */
export const JEV_SHADOW_MAX_TIMEOUT_MS = 600_000;
/** A leg given less than one ordinary OCR request is not dispatched at all. */
export const JEV_SHADOW_MIN_TIMEOUT_MS = OCR_REQUEST_TIMEOUT_MS;
/** The leg holds 2x the PDF (3x worst case, see Memory above) plus the answer in a 128 MiB isolate shared with customer work: a larger PDF is skipped, a larger answer is a failed read. */
/* 31 MiB (was 24), and it STAYS 31 MiB although the CDR response budget is now 44 MiB (streamed): the RunPod load-balancer
   payload cap is 30 MB for request plus response (a platform cap, not ours to raise), so a 31-44 MiB sanitized PDF can never be
   sent to the Jev reader in ONE request. Since 2026-12-15 such a PDF is not skipped: it is sent in page-range chunks of at most
   JEV_SHADOW_CHUNK_BYTES (see dispatchJevShadowLeg / runChunkedJevLeg); only a structure the slicer refuses is skipped, shadow-only,
   and the customer path (champion read) is unaffected.
   Before the streamed response this was the CDR output budget (31 MiB = Cloud Run's 32 MiB cap less 1 MiB).
   The five target documents are predicted at 25.3-29.7 MB. The GPU reader must take the PDF too: its input bound is
   TAVONEL_OCR_MAX_INPUT_BYTES (default 18 MiB at stage 0, 45 MiB at stage 1: workers/foundation-ocr-gpu/app.py), and a PDF over it gets a 4xx.
   Measured sanitized sizes of the pilot scans (2026-12-14): 6.5 MB (8 pages), 9.3 MB (7 pages), 23.3 MB (36 pages, cand-052: skipped at 18 MiB, byteSize 23255675). */
export const JEV_SHADOW_MAX_PDF_BYTES = 31 * 1024 * 1024;
export const JEV_SHADOW_MAX_RESPONSE_BYTES = 12 * 1024 * 1024;

/** Request ceiling for a leg with `remainingWallMs` left, or null when it cannot fit (skip). */
export function jevShadowLegTimeoutMs(remainingWallMs: number): number | null {
  const budget = Math.min(remainingWallMs - JEV_SHADOW_WALL_MARGIN_MS, JEV_SHADOW_MAX_TIMEOUT_MS);
  return Number.isFinite(budget) && budget >= JEV_SHADOW_MIN_TIMEOUT_MS ? budget : null;
}

/**
 * One bounded retry of the leg's reader request on a 502/503/504 or a network error (never on a 4xx). cand-052 (2026-12-15):
 * the platform recycled the reader container under the request and the whole leg's receipts were lost to a single 502.
 * The retry reuses the SAME signed headers (the gate context is bound to that request id and timestamp), so it must start
 * inside the reader's 300 s signature TTL (SIGNATURE_TTL_SECONDS in workers/foundation-ocr-gpu/app.py): after
 * JEV_SHADOW_RETRY_MAX_ELAPSED_MS it is not attempted. If the first request is in fact still running, the reader's replay
 * guard answers 409, which is a 4xx and ends the leg exactly as before.
 */
export const JEV_SHADOW_RETRY_MAX_ELAPSED_MS = 240_000;
/** Pause before the retry, so a recycled worker can be re-created; counted against the wall like everything else. */
export const JEV_SHADOW_RETRY_DELAY_MS = 5_000;

/**
 * Split-transmission (2026-12-15). A sanitized PDF over JEV_SHADOW_MAX_PDF_BYTES can never reach the reader in one request (RunPod
 * load-balancer payload cap, see above), so it is cut at page boundaries into chunks of at most JEV_SHADOW_CHUNK_BYTES and the SAME
 * leg runs once per chunk, strictly in order, each with its own gate prepare/complete, requestId and timestamp. Each complete body
 * carries `chunk: { index, count, pageOffset, parentSha256, chunkSha256, parentPageCount }` (index 0-based, count >= 2, chunkSha256 is
 * the digest sent as inputSha256, parentSha256 the digest of the full parent computed by streaming; BOTH are bare 64-char lowercase hex
 * in `chunk` (the control plane's parseJevChunk accepts nothing else) while inputSha256 itself stays "sha256:<hex>", the form its
 * identity check, the HMAC and the reader header use. The control plane compares `sha256:${chunk.chunkSha256}` to inputSha256). The control plane, not this
 * worker, maps a chunk's page numbers to the parent's; this worker claims nothing it was not handed by the reader.
 * The document counts as having receipts only if EVERY chunk completed with receipts. At the first chunk that does not (reader
 * failure after the one retry, no receipts in the answer, prepare refused, wall exhausted, slicer error) no later chunk is started,
 * whatever that chunk reserved is settled or released exactly as the single path does, and one `outcome: "incomplete"` line says why.
 * A structure the slicer refuses, or a wall too short for the chunk count, is "skipped" BEFORE anything is reserved.
 * Memory per chunk (model, unmeasured): see pdf-page-slicer.ts; chunk buffer C + Blob C + serialized body C = 3C = 51 MiB at 17 MiB.
 */
export const JEV_SHADOW_CHUNK_BYTES = 17 * 1024 * 1024;

export type JevShadowLegOutcome = "off" | "skipped" | "champion" | "completed" | "released" | "incomplete" | "continued";

/*
 * Continuation (cand-053, 2026-12-15): sequential chunks (265 + 249 + 210 s measured) do not fit one 900 s consumer wall after the
 * ~207 s of work before the leg. When the next chunk will not fit the wall (and ONLY then), the leg sends a message to its own queue
 * instead of stopping; a new consumer invocation gets a fresh wall and runs chunks fromChunk..count-1. The message carries what the
 * new invocation must verify after it re-slices the same PDF with the same deterministic planner: the parent digest, the page count and
 * every chunk's [pageOffset, pageCount]; any difference stops it (continuation_plan_mismatch). A chunk already prepared is answered
 * REPLAY by the control plane (refused as champion), which is terminal here: never a second bill, never a loop. Caps: hop <= 3, and
 * only while TAVONEL_JEV_CHUNKED is "1".
 * Redelivery: the original queue message was ACKed before the leg (index.ts), and a redelivered source finds its champion output "exists"
 * (no shadowKey), so chunks 0/1 are never re-run from it; a continuation delivered twice, or one racing another with the same
 * fromChunk, meets REPLAY on the chunk's operation key and ends. A chunk that was RELEASED once is a REPLAY too (the ledger keeps the
 * row), so a released chunk cannot be revived by a continuation: that document stays incomplete by design.
 */
export const JEV_CONTINUATION_KIND = "jev_chunk_continuation";
export const JEV_CONTINUATION_MAX_HOP = 3;
/** The producer bound to this consumer's own queue (wrangler.jsonc, binding FOUNDATION_SEGMENT_CONTINUATION). Declared here, below the cited lines of plain-language.ts. */
type ContinuationProducerEnv = { FOUNDATION_SEGMENT_CONTINUATION?: { send(body: unknown, options?: { contentType?: "json" }): Promise<unknown> } };
const MAX_CONTINUATION_CHUNKS = 64;

export type JevContinuation = {
  kind: typeof JEV_CONTINUATION_KIND;
  v: 1;
  /** The sanitized PDF to re-read; carries workspace and document identity (immutable/<ws>/<ws>/<doc>/<version>/sanitized.pdf). */
  immutableKey: string;
  /** First chunk not yet completed (0-based). */
  fromChunk: number;
  /** 1 for the first continuation. */
  hop: number;
  /** Bare-hex digest of the full parent PDF, as sent in every chunk's `chunk.parentSha256`. */
  parentSha256: string;
  parentPageCount: number;
  /** [pageOffset, pageCount] of every chunk of the plan. */
  layout: Array<[number, number]>;
};

/** Strict parse of a queue body; null = not a continuation, or a malformed one (never trusted). */
export function parseJevContinuation(body: unknown): JevContinuation | null {
  let value: unknown = body;
  if (typeof value === "string") {
    try { value = JSON.parse(value) as unknown; } catch { return null; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (r.kind !== JEV_CONTINUATION_KIND) return null;
  const keys = Object.keys(r).sort().join(",");
  if (keys !== "fromChunk,hop,immutableKey,kind,layout,parentPageCount,parentSha256,v") return null;
  const int = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
  const layout = r.layout;
  if (r.v !== 1 || typeof r.immutableKey !== "string" || !immutableIdentity(r.immutableKey) || hasForbiddenPath(r.immutableKey)
      || !int(r.fromChunk) || !int(r.hop) || r.hop < 1 || r.hop > JEV_CONTINUATION_MAX_HOP
      || typeof r.parentSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(r.parentSha256)
      || !int(r.parentPageCount) || r.parentPageCount < 2
      || !Array.isArray(layout) || layout.length < 2 || layout.length > MAX_CONTINUATION_CHUNKS || r.fromChunk >= layout.length
      || !layout.every((pair) => Array.isArray(pair) && pair.length === 2 && int(pair[0]) && int(pair[1]) && (pair[1] as number) >= 1)) {
    return null;
  }
  return {
    kind: JEV_CONTINUATION_KIND, v: 1, immutableKey: r.immutableKey, fromChunk: r.fromChunk, hop: r.hop,
    parentSha256: r.parentSha256, parentPageCount: r.parentPageCount, layout: layout as Array<[number, number]>,
  };
}

/** The optional `chunk` field of a complete body. */
export type JevChunkMeta = {
  index: number;
  count: number;
  pageOffset: number;
  parentSha256: string;
  chunkSha256: string;
  parentPageCount: number;
};

/** Test seams only; production passes nothing. */
export type JevShadowLegLimits = { maxPdfBytes?: number; chunkBytes?: number };

type JevLegRound = {
  env: OcrDispatchEnv; url: string; identity: { workspaceKey: string; documentId: string };
  fetcher: typeof fetch; now: () => Date; newRequestId: () => string; sleep: (ms: number) => Promise<void>;
  bounds: ReturnType<typeof ocrBounds>;
  immutableKey: string; blob: Blob; inputSha256: string;
  /** Request ceiling, and the wall left when this round started (its retry window is measured from clockStartMs). */
  timeoutMs: number; remainingWallMs: number; clockStartMs: number;
  /** Only for the elapsedMs on log lines. */
  docStartedMs: number;
  chunk?: JevChunkMeta;
};

/** One gate prepare, one reader request (+ one retry), one complete or release. Never throws. */
type JevLegRoundResult = { outcome: JevShadowLegOutcome; receipts: boolean; /** Chunk rounds only: the control plane did not accept this chunk's complete. */ completeFailure?: string;
  /** Set only when the control plane stored every receipt: what the text escalation may read. */
  stored?: { gateReceipts: unknown; capReservationId: string } };

async function runJevLegRound(r: JevLegRound): Promise<JevLegRoundResult> {
  const { env, fetcher, now, inputSha256 } = r;
  const logged = r.chunk ? { chunkIndex: r.chunk.index, chunkCount: r.chunk.count } : {};
  const elapsed = () => Date.now() - r.docStartedMs;
  // A chunk's own outcome is never logged as the document's: distinct log name and outcome (`chunk_completed`), so a
  // query that counts `jev_shadow_leg` `completed` counts documents, not chunks.
  const roundLog = (outcome: string) => ocrLog(r.chunk
    ? { log: "jev_shadow_chunk", outcome: `chunk_${outcome}`, inputSha256: digestPrefix(inputSha256), elapsedMs: elapsed(), ...logged }
    : { log: "jev_shadow_leg", outcome, inputSha256: digestPrefix(inputSha256), elapsedMs: elapsed() });
  /** A rejected complete is reported and its reservation closed as the ack's `then` says ("hold"/"none": left open, never released). */
  const settle = async (gateSession: JevGateSession, gateReceipts: unknown, gateway?: JevGatewayExtra): Promise<JevLegRoundResult | null> => {
    const ack = await completeJevGate(env, fetcher, now, gateSession, gateReceipts, r.chunk, r.sleep, gateway);
    if (ack.ok) { storedReceipts = ack.recorded ?? 0; return null; }
    if (ack.then === "release") await releaseJevGate(env, fetcher, now, gateSession);
    else if (ack.then === "settle") await settleFullJevGate(env, fetcher, now, gateSession);
    return { outcome: "completed", receipts: false, completeFailure: ack.reason };
  };
  let gate: JevGateSession | null = null;
  let reached = false;
  let storedReceipts = 0;
  try {
    const timestamp = now().toISOString();
    const requestId = r.newRequestId();
    if (!REQUEST_ID_PATTERN.test(requestId)) return { outcome: "off", receipts: false };
    gate = await prepareJevGate(env, fetcher, now, { ...r.identity, inputSha256, timestamp, requestId });
    if (!gate) {
      roundLog("champion");
      return { outcome: "champion", receipts: false };
    }
    const legPost: ReaderPost = {
      env, url: r.url, ocrKey: ocrSiblingKey(r.immutableKey), bytes: r.blob, inputSha256, binding: null, fetcher, now,
      newRequestId: r.newRequestId, timeoutMs: r.timeoutMs, timestamp, requestId, extraHeaders: gate.headers,
    };
    const accept = `${NDJSON_MEDIA_TYPE}, application/json`;
    let posted = await postToReader(legPost, accept);
    if ("failed" in posted && posted.transient) {
      const elapsedMs = Date.now() - r.clockStartMs;
      const retryTimeoutMs = elapsedMs <= JEV_SHADOW_RETRY_MAX_ELAPSED_MS
        ? jevShadowLegTimeoutMs(r.remainingWallMs - elapsedMs - JEV_SHADOW_RETRY_DELAY_MS) : null;
      ocrLog({ log: "jev_shadow_leg_retry", attempted: retryTimeoutMs !== null, firstStatus: posted.httpStatus ?? "network", elapsedMs, ...logged });
      if (retryTimeoutMs !== null) {
        await r.sleep(JEV_SHADOW_RETRY_DELAY_MS);
        posted = await postToReader({ ...legPost, timeoutMs: retryTimeoutMs }, accept);
      }
    }
    if ("failed" in posted) {
      // No reach releases the reserve; an HTTP answer means the reader ran, so settle in full.
      if (posted.failed.reasonCode === "OCR_TIMEOUT_OR_NETWORK") {
        await releaseJevGate(env, fetcher, now, gate);
        roundLog("released");
        return { outcome: "released", receipts: false };
      }
      return (await settle(gate, undefined)) ?? { outcome: "completed", receipts: false };
    }
    reached = true;
    let receipts: unknown;
    let gatewayExtra: JevGatewayExtra | undefined;
    try {
      const { response } = posted;
      const streamed = (response.headers.get("content-type") || "").toLowerCase().includes(NDJSON_MEDIA_TYPE);
      const maxBytes = Math.min(r.bounds.persistedBytes, JEV_SHADOW_MAX_RESPONSE_BYTES);
      const payload = streamed && response.body
        ? await readOcrStream(response.body, () => undefined, maxBytes)
        : await readBoundedOcrJson(response, maxBytes);
      const answer = payload as Record<string, unknown> | null;
      // Diagnostics only: what the reader's last line looked like (booleans, counts, key names), never a value.
      const asObject = answer && typeof answer === "object" && !Array.isArray(answer);
      ocrLog({
        log: "jev_shadow_answer", streamed, isObject: Boolean(asObject),
        shaMatch: Boolean(asObject && answer.inputSha256 === inputSha256),
        hasGateReceipts: Boolean(asObject && Object.hasOwn(answer, "gateReceipts")),
        receiptCount: asObject && Array.isArray(answer.gateReceipts) ? answer.gateReceipts.length : null,
        keys: asObject ? Object.keys(answer).slice(0, 24) : null,
        // The reader's own refusal line ({type:"refused", status, detail}); its detail strings are fixed literals in app.py, never document text.
        answerType: asObject && typeof answer.type === "string" ? answer.type.slice(0, 24) : null,
        answerStatus: asObject && typeof answer.status === "number" ? answer.status : null,
        answerDetail: asObject && typeof answer.detail === "string" ? answer.detail.slice(0, 120) : null,
        ...logged,
      });
      // The OCR answer is not kept; receipts count only from an answer about this exact document.
      if (answer && typeof answer === "object" && !Array.isArray(answer)
          && answer.inputSha256 === inputSha256 && Object.hasOwn(answer, "gateReceipts")) {
        receipts = answer.gateReceipts;
        gatewayExtra = jevGatewayExtra(answer, env);
      }
    } catch {
      // The reader ran: settle without receipts (the full reserve), exactly as the in-line gate does.
    }
    const rejected = await settle(gate, receipts, gatewayExtra);
    if (rejected) return rejected;
    roundLog("completed");
    const stored = Array.isArray(receipts) && receipts.length > 0 && storedReceipts === receipts.length
      ? { gateReceipts: receipts, capReservationId: gate.capReservationId } : undefined;
    return { outcome: "completed", receipts: receipts !== undefined, ...(stored ? { stored } : {}) };
  } catch {
    if (!gate) return { outcome: "off", receipts: false };
    if (reached) return (await settle(gate, undefined)) ?? { outcome: "completed", receipts: false };
    await releaseJevGate(env, fetcher, now, gate);
    return { outcome: "released", receipts: false };
  }
}

export async function dispatchJevShadowLeg(
  env: OcrDispatchEnv,
  immutablePdfKey: string,
  remainingWallMs: number,
  fetcher: typeof fetch = fetch,
  now: () => Date = () => new Date(),
  newRequestId: () => string = () => crypto.randomUUID(),
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  limits: JevShadowLegLimits = {},
  continuation?: JevContinuation,
): Promise<JevShadowLegOutcome> {
  const maxPdfBytes = limits.maxPdfBytes ?? JEV_SHADOW_MAX_PDF_BYTES;
  // Logged as elapsedMs on every outcome line, so ops can see how long a leg ran (workerd's Date.now only advances across I/O).
  const startedMs = Date.now();
  try {
    const url = (env.FOUNDATION_OCR_URL || "").trim();
    const identity = immutableIdentity(immutablePdfKey);
    if (ocrReaderProvider(env) !== "mistral" || !jevGateEndpoint(env) || !identity
        || !looksLikeFoundationOcrUrl(url)
        || !hmacSecretIsConfigured((env.TAVONEL_OCR_HMAC || env.TAVONEL_CDR_HMAC || "").trim())
        || (env.FOUNDATION_R2_BUCKET || "").includes("tavonel-prod")) {
      return "off";
    }
    // Before any R2 read and before prepare: a leg that cannot finish inside the wall reserves nothing.
    const timeoutMs = jevShadowLegTimeoutMs(remainingWallMs);
    if (timeoutMs === null) {
      ocrLog({ log: "jev_shadow_leg", outcome: "skipped", remainingWallMs: Math.trunc(remainingWallMs), elapsedMs: Date.now() - startedMs });
      return "skipped";
    }
    const bounds = ocrBounds(env);
    const pdf = await env.FOUNDATION_QUARANTINE.get(immutablePdfKey);
    if (continuation && (!pdf || (pdf.size ?? 0) <= maxPdfBytes)) {
      // A continuation is only ever sent for a chunked document: the object is gone or no longer over the cap.
      ocrLog({ log: "jev_shadow_continuation", outcome: "incomplete", reason: pdf ? "continuation_not_chunked" : "continuation_source_missing", fromChunk: continuation.fromChunk, hop: continuation.hop });
      return "incomplete";
    }
    const skipOversize = (byteSize: number, reason?: string): "skipped" => {
      ocrLog({ log: "jev_shadow_leg", outcome: "skipped", byteSize, byteCap: maxPdfBytes, ...(reason ? { reason } : {}), elapsedMs: Date.now() - startedMs });
      return "skipped";
    };
    // The reported size first, so an oversize object is never copied into memory; then the bytes actually read.
    if (pdf && (pdf.size ?? 0) > maxPdfBytes) {
      if ((env.TAVONEL_JEV_CHUNKED || "").trim() !== "1") return skipOversize(pdf.size as number, "chunked_disabled");
      // Receipts arrive per chunk, across invocations: not joined into one escalation record.
      if (jevTextEscalationEnabled(env)) jevEscalationLog("skipped", { reason: "chunked_unsupported" });
      return await runChunkedJevLeg({
        env, url, identity, fetcher, now, newRequestId, sleep, bounds, key: immutablePdfKey, pdf, remainingWallMs, startedMs,
        chunkBytes: limits.chunkBytes ?? JEV_SHADOW_CHUNK_BYTES, skip: skipOversize, continuation,
      });
    }
    let bytes: ArrayBuffer | null = pdf ? await pdf.arrayBuffer() : null;
    if (!bytes || bytes.byteLength < 1) return "off";
    if (bytes.byteLength > maxPdfBytes) return skipOversize(bytes.byteLength);
    const inputSha256 = await sha256DigestHeader(bytes);
    // One copy serves the request and its retry; the ArrayBuffer is dropped so it is not held beside the Blob and the serialized body.
    const legBlob = new Blob([bytes], { type: "application/pdf" });
    bytes = null;
    const round = await runJevLegRound({
      env, url, identity, fetcher, now, newRequestId, sleep, bounds, immutableKey: immutablePdfKey, blob: legBlob, inputSha256,
      timeoutMs, remainingWallMs, clockStartMs: startedMs, docStartedMs: startedMs,
    });
    // Off by default; never throws and never touches ocr.json (jev-text-escalation.ts).
    if (round.stored) await runJevTextEscalation({ env, immutablePdfKey, inputSha256, ...round.stored });
    return round.outcome;
  } catch {
    return "off";
  }
}

type ChunkedLeg = {
  env: OcrDispatchEnv; url: string; identity: { workspaceKey: string; documentId: string };
  fetcher: typeof fetch; now: () => Date; newRequestId: () => string; sleep: (ms: number) => Promise<void>;
  bounds: ReturnType<typeof ocrBounds>;
  key: string; pdf: { size?: number; body?: ReadableStream<Uint8Array> };
  remainingWallMs: number; startedMs: number; chunkBytes: number;
  skip: (byteSize: number, reason?: string) => "skipped";
  /** Present when this invocation IS a continuation (it resumes at continuation.fromChunk). */
  continuation?: JevContinuation;
};

/**
 * Wall rule for starting a chunk is PER PAGE, because chunks differ in size (cand-053: 52 / 19 / 16 pages) and a chunk's time scales
 * with its pages (real run 2026-12-15: chunk 0, 52 pages, 272 s = about 5.2 s/page). After each finished chunk the worker keeps the
 * slowest seconds-per-page seen (round time / pages of that chunk); the next chunk starts only if the wall left, after the 60 s
 * margin, covers that rate x its pages x JEV_SHADOW_CHUNK_WALL_FACTOR. Nothing is measured before chunk 0, so a default rate stands in,
 * ONLY to decide whether to start at all. 7 s/page is an UNMEASURED guess calibrated on that single real run (5.2 s/page, about 35 %
 * above it); arithmetic for the real case: 52 pages x 7 s x 1.5 = 546 s, and a leg that began 140 s into the 900 s consumer wall has
 * 900 - 140 - 60 = 700 s, so chunk 0 starts with 154 s to spare (8 s/page would leave only 76 s). The per-request abort is unchanged:
 * min(wall left - 60 s, 600 s), see jevShadowLegTimeoutMs.
 */
export const JEV_SHADOW_DEFAULT_SEC_PER_PAGE = 7;
export const JEV_SHADOW_CHUNK_WALL_FACTOR = 1.5;

async function runChunkedJevLeg(leg: ChunkedLeg): Promise<JevShadowLegOutcome> {
  const { env, key, pdf, startedMs } = leg;
  const parentBytes = pdf.size as number;
  let parentDigest = "";
  let chunkCount = 0;
  const continuation = leg.continuation;
  const fromChunk = continuation?.fromChunk ?? 0;
  const hop = continuation?.hop ?? 0;
  // Chunks completed so far, by this invocation and by the ones before it.
  let started = fromChunk;
  try {
    // Plan everything that can fail BEFORE anything is reserved.
    if (!pdf.body) return leg.skip(parentBytes, "parent_body_unavailable");
    let parentSha256: string;
    try {
      parentSha256 = await streamSha256Header(pdf.body);
    } catch {
      return leg.skip(parentBytes, "parent_digest_failed");
    }
    parentDigest = digestPrefix(parentSha256);
    const source: PdfByteSource = {
      size: parentBytes,
      async read(offset, length) {
        const part = await env.FOUNDATION_QUARANTINE.get(key, { range: { offset, length } });
        if (!part) throw new PdfSliceError("SOURCE_READ_FAILED", "object vanished");
        return new Uint8Array(await part.arrayBuffer());
      },
    };
    let plan: PdfSlicePlan;
    try {
      plan = await planPdfChunks(source, leg.chunkBytes);
    } catch (error) {
      return leg.skip(parentBytes, error instanceof PdfSliceError ? error.code : "SLICER_ERROR");
    }
    const count = plan.chunks.length;
    chunkCount = count;
    const stop = (index: number, reason: string): "incomplete" => {
      ocrLog({ log: "jev_shadow_leg", outcome: "incomplete", reason, chunkIndex: index, chunkCount: count, chunksCompleted: started, parentSha256: parentDigest, ...(hop > 0 ? { hop } : {}), elapsedMs: Date.now() - startedMs });
      if (hop > 0) ocrLog({ log: "jev_shadow_continuation", outcome: "incomplete", fromChunk: fromChunk, hop, reason });
      return "incomplete";
    };
    /*
      The next chunk will not fit the wall: continue on a new invocation (fresh wall) instead of stopping. Only for the wall, never for
      any other reason; capped at JEV_CONTINUATION_MAX_HOP hops. The message holds what the new invocation checks after re-slicing.
    */
    const continueOrStop = async (index: number): Promise<JevShadowLegOutcome> => {
      if (hop >= JEV_CONTINUATION_MAX_HOP) return stop(index, "hop_cap");
      const producer = (env as OcrDispatchEnv & ContinuationProducerEnv).FOUNDATION_SEGMENT_CONTINUATION;
      if (!producer) return stop(index, "continuation_unavailable");
      const message: JevContinuation = {
        kind: JEV_CONTINUATION_KIND, v: 1, immutableKey: key, fromChunk: index, hop: hop + 1,
        parentSha256: bareHex(parentSha256), parentPageCount: plan.parentPageCount,
        layout: plan.chunks.map((c) => [c.pageOffset, c.pageCount]),
      };
      try {
        await producer.send(message, { contentType: "json" });
      } catch {
        return stop(index, "continuation_enqueue_failed");
      }
      ocrLog({ log: "jev_shadow_continuation", outcome: "enqueued", fromChunk: index, hop: hop + 1, chunkCount: count, chunksCompleted: started, elapsedMs: Date.now() - startedMs });
      return "continued";
    };
    if (continuation) {
      // The same planner on the same bytes gives the same chunk set. If anything differs, the stored chunks and these would not fit together: stop.
      const same = bareHex(parentSha256) === continuation.parentSha256 && plan.parentPageCount === continuation.parentPageCount
        && count === continuation.layout.length
        && plan.chunks.every((c) => c.pageOffset === continuation.layout[c.index][0] && c.pageCount === continuation.layout[c.index][1]);
      if (!same) return stop(fromChunk, "continuation_plan_mismatch");
      ocrLog({ log: "jev_shadow_continuation", outcome: "started", fromChunk, hop, chunkCount: count });
    }
    // Not a guarantee, a floor: every chunk needs at least one ordinary OCR request's worth of wall, or the document cannot complete.
    if (leg.remainingWallMs - (Date.now() - startedMs) - JEV_SHADOW_WALL_MARGIN_MS < (count - fromChunk) * JEV_SHADOW_MIN_TIMEOUT_MS) {
      return await continueOrStop(fromChunk);
    }
    ocrLog({ log: "jev_shadow_chunk_plan", chunkCount: count, parentPageCount: plan.parentPageCount, parentBytes, parentSha256: parentDigest, chunkBytes: plan.chunks.map((c) => c.byteLength), elapsedMs: Date.now() - startedMs, ...(hop > 0 ? { hop, fromChunk } : {}) });
    let slowestSecPerPage = 0;
    for (const chunk of plan.chunks) {
      if (chunk.index < fromChunk) continue;
      const roundStartedMs = Date.now();
      const wallAtRound = leg.remainingWallMs - (roundStartedMs - startedMs);
      // Wall: do not start a chunk the wall cannot be expected to finish (slowest seconds-per-page so far x this chunk's pages x 1.5).
      const secPerPage = slowestSecPerPage > 0 ? slowestSecPerPage : JEV_SHADOW_DEFAULT_SEC_PER_PAGE;
      const estimate = Math.max(JEV_SHADOW_MIN_TIMEOUT_MS, secPerPage * 1000 * chunk.pageCount * JEV_SHADOW_CHUNK_WALL_FACTOR);
      if (jevShadowLegTimeoutMs(wallAtRound) === null || wallAtRound - JEV_SHADOW_WALL_MARGIN_MS < estimate) {
        return await continueOrStop(chunk.index);
      }
      let blob: Blob;
      let inputSha256: string;
      try {
        let bytes: Uint8Array | null = await buildPdfChunk(source, plan, chunk.index);
        inputSha256 = await sha256DigestHeader(bytes as Uint8Array<ArrayBuffer>);
        blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" });
        bytes = null;
      } catch (error) {
        // Nothing of THIS chunk is reserved yet. Chunk 0: the whole document is skipped before any reserve.
        const reason = error instanceof PdfSliceError ? `slicer_${error.code}` : "chunk_build_failed";
        return chunk.index === 0 ? leg.skip(parentBytes, reason) : stop(chunk.index, reason);
      }
      // Re-derived after the build, so its time counts against the wall like everything else.
      const timeoutMs = jevShadowLegTimeoutMs(wallAtRound - (Date.now() - roundStartedMs));
      if (timeoutMs === null) return await continueOrStop(chunk.index);
      const round = await runJevLegRound({
        env, url: leg.url, identity: leg.identity, fetcher: leg.fetcher, now: leg.now, newRequestId: leg.newRequestId, sleep: leg.sleep,
        bounds: leg.bounds, immutableKey: key, blob, inputSha256, timeoutMs, remainingWallMs: wallAtRound, clockStartMs: roundStartedMs, docStartedMs: startedMs,
        chunk: { index: chunk.index, count, pageOffset: chunk.pageOffset, parentSha256: bareHex(parentSha256), chunkSha256: bareHex(inputSha256), parentPageCount: plan.parentPageCount },
      });
      slowestSecPerPage = Math.max(slowestSecPerPage, (Date.now() - roundStartedMs) / 1000 / chunk.pageCount);
      // The first chunk not admitted is the same answer the single path gives: champion, nothing reserved.
      if (round.outcome === "champion" && chunk.index === 0 && hop === 0) return "champion";
      if (round.completeFailure) return stop(chunk.index, round.completeFailure);
      if (round.outcome !== "completed" || !round.receipts) {
        return stop(chunk.index, round.outcome === "completed" ? "no_receipts" : round.outcome === "champion" ? "prepare_refused" : round.outcome === "off" ? "round_error" : round.outcome);
      }
      started += 1;
    }
    ocrLog({ log: "jev_shadow_leg", outcome: "completed", chunkCount: count, chunksCompleted: count, parentSha256: parentDigest, ...(hop > 0 ? { hop } : {}), elapsedMs: Date.now() - startedMs });
    if (hop > 0) ocrLog({ log: "jev_shadow_continuation", outcome: "completed", fromChunk, hop });
    return "completed";
  } catch {
    // Never a silent "off": whatever threw, the document is reported as not complete, with where it stopped.
    ocrLog({ log: "jev_shadow_leg", outcome: started > 0 ? "incomplete" : "skipped", reason: "chunked_exception", chunkCount, chunksCompleted: started, byteSize: parentBytes, parentSha256: parentDigest, elapsedMs: Date.now() - startedMs });
    return started > 0 ? "incomplete" : "skipped";
  }
}

type ReaderBinding = NonNullable<ReturnType<typeof parseReaderBinding>>;

/**
 * One JSON line per OCR request and decision, for `wrangler tail`. Sizes, timings, status codes and
 * a digest prefix only: never a header value, a secret, or a byte or word of the document.
 */
export function ocrLog(fields: Record<string, unknown>): void {
  console.log(JSON.stringify(fields));
}

/** The control plane's `chunk` digests are bare hex; every other digest on the wire keeps its "sha256:" prefix. */
const bareHex = (sha256: string) => sha256.replace(/^sha256:/u, "");
const digestPrefix = (sha256: string) => sha256.replace(/^sha256:/u, "").slice(0, 12);

type ReaderPost = {
  env: OcrDispatchEnv;
  url: string;
  ocrKey: string;
  /** An ArrayBuffer is copied into a Blob per request; a Blob (the champion's and the Jev leg's) is sent, and re-sent on its retry, as is. */
  bytes: ArrayBuffer | Blob;
  inputSha256: string;
  binding: ReaderBinding | null;
  fetcher: typeof fetch;
  now: () => Date;
  newRequestId: () => string;
  timeoutMs: number;
  /** Pre-allocated when a Jev gate context binds them; unset allocates in postToReader. */
  timestamp?: string;
  requestId?: string;
  /** Jev gate headers, single dispatch only; never set on ranges or Mistral. */
  extraHeaders?: Record<string, string>;
};

/**
 * One signed POST of the sanitized PDF to the reader.
 *
 * A failure comes back exactly as the whole-document request has always reported it; a range
 * request is the same POST with one more header. Provenance violations throw retryable, as before.
 */
async function postToReader(
  post: ReaderPost, accept: string, pageRange?: string,
): Promise<{ response: Response; requestId: string } | { failed: OcrDispatchResult; httpStatus?: number; transient?: boolean }> {
  const { env, ocrKey, inputSha256, binding } = post;
  const timestamp = post.timestamp ?? post.now().toISOString();
  const requestId = post.requestId ?? post.newRequestId();
  const hmac = (env.TAVONEL_OCR_HMAC || env.TAVONEL_CDR_HMAC || "").trim();
  const headers: Record<string, string> = { "x-tavonel-input-sha256": inputSha256, accept };
  // Not signed: the answer echoes the range it read, and the caller refuses any other range.
  if (pageRange) headers["x-tavonel-ocr-page-range"] = pageRange;
  const runpodKey = (env.RUNPOD_API_KEY || "").trim();
  if (runpodKey) {
    headers.Authorization = `Bearer ${runpodKey}`;
  }
  if (hmacSecretIsConfigured(hmac) && REQUEST_ID_PATTERN.test(requestId)) {
    headers["x-tavonel-ocr-timestamp"] = timestamp;
    headers["x-tavonel-ocr-request-id"] = requestId;
    headers["x-tavonel-ocr-signature"] = await cdrRequestSignature(
      hmac,
      timestamp,
      requestId,
      inputSha256,
    );
  }

  if (post.extraHeaders && !pageRange) {
    Object.assign(headers, post.extraHeaders);
  }

  const form = new FormData();
  const sourceBlob = post.bytes instanceof Blob ? post.bytes : new Blob([post.bytes], { type: "application/pdf" });
  form.append("source", sourceBlob, "sanitized.pdf");

  const logged = { log: "ocr_post", requestId, inputSha256: digestPrefix(inputSha256), bytes: sourceBlob.size,
    pageRange: pageRange ?? null, accept };
  // Workers advance Date.now() only across I/O; the fetch is I/O, so this is its wall time.
  const startedAt = Date.now();
  // Called unbound, never as `post.fetcher(...)`: workerd's global fetch throws "Illegal invocation"
  // for any other `this`, which failed every OCR post on the first page-range build.
  const { fetcher } = post;
  let response: Response;
  try {
    response = await fetcher(post.url, {
      method: "POST",
      headers,
      body: form,
      // A qualification attests this endpoint only; following a redirect invalidates attribution.
      // "manual", as every other fetch in this worker: workerd does not implement "error", and a 3xx
      // that comes back is refused below exactly as a followed redirect is.
      ...(binding ? { redirect: "manual" as const } : {}),
      signal: AbortSignal.timeout(post.timeoutMs),
    });
  } catch (error) {
    const thrown = (error ?? {}) as { name?: unknown; message?: unknown };
    ocrLog({ ...logged, ms: Date.now() - startedAt, outcome: "threw", error: {
      name: typeof thrown.name === "string" ? thrown.name : typeof error,
      message: typeof thrown.message === "string" ? thrown.message.slice(0, 200) : null,
    } });
    // transient: a thrown error that is not our own timeout (a timed-out request may still be running on the reader).
    return { transient: thrown.name !== "TimeoutError" && thrown.name !== "AbortError", failed: { status: "failed", key: ocrKey, reasonCode: "OCR_TIMEOUT_OR_NETWORK", reason: "OCR request timed out or failed", requestId, inputSha256, computeCredits: 0 } };
  }
  let responseEndpointMatches = false;
  if (binding) {
    try { responseEndpointMatches = new URL(response.url).href === new URL(binding.endpoint).href; } catch { /* fail closed */ }
  }
  ocrLog({ ...logged, ms: Date.now() - startedAt, outcome: "response", status: response.status,
    contentType: response.headers.get("content-type"), responseUrlMatches: binding ? responseEndpointMatches : null });
  if (binding && (response.redirected || !responseEndpointMatches
    || (response.status >= 300 && response.status < 400))) {
    throw new OcrEvidenceRetryableError("OCR response endpoint provenance is not qualified");
  }
  const responseRevision = response.headers.get("x-tavonel-reader-revision");
  if (binding && responseRevision !== null && responseRevision !== binding.readerRevision) {
    throw new OcrEvidenceRetryableError("OCR response reader revision conflicts with qualification");
  }
  if (!response.ok) {
    // Only 413/415/422 are an answer about this document. Anything else is the endpoint or the
    // request failing, and costs the customer nothing.
    const unavailable = !isDocumentRejectStatus(response.status);
    const throttle = response.status === 429
      ? { rateLimited: true, retryAfterSeconds: parseRetryAfterSeconds(response.headers.get("retry-after"), post.now().getTime()) }
      : {};
    return { httpStatus: response.status, transient: [502, 503, 504].includes(response.status), failed: unavailable
      ? { status: "failed", key: ocrKey, reasonCode: "OCR_HTTP_UNAVAILABLE", reason: `OCR returned HTTP ${response.status}`, requestId, inputSha256, computeCredits: 0, ...throttle }
      : { status: "failed", key: ocrKey, reasonCode: "OCR_HTTP_REJECTED", reason: `OCR returned HTTP ${response.status}`, requestId, inputSha256, computeCredits: 2 } };
  }
  return { response, requestId };
}

/** What every qualified reader answer must also satisfy before it is stored, whole or in ranges. */
async function assertReaderAnswer(
  env: OcrDispatchEnv, payload: unknown, schemaVersion: QualifiedOcrResult["schemaVersion"], binding: ReaderBinding | null,
): Promise<void> {
  if (schemaVersion === OCR_RESULT_SCHEMA_V3 && !binding) {
    throw new OcrEvidenceRetryableError("v3 OCR result has no qualified completed-read binding");
  }
  if (env.FOUNDATION_OCR_CONFLICT_V3_REQUIRED === "true" && schemaVersion !== OCR_RESULT_SCHEMA_V3) {
    throw new OcrEvidenceRetryableError("v2 OCR response lacks required v3 conflict evidence");
  }

  if (binding) {
    const provenance = payload as Record<string, unknown>;
    if ((Object.hasOwn(provenance, "readerRevision") && provenance.readerRevision !== binding.readerRevision)
      || (Object.hasOwn(provenance, "readerBindingSha256")
        && provenance.readerBindingSha256 !== await readerBindingSha256(binding))) {
      throw new OcrEvidenceRetryableError("OCR result reader provenance conflicts with qualification");
    }
  }
}

/** The one serialization of `ocr.json`, so a document assembled from ranges is the same bytes. */
async function persistedOcrBody(
  qualified: QualifiedOcrResult, immutablePdfKey: string, binding: ReaderBinding | null,
): Promise<Uint8Array> {
  return new TextEncoder().encode(JSON.stringify({
    schemaVersion: qualified.schemaVersion,
    status: qualified.status,
    text: qualified.text,
    pageCount: qualified.pageCount,
    regions: qualified.regions,
    ...(qualified.schemaVersion === OCR_RESULT_SCHEMA_V3 ?
      { recognitionConflictCount: qualified.recognitionConflictCount } : {}),
    sourceImmutableKey: immutablePdfKey,
    inputSha256: qualified.inputSha256,
    ...(binding ? { readerRevision: binding.readerRevision, readerBindingSha256: await readerBindingSha256(binding) } : {}),
  }));
}

async function putOcrJsonCreateOnce(
  env: OcrDispatchEnv,
  ocrKey: string,
  persistedBytes: Uint8Array,
  failure: { requestId?: string; inputSha256: string },
  inspect: (status: "exists" | "written") => Promise<OcrDispatchResult>,
): Promise<OcrDispatchResult> {
  try {
    await env.FOUNDATION_QUARANTINE.put(ocrKey, persistedBytes, {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { stage: "ocr-json" },
      onlyIf: { etagDoesNotMatch: "*" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/precondition|already exists|conflict/iu.test(message)) {
      return inspect("exists");
    }
    if (env.FOUNDATION_COMPLETED_READ_ENABLED === "true") {
      throw new OcrEvidenceRetryableError("OCR persistence is incomplete; retry required");
    }
    return { status: "failed", key: ocrKey, reasonCode: "OCR_RESULT_WRITE_FAILED", reason: "ocr.json write failed", ...failure, computeCredits: 0 };
  }
  // R2 may return null on a failed condition instead of throwing. Read the durable winner on
  // every path; the response candidate and its serialization are never the receipt digest.
  return inspect("written");
}

/*
 * Page-range reading (table/limits design 2026-10-17, A4.1). Off unless
 * FOUNDATION_OCR_PAGE_RANGE_SIZE is set.
 *
 * One whole-document request has to finish inside OCR_REQUEST_TIMEOUT_MS, and a measured 73-page
 * scan took 182.9 s (design A2 #11, F5-GPU-OCR-RECEIPT.json `documentMode`). So the PDF is sent
 * once per range of pages instead, each answer is stored
 * create-once under `ocr-pages/`, and `ocr.json` is assembled only when every range is stored.
 * A range with no durable answer leaves nothing assembled and reports OCR_PAGES_INCOMPLETE; a
 * redelivery reads the stored ranges back and asks the reader only for the missing ones.
 *
 * Joining the ranges in page order and numbering `order` across them gives the regions a
 * whole-document request returns, and `persistedOcrBody` serializes both, so for a document a
 * whole-document request could read, the two paths write the same bytes.
 *
 * ponytail: every range runs inside one queue delivery, so ranges x OCR_REQUEST_TIMEOUT_MS must
 * fit the 15-minute consumer wall; one queue message per range (A4.1) lifts that. The live view
 * (ocr-progress.json) is not written in range mode.
 */
const PAGE_RANGE_SCHEMA = "tavonel.ocr_page_range.v1";
/**
 * The longest document range mode will plan reads for. A loop bound, not a capability: the
 * intake ceiling (`shared/intakeCeiling.ts`, the CDR's MAX_PAGES) still refuses a longer source
 * before OCR, and the reader keeps its own page bound. This only stops a reader that misreports
 * `pageCount` from driving an unbounded run of requests. 500 is the stage-2 page target the
 * table/limits design proposes (A4.5) -- proposed, not measured.
 */
const MAX_RANGE_DOCUMENT_PAGES = 500;

/**
 * Pages per range request, or null for the one whole-document request. A value that is set but
 * malformed is refused, never ignored: a flag that fell back silently would look switched on.
 */
export function ocrPageRangeSize(env: Pick<OcrDispatchEnv, "FOUNDATION_OCR_PAGE_RANGE_SIZE">): number | null {
  const raw = (env.FOUNDATION_OCR_PAGE_RANGE_SIZE ?? "").trim();
  if (!raw) return null;
  if (!/^[1-9]\d{0,2}$/u.test(raw)) {
    throw new OcrEvidenceRetryableError("FOUNDATION_OCR_PAGE_RANGE_SIZE is not a whole number of pages");
  }
  return Number(raw);
}

type ReaderProvenance = { readerRevision?: string; readerBindingSha256?: string };
type PageStatus = { pageNumber1: number; pageStatus: "ok" | "no_text" };

export type QualifiedPageRange = {
  resultSchemaVersion: QualifiedOcrResult["schemaVersion"];
  pageCount: number;
  start0: number;
  end0: number;
  pages: PageStatus[];
  regions: OcrRegion[];
  recognitionConflictCount: number;
};

/** A range as read back from storage, with the digest of the stored object. */
type StoredPageRange = QualifiedPageRange & { storedSha256: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * A reader's answer for pages [start0, min(start0 + size, pageCount)), or null.
 *
 * Every rule a whole-document answer obeys is applied by `qualifyOcrResult` itself, to the range
 * re-based as if it were the whole document: region shape, identity, order, bbox, confidence,
 * conflict evidence, and the bounds on pages, text and regions per answer. On top of that, every
 * page of the range is listed exactly once, and `no_text` exactly when it yielded no region.
 */
export function qualifyOcrPageRange(
  payload: unknown,
  expectedInputSha256: string,
  start0: number,
  size: number,
  persisted?: { sourceImmutableKey: string; provenance: ReaderProvenance },
): QualifiedPageRange | null {
  if (!isRecord(payload)) return null;
  const v3 = payload.resultSchemaVersion === OCR_RESULT_SCHEMA_V3;
  if (!v3 && payload.resultSchemaVersion !== OCR_RESULT_SCHEMA_V2) return null;
  if (!exactKeys(payload, [
    "schemaVersion", "status", "resultSchemaVersion", "inputSha256", "pageCount", "pageRange", "pages", "regions",
    ...(v3 ? ["recognitionConflictCount"] : []),
    ...(persisted ? ["sourceImmutableKey", ...Object.keys(persisted.provenance)] : []),
  ])) return null;
  if (persisted && payload.sourceImmutableKey !== persisted.sourceImmutableKey) return null;
  const { pageCount, pageRange, pages, regions } = payload;
  if (payload.schemaVersion !== PAGE_RANGE_SCHEMA || payload.status !== "ok"
    || payload.inputSha256 !== expectedInputSha256 || !SHA256_PATTERN.test(expectedInputSha256)
    || typeof pageCount !== "number" || !Number.isInteger(pageCount) || pageCount < 1
    || pageCount > MAX_RANGE_DOCUMENT_PAGES || start0 >= pageCount) return null;
  const end0 = Math.min(start0 + size, pageCount);
  if (!isRecord(pageRange) || !exactKeys(pageRange, ["start0", "end0"])
    || pageRange.start0 !== start0 || pageRange.end0 !== end0) return null;
  if (!Array.isArray(regions) || !Array.isArray(pages) || pages.length !== end0 - start0) return null;
  if (!regions.every((region) => isRecord(region) && typeof region.pageIndex0 === "number"
    && region.pageIndex0 >= start0 && region.pageIndex0 < end0)) return null;
  const read = new Set(regions.map((region) => (region as OcrRegion).pageIndex0));
  if (!pages.every((page, offset) => isRecord(page) && exactKeys(page, ["pageNumber1", "pageStatus"])
    && page.pageNumber1 === start0 + offset + 1
    && page.pageStatus === (read.has(start0 + offset) ? "ok" : "no_text"))) return null;
  const recognitionConflictCount = v3 ? payload.recognitionConflictCount : 0;
  if (regions.length === 0 && recognitionConflictCount !== 0) return null;
  if (regions.length > 0) {
    const shift = (value: unknown) => (typeof value === "number" ? value - start0 : value);
    const rebased = (regions as Record<string, unknown>[]).map((region) => ({
      ...region,
      pageIndex0: shift(region.pageIndex0),
      pageNumber1: shift(region.pageNumber1),
      ...(isRecord(region.recognitionConflict) ? {
        recognitionConflict: { ...region.recognitionConflict, pageIndex0: shift(region.recognitionConflict.pageIndex0) },
      } : {}),
    }));
    const asDocument = {
      schemaVersion: payload.resultSchemaVersion, status: "ok",
      text: (regions as OcrRegion[]).map((region) => region.text).join("\n").trim(),
      pageCount: end0 - start0, inputSha256: expectedInputSha256, regions: rebased,
      ...(v3 ? { recognitionConflictCount } : {}),
    };
    if (!qualifyOcrResult(asDocument, expectedInputSha256)) return null;
  }
  return {
    resultSchemaVersion: payload.resultSchemaVersion as QualifiedPageRange["resultSchemaVersion"],
    pageCount, start0, end0,
    pages: pages as PageStatus[],
    regions: regions as OcrRegion[],
    recognitionConflictCount: recognitionConflictCount as number,
  };
}

type RangeRun = ReaderPost & {
  immutablePdfKey: string;
  size: number;
  /** ocr.json already exists: prove it from stored ranges, and never ask the reader. */
  readOnly: boolean;
  /** The reader provenance every stored range and the assembled ocr.json must carry. */
  provenance: ReaderProvenance;
};

function rangeFailure(
  run: RangeRun, reasonCode: OcrFailureCode, reason: string, computeCredits: 0 | 2, requestId?: string,
): OcrDispatchResult {
  return { status: "failed", key: run.ocrKey, reasonCode, reason, ...(requestId ? { requestId } : {}),
    inputSha256: run.inputSha256, computeCredits };
}

async function readStoredRange(run: RangeRun, key: string, start0: number): Promise<StoredPageRange | OcrDispatchResult | "missing"> {
  let bytes: ArrayBuffer;
  try {
    const object = await run.env.FOUNDATION_QUARANTINE.get(key);
    if (!object) return "missing";
    if (object.size !== undefined && (object.size < 1 || object.size > MAX_PERSISTED_OCR_BYTES)) {
      return rangeFailure(run, "OCR_PERSISTED_RESULT_INVALID", "stored OCR page range is out of bounds", 2);
    }
    bytes = await object.arrayBuffer();
  } catch {
    throw new OcrEvidenceRetryableError("stored OCR page range cannot be read; retry required");
  }
  let payload: unknown = null;
  try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { /* refused below */ }
  const fields = isRecord(payload) ? payload : null;
  if (fields && Object.entries(run.provenance).some(([name, value]) => fields[name] !== value)) {
    throw new OcrEvidenceRetryableError("stored OCR page range reader provenance is not qualified");
  }
  const range = qualifyOcrPageRange(payload, run.inputSha256, start0, run.size,
    { sourceImmutableKey: run.immutablePdfKey, provenance: run.provenance });
  if (!range) {
    return rangeFailure(run, "OCR_PERSISTED_RESULT_INVALID", "stored OCR page range does not match the sanitized source", 2);
  }
  if (run.env.FOUNDATION_OCR_CONFLICT_V3_REQUIRED === "true" && range.resultSchemaVersion !== OCR_RESULT_SCHEMA_V3) {
    throw new OcrEvidenceRetryableError("stored v2 OCR page range lacks required v3 conflict evidence");
  }
  return { ...range, storedSha256: await sha256DigestHeader(bytes) };
}

const agrees = (range: QualifiedPageRange, first?: QualifiedPageRange) => !first
  || (range.pageCount === first.pageCount && range.resultSchemaVersion === first.resultSchemaVersion);

/**
 * The stored answer for the range starting at `start0`, asking the reader only when none is
 * stored. `first` is the document as the first range described it; every range must agree.
 */
async function obtainRange(
  run: RangeRun, start0: number, first?: QualifiedPageRange,
): Promise<StoredPageRange | OcrDispatchResult> {
  const key = ocrPageRangeSiblingKey(run.immutablePdfKey, start0, start0 + run.size);
  const stored = await readStoredRange(run, key, start0);
  if (stored !== "missing") {
    return "status" in stored || agrees(stored, first) ? stored
      : rangeFailure(run, "OCR_PERSISTED_RESULT_INVALID", "stored OCR page ranges disagree about the document", 2);
  }
  const pages = `pages from ${start0 + 1}`;
  if (run.readOnly) {
    return rangeFailure(run, "OCR_PERSISTED_RESULT_INVALID", `ocr.json exists but its ${pages} are not stored`, 2);
  }

  const posted = await postToReader(run, "application/json", `${start0}-${start0 + run.size}`);
  if ("failed" in posted) {
    // An answer that did not hold is that answer; a request that never got one is a missing range.
    return ocrFailureKind(posted.failed.reasonCode) === "transport"
      ? { ...rangeFailure(run, "OCR_PAGES_INCOMPLETE", `${pages} were not read (${posted.failed.reasonCode})`, 0, posted.failed.requestId),
        ...(posted.failed.rateLimited ? { rateLimited: true, retryAfterSeconds: posted.failed.retryAfterSeconds } : {}) }
      : posted.failed;
  }
  const { requestId } = posted;
  let payload: unknown;
  try {
    payload = await readBoundedOcrJson(posted.response);
  } catch {
    return rangeFailure(run, "OCR_RESPONSE_NOT_JSON", `OCR response for ${pages} is not JSON`, 2, requestId);
  }
  const answer = qualifyOcrPageRange(payload, run.inputSha256, start0, run.size);
  if (!answer || !agrees(answer, first)) {
    return rangeFailure(run, "OCR_RESPONSE_INVALID", `OCR response for ${pages} does not hold the page-range contract`, 2, requestId);
  }
  await assertReaderAnswer(run.env, payload, answer.resultSchemaVersion, run.binding);

  const body = new TextEncoder().encode(JSON.stringify({
    schemaVersion: PAGE_RANGE_SCHEMA,
    status: "ok",
    resultSchemaVersion: answer.resultSchemaVersion,
    inputSha256: run.inputSha256,
    pageCount: answer.pageCount,
    pageRange: { start0: answer.start0, end0: answer.end0 },
    pages: answer.pages,
    regions: answer.regions,
    ...(answer.resultSchemaVersion === OCR_RESULT_SCHEMA_V3 ? { recognitionConflictCount: answer.recognitionConflictCount } : {}),
    sourceImmutableKey: run.immutablePdfKey,
    ...run.provenance,
  }));
  try {
    await run.env.FOUNDATION_QUARANTINE.put(key, body, {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { stage: "ocr-page-range" },
      onlyIf: { etagDoesNotMatch: "*" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!/precondition|already exists|conflict/iu.test(message)) {
      return rangeFailure(run, "OCR_PAGES_INCOMPLETE", `${pages} could not be stored`, 0, requestId);
    }
  }
  // As for ocr.json: the durable winner is the answer, never the candidate just sent.
  const durable = await readStoredRange(run, key, start0);
  return durable === "missing"
    ? rangeFailure(run, "OCR_PAGES_INCOMPLETE", `${pages} are not durable after the write`, 0, requestId)
    : durable;
}

async function putProgress(bucket: OcrR2Bucket, key: string, progress: OcrProgressDocument, createOnly = false): Promise<void> {
  await bucket.put(key, new TextEncoder().encode(JSON.stringify(progress)), {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { stage: "ocr-progress" },
    ...(createOnly ? { onlyIf: { etagDoesNotMatch: "*" } } : {}),
  });
}

/**
 * The progress object exists from before the first request to the reader, so a viewer holding a
 * signed URL never gets NoSuchKey while a document is being read. Create-once. Never throws.
 */
export async function startOcrProgress(bucket: OcrR2Bucket, immutablePdfKey: string, inputSha256: string): Promise<void> {
  try {
    await putProgress(bucket, ocrProgressSiblingKey(immutablePdfKey), {
      schemaVersion: OCR_PROGRESS_SCHEMA, sourceImmutableKey: immutablePdfKey, inputSha256,
      state: "reading", pagesRead: 0, pageCount: null, regionsFound: 0, pages: [],
    }, true);
  } catch {
    // Already there, or lost: progress never costs the read.
  }
}

/** R2 takes one write a second per key and refuses the next with 429 (error 10058). */
const PROGRESS_RETRY_MS = 1_100;

/**
 * Moves an existing progress object on. Without one (a segment) nothing is written. Never throws.
 *
 * A change of `state` is the last word on the object, and a Mistral or text-layer read can finish
 * within a second of the write before it, so that one is tried again after the limit has passed.
 * A lost page count in between is replaced by the next write and is not worth waiting for.
 */
export async function updateOcrProgress(
  bucket: OcrR2Bucket, immutablePdfKey: string,
  change: { state?: OcrProgressDocument["state"]; pagesRead?: number; pageCount?: number; regionsFound?: number },
): Promise<void> {
  for (let attempts = change.state ? 3 : 1; attempts > 0; attempts -= 1) {
    try {
      const key = ocrProgressSiblingKey(immutablePdfKey);
      const object = await bucket.get(key);
      if (!object) return;
      const progress = JSON.parse(new TextDecoder().decode(await object.arrayBuffer())) as OcrProgressDocument;
      await putProgress(bucket, key, { ...progress, ...change });
      return;
    } catch {
      // As above.
      if (attempts > 1) await new Promise((resolve) => setTimeout(resolve, PROGRESS_RETRY_MS));
    }
  }
}

/** Every result range mode returns names the ranges it stands on, so a partial read says it is partial. */
async function dispatchOcrRanges(run: RangeRun): Promise<OcrDispatchResult> {
  const ranges: StoredPageRange[] = [];
  const result = await readAndAssembleRanges(run, ranges);
  return { ...result, pageRanges: ranges.map((range) => ({ start0: range.start0, end0: range.end0, sha256: range.storedSha256 })) };
}

async function readAndAssembleRanges(run: RangeRun, ranges: StoredPageRange[]): Promise<OcrDispatchResult> {
  for (let start0 = 0; ranges.length === 0 || start0 < ranges[0].pageCount; start0 += run.size) {
    const range = await obtainRange(run, start0, ranges[0]);
    const failed = "status" in range;
    ocrLog({ log: "ocr_range", start0, end0: failed ? start0 + run.size : range.end0, outcome: failed ? "failed" : "stored",
      reasonCode: failed ? range.reasonCode ?? null : null, requestId: failed ? range.requestId ?? null : null });
    if (failed) return range;
    ranges.push(range);
    await updateOcrProgress(run.env.FOUNDATION_QUARANTINE, run.immutablePdfKey, {
      pagesRead: range.end0, pageCount: range.pageCount,
      regionsFound: ranges.reduce((sum, read) => sum + read.regions.length, 0),
    });
  }

  const { pageCount, resultSchemaVersion } = ranges[0];
  const regions = ranges.flatMap((range) => range.regions).map((region, order) => ({ ...region, order }));
  if (regions.length === 0) {
    // Read in one request, this document is refused with 422: no page has text. Say the same.
    return rangeFailure(run, "OCR_HTTP_REJECTED", "OCR found no text on any page", 2);
  }
  const assembled: QualifiedOcrResult = {
    schemaVersion: resultSchemaVersion,
    status: "ok",
    text: regions.map((region) => region.text).join("\n").trim(),
    pageCount,
    inputSha256: run.inputSha256,
    regions,
    ...(resultSchemaVersion === OCR_RESULT_SCHEMA_V3 ?
      { recognitionConflictCount: ranges.reduce((sum, range) => sum + range.recognitionConflictCount, 0) } : {}),
  };
  // The whole-document bounds on text, regions, identity and conflicts, checked by the
  // whole-document qualifier on the assembled regions seen as one page. Page membership was
  // checked range by range, so the page count is the only bound range mode does not share.
  const onePage = { ...assembled, pageCount: 1, regions: regions.map((region) => ({ ...region, pageIndex0: 0, pageNumber1: 1,
    ...(region.recognitionConflict ? { recognitionConflict: { ...region.recognitionConflict, pageIndex0: 0 } } : {}) })) };
  const bounds = ocrBounds(run.env);
  if (!qualifyOcrResult(onePage, run.inputSha256, "response", bounds)) {
    return rangeFailure(run, "OCR_RESPONSE_INVALID", "assembled OCR exceeds the whole-document bounds", 2);
  }
  const persistedBytes = await persistedOcrBody(assembled, run.immutablePdfKey, run.binding);
  if (persistedBytes.byteLength > bounds.persistedBytes) {
    return rangeFailure(run, "OCR_RESPONSE_INVALID", "assembled OCR exceeds the stored result bound", 2);
  }
  const inspect = (status: "exists" | "written") => inspectAssembledOcr(run, persistedBytes, pageCount, status);
  return run.readOnly ? inspect("exists") : putOcrJsonCreateOnce(run.env, run.ocrKey, persistedBytes, { inputSha256: run.inputSha256 }, inspect);
}

/** The durable ocr.json holds exactly the assembly of its stored ranges, or it is not this document's. */
async function inspectAssembledOcr(
  run: RangeRun, expected: Uint8Array, pageCount: number, status: "exists" | "written",
): Promise<OcrDispatchResult> {
  let bytes: ArrayBuffer;
  try {
    const object = await run.env.FOUNDATION_QUARANTINE.get(run.ocrKey);
    if (!object) throw new Error("missing");
    bytes = await object.arrayBuffer();
  } catch {
    throw new OcrEvidenceRetryableError("persisted OCR cannot be read; retry required");
  }
  const durable = new Uint8Array(bytes);
  if (durable.byteLength !== expected.byteLength || durable.some((byte, index) => byte !== expected[index])) {
    return rangeFailure(run, "OCR_PERSISTED_RESULT_INVALID", "persisted OCR is not the assembly of its page ranges", 2);
  }
  return { status, key: run.ocrKey, inputSha256: run.inputSha256, outputSha256: await sha256DigestHeader(bytes),
    observedPageCount: pageCount, ...run.provenance, computeCredits: 2 };
}
