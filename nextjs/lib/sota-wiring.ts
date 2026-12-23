import { normalizeBm25Tokens, tokens } from "./lexical-tokens";
import { FIGURE_SHEET_BONUS_FRACTION, figureReferenceTokens, isNumeralDense } from "./figure-reference";
import { namedStatementKinds, STATEMENT_TITLE_BONUS_FRACTION, statementTitleKind } from "./statement-title";
import type { ResolvedSourceOneConfig, SourceOneConfig } from "./lexical-source-one";
import { QUERY_HYGIENE_DEFAULT, type QueryHygieneTiers } from "./query-hygiene";
import { SESSION_CHANNELS_DEFAULT, SESSION_CHANNEL_WEIGHTS, type SessionChannelsTiers } from "./session-channels";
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
import { expandTemporalWindows } from "./temporal-anchor";
import { RERANKER_FUSION_DEFAULT_DEPTH } from "./reranker-fusion";
import type { RankedList } from "./rank-fusion";
import {
  ANCHOR_PACKING_ANCHOR_K,
  ANCHOR_PACKING_DUP_COSINE_THRESHOLD,
  ANCHOR_PACKING_TAU_MIN,
  ANCHOR_PACKING_TOKEN_BUDGET,
} from "./anchor-packing";
import {
  SOTA_PPR_COOCCURRENCE_CAP,
  SOTA_PPR_DAMPING,
  SOTA_PPR_MAX_ENTITY_SEEDS,
  SOTA_PPR_PASSAGE_WEIGHT,
  SOTA_PPR_SYNONYMY_COSINE,
  SOTA_PPR_TOP_K,
} from "./local-ppr";
import {
  SOTA_LINK_EXPANSION_COOCCURRENCE_CAP,
  SOTA_LINK_EXPANSION_DEFAULT_HOPS,
  SOTA_LINK_EXPANSION_HOP_DECAY,
  SOTA_LINK_EXPANSION_MAX_LINKS_PER_NODE,
  SOTA_LINK_EXPANSION_SEMANTIC_THRESHOLD,
  SOTA_LINK_EXPANSION_SEMANTIC_TOP_K,
  SOTA_LINK_EXPANSION_TEMPORAL_SIGMA_HOURS,
} from "./link-expansion";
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
  (`input.sota`). There is deliberately NO default and no env variable that carries a flag or JSON: the
  only deployed way in is the fail-closed runtime gate in sota-rollout.ts (TAVONEL_SOTA_RETRIEVAL_PROFILE
  plus TAVONEL_SOTA_RETRIEVAL_COLLECTIONS, both unset = OFF), which the Ask and Search routes call and which
  hands over a named, constant profile. With the gate unset the routes never set `sota`, so production
  behaviour is the pipeline that ran before this file existed (pinned by retrieval-sota-wiring.test.ts
  against a golden captured at the base commit). Turning anything ON in a deployed environment is a
  separate, founder-gated decision.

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
    ppr         Patch 3a (HippoRAG 2 local PPR): a bipartite passage/entity graph over the structural
                candidate pool with IDF-damped top-5 entity seeds, 0.05 dense passage seeding, and
                damping=0.5 local Personalized PageRank as the `ppr` RRF list at weight 0.5.
                Zero extra DB reads beyond the structure candidates already loaded; falls back to the
                dense ranking when no entity seeds match.
    linkExpansion Patch 3b (Hindsight 1-CTE link expansion): precomputed bounded entity co-occurrence,
                semantic kNN, temporal proximity and causal links expanded from the top contextLimit
                seeds over the same candidate pool as the `linkExpansion` RRF list at weight 0.5.
                The SQL CTE builder in link-expansion.ts is unit-tested only: no link table/migration
                exists yet, so the pipeline uses the equivalent in-memory traversal.

    sourceOne   Source 1 shaping (lexical-source-one.ts), two independent rules, both off unless asked: `frameStrip` drops
                temporal/quantity frame phrases ("how many days", "3 weeks ago") from the Source 1 query; `roleAware`
                re-orders the Source 1 list by user-turn term coverage unless the question asks what the assistant said.
                Re-order only (no second query, no migration); `true` = both. No env variable.

    queryHygiene A1c query hygiene (query-hygiene.ts): Source 1 and sub-question lexical tokens drop stop/frame words
                BEFORE synonym expansion and gain morphology variants (the index is unstemmed). Query-side only, no
                recompile; `true` = QUERY_HYGIENE_DEFAULT, an object overrides single tiers. No env variable.

    sessionChannels Session-level channels (session-channels.ts), pool-local: aggregate = session aggregation RRF channel
                (R2), hop = session-graph hop, an additive score boost on the fused ranking that never demotes a seed
                session (R3), evidence = per-session evidence unit by user-turn idf coverage (R4), depth = session-first
                reader window (R5). `true` = R2 + R3 + R4; an object overrides single tiers and limits (hopBoost 0..1).
                No env variable. Offline replay numbers of the LSA/dense replay do NOT carry over.

  Not here: valid_from / valid_to (design C3/C4). There is no stored validity data, the knowledge-update
  policy is an OPEN decision (design section 7, item 4), and `valid_at` still answers 422.
*/

export type SotaPprConfig = {
  /** Local PPR damping in [0, 1). Default: SOTA_PPR_DAMPING (0.5). */
  damping?: number;
  /** Passage seeding weight for dense similarity. Default: SOTA_PPR_PASSAGE_WEIGHT (0.05). */
  passageWeight?: number;
  /** Channel depth (1..200). Default: SOTA_PPR_TOP_K (50). */
  topK?: number;
  /** Top entity seeds kept after 1/df IDF damping (1..20). Default: 5. */
  maxEntitySeeds?: number;
  /** Entity synonymy cosine threshold in (0, 1]. Default: 0.80. */
  synonymyThreshold?: number;
  /** Per-entity mention edge cap (1..200). Default: 50. */
  cooccurrenceCap?: number;
};

export type SotaLinkExpansionConfig = {
  /** Maximum expansion hops (1..4). Default: 2. */
  maxHops?: number;
  /** Per-hop score decay in (0, 1]. Default: 0.5. */
  hopDecay?: number;
  /** Semantic kNN cosine threshold in [0, 1]. Default: 0.7. */
  semanticThreshold?: number;
  /** Semantic neighbours per fact (1..20). Default: 5. */
  semanticTopK?: number;
  /** Temporal proximity sigma in hours (> 0). Default: 168 (7 days). */
  temporalSigmaHours?: number;
  /** Per-entity co-occurrence link cap (1..200). Default: 50. */
  cooccurrenceCap?: number;
  /** Final strongest-first links per node (1..200). Default: 50. */
  maxLinksPerNode?: number;
};

