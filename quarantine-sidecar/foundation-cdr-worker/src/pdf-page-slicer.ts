/*
 * Page-range slicer for CDR output (split-transmission Jev leg, 2026-12-15). Read-only parsing of ONE
 * shape, and a refusal of everything else.
 *
 * Why this shape: the CDR service writes its sanitized PDF with pdfium (quarantine-sidecar/cdr-cloudrun/app.py:
 * _new_pdf_document / import_pages / _join_pdf_ranges / document.save). Observed by running that same call
 * sequence locally (pypdfium2, FPDF_CreateNewDocument + import_pages + save): a CLASSIC xref table (no xref
 * stream, no /ObjStm), "xref ... trailer ... startxref N %%EOF", one Catalog (/Pages, /Type only), one flat
 * /Pages node (/Count, /Kids, /Type only), and per page a /Page dict (own /MediaBox and /Resources, /Parent),
 * a /Contents stream, an /ExtGState and an image XObject, laid out contiguously. No shared fonts or images.
 * So a page is a small closed set of objects and a chunk's size is the sum of its objects' byte extents.
 *
 * What it does: parse that structure through ranged reads (a PdfByteSource, R2 range reads in the worker),
 * plan chunks of at most `maxChunkBytes`, and write each chunk as a NEW valid PDF: fresh header, the original
 * object bytes copied verbatim (no re-encoding; object numbers kept, so the page dicts and their /Parent
 * reference stay byte-identical), a rewritten Catalog and /Pages node (/Count and /Kids of the chunk), a new
 * classic xref (sparse, one subsection per run of consecutive object numbers) and trailer.
 *
 * What it refuses (PdfSliceError, never a silent fallback): not a PDF / truncated, /Encrypt, an xref stream or
 * hybrid /XRefStm, /Prev (incremental update), a Catalog or /Pages node with any key other than the expected
 * ones (inherited /Resources, /MediaBox, /Rotate, names, outlines...), a non-flat page tree, references from a
 * page to the Catalog, the page tree or another page, an object whose bytes do not start with "N 0 obj" or end
 * with "endobj", a generation other than 0, a page over `maxChunkBytes`, too many pages, anything unparsable.
 *
 * Memory model (a model, NOT measured): planning holds the xref table (20 B per object, a few hundred KiB at
 * most; capped) plus 8 KiB windows (the last 8 kept); no image bytes are read while planning. Building one
 * chunk holds the chunk's output buffer C (<= maxChunkBytes) plus one 4 MiB read block. The caller then makes a
 * Blob from it (second copy) and fetch serializes the multipart body (third), so a 17 MiB chunk is about
 * 3C = 51 MiB worst case before the JS heap; the Uint8Array from here should be dropped once the Blob exists.
 * Subrequest model: planning is about one ranged read per page (+ ~4), building one read per 4 MiB block of a
 * contiguous run; at the 400-page cap that stays far below the 1000 subrequests a paid Worker invocation allows.
 */

export type PdfSliceErrorCode =
  | "NOT_A_PDF" | "TRUNCATED" | "ENCRYPTED" | "XREF_NOT_CLASSIC" | "XREF_INVALID" | "INCREMENTAL_UPDATE"
  | "UNSUPPORTED_STRUCTURE" | "OBJECT_INVALID" | "PAGE_TOO_LARGE" | "TOO_MANY_PAGES" | "SOURCE_READ_FAILED" | "SELF_CHECK_FAILED";

export class PdfSliceError extends Error {
  constructor(readonly code: PdfSliceErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "PdfSliceError";
  }
}

