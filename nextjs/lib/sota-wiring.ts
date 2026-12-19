import { normalizeBm25Tokens, tokens } from "./lexical-tokens";
import { extractExactTerms, type ExactTermsPlan } from "./exact-terms";
import {
  dateRangesOverlap,
  detectTemporalIntent,
  extractAbsoluteDates,
  extractReferenceDate,
  resolveRelativeDates,
  textMentionsDateInRange,
  type DateRange,
} from "./relative-date";
import type { RankedList } from "./rank-fusion";
import {
  ANCHOR_PACKING_ANCHOR_K,
  ANCHOR_PACKING_DUP_COSINE_THRESHOLD,
  ANCHOR_PACKING_TAU_MIN,
  ANCHOR_PACKING_TOKEN_BUDGET,
} from "./anchor-packing";
import {
  chunkChannel,
  claimChannel,
  entityChannel,
  expandMultiSignalCandidates,
  fuseMultiSignalChannels,
  selectDiverseMmr,
  SOTA_CHANNEL_CANDIDATE_LIMIT,
  SOTA_MMR_DEFAULT_LAMBDA,
  SOTA_MMR_NEAR_DUPLICATE_THRESHOLD,
  SOTA_RRF_K,
  type MmrCandidate,
  type MmrOptions,
  type MmrSelectionResult,
  type SotaPoolUnit,
} from "./sota-fusion";

/*
  SOTAWIRE: the measurement-arm switchboard for the SOTA modules (SOTA1 memory, SOTA3 multihop).

  Everything here is OFF unless a caller passes an explicit SotaWiringConfig to runRetrievalPipeline
  (`input.sota`). There is deliberately NO environment variable, no route wiring and no default: the
  Ask/Search routes never set it, so production behaviour with the flags off is the pipeline that ran
  before this file existed (pinned by retrieval-sota-wiring.test.ts against a golden captured at the
  base commit). Turning anything ON in a deployed config is a separate, founder-gated decision and
  needs a route change plus an env/flag file; this slice adds neither.

  What each switch does (composition points are in retrieval-pipeline.ts; spec sources:
  nextjs/docs/research/SOTA1_MEMORY_DESIGN_2026-12-13.md and the header of multihop-planning.ts):

    bm25        a pool-local BM25 ranked list (IDF + length normalisation over the first-pass fused pool)
                joins the RRF at weight 1. "A4-lite": the design's A4 stores corpus-wide document
                frequencies with the compile run (a migration); this variant uses the pool's own
                statistics, which needs no migration and is NOT the same estimator [U].
    exact       the A1 exact-term plan (quoted strings, multi-word names, numbers incl. 1-digit) matched
                against the pool's text; a list at weight 1 (design A3). The DB-backed A2 RPC over the
                whole run is NOT wired (needs a migration, none applied).
    dates       design C1: the question's relative/absolute dates resolved against `anchorDate` (the
                question date); pool units that mention a date in range form a `date` list at weight 0.5
                ranked by lexical rank. Reserved context slots (C1 step 2b) are NOT wired.
    multihop    SOTA3 composition points 1-3: sub-question lexical+dense lists (decompose), the IRCoT bridge
                hop lists (bridgeHop), and the depth-2 `structure2` list (graphDepth2).
    packing     Patch 5 Anchor-3 dynamic packing: top-3 reranked anchors first, then greedy packing of
                candidates above tau_min (0.25), dropping cosine >= 0.88 near-duplicates and respecting the
                token budget (1,250 default, 16 tokens/unit overhead). Requires a reranker result; skipped
                safely when the reranker did not run. Off by default like every other switch.

  Not here: valid_from / valid_to (design C3/C4). There is no stored validity data, the knowledge-update
  policy is an OPEN decision (design section 7, item 4), and `valid_at` still answers 422.
*/

