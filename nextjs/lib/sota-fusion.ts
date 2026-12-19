import { normalizeBm25Tokens, tokens } from "./lexical-tokens";
import { extractExactTerms } from "./exact-terms";
import { reciprocalRankFusion, type FusedUnit, type FusionInput, type RankedList } from "./rank-fusion";

/*
  Multi-signal candidate expansion (top-25 per channel), Reciprocal Rank Fusion (RRF k=60),
  unit-type signal channels (Chunk / Claim / Entity), and MMR diversity deduplication for
  SOTAWIRE.

  Why this module exists:
    Previously, SOTAWIRE's pool-local lists (BM25, Exact, Date) only re-ranked the same
    first-pass fused pool before the cross-encoder reranker scored that same pool and cut
    to top-10 by cross-encoder score alone. The result was near-identical top-10 context
    even when BM25, Exact, Claim, or Entity channels surfaced distinct evidence.

  This module fixes all three bottlenecks deterministically and with zero extra DB calls:
    1. Per-channel top-25 candidate expansion (rank-stratified union across every active
       channel so no single channel crowds out another before hydration or reranking).
    2. Dedicated Chunk, Claim, and Entity channels fused alongside BM25, Exact, Date,
       Lexical, Dense, Structure, Structure2, SubQuestion, BridgeHop, and Reranker via
       genuine rank-only RRF (k=60).
    3. Diversity / MMR deduplication over the eligible candidates so near-duplicate chunks
       are deferred behind distinct multi-signal evidence in the final top-K packet.
*/

/** Default per-channel candidate expansion depth (top-25 per channel). */
export const SOTA_CHANNEL_CANDIDATE_LIMIT = 25;

/** Default Reciprocal Rank Fusion smoothing constant k=60. */
export const SOTA_RRF_K = 60;

/** Default MMR relevance-vs-diversity trade-off (0 = pure diversity, 1 = pure relevance). */
export const SOTA_MMR_DEFAULT_LAMBDA = 0.72;

/** Token-set Jaccard at or above this counts as a near-duplicate for MMR deferral. */
export const SOTA_MMR_NEAR_DUPLICATE_THRESHOLD = 0.85;

/** Gentle per-document diversity penalty when multiple candidates share the same document. */
export const SOTA_MMR_SAME_DOCUMENT_PENALTY = 0.08;

export type SotaPoolUnit = {
  id: string;
  text: string;
  unitType?: string;
  documentId?: string;
  claimIds?: readonly string[];
  entityIds?: readonly string[];
};

const BM25_K1 = 1.2;
const BM25_B = 0.75;

/**
 * Rank-stratified union of top-`perChannelLimit` (default 25) candidates from each channel,
 * followed by any remaining `baseOrder` ids. Guarantees every active channel's top-25
 * candidates enter the pool before any single channel's lower-ranked tail crowds them out.
 */
export function expandMultiSignalCandidates(
  channelLists: Record<string, readonly string[]>,
  perChannelLimit = SOTA_CHANNEL_CANDIDATE_LIMIT,
  baseOrder: readonly string[] = [],
  maxPoolSize?: number,
): string[] {
  if (!Number.isInteger(perChannelLimit) || perChannelLimit < 1) {
    throw new Error("perChannelLimit must be a positive integer");
  }
  const limit = maxPoolSize !== undefined ? Math.max(0, maxPoolSize) : Number.POSITIVE_INFINITY;
  if (limit === 0) return [];

  const lists = Object.values(channelLists)
    .map((list) => list.slice(0, perChannelLimit))
    .filter((list) => list.length > 0);
  const seen = new Set<string>();
  const expanded: string[] = [];

  const add = (id: string): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    expanded.push(id);
    return expanded.length >= limit;
  };

  for (let rankIndex = 0; rankIndex < perChannelLimit; rankIndex += 1) {
    for (const list of lists) {
      if (rankIndex < list.length && add(list[rankIndex]!)) return expanded;
    }
  }
  for (const id of baseOrder) {
    if (add(id)) return expanded;
  }
  return expanded;
}

/**
 * Truncates every non-empty channel list to `perChannelLimit` (default 25) and runs
 * rank-only Reciprocal Rank Fusion (default k=60).
 */
