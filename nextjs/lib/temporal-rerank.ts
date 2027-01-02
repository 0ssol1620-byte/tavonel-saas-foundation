// Bitemporal rerank-time adjustments (research report Patch 2A/2B, 2026-12-19).
//
// Three pure functions compose with the existing reranker without changing the ranking of
// units that carry no valid-time metadata (no validFrom/validTo -> no prefix, neutral
// multiplier, chronological sort is the identity on the input order):
//
//   1. buildRerankText      Prepend "[Date: <Month DD, YYYY> (<YYYY-MM-DD>)] " (with
//                           " | SUPERSEDED_AT:<YYYY-MM-DD>" when closed) to the text sent
//                           to the cross-encoder, never to the stored text or packet text.
//   2. applyTemporalBoost   Multiply the relevance by a bounded temporal factor. Relevance is
//                           sigmoid(rerankerScore) by default, or the score itself when the
//                           caller says it is already a probability (probabilityScores):
//                           recency in [0.9, 1.1] x range proximity in [0.9, 1.1] x a 0.85
//                           superseded penalty (only when the question has no time range),
//                           clamped to [0.81, 1.21]. Because the factor is multiplicative
//                           and bounded, it can resolve a near-tie (knowledge-update: the
//                           newer value wins) without letting recency invert clearly more
//                           relevant evidence.
//   3. orderForReader       Chronological packing for the reader: oldest validFrom first,
//                           undated units last, otherwise stable. Later statements come
//                           after earlier ones so the reader can let the newer fact
//                           supersede the older one when it was asked for "now".
//
// Valid-time intervals are half-open [validFrom, validTo) at UTC day granularity
// (temporal-validity.ts); query time ranges come from relative-date.ts and are half-open
// too, so an absolute-date question and a resolved relative question share one shape.

import { rerankProbability } from "./anchor-packing";
import { DAY_MS, formatIsoDay, isIsoDay, parseIsoDay } from "./iso-day";
import { extractAbsoluteDates, resolveRelativeDates } from "./relative-date";
import { normalizeAnchorDate } from "./temporal-anchor";

export const TEMPORAL_RECENCY_ALPHA = 0.2;
export const TEMPORAL_PROXIMITY_ALPHA = 0.2;
export const TEMPORAL_SUPERSEDED_FACTOR = 0.85;
/** Hard bound on the combined temporal multiplier: (1 + 0.2 * -0.5)^2 = 0.81, (1 + 0.2 * 0.5)^2 = 1.21. */
export const TEMPORAL_BOOST_MIN = 0.81;
export const TEMPORAL_BOOST_MAX = 1.21;

const RECENCY_HORIZON_DAYS = 365;
const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

export type QueryTimeRange = {
  /** Inclusive start day, YYYY-MM-DD. */
  start: string;
  /** Exclusive end day, YYYY-MM-DD. */
  endExclusive: string;
};

export type TemporalCandidate = {
  id: string;
  /** Cross-encoder score. Read as a logit unless TemporalBoostOptions.probabilityScores is set. */
  rerankerScore: number;
  validFrom?: string | null;
  validTo?: string | null;
};

export type TemporalBoostedCandidate<T extends TemporalCandidate> = T & {
  finalScore: number;
  temporalMultiplier: number;
};

