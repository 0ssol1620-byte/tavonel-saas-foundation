/*
  Document periods for cross-World comparison (v2). Pure: no I/O, no clock.

  Periods are compared by their dates only. A label such as `FY2025` is what the document printed, and two
  companies' `FY2025` are different date ranges, so the label, the kind, the basis and whose calendar it is
  never decide a relation. A period that does not parse compares as `unknown`.
*/

export const PERIOD_KINDS = ["duration", "instant", "event"] as const;
export const PERIOD_BASES = ["fiscal", "calendar", "event"] as const;

export type PeriodKind = (typeof PERIOD_KINDS)[number];
export type PeriodBasis = (typeof PERIOD_BASES)[number];

export type Period = {
  kind: PeriodKind;
  basis: PeriodBasis;
  /** As printed in the source. Never compared. */
  label: string;
  /** First day covered, `YYYY-MM-DD`. */
  start: string;
  /** First day not covered, `YYYY-MM-DD`; always after `start`. */
  endExclusive: string;
  /** Registry entity whose fiscal calendar the label belongs to. */
  calendarOf?: string;
};

/** How `a` stands to `b`: `contains` means `a` covers all of `b`, `within` means `b` covers all of `a`. */
export type PeriodRelation = "equal" | "contains" | "within" | "overlaps" | "disjoint" | "unknown";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function isIsoDay(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DAY.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  // Date.parse rolls 2025-02-30 over to March, so the day has to survive the round trip.
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/** The period in `value`, or null. An instant covers exactly one day. */
export function parsePeriod(value: unknown): Period | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { kind, basis, label, start, endExclusive, calendarOf } = value as Record<string, unknown>;
  if (!PERIOD_KINDS.includes(kind as PeriodKind) || !PERIOD_BASES.includes(basis as PeriodBasis)) return null;
  if (typeof label !== "string" || !isIsoDay(start) || !isIsoDay(endExclusive) || start >= endExclusive) return null;
  if (kind === "instant" && endExclusive !== nextDay(start)) return null;
  if (calendarOf !== undefined && typeof calendarOf !== "string") return null;
  return {
    kind: kind as PeriodKind,
    basis: basis as PeriodBasis,
    label,
    start,
    endExclusive,
    ...(calendarOf === undefined ? {} : { calendarOf }),
  };
}

export function comparePeriods(a: unknown, b: unknown): PeriodRelation {
  const left = parsePeriod(a);
  const right = parsePeriod(b);
  if (!left || !right) return "unknown";
  if (left.start === right.start && left.endExclusive === right.endExclusive) return "equal";
  // Half-open ranges: a period that ends where the next begins shares no day with it.
  if (left.endExclusive <= right.start || right.endExclusive <= left.start) return "disjoint";
  if (left.start <= right.start && left.endExclusive >= right.endExclusive) return "contains";
  if (right.start <= left.start && right.endExclusive >= left.endExclusive) return "within";
  return "overlaps";
}
