// Deterministic relative-date resolution for memory-benchmark questions (LoCoMo /
// LongMemEval temporal categories). Pure code, no LLM, no I/O: a relative expression in a
// question or a conversation turn ("last Tuesday", "two weeks ago", "지난주") only means
// something against the date it was spoken -- the session date in LoCoMo, the question date
// in LongMemEval. This module turns such an expression plus that anchor date into an
// absolute half-open date range [start, endExclusive) at day granularity, so retrieval can
// boost/filter units whose text carries an absolute date inside the range (see
// extractAbsoluteDates / textMentionsDateInRange below) instead of hoping the lexical
// channel matches the words "last" and "Tuesday".
//
// Semantics, deliberately fixed and documented rather than guessed per call site:
//   - All arithmetic is on UTC calendar dates (YYYY-MM-DD, years 1000-9000); time-of-day and
//     timezone never enter, because the anchor is a session/question *date*.
//   - "last <weekday>" is the most recent such weekday strictly before the anchor (spoken on
//     a Tuesday, "last Tuesday" is 7 days ago, not today); "next <weekday>" is strictly
//     after. "<weekday> last/this/next week" (지난/이번/다음 주 화요일) is that weekday inside
//     the Mon-Sun calendar week, which is unambiguous.
//   - "last/this/next week" is the previous/current/next Mon-Sun calendar week;
//     "last/this/next month|year" the corresponding calendar month/year.
//   - "N days ago" / "N days from now" is that single day; "N weeks ago" is the 7-day window
//     centred on anchor-7N (a spoken approximation, not a calendar week); "N months/years
//     ago" is the calendar month/year containing anchor shifted by N months/years.
//   - "last night" is the previous calendar date (the dominant reading); the early hours of
//     the anchor day are not included.
//   - Absolute dates already in the text (ISO, "March 3, 2023", "2023년 3월 3일") resolve to
//     their single day, so one code path handles both question forms. Day-less month-year forms
//     ("January 2023", "in the beginning of January 2023", "2023년 1월") resolve to that whole
//     calendar month as an absolute month range.
//
// Fail closed: input that has more than one defensible reading produces NO range rather than
// a guess. Rejected on purpose: a bare "this <weekday>" / "이번 화요일" (past or coming?);
// "in the last week" / "the last week of March" (a trailing window or a position, not the
// previous calendar week); "in 3 days" (a duration as often as a future date) and "3 days
// later" (relative to some other date, not the anchor); "half a year ago"; decimals and
// thousands ("1.5 weeks ago", "1,000 days ago"); "5월 3일 전"; "지난주말", "오늘날",
// "어제오늘", "내일모레"; any count over 1000; any result outside years 1000-9000. A malformed
// anchor throws (a caller bug, never silently "today").
//
// Wiring plan (not wired yet -- retrieval-pipeline.ts and query-expansion.ts are owned by
// the in-flight LoCoMo retrieval branch; wire after it merges): in query expansion, resolve
// the question's relative expressions against the question/session anchor date, then in
// context selection reserve/boost slots for units where textMentionsDateInRange(unit text,
// range) holds, recording the matched expression in retrieval diagnostics. See
// nextjs/docs/research/SOTA1_MEMORY_DESIGN_2026-12-13.md.

import { parseSessionDate } from "./conversation-turns";

export type DateRange = {
  /** Inclusive start, YYYY-MM-DD. */
  start: string;
  /** Exclusive end, YYYY-MM-DD. */
  endExclusive: string;
  granularity: "day" | "week" | "month" | "year";
  /** The exact substring that produced this range. */
  matchedText: string;
  kind: "relative" | "absolute";
};

export type RelativeDateAnnotation = DateRange & {
  /** Anchor date (YYYY-MM-DD) used to resolve this relative expression. */
  anchorDate: string;
  /** Inclusive end date (YYYY-MM-DD). */
  endInclusive: string;
  /** Canonical ISO annotation: "YYYY-MM-DD" for a day, "YYYY-MM-DD..YYYY-MM-DD" for multi-day ranges. */
  canonicalDate: string;
};

export type AnnotatedTemporalText = {
  /** Original text with unambiguous relative expressions annotated inline, e.g. "yesterday [2023-05-07]". */
  text: string;
  /** Anchor date (YYYY-MM-DD) used for resolution. */
  anchorDate: string;
  /** Resolved relative expressions annotated in text order (pre-existing absolute dates are not re-annotated). */
  annotations: RelativeDateAnnotation[];
  /** All absolute ISO dates present in the annotated text (pre-existing + newly resolved), deduplicated in order. */
  resolvedDates: string[];
};

export type DocumentTemporalNormalization = {
  /** Text with relative dates annotated against the governing session/document reference date per line. */
  text: string;
  /** Distinct reference dates (YYYY-MM-DD) that governed at least one line, in order of appearance. */
  referenceDatesUsed: string[];
  /** All relative date annotations applied across the text. */
  annotations: RelativeDateAnnotation[];
  /** All absolute ISO dates present in the normalized text, deduplicated in order. */
  resolvedDates: string[];
};

