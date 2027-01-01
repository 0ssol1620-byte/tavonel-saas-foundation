/**
 * `SourceAnchor`: where in a source a piece of evidence sits (docs/adr/ADR-native-text-source-anchors.md).
 *
 * PR1 of that ADR: types and validators only. No compile, retrieval, viewer or MCP path imports this
 * file yet, so the page-and-box fields those paths carry today are unchanged.
 */

/** `[x0, y0, x1, y1]`, integers on a 0..1000 page grid with positive area: Core's `BBox1000`. */
export type SourceBBox1000 = [number, number, number, number];

export type PdfRegionAnchor = {
  kind: "pdf_region";
  pageIndex0: number;
  pageNumber1: number;
  /** Null where the stored evidence has a page and no box, which retrieval units already allow. */
  bbox1000: SourceBBox1000 | null;
};

/**
 * Lines of the canonical text artifact (`sanitized.utf8`), 1-based and inclusive. Only LF ends a line.
 * `charStart` is a 0-based code point offset into `lineStart`; `charEnd` is an exclusive code point
 * offset into `lineEnd`. They come as a pair or not at all.
 */
export type TextLinesAnchor = {
  kind: "text_lines";
  lineStart: number;
  lineEnd: number;
  charStart?: number;
  charEnd?: number;
  headingPath?: string[];
};

/** CSV records (or sheet rows), 1-based and inclusive; the header record is row 1. */
export type TableRowsAnchor = {
  kind: "table_rows";
  sheetOrFile: string;
  rowStart: number;
  rowEnd: number;
  headers?: string[];
};

/** RFC 6901 pointer; `""` is the whole document. In JSONL it is relative to the record on the named line. */
export type JsonPointerAnchor = {
  kind: "json_pointer";
  pointer: string;
  lineStart?: number;
  lineEnd?: number;
};

export type SourceAnchor = PdfRegionAnchor | TextLinesAnchor | TableRowsAnchor | JsonPointerAnchor;
export type SourceAnchorKind = SourceAnchor["kind"];

export type SourceAnchorRefusal =
  | "ANCHOR_NOT_OBJECT"
  | "ANCHOR_KIND_UNKNOWN"
  | "ANCHOR_FIELD_UNKNOWN"
  | "PAGE_INVALID"
  | "BBOX_INVALID"
  | "LINE_RANGE_INVALID"
  | "CHAR_RANGE_INVALID"
  | "HEADING_PATH_INVALID"
  | "TABLE_NAME_INVALID"
  | "ROW_RANGE_INVALID"
  | "HEADERS_INVALID"
  | "JSON_POINTER_INVALID";

export type SourceAnchorDecision =
  | { valid: true; anchor: SourceAnchor }
  | { valid: false; code: SourceAnchorRefusal };

const FIELDS: Record<SourceAnchorKind, readonly string[]> = {
  pdf_region: ["kind", "pageIndex0", "pageNumber1", "bbox1000"],
  text_lines: ["kind", "lineStart", "lineEnd", "charStart", "charEnd", "headingPath"],
  table_rows: ["kind", "sheetOrFile", "rowStart", "rowEnd", "headers"],
  json_pointer: ["kind", "pointer", "lineStart", "lineEnd"],
};

const MAX_LABEL_LENGTH = 1_024;
const MAX_HEADING_DEPTH = 16;
const MAX_HEADERS = 1_024;
const MAX_POINTER_LENGTH = 2_048;

const refuse = (code: SourceAnchorRefusal): SourceAnchorDecision => ({ valid: false, code });

// A Python producer serializes an unset optional as null, so null and undefined both mean absent.
const absent = (value: unknown): value is null | undefined => value === null || value === undefined;

