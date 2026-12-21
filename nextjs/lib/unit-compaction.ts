import { BM25_STOP_WORDS, tokens } from "./lexical-tokens";

/*
  Query-focused compaction of one retrieval unit, used by anchor packing when a unit that must
  be in the reader context does not fit the remaining token budget.

  Why. Anchor packing is a greedy, budget-bounded selection. A whole unit either fits or is
  dropped, so a few large units (a segment table, a multi-page balance sheet, a claims list)
  that rank first can spend the whole budget and every later candidate is "dropped by budget",
  however relevant. Wave 2 R5 measured it: q-c03 packed five units for 1228 of 1250 tokens and
  dropped 177 candidates by budget, the statement that held the second input of the ratio among
  them. Dropping is the wrong unit of loss when only a few rows or sentences of the large unit
  answer the question.

  What. Keep the unit's identifying lines (first line, a table's header rows) and then, in order
  of overlap with the question's terms, as many body lines as still fit; everything between kept
  lines collapses into one elision marker so the reader knows the passage continues. Table rows
  are kept whole (a row is the smallest self-contained fact in a table); prose is cut at
  sentence boundaries. Pure and deterministic: same inputs, same output. Nothing is added to the
  text except the elision marker.

  Which lines. Lines are chosen greedily by marginal gain: a line's gain is the sum, over the question
  terms it contains that no kept line shows yet, of how rare the term is among this unit's lines
  (log(1 + lines / lines containing it)). Function words (BM25 stop list) never count. Wave 2 R5
  q-c03: an unweighted count of shared terms kept the long "Accounts receivable, net of allowances of
  $132 and $190, at December 31 ..." row (it shares "of", "and", "at", "net" and two years with the
  question) and a closing "Consolidated Financial Statements" sentence, and cut the one-line
  "Property and equipment, net" row the unit had been shortened for.

  Items, not lines. Two kinds of line only mean something together, so they are kept (or cut) as one item:
  a label line and the value line under it ("Assignee:" / "Band-It-Idex, Inc., Denver, Colo."), and a lead-in
  ending in a colon with the list that follows ("... the chemical species is one of:" / "a) iodine;" ...).
  Wave 2 R5 40Q audit F1: a lead-in or label shares a question term but its value or items do not, so
  line-by-line selection kept the label and cut the answer. A list that does not fit whole is kept as its
  lead-in plus the leading items that do; a label/value pair is all or nothing (a bare label is no fact).

  Spending the budget. Selection by question terms alone left most of the room unused (12-34% of a 300-token
  budget in the audit) while rows that carry the answer's figures were cut: a row whose label shares no
  term with the question ("Purchases of property, plant and equipment" for "capital expenditure"). After
  the term-scored pass the room that is left is filled in this order: a row with a figure that shares a
  question term; any line that shares a term; any other row with a figure; any line next to a selected line.
  Within a class the line nearest a line the question selected comes first, so the fill grows outward around
  the relevant rows. A line with no figure, no shared term and no selected neighbour is never added, so the
  unit is still shortened toward the question rather than topped up with filler.

  Fail-closed. Returns null when no body line shares a content term with the question (nothing
  relevant to keep) or when the mandatory lines alone do not fit; the caller then drops the unit
  exactly as before.
  The fill never turns a null into a result: it only runs after a relevant item was kept.
*/

/** Replaces a run of omitted lines. Counted against the budget like any other text. */
export const COMPACTION_ELISION = "[… omitted …]";

/** Non-table lines longer than this are split into sentences so a single long paragraph can be trimmed. */
const SPLIT_LINE_MIN_CHARS = 280;
/** Bound on candidate segments considered per unit; the greedy pass re-renders per addition. */
const MAX_SEGMENTS = 400;

type Segment = {
  text: string;
  /** Index of the original line this segment came from. */
  line: number;
  mandatory: boolean;
};

/** Segments kept or cut together. A lone segment is an item of one. */
type Item = {
  members: number[];
  /** "pair": label + value, all or nothing. "list": lead-in + items, a leading run may be kept. */
  kind: "single" | "pair" | "list";
};

/** A short line that names a field and ends in a colon: "Assignee:", "Filed:". */
const LABEL_LINE_MAX_CHARS = 60;
/** At most this many list items are bound to one lead-in. */
const MAX_LIST_ITEMS = 12;
/** "a)", "(b)", "C)" (OCR case), "iv.", "3.", "-", "•": the start of an enumerated item. */
const LIST_ITEM_START = /^\s*(?:\(?(?:[a-z]|[ivx]{1,4}|\d{1,3})[.)]\s|[-\u2013\u2022*]\s)/iu;
const HAS_FIGURE = /\d/u;

const TABLE_LINE = /^\s*\|/u;
const TABLE_DELIMITER_LINE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/u;

/** Light plural fold so "revenues" matches "revenue" and "inventories" matches "inventory"; tokens() applies no stemming. */
function fold(token: string): string {
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  return token.length > 3 && token.endsWith("s") ? token.slice(0, -1) : token;
}