export interface PdfByteSource {
  readonly size: number;
  /** Exactly `length` bytes at `offset`; any shortfall is the source's error to raise (or the slicer's SOURCE_READ_FAILED). */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export const SLICER_MAX_PAGES = 400;
const MAX_XREF_BYTES = 4 * 1024 * 1024;
const MAX_OBJECTS = 100_000;
const HEAD_WINDOW = 8 * 1024;
const HEAD_WINDOW_MAX = 1024 * 1024;
const HEAD_REUSE_MIN = 1024;
const WINDOW_CACHE = 8;
const READ_BLOCK = 4 * 1024 * 1024;
const MAX_CLOSURE_OBJECTS = 64;
const MAX_DEPTH = 64;
const MAX_ARRAY_ITEMS = 5000;
/** Ranged reads planning may spend: ~1 per page for CDR output; a hostile file cannot run the subrequest budget down. */
const MAX_PLAN_READS = 900;

export interface PdfPagePlan {
  readonly pageIndex: number;
  readonly objectNumber: number;
  /** Every object the page needs, itself included, ascending. */
  readonly closure: readonly number[];
}

export interface PdfChunkPlan {
  readonly index: number;
  /** Pages in the parent before this chunk. */
  readonly pageOffset: number;
  readonly pageCount: number;
  readonly pages: readonly PdfPagePlan[];
  /** Exact size of the PDF `buildPdfChunk` writes. */
  readonly byteLength: number;
}

export interface PdfSlicePlan {
  readonly parentBytes: number;
  readonly parentPageCount: number;
  readonly rootObject: number;
  readonly pagesObject: number;
  /** Byte extent of every in-use parent object ([offset, end) in the parent). */
  readonly extents: ReadonlyMap<number, { readonly offset: number; readonly end: number }>;
  readonly chunks: readonly PdfChunkPlan[];
}

// ---------------------------------------------------------------------------------------------------------
// Text and value parsing
// ---------------------------------------------------------------------------------------------------------

function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192) as unknown as number[]);
  }
  return out;
}

/** The window ended inside a value: retry with a bigger one (only when the window was cut short). */
class Incomplete extends Error {}

type PdfValue =
  | { kind: "ref"; num: number; gen: number }
  | { kind: "name"; name: string }
  | { kind: "dict"; map: Map<string, PdfValue> }
  | { kind: "array"; items: PdfValue[] }
  | { kind: "int"; value: number }
  | { kind: "other" };

const isWs = (ch: string) => ch === " " || ch === "\n" || ch === "\r" || ch === "\t" || ch === "\f" || ch === "\0";
const isDelim = (ch: string) => "()<>[]{}/%".includes(ch);
const isRegular = (ch: string | undefined) => ch !== undefined && !isWs(ch) && !isDelim(ch);

class Cursor {
  i = 0;
  constructor(readonly s: string) {}
  skipWs(): void {
    for (;;) {
      const ch = this.s[this.i];
      if (ch !== undefined && isWs(ch)) this.i += 1;
      else if (ch === "%") {
        while (this.i < this.s.length && this.s[this.i] !== "\n" && this.s[this.i] !== "\r") this.i += 1;
      } else return;
    }
  }
  token(): string {
    const start = this.i;
    while (isRegular(this.s[this.i])) this.i += 1;
    return this.s.slice(start, this.i);
  }
}

function parseValue(c: Cursor, depth: number): PdfValue {
  if (depth > MAX_DEPTH) throw new PdfSliceError("OBJECT_INVALID", "nesting too deep");
  c.skipWs();
  if (c.i >= c.s.length) throw new Incomplete();
  const ch = c.s[c.i];
  if (ch === "<" && c.s[c.i + 1] === "<") {
    c.i += 2;
    const map = new Map<string, PdfValue>();
    for (;;) {
      c.skipWs();
      if (c.i >= c.s.length) throw new Incomplete();
      if (c.s.startsWith(">>", c.i)) { c.i += 2; return { kind: "dict", map }; }
      if (c.s[c.i] !== "/") throw new PdfSliceError("OBJECT_INVALID", "dictionary key is not a name");
      c.i += 1;
      const key = c.token();
      map.set(key, parseValue(c, depth + 1));
    }
  }
  if (ch === "<") {
    const close = c.s.indexOf(">", c.i);
    if (close < 0) throw new Incomplete();
    c.i = close + 1;
    return { kind: "other" };
  }
  if (ch === "[") {
    c.i += 1;
    const items: PdfValue[] = [];
    for (;;) {
      c.skipWs();
      if (c.i >= c.s.length) throw new Incomplete();
      if (c.s[c.i] === "]") { c.i += 1; return { kind: "array", items }; }
      if (items.length >= MAX_ARRAY_ITEMS) throw new PdfSliceError("OBJECT_INVALID", "array too long");
      items.push(parseValue(c, depth + 1));
    }
  }
  if (ch === "(") {
    let nesting = 0;
    for (; c.i < c.s.length; c.i += 1) {
      const cur = c.s[c.i];
      if (cur === "\\") c.i += 1;
      else if (cur === "(") nesting += 1;
      else if (cur === ")") { nesting -= 1; if (nesting === 0) { c.i += 1; return { kind: "other" }; } }
    }
    throw new Incomplete();
  }
  if (ch === "/") {
    c.i += 1;
    return { kind: "name", name: c.token() };
  }
  const token = c.token();
  if (!token) throw new PdfSliceError("OBJECT_INVALID", "unexpected delimiter");
  if (/^\d+$/u.test(token)) {
    // "N G R" is a reference; anything else that starts with an integer is that integer.
    const save = c.i;
    c.skipWs();
    const gen = c.token();
    if (/^\d+$/u.test(gen)) {
      c.skipWs();
      if (c.s[c.i] === "R" && !isRegular(c.s[c.i + 1])) {
        if (c.i + 1 >= c.s.length) throw new Incomplete();
        c.i += 1;
        return { kind: "ref", num: Number(token), gen: Number(gen) };
      }
      if (c.i >= c.s.length) throw new Incomplete();
    } else if (c.i >= c.s.length) throw new Incomplete();
    c.i = save;
    return { kind: "int", value: Number(token) };
  }
  return { kind: "other" };
}

