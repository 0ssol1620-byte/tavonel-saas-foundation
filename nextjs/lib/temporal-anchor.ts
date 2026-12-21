// Question/session date anchoring for temporal retrieval (LongMemEval categories D and R).
//
// Pure code, no I/O, no clock. Three general rules, each fail-closed:
//
//   1. Anchor.  A question is resolved against ITS OWN date. `resolveTemporalAnchor` accepts the
//      raw benchmark/user date in any shape parseSessionDate knows ("2023/03/25 (Sat) 17:18",
//      "2023-03-25", "March 25, 2023"), prefers it over the run-level configured anchor (one
//      static date cannot be right for every question of a run), and reports disagreement
//      instead of silently picking one. An unparseable value never becomes "today".
//   2. Propagation.  A chunk split off a session document loses the "Session date:" header that
//      only the first chunk carries. `propagateReferenceDates` hands each chunk the date of its
//      own header, else of the nearest preceding chunk of the SAME document, else null. "today"
//      / "yesterday" / "last weekend" inside the chunk then resolve against that date.
//   3. Windows.  `expandTemporalWindows` adds the question-side expressions
//      relative-date.ts deliberately leaves out because it resolves only exact day/week/month
//      readings: vague counts ("a couple of days ago"), a bare month ("in January"),
//      fixed-date holidays ("Valentine's Day"), trailing windows ("in the past three months")
//      and "last weekend". Each carries `approximate` so the caller can rank an exact hit above
//      a vague one, and keeps an interval (not a point) for vague phrases.
//
// Nothing here is wired into compile-time annotation, so stored chunk text and its hashes are
// unchanged; it is used at retrieval time only.

import { DAY_MS, formatIsoDay, isIsoDay, parseIsoDay } from "./iso-day";
import { parseSessionDate } from "./conversation-turns";
import { extractLastReferenceDate, extractReferenceDate, type DateRange } from "./relative-date";

export type TemporalAnchorSource = "questionDate" | "configured" | "none";

export type TemporalAnchor = {
  /** YYYY-MM-DD, or null when neither input parses. */
  anchorDate: string | null;
  source: TemporalAnchorSource;
  /** True when both inputs parsed and name different days; the question date still wins. */
  disagreement: boolean;
  /** The configured anchor when it lost to the question date and differs from it. */
  ignoredConfiguredAnchor: string | null;
};

/** Normalize an ISO day or any session-date shape (weekday and time of day dropped). Null never defaults to today. */
export function normalizeAnchorDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (isIsoDay(trimmed)) return trimmed;
  return parseSessionDate(trimmed);
}

export function resolveTemporalAnchor(input: {
  questionDate?: string | null;
  configuredAnchor?: string | null;
}): TemporalAnchor {
  const question = normalizeAnchorDate(input.questionDate);
  const configured = normalizeAnchorDate(input.configuredAnchor);
  if (question !== null) {
    const differs = configured !== null && configured !== question;
    return {
      anchorDate: question,
      source: "questionDate",
      disagreement: differs,
      ignoredConfiguredAnchor: differs ? configured : null,
    };
  }
  if (configured !== null) {
    return { anchorDate: configured, source: "configured", disagreement: false, ignoredConfiguredAnchor: null };
  }
  return { anchorDate: null, source: "none", disagreement: false, ignoredConfiguredAnchor: null };
}

export type ChunkForPropagation = {
  id: string;
  documentId: string;
  /** Reading order inside the document (page, then position); only relative order matters. */
  order: number;
  text: string;
  /** An already-known governing date (e.g. hydrated metadata); wins over text inspection. */
  referenceDate?: string | null;
};

/**
 * The governing session/document date for every chunk. Own explicit date first (a chunk's FIRST
 * heading governs its leading text), else the last date seen in earlier chunks of the same
 * document. Dates never cross documents, and a chunk with nothing provable before it stays null.
 */
export function propagateReferenceDates(chunks: readonly ChunkForPropagation[]): Map<string, string | null> {
  const byDocument = new Map<string, ChunkForPropagation[]>();
  for (const chunk of chunks) {
    const list = byDocument.get(chunk.documentId);
    if (list) list.push(chunk);
    else byDocument.set(chunk.documentId, [chunk]);
  }
  const result = new Map<string, string | null>();
  for (const list of byDocument.values()) {
    list.sort((left, right) => left.order - right.order || left.id.localeCompare(right.id));
    let active: string | null = null;
    for (const chunk of list) {
      const known = normalizeAnchorDate(chunk.referenceDate ?? null);
      const own = known ?? extractReferenceDate(chunk.text);
      result.set(chunk.id, own ?? active);
      active = extractLastReferenceDate(chunk.text) ?? own ?? active;
    }
  }
  return result;
}

