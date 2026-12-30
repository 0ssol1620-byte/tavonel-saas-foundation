import { PermanentReject } from "./errors";

export const SOURCE_KEY_PATTERN = /^quarantine\/([^/]+)\/([^/]+)\/source$/;
export const MAX_SOURCE_BYTES = 5 * 1024 * 1024;
/**
 * D1 stage 1 (PROGRAM-2026-11-04 §4.D, "단계 1: 25 MiB / 200쪽"), read only when the worker runs
 * with TAVONEL_INTAKE_CEILING_STAGE=1. Both copies are pinned by intake-ceiling-cross-tree.test.ts.
 */
export const STAGE_1_MAX_SOURCE_BYTES = 25 * 1024 * 1024;

/** "1b" is the bytes-only stage (25 MiB, 80 pages): stage 1's source bytes with every stage-0 bound after them. */
export type IntakeCeilingStage = "0" | "1" | "1b";

/** Unset is stage 0. Any other value is null: the caller refuses rather than guessing a ceiling. */
export function intakeCeilingStage(env: { TAVONEL_INTAKE_CEILING_STAGE?: string }): IntakeCeilingStage | null {
  const raw = (env.TAVONEL_INTAKE_CEILING_STAGE ?? "").trim() || "0";
  return raw === "0" || raw === "1" || raw === "1b" ? raw : null;
}

/**
 * One extension per accepted MIME, for an object that arrived without a filename.
 *
 * Held to `shared/capabilityInputs.generated.json` by `keys.test.ts`: this map and the Cloud Run
 * service's `ALLOWED_INPUTS` are the two places that actually refuse a byte, and neither can
 * import the site's capability manifest -- one is a separate Worker bundle, the other is Python.
 * They agreed by memory until a test said so.
 */
export const MIME_FALLBACK_EXTENSION: Record<string, string> = {
  "application/pdf": ".pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/vnd.oasis.opendocument.text": ".odt",
  "application/vnd.oasis.opendocument.spreadsheet": ".ods",
  "application/vnd.oasis.opendocument.presentation": ".odp",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/tiff": ".tiff",
  "image/gif": ".gif",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "text/html": ".html",
};

export type SourceKeyParts = {
  workspaceId: string;
  documentId: string;
};

export function parseQuarantineSourceKey(objectKey: string): SourceKeyParts | null {
  const match = SOURCE_KEY_PATTERN.exec(objectKey);
  if (!match) {
    return null;
  }
  return { workspaceId: match[1], documentId: match[2] };
}

export function isQuarantineSourceKey(objectKey: string): boolean {
  return parseQuarantineSourceKey(objectKey) !== null;
}

export function hasForbiddenPath(objectKey: string): boolean {
  return objectKey.split("/").some((part) => part === "synthetic" || part.includes("tavonel-prod"));
}

export function assertProcessableSourceKey(objectKey: string): SourceKeyParts {
  const parts = parseQuarantineSourceKey(objectKey);
  if (!parts) {
    throw new PermanentReject("object key is not a Foundation quarantine source object");
  }
  if (hasForbiddenPath(objectKey)) {
    throw new PermanentReject("object key is not allowed on the Foundation CDR worker");
  }
  return parts;
}

export function versionKeyFromOutputSha256(outputSha256: string): string {
  const hex = outputSha256.trim().toLowerCase().replace(/^sha256:/u, "");
  if (!/^[a-f0-9]+$/u.test(hex) || hex.length < 32) {
    throw new PermanentReject("CDR output digest is invalid");
  }
  return hex.length > 64 ? hex.slice(0, 32) : hex;
}

export function immutableObjectKey(workspaceId: string, documentId: string, outputSha256: string): string {
  const versionKey = versionKeyFromOutputSha256(outputSha256);
  return `immutable/${workspaceId}/${workspaceId}/${documentId}/${versionKey}/sanitized.pdf`;
}

/*
  A segmented source's objects (sanitize.ts, "Segmented sources"). All of them sit under the
  source's own `immutable/<ws>/<ws>/<doc>/` prefix, so a deletion of the document removes them, and
  none of them has the `<doc>/<version>/<file>` shape the site lists as a document.
*/
function segmentsPrefix(workspaceId: string, documentId: string): string {
  return `immutable/${workspaceId}/${workspaceId}/${documentId}/segments/`;
}

export function segmentPlanKey(workspaceId: string, documentId: string): string {
  return `${segmentsPrefix(workspaceId, documentId)}plan.json`;
}

export function segmentManifestKey(workspaceId: string, documentId: string): string {
  return `${segmentsPrefix(workspaceId, documentId)}manifest.json`;
}

export function segmentRangePrefix(workspaceId: string, documentId: string, start0: number, end0: number): string {
  if (!Number.isSafeInteger(start0) || !Number.isSafeInteger(end0) || start0 < 0 || end0 <= start0) {
    throw new PermanentReject("segment page range is invalid");
  }
  return `${segmentsPrefix(workspaceId, documentId)}${start0}-${end0}/`;
}

export function segmentImmutableKey(
  workspaceId: string, documentId: string, start0: number, end0: number, outputSha256: string,
): string {
  return `${segmentRangePrefix(workspaceId, documentId, start0, end0)}${versionKeyFromOutputSha256(outputSha256)}/sanitized.pdf`;
}

export function ocrSiblingKey(immutablePdfKey: string): string {
  if (!immutablePdfKey.endsWith("/sanitized.pdf")) {
    throw new PermanentReject("immutable PDF key is not a sanitized.pdf object");
  }
  return `${immutablePdfKey.slice(0, -"/sanitized.pdf".length)}/ocr.json`;
}

