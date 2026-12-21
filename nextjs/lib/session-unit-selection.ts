/*
  One unit per session (sota.oneUnitPerSession, default OFF).

  A conversation-memory corpus (LongMemEval) holds many units per session (one user->assistant turn pair
  each). When the answer needs SEVERAL sessions ("how many different...", "which came first"), the top-K
  slots are often spent on neighbouring units of the one strongest session while the other required
  sessions sit just below the cut. The rule: walk the ranked candidates, keep the FIRST (best-ranked) unit
  of each session not seen yet, stop at `limit`. No model, no extra inference.

  Offline evidence (s55_lme_reranker_local_bench, control arm `ctrl_fused_sess`, 50-question LME-S canary
  over the real BGE-M3 U1 arm): All@5 33 -> 37 of 50 (multi-session +3, temporal +2, one previously passing
  question broken). Stratified projection to LME-S 500: 443 (88.5%) -> 449 (89.9%). Small sample (17 unsolved
  questions): treat as a promising signal, not a guarantee; the flag stays opt-in.

  Backfill (the only deliberate difference from the measured control): when fewer than `limit` distinct
  sessions exist, the remaining slots are filled with the skipped same-session units in ranked order, so
  the reader never receives fewer units than the plain top-K would. With at least `limit` distinct sessions
  among the candidates (always true in the 50-candidate benchmark) the result is identical to the control.
*/

export type SessionCandidate = {
  id: string;
  /** The session (document) the unit belongs to. Units without one are treated as their own session. */
  sessionId: string | null | undefined;
};

export type OneUnitPerSessionResult = {
  /** Selected unit ids in ranked order: distinct-session winners first, then backfilled duplicates. */
  selectedIds: string[];
  /** How many of the selected ids are same-session duplicates added only to fill the limit. */
  backfilledCount: number;
};

/** Pure and stable: `candidates` is already in ranked order (best first); the output never reorders winners. */
export function selectOneUnitPerSession(
  candidates: readonly SessionCandidate[],
  limit: number,
): OneUnitPerSessionResult {
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  if (cap === 0) return { selectedIds: [], backfilledCount: 0 };
  const seen = new Set<string>();
  const winners: string[] = [];
  const skipped: string[] = [];
  for (const candidate of candidates) {
    const session = candidate.sessionId ? candidate.sessionId : `\u0000unit:${candidate.id}`;
    if (seen.has(session)) {
      skipped.push(candidate.id);
      continue;
    }
    seen.add(session);
    winners.push(candidate.id);
    if (winners.length === cap) return { selectedIds: winners, backfilledCount: 0 };
  }
  const backfill = skipped.slice(0, cap - winners.length);
  return { selectedIds: [...winners, ...backfill], backfilledCount: backfill.length };
}