export type SotaMmrConfig = {
  /** Relevance-vs-diversity trade-off in [0, 1]. Default: SOTA_MMR_DEFAULT_LAMBDA (0.72). */
  lambda?: number;
  /** Token-set Jaccard threshold in (0, 1] for near-duplicate deferral. Default: 0.85. */
  nearDuplicateThreshold?: number;
};

export type SotaPackingConfig = {
  /** Reader token budget for the packed context (integer 128..4096). Default: 1250. */
  tokenBudget?: number;
  /** Score floor for non-anchor candidates in (0, 1]. Default: 0.25. */
  tauMin?: number;
  /** Cosine threshold in (0, 1] for near-duplicate suppression. Default: 0.88. */
  duplicateCosineThreshold?: number;
  /** Anchor slots pinned ahead of the greedy pack (integer 1..10). Default: 3. */
  anchorCount?: number;
};

export type ResolvedSotaPackingConfig = Required<SotaPackingConfig>;

export type SotaMultihopConfig = {
  decompose?: boolean;
  bridgeHop?: boolean;
  graphDepth2?: boolean;
  /** Extra IRCoT rounds, 0..4. Default: multihop-planning DEFAULT_MAX_EXTRA_ROUNDS. */
  maxExtraRounds?: number;
  /** New units one round may add, >= 1. Default: multihop-planning DEFAULT_PER_ROUND_UNIT_BUDGET. */
  perRoundUnitBudget?: number;
};

export type SotaWiringConfig = {
  bm25?: boolean;
  exact?: boolean;
  /** `anchorDate` is YYYY-MM-DD: the date the question was asked on (LongMemEval provides it). */
  dates?: { anchorDate: string };
  /** Chunk-level (`section`/`table`) BM25 signal channel. */
  chunk?: boolean;
  /** Claim-level (`claim` units + seed claim overlap) signal channel. */
  claim?: boolean;
  /** Entity-level (`entity` units + seed entity overlap / named phrases) signal channel. */
  entity?: boolean;
  /** Diversity / MMR deduplication on final top-K selection. */
  mmr?: boolean | SotaMmrConfig;
  /** Patch 5 Anchor-3 dynamic packing (cosine dedup + tau_min floor + token budget). */
  packing?: boolean | SotaPackingConfig;
  /** Per-channel candidate expansion limit (1..100). Default: SOTA_CHANNEL_CANDIDATE_LIMIT (25). */
  channelLimit?: number;
  /** `true` enables all three multihop channels (decompose, bridgeHop, graphDepth2); `false` disables all. */
  multihop?: boolean | SotaMultihopConfig;
};

/** Resolve boolean shorthand or object multihop config into explicit flags (null when absent or false). */
export function resolveMultihopConfig(raw: SotaWiringConfig["multihop"]): SotaMultihopConfig | null {
  if (raw === undefined || raw === false) return null;
  if (raw === true) return { decompose: true, bridgeHop: true, graphDepth2: true };
  return raw;
}

/** Resolve boolean shorthand or object packing config into concrete values (null when absent or false). */
export function resolvePackingConfig(raw: SotaWiringConfig["packing"]): ResolvedSotaPackingConfig | null {
  if (raw === undefined || raw === false) return null;
  if (raw === true) {
    return {
      tokenBudget: ANCHOR_PACKING_TOKEN_BUDGET,
      tauMin: ANCHOR_PACKING_TAU_MIN,
      duplicateCosineThreshold: ANCHOR_PACKING_DUP_COSINE_THRESHOLD,
      anchorCount: ANCHOR_PACKING_ANCHOR_K,
    };
  }
  return {
    tokenBudget: raw.tokenBudget ?? ANCHOR_PACKING_TOKEN_BUDGET,
    tauMin: raw.tauMin ?? ANCHOR_PACKING_TAU_MIN,
    duplicateCosineThreshold: raw.duplicateCosineThreshold ?? ANCHOR_PACKING_DUP_COSINE_THRESHOLD,
    anchorCount: raw.anchorCount ?? ANCHOR_PACKING_ANCHOR_K,
  };
}