export type ResolvedSotaPprConfig = Required<SotaPprConfig>;
export type ResolvedSotaLinkExpansionConfig = Required<SotaLinkExpansionConfig>;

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
  /**
   * Share the token budget across the packed units (each over the common cap becomes a verbatim,
   * question-centred window) instead of skipping units that no longer fit. Default: off.
   * See AnchorPackingOptions.windowToBudget.
   */
  windowToBudget?: boolean;
};

/** Opt-in: fuse the first-pass order with the reranker order (policy `rrf1`) ahead of the one-unit-per-session cut. */
export type SotaRerankerFusionConfig = {
  /** First-pass candidates that are reranked and fused (integer 2..200). Default: 30 (the offline study's K). */
  depth?: number;
};

export type ResolvedSotaRerankerFusionConfig = Required<SotaRerankerFusionConfig>;

/** windowToBudget stays absent from the resolved config unless it was set, so resolved configs of existing callers are unchanged. */
export type ResolvedSotaPackingConfig = Required<Omit<SotaPackingConfig, "windowToBudget">> & { windowToBudget?: boolean };

/** Opt-in: pin semantic anchors from distinct sources instead of the plain top-K. */
export type SotaDistinctSourceAnchorsConfig = {
  /** Reranked prefix scanned for distinct-source anchors (integer 1..200). Default: 20. */
  scanDepth?: number;
};

export type ResolvedSotaDistinctSourceAnchorsConfig = Required<SotaDistinctSourceAnchorsConfig>;

/** Default reranked prefix scanned when nominating distinct-source anchors. */
export const SOTA_DISTINCT_SOURCE_ANCHOR_SCAN_DEPTH = 20;

export type SotaMultihopConfig = {
  decompose?: boolean;
  bridgeHop?: boolean;
  graphDepth2?: boolean;
  /** Extra IRCoT rounds, 0..4. Default: multihop-planning DEFAULT_MAX_EXTRA_ROUNDS. */
  maxExtraRounds?: number;
  /** New units one round may add, >= 1. Default: multihop-planning DEFAULT_PER_ROUND_UNIT_BUDGET. */
  perRoundUnitBudget?: number;
};

/** Source 1 shaping switches (lexical-source-one.ts); each defaults to off. */
export type SotaSourceOneConfig = SourceOneConfig;

/** Per-tier overrides on top of QUERY_HYGIENE_DEFAULT (stop + frame + variants). */
export type SotaQueryHygieneConfig = Partial<QueryHygieneTiers>;

/** Per-tier overrides on top of SESSION_CHANNELS_DEFAULT (aggregate + hop + evidence; depth off). */
export type SotaSessionChannelsConfig = Partial<SessionChannelsTiers>;

export type SotaWiringConfig = {
  bm25?: boolean;
  /** Optional cross-unit heading boost within BM25 only. */
  titleMention?: boolean;
  /**
   * Opt-in (default OFF), BM25 channel only: query-title boost plus title-link injection
   * (`linkTitleMentions`). A unit whose leading heading is named in the question is boosted, and the
   * units whose headings the top BM25 anchors mention are promoted. Replaces `titleMention` when both
   * are set. Needs `bm25: true` to have any effect, like `titleMention`.
   */
  titleLink?: boolean;
  exact?: boolean;
  /** `anchorDate` is YYYY-MM-DD: the date the question was asked on (LongMemEval provides it). */
  dates?: {
    anchorDate: string;
    /**
     * Opt-in (default off, so existing measurements are unchanged): also resolve vague/bare-month/
     * holiday/trailing windows and resolve a chunk's relative expressions against a propagated
     * session date (PoolUnit.referenceDate) without counting that date as grounding by itself.
     */
    extended?: boolean;
    /**
     * Opt-in on top of `extended`: also credit a unit whose governing SESSION date falls in the
     * window though its text never states a day (second tier, after explicit mentions, silent
     * when it would admit more than SESSION_TIER_MAX_SHARE of the dated pool). Offline replay
     * found it neutral at 5 sessions and slightly negative at depth 20, hence separate.
     */
    sessionTier?: boolean;
  };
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
  /**
   * Default OFF. Nominate the pinned anchors (MMR `pinnedIds` / packing `anchorIds`) as the first
   * `anchorCount` units from distinct sources found in the top `scanDepth` reranked units. Only the
   * nomination scan is source-capped: MMR and packing still see every eligible unit, repeats included,
   * so same-source alternatives stay available as backfill. Source = the unit's `documentId`.
   */
  distinctSourceAnchors?: boolean | SotaDistinctSourceAnchorsConfig;
  /** Per-channel candidate expansion limit (1..100). Default: SOTA_CHANNEL_CANDIDATE_LIMIT (25). */
  channelLimit?: number;
  /** `true` enables all three multihop channels (decompose, bridgeHop, graphDepth2); `false` disables all. */
  multihop?: boolean | SotaMultihopConfig;
  /** HippoRAG 2-style local PPR channel (d=0.5, passageWeight=0.05, 1/df IDF entity seeds). */
  ppr?: boolean | SotaPprConfig;
  /** Hindsight-style one-CTE link expansion channel (entity co-occurrence, semantic kNN, temporal, causal). */
  linkExpansion?: boolean | SotaLinkExpansionConfig;
  /**
   * Opt-in Source 1 (Postgres FTS) shaping: `frameStrip` removes temporal/quantity frame phrases from the Source 1 query,
   * `roleAware` re-orders the Source 1 list by user-turn term coverage unless the question asks about the assistant's
   * turns. `true` enables both; an object enables each key set to true. Default off.
   */
  sourceOne?: boolean | SotaSourceOneConfig;
  /**
   * A1c opt-in query hygiene for the Postgres FTS lexical source (Source 1) and the sub-question lexical
   * searches: stop/frame words are dropped and morphology variants added BEFORE synonym expansion.
   * Query-side only (no recompile). `true` = QUERY_HYGIENE_DEFAULT; an object overrides single tiers.
   */
  queryHygiene?: boolean | SotaQueryHygieneConfig;
  /**
   * Opt-in session-level channels (R2 aggregation, R3 hop, R4 evidence unit, R5 session-first window), pool-local.
   * `true` = SESSION_CHANNELS_DEFAULT (R2 + R3 + R4); an object overrides single tiers and limits.
   */
  sessionChannels?: boolean | SotaSessionChannelsConfig;
  /**
   * Opt-in (default OFF) final-selection rule: keep only the best-ranked unit of each session (document) in
   * the top-K and fill the remaining slots with skipped same-session units only when fewer distinct sessions
   * exist than slots. It replaces the MMR / plain top-K tail (MMR is not run, as in the measured control); the
   * facet context selection (list/count questions) and Anchor-3 packing keep their own selection and only
   * take this order as their backfill. A multi-session answer then gets a slot per session instead of several
   * neighbouring units of the strongest one. No model and no extra inference. Offline LME-S canary (50 questions,
   * real BGE-M3): All@5 33 -> 37 of 50 (projection 88.5% -> 89.9%, see session-unit-selection.ts); small sample.
   */
  oneUnitPerSession?: boolean;
  /**
   * Opt-in (default OFF), conversational/memory retrieval only; REQUIRES `oneUnitPerSession: true` (the measured
   * policy ends in that cut, and the reranker alone as the final order was worse than none). Policy `rrf1`: only
   * the first `depth` first-pass candidates are sent to the reranker, then the first-pass rank and the reranker
   * rank are reciprocal-rank-fused with equal weight (k = 60); candidates past `depth` follow in first-pass order.
   * It replaces the post-rerank multi-channel RRF (reranker weight 1.5), which is a different, unmeasured policy.
   * Without a working reranker nothing is reordered and a degradation is recorded. Offline LME-S 500 projection
   * (K = 30, all 84 base misses + 100 seeded passes, no paid calls): 446 -> 462 (bge-reranker-base) / 467
   * (MiniLM-L-12, English only) of 500, 453 for the session rule alone; see reranker-fusion.ts. `true` = defaults.
   */
  rerankerFusion?: boolean | SotaRerankerFusionConfig;
};

