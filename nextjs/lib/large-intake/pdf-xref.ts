import { inflateSync } from "node:zlib";
import { findObjMarker, isWs, parseValue, skipBlank, startsWithAt, valueBudget, type PdfValue, type Work } from "./pdf-syntax";

/*
  WO-LI-1 (review LI-1 r4): the cross-reference as the AUTHORITY on which objects exist.

  A reader that follows the cross-reference finds the objects the file's own table points at; a linear scan
  finds every `N G obj` it sees. Those two sets are the same only in a file nobody tampered with. A decoy
  `2 0 obj` at top level plus the real one hidden in a stream body or a string, with the table pointing at the
  hidden one, makes the scan count the decoy and every reader count the real tree (review r4 B1). So the scan is
  only believed when the two sets are the same set:

    - every in-use classic entry, and every type-1 xref-stream entry, points at the first digit of an
      `N G obj` the scan found at top level, with that number and that generation;
    - every object the scan found at top level has such an entry (the xref stream object itself is the one
      allowed exception: it need not list itself);
    - every type-2 entry names an object stream the scan found and inflated, at the index where the stream's own
      header lists that object, and every member of that stream is listed;
    - no object number is listed twice, every number is below /Size, and /Size is one more than the highest
      number the table covers;
    - the table is exactly the grammar below (any deviation is not guessed at).

  This module reads the table and holds it; the scan in pdf-probe.ts feeds it what it finds, in file order, so
  the comparison is one merge pass and holds no second copy of the objects.

  Classic table:  `xref` EOL, then subsections `first count` EOL followed by exactly `count` entries of 20 bytes
  (`oooooooooo ggggg n|f` and a two-byte end of line: SP LF, SP CR or CR LF), then `trailer`.
  Xref stream:    an object `<< /Type /XRef /W [a b c] /Size n [/Index [...]] [/Filter /FlateDecode
                  [/DecodeParms << /Predictor 10..15 /Columns a+b+c >>]] /Length n >>` with a direct /Length.
*/

/** Object numbers above this are not tracked (a 64 MiB file cannot hold that many objects): unknown, not a guess. */
export const MAX_OBJECT_NUMBER = (1 << 25) - 1;
/** The most object streams a table may name, and the most members one may have. */
const MAX_COMPRESSED_STREAMS = 50_000;
const MAX_MEMBER_INDEX = 100_000;
const KEY_SCALE = 2 ** 21;
const HEAD_WINDOW = 16 * 1024;

export type Reader = (start: number, endExclusive: number) => Promise<Buffer | null>;
export type XrefLimits = { maxBytes: number; maxEntries: number };

export type Xref = {
  count: number;
  /** In-use (type 1) entries as `offset * 2^21 + entry index`, sorted by offset once `seal` has run. */
  keys: Float64Array;
  nums: Uint32Array;
  gens: Uint32Array;
  /** The next key the scan has not matched. */
  next: number;
  /** Type 2 entries: object stream number -> member object numbers by index. */
  compressed: Map<number, number[]>;
  /** One more than the highest object number the table covers (compared with the trailer's /Size). */
  top: number;
  /** Absolute offset of the xref stream object (exempt from needing an entry), or null for a classic table. */
  streamAt: number | null;
  /** Absolute offset of the `trailer` keyword of a classic table. */
  trailerAt: number | null;
};

export type XrefRead = { status: "ok"; xref: Xref } | { status: "bad" } | { status: "read_failed" };

const FAILED = Symbol("read failed");
const BAD = { status: "bad" } as const;

function makeXref(capacity: number, streamAt: number | null): Xref {
  return {
    count: 0, keys: new Float64Array(capacity), nums: new Uint32Array(capacity), gens: new Uint32Array(capacity), next: 0,
    compressed: new Map(), top: 0, streamAt, trailerAt: null,
  };
}