function termSet(text: string): Set<string> {
  return new Set(tokens(text).map(fold));
}

function splitSentences(line: string): string[] {
  const parts = line.match(/[^.!?]+(?:[.!?]+(?=\s|$)|$)\s*/gu);
  return parts ? parts.map((part) => part.trim()).filter((part) => part.length > 0) : [line];
}

function toSegments(text: string): Segment[] {
  const lines = text.split(/\r?\n/u);
  const segments: Segment[] = [];
  let firstContent = true;
  let tableRow = -1; // 0-based row index inside the current table block; -1 outside a table
  let headingRow = true; // still inside a table's heading rows (title/header/delimiter/heading-like row)

  lines.forEach((raw, lineIndex) => {
    if (raw.trim().length === 0) {
      tableRow = -1;
      return;
    }
    const isTable = TABLE_LINE.test(raw);
    if (!isTable) {
      tableRow = -1;
      const mandatory = firstContent;
      firstContent = false;
      if (raw.length >= SPLIT_LINE_MIN_CHARS) {
        splitSentences(raw).forEach((sentence, position) => {
          segments.push({ text: sentence, line: lineIndex, mandatory: mandatory && position === 0 });
        });
      } else {
        segments.push({ text: raw, line: lineIndex, mandatory });
      }
      return;
    }
    if (tableRow < 0) {
      tableRow = 0;
      headingRow = true;
    } else {
      tableRow += 1;
    }
    firstContent = false;
    let mandatory = false;
    if (headingRow) {
      if (tableRow === 0 || TABLE_DELIMITER_LINE.test(raw)) mandatory = true;
      else if (tableRow <= 2 && !/\d/u.test(raw)) mandatory = true; // a repeated column-heading row has no number
      else headingRow = false;
    }
    segments.push({ text: raw, line: lineIndex, mandatory });
  });
  return segments;
}

function render(segments: readonly Segment[], kept: ReadonlySet<number>): string {
  const out: string[] = [];
  let previous = -1;
  for (let index = 0; index < segments.length; index += 1) {
    if (!kept.has(index)) continue;
    const segment = segments[index]!;
    if (previous >= 0 && index !== previous + 1) out.push(COMPACTION_ELISION);
    const adjacentSameLine = previous >= 0 && index === previous + 1 && segments[previous]!.line === segment.line;
    if (adjacentSameLine) out[out.length - 1] = `${out[out.length - 1]} ${segment.text}`;
    else out.push(segment.text);
    previous = index;
  }
  if (previous >= 0 && previous < segments.length - 1) out.push(COMPACTION_ELISION);
  return out.join("\n");
}

/** Bind a label to its value and a lead-in to its list; every other segment is an item of one. */
function buildItems(segments: readonly Segment[]): Item[] {
  const items: Item[] = [];
  const isTable = (index: number): boolean => TABLE_LINE.test(segments[index]!.text);
  const endsWithColon = (index: number): boolean => segments[index]!.text.trimEnd().endsWith(":");

  let index = 0;
  while (index < segments.length) {
    const head = segments[index]!;
    const lastOfLine = index + 1 >= segments.length || segments[index + 1]!.line !== head.line;
    if (lastOfLine && endsWithColon(index) && !isTable(index)) {
      const list: number[] = [];
      let next = index + 1;
      while (
        list.length < MAX_LIST_ITEMS &&
        next < segments.length &&
        segments[next]!.line === segments[next - 1]!.line + 1 &&
        !isTable(next) &&
        LIST_ITEM_START.test(segments[next]!.text)
      ) {
        list.push(next);
        next += 1;
      }
      if (list.length > 0) {
        items.push({ members: [index, ...list], kind: "list" });
        index = next;
        continue;
      }
      if (
        head.text.trim().length <= LABEL_LINE_MAX_CHARS &&
        next < segments.length &&
        segments[next]!.line === head.line + 1 &&
        !isTable(next) &&
        !endsWithColon(next)
      ) {
        items.push({ members: [index, next], kind: "pair" });
        index = next + 1;
        continue;
      }
    }
    items.push({ members: [index], kind: "single" });
    index += 1;
  }
  return items;
}

/** Stop filling after this many consecutive candidates that did not fit (rows are small; one oversized row must not end the fill). */
const MAX_FILL_MISSES = 8;
/** A line with a word and a digit: a labelled figure. A bare column/line number is not one. */
const isFigureRow = (text: string): boolean => HAS_FIGURE.test(text) && /\p{L}{2,}/u.test(text);

/**
 * Compact `text` so that `fits(result)` holds, keeping the lines that share the most terms with
 * `queryTokens`, then spending what is left of the budget on figure rows and neighbours of kept
 * lines. Returns null when nothing relevant can be kept or the mandatory lines alone do not fit.
 */
