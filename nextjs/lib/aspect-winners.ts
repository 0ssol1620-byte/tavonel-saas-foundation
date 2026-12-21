/*
  Aspect winners: the single best retrieved unit of each decomposed aspect of a question.

  A question can have several information needs that live in different places: a ratio defined
  from two statements ("revenue / average PP&E"), a comparison of two entities, a drivers question
  with a conditional tail. decomposeQuestion turns those into aspect sub-questions and the pipeline
  searches each one (lexical + dense). Fusion merges every list into one ranking, so a part whose
  evidence ranks below the other part's many near-matches (three segment tables for "revenue") never
  reaches the reader: Wave 2 R5 q-c03 packed three revenue tables and no balance sheet.

  This picks, per aspect, the unit that its own two lists agree on most (reciprocal-rank sum, k=60 like
  the pipeline's RRF), restricted to units the reader may receive. Anchor packing then reserves a slot
  for each winner. Pure and deterministic: ties break on the first list that ranked the unit, then id.
*/

/** Reciprocal-rank constant, the same k the pipeline's RRF uses. */
export const ASPECT_WINNER_RRF_K = 60;

export type AspectWinnerOptions = {
  /** Ids that must not be returned (already pinned elsewhere, e.g. semantic anchors). */
  exclude?: ReadonlySet<string>;
};

/**
 * @param aspectLists one entry per aspect; each entry is that aspect's ranked id lists (best first).
 * @param eligible    ids the reader may receive; everything else is ignored.
 * @returns winners in aspect order, deduplicated; an aspect with no eligible, non-excluded unit contributes none.
 */
export function pickAspectWinners(
  aspectLists: ReadonlyArray<ReadonlyArray<readonly string[]>>,
  eligible: ReadonlySet<string>,
  options: AspectWinnerOptions = {},
): string[] {
  const exclude = options.exclude ?? new Set<string>();
  const winners: string[] = [];
  for (const lists of aspectLists) {
    const score = new Map<string, number>();
    const firstSeen = new Map<string, number>();
    let order = 0;
    for (const list of lists) {
      list.forEach((id, index) => {
        if (!eligible.has(id) || exclude.has(id)) return;
        score.set(id, (score.get(id) ?? 0) + 1 / (ASPECT_WINNER_RRF_K + index + 1));
        if (!firstSeen.has(id)) firstSeen.set(id, order++);
      });
    }
    const ranked = [...score.entries()].sort((left, right) =>
      right[1] - left[1] || firstSeen.get(left[0])! - firstSeen.get(right[0])! || left[0].localeCompare(right[0]));
    // The next-best unit when the best one already won an earlier aspect: each aspect reserves its own slot.
    const winner = ranked.find(([id]) => !winners.includes(id));
    if (winner) winners.push(winner[0]);
  }
  return winners;
}
