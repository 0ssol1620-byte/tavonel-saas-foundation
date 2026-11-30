import { inflateSync } from "node:zlib";

/*
  WO-LI-1: a bounded, hostile-input-safe page counter for a PDF that is already in object storage.

  It reads through a `ByteSource` (ranged reads, never the whole object at once), under a hard byte
  budget and a hard time budget, and answers one of four things:

    counted    the page tree was walked from the catalog, every node it names was found, every /Count
               agreed with the leaves actually reached, and the file's own pointers (header, EOF,
               startxref) are sane. The number is a fact about the file's structure.
    unknown    anything short of that. The reason is named, the leaves seen are the lower bound, and
               the upper bound is the one the caller passed in (the processing ceiling, or the split
               policy's page limit). A lying /Count, a cyclic tree, a tree hidden in an object stream
               this code cannot read, a truncated file or an exhausted budget all end here. Nothing is
               guessed and nothing is derived from the file's size.
    refused    not a PDF, empty, encrypted, or more pages than the upper bound even on the lower bound.
    read_failed the source could not be read. Operational: the caller retries; it says nothing about
               the document.

  This is a structural scan, not a PDF reader: it does not parse the cross-reference table, it
  inflates only /FlateDecode object streams (to find page-tree objects stored in them), and it never
  interprets page content. The page count the pipeline settles on is still the one its reader
  observes, capped at what the customer approved; this module only decides what may be quoted and
  planned before any spend. What it does NOT claim: that the file opens in a given viewer, that a
  tree it counted is the tree a reader would choose after an incremental update it could not see
  (objects are keyed by number and a later definition wins, which is the PDF rule), or anything about
  a file larger than the scan budget (that ends as unknown, with the budget as the reason).

  Memory is bounded by chunk + one segment (`maxSegmentBytes`) + the tracked page-tree objects.
*/

export type ByteSource = {
  readonly size: number;
  /** Bytes [start, endExclusive). May throw: the probe reports `read_failed`. */
  read(start: number, endExclusive: number): Promise<Uint8Array>;
};

export type ProbeBudget = {
  maxScanBytes: number;
  maxMillis: number;
  chunkBytes: number;
  /** One `N G obj ... ` segment is kept up to this many bytes; the rest is skipped and the segment marked truncated. */
  maxSegmentBytes: number;
  /** Page-tree objects (Catalog, Pages, Page) remembered. */
  maxTrackedObjects: number;
  maxInflatedPerStream: number;
  maxInflatedTotal: number;
  maxObjectsPerStream: number;
  maxTreeDepth: number;
};

const MIB = 1024 * 1024;
/** Start values, uncalibrated: nothing here was measured on a production-sized document. */
export const DEFAULT_PROBE_BUDGET: ProbeBudget = {
  maxScanBytes: 64 * MIB,
  maxMillis: 8_000,
  chunkBytes: 1 * MIB,
  maxSegmentBytes: 4 * MIB,
  maxTrackedObjects: 200_000,
  maxInflatedPerStream: 8 * MIB,
  maxInflatedTotal: 32 * MIB,
  maxObjectsPerStream: 100_000,
  maxTreeDepth: 64,
};

export type UnknownReason =
  | "SCAN_BUDGET_EXHAUSTED"
  | "TIME_BUDGET_EXHAUSTED"
  | "TRUNCATED_FILE"
  | "XREF_MISSING"
  | "XREF_OFFSET_INVALID"
  | "PAGE_TREE_NOT_FOUND"
  | "PAGE_TREE_INCOMPLETE"
  | "PAGE_TREE_CYCLIC"
  | "PAGE_TREE_TOO_DEEP"
  | "COUNT_MISMATCH"
  | "OBJECT_STREAM_UNSUPPORTED"
  | "TOO_MANY_OBJECTS";

export type ProbeRefusalCode = "EMPTY_SOURCE" | "NOT_A_PDF" | "ENCRYPTED_SOURCE" | "PAGES_EXCEED_BOUND";

export type PdfProbe =
  | { status: "counted"; pages: number; basis: "page_tree_walked"; scannedBytes: number }
  | { status: "unknown"; reason: UnknownReason; lowerBound: number; upperBound: number; scannedBytes: number }
  | { status: "refused"; code: ProbeRefusalCode; scannedBytes: number }
  | { status: "read_failed"; scannedBytes: number };

type Node =
  | { kind: "catalog"; pages: number | null }
  | { kind: "pages"; count: number | null; kids: number[] | null }
  | { kind: "page" };

