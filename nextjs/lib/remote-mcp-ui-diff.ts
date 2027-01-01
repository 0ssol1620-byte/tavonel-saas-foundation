import { trustOf } from "./document-content-trust";
import type { WorldReadModel } from "./world-read-model";

/*
  What the Revision Diff Card shows: which passage became which, and which numbers in it moved.

  get_revision_diff's own result names ids and field names, never values, and stays that way. These pairs
  are built from the same two read models and travel only in the result's `_meta`, for the card.

  Pairing is a display heuristic, not a claim about identity: a row changed under one id, or a removed and an
  added row on the same page that share words or a region. An unpaired row is not shown; the counts in the
  card come from the diff itself.

  Both sides are document text, so each carries the same instruction-like label as an evidence card item.
  Nothing here authorizes a read: the two models were loaded by GET /api/v1/world/{id} with the caller's
  bearer, which is where scope, source access and World grants are enforced.
*/

export type MarkKind = "changed" | "rounded" | "reformatted";
export type Segment = { t: string; k?: MarkKind };
export type DiffSide = { evidenceId: string | null; segments: Segment[]; instructionLike: boolean };
export type DiffPair = {
  page: number | null;
  label: string | null;
  before: DiffSide;
  after: DiffSide;
  kinds: MarkKind[];
};

export const DIFF_PAIRS_MAX = 8;
const TEXT_MAX = 600;

/* ------------------------------------------------------------------- numbers */

const SCALE: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, mm: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9, t: 1e12, trillion: 1e12, "%": 1 };
const NUMBER = String.raw`[$€£₩¥]?\d[\d,]*(?:\.\d+)?(?:\s?(?:thousand|million|billion|trillion|bn|mm|[KMBTkmbt](?![A-Za-z])|%))?`;
const TOKEN = new RegExp(String.raw`${NUMBER}|[\p{L}_]+|\s+|[^\s]`, "gu");
const PARSED = /^([$€£₩¥])?(\d[\d,]*)(?:\.(\d+))?\s?(thousand|million|billion|trillion|bn|mm|[KMBTkmbt]|%)?$/;

type Figure = { value: number; step: number; currency: string; unit: "" | "percent" | "scaled" };

function figure(token: string): Figure | null {
  const match = PARSED.exec(token);
  if (!match) return null;
  const [, currency = "", whole = "", decimals = "", suffix = ""] = match;
  const scale = suffix === "" ? 1 : SCALE[suffix.toLowerCase()]!;
  return {
    value: Number(`${whole.replaceAll(",", "")}.${decimals || "0"}`) * scale,
    step: scale / 10 ** decimals.length,
    currency,
    unit: suffix === "" ? "" : suffix === "%" ? "percent" : "scaled",
  };
}

/** How `after` relates to `before` as figures, or null when they are not the same quantity written another way. */
export function compareFigures(before: string, after: string): "rounded" | "reformatted" | null {
  const a = figure(before), b = figure(after);
  // A bare "1,161" may sit under an "in millions" header nobody here can see: only like is compared with like.
  if (!a || !b || a.unit !== b.unit || (a.currency !== "" && b.currency !== "" && a.currency !== b.currency)) return null;
  const difference = Math.abs(a.value - b.value);
  const slack = Math.max(Math.abs(a.value), Math.abs(b.value)) * 1e-9;
  if (difference <= slack) return "reformatted";
  return difference <= Math.max(a.step, b.step) / 2 + slack ? "rounded" : null;
}

/* ----------------------------------------------------------------- word diff */

const tokens = (text: string): string[] => text.match(TOKEN) ?? [];

/** Which tokens of each side are not part of the longest common subsequence. */
function unshared(a: string[], b: string[]): [boolean[], boolean[]] {
  // ponytail: O(n*m) table; inputs are cut to TEXT_MAX characters first.
  const table = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  }
  const left = a.map(() => true), right = b.map(() => true);
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] === b[j]) { left[i] = false; right[j] = false; i += 1; j += 1; }
    else if (table[i + 1]![j]! >= table[i]![j + 1]!) i += 1;
    else j += 1;
  }
  return [left, right];
}

function segments(list: string[], marks: Array<MarkKind | undefined>): Segment[] {
  const out: Segment[] = [];
  list.forEach((token, index) => {
    const kind = marks[index], last = out[out.length - 1];
    if (last && last.k === kind) last.t += token;
    else out.push(kind ? { t: token, k: kind } : { t: token });
  });
  return out;
}

const clip = (text: string) => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text);

