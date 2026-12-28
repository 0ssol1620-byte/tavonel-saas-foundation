/**
 * Intake parser for native text sources: .md, .txt, .csv, .json, .jsonl
 * (docs/adr/ADR-native-text-source-anchors.md).
 *
 * No upload path calls this. The CDR service reimplements the same rules in Python
 * (`quarantine-sidecar/cdr-cloudrun/text_source.py`); `textSourceFixtures.json` runs in both suites.
 * It does not widen the upload whitelist (that is still
 * `shared/qualifiedDocumentInputs.ts` alone), and it is not a sanitizer proof: it runs no malware
 * scan, which stays the CDR's job and has to happen before these bytes are parsed.
 */
import { normalizeDocumentMimeType, validateQualifiedDocumentInput } from "./qualifiedDocumentInputs";

export const SANITIZED_TEXT_SCHEMA = "tavonel.sanitized_text.v1" as const;
export const MAX_TEXT_SOURCE_BYTES = 5 * 1024 * 1024;
/** Deepest object/array nesting accepted, so both implementations refuse at the same place. */
export const MAX_TEXT_SOURCE_JSON_DEPTH = 256;

export const textSourceInputs = {
  md: { extension: ".md", mimeTypes: ["text/markdown", "text/x-markdown"] },
  txt: { extension: ".txt", mimeTypes: ["text/plain"] },
  csv: { extension: ".csv", mimeTypes: ["text/csv"] },
  json: { extension: ".json", mimeTypes: ["application/json"] },
  jsonl: { extension: ".jsonl", mimeTypes: ["application/jsonl", "application/x-ndjson", "application/x-jsonlines"] },
} as const;

export type TextSourceFormat = keyof typeof textSourceInputs;

export type TextSourceClassification =
  | { valid: true; format: TextSourceFormat; originalFilename: string }
  | { valid: false; code: "INVALID_FILENAME" | "UNQUALIFIED_MIME" | "FILENAME_MIME_MISMATCH" };

/** Classifies client-declared metadata only. */
export function classifyTextSource({
  originalFilename,
  declaredMimeType,
}: {
  originalFilename: string;
  declaredMimeType: string;
}): TextSourceClassification {
  // An empty MIME is never qualified, so this call applies the one set of filename rules
  // (traversal, control and bidi characters, hidden executable extension) and nothing else.
  const filenameCheck = validateQualifiedDocumentInput({ originalFilename, declaredMimeType: "" });
  if (!filenameCheck.valid && filenameCheck.code === "INVALID_FILENAME") return { valid: false, code: "INVALID_FILENAME" };

  const mimeType = normalizeDocumentMimeType(declaredMimeType);
  const format = (Object.keys(textSourceInputs) as TextSourceFormat[]).filter((candidate) =>
    (textSourceInputs[candidate].mimeTypes as readonly string[]).indexOf(mimeType) >= 0)[0];
  if (!format) return { valid: false, code: "UNQUALIFIED_MIME" };
  const filename = originalFilename.normalize("NFC");
  const { extension } = textSourceInputs[format];
  if (filename.toLowerCase().slice(-extension.length) !== extension) return { valid: false, code: "FILENAME_MIME_MISMATCH" };
  return { valid: true, format, originalFilename: filename };
}

export type SanitizedTextManifest = {
  schema: typeof SANITIZED_TEXT_SCHEMA;
  format: TextSourceFormat;
  /** Digest and length of the bytes as uploaded. */
  sourceSha256: string;
  sourceByteLength: number;
  /** Digest and length of the canonical bytes, which are what every anchor points into. */
  sha256: string;
  byteLength: number;
  lineCount: number;
  /** CSV records including the header, or JSONL non-blank lines; null for the other formats. */
  recordCount: number | null;
  bomRemoved: boolean;
  newlinesNormalized: boolean;
};

export type TextSourceRefusal =
  | "SOURCE_EMPTY"
  | "SOURCE_TOO_LARGE"
  | "ENCODING_UNSUPPORTED"
  | "CONTROL_CHARACTER"
  | "JSON_INVALID"
  | "JSONL_INVALID"
  | "JSON_DUPLICATE_KEY"
  | "JSON_TOO_DEEP"
  | "CSV_INVALID";

export type TextSourceParse =
  | { ok: true; canonicalBytes: Uint8Array; text: string; manifest: SanitizedTextManifest }
  | { ok: false; code: TextSourceRefusal; line: number | null };

const refuse = (code: TextSourceRefusal, line: number | null = null): TextSourceParse => ({ ok: false, code, line });

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  let hex = "";
  for (let index = 0; index < digest.length; index += 1) hex += (digest[index]! + 0x100).toString(16).slice(1);
  return `sha256:${hex}`;
}

const lineOf = (text: string, offset: number) => text.slice(0, offset).split("\n").length;

/**
 * Counts RFC 4180 records. A quote opens a quoted field only at the start of a field, a quoted field
 * may hold newlines, and a blank line is a record, so a row number is stable. Ragged rows are kept.
 */
