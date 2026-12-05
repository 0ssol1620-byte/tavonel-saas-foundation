import { inflateSync } from "node:zlib";
import {
  MARKER_HOLD, findObjMarker, parseValue, skipBlank, startsWithAt, valueBudget,
  type PdfValue, type ValueBudget, type Work,
} from "./pdf-syntax";
import {
  MAX_OBJECT_NUMBER, readClassicXref, readXrefStream, xrefComplete, xrefMembers, xrefSeen, type Xref,
} from "./pdf-xref";

/*
  WO-LI-1: a bounded, hostile-input-safe page counter for a PDF that is already in object storage.

  It reads through a `ByteSource` (ranged reads, never the whole object at once), under a hard byte
  budget and a hard time budget, and answers one of four things:

    counted    the page tree was walked from the catalog the FILE'S OWN TRAILER names, every node it
               names was found, every /Count agreed with the leaves actually reached, and the file's
               pointers (header, EOF, startxref) are sane. The number is a fact about the file's
               structure.
    unknown    anything short of that. The reason is named, the leaves seen are the lower bound, and
               the upper bound is the one the caller passed in (the processing ceiling, or the split
               policy's page limit). A lying /Count, a cyclic tree, a tree hidden in an object stream
               this code cannot read, objects that might belong to a document embedded in a stream, a
               truncated file or an exhausted budget all end here. Nothing is guessed and nothing is
               derived from the file's size.
    refused    not a PDF, empty, encrypted, or more pages than the upper bound even on the lower bound.
    read_failed the source could not be read. Operational: the caller retries; it says nothing about
               the document.

  Which objects count. Only objects at the outer file's top level, and objects in a /FlateDecode object
  stream that sits there. The body of an ordinary stream is skipped by its own direct /Length (checked:
  `endstream` must follow), so a PDF attached inside a PDF, or text that merely looks like an object,
  is not read as part of the page tree. When a stream's length is not a direct number the body is
  searched for `endstream`, and an object marker found inside it makes the answer `unknown`
  (OBJECTS_INSIDE_STREAM): "the pages of this file" and "the pages of a file inside this file" could
  not be told apart there. The page-tree root is the /Root of the trailer the last `startxref` leads
  to, never "the last /Root anywhere" and never "the only catalog".

  This is a structural scan, not a PDF reader: it reads the cross-reference only to hold the scan against it
  (pdf-xref.ts), it inflates only /FlateDecode object streams (to find page-tree objects stored in them), and it
  never interprets page content. The page count the pipeline settles on is still the one its reader
  observes, capped at what the customer approved; this module only decides what may be quoted and
  planned before any spend. What it does NOT claim: that the file opens in a given viewer, that a
  tree it counted is the tree a reader would choose after an incremental update it could not see
  (objects are keyed by number and a later definition wins, which is the PDF rule), a file whose
  author wrote a self-consistent tree that lies (the quote is capped at the maximum the customer
  approved and settlement uses what the reader observes), or anything about a file larger than the
  scan budget (that ends as unknown, with the budget as the reason).

  `counted` is returned ONLY for a provably simple file (review LI-1 r3: patching one ambiguity at a time
  is the wrong design; the answer is safe by construction). Every one of these must hold, and a file that
  fails any of them, or that the scan cannot decide, is `unknown` with a reason:
    - ONE revision: exactly one `startxref`, one `%%EOF` and nothing but white space after it, no /Prev or
      /XRefStm, no appended update, no linearized first-page section. One classic table with exactly one
      `trailer`, OR exactly one xref stream and no `trailer`.
    - No object number defined twice anywhere (top-level, or inside an object stream), whatever the
      content, and no key written twice in a page-tree dictionary (or /Type, /Kids, /Count in any).
    - Every top-level object parsed cleanly. Anything the parser cannot read could be part of the tree.
      No key of a top-level dictionary, and no /Type value, is written with a `#xx` name escape.
    - Every object stream fully inflated (a supported single /FlateDecode, no /DecodeParms, no /Extends,
      inside the inflate budget) and every member parsed. An object stream the scan cannot read may hold
      any definition, so the answer is unknown, never "the tree it could see".
    - One rule decides what a node is: a dictionary with /Kids is a Pages node whatever its /Type says; a
      /Type /Page that also has /Kids is ambiguous (readers differ); without /Kids only /Type /Page is a leaf.
    - The tree reachable from the trailer's /Root has no cycle and no shared node, every /Count that is
      present is an integer equal to the leaves below it, and the count is the number of reachable leaves.
    - An object marker inside a `%` comment, or inside a string a failed parse swallowed, is ambiguous.
    - The cross-reference is AUTHORITATIVE (review LI-1 r4; pdf-xref.ts has the grammar). The file's one table
      (classic, or the one xref stream, found where the last `startxref` points) is read in full and the scan
      is held to it as a BIJECTION: every in-use entry points at the first digit of an `N G obj` the scan found
      at top level, with that number and that generation; every top-level object the scan found has an entry
      (the xref stream object itself may omit one); every type-2 entry names an object stream the scan found
      and inflated, at the index where that stream's own header lists the object, and every member of that
      stream is listed; no number is listed twice; /Size is one more than the highest number the table covers;
      a classic table is followed directly by the one `trailer`, whose /Root is the one believed. Anything
      else is XREF_MISMATCH. This is what "provably simple" means for hidden objects: a decoy `2 0 obj` at top
      level with the real one inside a stream body or a string (where the table points) has an entry that
      lands on no scanned object, and a decoy the table does not list has no entry, so neither can be counted.
    - The page tree has one valid root: the Catalog's /Pages names a node with /Kids and NO /Parent (a leaf
      Page or a subtree is a different tree to a reader that repairs the file), and every other node's /Parent
      is the node that lists it. Anything else is PAGE_TREE_INVALID.
  A `counted` page number is therefore the reachable leaf count of a single self-consistent revision whose
  cross-reference and page tree agree with what the scan saw. It is still not proof that a reader opens the
  file (a file whose single definitions are consistent and wrong is counted as it says), which is why
  settlement (WO-LI-6) must cap at the approved maximum and hold a run whose reader count exceeds it.

  Time. No regular expression touches the bytes (see pdf-syntax.ts). The scan is single-pass over the
  bytes it keeps: a parse that fails resumes past every string, hex string and comment it read (never at
  a marker inside one), a parse that is waiting for more bytes of one large object reads as much again
  (so the re-reads of that object are a geometric series, at most about twice its size), and every
  byte any scanner passes over is counted in `Work.steps`. The call stops when the steps pass
  `WORK_STEPS_PER_BYTE` per scannable byte (WORK_BUDGET_EXHAUSTED), and the deadline is read inside the
  scan loop every `TIME_CHECK_STEPS` steps as well as between chunks, so no input holds the event loop
  for more than one such interval plus one window's parse (a window is at most about two segments).
  Memory is bounded by chunk + one object (`maxSegmentBytes`) + the tracked page-tree objects.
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
  /** One object (its dictionary, or its stream when it is an object stream) is read up to this many bytes. */
  maxSegmentBytes: number;
  /** Page-tree objects (Catalog, Pages, Page) remembered. */
  maxTrackedObjects: number;
  maxInflatedPerStream: number;
  maxInflatedTotal: number;
  maxObjectsPerStream: number;
  maxTreeDepth: number;
  /** The most bytes the trailer search may read in total, beyond the scan. */
  maxTrailerBytes: number;
  /** The cross-reference table (or the body of an xref stream) is read up to this many bytes, out of the scan budget. */
  maxXrefBytes: number;
  /** The most entries a cross-reference may list (one million is far past a 64 MiB file's page tree and its fonts). */
  maxXrefEntries: number;
  /** The most scanner steps (bytes passed over, retries and inflated bytes included); null = `WORK_STEPS_PER_BYTE` per scannable byte. */
  maxWorkSteps: number | null;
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
  maxTrailerBytes: 512 * 1024,
  maxXrefBytes: 16 * MIB,
  maxXrefEntries: 1_000_000,
  maxWorkSteps: null,
};

