import { inflateSync } from "node:zlib";
import {
  MARKER_HOLD, findObjMarker, parseValue, skipBlank, startsWithAt, valueBudget,
  type PdfValue, type ValueBudget, type Work,
} from "./pdf-syntax";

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

  This is a structural scan, not a PDF reader: it does not parse the cross-reference table, it
  inflates only /FlateDecode object streams (to find page-tree objects stored in them), and it never
  interprets page content. The page count the pipeline settles on is still the one its reader
  observes, capped at what the customer approved; this module only decides what may be quoted and
  planned before any spend. What it does NOT claim: that the file opens in a given viewer, that a
  tree it counted is the tree a reader would choose after an incremental update it could not see
  (objects are keyed by number and a later definition wins, which is the PDF rule), a file whose
  author wrote a self-consistent tree that lies (the quote is capped at the maximum the customer
  approved and settlement uses what the reader observes), or anything about a file larger than the
  scan budget (that ends as unknown, with the budget as the reason).

  Ambiguity is never resolved towards a smaller number. A structure that two readers could read
  differently ends `unknown` (AMBIGUOUS_STRUCTURE), and `unknown` is quoted at the upper bound, never at a
  lower count: an object marker written inside a `%` comment or swallowed by a string a failed parse was
  reading; a key written twice in a Catalog, Pages or Page dictionary (or in the trailer, for /Root); an
  page-tree object number defined twice with different content (which definition a reader takes is
  decided by a cross-reference table this scan does not read, and a file's author controls that table;
  a redefinition that says the same thing, such as a Catalog that only gains an /AcroForm, is harmless).
  What this still cannot see is a self-consistent file whose single definition of every object is a lie
  the table agrees with, which is why settlement (WO-LI-6) must cap at the approved maximum and hold a
  run whose reader count exceeds it.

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
};

/** Scanner steps (bytes passed over, retries included) allowed per scannable byte. Uncalibrated start value. */
export const WORK_STEPS_PER_BYTE = 24;
/** The deadline is read in the scan loop each time the step counter has moved this far. */
export const TIME_CHECK_STEPS = 64 * 1024;
const HEAD_BYTES = 1024;
const TAIL_BYTES = 4096;
const XREF_PROBE_BYTES = 32;
const TRAILER_WINDOW = 16 * 1024;
const TRAILER_CHUNK = 64 * 1024;