const DAY_MS = 86_400_000;
const MIN_YEAR = 1000;
const MAX_YEAR = 9000;
const MAX_AMOUNT = 1000;

// Date.UTC maps years 0-99 to 1900-1999 and the ISO formatter breaks past 9999, so every
// calendar construction goes through this one bounds-checked, overflow-rejecting helper.
function utcDay(year: number, monthIndex: number, day: number): number | null {
  if (year < MIN_YEAR || year > MAX_YEAR) return null;
  const ms = Date.UTC(year, monthIndex, day);
  const date = new Date(ms);
  // Reject overflow dates (2023-02-30 rolls into March) instead of silently shifting.
  return date.getUTCFullYear() === year && date.getUTCMonth() === monthIndex && date.getUTCDate() === day ? ms : null;
}

function parseIsoDate(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match ? utcDay(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
}

function formatIsoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function dayRange(ms: number, matchedText: string, kind: DateRange["kind"]): DateRange | null {
  if (utcDay(new Date(ms).getUTCFullYear(), 0, 1) === null) return null;
  return { start: formatIsoDate(ms), endExclusive: formatIsoDate(ms + DAY_MS), granularity: "day", matchedText, kind };
}

function mondayOfWeek(ms: number): number {
  const dow = new Date(ms).getUTCDay(); // 0=Sunday
  return ms - ((dow + 6) % 7) * DAY_MS;
}

function weekRange(mondayMs: number, matchedText: string): DateRange | null {
  if (utcDay(new Date(mondayMs).getUTCFullYear(), 0, 1) === null) return null;
  return { start: formatIsoDate(mondayMs), endExclusive: formatIsoDate(mondayMs + 7 * DAY_MS), granularity: "week", matchedText, kind: "relative" };
}

function monthRange(year: number, monthIndex: number, matchedText: string, kind: DateRange["kind"] = "relative"): DateRange | null {
  const normalised = new Date(Date.UTC(2000, monthIndex, 1)); // folds monthIndex overflow/underflow into the year
  const y = year + normalised.getUTCFullYear() - 2000;
  const m = normalised.getUTCMonth();
  const start = utcDay(y, m, 1);
  const end = m === 11 ? utcDay(y + 1, 0, 1) : utcDay(y, m + 1, 1);
  return start === null || end === null ? null : { start: formatIsoDate(start), endExclusive: formatIsoDate(end), granularity: "month", matchedText, kind };
}

/** An absolute month-year expression ("January 2023", "2023년 1월"): whole calendar month, no overflow. */
function absoluteMonthRange(year: number, monthNumber: number, matchedText: string): DateRange | null {
  if (!Number.isInteger(year) || !Number.isInteger(monthNumber) || monthNumber < 1 || monthNumber > 12) return null;
  return monthRange(year, monthNumber - 1, matchedText, "absolute");
}

function yearRange(year: number, matchedText: string): DateRange | null {
  const start = utcDay(year, 0, 1);
  const end = utcDay(year + 1, 0, 1);
  return start === null || end === null ? null : { start: formatIsoDate(start), endExclusive: formatIsoDate(end), granularity: "year", matchedText, kind: "relative" };
}

const EN_WEEKDAYS: Record<string, number> = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};
const KO_WEEKDAYS: Record<string, number> = { "일": 0, "월": 1, "화": 2, "수": 3, "목": 4, "금": 5, "토": 6 };
const EN_NUMBERS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30,
};
const KO_NUMBERS: Record<string, number> = {
  "한": 1, "두": 2, "세": 3, "네": 4, "다섯": 5, "여섯": 6, "일곱": 7, "여덟": 8, "아홉": 9, "열": 10,
};
const KO_DAY_WORDS: Record<string, number> = { "하루": 1, "이틀": 2, "사흘": 3, "나흘": 4 };
const EN_MONTHS: Record<string, number> = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7,
  september: 8, october: 9, november: 10, december: 11,
  jan: 0, feb: 1, mar: 2, apr: 3, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11,
};

// A Korean date word may be followed by a particle or any non-Hangul character, never by
// more Hangul: that is what separates 지난주 from 지난주말 and 오늘 from 오늘날.
const KO_END = "(?=$|[^가-힣]|에|엔|부터|까지|의|쯤|도|는|은|만|이|가|를|을|와|과|로|으로|랑|하고|보다|처럼)";
// Safari before 16.4 cannot parse a lookbehind, and a lookbehind in a client chunk takes the whole chunk down (see
// lib/v34/walkthrough.test.ts). So "not preceded by" is a check on the text before each match instead: `behind` is
// tested against the prefix, and a rejected match resumes one code point later, exactly where a lookbehind would.
export function* matchAllUnlessBehind(text: string, pattern: RegExp, behind: RegExp): Generator<RegExpExecArray> {
  const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  for (let match = re.exec(text); match; match = re.exec(text)) {
    if (behind.test(text.slice(0, match.index))) {
      re.lastIndex = match.index + ((text.codePointAt(match.index) ?? 0) > 0xffff ? 2 : 1);
      continue;
    }
    yield match;
  }
}
const EN_COUNT_BEHIND = /(?:[\p{N}.,]|\b(?:half|quarter)\s+)$/iu;