/** Scanner steps (bytes passed over, retries included) allowed per scannable byte. Uncalibrated start value. */
export const WORK_STEPS_PER_BYTE = 24;
/** The deadline is read in the scan loop each time the step counter has moved this far. */
export const TIME_CHECK_STEPS = 64 * 1024;
/** The header may begin anywhere in the first HEAD_BYTES bytes (where readers look); HEAD_READ also holds the digit after `%PDF-`. */
const HEAD_BYTES = 1024;
const HEAD_READ = HEAD_BYTES + 16;
const TAIL_BYTES = 4096;
const XREF_PROBE_BYTES = 32;
const TRAILER_WINDOW = 16 * 1024;
const TRAILER_CHUNK = 64 * 1024;

/** The most a probe reads, in total: the scan plus the fixed head, tail, xref and trailer reads. */
export const probeReadCeiling = (budget: Partial<ProbeBudget> = {}) => {
  const merged = { ...DEFAULT_PROBE_BUDGET, ...budget };
  return merged.maxScanBytes + HEAD_READ + TAIL_BYTES + XREF_PROBE_BYTES + merged.maxTrailerBytes;
};

export type UnknownReason =
  | "SCAN_BUDGET_EXHAUSTED"
  | "TIME_BUDGET_EXHAUSTED"
  | "TRUNCATED_FILE"
  | "XREF_MISSING"
  | "XREF_OFFSET_INVALID"
  | "ROOT_NOT_VERIFIED"
  | "OBJECTS_INSIDE_STREAM"
  | "STREAM_LENGTH_INVALID"
  | "PAGE_TREE_NOT_FOUND"
  | "PAGE_TREE_INCOMPLETE"
  | "PAGE_TREE_CYCLIC"
  | "PAGE_TREE_TOO_DEEP"
  | "COUNT_MISMATCH"
  | "OBJECT_STREAM_UNSUPPORTED"
  | "TOO_MANY_OBJECTS"
  | "WORK_BUDGET_EXHAUSTED"
  | "AMBIGUOUS_STRUCTURE"
  | "MULTIPLE_REVISIONS"
  | "OBJECT_UNPARSEABLE"
  | "XREF_MISMATCH"
  | "PAGE_TREE_INVALID"
  | "HEADER_OFFSET";

export type ProbeRefusalCode = "EMPTY_SOURCE" | "NOT_A_PDF" | "ENCRYPTED_SOURCE" | "PAGES_EXCEED_BOUND";

export type PdfProbe =
  | { status: "counted"; pages: number; basis: "page_tree_walked"; scannedBytes: number }
  | { status: "unknown"; reason: UnknownReason; lowerBound: number; upperBound: number; scannedBytes: number }
  | { status: "refused"; code: ProbeRefusalCode; scannedBytes: number }
  | { status: "read_failed"; scannedBytes: number };

