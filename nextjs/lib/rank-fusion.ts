export type RankedList = Array<{ id: string; rank: number }>;

export type FusionInput = Record<string, RankedList>;

export type FusedUnit = {
  id: string;
  fusedScore: number;
  fusedRank: number;
  ranks: Record<string, number | null>;
};

// Genuine Reciprocal Rank Fusion: score(id) = sum, over every ranked list that contains id,
// of 1 / (k + rank). k comes from RetrievalProfile.fusion.k (see retrieval-profile.ts),
// never hardcoded at a call site. This is deliberately NOT a renamed weighted sum: a list's
// own native score scale (BM25 magnitude, cosine similarity, a structural-path heuristic)
// never enters the fused score, only its rank position does -- that is what makes
// lexical/dense/structure comparable even though their native scores are not.
export function reciprocalRankFusion(
  inputs: FusionInput,
  k: number,
  weights: Record<string, number> = {},
): FusedUnit[] {
  if (!Number.isInteger(k) || k < 1) throw new Error("RRF k must be a positive integer");
  for (const [listName, weight] of Object.entries(weights)) {
    if (!Number.isFinite(weight) || weight < 0) {
      throw new Error(`RRF weight for ${listName} must be a finite non-negative number`);
    }
  }

  const listNames = Object.keys(inputs);
  const scores = new Map<string, number>();
  const ranks = new Map<string, Record<string, number | null>>();

  for (const listName of listNames) {
    // A list weight (default 1) scales that source's whole contribution without mixing
    // native scores in: the facet searches in query-expansion.ts enter at half weight
    // because a facet is a partial restatement of the question, not an independent
    // source the way lexical/dense/structure are.
    const weight = weights[listName] ?? 1;
    for (const { id, rank } of inputs[listName]) {
      scores.set(id, (scores.get(id) ?? 0) + weight / (k + rank));
      const row = ranks.get(id) ?? Object.fromEntries(listNames.map((name) => [name, null]));
      row[listName] = rank;
      ranks.set(id, row);
    }
  }

  return [...scores.entries()]
    .map(([id, fusedScore]) => ({ id, fusedScore, ranks: ranks.get(id) ?? {} }))
    .sort((left, right) => right.fusedScore - left.fusedScore || left.id.localeCompare(right.id))
    .map((item, index) => ({ ...item, fusedRank: index + 1 }));
}

// Converts a source's own already-ordered result (best match first, e.g. ts_rank_cd desc
// or cosine-distance ascending) into the 1-based {id, rank} shape reciprocalRankFusion
// expects for that source's list. The source's native score is deliberately dropped here --
// only its position survives, which is what keeps lexical/dense/structure comparable.
export function toRankedList(orderedIds: string[]): RankedList {
  return orderedIds.map((id, index) => ({ id, rank: index + 1 }));
}