export function fuseMultiSignalChannels(
  channels: FusionInput,
  options?: {
    k?: number;
    perChannelLimit?: number;
    weights?: Record<string, number>;
  },
): FusedUnit[] {
  const k = options?.k ?? SOTA_RRF_K;
  const perChannelLimit = options?.perChannelLimit ?? SOTA_CHANNEL_CANDIDATE_LIMIT;
  if (!Number.isInteger(perChannelLimit) || perChannelLimit < 1) {
    throw new Error("perChannelLimit must be a positive integer");
  }
  const capped: FusionInput = {};
  for (const [name, list] of Object.entries(channels)) {
    if (list.length === 0) continue;
    capped[name] = list.slice(0, perChannelLimit);
  }
  if (Object.keys(capped).length === 0) return [];
  return reciprocalRankFusion(capped, k, options?.weights);
}

function scoreBm25Subset(queryTokens: readonly string[], units: readonly SotaPoolUnit[]): Array<{ id: string; score: number }> {
  const normalizedQuery = normalizeBm25Tokens(queryTokens);
  const fallbackMode = normalizedQuery.length === 0;
  const terms = [...new Set(fallbackMode ? queryTokens : normalizedQuery)];
  if (terms.length === 0 || units.length === 0) return [];
  const docs = units.map((unit) => {
    const counts = new Map<string, number>();
    let length = 0;
    const unitTokens = fallbackMode ? tokens(unit.text) : normalizeBm25Tokens(tokens(unit.text));
    for (const token of unitTokens) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
      length += 1;
    }
    return { id: unit.id, counts, length };
  });
  const averageLength = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
  const documentFrequency = new Map(terms.map((term) => [term, docs.filter((doc) => doc.counts.has(term)).length]));
  return docs
    .map((doc) => {
      let score = 0;
      for (const term of terms) {
        const frequency = doc.counts.get(term) ?? 0;
        if (frequency === 0) continue;
        const n = documentFrequency.get(term)!;
        const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
        score += idf * ((frequency * (BM25_K1 + 1)) / (frequency + BM25_K1 * (1 - BM25_B + BM25_B * (doc.length / averageLength))));
      }
      return { id: doc.id, score };
    })
    .filter((entry) => entry.score > 0);
}

/**
 * Chunk channel: ranks narrative/table chunk units (`section`, `table`, or untyped units)
 * by BM25 over the chunk subset, capped at `perChannelLimit` (default 25).
 */
export function chunkChannel(
  queryTokens: readonly string[],
  units: readonly SotaPoolUnit[],
  perChannelLimit = SOTA_CHANNEL_CANDIDATE_LIMIT,
): RankedList {
  const chunks = units.filter((unit) =>
    unit.unitType === undefined || unit.unitType === "section" || unit.unitType === "table",
  );
  return scoreBm25Subset(queryTokens, chunks)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, perChannelLimit)
    .map((entry, index) => ({ id: entry.id, rank: index + 1 }));
}

/**
 * Claim channel: surfaces claim-typed units and units sharing seed claim IDs,
 * scored by claim overlap + claim-unit type signal + query term coverage.
 */
export function claimChannel(
  queryTokens: readonly string[],
  units: readonly SotaPoolUnit[],
  seedClaimIds: readonly string[],
  perChannelLimit = SOTA_CHANNEL_CANDIDATE_LIMIT,
): RankedList {
  const normalizedQuery = normalizeBm25Tokens(queryTokens);
  const fallbackMode = normalizedQuery.length === 0 && queryTokens.length > 0;
  const terms = [...new Set(fallbackMode ? queryTokens : normalizedQuery)];
  const seedClaims = new Set(seedClaimIds);
  if (units.length === 0 || (seedClaims.size === 0 && terms.length === 0)) return [];

  const scored: Array<{ id: string; score: number }> = [];
  for (const unit of units) {
    const isClaimUnit = unit.unitType === "claim";
    const claimOverlap = (unit.claimIds ?? []).filter((id) => seedClaims.has(id)).length;
    const unitTokens = new Set(fallbackMode ? tokens(unit.text) : normalizeBm25Tokens(tokens(unit.text)));
    const tokenHits = terms.filter((term) => unitTokens.has(term)).length;
    const tokenCoverage = terms.length > 0 ? tokenHits / terms.length : 0;

    if (claimOverlap === 0 && !(isClaimUnit && tokenHits > 0)) continue;
    const score = claimOverlap * 2 + (isClaimUnit ? 1.5 : 0) + tokenCoverage;
    scored.push({ id: unit.id, score });
  }

  return scored
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, perChannelLimit)
    .map((entry, index) => ({ id: entry.id, rank: index + 1 }));
}