/** /Parent as written: null when absent, the object number when it is a reference, -1 when it is anything else. */
type ParentLink = number | null;

type Node =
  | { kind: "catalog"; pages: number | null }
  | { kind: "pages"; count: number | null; countPresent: boolean; kids: number[] | null; parent: ParentLink }
  | { kind: "page"; parent: ParentLink };

type Scan = {
  nodes: Map<number, Node>;
  /** One bit per object number defined so far (top level and inside object streams). */
  defined: Uint8Array;
  /** The scan met something that can only be a sign of an update chain, a hybrid or a linearized section. */
  revisions: boolean;
  /** An object whose body the parser could not read: it could be a page-tree node. */
  unparsed: boolean;
  startxrefs: number;
  eofs: number;
  trailers: number;
  xrefStreams: number;
  /** Something two readers could read differently (see the header). */
  ambiguous: boolean;
  timedOut: boolean;
  workExhausted: boolean;
  encrypted: boolean;
  unreadableObjectStream: boolean;
  tooManyObjects: boolean;
  /** An object marker inside a stream whose length could not be trusted. */
  foreignObjects: boolean;
  /** A stream whose declared /Length did not end at `endstream`, or ran past the file. */
  streamTrouble: boolean;
  /** An object larger than `maxSegmentBytes`, left unread. */
  oversizedObject: boolean;
  inflatedTotal: number;
  /** The cross-reference the scan is checked against, as it goes (pdf-xref.ts). */
  xref: Xref | null;
  /** The scan and the cross-reference disagree about which objects exist. */
  xrefMismatch: boolean;
};

const dictOf = (value: PdfValue | undefined) => (value?.t === "dict" ? value.map : null);
const nameOf = (value: PdfValue | undefined) => (value?.t === "name" ? value.v : null);
const intOf = (value: PdfValue | undefined) => (value?.t === "int" && value.v >= 0 ? value.v : null);

/** Marks object number `num` as defined; a second definition anywhere in the file is ambiguous. */
function define(scan: Scan, num: number) {
  if (!Number.isSafeInteger(num) || num < 0 || num > MAX_OBJECT_NUMBER) { scan.tooManyObjects = true; return; }
  const byte = num >> 3;
  const bit = 1 << (num & 7);
  if (scan.defined[byte]! & bit) scan.ambiguous = true;
  scan.defined[byte]! |= bit;
}

function note(scan: Scan, budget: ProbeBudget, num: number, value: Extract<PdfValue, { t: "dict" }>) {
  const dict = value.map;
  // A key or a /Type value written with a #xx escape could be /Type, /Kids or /ObjStm in disguise.
  for (const key of dict.keys()) if (key.includes("#")) { scan.ambiguous = true; break; }
  const type = nameOf(dict.get("Type"));
  if (type !== null && type.includes("#")) scan.ambiguous = true;
  const hasKids = dict.has("Kids");
  const parentValue = dict.get("Parent");
  const parent: ParentLink = parentValue === undefined ? null : parentValue.t === "ref" ? parentValue.n : -1;
  if (!hasKids && type !== "Page" && type !== "Pages" && type !== "Catalog") {
    if (value.dups?.has("Type") || value.dups?.has("Kids") || value.dups?.has("Count")) scan.ambiguous = true;
    return;
  }
  if (value.dups) scan.ambiguous = true;
  if (type === "Page" && hasKids) { scan.ambiguous = true; return; }
  if (!scan.nodes.has(num) && scan.nodes.size >= budget.maxTrackedObjects) { scan.tooManyObjects = true; return; }
  if (type === "Catalog") {
    const pages = dict.get("Pages");
    scan.nodes.set(num, { kind: "catalog", pages: pages?.t === "ref" ? pages.n : null });
    return;
  }
  if (!hasKids && type === "Page") { scan.nodes.set(num, { kind: "page", parent }); return; }
  // One rule: a dictionary with /Kids (or /Type /Pages without) is an interior node, whatever else it says.
  const kidsValue = dict.get("Kids");
  let kids: number[] | null = null;
  if (kidsValue?.t === "arr") {
    kids = [];
    for (const item of kidsValue.items) {
      if (item.t !== "ref") { kids = null; break; }
      if (kids.length >= budget.maxTrackedObjects) { scan.tooManyObjects = true; kids = null; break; }
      kids.push(item.n);
    }
  }
  scan.nodes.set(num, { kind: "pages", count: intOf(dict.get("Count")), countPresent: dict.has("Count"), kids, parent });
}

/** Reads `count` (object number, offset) pairs from the head of a decoded object stream, one token at a time. */
function readObjectStreamHeader(decoded: Buffer, first: number, count: number): number[] | null {
  const numbers: number[] = [];
  let p = 0;
  while (numbers.length < count * 2) {
    p = skipBlank(decoded, p);
    if (p >= first || p >= decoded.length) return null;
    let value = 0;
    let digits = 0;
    while (p < first && decoded[p]! >= 48 && decoded[p]! <= 57) {
      value = value * 10 + (decoded[p]! - 48);
      digits += 1;
      p += 1;
      if (digits > 12) return null;
    }
    if (digits === 0) return null;
    numbers.push(value);
  }
  return numbers;
}

