// Bitemporal validity helpers: the valid-time axis (when a fact was true in the
// world), kept separate from transaction time (when the system recorded it).
// A fact that stops being true is closed with validTo, never deleted or overwritten,
// so "what was true on <date>" stays answerable after an update -- the knowledge-
// update / temporal-reasoning behaviour LoCoMo and LongMemEval measure. Today the public
// API already accepts valid_at and answers 422 VALID_TIME_NOT_RECORDED (world-activation-
// history.ts parseTemporal; api-error-codes.ts) because no per-fact valid time is stored;
// this module fixes the interval semantics the storage slice must honour before that lifts.
//
// Intervals are half-open [validFrom, validTo) at day granularity (YYYY-MM-DD);
// null means unbounded on that side. Pure functions only: storage, migration and
// claim wiring are separate slices, this module just fixes the semantics they share
// with relative-date.ts ranges (also half-open), so an as-of query and a resolved
// relative-date range compose without off-by-one translation.

export type ValidityInterval = {
  /** First day the fact is true, YYYY-MM-DD, or null if true since before records. */
  validFrom: string | null;
  /** First day the fact is no longer true, YYYY-MM-DD, or null if still true. */
  validTo: string | null;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function assertIsoDate(value: string, label: string): void {
  if (!ISO_DATE.test(value)) throw new Error(`${label} must be YYYY-MM-DD, got: ${value}`);
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    throw new Error(`${label} is not a real calendar date: ${value}`);
  }
}

function assertInterval(interval: ValidityInterval): void {
  if (interval.validFrom !== null) assertIsoDate(interval.validFrom, "validFrom");
  if (interval.validTo !== null) assertIsoDate(interval.validTo, "validTo");
  if (interval.validFrom !== null && interval.validTo !== null && interval.validTo <= interval.validFrom) {
    throw new Error(`validTo (${interval.validTo}) must be after validFrom (${interval.validFrom})`);
  }
}

/** True when the fact was true on `date` (YYYY-MM-DD): validFrom <= date < validTo. */
export function isValidAt(interval: ValidityInterval, date: string): boolean {
  assertInterval(interval);
  assertIsoDate(date, "date");
  return (interval.validFrom === null || date >= interval.validFrom)
    && (interval.validTo === null || date < interval.validTo);
}

/** True when the fact was true on any day of the half-open range (e.g. a resolved relative date). */
export function overlapsDateRange(
  interval: ValidityInterval,
  range: { start: string; endExclusive: string },
): boolean {
  assertInterval(interval);
  assertIsoDate(range.start, "range.start");
  assertIsoDate(range.endExclusive, "range.endExclusive");
  if (range.endExclusive <= range.start) throw new Error("range.endExclusive must be after range.start");
  return (interval.validFrom === null || interval.validFrom < range.endExclusive)
    && (interval.validTo === null || interval.validTo > range.start);
}

/**
 * Close an open interval at `validTo` (the first day the fact is no longer true),
 * returning a new interval; the original is untouched. Closing an already-closed
 * interval, or at/before its start, is an error rather than a silent rewrite --
 * a correction is a new interval, not an edit of history.
 */
export function closeValidity(interval: ValidityInterval, validTo: string): ValidityInterval {
  assertInterval(interval);
  assertIsoDate(validTo, "validTo");
  if (interval.validTo !== null) throw new Error(`interval is already closed at ${interval.validTo}`);
  if (interval.validFrom !== null && validTo <= interval.validFrom) {
    throw new Error(`validTo (${validTo}) must be after validFrom (${interval.validFrom})`);
  }
  return { validFrom: interval.validFrom, validTo };
}

/** The items whose validity interval covers `date`, in input order. */
export function filterValidAt<T extends { validity: ValidityInterval }>(items: readonly T[], date: string): T[] {
  return items.filter((item) => isValidAt(item.validity, date));
}