/** The most a probe reads, in total: the scan plus the fixed head, tail, xref and trailer reads. */
export const probeReadCeiling = (budget: Partial<ProbeBudget> = {}) => {
  const merged = { ...DEFAULT_PROBE_BUDGET, ...budget };
  return merged.maxScanBytes + HEAD_BYTES + TAIL_BYTES + XREF_PROBE_BYTES + merged.maxTrailerBytes;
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
  | "AMBIGUOUS_STRUCTURE";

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

type Scan = {
  nodes: Map<number, Node>;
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
};

const dictOf = (value: PdfValue | undefined) => (value?.t === "dict" ? value.map : null);
const nameOf = (value: PdfValue | undefined) => (value?.t === "name" ? value.v : null);
const intOf = (value: PdfValue | undefined) => (value?.t === "int" && value.v >= 0 ? value.v : null);

function note(scan: Scan, budget: ProbeBudget, num: number, value: Extract<PdfValue, { t: "dict" }>) {
  const dict = value.map;
  const type = nameOf(dict.get("Type"));
  if (type !== "Page" && type !== "Pages" && type !== "Catalog") {
    if (value.dups?.has("Type")) scan.ambiguous = true;
    return;
  }
  if (value.dups) scan.ambiguous = true;
  const prior = scan.nodes.get(num);
  if (!prior && scan.nodes.size >= budget.maxTrackedObjects) { scan.tooManyObjects = true; return; }
  // The later definition is kept for the walk, but a definition that differs from an earlier one makes the answer ambiguous.
  const keep = (node: Node) => {
    if (prior && JSON.stringify(prior) !== JSON.stringify(node)) scan.ambiguous = true;
    scan.nodes.set(num, node);
  };
  if (type === "Page") { keep({ kind: "page" }); return; }
  if (type === "Catalog") {
    const pages = dict.get("Pages");
    keep({ kind: "catalog", pages: pages?.t === "ref" ? pages.n : null });
    return;
  }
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
  keep({ kind: "pages", count: intOf(dict.get("Count")), kids });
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

function readObjectStream(scan: Scan, budget: ProbeBudget, dict: Map<string, PdfValue>, body: Buffer) {
  const first = intOf(dict.get("First"));
  const count = intOf(dict.get("N"));
  const filter = dict.get("Filter");
  const flate = nameOf(filter) === "FlateDecode" || (filter?.t === "arr" && filter.items.length === 1 && nameOf(filter.items[0]) === "FlateDecode");
  const ok = flate && !dict.has("DecodeParms") && first !== null && count !== null && count >= 1 && count <= budget.maxObjectsPerStream;
  if (!ok) { scan.unreadableObjectStream = true; return; }
  const room = Math.min(budget.maxInflatedPerStream, budget.maxInflatedTotal - scan.inflatedTotal);
  if (room <= 0) { scan.unreadableObjectStream = true; return; }
  let decoded: Buffer;
  try {
    decoded = inflateSync(body, { maxOutputLength: room });
  } catch {
    // Encrypted, corrupt or larger than the bound: its objects stay unseen.
    scan.unreadableObjectStream = true;
    return;
  }
  scan.inflatedTotal += decoded.length;
  if (first > decoded.length) { scan.unreadableObjectStream = true; return; }
  const header = readObjectStreamHeader(decoded, first, count);
  if (!header) { scan.unreadableObjectStream = true; return; }
  for (let i = 0; i < count; i += 1) {
    const num = header[i * 2]!;
    const start = first + header[i * 2 + 1]!;
    const stop = i + 1 < count ? first + header[(i + 1) * 2 + 1]! : decoded.length;
    if (start < first || stop < start || stop > decoded.length) { scan.unreadableObjectStream = true; return; }
    const member = parseValue(decoded.subarray(start, stop), 0, 0, valueBudget(budget.maxTrackedObjects * 2 + 1_000), true);
    if (member.ok && member.value.t === "dict") note(scan, budget, num, member.value);
  }
}

type Walk = { ok: true; leaves: number } | { ok: false; reason: UnknownReason };

function walkTree(scan: Scan, budget: ProbeBudget, root: number | null): Walk {
  const catalog = root === null ? null : scan.nodes.get(root);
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
  /** An absolute time (in `now()`'s clock) after which the probe stops reading, whatever its own budget says. */
  deadlineAt?: number;
  /** Injected for tests. */
  now?: () => number;
  /** Receives the scanner's step count (bytes passed over, retries included) whatever the outcome. */
  stats?: { steps: number };
};

type Outer = { root: number | null; encrypted: boolean };

const outerOf = (value: PdfValue | undefined): Outer | null => {
  const dict = dictOf(value);
  if (!dict) return null;
  const root = dict.get("Root");
  // Two /Root keys: readers differ on which one counts, so no root is believed.
  const twice = value?.t === "dict" && value.dups?.has("Root");
  return { root: root?.t === "ref" && !twice ? root.n : null, encrypted: dict.has("Encrypt") };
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

  const head = await read(0, HEAD_BYTES);
  if (!head) return { status: "read_failed", scannedBytes };
  const magic = head.indexOf("%PDF-");
  if (magic < 0 || magic + 5 >= head.length || head[magic + 5]! < 48 || head[magic + 5]! > 57) return { status: "refused", code: "NOT_A_PDF", scannedBytes };

  // The tail says where the cross-reference starts and whether the file was cut short. It is read
  // first so a file larger than the scan budget is still checked for an /Encrypt entry in its trailer.
  const tailStart = Math.max(0, size - TAIL_BYTES);
  const tail = await read(tailStart, size);
  if (!tail) return { status: "read_failed", scannedBytes };
  const blockers: UnknownReason[] = [];
  if (tail.subarray(Math.max(0, tail.length - 1024)).indexOf("%%EOF") < 0) blockers.push("TRUNCATED_FILE");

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
    if (xrefOffset === null) outer = { root: null, encrypted: fallback.encrypted };
  }

  const scan: Scan = {
    nodes: new Map(), ambiguous: false, timedOut: false, workExhausted: false, encrypted: (outer?.encrypted ?? false) || (fallback?.encrypted ?? false),
    unreadableObjectStream: false, tooManyObjects: false, foreignObjects: false, streamTrouble: false, oversizedObject: false, inflatedTotal: 0,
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
  const workLimit = WORK_STEPS_PER_BYTE * scanEnd + 1_000_000;
  let nextTimeCheck = TIME_CHECK_STEPS;

  /** Moves past top-level bytes between objects. Only a comment can hide an object marker there. */
  const crossJunk = (to: number) => {
    let c = commentOpen;
    for (let i = pos; i < to; i += 1) {
      const d = b[i]!;
      if (c) { if (d === 10 || d === 13) c = false; }
      else if (d === 37) c = true;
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
      if (!parsed.ok) {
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
      if (type === "XRef" && dict.has("Encrypt")) scan.encrypted = true;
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
        readObjectStream(scan, budget, dict, b.subarray(streamBody, bodyEnd));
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
  const unknown = (why: UnknownReason): PdfProbe =>
    leaves > options.upperBoundPages
      ? { status: "refused", code: "PAGES_EXCEED_BOUND", scannedBytes }
      : { status: "unknown", reason: why, lowerBound: leaves, upperBound: options.upperBoundPages, scannedBytes };

  if (scan.tooManyObjects) return unknown("TOO_MANY_OBJECTS");
  if (reason !== null) return unknown(reason);
  if (blockers.length > 0) return unknown(blockers[0]!);
  if (scan.ambiguous) return unknown("AMBIGUOUS_STRUCTURE");
  if (scan.foreignObjects) return unknown("OBJECTS_INSIDE_STREAM");
  if (scan.streamTrouble) return unknown("STREAM_LENGTH_INVALID");
  if (scan.oversizedObject) return unknown("PAGE_TREE_INCOMPLETE");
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