/** RRF list weights. date = design C1 (explicit range); dateIntent = Mem0-style additive nudge for temporal-intent questions without an explicit range; exact/bm25 = design A3 (weight 1); reranker = 1.5 in post-rerank RRF; the rest weight 1 like `structure`. */
export const SOTA_FUSION_WEIGHTS = Object.freeze({
  bm25: 1,
  exact: 1,
  date: 0.5,
  dateIntent: 0.25,
  chunk: 1,
  claim: 1,
  entity: 1,
  structure2: 0.5,
  subQuestion: 1,
  bridgeHop: 0.5, // a hop is a partial restatement, not an independent source (mirrors FACET_FUSION_WEIGHT)
  reranker: 1.5,
});

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const KNOWN_KEYS = new Set(["bm25", "exact", "dates", "chunk", "claim", "entity", "mmr", "packing", "channelLimit", "multihop"]);
const KNOWN_MMR_KEYS = new Set(["lambda", "nearDuplicateThreshold"]);
const KNOWN_PACKING_KEYS = new Set(["tokenBudget", "tauMin", "duplicateCosineThreshold", "anchorCount"]);
const KNOWN_MULTIHOP_KEYS = new Set(["decompose", "bridgeHop", "graphDepth2", "maxExtraRounds", "perRoundUnitBudget"]);