function isOrdinal(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function isLabel(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_LABEL_LENGTH
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function isBBox1000(value: unknown): value is SourceBBox1000 {
  if (!Array.isArray(value) || value.length !== 4) return false;
  if (!value.every((item) => isOrdinal(item, 0) && item <= 1000)) return false;
  return value[0] < value[2] && value[1] < value[3];
}

/**
 * Validates one untrusted anchor. Strict about unknown fields, as Core's wire models are. The result
 * is a fresh object holding only the declared fields.
 */
export function validateSourceAnchor(input: unknown): SourceAnchorDecision {
  if (!input || typeof input !== "object" || Array.isArray(input)) return refuse("ANCHOR_NOT_OBJECT");
  const value = input as Record<string, unknown>;
  const kind = value.kind;
  if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(FIELDS, kind)) return refuse("ANCHOR_KIND_UNKNOWN");
  const allowed = FIELDS[kind as SourceAnchorKind];
  if (Object.keys(value).some((key) => allowed.indexOf(key) < 0)) return refuse("ANCHOR_FIELD_UNKNOWN");

  switch (kind as SourceAnchorKind) {
    case "pdf_region": {
      const { pageIndex0, pageNumber1, bbox1000 } = value;
      if (!isOrdinal(pageIndex0, 0) || !isOrdinal(pageNumber1, 1) || pageNumber1 !== pageIndex0 + 1) return refuse("PAGE_INVALID");
      if (bbox1000 !== null && !isBBox1000(bbox1000)) return refuse("BBOX_INVALID");
      const box: SourceBBox1000 | null = bbox1000 === null ? null : [bbox1000[0], bbox1000[1], bbox1000[2], bbox1000[3]];
      return { valid: true, anchor: { kind: "pdf_region", pageIndex0, pageNumber1, bbox1000: box } };
    }
    case "text_lines": {
      const { lineStart, lineEnd, charStart, charEnd, headingPath } = value;
      if (!isOrdinal(lineStart, 1) || !isOrdinal(lineEnd, 1) || lineEnd < lineStart) return refuse("LINE_RANGE_INVALID");
      const anchor: TextLinesAnchor = { kind: "text_lines", lineStart, lineEnd };
      if (!absent(charStart) || !absent(charEnd)) {
        if (!isOrdinal(charStart, 0) || !isOrdinal(charEnd, 0) || (lineStart === lineEnd && charEnd <= charStart)) {
          return refuse("CHAR_RANGE_INVALID");
        }
        anchor.charStart = charStart;
        anchor.charEnd = charEnd;
      }
      if (!absent(headingPath)) {
        if (!Array.isArray(headingPath) || headingPath.length > MAX_HEADING_DEPTH || !headingPath.every(isLabel)) {
          return refuse("HEADING_PATH_INVALID");
        }
        anchor.headingPath = headingPath.slice();
      }
      return { valid: true, anchor };
    }
    case "table_rows": {
      const { sheetOrFile, rowStart, rowEnd, headers } = value;
      if (!isLabel(sheetOrFile)) return refuse("TABLE_NAME_INVALID");
      if (!isOrdinal(rowStart, 1) || !isOrdinal(rowEnd, 1) || rowEnd < rowStart) return refuse("ROW_RANGE_INVALID");
      const anchor: TableRowsAnchor = { kind: "table_rows", sheetOrFile, rowStart, rowEnd };
      if (!absent(headers)) {
        // A header cell may be empty or hold a quoted newline, so only its size is bounded.
        if (!Array.isArray(headers) || headers.length > MAX_HEADERS
          || !headers.every((header) => typeof header === "string" && header.length <= MAX_LABEL_LENGTH)) {
          return refuse("HEADERS_INVALID");
        }
        anchor.headers = headers.slice();
      }
      return { valid: true, anchor };
    }
    case "json_pointer": {
      const { pointer, lineStart, lineEnd } = value;
      if (typeof pointer !== "string" || pointer.length > MAX_POINTER_LENGTH
        || !/^(?:\/(?:[^~/]|~[01])*)*$/.test(pointer)) {
        return refuse("JSON_POINTER_INVALID");
      }
      const anchor: JsonPointerAnchor = { kind: "json_pointer", pointer };
      if (!absent(lineStart) || !absent(lineEnd)) {
        if (!isOrdinal(lineStart, 1) || !isOrdinal(lineEnd, 1) || lineEnd < lineStart) return refuse("LINE_RANGE_INVALID");
        anchor.lineStart = lineStart;
        anchor.lineEnd = lineEnd;
      }
      return { valid: true, anchor };
    }
  }
}

/**
 * Reads the page-and-box fields stored today as a `pdf_region`. Nothing is rewritten: rows without a
 * `source_anchor` keep their columns, and a reader derives the anchor from them. Evidence with no
 * page has no anchor and is refused.
 */
export function pdfRegionFromLegacy(region: {
  pageIndex0?: number | null;
  pageNumber1?: number | null;
  bbox1000?: readonly number[] | null;
}): SourceAnchorDecision {
  const pageNumber1 = region.pageNumber1;
  if (!isOrdinal(pageNumber1, 1)) return refuse("PAGE_INVALID");
  return validateSourceAnchor({
    kind: "pdf_region",
    pageIndex0: region.pageIndex0 ?? pageNumber1 - 1,
    pageNumber1,
    bbox1000: region.bbox1000 ?? null,
  });
}

/** The citation label of a native text anchor (ADR §6): `lines 12-18 · Setup > Install`, `ledger.csv rows 4-9`, `/items/3/price (line 12)`. */
export function sourceAnchorLabel(anchor: TextLinesAnchor | TableRowsAnchor | JsonPointerAnchor): string {
  const range = (one: string, start: number, end: number) => (start === end ? `${one} ${start}` : `${one}s ${start}-${end}`);
  if (anchor.kind === "text_lines") {
    const lines = range("line", anchor.lineStart, anchor.lineEnd);
    return anchor.headingPath?.length ? `${lines} · ${anchor.headingPath.join(" > ")}` : lines;
  }
  if (anchor.kind === "table_rows") return `${anchor.sheetOrFile} ${range("row", anchor.rowStart, anchor.rowEnd)}`;
  const pointer = anchor.pointer === "" ? "whole document" : anchor.pointer;
  return anchor.lineStart !== undefined && anchor.lineEnd !== undefined
    ? `${pointer} (${range("line", anchor.lineStart, anchor.lineEnd)})` : pointer;
}

/*
  Narrows read-model evidence to the rows that are on a page. It lives here, with no imports, because
  client components need it and `world-read-model.ts` is server code.
*/
export function isPageEvidence<T extends { page: number | null }>(evidence: T): evidence is Extract<T, { page: number }> {
  return evidence.page !== null;
}