/** Records one entry; false when it cannot be right (number out of range, listed twice, a type-2 index out of range). */
function addEntry(x: Xref, listed: Uint8Array, size: number, num: number, kind: number, f2: number, f3: number): boolean {
  if (num > MAX_OBJECT_NUMBER) return false;
  if (listed[num >> 3]! & (1 << (num & 7))) return false;
  listed[num >> 3]! |= 1 << (num & 7);
  if (num + 1 > x.top) x.top = num + 1;
  if (kind === 0) return true;
  if (kind === 1) {
    if (num === 0 || f2 < 1 || f2 >= size || f3 > 0xffff) return false;
    if (x.count >= x.keys.length) return false;
    x.keys[x.count] = f2 * KEY_SCALE + x.count;
    x.nums[x.count] = num;
    x.gens[x.count] = f3;
    x.count += 1;
    return true;
  }
  if (kind === 2) {
    if (f3 >= MAX_MEMBER_INDEX || num === 0) return false;
    let members = x.compressed.get(f2);
    if (!members) {
      if (x.compressed.size >= MAX_COMPRESSED_STREAMS) return false;
      members = [];
      x.compressed.set(f2, members);
    }
    if (members[f3] !== undefined) return false;
    members[f3] = num;
    return true;
  }
  return false;
}

/** Sorts the in-use entries by offset; false when two entries share an offset. */
function seal(x: Xref): boolean {
  const used = x.keys.subarray(0, x.count);
  used.sort();
  for (let i = 1; i < used.length; i += 1) {
    if (Math.floor(used[i]! / KEY_SCALE) === Math.floor(used[i - 1]! / KEY_SCALE)) return false;
  }
  return true;
}

const digitsAt = (b: Buffer, from: number, to: number) => {
  let v = 0;
  for (let i = from; i < to; i += 1) {
    const d = b[i]!;
    if (d < 48 || d > 57) return -1;
    v = v * 10 + (d - 48);
  }
  return v;
};

/** A classic table starting at the `xref` keyword at absolute offset `at`. */
export async function readClassicXref(read: Reader, size: number, at: number, limits: XrefLimits, work: Work): Promise<XrefRead> {
  let buf: Buffer = Buffer.alloc(0);
  let base = at;
  let p = 0;
  let bytesRead = 0;
  const need = async (n: number): Promise<boolean> => {
    if (buf.length - p >= n) return true;
    const from = base + buf.length;
    const want = Math.min(Math.max(n - (buf.length - p), 64 * 1024), size - from, limits.maxBytes - bytesRead);
    if (want <= 0) return false;
    const more = await read(from, from + want);
    if (!more) throw FAILED;
    bytesRead += more.length;
    buf = Buffer.concat([buf.subarray(p), more]);
    base += p;
    p = 0;
    return buf.length - p >= n;
  };
  try {
    const capacity = Math.min(limits.maxEntries, Math.floor((size - at) / 20) + 1);
    const x = makeXref(capacity, null);
    const listed = new Uint8Array((MAX_OBJECT_NUMBER + 1) >> 3);
    if (!(await need(4)) || !startsWithAt(buf, p, "xref")) return BAD;
    p += 4;
    let entries = 0;
    for (;;) {
      // Blank space between the keyword and a subsection header, or before `trailer`.
      for (;;) {
        if (!(await need(1))) return BAD;
        if (!isWs(buf[p]!)) break;
        p += 1;
        work.steps += 1;
      }
      await need(32);
      if (startsWithAt(buf, p, "trailer")) { x.trailerAt = base + p; break; }
      let q = p;
      while (q < buf.length && q - p <= 10 && buf[q]! >= 48 && buf[q]! <= 57) q += 1;
      const first = q - p >= 1 && q - p <= 10 ? digitsAt(buf, p, q) : -1;
      if (first < 0 || q >= buf.length || !isWs(buf[q]!)) return BAD;
      let s = q;
      while (s < buf.length && isWs(buf[s]!) && s - q < 8) s += 1;
      let e = s;
      while (e < buf.length && e - s <= 8 && buf[e]! >= 48 && buf[e]! <= 57) e += 1;
      const count = e - s >= 1 && e - s <= 8 ? digitsAt(buf, s, e) : -1;
      if (count < 0 || e >= buf.length || !isWs(buf[e]!) || entries + count > limits.maxEntries) return BAD;
      p = e;
      entries += count;
      for (;;) {
        if (!(await need(1))) return BAD;
        if (!isWs(buf[p]!)) break;
        p += 1;
      }
      for (let i = 0; i < count; i += 1) {
        if (!(await need(20))) return BAD;
        const o = p;
        const kind = buf[o + 17];
        const eol = (buf[o + 18] === 32 && (buf[o + 19] === 10 || buf[o + 19] === 13)) || (buf[o + 18] === 13 && buf[o + 19] === 10);
        const offset = digitsAt(buf, o, o + 10);
        const gen = digitsAt(buf, o + 11, o + 16);
        if (buf[o + 10] !== 32 || buf[o + 16] !== 32 || (kind !== 110 && kind !== 102) || !eol || offset < 0 || gen < 0) return BAD;
        if (!addEntry(x, listed, size, first + i, kind === 110 ? 1 : 0, offset, gen)) return BAD;
        p += 20;
        work.steps += 20;
      }
    }
    return seal(x) ? { status: "ok", xref: x } : BAD;
  } catch (error) {
    if (error === FAILED) return { status: "read_failed" };
    throw error;
  }
}