type ParsedObject = { value: PdfValue; stream: boolean };

function parseObjectText(num: number, text: string): ParsedObject {
  const head = /^(\d+)[\0\t\n\f\r ]+(\d+)[\0\t\n\f\r ]+obj(?![A-Za-z])/u.exec(text);
  if (!head) throw new PdfSliceError("OBJECT_INVALID", `object ${num} does not start with "N G obj"`);
  if (Number(head[1]) !== num || Number(head[2]) !== 0) {
    throw new PdfSliceError("OBJECT_INVALID", `object ${num} header names ${head[1]} ${head[2]}`);
  }
  const c = new Cursor(text);
  c.i = head[0].length;
  const value = parseValue(c, 0);
  c.skipWs();
  if (c.i >= c.s.length) throw new Incomplete();
  if (c.s.startsWith("stream", c.i)) return { value, stream: true };
  if (c.s.startsWith("endobj", c.i)) return { value, stream: false };
  // The window may end inside the keyword itself: ask for a bigger one rather than refuse a good object.
  if (c.s.length - c.i < 6) throw new Incomplete();
  throw new PdfSliceError("OBJECT_INVALID", `object ${num} has no stream or endobj after its value`);
}

function refsOf(value: PdfValue, skipKey: string | null, into: Array<{ num: number; gen: number }>): void {
  if (value.kind === "ref") into.push(value);
  else if (value.kind === "array") for (const item of value.items) refsOf(item, skipKey, into);
  else if (value.kind === "dict") {
    for (const [key, item] of value.map) if (key !== skipKey) refsOf(item, skipKey, into);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Structure
// ---------------------------------------------------------------------------------------------------------

const asBytes = (text: string) => Uint8Array.from(text, (ch) => ch.charCodeAt(0) & 0xff);

async function readExact(source: PdfByteSource, offset: number, length: number): Promise<Uint8Array> {
  if (length === 0) return new Uint8Array(0);
  if (offset < 0 || length < 0 || offset + length > source.size) throw new PdfSliceError("TRUNCATED", "read outside the file");
  let bytes: Uint8Array;
  try {
    bytes = await source.read(offset, length);
  } catch (error) {
    if (error instanceof PdfSliceError) throw error;
    throw new PdfSliceError("SOURCE_READ_FAILED", "ranged read failed");
  }
  if (bytes.byteLength !== length) throw new PdfSliceError("SOURCE_READ_FAILED", "ranged read returned the wrong length");
  return bytes;
}

type Extent = { offset: number; end: number };

interface ParsedPdf {
  extents: Map<number, Extent>;
  rootObject: number;
  pagesObject: number;
  pages: PdfPagePlan[];
}

async function parsePdf(source: PdfByteSource): Promise<ParsedPdf> {
  if (!Number.isSafeInteger(source.size) || source.size < 32) throw new PdfSliceError("NOT_A_PDF", "too small");
  const head = latin1(await readExact(source, 0, 8));
  if (!head.startsWith("%PDF-")) throw new PdfSliceError("NOT_A_PDF", "no %PDF- header");

  const tailLength = Math.min(source.size, 1024);
  const tail = latin1(await readExact(source, source.size - tailLength, tailLength));
  const sx = tail.lastIndexOf("startxref");
  if (sx < 0) throw new PdfSliceError("TRUNCATED", "no startxref");
  const sxMatch = /^startxref[\0\t\n\f\r ]+(\d+)[\0\t\n\f\r ]+%%EOF/u.exec(tail.slice(sx));
  if (!sxMatch) throw new PdfSliceError("TRUNCATED", "startxref is not followed by an offset and %%EOF");
  const xrefOffset = Number(sxMatch[1]);
  if (!Number.isSafeInteger(xrefOffset) || xrefOffset < 8 || xrefOffset >= source.size) {
    throw new PdfSliceError("XREF_INVALID", "startxref points outside the file");
  }
  const xrefLength = source.size - xrefOffset;
  if (xrefLength > MAX_XREF_BYTES) throw new PdfSliceError("XREF_INVALID", "xref section too large");
  const xref = latin1(await readExact(source, xrefOffset, xrefLength));
  if (!/^xref[\0\t\n\f\r ]/u.test(xref)) {
    throw new PdfSliceError(/^\d+[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+obj/u.test(xref) ? "XREF_NOT_CLASSIC" : "XREF_INVALID", "no classic xref table at startxref");
  }

  const c = new Cursor(xref);
  c.i = 4;
  const entries = new Map<number, { offset: number; gen: number }>();
  const entryRe = /[\0\t\n\f\r ]*(\d{10}) (\d{5}) ([nf])/uy;
  for (;;) {
    c.skipWs();
    if (xref.startsWith("trailer", c.i)) { c.i += 7; break; }
    const startToken = c.token();
    c.skipWs();
    const countToken = c.token();
    if (!/^\d+$/u.test(startToken) || !/^\d+$/u.test(countToken)) throw new PdfSliceError("XREF_INVALID", "bad xref subsection header");
    const start = Number(startToken);
    const count = Number(countToken);
    if (entries.size + count > MAX_OBJECTS || start + count > MAX_OBJECTS * 4) throw new PdfSliceError("XREF_INVALID", "too many xref entries");
    for (let k = 0; k < count; k += 1) {
      entryRe.lastIndex = c.i;
      const m = entryRe.exec(xref);
      if (!m) throw new PdfSliceError("XREF_INVALID", "malformed xref entry");
      c.i = entryRe.lastIndex;
      if (m[3] === "n") {
        const offset = Number(m[1]);
        if (offset < 8 || offset >= xrefOffset) throw new PdfSliceError("XREF_INVALID", "xref entry outside the body");
        if (entries.has(start + k)) throw new PdfSliceError("XREF_INVALID", "object listed twice");
        entries.set(start + k, { offset, gen: Number(m[2]) });
      }
    }
  }
  const trailerStart = c.i;
  const startx = xref.indexOf("startxref", trailerStart);
  if (startx < 0) throw new PdfSliceError("TRUNCATED", "no startxref after the trailer");
  const trailerText = xref.slice(trailerStart, startx);
  if (/\/Encrypt\b/u.test(trailerText)) throw new PdfSliceError("ENCRYPTED", "trailer has /Encrypt");
  if (/\/XRefStm\b/u.test(trailerText)) throw new PdfSliceError("XREF_NOT_CLASSIC", "hybrid xref");
  if (/\/Prev\b/u.test(trailerText)) throw new PdfSliceError("INCREMENTAL_UPDATE", "trailer has /Prev");
  const trailer = parseValue(new Cursor(trailerText), 0);
  const rootRef = trailer.kind === "dict" ? trailer.map.get("Root") : undefined;
  if (!rootRef || rootRef.kind !== "ref" || rootRef.gen !== 0) throw new PdfSliceError("XREF_INVALID", "trailer has no /Root reference");
  const rootObject = rootRef.num;

  // Object byte extents: from its offset to the next object's offset (or the xref table).
  const byOffset = [...entries.entries()].sort((a, b) => a[1].offset - b[1].offset);
  const extents = new Map<number, Extent>();
  for (let k = 0; k < byOffset.length; k += 1) {
    const [num, entry] = byOffset[k];
    const end = k + 1 < byOffset.length ? byOffset[k + 1][1].offset : xrefOffset;
    if (end <= entry.offset) throw new PdfSliceError("XREF_INVALID", "two objects share an offset");
    if (entry.gen !== 0) throw new PdfSliceError("OBJECT_INVALID", `object ${num} has generation ${entry.gen}`);
    extents.set(num, { offset: entry.offset, end });
  }

  // Ranged object reads. Windows are kept so the objects of one page (contiguous in CDR output) cost one read.
  const windows: Array<{ start: number; bytes: Uint8Array }> = [];
  let planReads = 0;
  const window = async (offset: number, wanted: number, extentEnd: number): Promise<Uint8Array> => {
    for (const w of windows) {
      const wEnd = w.start + w.bytes.byteLength;
      if (w.start <= offset && wEnd >= Math.min(offset + wanted, extentEnd) ) return w.bytes.subarray(offset - w.start);
      if (w.start <= offset && wEnd - offset >= HEAD_REUSE_MIN && wanted <= HEAD_WINDOW) return w.bytes.subarray(offset - w.start);
    }
    if (++planReads > MAX_PLAN_READS) throw new PdfSliceError("UNSUPPORTED_STRUCTURE", "too many ranged reads to plan this file");
    const length = Math.min(wanted, source.size - offset); // may run into the next objects: that is what lets one read serve a whole page
    const bytes = await readExact(source, offset, length);
    windows.push({ start: offset, bytes });
    if (windows.length > WINDOW_CACHE) windows.shift();
    return bytes;
  };
  const parsed = new Map<number, ParsedObject>();
  const parseObject = async (num: number): Promise<ParsedObject> => {
    const done = parsed.get(num);
    if (done) return done;
    const extent = extents.get(num);
    if (!extent) throw new PdfSliceError("OBJECT_INVALID", `object ${num} is not in the xref`);
    const available = extent.end - extent.offset;
    for (let wanted = HEAD_WINDOW; ; wanted *= 8) {
      const bytes = await window(extent.offset, wanted, extent.end);
      const slice = bytes.subarray(0, Math.min(bytes.byteLength, wanted));
      const truncated = slice.byteLength < available;
      try {
        const object = parseObjectText(num, latin1(slice));
        parsed.set(num, object);
        return object;
      } catch (error) {
        if (!(error instanceof Incomplete)) throw error;
        if (!truncated || wanted >= HEAD_WINDOW_MAX) throw new PdfSliceError("OBJECT_INVALID", `object ${num} head is not parsable`);
      }
    }
  };

  const catalog = await parseObject(rootObject);
  if (catalog.stream || catalog.value.kind !== "dict") throw new PdfSliceError("UNSUPPORTED_STRUCTURE", "Catalog is not a dictionary");
  const catalogKeys = [...catalog.value.map.keys()].sort().join(",");
  const catalogType = catalog.value.map.get("Type");
  const pagesRef = catalog.value.map.get("Pages");
  if (catalogKeys !== "Pages,Type" || catalogType?.kind !== "name" || catalogType.name !== "Catalog" || pagesRef?.kind !== "ref" || pagesRef.gen !== 0) {
    throw new PdfSliceError("UNSUPPORTED_STRUCTURE", "Catalog must hold only /Type /Catalog and /Pages");
  }
  const pagesObject = pagesRef.num;
  const pagesNode = await parseObject(pagesObject);
  if (pagesNode.stream || pagesNode.value.kind !== "dict") throw new PdfSliceError("UNSUPPORTED_STRUCTURE", "/Pages is not a dictionary");
  const pagesKeys = [...pagesNode.value.map.keys()].sort().join(",");
  const pagesType = pagesNode.value.map.get("Type");
  const kids = pagesNode.value.map.get("Kids");
  const count = pagesNode.value.map.get("Count");
  if (pagesKeys !== "Count,Kids,Type" || pagesType?.kind !== "name" || pagesType.name !== "Pages" || kids?.kind !== "array" || count?.kind !== "int") {
    throw new PdfSliceError("UNSUPPORTED_STRUCTURE", "/Pages must be a flat node with only /Type, /Kids and /Count (no inherited attributes)");
  }
  if (kids.items.length < 1 || kids.items.length !== count.value) throw new PdfSliceError("UNSUPPORTED_STRUCTURE", "/Count does not match /Kids");
  if (kids.items.length > SLICER_MAX_PAGES) throw new PdfSliceError("TOO_MANY_PAGES", `${kids.items.length} pages`);
  const pageNumbers: number[] = [];
  for (const kid of kids.items) {
    if (kid.kind !== "ref" || kid.gen !== 0) throw new PdfSliceError("UNSUPPORTED_STRUCTURE", "/Kids holds a non-reference");
    pageNumbers.push(kid.num);
  }
  const pageSet = new Set(pageNumbers);
  if (pageSet.size !== pageNumbers.length || pageSet.has(rootObject) || pageSet.has(pagesObject)) {
    throw new PdfSliceError("UNSUPPORTED_STRUCTURE", "/Kids repeats an object or names the tree itself");
  }

  const pages: PdfPagePlan[] = [];
  for (let pageIndex = 0; pageIndex < pageNumbers.length; pageIndex += 1) {
    const pageNumber = pageNumbers[pageIndex];
    const page = await parseObject(pageNumber);
    if (page.stream || page.value.kind !== "dict") throw new PdfSliceError("UNSUPPORTED_STRUCTURE", `page ${pageIndex} is not a dictionary`);
    const pageType = page.value.map.get("Type");
    const parent = page.value.map.get("Parent");
    if (pageType?.kind !== "name" || pageType.name !== "Page") throw new PdfSliceError("UNSUPPORTED_STRUCTURE", `kid ${pageIndex} is not a /Page (nested page trees are not supported)`);
    if (parent?.kind !== "ref" || parent.num !== pagesObject) throw new PdfSliceError("UNSUPPORTED_STRUCTURE", `page ${pageIndex} has a different /Parent`);
    const closure = new Set<number>([pageNumber]);
    const queue = [pageNumber];
    while (queue.length > 0) {
      const num = queue.shift() as number;
      const refs: Array<{ num: number; gen: number }> = [];
      refsOf((await parseObject(num)).value, num === pageNumber ? "Parent" : null, refs);
      for (const ref of refs) {
        if (ref.gen !== 0) throw new PdfSliceError("OBJECT_INVALID", "reference with a non-zero generation");
        if (ref.num === rootObject || ref.num === pagesObject || (ref.num !== pageNumber && pageSet.has(ref.num))) {
          throw new PdfSliceError("UNSUPPORTED_STRUCTURE", `page ${pageIndex} reaches the page tree or another page`);
        }
        if (!extents.has(ref.num)) throw new PdfSliceError("OBJECT_INVALID", `page ${pageIndex} references missing object ${ref.num}`);
        if (!closure.has(ref.num)) {
          closure.add(ref.num);
          if (closure.size > MAX_CLOSURE_OBJECTS) throw new PdfSliceError("UNSUPPORTED_STRUCTURE", `page ${pageIndex} has too many objects`);
          queue.push(ref.num);
        }
      }
    }
    pages.push({ pageIndex, objectNumber: pageNumber, closure: [...closure].sort((a, b) => a - b) });
  }
  return { extents, rootObject, pagesObject, pages };
}

// ---------------------------------------------------------------------------------------------------------
// Layout and writing
// ---------------------------------------------------------------------------------------------------------

const HEADER = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0d, 0x0a, 0x25, 0xa1, 0xb3, 0xc5, 0xd7, 0x0d, 0x0a]);

interface Layout {
  total: number;
  /** Original objects in the order they are written (parent file order). */
  content: Array<{ num: number; at: number; offset: number; length: number }>;
  catalogAt: number;
  pagesAt: number;
  xrefAt: number;
  catalog: Uint8Array;
  pagesNode: Uint8Array;
  tail: Uint8Array;
}

function layoutChunk(parent: { extents: ReadonlyMap<number, Extent>; rootObject: number; pagesObject: number }, pages: readonly PdfPagePlan[]): Layout {
  const numbers = new Set<number>();
  for (const page of pages) for (const num of page.closure) numbers.add(num);
  const content = [...numbers]
    .map((num) => ({ num, offset: (parent.extents.get(num) as Extent).offset, length: (parent.extents.get(num) as Extent).end - (parent.extents.get(num) as Extent).offset }))
    .sort((a, b) => a.offset - b.offset);
  const placed: Layout["content"] = [];
  let at = HEADER.byteLength;
  const offsets = new Map<number, number>();
  for (const item of content) {
    placed.push({ ...item, at });
    offsets.set(item.num, at);
    at += item.length;
  }
  const catalog = asBytes(`${parent.rootObject} 0 obj\r\n<</Pages ${parent.pagesObject} 0 R /Type/Catalog>>\r\nendobj\r\n`);
  const kids = pages.map((page) => `${page.objectNumber} 0 R `).join(" ");
  const pagesNode = asBytes(`${parent.pagesObject} 0 obj\r\n<</Count ${pages.length}/Kids[ ${kids}]/Type/Pages>>\r\nendobj\r\n`);
  const catalogAt = at;
  at += catalog.byteLength;
  const pagesAt = at;
  at += pagesNode.byteLength;
  offsets.set(parent.rootObject, catalogAt);
  offsets.set(parent.pagesObject, pagesAt);
  const xrefAt = at;
  const sorted = [...offsets.keys()].sort((a, b) => a - b);
  let xref = "xref\r\n0 1\r\n0000000000 65535 f\r\n";
  for (let k = 0; k < sorted.length;) {
    let run = k;
    while (run + 1 < sorted.length && sorted[run + 1] === sorted[run] + 1) run += 1;
    xref += `${sorted[k]} ${run - k + 1}\r\n`;
    for (let m = k; m <= run; m += 1) xref += `${String(offsets.get(sorted[m])).padStart(10, "0")} 00000 n\r\n`;
    k = run + 1;
  }
  xref += `trailer\r\n<<\r\n/Root ${parent.rootObject} 0 R\r\n/Size ${sorted[sorted.length - 1] + 1}>>\r\nstartxref\r\n${xrefAt}\r\n%%EOF\r\n`;
  const tail = asBytes(xref);
  return { total: xrefAt + tail.byteLength, content: placed, catalogAt, pagesAt, xrefAt, catalog, pagesNode, tail };
}

function planChunks(parent: ParsedPdf, maxChunkBytes: number): PdfChunkPlan[] {
  const sizeOf = (pages: readonly PdfPagePlan[]) => layoutChunk(parent, pages).total;
  // Page sizes alone (objects only), to choose how many chunks and so a balanced target size.
  let objectBytes = 0;
  const counted = new Set<number>();
  for (const page of parent.pages) {
    for (const num of page.closure) {
      if (counted.has(num)) continue;
      counted.add(num);
      const extent = parent.extents.get(num) as Extent;
      objectBytes += extent.end - extent.offset;
    }
  }
  const chunkCount = Math.max(1, Math.ceil(objectBytes / maxChunkBytes));
  const target = objectBytes / chunkCount;
  const groups: PdfPagePlan[][] = [];
  let current: PdfPagePlan[] = [];
  for (const page of parent.pages) {
    const alone = sizeOf([page]);
    if (alone > maxChunkBytes) throw new PdfSliceError("PAGE_TOO_LARGE", `page ${page.pageIndex} needs ${alone} bytes, over the ${maxChunkBytes} chunk cap`);
    if (current.length > 0) {
      const grown = sizeOf([...current, page]);
      const reachedTarget = groups.length < chunkCount - 1 && sizeOf(current) >= target;
      if (grown > maxChunkBytes || reachedTarget) { groups.push(current); current = []; }
    }
    current.push(page);
  }
  if (current.length > 0) groups.push(current);
  let offset = 0;
  return groups.map((pages, index) => {
    const plan: PdfChunkPlan = { index, pageOffset: offset, pageCount: pages.length, pages, byteLength: sizeOf(pages) };
    offset += pages.length;
    return plan;
  });
}

/** Anything that is not already a PdfSliceError is an unparsable file, reported as one. */
async function typed<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PdfSliceError) throw error;
    if (error instanceof Incomplete) throw new PdfSliceError("TRUNCATED", "a value ends past the end of the data");
    throw new PdfSliceError("OBJECT_INVALID", "unparsable");
  }
}

