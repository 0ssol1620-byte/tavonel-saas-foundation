/*
  WO-LI-1: the byte-level syntax the page counter reads, written as single-pass scanners.

  There is no regular expression anywhere in here, and none may be added: this runs over a customer's
  bytes, which are hostile (constitution: "every document is hostile data"), and a backtracking engine
  can be made to spend time quadratic in the input on a pattern that looks harmless (the review that
  retired the old `/Kids\s*\[([^\]]*)\]` pattern measured 22 s on a 512 KiB object). Every function
  here visits each byte a bounded number of times:

    - `skipSpace`        one forward pass over white space and comments.
    - `parseValue`       a recursive descent with a depth cap and a total value budget; a number is
                         read once, and the "N G R" look-ahead reads at most two further tokens, so
                         one white-space run is walked at most three times.
    - `findObjMarker`    `Buffer.indexOf("obj")` (native, linear) and, for each hit, a walk BACKWARDS
                         over at most 32 + 5 + 32 + 10 bytes. The walk cannot cross a previous hit,
                         because a hit's own letters stop it.

  A parse that runs out of bytes says "more" (the caller reads on); one that meets something that is
  not PDF syntax says "bad" (the caller moves past it). Neither guesses.

  Work is counted, not trusted. Every byte a scanner passes over adds to `ValueBudget.steps` (and to
  the caller's shared `Work`), and every string, hex string and comment a parse swallows moves
  `ValueBudget.reach` to its end. A caller that gives up on a parse resumes at `reach`, never at the next
  object marker inside a token the failed parse already read: that restart is what made an unclosed
  `(`, `<` or `%` after a marker, repeated, cost time quadratic in the input (review LI-1 r2 B1).
*/

export const isWs = (c: number) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
const isDelim = (c: number) =>
  c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;
const isDigit = (c: number) => c >= 48 && c <= 57;
const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

export type PdfValue =
  | { t: "int"; v: number }
  | { t: "real" }
  | { t: "name"; v: string }
  | { t: "ref"; n: number }
  | { t: "str" }
  | { t: "arr"; items: PdfValue[] }
  | { t: "dict"; map: Map<string, PdfValue>; dups?: Set<string> }
  | { t: "kw"; v: string };

export type Parsed<T> = { ok: true; value: T; end: number } | { ok: false; why: "more" | "bad" };
/** Bytes passed over by the scanners, summed by the caller over a whole probe. */
export type Work = { steps: number };
/**
  `values` caps the values one parse may make; `steps` counts the bytes it passed over; `reach` is the end of
  the furthest string, hex string or comment it swallowed (what a failed parse's caller must resume past).
*/
export type ValueBudget = { values: number; steps: number; reach: number };
export const valueBudget = (values: number): ValueBudget => ({ values, steps: 0, reach: 0 });

export const MAX_NESTING = 32;
/** The longest white-space run a marker may have between its tokens. */
const MAX_MARKER_SPACE = 32;
/** Bytes kept back at a chunk's end so a marker split across two chunks is found whole. */
export const MARKER_HOLD = 96;

/** White space and `%` comments. Returns the index of the next other byte, or `b.length`. */
export function skipSpace(b: Uint8Array, from: number, budget?: ValueBudget): number {
  let p = from;
  while (p < b.length) {
    const c = b[p]!;
    if (isWs(c)) p += 1;
    else if (c === 37) {
      p += 1;
      while (p < b.length && b[p] !== 10 && b[p] !== 13) p += 1;
      if (budget && p > budget.reach) budget.reach = p;
    } else break;
  }
  if (budget) budget.steps += p - from;
  return p;
}

/** White space only (a comment is not allowed between a stream's dictionary and its keyword's data). */
export function skipBlank(b: Uint8Array, from: number): number {
  let p = from;
  while (p < b.length && isWs(b[p]!)) p += 1;
  return p;
}