export type TemporalWindow = DateRange & {
  /** True for a vague phrase or a calendar reading of a spoken one; an exact hit should outrank it. */
  approximate: boolean;
};

const EN_NUMBERS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12,
};
// "the past a week" is not English: the counted trailing form takes a number, never an article.
const COUNT_SOURCE = `\\d{1,3}|${Object.keys(EN_NUMBERS).filter((word) => word !== "a" && word !== "an").join("|")}`;
const VAGUE_TRAILING: Record<string, number> = { few: 4, "couple of": 3, several: 6 };
const MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];
// Fixed-date holidays only: floating ones (Thanksgiving, Easter) need a calendar this module does not carry.
const HOLIDAYS: Array<{ pattern: RegExp; month: number; day: number }> = [
  { pattern: /\bvalentine[’']?s(?:\s+day)?\b/i, month: 1, day: 14 },
  { pattern: /\bst\.?\s+patrick[’']?s(?:\s+day)?\b/i, month: 2, day: 17 },
  { pattern: /\b(?:fourth\s+of\s+july|independence\s+day|july\s+4th)\b/i, month: 6, day: 4 },
  { pattern: /\bhalloween\b/i, month: 9, day: 31 },
  { pattern: /\bchristmas(?:\s+day)?\b/i, month: 11, day: 25 },
  { pattern: /\bnew\s+year[’']?s\s+day\b/i, month: 0, day: 1 },
];

function dayWindow(startMs: number, endExclusiveMs: number, matchedText: string, granularity: DateRange["granularity"], approximate: boolean): TemporalWindow {
  return {
    start: formatIsoDay(startMs),
    endExclusive: formatIsoDay(endExclusiveMs),
    granularity,
    matchedText,
    kind: "relative",
    approximate,
  };
}

function shiftMonths(anchorMs: number, months: number): number {
  const anchor = new Date(anchorMs);
  return Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + months, 1);
}

/** Same day-of-month `months` away, clamped to the target month's last day (Mar 31 - 1 month = Feb 28, not Mar 3). */
function shiftMonthsClamped(anchorMs: number, months: number): number {
  const anchor = new Date(anchorMs);
  const target = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(anchor.getUTCDate(), lastDay));
}

function wordOrDigit(raw: string): number | undefined {
  const lower = raw.toLowerCase();
  return /^\d+$/.test(lower) ? Number(lower) : EN_NUMBERS[lower];
}

function mondayOf(ms: number): number {
  return ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY_MS;
}

/** Most recent occurrence of (month, day) on or before the anchor. */
function lastOccurrence(anchorMs: number, month: number, day: number): number | null {
  const year = new Date(anchorMs).getUTCFullYear();
  for (const candidateYear of [year, year - 1]) {
    const ms = Date.UTC(candidateYear, month, day);
    const date = new Date(ms);
    if (date.getUTCMonth() !== month || date.getUTCDate() !== day) continue;
    if (ms <= anchorMs) return ms;
  }
  return null;
}

/**
 * Windows for the expressions relative-date.ts leaves unresolved. Output is additive: callers
 * union it with resolveRelativeDates. Throws on a malformed anchor, like its sibling.
 */
export function expandTemporalWindows(text: string, anchorDate: string): TemporalWindow[] {
  const anchorMs = parseIsoDay(anchorDate);
  if (anchorMs === null) throw new Error(`expandTemporalWindows requires a YYYY-MM-DD anchor date, got: ${anchorDate}`);
  const found: Array<TemporalWindow & { index: number }> = [];
  const push = (index: number, window: TemporalWindow) => { found.push({ ...window, index }); };

  // "a couple of days ago" -> 2 days with one day of slack either side; "a few" -> 2..4.
  const vague = new RegExp(`\\b(a\\s+couple\\s+of|a\\s+few|several)\\s+(day|week|month)s?\\s+ago\\b`, "gi");
  for (const match of text.matchAll(vague)) {
    const unit = match[2]!.toLowerCase();
    const [low, high] = /couple/i.test(match[1]!) ? [1, 3] : /few/i.test(match[1]!) ? [2, 4] : [3, 6];
    if (unit === "month") {
      push(match.index, dayWindow(shiftMonths(anchorMs, -high), shiftMonths(anchorMs, -low + 1), match[0], "month", true));
    } else {
      const span = unit === "week" ? 7 : 1;
      push(match.index, dayWindow(anchorMs - high * span * DAY_MS, anchorMs - (low - 1) * span * DAY_MS, match[0], unit === "week" ? "week" : "day", true));
    }
  }

  // "in/during/since January" with no year: the most recent such month that has begun by the anchor.
  const monthName = new RegExp(`\\b(?:in|during|of)\\s+(${MONTHS.join("|")})\\b(?!\\s*,?\\s*\\d)`, "gi");
  for (const match of text.matchAll(monthName)) {
    const month = MONTHS.indexOf(match[1]!.toLowerCase());
    // "may" is also a modal verb: only the capitalised month counts.
    if (month === 4 && !/May/.test(match[1]!)) continue;
    const anchor = new Date(anchorMs);
    const year = month <= anchor.getUTCMonth() ? anchor.getUTCFullYear() : anchor.getUTCFullYear() - 1;
    push(match.index, dayWindow(Date.UTC(year, month, 1), Date.UTC(year, month + 1, 1), match[0], "month", false));
  }

  for (const holiday of HOLIDAYS) {
    const match = holiday.pattern.exec(text);
    if (!match) continue;
    const ms = lastOccurrence(anchorMs, holiday.month, holiday.day);
    if (ms !== null) push(match.index, dayWindow(ms, ms + DAY_MS, match[0], "day", false));
  }

  // Trailing windows ending today (inclusive): "in the past three months", "over the last 2 weeks",
  // "in the past 1 week", "in the last month" (count-less = one unit), "in the past few months".
  // relative-date.ts rejects every one of these on purpose ("the last week" is not the previous
  // calendar week), so nothing else resolves them. A vague count keeps the generous end of its
  // range ("few" -> 4, "a couple of" -> 3, "several" -> 6) so the window never under-covers.
  const lead = "\\b(?:in|over|during|within|for|throughout)\\s+the\\s+(?:past|last)\\s+";
  const tail = "(?!\\s+of\\b|['’]s)";
  const trailingForms: Array<{ pattern: RegExp; read: (match: RegExpMatchArray) => { amount: number | undefined; unit: string } }> = [
    {
      pattern: new RegExp(`${lead}(${COUNT_SOURCE})\\s+(day|week|month|year)s?\\b${tail}`, "gi"),
      read: (match) => ({ amount: wordOrDigit(match[1]!), unit: match[2]!.toLowerCase() }),
    },
    {
      pattern: new RegExp(`${lead}(week|month|year)\\b${tail}`, "gi"),
      read: (match) => ({ amount: 1, unit: match[1]!.toLowerCase() }),
    },
    {
      pattern: new RegExp(`${lead}(few|couple\\s+of|several)\\s+(day|week|month|year)s\\b${tail}`, "gi"),
      read: (match) => ({ amount: VAGUE_TRAILING[match[1]!.toLowerCase().replace(/\s+/g, " ")], unit: match[2]!.toLowerCase() }),
    },
  ];
  for (const { pattern, read } of trailingForms) {
    for (const match of text.matchAll(pattern)) {
      const { amount, unit } = read(match);
      // "the past 1 day" reads as today/yesterday, and a count above 60 as a duration, not a window.
      if (amount === undefined || amount < 1 || amount > 60 || (unit === "day" && amount < 2)) continue;
      const start = unit === "day" ? anchorMs - (amount - 1) * DAY_MS
        : unit === "week" ? anchorMs - amount * 7 * DAY_MS
        : unit === "month" ? shiftMonthsClamped(anchorMs, -amount)
        : shiftMonthsClamped(anchorMs, -amount * 12);
      push(match.index, dayWindow(start, anchorMs + DAY_MS, match[0], unit as DateRange["granularity"], true));
    }
  }

  // "last weekend": Saturday-Sunday of the previous Monday-Sunday week (same convention as "last week").
  for (const match of text.matchAll(/\blast\s+weekend\b/gi)) {
    const saturday = mondayOf(anchorMs) - 7 * DAY_MS + 5 * DAY_MS;
    push(match.index, dayWindow(saturday, saturday + 2 * DAY_MS, match[0], "week", true));
  }

  return found.sort((a, b) => a.index - b.index).map(({ index: _index, ...window }) => window);
}
