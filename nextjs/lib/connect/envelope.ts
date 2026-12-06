/*
  WO-CN-08 — the envelope editor's logic, pure. A person types five limits for a computer; this turns what they typed into the
  numbers the server takes, or into the list of fields that are wrong. It refuses what cannot be a limit (empty, fractional,
  zero, a per-plan limit above the total, an end date that has already passed). It invents no cap and no default: the real caps
  are the server's, and the server answers INPUT_INVALID or ENVELOPE_EXCEEDED, which the screen shows.
*/

import type { SourceGrant } from "./contracts";
import type { EnvelopeValues } from "./ui-port";

/** Decimal gigabytes, as a person counts storage. */
export const BYTES_PER_GB = 1_000_000_000;

export type EnvelopeDraft = {
  readonly maxFiles: string;
  readonly gigabytes: string;
  readonly maxCredits: string;
  readonly maxCreditsPerPlan: string;
  /** `YYYY-MM-DD` from a date input; the limit ends at the end of that day on the person's clock. */
  readonly validUntil: string;
};

export type EnvelopeField = keyof EnvelopeDraft;
export type EnvelopeFieldProblem = "required" | "not_whole" | "too_small" | "per_plan_over_total" | "date_invalid" | "date_past" | "too_large";
export type EnvelopeProblems = Readonly<Partial<Record<EnvelopeField, EnvelopeFieldProblem>>>;

const WHOLE = /^[0-9]{1,15}$/;
/** Decimal with at most three places, for gigabytes. */
const DECIMAL = /^[0-9]{1,9}(?:\.[0-9]{1,3})?$/;
const DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;

const pad = (value: number, width = 2) => String(Math.abs(value)).padStart(width, "0");

/** `+09:00` for a `getTimezoneOffset()` of -540. */
export function offsetString(timezoneOffsetMinutes: number): string {
  const minutes = -timezoneOffsetMinutes;
  const sign = minutes < 0 ? "-" : "+";
  return `${sign}${pad(Math.trunc(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`;
}

function wholeNumber(text: string, minimum: number): { value: number } | { problem: EnvelopeFieldProblem } {
  const trimmed = text.trim();
  if (trimmed === "") return { problem: "required" };
  if (!WHOLE.test(trimmed)) return { problem: "not_whole" };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return { problem: "too_large" };
  return value < minimum ? { problem: "too_small" } : { value };
}

/** The end of the chosen day with the person's own offset, as an ISO 8601 string; null when the date is not a real day. */
export function endOfDayIso(date: string, timezoneOffsetMinutes: number): string | null {
  const match = DATE.exec(date.trim());
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  return `${match[1]}-${match[2]}-${match[3]}T23:59:59${offsetString(timezoneOffsetMinutes)}`;
}

export function validateEnvelope(
  draft: EnvelopeDraft,
  clock: { readonly now: Date; readonly timezoneOffsetMinutes: number },
): { readonly ok: true; readonly values: EnvelopeValues } | { readonly ok: false; readonly problems: EnvelopeProblems } {
  const problems: { -readonly [K in EnvelopeField]?: EnvelopeFieldProblem } = {};
  const files = wholeNumber(draft.maxFiles, 1);
  const credits = wholeNumber(draft.maxCredits, 1);
  const perPlan = wholeNumber(draft.maxCreditsPerPlan, 1);
  if ("problem" in files) problems.maxFiles = files.problem;
  if ("problem" in credits) problems.maxCredits = credits.problem;
  if ("problem" in perPlan) problems.maxCreditsPerPlan = perPlan.problem;
  if (!("problem" in credits) && !("problem" in perPlan) && perPlan.value > credits.value) problems.maxCreditsPerPlan = "per_plan_over_total";

  let bytes = 0;
  const gb = draft.gigabytes.trim();
  if (gb === "") problems.gigabytes = "required";
  else if (!DECIMAL.test(gb)) problems.gigabytes = "not_whole";
  else {
    bytes = Math.round(Number(gb) * BYTES_PER_GB);
    if (bytes < 1) problems.gigabytes = "too_small";
  }

  let validUntil = "";
  if (draft.validUntil.trim() === "") problems.validUntil = "required";
  else {
    const iso = endOfDayIso(draft.validUntil, clock.timezoneOffsetMinutes);
    if (!iso) problems.validUntil = "date_invalid";
    else if (Date.parse(iso) <= clock.now.getTime()) problems.validUntil = "date_past";
    else validUntil = iso;
  }

  if (Object.keys(problems).length > 0) return { ok: false, problems };
  return {
    ok: true,
    values: {
      maxFiles: (files as { value: number }).value,
      maxTotalBytes: bytes,
      maxCredits: (credits as { value: number }).value,
      maxCreditsPerPlan: (perPlan as { value: number }).value,
      validUntil,
    },
  };
}

/** The draft a form starts from: the grant's own values, so an edit begins at what is in force. */
export function draftFromValues(values: EnvelopeValues, timezoneOffsetMinutes: number): EnvelopeDraft {
  const local = new Date(Date.parse(values.validUntil) - timezoneOffsetMinutes * 60_000);
  const date = Number.isNaN(local.getTime()) ? "" : `${pad(local.getUTCFullYear(), 4)}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`;
  const gb = values.maxTotalBytes / BYTES_PER_GB;
  return {
    maxFiles: String(values.maxFiles),
    gigabytes: Number.isInteger(gb) ? String(gb) : String(Number(gb.toFixed(3))),
    maxCredits: String(values.maxCredits),
    maxCreditsPerPlan: String(values.maxCreditsPerPlan),
    validUntil: date,
  };
}

export const valuesOfGrant = (grant: SourceGrant): EnvelopeValues => ({
  maxFiles: grant.maxFiles,
  maxTotalBytes: grant.maxTotalBytes,
  maxCredits: grant.maxCredits,
  maxCreditsPerPlan: grant.maxCreditsPerPlan,
  validUntil: grant.validUntil,
});

export type ComputerStatus = "active" | "expired" | "disconnected";

/** What a person reads as the computer's state; a revoked grant wins over an expired one. */
export function computerStatus(grant: Pick<SourceGrant, "revokedAt" | "validUntil">, now: Date): ComputerStatus {
  if (grant.revokedAt !== null) return "disconnected";
  return Date.parse(grant.validUntil) <= now.getTime() ? "expired" : "active";
}

/** Share of a limit used, clamped to 0..1; 0 when the limit is 0 so no screen divides by it. */
export const usedFraction = (used: number, limit: number): number => (limit > 0 && used > 0 ? Math.min(1, used / limit) : 0);
