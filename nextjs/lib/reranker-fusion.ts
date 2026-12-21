/*
  Reranker fusion, policy `rrf1` (sota.rerankerFusion, default OFF; requires sota.oneUnitPerSession).

  A cross-encoder alone is a poor final ordering for conversational memory: sorted by reranker score alone
  ("unit" in the offline study) it did WORSE than the first-pass order (LME-S 500 projection 429 and 443 vs 446
  of 500, two models). What helped was keeping the first-pass order as an equal voice: reciprocal-rank-fuse the
  first-pass fused rank and the reranker rank with equal weight (k = 60), then take one unit per session
  (session-unit-selection.ts). This module is only the fusion step; the one-unit-per-session cut stays in the
  pipeline's final selection.

  Offline evidence (s55_lme_reranker_local_bench v500, LME-S 500, K = 30, no paid calls): all 84 base misses
  plus a seeded random 100 of the 416 base passes, projected to 500. `rrf1` kept all 100 sampled passes and
  lifted All@5 from 446 (89.2%) to 462 (92.4%) with bge-reranker-base and 467 (93.4%) with MiniLM-L-12;
  the one-unit-per-session rule alone, without any model, reaches 453 (90.6%). The projection is a sample
  estimate, English-only for MiniLM, and says nothing about a docs corpus. Hence opt-in and unwired from the
  Ask/Search routes.
*/

/** RRF constant used by the measured policy (the pipeline's own profile k is deliberately not used here). */
export const RERANKER_FUSION_RRF_K = 60;

/** Candidates (first-pass top-K) that take part in the fusion; the offline study used K = 30. */
export const RERANKER_FUSION_DEFAULT_DEPTH = 30;

/**
 * Order the first `depth` first-pass candidates by 1/(k + firstPassRank) + 1/(k + rerankerRank), where the
 * reranker rank is the position among those same candidates in `rerankedIds`. Ties break on first-pass
 * order. A candidate the reranker order does not contain ranks after every one it does contain, in
 * first-pass order, so a partial reranker answer can never hide a candidate. Candidates past `depth` keep their
 * first-pass order, after the fused head. Pure: ids not in `firstPassIds` are ignored, duplicates are dropped.
 */
export function fuseRerankerRrf1(
  firstPassIds: readonly string[],
  rerankedIds: readonly string[],
  depth: number = RERANKER_FUSION_DEFAULT_DEPTH,
): string[] {
  const unique = [...new Set(firstPassIds)];
  const cap = Number.isFinite(depth) ? Math.max(0, Math.floor(depth)) : 0;
  const head = unique.slice(0, cap);
  const tail = unique.slice(cap);
  const inHead = new Set(head);
  const rerankerOrder = [...new Set(rerankedIds)].filter((id) => inHead.has(id));
  const rerankerRank = new Map(rerankerOrder.map((id, index) => [id, index + 1]));
  const missingFrom = rerankerOrder.length;
  let missing = 0;
  const scored = head.map((id, index) => {
    const rank = rerankerRank.get(id) ?? missingFrom + (missing += 1);
    return { id, index, score: 1 / (RERANKER_FUSION_RRF_K + index + 1) + 1 / (RERANKER_FUSION_RRF_K + rank) };
  });
  scored.sort((left, right) => right.score - left.score || left.index - right.index);
  return [...scored.map((entry) => entry.id), ...tail];
}