/** Parse and validate `source` without planning a split (the same checks, any page count up to the cap). */
export async function inspectPdf(source: PdfByteSource): Promise<Omit<PdfSlicePlan, "chunks"> & { readonly pages: readonly PdfPagePlan[] }> {
  const parent = await typed(() => parsePdf(source));
  return {
    parentBytes: source.size,
    parentPageCount: parent.pages.length,
    rootObject: parent.rootObject,
    pagesObject: parent.pagesObject,
    extents: parent.extents,
    pages: parent.pages,
  };
}

/** Plan the split of `source` into page-range chunks of at most `maxChunkBytes` each (two or more). */
export async function planPdfChunks(source: PdfByteSource, maxChunkBytes: number): Promise<PdfSlicePlan> {
  if (!Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < 1024) throw new PdfSliceError("UNSUPPORTED_STRUCTURE", "chunk cap too small");
  const parent = await typed(() => parsePdf(source));
  const chunks = planChunks(parent, maxChunkBytes);
  if (chunks.length < 2) throw new PdfSliceError("UNSUPPORTED_STRUCTURE", "the pages fit in one chunk; nothing to split");
  return {
    parentBytes: source.size,
    parentPageCount: parent.pages.length,
    rootObject: parent.rootObject,
    pagesObject: parent.pagesObject,
    extents: parent.extents,
    chunks,
  };
}