function countCsvRecords(text: string): { records: number } | { errorLine: number } {
  let records = 0;
  let quoted = false;
  let closed = false;
  let fieldStart = true;
  let openedAt = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char !== '"') continue;
      if (text[index + 1] === '"') index += 1;
      else { quoted = false; closed = true; }
    } else if (char === "," || char === "\n") {
      if (char === "\n") records += 1;
      fieldStart = true;
      closed = false;
    } else if (closed) {
      return { errorLine: lineOf(text, index) };
    } else if (char === '"' && fieldStart) {
      quoted = true;
      fieldStart = false;
      openedAt = index;
    } else {
      fieldStart = false;
    }
  }
  if (quoted) return { errorLine: lineOf(text, openedAt) };
  return { records: text.slice(-1) === "\n" ? records : records + 1 };
}

/** End index (the closing quote) of the string opening at `start`, or the text length. */
function stringEnd(json: string, start: number) {
  let index = start + 1;
  while (index < json.length && json[index] !== '"') index += json[index] === "\\" ? 2 : 1;
  return index;
}

function exceedsJsonDepth(json: string) {
  let depth = 0;
  for (let index = 0; index < json.length; index += 1) {
    const char = json[index];
    if (char === '"') index = stringEnd(json, index);
    else if (char === "{" || char === "[") {
      depth += 1;
      if (depth > MAX_TEXT_SOURCE_JSON_DEPTH) return true;
    } else if (char === "}" || char === "]") depth -= 1;
  }
  return false;
}

/** Only for text `JSON.parse` accepted. Keys are compared decoded, so `"a"` and `"\\u0061"` collide. */
function hasDuplicateKey(json: string) {
  const open: (Set<string> | null)[] = [];
  for (let index = 0; index < json.length; index += 1) {
    const char = json[index];
    if (char === "{" || char === "[") open.push(char === "{" ? new Set<string>() : null);
    else if (char === "}" || char === "]") open.pop();
    else if (char === '"') {
      const end = stringEnd(json, index);
      let after = end + 1;
      while (after < json.length && " \t\n\r".indexOf(json[after]!) >= 0) after += 1;
      if (json[after] === ":") {
        const key = JSON.parse(json.slice(index, end + 1)) as string;
        const keys = open[open.length - 1]!;
        if (keys.has(key)) return true;
        keys.add(key);
      }
      index = end;
    }
  }
  return false;
}

/** A JSON value that parses but has a duplicate key is refused: a pointer into it would be ambiguous. */
function jsonProblem(value: string): "INVALID" | "JSON_DUPLICATE_KEY" | "JSON_TOO_DEEP" | null {
  if (exceedsJsonDepth(value)) return "JSON_TOO_DEEP";
  try {
    JSON.parse(value);
  } catch {
    return "INVALID";
  }
  return hasDuplicateKey(value) ? "JSON_DUPLICATE_KEY" : null;
}

/**
 * Turns uploaded bytes into the canonical text artifact and its manifest, or a named refusal.
 * Canonical form: strict UTF-8, no BOM, CRLF and lone CR rewritten to LF. Nothing else is changed --
 * no Unicode normalization and no trimming -- because anchors have to quote the source.
 */
export async function parseTextSource(
  bytes: Uint8Array,
  format: TextSourceFormat,
  { maxBytes = MAX_TEXT_SOURCE_BYTES }: { maxBytes?: number } = {},
): Promise<TextSourceParse> {
  if (bytes.byteLength < 1) return refuse("SOURCE_EMPTY");
  if (bytes.byteLength > maxBytes) return refuse("SOURCE_TOO_LARGE");

  const bomRemoved = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  let decoded: string;
  try {
    // UTF-16 and legacy code pages fail here rather than being guessed at.
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bomRemoved ? bytes.subarray(3) : bytes);
  } catch {
    return refuse("ENCODING_UNSUPPORTED");
  }
  const text = decoded.replace(/\r\n?/g, "\n");
  // Tab and LF are the only control characters a text source may hold; NUL also catches most binaries.
  const control = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.exec(text);
  if (control) return refuse("CONTROL_CHARACTER", lineOf(text, control.index));
  if (!text.trim()) return refuse("SOURCE_EMPTY");

  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();

  let recordCount: number | null = null;
  if (format === "json") {
    const problem = jsonProblem(text);
    if (problem) return refuse(problem === "INVALID" ? "JSON_INVALID" : problem);
  } else if (format === "jsonl") {
    recordCount = 0;
    for (let index = 0; index < lines.length; index += 1) {
      if (!lines[index]!.trim()) continue;
      const problem = jsonProblem(lines[index]!);
      if (problem) return refuse(problem === "INVALID" ? "JSONL_INVALID" : problem, index + 1);
      recordCount += 1;
    }
  } else if (format === "csv") {
    const csv = countCsvRecords(text);
    if ("errorLine" in csv) return refuse("CSV_INVALID", csv.errorLine);
    recordCount = csv.records;
  }

  const canonicalBytes = new TextEncoder().encode(text);
  return {
    ok: true,
    canonicalBytes,
    text,
    manifest: {
      schema: SANITIZED_TEXT_SCHEMA,
      format,
      sourceSha256: await sha256(bytes),
      sourceByteLength: bytes.byteLength,
      sha256: await sha256(canonicalBytes),
      byteLength: canonicalBytes.byteLength,
      lineCount: lines.length,
      recordCount,
      bomRemoved,
      newlinesNormalized: text !== decoded,
    },
  };
}