/** Resolve boolean shorthand or object sourceOne config into explicit switches (null when absent, false, or all switches off). */
export function resolveSourceOneConfig(raw: SotaWiringConfig["sourceOne"]): ResolvedSourceOneConfig | null {
  if (raw === undefined || raw === false) return null;
  const resolved: ResolvedSourceOneConfig = raw === true
    ? { roleAware: true, frameStrip: true }
    : { roleAware: raw.roleAware === true, frameStrip: raw.frameStrip === true };
  return resolved.roleAware || resolved.frameStrip ? resolved : null;
}

/**
 * Resolve boolean shorthand or tier overrides into concrete session-channel tiers. Null when absent, false, or when
 * every tier ends up off (an object that only switches tiers off is the base pipeline).
 */
export function resolveSessionChannelsConfig(raw: SotaWiringConfig["sessionChannels"]): SessionChannelsTiers | null {
  if (raw === undefined || raw === false) return null;
  const tiers: SessionChannelsTiers = raw === true ? { ...SESSION_CHANNELS_DEFAULT } : { ...SESSION_CHANNELS_DEFAULT, ...raw };
  return tiers.aggregate || tiers.hop || tiers.evidence || tiers.depth ? tiers : null;
}

/** Resolve boolean shorthand or tier overrides into concrete query-hygiene tiers (null when absent or false). */
export function resolveQueryHygieneConfig(raw: SotaWiringConfig["queryHygiene"]): QueryHygieneTiers | null {
  if (raw === undefined || raw === false) return null;
  if (raw === true) return { ...QUERY_HYGIENE_DEFAULT };
  return { ...QUERY_HYGIENE_DEFAULT, ...raw };
}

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
    ...(raw.windowToBudget !== undefined ? { windowToBudget: raw.windowToBudget } : {}),
  };
}

/** Resolve boolean shorthand or object reranker-fusion config with defaults applied (null when absent or false). */
export function resolveRerankerFusionConfig(raw: SotaWiringConfig["rerankerFusion"]): ResolvedSotaRerankerFusionConfig | null {
  if (raw === undefined || raw === false) return null;
  const config: SotaRerankerFusionConfig = raw === true ? {} : raw;
  return { depth: config.depth ?? RERANKER_FUSION_DEFAULT_DEPTH };
}

/** Resolve boolean shorthand or object distinct-source-anchor config (null when absent or false). */
export function resolveDistinctSourceAnchorsConfig(raw: SotaWiringConfig["distinctSourceAnchors"]): ResolvedSotaDistinctSourceAnchorsConfig | null {
  if (raw === undefined || raw === false) return null;
  const config: SotaDistinctSourceAnchorsConfig = raw === true ? {} : raw;
  return { scanDepth: config.scanDepth ?? SOTA_DISTINCT_SOURCE_ANCHOR_SCAN_DEPTH };
}

/**
 * First `count` ids, in rank order, whose source has not already supplied an anchor, scanning only the
 * first `scanDepth` entries of `ids`. `eligible` filters inside the window (callers pass their stub
 * filter). A missing source is its own source, so unsourced units are never collapsed together.
 * May return fewer than `count` when the window holds fewer distinct sources.
 */
export function pickDistinctSourceAnchors(
  ids: readonly string[],
  options: { count: number; scanDepth: number; sourceOf: (id: string) => string | undefined; eligible: (id: string) => boolean },
): string[] {
  const seen = new Set<string>();
  const anchors: string[] = [];
  for (const id of ids.slice(0, options.scanDepth)) {
    if (anchors.length >= options.count) break;
    if (!options.eligible(id)) continue;
    const source = options.sourceOf(id) ?? `\u0000unit:${id}`;
    if (seen.has(source)) continue;
    seen.add(source);
    anchors.push(id);
  }
  return anchors;
}

/** Resolve boolean shorthand or object ppr config with defaults applied (null when absent or false). */
export function resolvePprConfig(raw: SotaWiringConfig["ppr"]): ResolvedSotaPprConfig | null {
  if (raw === undefined || raw === false) return null;
  const config: SotaPprConfig = raw === true ? {} : raw;
  return {
    damping: config.damping ?? SOTA_PPR_DAMPING,
    passageWeight: config.passageWeight ?? SOTA_PPR_PASSAGE_WEIGHT,
    topK: config.topK ?? SOTA_PPR_TOP_K,
    maxEntitySeeds: config.maxEntitySeeds ?? SOTA_PPR_MAX_ENTITY_SEEDS,
    synonymyThreshold: config.synonymyThreshold ?? SOTA_PPR_SYNONYMY_COSINE,
    cooccurrenceCap: config.cooccurrenceCap ?? SOTA_PPR_COOCCURRENCE_CAP,
  };
}