/** Fail closed on a malformed measurement config: an unknown key is a typo that would silently measure the wrong arm. */
export function assertSotaWiringConfig(raw: unknown): SotaWiringConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("SotaWiringConfig must be an object");
  const config = raw as Record<string, unknown>;
  for (const key of Object.keys(config)) if (!KNOWN_KEYS.has(key)) throw new Error(`SotaWiringConfig: unknown key ${key}`);
  for (const key of ["bm25", "exact", "chunk", "claim", "entity"]) {
    if (config[key] !== undefined && typeof config[key] !== "boolean") throw new Error(`SotaWiringConfig.${key} must be a boolean`);
  }
  if (config.channelLimit !== undefined) {
    if (typeof config.channelLimit !== "number" || !Number.isInteger(config.channelLimit) || config.channelLimit < 1 || config.channelLimit > 100) {
      throw new Error("SotaWiringConfig.channelLimit must be an integer between 1 and 100");
    }
  }
  if (config.mmr !== undefined && typeof config.mmr !== "boolean") {
    if (typeof config.mmr !== "object" || config.mmr === null || Array.isArray(config.mmr)) {
      throw new Error("SotaWiringConfig.mmr must be a boolean or object");
    }
    const mmr = config.mmr as Record<string, unknown>;
    for (const key of Object.keys(mmr)) if (!KNOWN_MMR_KEYS.has(key)) throw new Error(`SotaWiringConfig.mmr: unknown key ${key}`);
    if (mmr.lambda !== undefined && (typeof mmr.lambda !== "number" || !Number.isFinite(mmr.lambda) || mmr.lambda < 0 || mmr.lambda > 1)) {
      throw new Error("SotaWiringConfig.mmr.lambda must be a finite number in [0, 1]");
    }
    if (mmr.nearDuplicateThreshold !== undefined && (typeof mmr.nearDuplicateThreshold !== "number" || !Number.isFinite(mmr.nearDuplicateThreshold) || mmr.nearDuplicateThreshold <= 0 || mmr.nearDuplicateThreshold > 1)) {
      throw new Error("SotaWiringConfig.mmr.nearDuplicateThreshold must be a finite number in (0, 1]");
    }
  }
  if (config.packing !== undefined && typeof config.packing !== "boolean") {
    if (typeof config.packing !== "object" || config.packing === null || Array.isArray(config.packing)) {
      throw new Error("SotaWiringConfig.packing must be a boolean or object");
    }
    const packing = config.packing as Record<string, unknown>;
    for (const key of Object.keys(packing)) if (!KNOWN_PACKING_KEYS.has(key)) throw new Error(`SotaWiringConfig.packing: unknown key ${key}`);
    if (packing.tokenBudget !== undefined && (typeof packing.tokenBudget !== "number" || !Number.isInteger(packing.tokenBudget) || packing.tokenBudget < 128 || packing.tokenBudget > 4096)) {
      throw new Error("SotaWiringConfig.packing.tokenBudget must be an integer between 128 and 4096");
    }
    if (packing.tauMin !== undefined && (typeof packing.tauMin !== "number" || !Number.isFinite(packing.tauMin) || packing.tauMin <= 0 || packing.tauMin > 1)) {
      throw new Error("SotaWiringConfig.packing.tauMin must be a finite number in (0, 1]");
    }
    if (packing.duplicateCosineThreshold !== undefined && (typeof packing.duplicateCosineThreshold !== "number" || !Number.isFinite(packing.duplicateCosineThreshold) || packing.duplicateCosineThreshold <= 0 || packing.duplicateCosineThreshold > 1)) {
      throw new Error("SotaWiringConfig.packing.duplicateCosineThreshold must be a finite number in (0, 1]");
    }
    if (packing.anchorCount !== undefined && (typeof packing.anchorCount !== "number" || !Number.isInteger(packing.anchorCount) || packing.anchorCount < 1 || packing.anchorCount > 10)) {
      throw new Error("SotaWiringConfig.packing.anchorCount must be an integer between 1 and 10");
    }
  }
  if (config.dates !== undefined) {
    const anchor = (config.dates as { anchorDate?: unknown } | null)?.anchorDate;
    if (typeof anchor !== "string" || !ISO_DAY.test(anchor)) throw new Error("SotaWiringConfig.dates.anchorDate must be YYYY-MM-DD");
    resolveRelativeDates("", anchor); // throws on an impossible calendar day (2023-02-30), never defaults to today
  }
  if (config.multihop !== undefined && typeof config.multihop !== "boolean") {
    const multihop = config.multihop as Record<string, unknown> | null;
    if (typeof multihop !== "object" || multihop === null || Array.isArray(multihop)) throw new Error("SotaWiringConfig.multihop must be a boolean or an object");
    for (const key of Object.keys(multihop)) if (!KNOWN_MULTIHOP_KEYS.has(key)) throw new Error(`SotaWiringConfig.multihop: unknown key ${key}`);
    for (const key of ["decompose", "bridgeHop", "graphDepth2"]) {
      if (multihop[key] !== undefined && typeof multihop[key] !== "boolean") throw new Error(`SotaWiringConfig.multihop.${key} must be a boolean`);
    }
    for (const key of ["maxExtraRounds", "perRoundUnitBudget"]) {
      if (multihop[key] !== undefined && !Number.isInteger(multihop[key])) throw new Error(`SotaWiringConfig.multihop.${key} must be an integer`);
    }
  }
  return config as SotaWiringConfig;
}

/** True when any switch asks for a list that needs the hydrated pool text. */
export function sotaNeedsPool(config: SotaWiringConfig): boolean {
  const m = resolveMultihopConfig(config.multihop);
  return config.bm25 === true || config.exact === true || config.dates !== undefined
    || config.chunk === true || config.claim === true || config.entity === true
    || m?.bridgeHop === true;
}

export type PoolUnit = { id: string; text: string; referenceDate?: string };

const BM25_K1 = 1.2;
const BM25_B = 0.75;

/**
 * BM25 (Robertson-Sparck Jones, +1 smoothed IDF) over `units`, using only the pool's own statistics.
 * Terms are the question's expanded tokens; document tokens come from the SAME tokenizer that built the
 * index. Units scoring 0 are absent (RRF reads absent as "this source found nothing here"). Ties break
 * on id so the order is total.
 */