export function compactUnitForBudget(
  text: string,
  queryTokens: readonly string[],
  fits: (candidate: string) => boolean,
): string | null {
  if (text.trim().length === 0 || queryTokens.length === 0) return null;
  const segments = toSegments(text).slice(0, MAX_SEGMENTS);
  if (segments.length < 2) return null;
  const query = new Set(queryTokens.map(fold).filter((term) => !BM25_STOP_WORDS.has(term)));

  const kept = new Set<number>();
  segments.forEach((segment, index) => {
    if (segment.mandatory) kept.add(index);
  });
  if (kept.size > 0 && !fits(render(segments, kept))) return null;

  const termsOf = segments.map((segment) => termSet(segment.text));
  const sharedCount = termsOf.map((terms) => {
    let count = 0;
    for (const term of terms) if (query.has(term)) count += 1;
    return count;
  });
  const items = buildItems(segments);
  const fullyKept = (item: Item): boolean => item.members.every((member) => kept.has(member));

  const attempt = (indices: readonly number[]): boolean => {
    const fresh = indices.filter((member) => !kept.has(member));
    if (fresh.length === 0) return false;
    for (const member of fresh) kept.add(member);
    if (fits(render(segments, kept))) return true;
    for (const member of fresh) kept.delete(member);
    return false;
  };
  /** The whole item; failing that, a list keeps its lead-in and the leading items that fit. */
  const keepItem = (item: Item): boolean => {
    if (attempt(item.members)) return true;
    if (item.kind !== "list") return false;
    let any = false;
    for (const member of item.members) {
      if (!attempt([member])) break;
      any = true;
    }
    return any;
  };

  // Greedy by marginal gain over items: once an item is kept, the terms it shows stop counting for the items after
  // it, so three rows that all say "total ... net" do not crowd out the one row that carries the question rare term.
  // A figure row is exempt from that suppression: its figures are the answer, whatever label words an earlier row
  // already showed (R5 40Q audit q-c05/q-c06/q-c08: "Operating income" and "Total net sales" rows lost to "income"/"sales").
  const lineCount = new Map<string, number>();
  for (const terms of termsOf) for (const term of terms) lineCount.set(term, (lineCount.get(term) ?? 0) + 1);
  const weightOf = (term: string): number => Math.log(1 + segments.length / lineCount.get(term)!);
  const covered = new Set<string>();
  const gainOf = (item: Item): number => {
    let gain = 0;
    const counted = new Set<string>();
    for (const member of item.members) {
      const figure = isFigureRow(segments[member]!.text);
      for (const term of termsOf[member]!) {
        if (!query.has(term) || counted.has(term) || (covered.has(term) && !figure)) continue;
        counted.add(term);
        gain += weightOf(term);
      }
    }
    return gain;
  };
  const open = new Set<number>();
  items.forEach((item, order) => {
    if (!fullyKept(item) && gainOf(item) > 0) open.add(order);
  });
  if (open.size === 0) return null;

  let added = 0;
  while (open.size > 0) {
    let best = -1;
    let bestGain = 0;
    for (const order of open) {
      const gain = gainOf(items[order]!);
      if (gain > bestGain || (gain === bestGain && gain > 0 && order < best)) {
        best = order;
        bestGain = gain;
      }
    }
    if (best < 0) break;
    open.delete(best);
    if (!keepItem(items[best]!)) continue;
    added += 1;
    for (const member of items[best]!.members) for (const term of termsOf[member]!) covered.add(term);
  }
  if (added === 0) return null;

  // Spend the room that is left (see "Spending the budget" above). Distances are measured from the lines the
  // question selected, not from the mandatory heading rows, so the fill grows outward around the relevant rows.
  const anchors = [...kept].filter((index) => !segments[index]!.mandatory);
  const distanceOf = (item: Item): number => {
    let nearest = Number.POSITIVE_INFINITY;
    for (const member of item.members) for (const anchor of anchors) nearest = Math.min(nearest, Math.abs(member - anchor));
    return nearest;
  };
  const fillOrder = items
    .map((item, order) => {
      if (fullyKept(item)) return null;
      const figure = item.members.some((member) => isFigureRow(segments[member]!.text));
      const shares = item.members.some((member) => sharedCount[member]! > 0);
      const distance = distanceOf(item);
      const rank = figure && shares ? 0 : shares ? 1 : figure ? 2 : distance <= 1 ? 3 : null;
      return rank === null ? null : { item, rank, distance, order };
    })
    .filter((entry): entry is { item: Item; rank: number; distance: number; order: number } => entry !== null)
    .sort((left, right) => left.rank - right.rank || left.distance - right.distance || left.order - right.order);
  let misses = 0;
  for (const { item } of fillOrder) {
    if (misses >= MAX_FILL_MISSES) break;
    misses = keepItem(item) ? 0 : misses + 1;
  }

  const result = render(segments, kept);
  // A "compaction" that kept everything is just the original: report it as not compacted.
  return result === text ? null : result;
}