/** Resolve boolean shorthand or object link-expansion config with defaults applied (null when absent or false). */
export function resolveLinkExpansionConfig(raw: SotaWiringConfig["linkExpansion"]): ResolvedSotaLinkExpansionConfig | null {
  if (raw === undefined || raw === false) return null;
  const config: SotaLinkExpansionConfig = raw === true ? {} : raw;
  return {
    maxHops: config.maxHops ?? SOTA_LINK_EXPANSION_DEFAULT_HOPS,
    hopDecay: config.hopDecay ?? SOTA_LINK_EXPANSION_HOP_DECAY,
    semanticThreshold: config.semanticThreshold ?? SOTA_LINK_EXPANSION_SEMANTIC_THRESHOLD,
    semanticTopK: config.semanticTopK ?? SOTA_LINK_EXPANSION_SEMANTIC_TOP_K,
    temporalSigmaHours: config.temporalSigmaHours ?? SOTA_LINK_EXPANSION_TEMPORAL_SIGMA_HOURS,
    cooccurrenceCap: config.cooccurrenceCap ?? SOTA_LINK_EXPANSION_COOCCURRENCE_CAP,
    maxLinksPerNode: config.maxLinksPerNode ?? SOTA_LINK_EXPANSION_MAX_LINKS_PER_NODE,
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
  ppr: 0.5,
  linkExpansion: 0.5,
  session: SESSION_CHANNEL_WEIGHTS.session,
  reranker: 1.5,
});

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const KNOWN_KEYS = new Set(["bm25", "titleMention", "titleLink", "exact", "dates", "chunk", "claim", "entity", "mmr", "packing", "distinctSourceAnchors", "channelLimit", "multihop", "ppr", "linkExpansion", "sourceOne", "queryHygiene", "sessionChannels", "oneUnitPerSession", "rerankerFusion"]);
const KNOWN_SOURCE_ONE_KEYS = new Set(["roleAware", "frameStrip"]);
const KNOWN_QUERY_HYGIENE_KEYS = new Set(["stop", "frame", "temporal", "numbers", "risky", "variants"]);
const SESSION_CHANNEL_BOOLEAN_KEYS: readonly string[] = ["aggregate", "hop", "evidence", "depth"];
const SESSION_CHANNEL_INTEGER_BOUNDS: Readonly<Record<string, readonly [number, number]>> = { sessionLimit: [1, 100], hopSeeds: [1, 10], windowSessions: [1, 20] };
const SESSION_CHANNEL_HOP_BOOST_MAX = 1;
const KNOWN_MMR_KEYS = new Set(["lambda", "nearDuplicateThreshold"]);
const KNOWN_PACKING_KEYS = new Set(["tokenBudget", "tauMin", "duplicateCosineThreshold", "anchorCount", "windowToBudget"]);
const KNOWN_DISTINCT_SOURCE_ANCHOR_KEYS = new Set(["scanDepth"]);
const KNOWN_RERANKER_FUSION_KEYS = new Set(["depth"]);
const KNOWN_MULTIHOP_KEYS = new Set(["decompose", "bridgeHop", "graphDepth2", "maxExtraRounds", "perRoundUnitBudget"]);
const KNOWN_PPR_KEYS = new Set(["damping", "passageWeight", "topK", "maxEntitySeeds", "synonymyThreshold", "cooccurrenceCap"]);
const KNOWN_LINK_EXPANSION_KEYS = new Set(["maxHops", "hopDecay", "semanticThreshold", "semanticTopK", "temporalSigmaHours", "cooccurrenceCap", "maxLinksPerNode"]);