export function bm25List(queryTokens: readonly string[], units: readonly PoolUnit[]): RankedList {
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
  const scored = docs.map((doc) => {
    let score = 0;
    for (const term of terms) {
      const frequency = doc.counts.get(term) ?? 0;
      if (frequency === 0) continue;
      const n = documentFrequency.get(term)!;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score += idf * ((frequency * (BM25_K1 + 1)) / (frequency + BM25_K1 * (1 - BM25_B + BM25_B * (doc.length / averageLength))));
    }
    return { id: doc.id, score };
  }).filter((entry) => entry.score > 0);
  return scored
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .map((entry, index) => ({ id: entry.id, rank: index + 1 }));
}

// Unlike lexical-tokens.ts this keeps 1-character tokens: the exact channel exists to find "3", "5", "7".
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
 * Pool units ranked by how many of the question's exact terms (numbers, one-token quotes) and exact
 * phrases (multi-word names, multi-token quotes) they contain; phrases must appear adjacent and in
 * order. Zero matches = absent. A question with no exact material yields an empty list, never a guess.
 */
export function exactList(plan: ExactTermsPlan, units: readonly PoolUnit[]): RankedList {
  if (plan.terms.length === 0 && plan.phrases.length === 0) return [];
  const scored = units.map((unit) => {
    const haystack = exactTokens(unit.text);
    const present = new Set(haystack);
    const hits = plan.terms.filter((term) => present.has(term)).length
      + plan.phrases.filter((phrase) => containsRun(haystack, phrase.split(" "))).length;
    return { id: unit.id, hits };
  }).filter((entry) => entry.hits > 0);
  return scored
    .sort((a, b) => b.hits - a.hits || a.id.localeCompare(b.id))
    .map((entry, index) => ({ id: entry.id, rank: index + 1 }));
}

export { extractExactTerms };

export type DateChannelMode = "none" | "range" | "intent";

export type DateChannel = {
  list: RankedList;
  ranges: DateRange[];
  matchedUnitIds: string[];
  mode: DateChannelMode;
  temporalIntent: boolean;
  weight: number;
};

function unitMentionsDateInRange(unit: PoolUnit, range: DateRange): boolean {
  if (textMentionsDateInRange(unit.text, range)) return true;
  const refDate = unit.referenceDate ?? extractReferenceDate(unit.text);
  if (!refDate) return false;
  return resolveRelativeDates(unit.text, refDate).some((resolved) => dateRangesOverlap(resolved, range));
}

function unitTemporalDateCount(unit: PoolUnit): number {
  const dates = new Set(extractAbsoluteDates(unit.text));
  const refDate = unit.referenceDate ?? extractReferenceDate(unit.text);
  if (refDate) {
    dates.add(refDate);
    for (const resolved of resolveRelativeDates(unit.text, refDate)) dates.add(resolved.start);
  }
  return dates.size;
}

/**
 * Design C1 + Mem0-style additive temporal intent scoring:
 *   1. Resolve the question's relative/absolute date expressions against `anchorDate`.
 *      If any range resolves (`mode: "range"`, weight `0.5`), list pool units that mention an
 *      absolute date, annotated ISO range, or reference-date-resolved relative date overlapping
 *      any resolved range, ordered by best lexical rank then id.
 *   2. If no range resolves, check `detectTemporalIntent(question)` (e.g. "When did X happen?",
 *      "What date...", "언제..."). When temporal intent is present (`mode: "intent"`, weight `0.25`),
 *      list pool units carrying concrete temporal grounding (absolute dates or session/document
 *      reference dates), ordered by best lexical rank, then distinct date count, then id. Because
 *      RRF is purely additive, dated units get a gentle nudge without hard-filtering out strong
 *      undated semantic matches.
 *   3. Otherwise (`mode: "none"`), return an empty list (identical to today's behaviour).
 */