const OBJ_START = /(?<![0-9A-Za-z])(\d{1,10})[ \t\r\n]+(\d{1,5})[ \t\r\n]+obj(?![A-Za-z])/g;
const TYPE_RE = /\/Type\s*\/(Pages|Page|Catalog|ObjStm|XRef)(?![A-Za-z0-9])/;
const COUNT_RE = /\/Count\s+(\d{1,10})(?![\d.])/;
const KIDS_RE = /\/Kids\s*\[([^\]]*)\]/;
const REF_RE = /(\d{1,10})\s+\d{1,5}\s+R/g;
const CATALOG_PAGES_RE = /\/Pages\s+(\d{1,10})\s+\d{1,5}\s+R/;
const ENCRYPT_RE = /\/Encrypt\s*(?:\d{1,10}\s+\d{1,5}\s+R|<<)/;
const ROOT_RE = /\/Root\s+(\d{1,10})\s+\d{1,5}\s+R/g;
const STREAM_KEYWORD = /(^|[\s>])stream(\r\n|\n|\r)/;
const FLATE_RE = /\/Filter\s*(?:\/FlateDecode|\[\s*\/FlateDecode\s*\])(?![A-Za-z0-9])/;
const LENGTH_RE = /\/Length\s+(\d{1,10})(?!\s+\d{1,5}\s+R)/;
const OBJSTM_N_RE = /\/N\s+(\d{1,10})(?![\d.])/;
const OBJSTM_FIRST_RE = /\/First\s+(\d{1,10})(?![\d.])/;

const latin1 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");

type Scan = {
  nodes: Map<number, Node>;
  encrypted: boolean;
  roots: number[];
  unreadableObjectStream: boolean;
  tooManyObjects: boolean;
  inflatedTotal: number;
};

function note(scan: Scan, budget: ProbeBudget, num: number, dict: string) {
  const type = TYPE_RE.exec(dict)?.[1];
  if (!type || type === "XRef" || type === "ObjStm") return;
  if (!scan.nodes.has(num) && scan.nodes.size >= budget.maxTrackedObjects) { scan.tooManyObjects = true; return; }
  if (type === "Page") { scan.nodes.set(num, { kind: "page" }); return; }
  if (type === "Catalog") {
    const ref = CATALOG_PAGES_RE.exec(dict)?.[1];
    scan.nodes.set(num, { kind: "catalog", pages: ref === undefined ? null : Number(ref) });
    return;
  }
  const count = COUNT_RE.exec(dict)?.[1];
  const arrayBody = KIDS_RE.exec(dict)?.[1];
  let kids: number[] | null = null;
  if (arrayBody !== undefined) {
    kids = [];
    for (const match of arrayBody.matchAll(REF_RE)) {
      if (kids.length >= budget.maxTrackedObjects) { scan.tooManyObjects = true; kids = null; break; }
      kids.push(Number(match[1]));
    }
  }
  scan.nodes.set(num, { kind: "pages", count: count === undefined ? null : Number(count), kids });
}

function splitDictionary(segment: string): { dict: string; streamStart: number } {
  const hit = STREAM_KEYWORD.exec(segment);
  if (!hit) return { dict: segment, streamStart: -1 };
  return { dict: segment.slice(0, hit.index + hit[1]!.length), streamStart: hit.index + hit[0].length };
}

function readObjectStream(scan: Scan, budget: ProbeBudget, dict: string, segment: string, streamStart: number, truncated: boolean) {
  const first = Number(OBJSTM_FIRST_RE.exec(dict)?.[1] ?? Number.NaN);
  const count = Number(OBJSTM_N_RE.exec(dict)?.[1] ?? Number.NaN);
  const ok = !truncated && streamStart >= 0 && FLATE_RE.test(dict) && !/\/DecodeParms/.test(dict)
    && Number.isSafeInteger(first) && Number.isSafeInteger(count) && count >= 1 && count <= budget.maxObjectsPerStream;
  if (!ok) { scan.unreadableObjectStream = true; return; }
  const declared = Number(LENGTH_RE.exec(dict)?.[1] ?? Number.NaN);
  const end = Number.isSafeInteger(declared) && streamStart + declared <= segment.length
    ? streamStart + declared
    : segment.lastIndexOf("endstream");
  if (end <= streamStart) { scan.unreadableObjectStream = true; return; }
  let decoded: string;
  try {
    const out = inflateSync(Buffer.from(segment.slice(streamStart, end), "latin1"), { maxOutputLength: budget.maxInflatedPerStream });
    scan.inflatedTotal += out.length;
    if (scan.inflatedTotal > budget.maxInflatedTotal) { scan.unreadableObjectStream = true; return; }
    decoded = out.toString("latin1");
  } catch {
    // Encrypted, corrupt or larger than the per-stream bound: its objects stay unseen.
    scan.unreadableObjectStream = true;
    return;
  }
  const header = decoded.slice(0, first).trim().split(/\s+/).map((token) => Number(token));
  if (header.length < count * 2 || header.slice(0, count * 2).some((n) => !Number.isSafeInteger(n) || n < 0) || first > decoded.length) {
    scan.unreadableObjectStream = true;
    return;
  }
  for (let i = 0; i < count; i += 1) {
    const num = header[i * 2]!;
    const start = first + header[i * 2 + 1]!;
    const stop = i + 1 < count ? first + header[(i + 1) * 2 + 1]! : decoded.length;
    if (start < first || stop < start || stop > decoded.length) { scan.unreadableObjectStream = true; return; }
    note(scan, budget, num, decoded.slice(start, stop));
  }
}