const EN_WEEKDAY_NAMES = Object.keys(EN_WEEKDAYS).join("|");
const EN_MONTH_NAMES = Object.keys(EN_MONTHS).join("|");
const EN_NUMBER_WORDS = Object.keys(EN_NUMBERS).join("|");
const KO_NUMBER_WORDS = Object.keys(KO_NUMBERS).join("|");
const KO_WEEKDAY_CHARS = "[일월화수목금토]";

type Candidate = { range: DateRange; index: number };

function shiftedRange(anchorMs: number, amount: number, unit: string, direction: 1 | -1, matchedText: string): DateRange | null {
  if (!Number.isInteger(amount) || amount < 1 || amount > MAX_AMOUNT) return null;
  const anchor = new Date(anchorMs);
  if (unit === "day") return dayRange(anchorMs + direction * amount * DAY_MS, matchedText, "relative");
  if (unit === "week") {
    // 7-day window centred on anchor +/- 7N days: [centre-3d, centre+4d).
    const centre = anchorMs + direction * amount * 7 * DAY_MS;
    return weekWindow(centre - 3 * DAY_MS, matchedText);
  }
  if (unit === "month") return monthRange(anchor.getUTCFullYear(), anchor.getUTCMonth() + direction * amount, matchedText);
  return yearRange(anchor.getUTCFullYear() + direction * amount, matchedText);
}

function weekWindow(startMs: number, matchedText: string): DateRange | null {
  if (utcDay(new Date(startMs).getUTCFullYear(), 0, 1) === null) return null;
  return { start: formatIsoDate(startMs), endExclusive: formatIsoDate(startMs + 7 * DAY_MS), granularity: "week", matchedText, kind: "relative" };
}

/** "last"/"next" weekday: the nearest such weekday strictly before/after the anchor. */
function nearestWeekday(anchorMs: number, target: number, direction: -1 | 1): number {
  const dow = new Date(anchorMs).getUTCDay();
  const gap = (direction === -1 ? (dow - target + 7) % 7 : (target - dow + 7) % 7) || 7;
  return anchorMs + direction * gap * DAY_MS;
}

/** The weekday inside the Mon-Sun calendar week `weekOffset` weeks from the anchor's. */
function weekdayInWeek(anchorMs: number, target: number, weekOffset: number): number {
  return mondayOfWeek(anchorMs) + (weekOffset * 7 + ((target + 6) % 7)) * DAY_MS;
}

type AbsoluteMatch = { index: number; ms: number; matchedText: string };