export function dateChannel(
  question: string,
  anchorDate: string,
  units: readonly PoolUnit[],
  lexicalRankOf: ReadonlyMap<string, number>,
): DateChannel {
  const ranges = resolveRelativeDates(question, anchorDate);
  const temporalIntent = ranges.length > 0 || detectTemporalIntent(question);
  if (ranges.length > 0) {
    const matched = units
      .filter((unit) => ranges.some((range) => unitMentionsDateInRange(unit, range)))
      .sort((a, b) => (lexicalRankOf.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (lexicalRankOf.get(b.id) ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id))
      .map((unit) => unit.id);
    return {
      list: matched.map((id, index) => ({ id, rank: index + 1 })),
      ranges,
      matchedUnitIds: matched,
      mode: "range",
      temporalIntent: true,
      weight: SOTA_FUSION_WEIGHTS.date,
    };
  }
  if (!temporalIntent) {
    return { list: [], ranges, matchedUnitIds: [], mode: "none", temporalIntent: false, weight: 0 };
  }
  const dated = units
    .map((unit) => ({ id: unit.id, dateCount: unitTemporalDateCount(unit) }))
    .filter((entry) => entry.dateCount > 0)
    .sort((a, b) =>
      (lexicalRankOf.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (lexicalRankOf.get(b.id) ?? Number.MAX_SAFE_INTEGER)
      || b.dateCount - a.dateCount
      || a.id.localeCompare(b.id))
    .map((entry) => entry.id);
  return {
    list: dated.map((id, index) => ({ id, rank: index + 1 })),
    ranges,
    matchedUnitIds: dated,
    mode: "intent",
    temporalIntent: true,
    weight: SOTA_FUSION_WEIGHTS.dateIntent,
  };
}

/** Internal measurement diagnostics; present on RetrievalDiagnostics only when a SotaWiringConfig was passed. */
export type SotaDiagnostics = {
  subQuestionCount: number;
  structure2Count: number;
  bridgeRounds: number;
  bridgeStop: string | null;
  bm25Count: number;
  exactCount: number;
  dateCount: number;
  dateMode?: DateChannelMode;
  matchedDateExpressions: string[];
  chunkCount: number;
  claimCount: number;
  entityCount: number;
  mmrDeferredCount: number;
  expandedPoolCount: number;
  /* Anchor-3 dynamic packing diagnostics; present only when `packing` was requested. */
  packingApplied?: boolean;
  packingSelectedCount?: number;
  packingAnchorsSelected?: number;
  packingUsedTokens?: number;
  packingDroppedByTauMin?: number;
  packingDroppedByDuplicate?: number;
  packingDroppedByBudget?: number;
};

/** True when at least one switch is ON. A config with every switch off is the base pipeline: no diagnostics, no extra calls. */
export function sotaActive(config: SotaWiringConfig): boolean {
  const m = resolveMultihopConfig(config.multihop);
  const mmrOn = config.mmr === true || (typeof config.mmr === "object" && config.mmr !== null);
  const packingOn = config.packing === true || (typeof config.packing === "object" && config.packing !== null);
  return config.bm25 === true || config.exact === true || config.dates !== undefined
    || config.chunk === true || config.claim === true || config.entity === true || mmrOn || packingOn
    || m?.decompose === true || m?.bridgeHop === true || m?.graphDepth2 === true;
}

export {
  chunkChannel,
  claimChannel,
  entityChannel,
  expandMultiSignalCandidates,
  fuseMultiSignalChannels,
  selectDiverseMmr,
  SOTA_CHANNEL_CANDIDATE_LIMIT,
  SOTA_MMR_DEFAULT_LAMBDA,
  SOTA_MMR_NEAR_DUPLICATE_THRESHOLD,
  SOTA_RRF_K,
  type MmrCandidate,
  type MmrOptions,
  type MmrSelectionResult,
  type SotaPoolUnit,
};