function finishSegment(scan: Scan, budget: ProbeBudget, num: number, segment: string, truncated: boolean) {
  const { dict, streamStart } = splitDictionary(segment);
  if (ENCRYPT_RE.test(dict)) scan.encrypted = true;
  const type = TYPE_RE.exec(dict)?.[1];
  if (type === "XRef") for (const match of dict.matchAll(ROOT_RE)) scan.roots.push(Number(match[1]));
  if (type === "ObjStm") readObjectStream(scan, budget, dict, segment, streamStart, truncated);
  else note(scan, budget, num, dict);
  // A classic trailer sits after the last endobj, inside the final segment.
  const endIndex = segment.lastIndexOf("endobj");
  const trailer = endIndex >= 0 ? segment.slice(endIndex + 6) : "";
  if (trailer !== "") {
    if (ENCRYPT_RE.test(trailer)) scan.encrypted = true;
    for (const match of trailer.matchAll(ROOT_RE)) scan.roots.push(Number(match[1]));
  }
}

type Walk = { ok: true; leaves: number } | { ok: false; reason: UnknownReason };

function walkTree(scan: Scan, budget: ProbeBudget): Walk {
  let rootNumber: number | null = null;
  const lastRoot = scan.roots.at(-1);
  if (lastRoot !== undefined && scan.nodes.get(lastRoot)?.kind === "catalog") rootNumber = lastRoot;
  else {
    const catalogs = [...scan.nodes.entries()].filter(([, node]) => node.kind === "catalog");
    if (catalogs.length === 1) rootNumber = catalogs[0]![0];
  }
  const catalog = rootNumber === null ? null : scan.nodes.get(rootNumber);
  if (!catalog || catalog.kind !== "catalog" || catalog.pages === null) return { ok: false, reason: "PAGE_TREE_NOT_FOUND" };

  const seen = new Set<number>();
  const visit = (num: number, depth: number): Walk => {
    if (depth > budget.maxTreeDepth) return { ok: false, reason: "PAGE_TREE_TOO_DEEP" };
    if (seen.has(num)) return { ok: false, reason: "PAGE_TREE_CYCLIC" };
    seen.add(num);
    const node = scan.nodes.get(num);
    if (!node || node.kind === "catalog") return { ok: false, reason: scan.unreadableObjectStream ? "OBJECT_STREAM_UNSUPPORTED" : "PAGE_TREE_INCOMPLETE" };
    if (node.kind === "page") return { ok: true, leaves: 1 };
    if (node.count === null || node.kids === null) return { ok: false, reason: "PAGE_TREE_INCOMPLETE" };
    let leaves = 0;
    for (const kid of node.kids) {
      const below = visit(kid, depth + 1);
      if (!below.ok) return below;
      leaves += below.leaves;
    }
    return leaves === node.count ? { ok: true, leaves } : { ok: false, reason: "COUNT_MISMATCH" };
  };
  return visit(catalog.pages, 0);
}

export type ProbeOptions = {
  /** The most pages this source may be quoted at when nothing could be counted. Never derived from bytes. */
  upperBoundPages: number;
  budget?: Partial<ProbeBudget>;
  /** Injected for tests. */
  now?: () => number;
};