/**
 * Where one page range of an OCR reading is kept, create-once (table/limits design A4.1).
 *
 * `start0` and `end0` are the range that was asked for, 0-based and end-exclusive, so a
 * redelivery finds the same key before it knows the page count. The last range of a document
 * stops at its last page; the object records the pages actually read. `ocr.json` is assembled
 * from these and stays the record everything downstream reads.
 */
export function ocrPageRangeSiblingKey(immutablePdfKey: string, start0: number, end0: number): string {
  if (!immutablePdfKey.endsWith("/sanitized.pdf")) {
    throw new PermanentReject("immutable PDF key is not a sanitized.pdf object");
  }
  if (!Number.isSafeInteger(start0) || !Number.isSafeInteger(end0) || start0 < 0 || end0 <= start0) {
    throw new PermanentReject("OCR page range is invalid");
  }
  return `${immutablePdfKey.slice(0, -"/sanitized.pdf".length)}/ocr-pages/${start0}-${end0}.json`;
}

/**
 * Where the live reading is reported.
 *
 * This object is deliberately *not* a sibling receipt in the sense the others are. It is mutable,
 * it is overwritten as the read progresses, and it is not evidence of anything: `ocr.json` is the
 * record, and it is still written create-once. The name says so, so that nobody later mistakes it
 * for part of the immutable set.
 */
export function ocrProgressSiblingKey(immutablePdfKey: string): string {
  if (!immutablePdfKey.endsWith("/sanitized.pdf")) {
    throw new PermanentReject("immutable PDF key is not a sanitized.pdf object");
  }
  return `${immutablePdfKey.slice(0, -"/sanitized.pdf".length)}/ocr-progress.json`;
}

export function cdrReceiptSiblingKey(immutablePdfKey: string): string {
  if (!immutablePdfKey.endsWith("/sanitized.pdf")) {
    throw new PermanentReject("immutable PDF key is not a sanitized.pdf object");
  }
  return `${immutablePdfKey.slice(0, -"/sanitized.pdf".length)}/cdr-receipt.json`;
}

export function ocrReviewSiblingKey(immutablePdfKey: string): string {
  if (!immutablePdfKey.endsWith("/sanitized.pdf")) {
    throw new PermanentReject("immutable PDF key is not a sanitized.pdf object");
  }
  return `${immutablePdfKey.slice(0, -"/sanitized.pdf".length)}/ocr-review.json`;
}

/*
  Native text artifacts (docs/adr/ADR-native-text-source-anchors.md §2). Used only when TAVONEL_CDR_NATIVE_TEXT is "1".
  They are separate from the `sanitized.pdf` functions above, which keep refusing a text key: that
  refusal is what keeps segmentation, OCR dispatch and progress away from a text artifact.
*/
export function textArtifactKey(workspaceId: string, documentId: string, canonicalSha256: string): string {
  const versionKey = versionKeyFromOutputSha256(canonicalSha256);
  return `immutable/${workspaceId}/${workspaceId}/${documentId}/${versionKey}/sanitized.utf8`;
}

function textSiblingKey(immutableTextKey: string, name: "text-manifest.json" | "cdr-receipt.json"): string {
  if (!immutableTextKey.endsWith("/sanitized.utf8")) {
    throw new PermanentReject("immutable text key is not a sanitized.utf8 object");
  }
  return `${immutableTextKey.slice(0, -"/sanitized.utf8".length)}/${name}`;
}

export function textManifestSiblingKey(immutableTextKey: string): string {
  return textSiblingKey(immutableTextKey, "text-manifest.json");
}

export function textCdrReceiptSiblingKey(immutableTextKey: string): string {
  return textSiblingKey(immutableTextKey, "cdr-receipt.json");
}

export function extractObjectKey(body: unknown): string | null {
  let value: unknown = body;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    try {
      value = JSON.parse(trimmed) as unknown;
    } catch {
      return trimmed.includes("/") ? trimmed : null;
    }
  }
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.key === "string" && record.key.length > 0) {
    return record.key;
  }
  const object = record.object;
  if (object && typeof object === "object") {
    const inner = object as Record<string, unknown>;
    if (typeof inner.key === "string" && inner.key.length > 0) {
      return inner.key;
    }
    const nested = inner.object;
    if (nested && typeof nested === "object") {
      const nestedKey = (nested as Record<string, unknown>).key;
      if (typeof nestedKey === "string" && nestedKey.length > 0) {
        return nestedKey;
      }
    }
  }
  return null;
}

export function sourcePartFromR2Object(object: {
  httpMetadata?: { contentType?: string; contentDisposition?: string };
  customMetadata?: Record<string, string>;
}): { filename: string; contentType: string } {
  const contentType = object.httpMetadata?.contentType?.split(";")[0]?.trim() || "application/pdf";
  const disposition = object.httpMetadata?.contentDisposition || "";
  const filenameStar = /filename\*=UTF-8''([^;]+)/iu.exec(disposition);
  const filenameQuoted = /filename="([^"]+)"/iu.exec(disposition);
  const filenameBare = /filename=([^;]+)/iu.exec(disposition);
  const fromDisposition = filenameStar?.[1]
    ? decodeURIComponent(filenameStar[1])
    : filenameQuoted?.[1] || filenameBare?.[1]?.trim();
  const fromCustom = object.customMetadata?.filename || object.customMetadata?.originalFilename;
  // Managed connectors and older browser uploads may not carry filename metadata. Never
  // mislabel a qualified Office/image object as PDF: the CDR validates filename and MIME
  // together, so that old fallback silently turned a successful intake into a permanent reject.
  const rawName = fromDisposition || fromCustom || `source${MIME_FALLBACK_EXTENSION[contentType] ?? ".bin"}`;
  const filename = rawName.replaceAll("\\", "/").split("/").pop() || "source.pdf";
  return { filename, contentType };
}