/** Write chunk `index` of `plan` as a complete PDF. The original object bytes are copied unchanged. */
export function buildPdfChunk(source: PdfByteSource, plan: PdfSlicePlan, index: number): Promise<Uint8Array> {
  return typed(() => buildChunkBytes(source, plan, index));
}

async function buildChunkBytes(source: PdfByteSource, plan: PdfSlicePlan, index: number): Promise<Uint8Array> {
  const chunk = plan.chunks[index];
  if (!chunk) throw new PdfSliceError("UNSUPPORTED_STRUCTURE", `no chunk ${index}`);
  const layout = layoutChunk(plan, chunk.pages);
  if (layout.total !== chunk.byteLength) throw new PdfSliceError("UNSUPPORTED_STRUCTURE", "chunk layout changed since the plan");
  const out = new Uint8Array(layout.total);
  out.set(HEADER, 0);
  // Coalesce objects that are adjacent in the parent AND adjacent in the output into one ranged read.
  for (let k = 0; k < layout.content.length;) {
    let run = k;
    let length = layout.content[k].length;
    while (run + 1 < layout.content.length
      && layout.content[run + 1].offset === layout.content[run].offset + layout.content[run].length) {
      run += 1;
      length += layout.content[run].length;
    }
    const first = layout.content[k];
    for (let done = 0; done < length; done += READ_BLOCK) {
      const block = await readExact(source, first.offset + done, Math.min(READ_BLOCK, length - done));
      out.set(block, first.at + done);
    }
    k = run + 1;
  }
  for (const item of layout.content) {
    // Verbatim copy, checked: each object starts with "N 0 obj" and (ignoring trailing whitespace) ends with "endobj".
    const startText = latin1(out.subarray(item.at, item.at + Math.min(24, item.length)));
    let end = item.at + item.length;
    while (end > item.at && isWs(String.fromCharCode(out[end - 1]))) end -= 1;
    if (!startText.startsWith(`${item.num} 0 obj`) || latin1(out.subarray(Math.max(item.at, end - 6), end)) !== "endobj") {
      throw new PdfSliceError("OBJECT_INVALID", `object ${item.num} is not a bounded "N 0 obj ... endobj" in the source`);
    }
  }
  out.set(layout.catalog, layout.catalogAt);
  out.set(layout.pagesNode, layout.pagesAt);
  out.set(layout.tail, layout.xrefAt);
  await selfCheck(plan, chunk, layout, out);
  return out;
}