export type TemporalBoostOptions = {
  now: Date;
  queryTimeRange?: QueryTimeRange | null;
  recencyAlpha?: number;
  proximityAlpha?: number;
  supersededFactor?: number;
  /**
   * The hosted reranker already returns probabilities. A second sigmoid squeezes [0, 1] into
   * [0.5, 0.73], a narrower ratio (1.46) than the multiplier's own (1.49), so validity dates could
   * outrank far more relevant evidence. On: a score in [0, 1] is used as it is (rerankProbability,
   * anchor-packing.ts). Default off keeps the earlier ordering.
   */
  probabilityScores?: boolean;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function formatLongDay(isoDay: string): string {
  const ms = parseIsoDay(isoDay);
  if (ms === null) return isoDay;
  const date = new Date(ms);
  const month = MONTH_NAMES[date.getUTCMonth()];
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${month} ${day}, ${date.getUTCFullYear()}`;
}

/**
 * Text handed to the cross-encoder. A unit with no validFrom is returned unchanged, so
 * existing rankings and reranker input digests are untouched for undated corpora.
 */
export function buildRerankText(input: {
  text: string;
  validFrom?: string | null;
  validTo?: string | null;
}): string {
  if (!isIsoDay(input.validFrom)) return input.text;
  const validFrom = input.validFrom;
  const validTo = isIsoDay(input.validTo) && input.validTo > validFrom ? input.validTo : null;
  const state = validTo ? ` | SUPERSEDED_AT:${validTo}` : "";
  return `[Date: ${formatLongDay(validFrom)} (${validFrom})${state}] ${input.text}`;
}

/**
 * Resolve the question's time range. With a question date (LongMemEval provides one per
 * question; callers may also pass `sota.dates.anchorDate`), relative expressions resolve
 * against it. Without one, only absolute dates already in the question can form a range.
 * Fail closed: no resolvable range returns null, which disables the proximity term and
 * leaves the superseded penalty in force.
 */
export function parseQueryTimeRange(question: string, questionDate?: string | null): QueryTimeRange | null {
  // A raw benchmark date ("2023/03/25 (Sat) 17:18") is normalised; an unparseable one stays null.
  const anchor = normalizeAnchorDate(questionDate);
  if (anchor !== null) {
    try {
      const ranges = resolveRelativeDates(question, anchor);
      if (ranges.length > 0) {
        const starts = ranges.map((range) => range.start).sort();
        const ends = ranges.map((range) => range.endExclusive).sort();
        return { start: starts[0]!, endExclusive: ends[ends.length - 1]! };
      }
    } catch {
      return null;
    }
  }
  const absolute = extractAbsoluteDates(question);
  if (absolute.length === 0) return null;
  const sorted = [...absolute].sort();
  const lastMs = parseIsoDay(sorted[sorted.length - 1]);
  if (lastMs === null) return null;
  return { start: sorted[0]!, endExclusive: formatIsoDay(lastMs + DAY_MS) };
}

/**
 * Proximity of a unit's validFrom to the question's time range, in [0, 1]:
 * 1 inside the range, then linearly decaying to 0 at one year outside it. A missing date
 * or range is neutral (0.5), which makes its multiplier exactly 1.0.
 */
export function computeRangeProximity(
  validFrom: string | null | undefined,
  queryTimeRange: QueryTimeRange | null | undefined,
): number {
  const fromMs = parseIsoDay(validFrom);
  if (fromMs === null || !queryTimeRange) return 0.5;
  const startMs = parseIsoDay(queryTimeRange.start);
  const endMs = parseIsoDay(queryTimeRange.endExclusive);
  if (startMs === null || endMs === null || endMs <= startMs) return 0.5;
  if (fromMs >= startMs && fromMs < endMs) return 1;
  const distanceDays = fromMs < startMs
    ? (startMs - fromMs) / DAY_MS
    : (fromMs - (endMs - DAY_MS)) / DAY_MS;
  return clamp(1 - distanceDays / RECENCY_HORIZON_DAYS, 0, 1);
}

export function applyTemporalBoost<T extends TemporalCandidate>(
  candidates: readonly T[],
  options: TemporalBoostOptions,
): Array<TemporalBoostedCandidate<T>> {
  const nowMs = options.now.getTime();
  const recencyAlpha = options.recencyAlpha ?? TEMPORAL_RECENCY_ALPHA;
  const proximityAlpha = options.proximityAlpha ?? TEMPORAL_PROXIMITY_ALPHA;
  const supersededFactor = options.supersededFactor ?? TEMPORAL_SUPERSEDED_FACTOR;
  const queryTimeRange = options.queryTimeRange ?? null;

  const scored = candidates.map((candidate, index) => {
    const fromMs = parseIsoDay(candidate.validFrom);
    const recency = fromMs === null
      ? 0.5
      : clamp(1 - Math.max(0, nowMs - fromMs) / DAY_MS / RECENCY_HORIZON_DAYS, 0, 1);
    const proximity = computeRangeProximity(candidate.validFrom, queryTimeRange);
    const superseded = parseIsoDay(candidate.validTo) !== null && queryTimeRange === null
      ? supersededFactor
      : 1;
    const multiplier = clamp(
      (1 + recencyAlpha * (recency - 0.5)) * (1 + proximityAlpha * (proximity - 0.5)) * superseded,
      TEMPORAL_BOOST_MIN,
      TEMPORAL_BOOST_MAX,
    );
    const relevance = options.probabilityScores === true
      ? rerankProbability(candidate.rerankerScore)
      : 1 / (1 + Math.exp(-candidate.rerankerScore));
    return {
      candidate,
      index,
      finalScore: relevance * multiplier,
      temporalMultiplier: multiplier,
    };
  });

  scored.sort((left, right) => right.finalScore - left.finalScore || left.index - right.index);
  return scored.map(({ candidate, finalScore, temporalMultiplier }) => ({
    ...candidate,
    finalScore,
    temporalMultiplier,
  }));
}

/**
 * Chronological packing before the reader: dated units oldest -> newest, then undated
 * units in their original order. Stable for tied dates and for all-undated input.
 */
export function orderForReader<T extends { validFrom?: string | null }>(units: readonly T[]): T[] {
  return units
    .map((unit, index) => ({
      unit,
      index,
      validFrom: isIsoDay(unit.validFrom) ? unit.validFrom : null,
    }))
    .sort((left, right) => {
      if (left.validFrom !== null && right.validFrom !== null) {
        if (left.validFrom !== right.validFrom) return left.validFrom < right.validFrom ? -1 : 1;
        return left.index - right.index;
      }
      if (left.validFrom !== null) return -1;
      if (right.validFrom !== null) return 1;
      return left.index - right.index;
    })
    .map((entry) => entry.unit);
}