export function startsWithAt(b: Uint8Array, at: number, text: string): boolean {
  if (at < 0 || at + text.length > b.length) return false;
  for (let i = 0; i < text.length; i += 1) if (b[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

const text = (b: Uint8Array, start: number, end: number) => Buffer.from(b.buffer, b.byteOffset + start, end - start).toString("latin1");

/** The end of a run of regular characters (a name's, a number's or a keyword's). */
function regularEnd(b: Uint8Array, from: number): number {
  let q = from;
  while (q < b.length && !isWs(b[q]!) && !isDelim(b[q]!)) q += 1;
  return q;
}

/**
  One PDF object, from `start`. `final` says there are no more bytes: running out is then "bad", not
  "more". The budget counts every value made, so a megabyte of `1 1 1 ...` cannot become a heap of
  objects.
*/
export function parseValue(b: Uint8Array, start: number, depth: number, budget: ValueBudget, final: boolean): Parsed<PdfValue> {
  const more: Parsed<PdfValue> = { ok: false, why: final ? "bad" : "more" };
  const bad: Parsed<PdfValue> = { ok: false, why: "bad" };
  if (depth > MAX_NESTING) return bad;
  budget.values -= 1;
  if (budget.values < 0) return bad;
  const p = skipSpace(b, start, budget);
  if (p >= b.length) return more;
  const c = b[p]!;

  if (c === 47) {
    const q = regularEnd(b, p + 1);
    budget.steps += q - p;
    if (q >= b.length && !final) return more;
    return { ok: true, value: { t: "name", v: text(b, p + 1, Math.min(q, p + 1 + 128)) }, end: q };
  }

  if (c === 60) {
    if (p + 1 >= b.length) return more;
    if (b[p + 1] === 60) return parseDict(b, p + 2, depth, budget, final);
    const close = b.indexOf(62, p + 1);
    if (close < 0) { budget.steps += b.length - p; budget.reach = b.length; return more; }
    budget.steps += close + 1 - p;
    if (close + 1 > budget.reach) budget.reach = close + 1;
    return { ok: true, value: { t: "str" }, end: close + 1 };
  }

  if (c === 40) {
    let level = 1;
    let q = p + 1;
    while (q < b.length) {
      const d = b[q]!;
      if (d === 92) q += 2;
      else {
        if (d === 40) level += 1;
        else if (d === 41) {
          level -= 1;
          if (level === 0) {
            budget.steps += q + 1 - p;
            if (q + 1 > budget.reach) budget.reach = q + 1;
            return { ok: true, value: { t: "str" }, end: q + 1 };
          }
        }
        q += 1;
      }
    }
    budget.steps += b.length - p;
    budget.reach = b.length;
    return more;
  }

  if (c === 91) {
    const items: PdfValue[] = [];
    let q = p + 1;
    for (;;) {
      q = skipSpace(b, q, budget);
      if (q >= b.length) return more;
      if (b[q] === 93) return { ok: true, value: { t: "arr", items }, end: q + 1 };
      const item = parseValue(b, q, depth + 1, budget, final);
      if (!item.ok) return item;
      if (item.value.t === "kw" && !SIMPLE_KEYWORDS.has(item.value.v)) return bad;
      items.push(item.value);
      q = item.end;
    }
  }

  if (c === 62 || c === 41 || c === 93 || c === 123 || c === 125) return bad;

  // A number, a reference ("N G R"), or a keyword.
  const q = regularEnd(b, p);
  budget.steps += q - p;
  if (q >= b.length && !final) return more;
  if (q === p) return bad;
  let numeric = true;
  let digits = 0;
  let dots = 0;
  for (let i = p; i < q; i += 1) {
    const d = b[i]!;
    if (isDigit(d)) digits += 1;
    else if (d === 46) dots += 1;
    else if ((d === 43 || d === 45) && i === p) continue;
    else { numeric = false; break; }
  }
  if (!numeric) return { ok: true, value: { t: "kw", v: text(b, p, Math.min(q, p + 16)) }, end: q };
  if (digits === 0 || dots > 1) return bad;
  const plain = dots === 0 && b[p] !== 43 && b[p] !== 45;
  if (dots === 0 && digits <= 15) {
    const value = Number(text(b, p, q));
    if (plain && digits <= 10) {
      // "N G R": two more tokens, the second of which is the letter R.
      const g0 = skipSpace(b, q, budget);
      if (g0 >= b.length && !final) return more;
      if (g0 < b.length && isDigit(b[g0]!)) {
        const g1 = regularEnd(b, g0);
        budget.steps += g1 - g0;
        if (g1 >= b.length && !final) return more;
        if (g1 - g0 <= 5 && allDigits(b, g0, g1)) {
          const r0 = skipSpace(b, g1, budget);
          if (r0 >= b.length && !final) return more;
          if (r0 < b.length && b[r0] === 82) {
            const r1 = r0 + 1;
            if (r1 >= b.length && !final) return more;
            if (r1 >= b.length || isWs(b[r1]!) || isDelim(b[r1]!)) return { ok: true, value: { t: "ref", n: value }, end: r1 };
          }
        }
      }
    }
    return { ok: true, value: { t: "int", v: value }, end: q };
  }
  return { ok: true, value: { t: "real" }, end: q };
}

function allDigits(b: Uint8Array, from: number, to: number) {
  for (let i = from; i < to; i += 1) if (!isDigit(b[i]!)) return false;
  return to > from;
}

const SIMPLE_KEYWORDS = new Set(["true", "false", "null"]);

function parseDict(b: Uint8Array, start: number, depth: number, budget: ValueBudget, final: boolean): Parsed<PdfValue> {
  const map = new Map<string, PdfValue>();
  let dups: Set<string> | undefined;
  let q = start;
  for (;;) {
    q = skipSpace(b, q, budget);
    if (q >= b.length) return { ok: false, why: final ? "bad" : "more" };
    if (b[q] === 62) {
      if (q + 1 >= b.length) return { ok: false, why: final ? "bad" : "more" };
      if (b[q + 1] !== 62) return { ok: false, why: "bad" };
      return { ok: true, value: dups ? { t: "dict", map, dups } : { t: "dict", map }, end: q + 2 };
    }
    const key = parseValue(b, q, depth + 1, budget, final);
    if (!key.ok) return key;
    if (key.value.t !== "name") return { ok: false, why: "bad" };
    const value = parseValue(b, key.end, depth + 1, budget, final);
    if (!value.ok) return value;
    if (value.value.t === "kw" && !SIMPLE_KEYWORDS.has(value.value.v)) return { ok: false, why: "bad" };
    // A key written twice is not read the same way by every reader: the caller decides what that means.
    if (map.has(key.value.v)) (dups ??= new Set()).add(key.value.v);
    map.set(key.value.v, value.value);
    q = value.end;
  }
}

const OBJ = Buffer.from("obj", "latin1");

export type ObjMarker = { start: number; num: number; gen: number; bodyStart: number };

/**
  The next "N G obj" at or after `from` whose `obj` begins before `limitO` (default: the buffer's end).
  `N` is 1-10 digits, `G` 1-5, each separated by 1-32 white-space bytes, and the byte before `N` is not
  a digit or a letter. With `final` false, a hit too close to the buffer's end to be decided (the byte
  after `obj` is not here yet) ends the search: the caller keeps `MARKER_HOLD` bytes and asks again.
*/
export function findObjMarker(b: Buffer, from: number, final: boolean, limitO = b.length, work?: Work): ObjMarker | null {
  let i = from;
  for (;;) {
    const o = b.indexOf(OBJ, i);
    if (o < 0 || o >= limitO) { if (work) work.steps += Math.max(0, Math.min(o < 0 ? b.length : o, limitO) - i); return null; }
    // The native search passed `o + 3 - i` bytes; the walk back below is counted where it stops.
    if (work) work.steps += o + 3 - i;
    i = o + 3;
    if (o + 3 >= b.length) { if (!final) return null; } else if (isLetter(b[o + 3]!)) continue;
    let q = o;
    let space = 0;
    while (q > from && isWs(b[q - 1]!) && space <= MAX_MARKER_SPACE) { q -= 1; space += 1; }
    if (space < 1 || space > MAX_MARKER_SPACE) { if (work) work.steps += o - q; continue; }
    let gen = 0;
    const genEnd = q;
    while (q > from && isDigit(b[q - 1]!) && gen <= 5) { q -= 1; gen += 1; }
    if (gen < 1 || gen > 5) { if (work) work.steps += o - q; continue; }
    space = 0;
    while (q > from && isWs(b[q - 1]!) && space <= MAX_MARKER_SPACE) { q -= 1; space += 1; }
    if (space < 1 || space > MAX_MARKER_SPACE) { if (work) work.steps += o - q; continue; }
    let width = 0;
    while (q > from && isDigit(b[q - 1]!) && width <= 10) { q -= 1; width += 1; }
    if (work) work.steps += o - q;
    if (width < 1 || width > 10) continue;
    if (q > 0 && (isDigit(b[q - 1]!) || isLetter(b[q - 1]!))) continue;
    return { start: q, num: Number(text(b, q, q + width)), gen: Number(text(b, genEnd - gen, genEnd)), bodyStart: o + 3 };
  }
}