export function markDiff(before: string, after: string): { before: Segment[]; after: Segment[]; kinds: MarkKind[] } {
  const a = tokens(clip(before)), b = tokens(clip(after));
  const [left, right] = unshared(a, b);
  const marksA: Array<MarkKind | undefined> = a.map((token, i) => (left[i] && token.trim() ? "changed" : undefined));
  const marksB: Array<MarkKind | undefined> = b.map((token, i) => (right[i] && token.trim() ? "changed" : undefined));
  const taken = new Set<number>();
  a.forEach((token, i) => {
    if (marksA[i] === undefined || !figure(token)) return;
    for (let j = 0; j < b.length; j += 1) {
      if (marksB[j] === undefined || taken.has(j)) continue;
      const relation = compareFigures(token, b[j]!);
      if (relation === null) continue;
      marksA[i] = relation; marksB[j] = relation; taken.add(j);
      break;
    }
  });
  const kinds = [...new Set([...marksA, ...marksB].filter((kind): kind is MarkKind => kind !== undefined))].sort();
  return { before: segments(a, marksA), after: segments(b, marksB), kinds };
}

/* ------------------------------------------------------------------- pairing */

type Row = WorldReadModel["evidence"][number];

const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}]+|\d+/gu) ?? []);
function overlap(a: Set<string>, b: Set<string>) {
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared === 0 ? 0 : shared / (a.size + b.size - shared);
}
function iou(a: Row["bbox"], b: Row["bbox"]) {
  // Native text evidence has no box: only its words can pair it.
  if (!a || !b) return 0;
  const width = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), height = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (width <= 0 || height <= 0) return 0;
  const area = (box: NonNullable<Row["bbox"]>) => (box[2] - box[0]) * (box[3] - box[1]);
  return (width * height) / (area(a) + area(b) - width * height);
}

function replacedRows(removed: Row[], added: Row[]): Array<[Row, Row]> {
  // Text carried over unchanged under a new id is not a change: set those aside first.
  const carried = new Map<string, number>();
  for (const row of added) carried.set(row.excerpt, (carried.get(row.excerpt) ?? 0) + 1);
  const gone = removed.filter((row) => {
    const left = carried.get(row.excerpt) ?? 0;
    if (left > 0) carried.set(row.excerpt, left - 1);
    return left === 0;
  });
  const byPage = new Map<number | null, Array<{ row: Row; words: Set<string> }>>();
  for (const row of added) {
    if ((carried.get(row.excerpt) ?? 0) === 0) continue;
    const list = byPage.get(row.page) ?? [];
    list.push({ row, words: words(row.excerpt) });
    byPage.set(row.page, list);
  }
  const candidates: Array<{ before: Row; after: Row; score: number }> = [];
  for (const before of gone) {
    const mine = words(before.excerpt);
    for (const other of byPage.get(before.page) ?? []) {
      const text = overlap(mine, other.words), region = iou(before.bbox, other.row.bbox);
      if (text >= 0.3 || (region >= 0.5 && text >= 0.1)) candidates.push({ before, after: other.row, score: text + region });
    }
  }
  candidates.sort((x, y) => y.score - x.score);
  const used = new Set<Row>(), pairs: Array<[Row, Row]> = [];
  for (const { before, after } of candidates) {
    if (used.has(before) || used.has(after)) continue;
    used.add(before); used.add(after);
    pairs.push([before, after]);
  }
  return pairs;
}

/** The label is read from the whole passage, not the clipped one the card shows. */
const side = (evidenceId: string | null, raw: string, segments: Segment[]): DiffSide => ({ evidenceId, segments, instructionLike: trustOf(raw).instructionLike });

/** Up to DIFF_PAIRS_MAX before/after pairs, those with a figure that was rounded or changed first. */
export function diffPairs(left: WorldReadModel, right: WorldReadModel): DiffPair[] {
  const old = new Map(left.evidence.map((row) => [row.id, row]));
  const next = new Set(right.evidence.map((row) => row.id));
  const rows: Array<[Row, Row]> = [
    ...right.evidence.flatMap((row): Array<[Row, Row]> => { const was = old.get(row.id); return was && was.excerpt !== row.excerpt ? [[was, row]] : []; }),
    ...replacedRows(left.evidence.filter((row) => !next.has(row.id)), right.evidence.filter((row) => !old.has(row.id))),
  ];
  const oldLabels = new Map(left.objects.map((object) => [object.id, object.label]));
  const found: DiffPair[] = [
    ...rows.map(([before, after]) => {
      const marked = markDiff(before.excerpt, after.excerpt);
      return { page: after.page, label: null, before: side(before.id, before.excerpt, marked.before), after: side(after.id, after.excerpt, marked.after), kinds: marked.kinds };
    }),
    ...right.objects.flatMap((object): DiffPair[] => {
      const was = oldLabels.get(object.id);
      if (was === undefined || was === object.label) return [];
      const marked = markDiff(was, object.label);
      return [{ page: null, label: object.type, before: side(null, was, marked.before), after: side(null, object.label, marked.after), kinds: marked.kinds }];
    }),
  ];
  const hasFigure = (pair: DiffPair) => pair.kinds.includes("rounded") || [...pair.before.segments, ...pair.after.segments].some((part) => part.k && /\d/.test(part.t));
  return found.sort((a, b) => Number(hasFigure(b)) - Number(hasFigure(a))).slice(0, DIFF_PAIRS_MAX);
}