function readObjectStream(scan: Scan, budget: ProbeBudget, work: Work, streamNum: number, dict: Map<string, PdfValue>, body: Buffer) {
  const first = intOf(dict.get("First"));
  const count = intOf(dict.get("N"));
  const filter = dict.get("Filter");
  const flate = nameOf(filter) === "FlateDecode" || (filter?.t === "arr" && filter.items.length === 1 && nameOf(filter.items[0]) === "FlateDecode");
  const ok = flate && !dict.has("DecodeParms") && !dict.has("Extends") && first !== null && count !== null && count >= 1 && count <= budget.maxObjectsPerStream;
  if (!ok) { scan.unreadableObjectStream = true; return; }
  const room = Math.min(budget.maxInflatedPerStream, budget.maxInflatedTotal - scan.inflatedTotal);
  if (room <= 0) { scan.unreadableObjectStream = true; return; }
  let decoded: Buffer;
  try {
    decoded = inflateSync(body, { maxOutputLength: room });
  } catch {
    // Encrypted, corrupt or larger than the bound: its objects stay unseen. What the attempt may have
    // produced is charged in full: a file of bombs must not get a fresh allowance for each of them.
    scan.unreadableObjectStream = true;
    // Deflate cannot expand more than ~1032:1, so a stream this short cannot have cost more than that.
    const spent = Math.min(room, body.length * 1032);
    scan.inflatedTotal += spent;
    work.steps += spent;
    return;
  }
  scan.inflatedTotal += decoded.length;
  work.steps += decoded.length;
  if (first > decoded.length) { scan.unreadableObjectStream = true; return; }
  const header = readObjectStreamHeader(decoded, first, count);
  if (!header) { scan.unreadableObjectStream = true; return; }
  // The cross-reference must list exactly these members, at these positions, in this stream.
  if (scan.xref && !xrefMembers(scan.xref, streamNum, header, count)) scan.xrefMismatch = true;
  for (let i = 0; i < count; i += 1) {
    const num = header[i * 2]!;
    const start = first + header[i * 2 + 1]!;
    const stop = i + 1 < count ? first + header[(i + 1) * 2 + 1]! : decoded.length;
    if (start < first || stop < start || stop > decoded.length) { scan.unreadableObjectStream = true; return; }
    const vb = valueBudget(budget.maxTrackedObjects * 2 + 1_000);
    const member = parseValue(decoded.subarray(start, stop), 0, 0, vb, true);
    work.steps += vb.steps;
    // Every member is defined once and read whole, or the stream is one the scan cannot vouch for.
    if (!member.ok) { scan.unreadableObjectStream = true; return; }
    define(scan, num);
    if (member.value.t === "dict") note(scan, budget, num, member.value);
  }
}

type Walk = { ok: true; leaves: number } | { ok: false; reason: UnknownReason };

function walkTree(scan: Scan, budget: ProbeBudget, root: number | null): Walk {
  const catalog = root === null ? null : scan.nodes.get(root);
  if (!catalog || catalog.kind !== "catalog" || catalog.pages === null) return { ok: false, reason: "PAGE_TREE_NOT_FOUND" };

  const seen = new Set<number>();
  // `parent` is the object number the caller reached this node from: null for the root the catalog names.
  const visit = (num: number, depth: number, parent: number | null): Walk => {
    if (depth > budget.maxTreeDepth) return { ok: false, reason: "PAGE_TREE_TOO_DEEP" };
    if (seen.has(num)) return { ok: false, reason: "PAGE_TREE_CYCLIC" };
    seen.add(num);
    const node = scan.nodes.get(num);
    if (!node || node.kind === "catalog") return { ok: false, reason: scan.unreadableObjectStream ? "OBJECT_STREAM_UNSUPPORTED" : "PAGE_TREE_INCOMPLETE" };
    // The root is a Pages node with no /Parent, and every other node names the node it hangs from: a reader that
    // takes the tree from a different place (or repairs a broken one by collecting every /Type /Page) counts more.
    if (parent === null && node.kind !== "pages") return { ok: false, reason: "PAGE_TREE_INVALID" };
    if (node.parent !== parent) return { ok: false, reason: "PAGE_TREE_INVALID" };
    if (node.kind === "page") return { ok: true, leaves: 1 };
    if (node.kids === null || (node.countPresent && node.count === null)) return { ok: false, reason: "PAGE_TREE_INCOMPLETE" };
    let leaves = 0;
    for (const kid of node.kids) {
      const below = visit(kid, depth + 1, num);
      if (!below.ok) return below;
      leaves += below.leaves;
    }
    // /Count, when it is there, must say what the leaves below say.
    return !node.countPresent || leaves === node.count ? { ok: true, leaves } : { ok: false, reason: "COUNT_MISMATCH" };
  };
  return visit(catalog.pages, 0, null);
}

export type ProbeOptions = {
  /** The most pages this source may be quoted at when nothing could be counted. Never derived from bytes. */
  upperBoundPages: number;
  budget?: Partial<ProbeBudget>;
  /** An absolute time (in `now()`'s clock) after which the probe stops reading, whatever its own budget says. */
  deadlineAt?: number;
  /** Injected for tests. */
  now?: () => number;
  /** Receives the scanner's step count (bytes passed over, retries included) whatever the outcome. */
  stats?: { steps: number };
};

type Outer = { root: number | null; encrypted: boolean; /** /Prev or /XRefStm: another revision or a hybrid. */ chained: boolean; /** /Size, when it is one integer. */ size: number | null };

