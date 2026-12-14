import { tokens } from "./lexical-tokens";
import type { QueryShape } from "./query-expansion";

/*
  Final context selection over the full ranked candidate pool. Two observations drive
  this module (measured figures live in the internal evaluation record, not here):

    - Widening the context can help alone but hurts when combined with multi-query
      expansion: a longer context is a precision cost the reader pays on every question,
      including the ones that were already right. So the context limit does not move.
      What moves is which units fill it.
    - Many wrong answers whose gold passage was already in the top K were partial
      extractions of list/count/shared answers (some items, one of two parties, one of
      two instances): the top of a similarity ranking is near-duplicates of the strongest
      hit, not coverage of the answer's facets.

  Selection therefore keeps the ranked order for most slots and spends a bounded number
  of reserved slots -- displacing only the lowest-ranked base picks -- on units a facet
  search (query-expansion.ts) ranked near its top but the main ranking left below the
  cut. A reserved slot is only spent on strong facet support; unspent slots backfill in
  ranked order, so a question with no facet winner gets exactly the old top-K. For
  list/count/shared questions, near-duplicate units are deferred behind distinct ones
  and a both/shared question's reserved picks prefer the party the base picks cover
  least. Nothing here re-scores relevance: the input order is the pipeline's final
  ranking (RRF -> reranker -> World Gate -> entity tier) and stays authoritative for
  every slot this module does not explicitly reserve.
*/

export type ContextCandidate = {
  unitId: string;
  text: string;
  /** Best rank across the facet searches, or null when no facet returned this unit. */
  facetRank: number | null;
  /** Named entities from the question that this unit's text mentions. */
  entityMentions: readonly string[];
  /** Precomputed token set, when the caller already tokenized the text. */
  tokenSet?: ReadonlySet<string>;
};

export type ContextSelection = {
  /** Selected unit ids: base picks in ranked order, then reserved picks. */
  unitIds: string[];
  /** The subset admitted through a reserved slot, for diagnostics. */
  reservedUnitIds: string[];
};

/** A facet rank at or above this is strong enough to spend a reserved slot on. */
export const RESERVED_FACET_RANK_LIMIT = 5;
/** Token-set Jaccard at or above this counts as a near-duplicate for deferral. */
const NEAR_DUPLICATE_JACCARD = 0.8;
/** A reserved pick must be at most this similar to everything already selected. */
const RESERVED_MAX_JACCARD = 0.75;

export function reservedSlotCount(contextLimit: number, shape: QueryShape): number {
  if (contextLimit < 4) return 0;
  if (shape.listLike || shape.bothLike || shape.countLike) {
    return Math.min(3, Math.floor(contextLimit / 3));
  }
  return 1;
}

function tokenSetOf(candidate: ContextCandidate): ReadonlySet<string> {
  return candidate.tokenSet ?? new Set(tokens(candidate.text));
}

function jaccard(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  for (const token of smaller) if (larger.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

export function selectContextUnits(
  candidates: readonly ContextCandidate[],
  contextLimit: number,
  shape: QueryShape,
  namedEntities: readonly string[],
): ContextSelection {
  const limit = Math.max(0, Math.min(contextLimit, candidates.length));
  if (limit === 0) return { unitIds: [], reservedUnitIds: [] };
  const reserve = candidates.length <= contextLimit ? 0 : Math.min(reservedSlotCount(contextLimit, shape), limit - 1);
  const baseCount = limit - reserve;
  const diversify = shape.listLike || shape.bothLike || shape.countLike;

  const sets = candidates.map(tokenSetOf);
  const selected: number[] = [];
  const selectedSet = new Set<number>();
  const nearDuplicateOfSelected = (index: number, threshold: number) =>
    selected.some((other) => jaccard(sets[index]!, sets[other]!) >= threshold);

  // Base picks in ranked order. For a list/count/shared question a near-duplicate of an
  // already-picked unit is deferred, not dropped: distinct evidence first, duplicates
  // backfill only when nothing distinct remains.
  const deferred: number[] = [];
  for (let index = 0; index < candidates.length && selected.length < baseCount; index += 1) {
    if (diversify && selected.length > 0 && nearDuplicateOfSelected(index, NEAR_DUPLICATE_JACCARD)) {
      deferred.push(index);
      continue;
    }
    selected.push(index);
    selectedSet.add(index);
  }
  for (const index of deferred) {
    if (selected.length >= baseCount) break;
    selected.push(index);
    selectedSet.add(index);
  }

  // Reserved picks: facet winners below the cut. For a both/shared question, prefer the
  // party the current selection mentions least, then facet rank, then ranked order.
  const mentionCount = new Map<string, number>(namedEntities.map((entity) => [entity, 0]));
  const countMentions = (index: number) => {
    for (const entity of candidates[index]!.entityMentions) {
      if (mentionCount.has(entity)) mentionCount.set(entity, mentionCount.get(entity)! + 1);
    }
  };
  selected.forEach(countMentions);

  const reserved: number[] = [];
  if (reserve > 0) {
    const contenders = candidates
      .map((candidate, index) => ({ candidate, index }))
      .filter(({ candidate, index }) =>
        !selectedSet.has(index)
        && candidate.facetRank !== null
        && candidate.facetRank <= RESERVED_FACET_RANK_LIMIT);
    // Pick one at a time so the party-coverage preference sees the previous pick: the
    // least-covered party a contender mentions is its coverage score, lower first.
    while (reserved.length < reserve && contenders.length > 0) {
      const coverage = (entry: (typeof contenders)[number]) => {
        if (!shape.bothLike || namedEntities.length < 2) return 0;
        const mentioned = namedEntities.filter((entity) => entry.candidate.entityMentions.includes(entity));
        return mentioned.length === 0
          ? Number.MAX_SAFE_INTEGER
          : Math.min(...mentioned.map((entity) => mentionCount.get(entity) ?? 0));
      };
      contenders.sort((left, right) =>
        (coverage(left) - coverage(right))
        || (left.candidate.facetRank! - right.candidate.facetRank!)
        || (left.index - right.index));
      const { index } = contenders.shift()!;
      if (nearDuplicateOfSelected(index, RESERVED_MAX_JACCARD)) continue;
      reserved.push(index);
      selected.push(index);
      selectedSet.add(index);
      countMentions(index);
    }
  }

  // Backfill any unspent reserved slot (and any base shortfall) in ranked order. This
  // is also the World Gate backfill: candidates here are already gate-eligible, so a
  // rejection above the cut no longer shrinks the packet below the caller's limit.
  // Distinct remaining candidates backfill before deferred near-duplicates: deferral
  // only buys coverage if a duplicate cannot reclaim the slot ahead of distinct
  // evidence ranked below it.
  const deferredSet = new Set(deferred);
  const backfill: number[] = [];
  for (const pass of [false, true]) {
    for (let index = 0; index < candidates.length && selected.length + backfill.length < limit; index += 1) {
      if (!selectedSet.has(index) && deferredSet.has(index) === pass) backfill.push(index);
    }
  }

  const main = [...selected.slice(0, selected.length - reserved.length), ...backfill];
  return {
    unitIds: [...main, ...reserved].map((index) => candidates[index]!.unitId),
    reservedUnitIds: reserved.map((index) => candidates[index]!.unitId),
  };
}