/** Fail closed on a malformed measurement config: an unknown key is a typo that would silently measure the wrong arm. */
export function assertSotaWiringConfig(raw: unknown): SotaWiringConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("SotaWiringConfig must be an object");
  const config = raw as Record<string, unknown>;
  for (const key of Object.keys(config)) if (!KNOWN_KEYS.has(key)) throw new Error(`SotaWiringConfig: unknown key ${key}`);
  for (const key of ["bm25", "titleMention", "titleLink", "exact", "chunk", "claim", "entity", "oneUnitPerSession"]) {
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
    if (packing.windowToBudget !== undefined && typeof packing.windowToBudget !== "boolean") {
      throw new Error("SotaWiringConfig.packing.windowToBudget must be a boolean");
    }
  }
  if (config.distinctSourceAnchors !== undefined && typeof config.distinctSourceAnchors !== "boolean") {
    const distinct = config.distinctSourceAnchors as Record<string, unknown> | null;
    if (typeof distinct !== "object" || distinct === null || Array.isArray(distinct)) {
      throw new Error("SotaWiringConfig.distinctSourceAnchors must be a boolean or an object");
    }
    for (const key of Object.keys(distinct)) if (!KNOWN_DISTINCT_SOURCE_ANCHOR_KEYS.has(key)) throw new Error(`SotaWiringConfig.distinctSourceAnchors: unknown key ${key}`);
    if (distinct.scanDepth !== undefined && (typeof distinct.scanDepth !== "number" || !Number.isInteger(distinct.scanDepth) || distinct.scanDepth < 1 || distinct.scanDepth > 200)) {
      throw new Error("SotaWiringConfig.distinctSourceAnchors.scanDepth must be an integer between 1 and 200");
    }
  }
  if (config.rerankerFusion !== undefined && typeof config.rerankerFusion !== "boolean") {
    const fusion = config.rerankerFusion as Record<string, unknown> | null;
    if (typeof fusion !== "object" || fusion === null || Array.isArray(fusion)) {
      throw new Error("SotaWiringConfig.rerankerFusion must be a boolean or an object");
    }
    for (const key of Object.keys(fusion)) if (!KNOWN_RERANKER_FUSION_KEYS.has(key)) throw new Error(`SotaWiringConfig.rerankerFusion: unknown key ${key}`);
    if (fusion.depth !== undefined && (typeof fusion.depth !== "number" || !Number.isInteger(fusion.depth) || fusion.depth < 2 || fusion.depth > 200)) {
      throw new Error("SotaWiringConfig.rerankerFusion.depth must be an integer between 2 and 200");
    }
  }
  // Fail closed: `rrf1` was only ever measured as "fuse, then one unit per session". Fusion without the cut is a different, unmeasured arm.
  if (config.rerankerFusion !== undefined && config.rerankerFusion !== false && config.oneUnitPerSession !== true) {
    throw new Error("SotaWiringConfig.rerankerFusion requires oneUnitPerSession: true");
  }
  if (config.dates !== undefined) {
    const anchor = (config.dates as { anchorDate?: unknown } | null)?.anchorDate;
    if (typeof anchor !== "string" || !ISO_DAY.test(anchor)) throw new Error("SotaWiringConfig.dates.anchorDate must be YYYY-MM-DD");
    resolveRelativeDates("", anchor); // throws on an impossible calendar day (2023-02-30), never defaults to today
    for (const key of ["extended", "sessionTier"] as const) {
      const flag = (config.dates as Record<string, unknown>)[key];
      if (flag !== undefined && typeof flag !== "boolean") throw new Error(`SotaWiringConfig.dates.${key} must be a boolean`);
    }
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
  if (config.ppr !== undefined && typeof config.ppr !== "boolean") {
    const ppr = config.ppr as Record<string, unknown> | null;
    if (typeof ppr !== "object" || ppr === null || Array.isArray(ppr)) throw new Error("SotaWiringConfig.ppr must be a boolean or an object");
    for (const key of Object.keys(ppr)) if (!KNOWN_PPR_KEYS.has(key)) throw new Error(`SotaWiringConfig.ppr: unknown key ${key}`);
    if (ppr.damping !== undefined && (typeof ppr.damping !== "number" || !Number.isFinite(ppr.damping) || ppr.damping < 0 || ppr.damping >= 1)) {
      throw new Error("SotaWiringConfig.ppr.damping must be a finite number in [0, 1)");
    }
    if (ppr.passageWeight !== undefined && (typeof ppr.passageWeight !== "number" || !Number.isFinite(ppr.passageWeight) || ppr.passageWeight < 0)) {
      throw new Error("SotaWiringConfig.ppr.passageWeight must be a finite non-negative number");
    }
    if (ppr.topK !== undefined && (typeof ppr.topK !== "number" || !Number.isInteger(ppr.topK) || ppr.topK < 1 || ppr.topK > 200)) {
      throw new Error("SotaWiringConfig.ppr.topK must be an integer between 1 and 200");
    }
    if (ppr.maxEntitySeeds !== undefined && (typeof ppr.maxEntitySeeds !== "number" || !Number.isInteger(ppr.maxEntitySeeds) || ppr.maxEntitySeeds < 1 || ppr.maxEntitySeeds > 20)) {
      throw new Error("SotaWiringConfig.ppr.maxEntitySeeds must be an integer between 1 and 20");
    }
    if (ppr.synonymyThreshold !== undefined && (typeof ppr.synonymyThreshold !== "number" || !Number.isFinite(ppr.synonymyThreshold) || ppr.synonymyThreshold <= 0 || ppr.synonymyThreshold > 1)) {
      throw new Error("SotaWiringConfig.ppr.synonymyThreshold must be a finite number in (0, 1]");
    }
    if (ppr.cooccurrenceCap !== undefined && (typeof ppr.cooccurrenceCap !== "number" || !Number.isInteger(ppr.cooccurrenceCap) || ppr.cooccurrenceCap < 1 || ppr.cooccurrenceCap > 200)) {
      throw new Error("SotaWiringConfig.ppr.cooccurrenceCap must be an integer between 1 and 200");
    }
  }
  if (config.linkExpansion !== undefined && typeof config.linkExpansion !== "boolean") {
    const link = config.linkExpansion as Record<string, unknown> | null;
    if (typeof link !== "object" || link === null || Array.isArray(link)) throw new Error("SotaWiringConfig.linkExpansion must be a boolean or an object");
    for (const key of Object.keys(link)) if (!KNOWN_LINK_EXPANSION_KEYS.has(key)) throw new Error(`SotaWiringConfig.linkExpansion: unknown key ${key}`);
    if (link.maxHops !== undefined && (typeof link.maxHops !== "number" || !Number.isInteger(link.maxHops) || link.maxHops < 1 || link.maxHops > 4)) {
      throw new Error("SotaWiringConfig.linkExpansion.maxHops must be an integer between 1 and 4");
    }
    if (link.hopDecay !== undefined && (typeof link.hopDecay !== "number" || !Number.isFinite(link.hopDecay) || link.hopDecay <= 0 || link.hopDecay > 1)) {
      throw new Error("SotaWiringConfig.linkExpansion.hopDecay must be a finite number in (0, 1]");
    }
    if (link.semanticThreshold !== undefined && (typeof link.semanticThreshold !== "number" || !Number.isFinite(link.semanticThreshold) || link.semanticThreshold < 0 || link.semanticThreshold > 1)) {
      throw new Error("SotaWiringConfig.linkExpansion.semanticThreshold must be a finite number in [0, 1]");
    }
    if (link.semanticTopK !== undefined && (typeof link.semanticTopK !== "number" || !Number.isInteger(link.semanticTopK) || link.semanticTopK < 1 || link.semanticTopK > 20)) {
      throw new Error("SotaWiringConfig.linkExpansion.semanticTopK must be an integer between 1 and 20");
    }
    if (link.temporalSigmaHours !== undefined && (typeof link.temporalSigmaHours !== "number" || !Number.isFinite(link.temporalSigmaHours) || link.temporalSigmaHours <= 0)) {
      throw new Error("SotaWiringConfig.linkExpansion.temporalSigmaHours must be a finite positive number");
    }
    if (link.cooccurrenceCap !== undefined && (typeof link.cooccurrenceCap !== "number" || !Number.isInteger(link.cooccurrenceCap) || link.cooccurrenceCap < 1 || link.cooccurrenceCap > 200)) {
      throw new Error("SotaWiringConfig.linkExpansion.cooccurrenceCap must be an integer between 1 and 200");
    }
    if (link.maxLinksPerNode !== undefined && (typeof link.maxLinksPerNode !== "number" || !Number.isInteger(link.maxLinksPerNode) || link.maxLinksPerNode < 1 || link.maxLinksPerNode > 200)) {
      throw new Error("SotaWiringConfig.linkExpansion.maxLinksPerNode must be an integer between 1 and 200");
    }
  }
  if (config.sourceOne !== undefined && typeof config.sourceOne !== "boolean") {
    const sourceOne = config.sourceOne as Record<string, unknown> | null;
    if (typeof sourceOne !== "object" || sourceOne === null || Array.isArray(sourceOne)) throw new Error("SotaWiringConfig.sourceOne must be a boolean or an object");
    for (const key of Object.keys(sourceOne)) {
      if (!KNOWN_SOURCE_ONE_KEYS.has(key)) throw new Error(`SotaWiringConfig.sourceOne: unknown key ${key}`);
      if (sourceOne[key] !== undefined && typeof sourceOne[key] !== "boolean") throw new Error(`SotaWiringConfig.sourceOne.${key} must be a boolean`);
    }
  }
  if (config.queryHygiene !== undefined && typeof config.queryHygiene !== "boolean") {
    const hygiene = config.queryHygiene as Record<string, unknown> | null;
    if (typeof hygiene !== "object" || hygiene === null || Array.isArray(hygiene)) throw new Error("SotaWiringConfig.queryHygiene must be a boolean or an object");
    for (const key of Object.keys(hygiene)) {
      if (!KNOWN_QUERY_HYGIENE_KEYS.has(key)) throw new Error(`SotaWiringConfig.queryHygiene: unknown key ${key}`);
      if (hygiene[key] !== undefined && typeof hygiene[key] !== "boolean") throw new Error(`SotaWiringConfig.queryHygiene.${key} must be a boolean`);
    }
  }
  if (config.sessionChannels !== undefined && typeof config.sessionChannels !== "boolean") {
    const session = config.sessionChannels as Record<string, unknown> | null;
    if (typeof session !== "object" || session === null || Array.isArray(session)) throw new Error("SotaWiringConfig.sessionChannels must be a boolean or an object");
    for (const key of Object.keys(session)) {
      const bounds = SESSION_CHANNEL_INTEGER_BOUNDS[key];
      const isBooleanKey = SESSION_CHANNEL_BOOLEAN_KEYS.includes(key);
      if (!isBooleanKey && bounds === undefined && key !== "hopBoost") throw new Error(`SotaWiringConfig.sessionChannels: unknown key ${key}`);
      const value = session[key];
      if (value === undefined) continue;
      if (isBooleanKey && typeof value !== "boolean") throw new Error(`SotaWiringConfig.sessionChannels.${key} must be a boolean`);
      if (key === "hopBoost" && !(typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= SESSION_CHANNEL_HOP_BOOST_MAX)) {
        throw new Error(`SotaWiringConfig.sessionChannels.hopBoost must be a number between 0 and ${SESSION_CHANNEL_HOP_BOOST_MAX}`);
      }
      if (bounds && !(typeof value === "number" && Number.isInteger(value) && value >= bounds[0] && value <= bounds[1])) {
        throw new Error(`SotaWiringConfig.sessionChannels.${key} must be an integer between ${bounds[0]} and ${bounds[1]}`);
      }
    }
  }
  return config as SotaWiringConfig;
}