const outerOf = (value: PdfValue | undefined): Outer | null => {
  const dict = dictOf(value);
  if (!dict) return null;
  const root = dict.get("Root");
  // Two /Root keys: readers differ on which one counts, so no root is believed.
  const twice = value?.t === "dict" && value.dups?.has("Root");
  return { root: root?.t === "ref" && !twice ? root.n : null, encrypted: dict.has("Encrypt"), chained: dict.has("Prev") || dict.has("XRefStm"), size: value?.t === "dict" && value.dups?.has("Size") ? null : intOf(dict.get("Size")) };
};

const trailerBudget = (): ValueBudget => valueBudget(50_000);

/** The dictionary after the keyword `trailer` found at `at` in `bytes`. */
function trailerAt(bytes: Buffer, at: number): Outer | null {
  const parsed = parseValue(bytes, at + 7, 0, trailerBudget(), true);
  return parsed.ok ? outerOf(parsed.value) : null;
}

export async function probePdf(source: ByteSource, options: ProbeOptions): Promise<PdfProbe> {
  const work: Work = { steps: 0 };
  try {
    return await probeWith(source, options, work);
  } finally {
    if (options.stats) options.stats.steps = work.steps;
  }
}

async function probeWith(source: ByteSource, options: ProbeOptions, work: Work): Promise<PdfProbe> {
  const budget: ProbeBudget = { ...DEFAULT_PROBE_BUDGET, ...options.budget };
  const now = options.now ?? Date.now;
  const startedAt = now();
  const timeUp = () => now() - startedAt > budget.maxMillis || (options.deadlineAt !== undefined && now() >= options.deadlineAt);
  let scannedBytes = 0;
  let trailerBytes = 0;
  const size = source.size;
  if (!Number.isSafeInteger(size) || size < 1) return { status: "refused", code: "EMPTY_SOURCE", scannedBytes };

  const read = async (start: number, end: number): Promise<Buffer | null> => {
    const stop = Math.min(end, size);
    try {
      const bytes = await source.read(start, stop);
      scannedBytes += bytes.byteLength;
      if (bytes.byteLength !== stop - start) return null;
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } catch {
      return null;
    }
  };

  const head = await read(0, HEAD_READ);
  if (!head) return { status: "read_failed", scannedBytes };
  const magic = head.indexOf("%PDF-");
  // Decided on the bytes that are there: no `%PDF-` beginning inside the window is not a PDF; one at byte 0 needs its version
  // digit; one later is a PDF some readers open (HEADER_OFFSET below), whatever follows it, so it is never "not a PDF".
  if (magic < 0 || magic >= HEAD_BYTES) return { status: "refused", code: "NOT_A_PDF", scannedBytes };
  if (magic === 0 && (5 >= head.length || head[5]! < 48 || head[5]! > 57)) return { status: "refused", code: "NOT_A_PDF", scannedBytes };

  // The tail says where the cross-reference starts and whether the file was cut short. It is read
  // first so a file larger than the scan budget is still checked for an /Encrypt entry in its trailer.
  const tailStart = Math.max(0, size - TAIL_BYTES);
  const tail = await read(tailStart, size);
  if (!tail) return { status: "read_failed", scannedBytes };
  const blockers: UnknownReason[] = [];
  // Every offset in the file (xref entries, startxref, object starts) is measured by some readers from the `%PDF-`
  // header, not from byte 0 (qpdf, pdfium; review LI-1 r5): with junk in front the scan and a reader would follow
  // different tables. Only a header at byte 0 gives one meaning; this is unknown, not "not a PDF".
  if (magic !== 0) blockers.push("HEADER_OFFSET");
  const lastEof = tail.lastIndexOf("%%EOF");
  if (lastEof < 0 || tail.length - lastEof > 1024 + 5) blockers.push("TRUNCATED_FILE");
  else if (skipBlank(tail, lastEof + 5) < tail.length) blockers.push("MULTIPLE_REVISIONS"); // bytes after the final %%EOF: an appended update or junk

  let xrefOffset: number | null = null;
  let xrefHead: Buffer | null = null;
  const sx = tail.lastIndexOf("startxref");
  let sxDigits = "";
  if (sx >= 0) {
    let p = skipBlank(tail, sx + 9);
    while (p < tail.length && tail[p]! >= 48 && tail[p]! <= 57 && sxDigits.length < 16) { sxDigits += String.fromCharCode(tail[p]!); p += 1; }
  }
  if (sxDigits === "" || sxDigits.length > 15) blockers.push("XREF_MISSING");
  else {
    const offset = Number(sxDigits);
    if (Number.isSafeInteger(offset) && offset < size) {
      xrefHead = await read(offset, offset + XREF_PROBE_BYTES);
      if (!xrefHead) return { status: "read_failed", scannedBytes };
      const p = skipBlank(xrefHead, 0);
      const classic = startsWithAt(xrefHead, p, "xref");
      const direct = findObjMarker(xrefHead, 0, true);
      if (classic || (direct !== null && direct.start === p)) xrefOffset = offset;
    }
    if (xrefOffset === null) blockers.push("XREF_OFFSET_INVALID");
  }

  // The outer trailer: the dictionary the last startxref leads to. Its /Root is the only root believed.
  let outer: Outer | null = null;
  const trailerRead = async (start: number, wanted: number): Promise<Buffer | null | "budget"> => {
    const end = Math.min(start + wanted, size);
    if (end <= start) return Buffer.alloc(0);
    if (trailerBytes + (end - start) > budget.maxTrailerBytes) return "budget";
    trailerBytes += end - start;
    return read(start, end);
  };
  let trailerCapped = false;
  if (xrefOffset !== null && xrefHead !== null) {
    if (startsWithAt(xrefHead, skipBlank(xrefHead, 0), "xref")) {
      if (xrefOffset >= tailStart) {
        const t = tail.indexOf("trailer", xrefOffset - tailStart);
        if (t >= 0) outer = trailerAt(tail, t);
      } else {
        // The table starts before the tail: look for its trailer keyword, a block at a time.
        let at = xrefOffset;
        let found = -1;
        while (found < 0 && at < size) {
          if (timeUp()) break;
          const block = await trailerRead(at, TRAILER_CHUNK + 7);
          if (block === "budget") { trailerCapped = true; break; }
          if (!block) return { status: "read_failed", scannedBytes };
          const hit = block.indexOf("trailer");
          if (hit >= 0) found = at + hit;
          else at += Math.max(1, block.length - 7);
          if (block.length < TRAILER_CHUNK + 7) break;
        }
        if (found >= 0) {
          const window = await trailerRead(found, TRAILER_WINDOW);
          if (window === "budget") trailerCapped = true;
          else if (!window) return { status: "read_failed", scannedBytes };
          else outer = trailerAt(window, 0);
        }
      }
    } else {
      const window = await trailerRead(xrefOffset, TRAILER_WINDOW);
      if (window === "budget") trailerCapped = true;
      else if (!window) return { status: "read_failed", scannedBytes };
      else {
        const marker = findObjMarker(window, 0, true);
        if (marker) {
          const parsed = parseValue(window, marker.bodyStart, 0, trailerBudget(), true);
          outer = parsed.ok ? outerOf(parsed.value) : null;
        }
      }
    }
  }
  // No usable pointer (or a table too large to search): the last trailer in the tail is the best
  // available evidence, enough to see /Encrypt; it is trusted for /Root only when the pointer was sound.
  const tailTrailer = tail.lastIndexOf("trailer");
  const fallback = tailTrailer >= 0 ? trailerAt(tail, tailTrailer) : null;
  if (outer === null && (xrefOffset === null || trailerCapped) && fallback !== null) {
    outer = fallback;
    if (xrefOffset === null) outer = { root: null, encrypted: fallback.encrypted, chained: fallback.chained, size: null };
  }

  // The cross-reference is the authority on which objects exist (review LI-1 r4, pdf-xref.ts). It is read before
  // the scan so the scan can be held against it as it goes; any failure to read it exactly is XREF_MISMATCH.
  let xref: Xref | null = null;
  let xrefBad = false;
  if (blockers.length === 0 && xrefOffset !== null && xrefHead !== null && size <= budget.maxScanBytes && size < 2 ** 31) {
    const lead = skipBlank(xrefHead, 0);
    const isClassic = startsWithAt(xrefHead, lead, "xref");
    const limits = { maxBytes: Math.max(0, Math.min(budget.maxXrefBytes, budget.maxScanBytes - size)), maxEntries: budget.maxXrefEntries };
    const result = isClassic
      ? await readClassicXref(read, size, xrefOffset + lead, limits, work)
      : await readXrefStream(read, size, xrefOffset + lead, limits, work);
    if (result.status === "read_failed") return { status: "read_failed", scannedBytes };
    if (result.status === "bad") xrefBad = true;
    else {
      xref = result.xref;
      if (isClassic) {
        // The trailer follows the table directly: it is the one trailer this file has, and its /Root is believed.
        const window = xref.trailerAt === null ? null : await trailerRead(xref.trailerAt, TRAILER_WINDOW);
        if (window === "budget") trailerCapped = true;
        else if (window === null && xref.trailerAt !== null) return { status: "read_failed", scannedBytes };
        const verified = window && window !== "budget" ? trailerAt(window, 0) : null;
        if (verified) outer = verified;
        else xrefBad = true;
      }
      if (outer === null || outer.size !== xref.top) xrefBad = true;
    }
  } else xrefBad = true;

  const scan: Scan = {
    nodes: new Map(), defined: new Uint8Array((MAX_OBJECT_NUMBER + 1) >> 3), revisions: false, unparsed: false,
    startxrefs: 0, eofs: 0, trailers: 0, xrefStreams: 0, ambiguous: false, timedOut: false, workExhausted: false, encrypted: (outer?.encrypted ?? false) || (fallback?.encrypted ?? false),
    unreadableObjectStream: false, tooManyObjects: false, foreignObjects: false, streamTrouble: false, oversizedObject: false, inflatedTotal: 0,
    xref, xrefMismatch: false,
  };

  // The scan, in chunks. `b` is the unconsumed window; `pos` is where scanning resumes inside it.
  let b: Buffer = Buffer.alloc(0);
  let pos = 0;
  type Mode = { kind: "normal" } | { kind: "skip"; remaining: number } | { kind: "until_end" };
  let mode = { kind: "normal" } as Mode;
  let verifyEnd = false;
  let waiting = false;
  /** True while `pos` is inside a `%` comment that began between objects. */
  let commentOpen = false;
  const scanEnd = Math.min(size, budget.maxScanBytes);
  // Inflated bytes count as steps, and are capped on their own (`maxInflatedTotal`, charged even when an inflate fails),
  // so the allowance for them is added here: a small file whose object stream expands a lot is not penalised twice.
  const workLimit = budget.maxWorkSteps ?? WORK_STEPS_PER_BYTE * scanEnd + 1_000_000 + budget.maxInflatedTotal;
  /** The file offset of `b[0]`, and the offset of the last object marker whose number was recorded. */
  let bBase = 0;
  let recordedUpTo = -1;
  let nextTimeCheck = TIME_CHECK_STEPS;

  /** Moves past top-level bytes between objects. Only a comment can hide an object marker there. */
  const crossJunk = (to: number) => {
    let c = commentOpen;
    for (let i = pos; i < to; i += 1) {
      const d = b[i]!;
      if (c) { if (d === 10 || d === 13) c = false; }
      else if (d === 37) { c = true; if (startsWithAt(b, i, "%%EOF")) scan.eofs += 1; }
      else if (d === 115 && startsWithAt(b, i, "startxref")) scan.startxrefs += 1;
      else if (d === 116 && startsWithAt(b, i, "trailer")) scan.trailers += 1;
    }
    work.steps += to - pos;
    commentOpen = c;
    pos = to;
  };
  /** Moves to the end of something the scan read as an object part: back at the top level, outside any comment. */
  const jump = (to: number) => { pos = to; commentOpen = false; };

  const consume = (final: boolean) => {
    waiting = false;
    for (;;) {
      if (work.steps > workLimit) { scan.workExhausted = true; return; }
      if (work.steps >= nextTimeCheck) {
        nextTimeCheck = work.steps + TIME_CHECK_STEPS;
        if (timeUp()) { scan.timedOut = true; return; }
      }
      if (mode.kind === "skip") {
        const room = b.length - pos;
        if (room < mode.remaining) { mode.remaining -= room; pos = b.length; return; }
        jump(pos + mode.remaining);
        mode = { kind: "normal" };
        verifyEnd = true;
      }
      if (verifyEnd) {
        const p = skipBlank(b, pos);
        if (!final && b.length - p < 9) { pos = Math.max(pos, b.length - 16); return; }
        if (startsWithAt(b, p, "endstream")) jump(p + 9);
        else scan.streamTrouble = true;
        verifyEnd = false;
      }
      if (mode.kind === "until_end") {
        const end = b.indexOf("endstream", pos);
        work.steps += (end < 0 ? b.length : end) - pos;
        if (findObjMarker(b, pos, final, end < 0 ? b.length : end, work)) scan.foreignObjects = true;
        if (end < 0) { pos = final ? b.length : Math.max(pos, b.length - MARKER_HOLD); return; }
        jump(end + 9);
        mode = { kind: "normal" };
        continue;
      }
      const hit = findObjMarker(b, pos, final, b.length, work);
      if (!hit) { crossJunk(final ? b.length : Math.max(pos, b.length - MARKER_HOLD)); return; }
      crossJunk(hit.start);
      if (commentOpen) {
        // Written inside a comment, this is not an object to a reader that follows the cross-reference, and
        // is one to a scan that does not: a count taken either way could be the smaller one.
        scan.ambiguous = true;
        pos = hit.bodyStart;
        continue;
      }
      const wait = () => { pos = hit.start; waiting = true; };
      const tooBig = () => b.length - hit.start >= budget.maxSegmentBytes;
      const vb = valueBudget(budget.maxTrackedObjects * 2 + 1_000);
      const parsed = parseValue(b, hit.bodyStart, 0, vb, final);
      work.steps += vb.steps;
      // Record the object number once, however many times a wait makes the scan come back to this marker.
      const claim = () => {
        if (bBase + hit.start <= recordedUpTo) return;
        recordedUpTo = bBase + hit.start;
        define(scan, hit.num);
        if (scan.xref && !xrefSeen(scan.xref, recordedUpTo, hit.num, hit.gen)) scan.xrefMismatch = true;
      };
      if (!parsed.ok) {
        if (!(parsed.why === "more" && !tooBig())) { claim(); scan.unparsed = true; }
        if (parsed.why === "more" && !tooBig()) { wait(); return; }
        if (parsed.why === "more") scan.oversizedObject = true;
        // Resume past every string, hex string and comment the failed parse read, never at a marker inside
        // one: re-parsing from each of those markers is what made the scan quadratic. A marker found inside
        // what is skipped cannot be told from a hidden object, so the answer becomes ambiguous.
        const limit = final ? b.length : Math.max(hit.bodyStart, b.length - MARKER_HOLD);
        const resume = Math.max(hit.bodyStart, Math.min(vb.reach, limit));
        if (resume > hit.bodyStart && findObjMarker(b, hit.bodyStart, final, resume, work)) scan.ambiguous = true;
        jump(resume);
        continue;
      }
      const value = parsed.value;
      claim();
      jump(parsed.end);
      if (value.t !== "dict") continue;
      const dict = value.map;

      // Is a stream attached?
      const keyword = skipBlank(b, parsed.end);
      let streamBody = -1;
      if (keyword < b.length && b[keyword] === 115) {
        if (!final && b.length - keyword < 8) { wait(); return; }
        if (startsWithAt(b, keyword, "stream")) {
          const after = keyword + 6;
          if (b[after] === 10) streamBody = after + 1;
          else if (b[after] === 13) streamBody = after + (b[after + 1] === 10 ? 2 : 1);
        }
      } else if (keyword >= b.length && !final) { wait(); return; }

      const type = nameOf(dict.get("Type"));
      if (type === "XRef") {
        scan.xrefStreams += 1;
        if (dict.has("Encrypt")) scan.encrypted = true;
        if (dict.has("Prev") || dict.has("XRefStm")) scan.revisions = true;
      }
      if (type !== "ObjStm") note(scan, budget, hit.num, value);
      if (streamBody < 0) continue;

      const declared = intOf(dict.get("Length"));
      if (type === "ObjStm") {
        let bodyEnd = -1;
        let resume = -1;
        if (declared !== null && declared <= budget.maxSegmentBytes) {
          const need = streamBody + declared;
          if (!final && b.length < need + 16) { wait(); return; }
          const p = skipBlank(b, need);
          if (need <= b.length && startsWithAt(b, p, "endstream")) { bodyEnd = need; resume = p + 9; }
        }
        if (bodyEnd < 0) {
          const end = b.indexOf("endstream", streamBody);
          work.steps += (end < 0 ? b.length : end) - streamBody;
          if (end < 0 && !final && b.length - streamBody <= budget.maxSegmentBytes) { wait(); return; }
          if (end >= 0 && end - streamBody <= budget.maxSegmentBytes) { bodyEnd = end; resume = end + 9; }
        }
        if (bodyEnd < 0) {
          // Too long to hold, or never ends: its objects stay unseen, and its body is walked past.
          scan.unreadableObjectStream = true;
          pos = streamBody;
          mode = { kind: "until_end" };
          continue;
        }
        readObjectStream(scan, budget, work, hit.num, dict, b.subarray(streamBody, bodyEnd));
        work.steps += bodyEnd - streamBody;
        jump(resume);
        continue;
      }
      pos = streamBody;
      mode = declared !== null ? { kind: "skip", remaining: declared } : { kind: "until_end" };
    }
  };

  let reason: UnknownReason | null = null;
  let truncatedRead = false;
  let filePos = 0;
  const stopped = () => (scan.timedOut ? "TIME_BUDGET_EXHAUSTED" : scan.workExhausted ? "WORK_BUDGET_EXHAUSTED" : null);
  if (timeUp()) reason = "TIME_BUDGET_EXHAUSTED";
  while (reason === null && filePos < scanEnd) {
    if (timeUp()) { reason = "TIME_BUDGET_EXHAUSTED"; break; }
    // A parse that is waiting on one large object reads as much again as it holds, so the work stays linear.
    const want = Math.min(waiting ? Math.max(budget.chunkBytes, b.length - pos) : budget.chunkBytes, scanEnd - filePos);
    const bytes = await read(filePos, filePos + want);
    if (!bytes) return { status: "read_failed", scannedBytes };
    filePos += want;
    const keep = Math.max(0, pos - 1);
    b = Buffer.concat([b.subarray(keep), bytes]);
    pos -= keep;
    bBase += keep;
    consume(false);
    if (scan.tooManyObjects) break;
    reason = stopped();
  }
  if (reason === null && size > scanEnd) reason = "SCAN_BUDGET_EXHAUSTED";
  if (reason === null || reason === "SCAN_BUDGET_EXHAUSTED") {
    consume(true);
    reason = stopped() ?? reason;
    if (mode.kind === "skip" && mode.remaining > 0) truncatedRead = true;
  }
  if (truncatedRead && reason === null) scan.streamTrouble = true;

  if (scan.encrypted) return { status: "refused", code: "ENCRYPTED_SOURCE", scannedBytes };

  const leaves = [...scan.nodes.values()].filter((node) => node.kind === "page").length;
  // Never a refusal here: the page objects found include orphans and superseded ones, so their number says nothing
  // about the file's own page count. It is only the lower bound the tree walk would not have gone below.
  const unknown = (why: UnknownReason): PdfProbe =>
    ({ status: "unknown", reason: why, lowerBound: leaves, upperBound: Math.max(options.upperBoundPages, leaves), scannedBytes });

  if (scan.tooManyObjects) return unknown("TOO_MANY_OBJECTS");
  if (reason !== null) return unknown(reason);
  if (blockers.length > 0) return unknown(blockers[0]!);
  if (scan.foreignObjects) return unknown("OBJECTS_INSIDE_STREAM");
  if (scan.streamTrouble) return unknown("STREAM_LENGTH_INVALID");
  if (scan.oversizedObject) return unknown("PAGE_TREE_INCOMPLETE");
  // One revision, one classic table or one xref stream, nothing else.
  const classic = xrefHead !== null && startsWithAt(xrefHead, skipBlank(xrefHead, 0), "xref");
  if (scan.revisions || outer?.chained || scan.startxrefs !== 1 || scan.eofs !== 1
      || (classic ? scan.trailers !== 1 || scan.xrefStreams !== 0 : scan.trailers !== 0 || scan.xrefStreams !== 1)) return unknown("MULTIPLE_REVISIONS");
  if (scan.unparsed) return unknown("OBJECT_UNPARSEABLE");
  if (scan.unreadableObjectStream) return unknown("OBJECT_STREAM_UNSUPPORTED");
  if (scan.ambiguous) return unknown("AMBIGUOUS_STRUCTURE");
  // The scan and the cross-reference name the same objects, or the scan is not believed.
  if (xrefBad || xref === null || scan.xrefMismatch || !xrefComplete(xref)) return unknown("XREF_MISMATCH");
  if (outer === null || outer.root === null) return unknown("ROOT_NOT_VERIFIED");
  const walked = walkTree(scan, budget, outer.root);
  if (!walked.ok) return unknown(walked.reason);
  return { status: "counted", pages: walked.leaves, basis: "page_tree_walked", scannedBytes };
}

/** A ByteSource over a Buffer, for tests and for callers that already hold a small object. */
export const bufferSource = (bytes: Uint8Array): ByteSource => ({
  size: bytes.byteLength,
  read: async (start, end) => bytes.subarray(start, Math.min(end, bytes.byteLength)),
});