function scanAbsoluteDates(text: string): AbsoluteMatch[] {
  const found: AbsoluteMatch[] = [];
  for (const match of text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)) {
    const ms = parseIsoDate(match[0]);
    if (ms !== null) found.push({ index: match.index, ms, matchedText: match[0] });
  }
  for (const match of text.matchAll(/\b(\d{4})\/(\d{2})\/(\d{2})\b/g)) {
    const ms = utcDay(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (ms !== null) found.push({ index: match.index, ms, matchedText: match[0] });
  }
  for (const match of text.matchAll(new RegExp(`\\b(${EN_MONTH_NAMES})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, "gi"))) {
    const ms = utcDay(Number(match[3]), EN_MONTHS[match[1].toLowerCase()], Number(match[2]));
    if (ms !== null) found.push({ index: match.index, ms, matchedText: match[0] });
  }
  for (const match of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${EN_MONTH_NAMES})\\.?,?\\s+(\\d{4})\\b`, "gi"))) {
    const ms = utcDay(Number(match[3]), EN_MONTHS[match[2].toLowerCase()], Number(match[1]));
    if (ms !== null) found.push({ index: match.index, ms, matchedText: match[0] });
  }
  for (const match of text.matchAll(/(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일/g)) {
    const ms = utcDay(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (ms !== null) found.push({ index: match.index, ms, matchedText: match[0] });
  }
  return found.sort((a, b) => a.index - b.index);
}

/** Month-year expressions without a day ("January 2023", "in the beginning of January 2023", "2023년 1월"). */
function scanMonthYearDates(text: string): Array<{ index: number; range: DateRange }> {
  const found: Array<{ index: number; range: DateRange }> = [];
  for (const match of text.matchAll(new RegExp(`\\b(${EN_MONTH_NAMES})\\.?(?:\\s*,\\s*|\\s+)(\\d{4})\\b`, "gi"))) {
    const range = absoluteMonthRange(Number(match[2]), EN_MONTHS[match[1].toLowerCase()] + 1, match[0]);
    if (range) found.push({ index: match.index, range });
  }
  for (const match of text.matchAll(/(\d{4})\s*년\s*(\d{1,2})\s*월/g)) {
    const range = absoluteMonthRange(Number(match[1]), Number(match[2]), match[0]);
    if (range) found.push({ index: match.index, range });
  }
  return found.sort((a, b) => a.index - b.index);
}

/** True when two half-open [start, endExclusive) date ranges share at least one calendar day. */
export function dateRangesOverlap(
  a: Pick<DateRange, "start" | "endExclusive">,
  b: Pick<DateRange, "start" | "endExclusive">,
): boolean {
  return a.start < b.endExclusive && b.start < a.endExclusive;
}

/** Every absolute calendar date mentioned in `text`, as YYYY-MM-DD, in order, deduplicated. */
export function extractAbsoluteDates(text: string): string[] {
  return [...new Set(scanAbsoluteDates(text).map((entry) => formatIsoDate(entry.ms)))];
}

/** True when `text` carries an absolute date or annotated ISO range (YYYY-MM-DD..YYYY-MM-DD) overlapping `range`. */
export function textMentionsDateInRange(text: string, range: Pick<DateRange, "start" | "endExclusive">): boolean {
  if (extractAbsoluteDates(text).some((date) => date >= range.start && date < range.endExclusive)) return true;
  if (scanMonthYearDates(text).some((entry) => dateRangesOverlap(entry.range, range))) return true;
  for (const match of text.matchAll(/\b(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})\b/g)) {
    const startMs = parseIsoDate(match[1]);
    const endInclusiveMs = parseIsoDate(match[2]);
    if (startMs === null || endInclusiveMs === null || endInclusiveMs < startMs) continue;
    const endExclusive = formatIsoDate(endInclusiveMs + DAY_MS);
    if (dateRangesOverlap({ start: match[1], endExclusive }, range)) return true;
  }
  return false;
}

// LoCoMo transcripts carry `## Session N — ...` in the source docx, but chunks indexed from
// them often drop the markdown prefix and start the line with a bare `Session N — ...`; both
// shapes name the same governing session date, and any markdown heading level is accepted.
// OCR chunks can also collapse the session boundary onto one line (`D2:17 ... Session 3 —
// 3:55 pm on 6 June, 2023 D3:1 ...`), so headings are matched at a whitespace boundary anywhere
// in a line, not only at its start.
const SESSION_HEADING_SCAN = /(^|[ \t])(?:#{1,6}[ \t]+)?Session[ \t]+(\d+)[ \t]*[-–—][ \t]*/g;
const LABELED_REFERENCE_DATE = /^(?:session\s+date|document\s+date|reference\s+date|recorded\s+on|date|세션\s*날짜|작성일|기준일|날짜)[ \t]*:[ \t]*(.+)$/i;

// The date forms parseSessionDate accepts, as a prefix pattern: an inline heading must stop at
// the end of its own date instead of swallowing the turn that follows it on the same line.
const TIME_SOURCE = "\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s*[ap]m)?";
const SESSION_DATE_PREFIX = new RegExp(
  `^(?:${TIME_SOURCE}\\s+on\\s+)?(?:`
  + `\\d{1,2}\\s+[A-Za-z]+\\.?,?\\s+\\d{4}`
  + `|[A-Za-z]+\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}`
  + `|\\d{4}[-/]\\d{2}[-/]\\d{2}(?:\\s*\\([A-Za-z]{3,9}\\))?(?:(?:T|\\s+)${TIME_SOURCE}(?:Z)?)?`
  + `|\\d{4}년\\s*\\d{1,2}월\\s*\\d{1,2}일(?:\\s*${TIME_SOURCE})?`
  + `)`,
  "i",
);
// A heading's date may be followed by the end of its line, the next LoCoMo turn, or another
// session heading. Anything else is prose and fails closed rather than guessing a heading.
const SESSION_HEADING_TRAILER = /^\s*(?:$|D\d+:\d+\b|(?:#{1,6}[ \t]+)?Session[ \t]+\d+[ \t]*[-–—])/;

type LineReferenceDate = {
  date: string;
  /** Session number for a `Session N — ...` heading; null for a labeled metadata line. */
  sessionNumber: number | null;
};

type LineReferenceEvent = LineReferenceDate & {
  /** Start offset of the heading/metadata text in the raw line. */
  index: number;
  /** End offset (exclusive) of the heading text through its parsed date. */
  end: number;
};

/** Every valid session heading or labeled reference date on one line, in text order. */
function referenceDateEventsInLine(rawLine: string): LineReferenceEvent[] {
  const events: LineReferenceEvent[] = [];
  const scan = new RegExp(SESSION_HEADING_SCAN.source, SESSION_HEADING_SCAN.flags);
  for (let match = scan.exec(rawLine); match; match = scan.exec(rawLine)) {
    const headingStart = match.index + match[1]!.length;
    const rest = rawLine.slice(scan.lastIndex);
    const leading = rest.length - rest.trimStart().length;
    const dateMatch = SESSION_DATE_PREFIX.exec(rest.slice(leading));
    if (!dateMatch) continue;
    const date = parseSessionDate(dateMatch[0]);
    if (date === null) continue;
    const headingEnd = scan.lastIndex + leading + dateMatch[0].length;
    if (!SESSION_HEADING_TRAILER.test(rawLine.slice(headingEnd))) continue;
    events.push({ date, sessionNumber: Number(match[2]), index: headingStart, end: headingEnd });
  }
  const trimmed = rawLine.trim();
  if (trimmed) {
    const labeledMatch = LABELED_REFERENCE_DATE.exec(trimmed);
    if (labeledMatch) {
      const parsed = parseSessionDate(labeledMatch[1]);
      if (parsed !== null) {
        const start = rawLine.indexOf(trimmed);
        events.push({ date: parsed, sessionNumber: null, index: start, end: start + trimmed.length });
      }
    }
  }
  return events.sort((left, right) => left.index - right.index);
}

/**
 * Extract a governing session or document reference date (YYYY-MM-DD) from an explicit heading or
 * metadata line in `text` (e.g. `## Session 1 - 1:56 pm on 8 May, 2023`, the bare
 * `Session 3 — 3:55 pm on 6 June, 2023` form seen in indexed chunks, a session heading inline
 * after a turn, `Session date: 2023-05-08`, `작성일: 2023년 5월 8일`). Fail closed: returns null
 * when no valid heading/metadata date is found.
 */
export function extractReferenceDate(text: string): string | null {
  for (const rawLine of text.split(/\r?\n/)) {
    const found = referenceDateEventsInLine(rawLine)[0];
    if (found !== undefined) return found.date;
  }
  return null;
}

/**
 * Extract the LAST governing session or document reference date in `text` -- the latest valid
 * heading or metadata line in text order. Compile-time normalization carries a chunk's last
 * heading forward to subsequent chunks; walking a document's chunks backwards uses the same
 * rule to recover the date that governed a chunk whose own heading landed in an earlier chunk.
 */
export function extractLastReferenceDate(text: string): string | null {
  let latest: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    for (const found of referenceDateEventsInLine(rawLine)) latest = found.date;
  }
  return latest;
}

/** A numbered session heading (`Session 5 — 9:52 am on 12 April, 2022`) with its parsed date. */
export type SessionHeadingReference = {
  sessionNumber: number;
  referenceDate: string;
};

/**
 * Every valid numbered session heading in `text`, in text order. Keeps the session number beside
 * the parsed date so a recovered heading can be matched to a chunk's LoCoMo turn ids (`D5:1`
 * belongs to `Session 5`) instead of trusting layout order alone.
 */
export function extractSessionReferences(text: string): SessionHeadingReference[] {
  const references: SessionHeadingReference[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    for (const found of referenceDateEventsInLine(rawLine)) {
      if (found.sessionNumber !== null) {
        references.push({ sessionNumber: found.sessionNumber, referenceDate: found.date });
      }
    }
  }
  return references;
}

function resolveRelativeDateMatches(text: string, anchorDate: string): Candidate[] {
  const anchorMs = parseIsoDate(anchorDate);
  if (anchorMs === null) throw new Error(`resolveRelativeDates requires a YYYY-MM-DD anchor date (years ${MIN_YEAR}-${MAX_YEAR}), got: ${anchorDate}`);
  const anchor = new Date(anchorMs);
  const year = anchor.getUTCFullYear();
  const month = anchor.getUTCMonth();
  const candidates: Candidate[] = [];
  const push = (range: DateRange | null, index: number) => {
    if (range) candidates.push({ range, index });
  };
  const amountOf = (raw: string, words: Record<string, number>) => (/^\d+$/.test(raw) ? Number(raw) : words[raw.toLowerCase()]);

  for (const entry of scanAbsoluteDates(text)) push(dayRange(entry.ms, entry.matchedText, "absolute"), entry.index);
  for (const entry of scanMonthYearDates(text)) push(entry.range, entry.index);

  // English weekdays. "this <weekday>" is deliberately absent (past or coming?).
  for (const match of matchAllUnlessBehind(text, new RegExp(`\\b(last|next)\\s+(${EN_WEEKDAY_NAMES})\\b(?!\\s+of\\b)`, "giu"), /\bthe\s+$/iu)) {
    const direction = match[1].toLowerCase() === "last" ? -1 : 1;
    push(dayRange(nearestWeekday(anchorMs, EN_WEEKDAYS[match[2].toLowerCase()], direction), match[0], "relative"), match.index);
  }
  for (const match of text.matchAll(new RegExp(`\\b(${EN_WEEKDAY_NAMES})\\s+(last|this|next)\\s+week\\b`, "giu"))) {
    const offset = { last: -1, this: 0, next: 1 }[match[2].toLowerCase() as "last" | "this" | "next"];
    push(dayRange(weekdayInWeek(anchorMs, EN_WEEKDAYS[match[1].toLowerCase()], offset), match[0], "relative"), match.index);
  }
  // Korean weekdays: 지난/저번/다음 <요일> is the nearest one; 지난/이번/다음 주 <요일> sits in that week.
  for (const match of text.matchAll(new RegExp(`(지난|저번|다음)\\s*(${KO_WEEKDAY_CHARS})요일${KO_END}`, "gu"))) {
    push(dayRange(nearestWeekday(anchorMs, KO_WEEKDAYS[match[2]], match[1] === "다음" ? 1 : -1), match[0], "relative"), match.index);
  }
  for (const match of text.matchAll(new RegExp(`(지난|저번|이번|다음)\\s*주\\s*(${KO_WEEKDAY_CHARS})요일${KO_END}`, "gu"))) {
    const offset = match[1] === "이번" ? 0 : match[1] === "다음" ? 1 : -1;
    push(dayRange(weekdayInWeek(anchorMs, KO_WEEKDAYS[match[2]], offset), match[0], "relative"), match.index);
  }

  // English calendar periods. "the last week", "last week of March", "last week's" are not the period.
  for (const match of matchAllUnlessBehind(text, /\b(last|next|this)\s+(week|month|year)\b(?!\s+of\b|['’]s)/giu, /\bthe\s+$/iu)) {
    const offset = match[1].toLowerCase() === "last" ? -1 : match[1].toLowerCase() === "next" ? 1 : 0;
    const unit = match[2].toLowerCase();
    push(unit === "week" ? weekRange(mondayOfWeek(anchorMs) + offset * 7 * DAY_MS, match[0])
      : unit === "month" ? monthRange(year, month + offset, match[0])
      : yearRange(year + offset, match[0]), match.index);
  }
  // Korean calendar periods.
  const koPeriods: Array<[string, (matched: string) => DateRange | null]> = [
    ["(?:지난|저번)\\s*주(?![말간])", (m) => weekRange(mondayOfWeek(anchorMs) - 7 * DAY_MS, m)],
    ["이번\\s*주(?![말간])", (m) => weekRange(mondayOfWeek(anchorMs), m)],
    ["다음\\s*주(?![말간])", (m) => weekRange(mondayOfWeek(anchorMs) + 7 * DAY_MS, m)],
    ["(?:지난|저번)\\s*달", (m) => monthRange(year, month - 1, m)],
    ["이번\\s*달", (m) => monthRange(year, month, m)],
    ["다음\\s*달", (m) => monthRange(year, month + 1, m)],
    ["재작년", (m) => yearRange(year - 2, m)],
    ["작년|지난해", (m) => yearRange(year - 1, m)],
    ["올해", (m) => yearRange(year, m)],
    ["내년", (m) => yearRange(year + 1, m)],
  ];
  for (const [source, build] of koPeriods) {
    for (const match of text.matchAll(new RegExp(`${source}${KO_END}`, "gu"))) push(build(match[0]), match.index);
  }

  // "N units ago" / "N units from now". Not "N units later" (relative to some other date) and
  // not "in N units" (a duration as often as a future date).
  for (const match of matchAllUnlessBehind(text, new RegExp(`\\b(\\d+|${EN_NUMBER_WORDS})\\s+(days?|weeks?|months?|years?)\\s+(ago|from now)\\b`, "giu"), EN_COUNT_BEHIND)) {
    push(shiftedRange(anchorMs, amountOf(match[1], EN_NUMBERS), match[2].toLowerCase().replace(/s$/, ""), match[3].toLowerCase() === "ago" ? -1 : 1, match[0]), match.index);
  }
  const koUnit: Record<string, string> = { "일": "day", "주": "week", "개월": "month", "달": "month", "년": "year" };
  for (const match of matchAllUnlessBehind(text, new RegExp(`(\\d+|${KO_NUMBER_WORDS})\\s*(일|주|개월|달|년)\\s*(전|후|뒤)${KO_END}`, "gu"), /(?:[\d.,]|월\s*)$/u)) {
    push(shiftedRange(anchorMs, amountOf(match[1], KO_NUMBERS), koUnit[match[2]], match[3] === "전" ? -1 : 1, match[0]), match.index);
  }
  for (const match of text.matchAll(new RegExp(`일주일\\s*(전|후|뒤)${KO_END}`, "gu"))) {
    push(shiftedRange(anchorMs, 1, "week", match[1] === "전" ? -1 : 1, match[0]), match.index);
  }
  for (const match of text.matchAll(new RegExp(`(하루|이틀|사흘|나흘)\\s*(전|후|뒤)${KO_END}`, "gu"))) {
    push(shiftedRange(anchorMs, KO_DAY_WORDS[match[1]], "day", match[2] === "전" ? -1 : 1, match[0]), match.index);
  }

  const fixedDays: Array<[RegExp, number, RegExp?]> = [
    [/\bday before yesterday\b/giu, -2], [/\bday after tomorrow\b/giu, 2],
    [/\byesterday\b/giu, -1], [/\blast night\b/giu, -1], [/\btoday\b/giu, 0], [/\btomorrow\b/giu, 1],
    [new RegExp(`(?:그저께|그제)${KO_END}`, "gu"), -2, /엊$/u], [new RegExp(`(?:어젯밤|지난밤)${KO_END}`, "gu"), -1],
    [new RegExp(`어제${KO_END}`, "gu"), -1], [new RegExp(`오늘${KO_END}`, "gu"), 0, /어제$/u],
    [new RegExp(`모레${KO_END}`, "gu"), 2, /내일$/u], [new RegExp(`내일(?!모레)${KO_END}`, "gu"), 1],
  ];
  for (const [pattern, days, behind] of fixedDays) {
    for (const match of behind ? matchAllUnlessBehind(text, pattern, behind) : text.matchAll(pattern)) push(dayRange(anchorMs + days * DAY_MS, match[0], "relative"), match.index);
  }

  // Longest match wins at any overlap ("day before yesterday" over "yesterday", "지난주 화요일"
  // over "지난주"); survivors return in text order.
  const accepted: Candidate[] = [];
  for (const candidate of [...candidates].sort((a, b) => b.range.matchedText.length - a.range.matchedText.length || a.index - b.index)) {
    const end = candidate.index + candidate.range.matchedText.length;
    const overlaps = accepted.some((kept) => candidate.index < kept.index + kept.range.matchedText.length && kept.index < end);
    if (!overlaps) accepted.push(candidate);
  }
  return accepted.sort((a, b) => a.index - b.index);
}

/**
 * Resolve every relative (and absolute) date expression in `text` against `anchorDate`
 * (YYYY-MM-DD -- the session/question date the expression was spoken on). Matches are
 * non-overlapping, longest-first at any position, returned in text order. Ambiguous
 * expressions are skipped (see the header). Throws on a malformed anchor rather than
 * guessing "today", which would silently corrupt ranges.
 */
export function resolveRelativeDates(text: string, anchorDate: string): DateRange[] {
  return resolveRelativeDateMatches(text, anchorDate).map((entry) => entry.range);
}

/**
 * Compile-time relative date annotation: resolve every unambiguous relative date expression in
 * `text` against `anchorDate` (YYYY-MM-DD) and annotate it inline with its canonical ISO date
 * (`yesterday [2023-05-07]`, `last week [2023-05-08..2023-05-14]`). Pre-existing absolute dates
 * are left untouched. Idempotent: calling twice with the same anchor produces the exact same text.
 */
export function annotateRelativeDates(text: string, anchorDate: string): AnnotatedTemporalText {
  const matches = resolveRelativeDateMatches(text, anchorDate).filter((entry) => entry.range.kind === "relative");
  if (matches.length === 0) {
    return { text, anchorDate, annotations: [], resolvedDates: extractAbsoluteDates(text) };
  }
  const annotations: RelativeDateAnnotation[] = [];
  let cursor = 0;
  let out = "";
  for (const { range, index } of matches) {
    const end = index + range.matchedText.length;
    const endExclusiveMs = parseIsoDate(range.endExclusive)!;
    const endInclusive = formatIsoDate(endExclusiveMs - DAY_MS);
    const canonicalDate = range.granularity === "day" ? range.start : `${range.start}..${endInclusive}`;
    const annotation: RelativeDateAnnotation = { ...range, anchorDate, endInclusive, canonicalDate };
    annotations.push(annotation);

    out += text.slice(cursor, end);
    const trailing = text.slice(end);
    const alreadyAnnotated = trailing.startsWith(` [${canonicalDate}]`) || trailing.startsWith(`[${canonicalDate}]`);
    if (!alreadyAnnotated) out += ` [${canonicalDate}]`;
    cursor = end;
  }
  out += text.slice(cursor);
  return {
    text: out,
    anchorDate,
    annotations,
    resolvedDates: extractAbsoluteDates(out),
  };
}

// Any valid calendar date works as a probe anchor: which expressions match does not depend on the
// anchor (only the resolved range does), and a mid-year date keeps every +/-1000-year shift valid.
const RELATIVE_DATE_PROBE_ANCHOR = "2001-01-15";

/**
 * True when `text` contains at least one unambiguous relative date expression that is not already
 * followed by an inline ISO annotation (`[YYYY-MM-DD]` or `[YYYY-MM-DD..YYYY-MM-DD]`) -- i.e. text
 * that still needs a governing reference date. Distinguishes stale pre-#496 chunks ("last week"
 * with no anchor in the chunk) from chunks compiled with compile-time annotation, which are left
 * alone.
 */
export function hasUnannotatedRelativeDateExpression(text: string): boolean {
  const relative = resolveRelativeDateMatches(text, RELATIVE_DATE_PROBE_ANCHOR)
    .filter((entry) => entry.range.kind === "relative");
  return relative.some(({ range, index }) => {
    const trailing = text.slice(index + range.matchedText.length);
    return !/^ ?\[\d{4}-\d{2}-\d{2}(?:\.\.\d{4}-\d{2}-\d{2})?\]/.test(trailing);
  });
}

/**
 * Compile-time document/transcript temporal normalization: walks `text` line by line, updating the
 * active reference date whenever a session or document date header is seen (e.g. LoCoMo
 * `## Session 1 - 1:56 pm on 8 May, 2023` or `Document date: 2023-05-08`), falling back to
 * `fallbackReferenceDate` before any heading. Relative expressions on content lines are annotated
 * against the active reference date.
 */
export function normalizeTemporalTextWithReferenceDates(
  text: string,
  fallbackReferenceDate?: string | null,
): DocumentTemporalNormalization {
  if (fallbackReferenceDate !== undefined && fallbackReferenceDate !== null) {
    if (parseIsoDate(fallbackReferenceDate) === null) {
      throw new Error(`normalizeTemporalTextWithReferenceDates requires a YYYY-MM-DD fallbackReferenceDate (years ${MIN_YEAR}-${MAX_YEAR}), got: ${fallbackReferenceDate}`);
    }
  }
  let activeDate: string | null = fallbackReferenceDate ?? null;
  const referenceDatesUsed: string[] = [];
  const seenRefs = new Set<string>();
  const annotations: RelativeDateAnnotation[] = [];
  const lineEnding = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const annotateSegment = (segment: string, date: string | null): string => {
    if (date === null || segment.trim().length === 0) return segment;
    const annotated = annotateRelativeDates(segment, date);
    if (annotated.annotations.length > 0) {
      if (!seenRefs.has(date)) {
        seenRefs.add(date);
        referenceDatesUsed.push(date);
      }
      annotations.push(...annotated.annotations);
    }
    return annotated.text;
  };
  const normalizedLines = lines.map((line) => {
    const events = referenceDateEventsInLine(line);
    if (events.length === 0) return annotateSegment(line, activeDate);
    // A heading governs everything after it on the line (inline `D2:... Session 3 — ... D3:1`
    // chunks), while text before it stays under the previous session's date.
    let out = "";
    let cursor = 0;
    for (const event of events) {
      out += annotateSegment(line.slice(cursor, event.index), activeDate);
      out += line.slice(event.index, event.end);
      activeDate = event.date;
      cursor = event.end;
    }
    out += annotateSegment(line.slice(cursor), activeDate);
    return out;
  });
  const normalizedText = normalizedLines.join(lineEnding);
  return {
    text: normalizedText,
    referenceDatesUsed,
    annotations,
    resolvedDates: extractAbsoluteDates(normalizedText),
  };
}

const TEMPORAL_INTENT_EN: readonly RegExp[] = [
  /\bwhen\b/i,
  /\b(?:what|which)\s+(?:date|day|month|year|week|time)\b/i,
  /\bhow\s+(?:long\s+ago|many\s+(?:days|weeks|months|years))\b/i,
  /\b(?:earliest|latest|most\s+recent|recently|chronolog\w*|timeline)\b/i,
  /\b(?:before|after)\s+(?:the|that|this|which|what|she|he|they|we|i|[A-Z])/i,
  /\b(?:happened|occurred|took\s+place|started|ended|began|finished)\s+(?:first|last|earlier|later)\b/i,
  /\b(?:first|last)\s+time\b/i,
  // A month-year with no day ("in the beginning of January 2023") is itself a temporal anchor.
  new RegExp(`\\b(?:${EN_MONTH_NAMES})\\.?(?:\\s*,\\s*|\\s+)\\d{4}\\b`, "i"),
];
const TEMPORAL_INTENT_KO: readonly RegExp[] = [
  /언제/,
  /며칠/,
  /몇\s*(?:월|년|일)/,
  /\d{4}\s*년\s*\d{1,2}\s*월/,
  /어느\s*날/,
  /무슨\s*요일/,
  /얼마나\s*오래/,
  /얼마\s*전/,
  /가장\s*최근|최근에/,
  /이전|이후|전후/,
  /날짜|시기|시점|일정/,
];

/**
 * Detect whether a question carries temporal intent (e.g. "When did Caroline go to the clinic?",
 * "What date did they meet?", "Which happened first?", "언제 병원에 갔어?"), even when the
 * question itself contains no explicit date expression. Pure, deterministic, fail-closed on
 * ordinary non-temporal questions.
 */
export function detectTemporalIntent(question: string): boolean {
  const normalized = question.normalize("NFKC").trim();
  if (normalized.length === 0) return false;
  return TEMPORAL_INTENT_EN.some((pattern) => pattern.test(normalized))
    || TEMPORAL_INTENT_KO.some((pattern) => pattern.test(normalized));
}

/**
 * Resolve ONE expression that is the whole input (e.g. "last Tuesday", "지난주", "2 days ago")
 * against `anchorDate`. Null -- never a guess -- when the input is ambiguous, unrecognised,
 * contains anything besides the single expression, or holds more than one expression.
 */
export function resolveRelativeDate(expression: string, anchorDate: string): DateRange | null {
  const trimmed = expression.trim().replace(/[.?!,;]+$/u, "");
  const ranges = resolveRelativeDates(trimmed, anchorDate);
  return ranges.length === 1 && ranges[0].matchedText === trimmed ? ranges[0] : null;
}