function exactTokens(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function containsRun(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    if (needle.every((token, offset) => haystack[start + offset] === token)) return true;
  }
  return false;
}

/**
 * Entity channel: surfaces entity-typed units and units sharing seed entity IDs or
 * matching the question's named-entity phrases, capped at `perChannelLimit` (default 25).
 */
export function entityChannel(
  question: string,
  units: readonly SotaPoolUnit[],
  seedEntityIds: readonly string[],
  perChannelLimit = SOTA_CHANNEL_CANDIDATE_LIMIT,
): RankedList {
  if (units.length === 0) return [];
  const seedEntities = new Set(seedEntityIds);
  const plan = extractExactTerms(question);
  const queryTerms = [...new Set(tokens(question))];

  const scored: Array<{ id: string; score: number }> = [];
  for (const unit of units) {
    const isEntityUnit = unit.unitType === "entity";
    const entityOverlap = (unit.entityIds ?? []).filter((id) => seedEntities.has(id)).length;
    const haystack = exactTokens(unit.text);
    const present = new Set(haystack);
    const phraseHits = plan.phrases.filter((phrase) => containsRun(haystack, phrase.split(" "))).length;
    const termHits = queryTerms.filter((term) => present.has(term)).length;
    const tokenCoverage = queryTerms.length > 0 ? termHits / queryTerms.length : 0;

    if (entityOverlap === 0 && !(isEntityUnit && (phraseHits > 0 || termHits > 0)) && phraseHits === 0) continue;
    const score = entityOverlap * 2 + (isEntityUnit ? 1.5 : 0) + phraseHits * 1.5 + tokenCoverage;
    scored.push({ id: unit.id, score });
  }

  return scored
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, perChannelLimit)
    .map((entry, index) => ({ id: entry.id, rank: index + 1 }));
}

export type MmrCandidate = {
  id: string;
  text: string;
  /** Non-negative relevance score (e.g. RRF fusedScore or normalized rank score). */
  relevanceScore: number;
  documentId?: string;
  tokenSet?: ReadonlySet<string>;
};

export type MmrOptions = {
  limit: number;
  lambda?: number;
  nearDuplicateThreshold?: number;
  sameDocumentPenalty?: number;
  /** Ids guaranteed the first slots (in order); near-duplicate pins collapse to the first. Unknown ids are ignored. */
  pinnedIds?: readonly string[];
};

/** Top-K cross-encoder/semantic anchors guaranteed a slot in the final packet. */
export const SOTA_SEMANTIC_ANCHOR_K = 3;

export type MmrSelectionResult = {
  selectedIds: string[];
  deferredDuplicateIds: string[];
};

export function tokenJaccard(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  for (const token of smaller) {
    if (larger.has(token)) shared += 1;
  }
  return shared / (left.size + right.size - shared);
}

/**
 * Maximal Marginal Relevance (MMR) diversity selection with near-duplicate deferral.
 *
 * Balances relevance (from RRF/reranker) against redundancy (max token-set Jaccard to
 * already-selected units + gentle same-document penalty). Near-duplicates (Jaccard >=
 * `nearDuplicateThreshold`) are deferred behind distinct evidence and only backfill if
 * fewer than `limit` distinct candidates exist.
 */
