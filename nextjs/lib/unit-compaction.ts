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

  Fail-closed. Returns null when no body line shares a content term with the question (nothing
  relevant to keep) or when the mandatory lines alone do not fit; the caller then drops the unit
  exactly as before.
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

const TABLE_LINE = /^\s*\|/u;
const TABLE_DELIMITER_LINE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/u;

/** Light plural fold so "revenues" matches "revenue"; tokens() applies no stemming. */
function fold(token: string): string {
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

/**
 * Compact `text` so that `fits(result)` holds, keeping the lines that share the most terms with
 * `queryTokens`. Returns null when nothing relevant can be kept or the mandatory lines alone do not fit.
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
  const lineCount = new Map<string, number>();
  for (const terms of termsOf) for (const term of terms) lineCount.set(term, (lineCount.get(term) ?? 0) + 1);

  const weightOf = (term: string): number => Math.log(1 + segments.length / lineCount.get(term)!);
  // Greedy by marginal gain: once a line is kept, the terms it shows stop counting for the lines after it, so
  // three rows that all say "total ... net" do not crowd out the one row that carries the question's rare term.
  const covered = new Set<string>();
  const open = new Set<number>();
  termsOf.forEach((terms, index) => {
    if (kept.has(index)) return;
    for (const term of terms) if (query.has(term) && !covered.has(term)) { open.add(index); return; }
  });
  if (open.size === 0) return null;

  let added = 0;
  while (open.size > 0) {
    let best = -1;
    let bestGain = 0;
    for (const index of open) {
      let gain = 0;
      for (const term of termsOf[index]!) if (query.has(term) && !covered.has(term)) gain += weightOf(term);
      if (gain > bestGain || (gain === bestGain && gain > 0 && index < best)) { best = index; bestGain = gain; }
    }
    if (best < 0) break;
    open.delete(best);
    kept.add(best);
    if (fits(render(segments, kept))) {
      added += 1;
      for (const term of termsOf[best]!) covered.add(term);
    } else {
      kept.delete(best);
    }
  }
  if (added === 0) return null;
  const result = render(segments, kept);
  // A "compaction" that kept everything is just the original: report it as not compacted.
  return result === text ? null : result;
}