/** True when any switch asks for a list that needs the hydrated pool text. */
export function sotaNeedsPool(config: SotaWiringConfig): boolean {
  const m = resolveMultihopConfig(config.multihop);
  const session = resolveSessionChannelsConfig(config.sessionChannels);
  return config.bm25 === true || config.exact === true || config.dates !== undefined
    || config.chunk === true || config.claim === true || config.entity === true
    || m?.bridgeHop === true
    || config.ppr === true || (typeof config.ppr === "object" && config.ppr !== null)
    || config.linkExpansion === true || (typeof config.linkExpansion === "object" && config.linkExpansion !== null)
    || resolveSourceOneConfig(config.sourceOne)?.roleAware === true
    || session?.aggregate === true || session?.hop === true;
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
export function bm25List(
  queryTokens: readonly string[],
  units: readonly PoolUnit[],
  titleMention = false,
  titleLink?: { question: string },
  /**
   * When set, figure labels in this question ("FIG. 1") become matchable `fig<id>` terms and numeral-dense drawing
   * sheets that carry the label tie the best match (figure-reference.ts). Omitted: scoring is unchanged.
   */
  figureQuestion?: string,
  /**
   * The question's statement-heading tokens. When they name a statement, units headed by its title get a bonus
   * (statement-title.ts). Omitted or empty: scoring is unchanged.
   */
  statementTokens: readonly string[] = [],
): RankedList {
  const normalizedQuery = normalizeBm25Tokens(queryTokens);
  const fallbackMode = normalizedQuery.length === 0;
  const figureTerms = figureQuestion ? figureReferenceTokens(figureQuestion) : [];
  const terms = [...new Set([...(fallbackMode ? queryTokens : normalizedQuery), ...figureTerms])];
  if (terms.length === 0 || units.length === 0) return [];
  const figureTermSet = new Set(figureTerms);
  const docs = units.map((unit) => {
    const counts = new Map<string, number>();
    let length = 0;
    const unitTokens = fallbackMode ? tokens(unit.text) : normalizeBm25Tokens(tokens(unit.text));
    for (const token of unitTokens) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
      length += 1;
    }
    let carriesFigure = false;
    if (figureTerms.length > 0) {
      const dense = isNumeralDense(unitTokens);
      for (const token of figureReferenceTokens(unit.text)) {
        counts.set(token, (counts.get(token) ?? 0) + 1);
        length += 1;
        if (dense && figureTermSet.has(token)) carriesFigure = true;
      }
    }
    return { id: unit.id, counts, length, carriesFigure };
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
    return { id: doc.id, score, carriesFigure: doc.carriesFigure };
  }).filter((entry) => entry.score > 0);
  const statementKinds = namedStatementKinds(statementTokens);
  if (figureTerms.length > 0 || statementKinds.length > 0) {
    // Taken before either bonus is added, so the two never compound.
    const best = scored.reduce((max, entry) => Math.max(max, entry.score), 0);
    const textById = new Map(statementKinds.length > 0 ? units.map((unit) => [unit.id, unit.text]) : []);
    for (const entry of scored) {
      if (entry.carriesFigure) entry.score += FIGURE_SHEET_BONUS_FRACTION * best;
      if (statementKinds.length === 0) continue;
      const kind = statementTitleKind(textById.get(entry.id)!);
      if (kind !== null && statementKinds.includes(kind)) entry.score += STATEMENT_TITLE_BONUS_FRACTION * best;
    }
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  // titleLink supersedes titleMention: it is the same idea with additive promotion, so the two never stack.
  const ordered = titleLink ? linkTitleMentions(scored, units, titleLink.question)
    : titleMention ? boostTitleMentions(scored, units) : scored;
  return ordered.map((entry, index) => ({ id: entry.id, rank: index + 1 }));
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

function unitMentionsDateInRange(unit: PoolUnit, range: DateRange, extended = false): boolean {
  if (textMentionsDateInRange(unit.text, range)) return true;
  const refDate = unit.referenceDate ?? extractReferenceDate(unit.text);
  if (!refDate) return false;
  if (resolveRelativeDates(unit.text, refDate).some((resolved) => dateRangesOverlap(resolved, range))) return true;
  return extended && expandTemporalWindows(unit.text, refDate).some((resolved) => dateRangesOverlap(resolved, range));
}

function unitSessionDateInRange(unit: PoolUnit, range: DateRange): boolean {
  const refDate = unit.referenceDate ?? extractReferenceDate(unit.text);
  return refDate !== null && refDate !== undefined && refDate >= range.start && refDate < range.endExclusive;
}

function unitTemporalDateCount(unit: PoolUnit, extended = false): number {
  const dates = new Set(extractAbsoluteDates(unit.text));
  const refDate = unit.referenceDate ?? extractReferenceDate(unit.text);
  if (refDate) {
    // A date handed in from the document (propagated to every chunk of a session) resolves the
    // chunk's relative expressions, but is not grounding in itself: counting it would mark every
    // chunk of a dated document as "dated" and turn intent mode into an echo of the lexical order.
    if (!extended || unit.referenceDate === undefined) dates.add(refDate);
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
/** Largest share of the dated pool the session-date tier may admit before it is treated as uninformative. */
export const SESSION_TIER_MAX_SHARE = 0.35;

export function dateChannel(
  question: string,
  anchorDate: string,
  units: readonly PoolUnit[],
  lexicalRankOf: ReadonlyMap<string, number>,
  options?: { extended?: boolean; sessionTier?: boolean; maxSessionTierShare?: number },
): DateChannel {
  const extended = options?.extended === true;
  const maxSessionTierShare = options?.maxSessionTierShare ?? SESSION_TIER_MAX_SHARE;
  const ranges: DateRange[] = resolveRelativeDates(question, anchorDate);
  if (extended) ranges.push(...expandTemporalWindows(question, anchorDate));
  const temporalIntent = ranges.length > 0 || detectTemporalIntent(question);
  if (ranges.length > 0) {
    const lexicalOrder = (a: PoolUnit, b: PoolUnit) =>
      (lexicalRankOf.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (lexicalRankOf.get(b.id) ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id);
    const explicit = units
      .filter((unit) => ranges.some((range) => unitMentionsDateInRange(unit, range, extended)))
      .sort(lexicalOrder);
    // Tier two (extended only): the unit's governing session date is inside the window although
    // nothing in its text names a day. Weaker evidence, so it ranks after every explicit mention.
    const explicitIds = new Set(explicit.map((unit) => unit.id));
    let bySession: PoolUnit[] = [];
    if (extended && options?.sessionTier === true) {
      const dated = units.filter((unit) => (unit.referenceDate ?? extractReferenceDate(unit.text)) != null);
      const inWindow = dated.filter((unit) => !explicitIds.has(unit.id) && ranges.some((range) => unitSessionDateInRange(unit, range)));
      // A window that admits most of the dated pool carries no information (a month-wide or
      // trailing window over a haystack that spans a few months): ranking it would only echo the
      // lexical order, so the tier stays silent unless it is selective.
      if (dated.length > 0 && inWindow.length / dated.length <= maxSessionTierShare) bySession = inWindow.sort(lexicalOrder);
    }
    const matched = [...explicit, ...bySession].map((unit) => unit.id);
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
    .map((unit) => ({ id: unit.id, dateCount: unitTemporalDateCount(unit, extended) }))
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
  /** Which input anchored the date channel; disagreement = both parsed and named different days. */
  dateAnchorSource?: "questionDate" | "configured" | "none";
  dateAnchorDisagreement?: boolean;
  matchedDateExpressions: string[];
  chunkCount: number;
  claimCount: number;
  entityCount: number;
  pprCount: number;
  /** PPR graph/edge diagnostics (integers only; never entity keys or term text). */
  pprEdgeCount: number;
  pprMentionEdgeCount: number;
  pprSynonymyEdgeCount: number;
  pprMatchedEntityCount: number;
  pprEntitySeedCount: number;
  pprDenseFallback: boolean;
  linkExpansionCount: number;
  /** Link-expansion link diagnostics (integers only; never link endpoints or fact text). */
  linkExpansionLinkCount: number;
  linkExpansionFactCount: number;
  linkExpansionCooccurrenceCount: number;
  linkExpansionSemanticCount: number;
  linkExpansionTemporalCount: number;
  linkExpansionCausalCount: number;
  mmrDeferredCount: number;
  /* Present only when `oneUnitPerSession` was requested: same-session duplicates used only to fill slots (0 = pure one-per-session). */
  oneUnitPerSessionBackfilled?: number;
  /* Present only when `rerankerFusion` was requested: true when the reranker ran and `rrf1` reordered the first-pass head, false when it was skipped (no or failed reranker). */
  rerankerFusionApplied?: boolean;
  /* Present only when `rerankerFusion` was requested: how many first-pass candidates were sent to the reranker and fused. */
  rerankerFusionDepth?: number;
  expandedPoolCount: number;
  /* Source 1 shaping diagnostics; present only when `sourceOne` was requested (integers/booleans, never text). */
  sourceOneFrameStripped?: boolean;
  sourceOneRoleReordered?: number;
  /* Anchor-3 dynamic packing diagnostics; present only when `packing` was requested. */
  packingApplied?: boolean;
  packingSelectedCount?: number;
  packingAnchorsSelected?: number;
  packingUsedTokens?: number;
  packingDroppedByTauMin?: number;
  packingDroppedByDuplicate?: number;
  packingDroppedByBudget?: number;
  /* Session-channel diagnostics (integers only); present only when `sessionChannels` was requested. */
  sessionAggregateCount?: number;
  sessionMatchedCount?: number;
  sessionHopCount?: number;
  sessionHopSeedCount?: number;
  sessionEvidenceSwaps?: number;
  sessionWindowSessions?: number;
  /** Units cut to a budget window (packing.windowToBudget); present only when that rule is on. */
  packingWindowedCount?: number;
};

/** True when at least one switch is ON. A config with every switch off is the base pipeline: no diagnostics, no extra calls. */
export function sotaActive(config: SotaWiringConfig): boolean {
  const m = resolveMultihopConfig(config.multihop);
  const mmrOn = config.mmr === true || (typeof config.mmr === "object" && config.mmr !== null);
  const packingOn = config.packing === true || (typeof config.packing === "object" && config.packing !== null);
  const pprOn = config.ppr === true || (typeof config.ppr === "object" && config.ppr !== null);
  const linkExpansionOn = config.linkExpansion === true || (typeof config.linkExpansion === "object" && config.linkExpansion !== null);
  return config.bm25 === true || config.exact === true || config.dates !== undefined
    || config.chunk === true || config.claim === true || config.entity === true || mmrOn || packingOn || pprOn || linkExpansionOn
    || config.oneUnitPerSession === true
    || resolveSourceOneConfig(config.sourceOne) !== null
    || resolveQueryHygieneConfig(config.queryHygiene) !== null
    || resolveSessionChannelsConfig(config.sessionChannels) !== null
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

// Freeze anchors before promotions. Multi-section chunks have no unambiguous title.
export function boostTitleMentions(
  ranked: readonly { id: string; score: number }[],
  units: readonly PoolUnit[],
) {
  const text = new Map(units.map(unit => [unit.id, unit.text]));
  const window = ranked.slice(0, 30).map(entry => {
    const raw = text.get(entry.id)?.trim() ?? "";
    const heading = /^#{1,6}[ \t]+(.+)/.exec(raw);
    const body = raw.slice(heading?.[0].length ?? 0).toLowerCase();
    const ambiguous = /^#{1,6}[ \t]+/m.test(body);
    return {
      entry,
      title: ambiguous ? "" : heading?.[1]?.trim().toLowerCase() ?? "",
      body: ambiguous ? "" : body,
    };
  });
  const anchors = window.slice(0, 3);
  return window.map(({ entry, title }) => {
    const mentioned = [...title].length >= 4 && anchors.some(anchor =>
      anchor.entry.id !== entry.id && anchor.title !== title && anchor.body.includes(title)
    );
    return mentioned ? { ...entry, score: entry.score * 1.5 } : entry;
  }).sort((a, b) => b.score - a.score).concat(ranked.slice(30));
}

// ---- Title-link injection (opt-in `titleLink`) -------------------------------------------------------
// Offline replay on closed HotpotQA/2Wiki distractor pools (internal research, not an open-domain
// number): a unit's leading heading is its title; a question that names a title pulls that unit up,
// and the units the top anchors name are promoted additively so a low-ranked bridge document can
// reach the top 5 (a multiplicative boost cannot).
export const TITLE_LINK_ANCHOR_COUNT = 3;
/** Promotion added to a linked unit, as a fraction of the best anchor score that names it. */
export const TITLE_LINK_ADD_FRACTION = 0.75;
export const TITLE_LINK_QUERY_MULTIPLIER = 2;
export const TITLE_LINK_MIN_TITLE_CHARS = 4;
const TITLE_LINK_MAX_TITLE_TOKENS = 16;
/**
 * One-word titles that occur in more than this share of the pool ("Revenue", "Overview") are generic
 * section names, not entities, and never link. The floor keeps small pools from disabling every
 * one-word title. (Not exercised by the replay corpora, where it was neutral: a real-corpus guard.)
 */
const TITLE_LINK_COMMON_TOKEN_SHARE = 0.02;
const TITLE_LINK_COMMON_TOKEN_FLOOR = 5;

function splitTitledUnit(text: string): { heading: string | null; body: string } {
  const raw = text.trim();
  const heading = /^#{1,6}[ \t]+(.+)/.exec(raw);
  const body = raw.slice(heading?.[0].length ?? 0);
  // A multi-section chunk has no unambiguous title and offers no links (same rule as boostTitleMentions).
  if (/^#{1,6}[ \t]+/m.test(body)) return { heading: null, body: "" };
  return { heading: heading?.[1] ?? null, body };
}

/** NFKC + lowercase + trailing "(film)"-style suffix dropped, then word tokens: "Polish-Russian War (film)" -> polish russian war. */
function normalizedTitleTokens(heading: string): string[] {
  return exactTokens(heading.normalize("NFKC").replace(/\s*\([^)]*\)\s*$/u, ""));
}

type TitleIndex = {
  byKey: Map<string, string[]>;
  keyById: Map<string, string>;
  firstTokens: Set<string>;
  maxTokens: number;
};

function buildTitleIndex(units: readonly PoolUnit[]): TitleIndex {
  const titles: { id: string; tokens: string[] }[] = [];
  for (const unit of units) {
    const { heading } = splitTitledUnit(unit.text);
    if (heading === null) continue;
    const titleTokens = normalizedTitleTokens(heading);
    if (titleTokens.length === 0 || titleTokens.length > TITLE_LINK_MAX_TITLE_TOKENS) continue;
    if ([...titleTokens.join(" ")].length < TITLE_LINK_MIN_TITLE_CHARS) continue;
    titles.push({ id: unit.id, tokens: titleTokens });
  }
  const oneWord = new Set(titles.filter((title) => title.tokens.length === 1).map((title) => title.tokens[0]!));
  const documentFrequency = new Map<string, number>();
  if (oneWord.size > 0) {
    for (const unit of units) {
      for (const token of new Set(exactTokens(unit.text))) {
        if (oneWord.has(token)) documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
      }
    }
  }
  const commonLimit = Math.max(TITLE_LINK_COMMON_TOKEN_FLOOR, Math.ceil(units.length * TITLE_LINK_COMMON_TOKEN_SHARE));
  const index: TitleIndex = { byKey: new Map(), keyById: new Map(), firstTokens: new Set(), maxTokens: 0 };
  for (const title of titles) {
    if (title.tokens.length === 1 && (documentFrequency.get(title.tokens[0]!) ?? 0) > commonLimit) continue;
    const key = title.tokens.join(" ");
    const ids = index.byKey.get(key);
    if (ids) ids.push(title.id); else index.byKey.set(key, [title.id]);
    index.keyById.set(title.id, key);
    index.firstTokens.add(title.tokens[0]!);
    index.maxTokens = Math.max(index.maxTokens, title.tokens.length);
  }
  return index;
}

/** Ids of indexed units whose title occurs in `text` as a whole-word token run (never a substring). */
function titlesMentioned(text: string, index: TitleIndex): Set<string> {
  const found = new Set<string>();
  if (index.byKey.size === 0) return found;
  const words = exactTokens(text);
  for (let start = 0; start < words.length; start += 1) {
    if (!index.firstTokens.has(words[start]!)) continue;
    const longest = Math.min(index.maxTokens, words.length - start);
    for (let length = 1; length <= longest; length += 1) {
      const ids = index.byKey.get(words.slice(start, start + length).join(" "));
      if (ids) for (const id of ids) found.add(id);
    }
  }
  return found;
}

/**
 * Query-title boost + title-link injection over a BM25 ranking (score > 0 units only; a unit that
 * scored 0 is never added). 1) a unit whose title the question names scores x2; 2) the top three
 * after that are frozen as anchors; 3) every other unit an anchor's body names gets
 * `+0.75 x` the best score among the anchors naming it. A unit never links itself or a unit with the
 * same normalized title. Single hop on purpose (depth-2 re-anchoring measured no gain).
 */
export function linkTitleMentions(
  ranked: readonly { id: string; score: number }[],
  units: readonly PoolUnit[],
  question: string,
) {
  const order = (a: { id: string; score: number }, b: { id: string; score: number }) =>
    b.score - a.score || a.id.localeCompare(b.id);
  if (ranked.length === 0) return [];
  const index = buildTitleIndex(units);
  if (index.byKey.size === 0) return ranked.map((entry) => ({ ...entry })).sort(order);
  const rankedIds = new Set(ranked.map((entry) => entry.id));
  const named = titlesMentioned(question.normalize("NFKC"), index);
  const boosted = ranked
    .map((entry) => (named.has(entry.id) ? { ...entry, score: entry.score * TITLE_LINK_QUERY_MULTIPLIER } : { ...entry }))
    .sort(order);
  const textById = new Map(units.map((unit) => [unit.id, unit.text]));
  const linked = new Map<string, number>();
  for (const anchor of boosted.slice(0, TITLE_LINK_ANCHOR_COUNT)) {
    const body = splitTitledUnit(textById.get(anchor.id) ?? "").body;
    const anchorKey = index.keyById.get(anchor.id);
    for (const id of titlesMentioned(body, index)) {
      if (id === anchor.id || !rankedIds.has(id)) continue;
      if (anchorKey !== undefined && index.keyById.get(id) === anchorKey) continue;
      linked.set(id, Math.max(linked.get(id) ?? 0, anchor.score));
    }
  }
  return boosted
    .map((entry) => (linked.has(entry.id) ? { ...entry, score: entry.score + TITLE_LINK_ADD_FRACTION * linked.get(entry.id)! } : entry))
    .sort(order);
}