/**
 * The chunk is re-parsed with the same reader that planned it: the page count, the page order, each page's object set and
 * every object's byte length must be exactly what was planned, and the xref offsets must land on the objects (inspectPdf
 * checks every header it follows). A chunk that fails is never handed to the caller.
 */
async function selfCheck(plan: PdfSlicePlan, chunk: PdfChunkPlan, layout: Layout, out: Uint8Array): Promise<void> {
  const fail = (what: string): never => { throw new PdfSliceError("SELF_CHECK_FAILED", `chunk ${chunk.index}: ${what}`); };
  let back: Awaited<ReturnType<typeof inspectPdf>>;
  try {
    back = await inspectPdf({ size: out.byteLength, read: async (offset, length) => out.subarray(offset, offset + length) });
  } catch (error) {
    return fail(error instanceof PdfSliceError ? `does not re-parse (${error.code})` : "does not re-parse");
  }
  if (back.parentBytes !== chunk.byteLength || out.byteLength !== layout.total) fail("size differs from the plan");
  if (back.parentPageCount !== chunk.pageCount) fail("page count differs from the plan");
  if (back.rootObject !== plan.rootObject || back.pagesObject !== plan.pagesObject) fail("catalog or page tree object moved");
  for (const [k, page] of chunk.pages.entries()) {
    const got = back.pages[k];
    if (!got || got.objectNumber !== page.objectNumber || got.closure.join(",") !== page.closure.join(",")) fail(`page ${k} differs from the plan`);
    for (const num of page.closure) {
      const parent = plan.extents.get(num) as { offset: number; end: number };
      const extent = back.extents.get(num);
      if (!extent || extent.end - extent.offset !== parent.end - parent.offset) fail(`object ${num} has another length`);
    }
  }
  // Written offsets are contiguous: every object's extent starts where the previous one ended (header, objects, catalog, pages).
  let at = HEADER.byteLength;
  for (const item of layout.content) {
    if (back.extents.get(item.num)?.offset !== at) fail(`object ${item.num} is not where the layout put it`);
    at += item.length;
  }
  if (back.extents.get(plan.rootObject)?.offset !== layout.catalogAt || back.extents.get(plan.pagesObject)?.offset !== layout.pagesAt) fail("catalog or /Pages offset");
}