export function selectDiverseMmr(
  candidates: readonly MmrCandidate[],
  options: MmrOptions,
): MmrSelectionResult {
  const limit = Math.max(0, Math.min(options.limit, candidates.length));
  if (limit === 0) return { selectedIds: [], deferredDuplicateIds: [] };

  const lambda = options.lambda ?? SOTA_MMR_DEFAULT_LAMBDA;
  if (!Number.isFinite(lambda) || lambda < 0 || lambda > 1) {
    throw new Error("MMR lambda must be a finite number in [0, 1]");
  }
  const nearDuplicateThreshold = options.nearDuplicateThreshold ?? SOTA_MMR_NEAR_DUPLICATE_THRESHOLD;
  if (!Number.isFinite(nearDuplicateThreshold) || nearDuplicateThreshold <= 0 || nearDuplicateThreshold > 1) {
    throw new Error("MMR nearDuplicateThreshold must be a finite number in (0, 1]");
  }
  const sameDocumentPenalty = options.sameDocumentPenalty ?? SOTA_MMR_SAME_DOCUMENT_PENALTY;

  const tokenSets = candidates.map((candidate) => candidate.tokenSet ?? new Set(tokens(candidate.text)));
  const maxRel = candidates.reduce((best, candidate) => Math.max(best, candidate.relevanceScore), 0);
  const normRel = candidates.map((candidate) => (maxRel > 0 ? Math.max(0, candidate.relevanceScore) / maxRel : 1));

  const selectedIndices: number[] = [];
  const selectedSet = new Set<number>();
  const selectedDocCounts = new Map<string, number>();
  const deferredSet = new Set<number>();

  const recordPick = (index: number) => {
    selectedIndices.push(index);
    selectedSet.add(index);
    const docId = candidates[index]!.documentId;
    if (docId) selectedDocCounts.set(docId, (selectedDocCounts.get(docId) ?? 0) + 1);
  };

  // Pinned semantic anchors first, keeping near-duplicate suppression among pins.
  for (const id of options.pinnedIds ?? []) {
    if (selectedIndices.length >= limit) break;
    const i = candidates.findIndex((candidate) => candidate.id === id);
    if (i < 0 || selectedSet.has(i)) continue;
    const dup = selectedIndices.some((p) => tokenJaccard(tokenSets[i]!, tokenSets[p]!) >= nearDuplicateThreshold);
    if (!dup) recordPick(i);
  }

  // Pick 1: highest-relevance candidate (input is relevance-ordered; take max relevance).
  if (selectedIndices.length === 0) {
    let firstIndex = 0;
    for (let i = 1; i < candidates.length; i += 1) {
      if (normRel[i]! > normRel[firstIndex]!) firstIndex = i;
    }
    recordPick(firstIndex);
  }

  while (selectedIndices.length < limit) {
    let bestDistinctIndex = -1;
    let bestDistinctScore = Number.NEGATIVE_INFINITY;
    let bestDuplicateIndex = -1;
    let bestDuplicateScore = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < candidates.length; i += 1) {
      if (selectedSet.has(i)) continue;
      let maxSim = 0;
      for (const pickedIndex of selectedIndices) {
        const sim = tokenJaccard(tokenSets[i]!, tokenSets[pickedIndex]!);
        if (sim > maxSim) maxSim = sim;
      }
      const docId = candidates[i]!.documentId;
      const priorFromDoc = docId ? (selectedDocCounts.get(docId) ?? 0) : 0;
      const docPenalty = priorFromDoc > 0 ? sameDocumentPenalty * Math.min(priorFromDoc, 3) : 0;
      const mmrScore = lambda * normRel[i]! - (1 - lambda) * maxSim - docPenalty;

      if (maxSim >= nearDuplicateThreshold) {
        deferredSet.add(i);
        if (mmrScore > bestDuplicateScore) {
          bestDuplicateScore = mmrScore;
          bestDuplicateIndex = i;
        }
      } else if (mmrScore > bestDistinctScore) {
        bestDistinctScore = mmrScore;
        bestDistinctIndex = i;
      }
    }

    const chosen = bestDistinctIndex !== -1 ? bestDistinctIndex : bestDuplicateIndex;
    if (chosen === -1) break;
    recordPick(chosen);
  }

  const deferredDuplicateIds = [...deferredSet]
    .filter((index) => !selectedSet.has(index))
    .map((index) => candidates[index]!.id);

  return {
    selectedIds: selectedIndices.map((index) => candidates[index]!.id),
    deferredDuplicateIds,
  };
}