export async function probePdf(source: ByteSource, options: ProbeOptions): Promise<PdfProbe> {
  const budget: ProbeBudget = { ...DEFAULT_PROBE_BUDGET, ...options.budget };
  const now = options.now ?? Date.now;
  const startedAt = now();
  let scannedBytes = 0;
  const size = source.size;
  if (!Number.isSafeInteger(size) || size < 1) return { status: "refused", code: "EMPTY_SOURCE", scannedBytes };

  const read = async (start: number, end: number): Promise<Uint8Array | null> => {
    try {
      const bytes = await source.read(start, Math.min(end, size));
      scannedBytes += bytes.byteLength;
      return bytes;
    } catch {
      return null;
    }
  };

  const head = await read(0, 1024);
  if (!head) return { status: "read_failed", scannedBytes };
  if (!/%PDF-\d/.test(latin1(head))) return { status: "refused", code: "NOT_A_PDF", scannedBytes };

  // The tail says where the cross-reference starts and whether the file was cut short. It is read
  // first so a file larger than the scan budget is still checked for an /Encrypt entry in its trailer.
  const tailBytes = await read(Math.max(0, size - 4096), size);
  if (!tailBytes) return { status: "read_failed", scannedBytes };
  const tail = latin1(tailBytes);
  const blockers: UnknownReason[] = [];
  if (!tail.slice(-1024).includes("%%EOF")) blockers.push("TRUNCATED_FILE");
  const startxref = [...tail.matchAll(/startxref\s+(\d{1,15})/g)].at(-1);
  if (!startxref) blockers.push("XREF_MISSING");
  else {
    const offset = Number(startxref[1]);
    const probe = Number.isSafeInteger(offset) && offset < size ? await read(offset, offset + 32) : null;
    if (Number.isSafeInteger(offset) && offset < size && !probe) return { status: "read_failed", scannedBytes };
    if (!probe || !/^\s*(?:xref|\d{1,10}\s+\d{1,5}\s+obj)/.test(latin1(probe))) blockers.push("XREF_OFFSET_INVALID");
  }

  const scan: Scan = { nodes: new Map(), encrypted: ENCRYPT_RE.test(tail), roots: [], unreadableObjectStream: false, tooManyObjects: false, inflatedTotal: 0 };
  // The scan, in chunks. `held` is the last few characters of the previous chunk, kept back so an
  // "N G obj" marker that straddles a chunk boundary is found whole.
  const HOLD = 40;
  let held = "";
  let current: { num: number; text: string; truncated: boolean } | null = null;
  const append = (text: string) => {
    if (!current || text === "") return;
    const room = budget.maxSegmentBytes - current.text.length;
    if (text.length > room) { current.text += room > 0 ? text.slice(0, room) : ""; current.truncated = true; } else current.text += text;
  };
  const close = () => {
    if (current) finishSegment(scan, budget, current.num, current.text, current.truncated);
    current = null;
  };
  const consume = (buffer: string, final: boolean) => {
    const limit = final ? buffer.length : Math.max(0, buffer.length - HOLD);
    let cursor = 0;
    let keepFrom = limit;
    OBJ_START.lastIndex = 0;
    for (let match = OBJ_START.exec(buffer); match && match.index < limit; match = OBJ_START.exec(buffer)) {
      append(buffer.slice(cursor, match.index));
      close();
      current = { num: Number(match[1]), text: "", truncated: false };
      cursor = match.index;
      // A marker that ends inside the held tail is already consumed: do not hand its remainder
      // back, or the next buffer would start mid-number and read "0 0 obj" out of "10 0 obj".
      keepFrom = Math.max(limit, match.index + match[0].length);
    }
    append(buffer.slice(cursor, limit));
    return buffer.slice(keepFrom);
  };

  let reason: UnknownReason | null = null;
  const scanEnd = Math.min(size, budget.maxScanBytes);
  for (let position = 0; position < scanEnd; position += budget.chunkBytes) {
    if (now() - startedAt > budget.maxMillis) { reason = "TIME_BUDGET_EXHAUSTED"; break; }
    const bytes = await read(position, Math.min(position + budget.chunkBytes, scanEnd));
    if (!bytes) return { status: "read_failed", scannedBytes };
    held = consume(held + latin1(bytes), false);
    if (scan.tooManyObjects) break;
  }
  if (reason === null && size > scanEnd) reason = "SCAN_BUDGET_EXHAUSTED";
  if (reason === null || reason === "SCAN_BUDGET_EXHAUSTED") {
    consume(held, true);
    close();
  }

  if (scan.encrypted) return { status: "refused", code: "ENCRYPTED_SOURCE", scannedBytes };

  const leaves = [...scan.nodes.values()].filter((node) => node.kind === "page").length;
  const unknown = (why: UnknownReason): PdfProbe =>
    leaves > options.upperBoundPages
      ? { status: "refused", code: "PAGES_EXCEED_BOUND", scannedBytes }
      : { status: "unknown", reason: why, lowerBound: leaves, upperBound: options.upperBoundPages, scannedBytes };

  if (scan.tooManyObjects) return unknown("TOO_MANY_OBJECTS");
  if (reason !== null) return unknown(reason);
  if (blockers.length > 0) return unknown(blockers[0]!);
  const walked = walkTree(scan, budget);
  if (!walked.ok) return unknown(walked.reason);
  return { status: "counted", pages: walked.leaves, basis: "page_tree_walked", scannedBytes };
}

/** A ByteSource over a Buffer, for tests and for callers that already hold a small object. */
export const bufferSource = (bytes: Uint8Array): ByteSource => ({
  size: bytes.byteLength,
  read: async (start, end) => bytes.subarray(start, Math.min(end, bytes.byteLength)),
});