const nameOf = (v: PdfValue | undefined) => (v?.t === "name" ? v.v : null);
const intOf = (v: PdfValue | undefined) => (v?.t === "int" && v.v >= 0 ? v.v : null);

/** Undoes a PNG predictor (10..15): each row is a filter byte and `columns` bytes. Null when the data is not whole rows. */
function undoPng(data: Buffer, columns: number): Buffer | null {
  const stride = columns + 1;
  if (columns < 1 || data.length % stride !== 0) return null;
  const rows = data.length / stride;
  const out = Buffer.alloc(rows * columns);
  for (let r = 0; r < rows; r += 1) {
    const tag = data[r * stride]!;
    for (let c = 0; c < columns; c += 1) {
      const raw = data[r * stride + 1 + c]!;
      const left = c > 0 ? out[r * columns + c - 1]! : 0;
      const up = r > 0 ? out[(r - 1) * columns + c]! : 0;
      const upLeft = r > 0 && c > 0 ? out[(r - 1) * columns + c - 1]! : 0;
      let add: number;
      if (tag === 0) add = 0;
      else if (tag === 1) add = left;
      else if (tag === 2) add = up;
      else if (tag === 3) add = (left + up) >> 1;
      else if (tag === 4) {
        const pa = Math.abs(up - upLeft);
        const pb = Math.abs(left - upLeft);
        const pc = Math.abs(left + up - 2 * upLeft);
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else return null;
      out[r * columns + c] = (raw + add) & 255;
    }
  }
  return out;
}

const be = (b: Buffer, from: number, width: number) => {
  let v = 0;
  for (let i = 0; i < width; i += 1) v = v * 256 + b[from + i]!;
  return v;
};

/** An xref stream: the object starting at absolute offset `at`. */
export async function readXrefStream(read: Reader, size: number, at: number, limits: XrefLimits, work: Work): Promise<XrefRead> {
  try {
    const head = await read(at, Math.min(at + HEAD_WINDOW, size));
    if (!head) throw FAILED;
    const marker = findObjMarker(head, 0, true);
    if (!marker || marker.start !== 0) return BAD;
    const parsed = parseValue(head, marker.bodyStart, 0, valueBudget(2_000), true);
    if (!parsed.ok || parsed.value.t !== "dict" || parsed.value.dups) return BAD;
    const dict = parsed.value.map;
    if (nameOf(dict.get("Type")) !== "XRef") return BAD;
    const keyword = skipBlank(head, parsed.end);
    if (!startsWithAt(head, keyword, "stream")) return BAD;
    let bodyAt = keyword + 6;
    if (head[bodyAt] === 10) bodyAt += 1;
    else if (head[bodyAt] === 13 && head[bodyAt + 1] === 10) bodyAt += 2;
    else return BAD;
    const length = intOf(dict.get("Length"));
    const sizeValue = intOf(dict.get("Size"));
    const w = dict.get("W");
    if (length === null || length > limits.maxBytes || sizeValue === null || w?.t !== "arr" || w.items.length !== 3 || at + bodyAt + length > size) return BAD;
    const widths = w.items.map((item) => (item.t === "int" && item.v >= 0 && item.v <= 7 ? item.v : -1));
    if (widths.some((v) => v < 0) || widths[1]! < 1) return BAD;
    const rowWidth = widths[0]! + widths[1]! + widths[2]!;
    const raw = await read(at + bodyAt, Math.min(size, at + bodyAt + length + 16));
    if (!raw) throw FAILED;
    if (raw.length < length || !startsWithAt(raw, skipBlank(raw, length), "endstream")) return BAD;
    let data: Buffer = raw.subarray(0, length);

    // Index: pairs of (first, count); the default is the whole of /Size.
    const index = dict.get("Index");
    const ranges: Array<[number, number]> = [];
    if (index === undefined) ranges.push([0, sizeValue]);
    else {
      if (index.t !== "arr" || index.items.length % 2 !== 0 || index.items.length === 0 || index.items.length > 2_000) return BAD;
      for (let i = 0; i < index.items.length; i += 2) {
        const first = intOf(index.items[i]);
        const count = intOf(index.items[i + 1]);
        if (first === null || count === null) return BAD;
        ranges.push([first, count]);
      }
    }
    let rows = 0;
    for (const [, count] of ranges) rows += count;
    if (rows > limits.maxEntries) return BAD;

    const filter = dict.get("Filter");
    if (filter !== undefined) {
      if (nameOf(filter) !== "FlateDecode") return BAD;
      const wanted = rows * (rowWidth + 1);
      try {
        data = inflateSync(data, { maxOutputLength: Math.max(1, wanted) });
      } catch {
        return BAD;
      }
      work.steps += data.length;
      const parms = dict.get("DecodeParms");
      if (parms !== undefined) {
        if (parms.t !== "dict" || parms.dups) return BAD;
        const predictor = intOf(parms.map.get("Predictor")) ?? 1;
        const columns = intOf(parms.map.get("Columns")) ?? 1;
        for (const key of parms.map.keys()) if (key !== "Predictor" && key !== "Columns") return BAD;
        if (predictor === 1) { if (columns !== 1 && parms.map.has("Columns")) return BAD; }
        else if (predictor >= 10 && predictor <= 15 && columns === rowWidth) {
          const plain = undoPng(data, columns);
          if (!plain) return BAD;
          data = plain;
        } else return BAD;
      }
    } else if (dict.has("DecodeParms")) return BAD;
    if (rowWidth < 1 || data.length !== rows * rowWidth) return BAD;

    const x = makeXref(Math.min(limits.maxEntries, rows), at);
    const listed = new Uint8Array((MAX_OBJECT_NUMBER + 1) >> 3);
    let cursor = 0;
    let top = 0;
    for (const [first, count] of ranges) {
      if (first + count > MAX_OBJECT_NUMBER + 1) return BAD;
      for (let i = 0; i < count; i += 1) {
        const kind = widths[0] === 0 ? 1 : be(data, cursor, widths[0]!);
        const f2 = be(data, cursor + widths[0]!, widths[1]!);
        const f3 = widths[2] === 0 ? 0 : be(data, cursor + widths[0]! + widths[1]!, widths[2]!);
        cursor += rowWidth;
        if (!addEntry(x, listed, size, first + i, kind, f2, f3)) return BAD;
      }
      top = Math.max(top, first + count);
    }
    work.steps += data.length;
    x.top = top;
    return seal(x) ? { status: "ok", xref: x } : BAD;
  } catch (error) {
    if (error === FAILED) return { status: "read_failed" };
    throw error;
  }
}

/**
  The scan met the top-level object `num gen obj` at absolute offset `offset` (objects arrive in file order).
  False when the table does not agree: an entry pointing at something that is not an object, an object with no
  entry, or an entry for a different number or generation.
*/
export function xrefSeen(x: Xref, offset: number, num: number, gen: number): boolean {
  if (x.next < x.count) {
    const key = x.keys[x.next]!;
    const at = Math.floor(key / KEY_SCALE);
    if (at < offset) return false;
    if (at === offset) {
      const i = key - at * KEY_SCALE;
      x.next += 1;
      return x.nums[i] === num && x.gens[i] === gen;
    }
  }
  return offset === x.streamAt;
}

/** The scan inflated object stream `streamNum`; its header listed `count` members, number i at `header[2 * i]`. */
export function xrefMembers(x: Xref, streamNum: number, header: readonly number[], count: number): boolean {
  const listed = x.compressed.get(streamNum);
  if (!listed || listed.length !== count) return false;
  for (let i = 0; i < count; i += 1) if (listed[i] !== header[i * 2]) return false;
  x.compressed.delete(streamNum);
  return true;
}

/** The scan is over: nothing the table lists may be left over. */
export const xrefComplete = (x: Xref) => x.next === x.count && x.compressed.size === 0;
