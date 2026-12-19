// Calendar-day helpers for the valid-time axis (temporal-validity.ts, temporal-rerank.ts,
// retrieval units). All arithmetic is UTC at day granularity: a valid-time interval is
// [validFrom, validTo) over YYYY-MM-DD strings, never an instant, so timezone and clock
// never shift an interval edge. Fail closed: a non-string, malformed or impossible
// calendar date (2023-02-30) parses to null, never to a best-effort date.

export const DAY_MS = 86_400_000;

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** UTC midnight in milliseconds for a strict YYYY-MM-DD calendar date, or null. */
export function parseIsoDay(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = ISO_DAY.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) return null;
  return ms;
}

export function isIsoDay(value: unknown): value is string {
  return parseIsoDay(value) !== null;
}

export function formatIsoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
