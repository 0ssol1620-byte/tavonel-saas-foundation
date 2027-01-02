import { buildContextPacket, type ContextPacket, type RankedRetrievalUnit } from "./context-packet";
import type { EmbedderAdapter } from "./embedder-adapter";
import { stripMetricFallback } from "./query-conditional-clause";
import { expandedTokens, tokens } from "./lexical-tokens";
import { frameStrippedQueryTokens, roleAwareReorder, stripTemporalQuantityFrames } from "./lexical-source-one";
import { lexicalQueryTokens } from "./query-hygiene";
import { entityTerms, entityTier, questionTerms } from "./ask-evidence-window";
import { reciprocalRankFusion, toRankedList, type FusionInput } from "./rank-fusion";
import {
  expandQuery, FACET_CANDIDATE_LIMIT, FACET_FUSION_WEIGHT,
} from "./query-expansion";
import {
  expandFinancialConcepts, FINANCIAL_CONCEPT_CANDIDATE_LIMIT, FINANCIAL_CONCEPT_FUSION_WEIGHT,
} from "./financial-concept-expansion";
import { selectContextUnits } from "./context-selection";
import { rerankWithFallback, type RerankerAdapter } from "./reranker-adapter";
import { candidateIdentityKey } from "./adaptive-router";
import { createRetrievalModelAttemptLifecycle } from "./model-attempt-receipt";
import type { AdaptiveRouterControlPlaneLineage, ProductionRetrievalRuntime } from "./retrieval-runtime-config";
import { checkUserTurnCompanion, type RetrievalProfile } from "./retrieval-profile";
import {
  createIrcotState, decomposeQuestion, extractNamedTerms, planSecondHop, propagateEntityPassagePpr, recordRound,
  type FirstHopUnit,
} from "./multihop-planning";
import {
  assertSotaWiringConfig, bm25List, chunkChannel, claimChannel, dateChannel, entityChannel, exactList,
  expandMultiSignalCandidates, extractExactTerms, fuseMultiSignalChannels, pickDistinctSourceAnchors,
  resolveDistinctSourceAnchorsConfig, resolveLinkExpansionConfig, resolveMultihopConfig, resolvePackingConfig, resolvePprConfig,
  resolveQueryHygieneConfig, resolveRerankerFusionConfig, resolveSessionChannelsConfig, resolveSourceOneConfig, selectDiverseMmr,
  SOTA_CHANNEL_CANDIDATE_LIMIT, SOTA_FUSION_WEIGHTS, SOTA_RRF_K, sotaActive, sotaNeedsPool,
  type SotaDiagnostics, type SotaPoolUnit, type SotaWiringConfig,
} from "./sota-wiring";
import { anchorPackingTokenCost, selectAnchorPacked, windowTextToTokens } from "./anchor-packing";
import {
  applySessionHopBoost, composeSessionFirstWindow, questionAsksAboutAssistant, repickEvidenceUnits, sessionAggregateList, sessionHopSimilarity, sessionKeyOf,
} from "./session-channels";
import { pickAspectWinners } from "./aspect-winners";
import { compactUnitForBudget } from "./unit-compaction";
import { normalizeMarkdownTablesForReader } from "./table-normalization";
import { collectListContinuationText, isListLeadInFragment } from "./section-continuation";
import { preferSubstantiveReaderCandidates } from "./reader-context-stubs";
import {
  locomoSessionNumbersFromTurnLabels, locomoTurnLabels, recoverLeadingTurnSpeaker, recoverSessionHeading,
  startsWithLocomoTurnLabel,
} from "./locomo-chunk-context";
import { SOTA_SEMANTIC_ANCHOR_K } from "./sota-fusion";
import { selectOneUnitPerSession } from "./session-unit-selection";
import { fuseRerankerRrf1 } from "./reranker-fusion";
import { buildLocalPprChannel, runC1LocalPprDetailed } from "./local-ppr";
import { buildExpansionLinks, expandLinksOneCte, linkExpansionFactsFromUnits } from "./link-expansion";
import {
  findLatestCompletedRun,
  loadRetrievalEmbeddings,
  loadSectionChunksForDocument,
  loadSectionChunksOnPage,
  loadStructureCandidates,
  loadUnitDocumentIds,
  loadUnitsByIds,
  runDenseSearch,
  runLexicalSearch,
  type RetrievalStoreFailure,
  type StoredSectionChunk,
  type StoredUnitRow,
} from "./retrieval-store";
import {
  extractLastReferenceDate,
  extractSessionReferences,
  hasUnannotatedRelativeDateExpression,
  normalizeTemporalTextWithReferenceDates,
} from "./relative-date";
import { rankByStructuralOverlap, type StructureCandidate } from "./structure-search";
import {
  applyTemporalBoost, buildRerankText, orderForReader, parseQueryTimeRange,
} from "./temporal-rerank";
import { resolveTemporalAnchor } from "./temporal-anchor";
import { applyWorldGate, type WorldGateRejection } from "./world-gate";
import { checkConnectorSourceAccess } from "./connector-source-access";
import { derivedCustomerDataRefusal, type DerivedDataRefusal } from "./derived-data-admission";
import { projectionAdmits, type ProjectionDecision } from "./member-projection";
import type { AdaptiveRouterDecision } from "./adaptive-router";
import {
  contentAddressedRetrievalProfileIdentity,
  sameRetrievalProfileIdentity,
} from "./retrieval-profile-identity";

// The Retrieval Compiler runtime: the single orchestrator that turns a question into a
// ContextPacket by composing the stages Waves 1-2 built as isolated, individually tested
// modules. Before this file existed, every one of those modules was reachable only from its
// own unit test -- the product's /ask path still ran the excerpt-concatenation fallback in
// grounded-ask.ts, so "lexical + dense + structure -> RRF -> rerank -> World Gate" was a
// design that passed tests, not a pipeline that ran.
//
// Composition order, and why each stage is where it is:
//
//   question
//     -> expandedTokens          (the SAME tokenizer that produced each unit's search_tokens)
//     -> lexical | dense | structure   (three independent sources, run concurrently)
//     -> RRF                     (rank-only fusion; native scores never mix)
//     -> reranker                (date-prefixed; bounded temporal boost when units carry valid time)
//     -> World Gate              (eligibility, not similarity -- the last word)
//     -> chronological packing   (reader order oldest -> newest; no-op without valid time)
//     -> ContextPacket           (the one runtime contract for Web/API/MCP/CLI)
//
// The World Gate runs AFTER reranking, deliberately. Gating first would be cheaper, but the
// gate's rejections are the audit trail for why a plausible-looking unit did not answer the
// question, and that trail is only meaningful for units that actually ranked well enough to
// have been used. Ranking decides what is relevant; the gate decides what is allowed. They
// are different questions and this is the order the audit's §18 specifies.
//
// Degradation policy, inherited from rerankWithFallback: a PROVIDER being unavailable
// degrades the result and says so in `degradations`; a SECURITY or INTEGRITY failure (tenant
// mismatch, profile incompatibility, no active world) fails closed. Those are not the same
// class of problem and are never collapsed into one.

export type RetrievalPipelineFailure =
  | RetrievalStoreFailure
  | "RETRIEVAL_QUESTION_INVALID"
  | "RETRIEVAL_ROUTE_PROFILE_MISMATCH"
  | "RETRIEVAL_EMBEDDER_UNAVAILABLE"
  | "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE"
  | "CONNECTOR_SOURCE_ACCESS_DENIED"
  | DerivedDataRefusal["code"];

export type RetrievalPipelineResult =
  | {
      ok: true;
      validFromByUnitId?: Record<string, string | null>;
      packet: ContextPacket;
      diagnostics: RetrievalDiagnostics;
    }
  | { ok: false; code: RetrievalPipelineFailure };

// Everything a developer needs to answer "why did I get these units?" -- the audit's §39
// advanced developer mode and §46 retrieval debug telemetry, produced by the pipeline
// itself rather than reconstructed after the fact. Kept separate from the ContextPacket
// because the packet is the *generation* contract and must not grow diagnostic fields a
// generator could mistake for evidence.
/**
 * Structured valid-time (valid_from / valid_to) diagnostics. Present on RetrievalDiagnostics
 * only when hydrated units carry validity metadata or an inverted interval was ignored at
 * hydration, so an undated corpus keeps the exact prior diagnostics shape. Internal: never in
 * a public DTO; counts are integers and booleans are JSON-safe.
 */
export type TemporalDiagnostics = {
  /** Hydrated units carrying validFrom and/or validTo. */
  temporalMetadataUnitCount: number;
  /** Hydrated units with a closed interval (validTo set): superseded candidates. */
  supersededUnitCount: number;
  /** Hydrated units whose stored valid_from/valid_to interval was inverted and dropped. */
  invertedIntervalCount: number;
  /** Whether the question resolved to a time range. */
  questionTimeRangePresent: boolean;
  /** Whether applyTemporalBoost ran on the reranker ranking. */
  boostApplied: boolean;
  /** Number of reranked candidates handed to applyTemporalBoost. */
  boostedUnitCount: number;
  /** Whether orderForReader chronological packing ran before the packet was built. */
  chronologicalPackingApplied: boolean;
  /** Whether chronological packing changed the ranked order of the selected units. */
  chronologicalPackingReordered: boolean;
};

/** Counters only (integers and one profile id): JSON-clean, no question text and no unit content. */
export type UserTurnDenseDiagnostics = {
  /** The companion profile whose vectors the dense channel searched. */
  profileId: string;
  /** Dense searches that tried the companion (main query, sub-questions, bridge hops). */
  searches: number;
  /** Of those, how many found no companion rows (or failed) and used the full-text dense list instead. */
  fallbackSearches: number;
};

export type RetrievalDiagnostics = {
  compileRunId: string;
  retrievalProfileId: string;
  worldManifestDigest: string;
  queryTokens: string[];
  lexicalCandidateCount: number;
  denseCandidateCount: number;
  /** Null for a partial projection: the 2000-row structure read is unordered, so an admitted count there would vary with hidden rows. */
  structureCandidateCount: number | null;
  fusedCandidateCount: number;
  rerankerApplied: boolean;
  /** Facet searches run for this question (query-expansion.ts); 0 when expansion added nothing. Present only when facetExpansion ran. Internal: never in a public DTO. */
  facetQueryCount?: number;
  /** Distinct units the facet searches returned, before fusion. Present only when facetExpansion ran. */
  facetCandidateCount?: number;
  /** Packet items admitted through a reserved facet slot (context-selection.ts). Present only when facetExpansion ran. */
  reservedContextCount?: number;
  /** Financial concept triggers matched in the question (financial-concept-expansion.ts). Present only when at least one concept matched. Internal: never in a public DTO. */
  conceptMatchCount?: number;
  /** Units the alias-only concept lexical search returned, before fusion. Present only when at least one concept matched. */
  conceptLexicalCount?: number;
  /** SOTAWIRE measurement diagnostics. Present only when `input.sota` was passed. Internal: never in a public DTO. */
  sota?: SotaDiagnostics;
  /** Valid-time diagnostics. Present only when temporal metadata (or a dropped inverted interval) was seen. Internal: never in a public DTO. */
  temporal?: TemporalDiagnostics;
  /** R1 user-turn dense diagnostics. Present only when `input.userTurnDense` named a compatible companion profile. Internal: never in a public DTO. */
  userTurnDense?: UserTurnDenseDiagnostics;
  gateRejections: WorldGateRejection[];
  /*
    The cut line: the last unit that made it into the packet, with the ranks and score it got
    there on (evidence lane cross-lane 1, stage 2 C20).

    It is the one fact about a near miss that cannot be recovered from what the packet carries.
    Reading an eval result, "the answer was not in the context" and "the answer was one rank
    below the cut" are different problems -- the first is a retrieval failure, the second is a
    context-limit decision -- and nothing distinguished them.

    INTERNAL. `app/api/collections/[id]/search/route.ts` copies diagnostics field by field into
    its response, and this one is deliberately not on that list: a fused score in a customer DTO
    is the disclosure the constitution forbids. Keep it off the allow-list.
  */
  contextCutoff: {
    unitId: string;
    lexicalRank: number | null;
    denseRank: number | null;
    structureRank: number | null;
    rerankerScore: number | null;
    eligibleBeyondLimit: number;
  } | null;
  degradations: string[];
};

export type RetrievalPipelineInput = {
  workspaceKey: string;
  collectionId: string;
  worldManifestDigest: string;
  worldStateId: string;
  question: string;
  profile: RetrievalProfile;
  /** The internal router receipt; omitted by fixed-control callers predating adaptive routing. */
  routerDecision?: AdaptiveRouterDecision | null;
  modelAttempt?: {
    endpoint: "ask" | "search";
    modelRoute: ProductionRetrievalRuntime["decision"];
    controlPlaneLineage: AdaptiveRouterControlPlaneLineage;
  } | null;
  embedder: EmbedderAdapter | null;
  reranker: RerankerAdapter | null;
  // Retrieve wide, keep narrow (audit §17): ~30-50 candidates into the reranker, ~8-12 out.
  candidateLimit?: number;
  contextLimit?: number;
  /** Also return each ranked unit's valid_from (sota-reader wiring). Absent: the result is unchanged. */
  includeValidFrom?: boolean;
  /*
    WO-PROJ-K2: the viewer's projection (member-projection.ts decideMemberProjection). Only a
    `partial` decision changes anything: every candidate whose source is not admitted is dropped
    BEFORE fusion, structure seeding, reranking, entity tiers, the World Gate, the top-K cut and
    every count in diagnostics, so none of them can be shaped by, or reveal, a hidden source.
    Absent, null or `all`: the pipeline is the one that ran before this field existed.
  */
  projection?: ProjectionDecision | null;
  /*
    Facet expansion (query-expansion.ts, context-selection.ts, weighted RRF, full-width reranker
    topK). Absent or false: the pipeline that ran before those existed, with the same results and
    the same diagnostics. Only the Ask route sets it (facetExpansionEnabled); /search never does.
  */
  facetExpansion?: boolean;
  /*
    SOTAWIRE (sota-wiring.ts): measurement-arm switchboard for the SOTA1/SOTA3 modules. Absent: the pipeline
    that ran before it existed, byte for byte. No route sets it and no env var feeds it.
  */
  sota?: SotaWiringConfig;
  /*
    R1 user-turn dense (retrieval-text-projection.ts, s55 real-dense design section 3.1). Names the
    companion profile (buildHostedUserTurnCompanionProfile) whose user-turn vectors replace the primary
    profile's full-text vectors as the `dense` source -- main query, sub-questions and bridge hops alike,
    since all of them go through denseFor. The companion must declare the user_turns projection and embed
    into the primary's space (checkUserTurnCompanion); otherwise the field is ignored with a degradation.
    A world with no companion rows falls back to the primary list per search. Absent: the pipeline that
    ran before this field existed, byte for byte, with no extra RPC and no extra diagnostics key.
    "replace" is the only mode: a mixed full+user list measured worse than user-only offline.
  */
  userTurnDense?: { profile: RetrievalProfile; mode?: "replace" };
  /*
    Temporal ranking (temporal-rerank.ts, Patch 2). questionDate anchors relative date
    expressions in the question (YYYY-MM-DD); when absent, sota.dates.anchorDate is used if
    configured, and only absolute dates in the question can form a time range. `now` is the
    clock for the recency term (defaults to the wall clock). Units without validFrom/validTo
    are unaffected by either field.
  */
  questionDate?: string | null;
  now?: Date;
};

const DEFAULT_CANDIDATE_LIMIT = 50;
const DEFAULT_CONTEXT_LIMIT = 10;
// ponytail: a projected query asks each RPC for its maximum (0023 bounds p_limit at 500) and
// filters by document, so K fills unless fewer than K admitted units rank inside the first 500 of
// every source. Upgrade: scoped RPCs taking p_document_ids (needs a migration), then this goes.
const PROJECTED_CANDIDATE_WINDOW = 500;
/*
  WO-PROJ-K2 E1: a source that returned its whole window and still left fewer than candidateLimit
  admitted units may have ranked admitted units past the window. The result is then not known to
  be complete, and says so (model-attempt-receipt.ts maps this to `access_scope_incomplete`). The
  wording names no count and no source. Unsaturated windows are exhaustive, and add nothing.
*/
export const PROJECTION_WINDOW_EXHAUSTED = "projected retrieval incomplete: candidate window exhausted";
const PROJECTION_INCOMPLETE_REASON = "results may be incomplete for this viewer's access";

/** Top-left reading-order key (top y, left x) for a chunk bbox, or null when unusable. */
function bboxReadingOrder(bbox: readonly number[] | null | undefined): [number, number] | null {
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every((value) => typeof value === "number" && Number.isFinite(value))) {
    return null;
  }
  return [bbox[1]!, bbox[0]!];
}

/**
 * Distinct LoCoMo session numbers named by turn ids (`D5:1`) in a chunk, whether at a line start
 * or inline after a collapsed `Session N — ... D N:1` boundary.
 */
function locomoTurnSessionNumbers(text: string): number[] {
  const sessions = new Set<number>();
  for (const match of text.matchAll(/\bD(\d+):\d+\b/g)) sessions.add(Number(match[1]));
  return [...sessions].sort((left, right) => left - right);
}

/** True when `candidate` precedes `target` in reading order (earlier page, or earlier bbox on the same page). */
function precedesInReadingOrder(
  candidate: { pageNumber1: number | null; bbox1000: readonly number[] | null },
  target: { pageNumber1: number | null; bbox1000: readonly number[] | null },
): boolean {
  const candidatePage = candidate.pageNumber1;
  const targetPage = target.pageNumber1;
  if (candidatePage === null || targetPage === null) return false;
  if (candidatePage < targetPage) return true;
  if (candidatePage > targetPage) return false;
  const candidateOrder = bboxReadingOrder(candidate.bbox1000);
  const targetOrder = bboxReadingOrder(target.bbox1000);
  if (candidateOrder === null || targetOrder === null) return false;
  return candidateOrder[0] < targetOrder[0]
    || (candidateOrder[0] === targetOrder[0] && candidateOrder[1] < targetOrder[1]);
}

/**
 * Recover the reference date governing `unit` from section chunks of the same document that
 * precede it in reading order. A chunk carrying LoCoMo turn ids (`D5:1`) accepts only the heading
 * of that same session number, so a later or unrelated session's heading can never be borrowed; a
 * chunk without turn ids takes the nearest preceding chunk holding a session/document heading (a
 * heading governs subsequent chunks, as at compile time). Fails closed (null) when nothing can be
 * proven, including a chunk whose turn ids span more than one session.
 */
function recoverReferenceDate(
  unit: { unitId: string; text: string; pageNumber1: number | null; bbox1000: readonly number[] | null },
  chunks: readonly StoredSectionChunk[],
): string | null {
  const targetPage = unit.pageNumber1;
  if (targetPage === null || !Number.isInteger(targetPage) || targetPage < 1) return null;
  const sessionNumbers = locomoTurnSessionNumbers(unit.text);
  if (sessionNumbers.length > 1) return null;
  const inScope = chunks
    .filter((chunk) => chunk.unitId !== unit.unitId && chunk.pageNumber1 !== null && chunk.pageNumber1 <= targetPage)
    .sort((left, right) => {
      const pageDelta = (right.pageNumber1 ?? 0) - (left.pageNumber1 ?? 0);
      if (pageDelta !== 0) return pageDelta;
      const leftOrder = bboxReadingOrder(left.bbox1000) ?? [-Infinity, -Infinity];
      const rightOrder = bboxReadingOrder(right.bbox1000) ?? [-Infinity, -Infinity];
      return rightOrder[0] - leftOrder[0] || rightOrder[1] - leftOrder[1] || right.unitId.localeCompare(left.unitId);
    });
  if (sessionNumbers.length === 1) {
    // Session numbers are unique per transcript and a Session N heading precedes every D N:*
    // turn, so a matching heading on the chunk's page or an earlier page governs it because of
    // what it says, not because layout order can be reconstructed.
    const sessionNumber = sessionNumbers[0]!;
    for (const chunk of inScope) {
      const heading = extractSessionReferences(chunk.text).find((reference) => reference.sessionNumber === sessionNumber);
      if (heading) return heading.referenceDate;
    }
    return null;
  }
  const preceding = inScope.filter((chunk) => precedesInReadingOrder(chunk, unit));
  for (const chunk of preceding) {
    const referenceDate = extractLastReferenceDate(chunk.text);
    if (referenceDate !== null) return referenceDate;
  }
  return null;
}

export async function runRetrievalPipeline(input: RetrievalPipelineInput): Promise<RetrievalPipelineResult> {
  const question = input.question.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (question.length < 3 || question.length > 500) return { ok: false, code: "RETRIEVAL_QUESTION_INVALID" };

  // Join the selected adapter/index route to the exact profile before reading a run or calling
  // a provider. This is the last local guard against using a query vector from one embedding
  // space with an index compiled in another. Shadow proposals never enter this comparison:
  // the router's execution candidate is the fixed control in shadow mode.
  if (input.routerDecision) {
    if (input.routerDecision.kind !== "execute") {
      return { ok: false, code: "RETRIEVAL_ROUTE_PROFILE_MISMATCH" };
    }
    let profileIdentity;
    try {
      profileIdentity = contentAddressedRetrievalProfileIdentity(input.profile);
    } catch {
      return { ok: false, code: "RETRIEVAL_ROUTE_PROFILE_MISMATCH" };
    }
    if (!sameRetrievalProfileIdentity(
      profileIdentity,
      input.routerDecision.execution.index.retrievalProfile,
    )) {
      return { ok: false, code: "RETRIEVAL_ROUTE_PROFILE_MISMATCH" };
    }
  }

  const candidateLimit = input.candidateLimit ?? DEFAULT_CANDIDATE_LIMIT;
  const contextLimit = input.contextLimit ?? DEFAULT_CONTEXT_LIMIT;
  const degradations: string[] = [];
  const projection = input.projection?.kind === "partial" ? input.projection : null;
  const fetchLimit = projection ? PROJECTED_CANDIDATE_WINDOW : candidateLimit;

  // The compile run pins which units this query may see: the latest COMPLETED run for this
  // exact (collection, active world manifest, profile). A run against a superseded world is
  // never selected, so a rollback cannot degrade into an all-rejected empty answer.
  const run = await findLatestCompletedRun({
    workspaceKey: input.workspaceKey,
    collectionId: input.collectionId,
    worldManifestDigest: input.worldManifestDigest,
    retrievalProfileId: input.profile.id,
    retrievalProfileDigest: input.profile.profileDigest,
  });
  if (!run.ok) return { ok: false, code: run.code };
  const compileRunId = run.value.runId;
  let attemptLineage: Parameters<typeof createRetrievalModelAttemptLifecycle>[0]["lineage"] | null = null;
  if (input.modelAttempt && input.routerDecision?.kind === "execute") {
    const profileIdentity = contentAddressedRetrievalProfileIdentity(input.profile);
    attemptLineage = {
      ...input.modelAttempt.controlPlaneLineage,
      chosenId: candidateIdentityKey(input.routerDecision.execution.identity),
      profileId: profileIdentity.id,
      profileDigest: profileIdentity.digest,
      runId: compileRunId,
      shadowId: input.routerDecision.shadowEvaluation
        ? candidateIdentityKey(input.routerDecision.shadowEvaluation.candidate.identity)
        : null,
      retryOfAttemptId: null,
      retryOrdinal: 0,
    };
  }
  const lifecycle = (role: "embedder" | "reranker", query: string = question) => attemptLineage && input.modelAttempt
    ? createRetrievalModelAttemptLifecycle({
        endpoint: input.modelAttempt.endpoint,
        role,
        workspaceKey: input.workspaceKey,
        collectionId: input.collectionId,
        worldManifestDigest: input.worldManifestDigest,
        query,
        modelRoute: input.modelAttempt.modelRoute,
        lineage: attemptLineage,
      })
    : undefined;

  // Same tokenizer as compile time (0022 generates search_vector from search_tokens). Using
  // a different one here would silently under-match -- the drift Wave 0 fixed.
  const queryTokens = expandedTokens(question);
  const searchQuestion = stripMetricFallback(question);
  const searchTokens = searchQuestion === question ? queryTokens : expandedTokens(searchQuestion);
  // Source 1 shaping, both default OFF. sota.sourceOne.frameStrip drops temporal/quantity frame phrases; sota.queryHygiene (A1c)
  // drops stop/frame words and adds morphology variants. They compose (frame strip first, then hygiene). Either changes ONLY the
  // Source 1 (and, for hygiene, sub-question) query tokens; searchTokens stays the baseline for every other consumer
  // (diagnostics, SOTA bm25 pool channel, facets).
  const sotaConfig = input.sota ? assertSotaWiringConfig(input.sota) : null;
  const sota = sotaConfig && sotaActive(sotaConfig) ? sotaConfig : null;
  const sourceOne = sota ? resolveSourceOneConfig(sota.sourceOne) : null;
  const hygieneTiers = sota ? resolveQueryHygieneConfig(sota.queryHygiene) : null;
  const frameStrippedQuestion = sourceOne?.frameStrip ? stripTemporalQuantityFrames(searchQuestion) : searchQuestion;
  const lexicalQuestion = frameStrippedQuestion !== searchQuestion && expandedTokens(frameStrippedQuestion).length > 0 ? frameStrippedQuestion : searchQuestion;
  const lexicalSearchTokens = hygieneTiers
    ? lexicalQueryTokens(lexicalQuestion, hygieneTiers)
    : sourceOne?.frameStrip ? frameStrippedQueryTokens(searchQuestion) : searchTokens;

  /*
    Phrase-triggered financial concept expansion (financial-concept-expansion.ts): when the
    question names a concept by a phrase whose filings use a different line item ("gross
    margin" -> "Cost of products sold"), deterministic aliases are applied query-side only.
    With no matched phrase the search question passes through unchanged. Projected viewers skip the alias-only search
    for the same window/cost reason facets are skipped.
  */
  const concept = expandFinancialConcepts(searchQuestion);
  const conceptMatched = concept.matches.length > 0;

  /*
    Facet searches (query-expansion.ts): deterministic multi-query expansion -- one
    lexical search per named party plus a synonym/morphology-expanded restatement --
    run beside the main sources. Lexical only: it is the cheap source, and the
    gold passage is often findable by term search but buried by the full-question
    ranking. A projected viewer skips facets entirely: the
    projection filter reads a 500-row window per source and filters by document, and
    multiplying that window per facet is a cost and a completeness question this
    change does not settle. That holds for the facet searches only: with the flag on, a
    projected viewer still gets the widened reranker topK, the reserved-slot selection
    and (route.ts) the 5-slot evidence-window anchor.
  */
  const facetOn = input.facetExpansion === true;
  const expansion = facetOn ? expandQuery(question) : null;
  const facetPromises = !expansion || projection ? [] : expansion.facets.map((facet) => runLexicalSearch({
    workspaceKey: input.workspaceKey,
    compileRunId,
    queryTokens: facet.tokens,
    limit: FACET_CANDIDATE_LIMIT,
  }));
  // Alias-only lexical list: isolated from the main OR query so alias tokens never compete
  // with the question's own noise tokens. Not created at all when nothing matched.
  const conceptLexicalPromise = !projection && concept.lexicalTokens.length > 0
    ? runLexicalSearch({
        workspaceKey: input.workspaceKey,
        compileRunId,
        queryTokens: [...concept.lexicalTokens],
        limit: FINANCIAL_CONCEPT_CANDIDATE_LIMIT,
      })
    : null;

  // --- Source 1: lexical ---------------------------------------------------------------
  const lexicalPromise = runLexicalSearch({
    workspaceKey: input.workspaceKey,
    compileRunId,
    queryTokens: lexicalSearchTokens,
    limit: fetchLimit,
  });

  // --- Source 2: dense -----------------------------------------------------------------
  // A missing/failing embedder degrades to lexical+structure rather than failing the whole
  // request: a tenant with a temporarily unreachable GPU endpoint still gets a real,
  // defensible answer, and `degradations` records that it was not the full pipeline.
  let userTurnCompanionId: string | null = null;
  let userTurnDiagnostics: UserTurnDenseDiagnostics | null = null;
  if (input.userTurnDense) {
    const companionCheck = checkUserTurnCompanion(input.profile, input.userTurnDense.profile);
    if (companionCheck.ok) {
      userTurnCompanionId = input.userTurnDense.profile.id;
      userTurnDiagnostics = { profileId: userTurnCompanionId, searches: 0, fallbackSearches: 0 };
    } else {
      degradations.push(`user-turn dense skipped: ${companionCheck.reason}`);
    }
  }
  const denseFor = async (text: string) => {
    if (!input.embedder) {
      degradations.push("dense retrieval skipped: no embedder configured");
      return [] as string[];
    }
    const embedded = await input.embedder.embedQuery(text, {
      instruction: input.profile.embedding.queryInstruction,
      attemptLifecycle: lifecycle("embedder", text),
    });
    if (embedded.status === "error" || embedded.vectors.length === 0) {
      degradations.push(
        `dense retrieval skipped: ${embedded.status === "error" ? embedded.reason : "embedder returned no vector"}`,
      );
      return [] as string[];
    }
    const queryEmbedding = embedded.vectors[0];
    // Defense in depth, matching buildDenseSearchQuery's own guard and the 0023 RPC's: a
    // vector from the wrong embedding space must never reach a distance computation.
    if (queryEmbedding.length !== input.profile.embedding.dimension) {
      degradations.push(
        `dense retrieval skipped: embedder returned ${queryEmbedding.length}D but profile expects ${input.profile.embedding.dimension}D`,
      );
      return [] as string[];
    }
    // R1 (input.userTurnDense, default OFF): when a compatible companion profile is configured, the
    // `dense` list is the companion's (user-turn vectors of the SAME units) instead of the primary's.
    // The query vector above is shared -- checkUserTurnCompanion proved the two profiles embed into one
    // space with one query instruction. A world compiled without a companion has no rows under that
    // profile id and the RPC returns empty; that falls back to the primary list rather than leaving the
    // request with no dense source at all, and says so.
    if (userTurnCompanionId !== null && userTurnDiagnostics) {
      userTurnDiagnostics.searches += 1;
      const companion = await runDenseSearch({
        workspaceKey: input.workspaceKey,
        compileRunId,
        retrievalProfileId: userTurnCompanionId,
        queryEmbedding,
        metric: input.profile.indexMetric,
        limit: fetchLimit,
      });
      if (companion.ok && companion.value.length > 0) return companion.value;
      userTurnDiagnostics.fallbackSearches += 1;
      const reason = companion.ok
        ? "user-turn dense returned no rows for this world; used the full-text dense channel"
        : `user-turn dense skipped: ${companion.code}; used the full-text dense channel`;
      if (!degradations.includes(reason)) degradations.push(reason);
    }
    const dense = await runDenseSearch({
      workspaceKey: input.workspaceKey,
      compileRunId,
      retrievalProfileId: input.profile.id,
      queryEmbedding,
      metric: input.profile.indexMetric,
      limit: fetchLimit,
    });
    if (!dense.ok) {
      degradations.push(`dense retrieval skipped: ${dense.code}`);
      return [] as string[];
    }
    return dense.value;
  };
  // Dense and reranker see the alias-appended retrieval query; everything else (reader,
  // packet, exact/entity/PPR/date, decomposition, bridge-hop) keeps the original question.
  const densePromise = denseFor(concept.retrievalQuery);

  /*
    SOTAWIRE multihop points 1 (sub-questions) and 2 (bridge hop) -- see multihop-planning.ts header. Off
    unless input.sota says so; a projected viewer skips both for the reason facets are skipped above (a
    per-source 500-row window filtered by document, multiplied per query).
  */
  const packing = sota ? resolvePackingConfig(sota.packing) : null;
  const semanticAnchorK = packing?.anchorCount ?? SOTA_SEMANTIC_ANCHOR_K;
  const distinctSourceAnchors = sota ? resolveDistinctSourceAnchorsConfig(sota.distinctSourceAnchors) : null;
  const rerankerFusion = sota ? resolveRerankerFusionConfig(sota.rerankerFusion) : null;
  const multihop = sota ? resolveMultihopConfig(sota.multihop) : null;
  const pprConfig = sota ? resolvePprConfig(sota.ppr) : null;
  const linkExpansionConfig = sota ? resolveLinkExpansionConfig(sota.linkExpansion) : null;
  const sessionTiers = sota ? resolveSessionChannelsConfig(sota.sessionChannels) : null;
  const decomposition = multihop?.decompose && !projection ? decomposeQuestion(question) : null;
  const subQuestions = decomposition && decomposition.kind !== "single" ? decomposition.subQuestions : [];
  if (multihop && (multihop.decompose || multihop.bridgeHop) && projection) {
    degradations.push("sota multihop retrieval skipped: projected viewer");
  }
  const subPromises = subQuestions.map(async (sub) => {
    // Each aspect sub-question gets the same query-side financial concept expansion as the main
    // question for the dense pass (aliases appended only to dense, never replacing the aspect's
    // own wording); lexical keeps the aspect terms so the list stays distinct in RRF.
    const subSearch = stripMetricFallback(sub);
    const subConcept = expandFinancialConcepts(subSearch);
    return {
      lexical: await runLexicalSearch({
        workspaceKey: input.workspaceKey,
        compileRunId,
        queryTokens: hygieneTiers ? lexicalQueryTokens(subSearch, hygieneTiers) : expandedTokens(subSearch),
        limit: fetchLimit,
      }),
      dense: input.embedder ? await denseFor(subConcept.retrievalQuery) : [],
    };
  });

  const [lexicalResult, denseFetched, facetResults, subResults, conceptResult] = await Promise.all([
    lexicalPromise, densePromise, Promise.all(facetPromises), Promise.all(subPromises), conceptLexicalPromise,
  ]);
  // A concept search failure degrades expansion, never the request.
  let conceptIds: string[] = [];
  if (conceptResult) {
    if (conceptResult.ok) conceptIds = conceptResult.value;
    else degradations.push(`concept retrieval skipped: ${conceptResult.code}`);
  }
  // A facet failure degrades expansion, never the request: the main lexical search
  // above is the fail-closed source, and a facet is a restatement of it.
  const facetIdLists: string[][] = [];
  for (const facetResult of facetResults) {
    if (facetResult.ok) facetIdLists.push(facetResult.value);
    else degradations.push(`facet retrieval skipped: ${facetResult.code}`);
  }
  const facetRankOf = new Map<string, number>();
  for (const ids of facetIdLists) {
    ids.forEach((id, index) => {
      const rank = index + 1;
      if (rank < (facetRankOf.get(id) ?? Number.MAX_SAFE_INTEGER)) facetRankOf.set(id, rank);
    });
  }
  // Lexical is the one source whose failure is not a degradation: if the database cannot be
  // read at all, dense and structure could not have been read either, and returning a
  // "successful" answer built from nothing would be worse than an honest error.
  if (!lexicalResult.ok) return { ok: false, code: lexicalResult.code };
  let lexicalIds = lexicalResult.value;
  let denseIds = denseFetched;
  let windowExhausted = false;
  if (projection) {
    // Each source's native rank is per unit (ts_rank_cd, a distance), so dropping hidden units
    // from a best-first list leaves the order the admitted units would have had on their own.
    const documentOf = await loadUnitDocumentIds(input.workspaceKey, compileRunId, [...lexicalIds, ...denseIds]);
    if (!documentOf.ok) return { ok: false, code: documentOf.code };
    const admitted = (id: string) => {
      const documentId = documentOf.value.get(id);
      return documentId !== undefined && projectionAdmits(projection, [documentId]);
    };
    const lexicalAdmitted = lexicalIds.filter(admitted);
    const denseAdmitted = denseIds.filter(admitted);
    windowExhausted = (lexicalIds.length >= PROJECTED_CANDIDATE_WINDOW && lexicalAdmitted.length < candidateLimit)
      || (denseIds.length >= PROJECTED_CANDIDATE_WINDOW && denseAdmitted.length < candidateLimit);
    if (windowExhausted) degradations.push(PROJECTION_WINDOW_EXHAUSTED);
    lexicalIds = lexicalAdmitted.slice(0, candidateLimit);
    denseIds = denseAdmitted.slice(0, candidateLimit);
  }

  // --- Source 3: structure -------------------------------------------------------------
  // Seeded from the claims/entities the lexical and dense hits already touched, then ranked
  // by overlap across the run's units. This is graph proximity in the canonical world, not a
  // new model: deterministic and explainable, composing with the others purely through RRF.
  const seedIds = [...new Set([...lexicalIds, ...denseIds])].slice(0, candidateLimit);
  let structureIds: string[] = [];
  let structure2Ids: string[] = [];
  let structureCandidateCount: number | null = 0;
  let structurePool: StructureCandidate[] = [];
  let seedClaimIds: string[] = [];
  let seedEntityIds: string[] = [];
  if (seedIds.length > 0) {
    const seeds = await loadUnitsByIds(input.workspaceKey, compileRunId, seedIds);
    const candidates = await loadStructureCandidates(input.workspaceKey, compileRunId, 2000, projection !== null);
    if (seeds.ok && candidates.ok) {
      const pool = projection
        ? candidates.value.filter((candidate) => projectionAdmits(projection, candidate.documentId ? [candidate.documentId] : []))
        : candidates.value;
      structurePool = pool;
      structureCandidateCount = projection ? null : pool.length;
      seedClaimIds = [...new Set(seeds.value.flatMap((unit) => unit.claimIds))];
      seedEntityIds = [...new Set(seeds.value.flatMap((unit) => unit.entityIds))];
      const structureRanked = rankByStructuralOverlap(pool, {
        seedClaimIds,
        seedEntityIds,
      });
      structureIds = structureRanked.slice(0, candidateLimit).map((item) => item.id);
      if (multihop?.graphDepth2) {
        const subSeedIds = subResults.flatMap((result) => [
          ...(result.lexical.ok ? result.lexical.value : []),
          ...result.dense,
        ]);
        const pprSeedIds = [...new Set([...seedIds, ...subSeedIds])];
        structure2Ids = propagateEntityPassagePpr(pool, {
          seedUnitIds: pprSeedIds,
          seedClaimIds,
          seedEntityIds,
        }).slice(0, candidateLimit).map((item) => item.id);
      }
    } else {
      degradations.push("structure retrieval skipped: unit metadata unavailable");
    }
  }

  // --- Fusion --------------------------------------------------------------------------
  // Only sources that actually returned something enter the fusion input: RRF must be able
  // to distinguish "this source found nothing here" (absent, rank null) from "this source
  // ranked it last", and an empty list would blur that distinction for every unit at once.
  const fusionInput: FusionInput = {};
  const fusionWeights: Record<string, number> = {};
  if (lexicalIds.length > 0) fusionInput.lexical = toRankedList(lexicalIds);
  if (denseIds.length > 0) fusionInput.dense = toRankedList(denseIds);
  if (structureIds.length > 0) fusionInput.structure = toRankedList(structureIds);
  facetIdLists.forEach((ids, index) => {
    if (ids.length === 0) return;
    const name = `facet${index + 1}`;
    fusionInput[name] = toRankedList(ids);
    fusionWeights[name] = FACET_FUSION_WEIGHT;
  });
  if (conceptIds.length > 0) {
    fusionInput.concept = toRankedList(conceptIds);
    fusionWeights.concept = FINANCIAL_CONCEPT_FUSION_WEIGHT;
  }
  if (structure2Ids.length > 0) {
    fusionInput.structure2 = toRankedList(structure2Ids);
    fusionWeights.structure2 = SOTA_FUSION_WEIGHTS.structure2;
  }
  subResults.forEach((result, index) => {
    if (result.lexical.ok) {
      if (result.lexical.value.length > 0) {
        fusionInput[`lexical#${index}`] = toRankedList(result.lexical.value);
        fusionWeights[`lexical#${index}`] = SOTA_FUSION_WEIGHTS.subQuestion;
      }
    } else degradations.push(`sota sub-question lexical skipped: ${result.lexical.code}`);
    if (result.dense.length > 0) {
      fusionInput[`dense#${index}`] = toRankedList(result.dense);
      fusionWeights[`dense#${index}`] = SOTA_FUSION_WEIGHTS.subQuestion;
    }
  });

  /*
    SOTA arm diagnostics are initialized BEFORE the empty-fusion early return so an abstention
    still reports the requested arm with zero counters. Without this, a measurement request whose
    sources all returned nothing lost its `sota` block and looked like an OFF-arm response.
  */
  let sotaDiagnostics: SotaDiagnostics | undefined;
  if (sota) {
    sotaDiagnostics = {
      subQuestionCount: subQuestions.length, structure2Count: structure2Ids.length, bridgeRounds: 0, bridgeStop: null,
      bm25Count: 0, exactCount: 0, dateCount: 0, matchedDateExpressions: [],
      chunkCount: 0, claimCount: 0, entityCount: 0, pprCount: 0, linkExpansionCount: 0, mmrDeferredCount: 0,
      pprEdgeCount: 0, pprMentionEdgeCount: 0, pprSynonymyEdgeCount: 0,
      pprMatchedEntityCount: 0, pprEntitySeedCount: 0, pprDenseFallback: false,
      linkExpansionLinkCount: 0, linkExpansionFactCount: 0,
      linkExpansionCooccurrenceCount: 0, linkExpansionSemanticCount: 0,
      linkExpansionTemporalCount: 0, linkExpansionCausalCount: 0,
      expandedPoolCount: 0,
      ...(sourceOne?.frameStrip ? { sourceOneFrameStripped: lexicalSearchTokens.join(" ") !== searchTokens.join(" ") } : {}),
      ...(sourceOne?.roleAware ? { sourceOneRoleReordered: 0 } : {}),
      ...(sessionTiers ? {
        sessionAggregateCount: 0, sessionMatchedCount: 0, sessionHopCount: 0, sessionHopSeedCount: 0,
        sessionEvidenceSwaps: 0, sessionWindowSessions: 0,
      } : {}),
      ...(packing ? {
        packingApplied: false,
        packingSelectedCount: 0,
        packingAnchorsSelected: 0,
        packingUsedTokens: 0,
        packingDroppedByTauMin: 0,
        packingDroppedByDuplicate: 0,
        packingDroppedByBudget: 0,
      } : {}),
    };
  }

  if (Object.keys(fusionInput).length === 0) {
    // Abstention is a real, correct outcome -- not an error. The packet says so explicitly
    // rather than returning an empty answer a caller might read as "no such fact exists".
    return {
      ok: true,
      packet: buildContextPacket([], {
        worldId: input.collectionId,
        worldVersion: input.worldStateId,
        retrievalProfile: input.profile.id,
        question,
        abstentionReasons: [windowExhausted ? PROJECTION_INCOMPLETE_REASON : "no retrieval source returned a candidate for this question"],
      }),
      diagnostics: {
        compileRunId,
        retrievalProfileId: input.profile.id,
        worldManifestDigest: input.worldManifestDigest,
        queryTokens,
        lexicalCandidateCount: 0,
        denseCandidateCount: 0,
        structureCandidateCount,
        fusedCandidateCount: 0,
        rerankerApplied: false,
        ...(facetOn ? { facetQueryCount: facetPromises.length, facetCandidateCount: facetRankOf.size, reservedContextCount: 0 } : {}),
        ...(conceptMatched ? { conceptMatchCount: concept.matches.length, conceptLexicalCount: conceptIds.length } : {}),
        ...(sotaDiagnostics ? { sota: sotaDiagnostics } : {}),
        ...(userTurnDiagnostics ? { userTurnDense: userTurnDiagnostics } : {}),
        gateRejections: [],
        contextCutoff: null,
        degradations,
      },
    };
  }

  let fused = reciprocalRankFusion(fusionInput, input.profile.fusion.k, fusionWeights);

  /*
    SOTAWIRE pool pass (design A3/A4-lite, C1, multihop point 2, plus multi-signal top-25 expansion
    and Chunk/Claim/Entity channels): expand the first-pass pool by taking top-K (default 25) from
    every active channel, gate source access BEFORE any text is read, run optional bridge-hop rounds,
    score pool-local BM25/Exact/Date/Chunk/Claim/Entity channels, and fuse via RRF (k=60).
    Off unless input.sota asks; then the code below is the only difference.
  */
  const sotaChannelLimit = sota?.channelLimit ?? SOTA_CHANNEL_CANDIDATE_LIMIT;
  const sotaRrfK = input.profile.fusion.k || SOTA_RRF_K;
  let sotaExpandedIds: string[] = [];
  if (sota) {
    const channelIdLists = Object.fromEntries(
      Object.entries(fusionInput).map(([name, list]) => [name, list.map((entry) => entry.id)]),
    );
    sotaExpandedIds = expandMultiSignalCandidates(
      channelIdLists,
      sotaChannelLimit,
      fused.map((item) => item.id),
      Math.max(candidateLimit, sotaChannelLimit * 3),
    );
    sotaDiagnostics!.expandedPoolCount = sotaExpandedIds.length;
  }
  if (sota && sotaNeedsPool(sota)) {
    const hydrateChecked = async (ids: string[]): Promise<
      | { ok: false; code: RetrievalPipelineFailure }
      | { ok: true; units: Array<{ unitId: string; documentId: string; text: string; unitType: string; claimIds: string[]; entityIds: string[] }> }
    > => {
      const rows = await loadUnitsByIds(input.workspaceKey, compileRunId, ids);
      if (!rows.ok) return { ok: false, code: rows.code };
      const admitted = projection ? rows.value.filter((row) => projectionAdmits(projection, [row.documentId])) : rows.value;
      const docs = [...new Set(admitted.map((row) => row.documentId))];
      const access = await checkConnectorSourceAccess(input.workspaceKey, docs);
      if (!access.ok) return access;
      const refused = await derivedCustomerDataRefusal(input.workspaceKey, docs);
      if (refused) return { ok: false, code: refused.code };
      return { ok: true, units: admitted };
    };
    const poolIds = sotaExpandedIds;
    const pooled = await hydrateChecked(poolIds);
    if (!pooled.ok) return pooled;
    const poolUnitMap = new Map<string, SotaPoolUnit>(
      pooled.units.map((row) => [row.unitId, {
        id: row.unitId,
        text: row.text,
        unitType: row.unitType,
        documentId: row.documentId,
        claimIds: row.claimIds,
        entityIds: row.entityIds,
      }]),
    );

    if (multihop?.bridgeHop && !projection) {
      let state = recordRound(
        createIrcotState(question, multihop),
        { query: question, unitIds: poolIds, isFirst: true },
      ).state;
      const allPoolHopUnits: FirstHopUnit[] = poolIds
        .filter((id) => poolUnitMap.has(id))
        .map((id, index) => ({ unitId: id, rank: index + 1, text: poolUnitMap.get(id)!.text }));
      let hopUnits: FirstHopUnit[] = allPoolHopUnits.slice(0, contextLimit);
      for (;;) {
        let plan = planSecondHop(question, hopUnits, state);
        if (plan.stop === "no_bridge" && sotaDiagnostics!.bridgeRounds === 0 && allPoolHopUnits.length > hopUnits.length) {
          plan = planSecondHop(question, allPoolHopUnits, state);
        }
        if (plan.stop) { sotaDiagnostics!.bridgeStop = plan.stop; break; }
        const [hopLexical, hopDense] = await Promise.all([
          runLexicalSearch({ workspaceKey: input.workspaceKey, compileRunId, queryTokens: expandedTokens(plan.query), limit: fetchLimit }),
          input.embedder ? denseFor(plan.query) : Promise.resolve([] as string[]),
        ]);
        if (!hopLexical.ok) degradations.push(`sota bridge-hop lexical skipped: ${hopLexical.code}`);
        const lexicalHop = hopLexical.ok ? hopLexical.value : [];
        const interleaved: string[] = [];
        for (let i = 0; i < Math.max(lexicalHop.length, hopDense.length); i += 1) {
          if (i < lexicalHop.length) interleaved.push(lexicalHop[i]!);
          if (i < hopDense.length) interleaved.push(hopDense[i]!);
        }
        const recorded = recordRound(state, { query: plan.query, unitIds: interleaved });
        state = recorded.state;
        sotaDiagnostics!.bridgeRounds += 1;
        const round = sotaDiagnostics!.bridgeRounds;
        const lexicalForFusion = lexicalHop.slice(0, candidateLimit);
        const denseForFusion = hopDense.slice(0, candidateLimit);
        if (lexicalForFusion.length > 0) { fusionInput[`lexical#hop${round}`] = toRankedList(lexicalForFusion); fusionWeights[`lexical#hop${round}`] = SOTA_FUSION_WEIGHTS.bridgeHop; }
        if (denseForFusion.length > 0) { fusionInput[`dense#hop${round}`] = toRankedList(denseForFusion); fusionWeights[`dense#hop${round}`] = SOTA_FUSION_WEIGHTS.bridgeHop; }
        if (recorded.newUnitIds.length === 0) { sotaDiagnostics!.bridgeStop = state.terminated; break; }
        const hopped = await hydrateChecked(recorded.newUnitIds);
        if (!hopped.ok) return hopped;
        for (const row of hopped.units) {
          poolUnitMap.set(row.unitId, {
            id: row.unitId,
            text: row.text,
            unitType: row.unitType,
            documentId: row.documentId,
            claimIds: row.claimIds,
            entityIds: row.entityIds,
          });
        }
        const byId = new Map(hopped.units.map((row) => [row.unitId, row.text]));
        hopUnits = recorded.newUnitIds
          .filter((id) => byId.has(id))
          .slice(0, contextLimit)
          .map((id, index) => ({ unitId: id, rank: index + 1, text: byId.get(id)! }));
      }
    }

    const poolUnits = [...poolUnitMap.values()];
    sotaDiagnostics!.expandedPoolCount = poolUnits.length;
    // sourceOne.roleAware: re-order the Source 1 list (already fetched; candidate set unchanged) by user-turn term
    // coverage, using the pool text that was just hydrated behind the source-access gate. Every later consumer of
    // lexicalIds (date channel lexical rank, packet source ranks) and the final RRF then see the same order.
    if (sourceOne?.roleAware) {
      const reordered = roleAwareReorder(question, lexicalSearchTokens, lexicalIds, poolUnits);
      const moved = reordered.filter((id, index) => id !== lexicalIds[index]).length;
      sotaDiagnostics!.sourceOneRoleReordered = moved;
      if (moved > 0) {
        lexicalIds = reordered;
        fusionInput.lexical = toRankedList(lexicalIds);
      }
    }
    // Concept alias tokens are additive to the in-memory BM25/Chunk/Claim query lists only;
    // exact, entity, dates and PPR keep the original question.
    const sotaQueryTokens = concept.lexicalTokens.length > 0
      ? [...searchTokens, ...concept.lexicalTokens]
      : searchTokens;
    if (multihop?.graphDepth2 && structure2Ids.length === 0 && poolUnits.length > 1) {
      const textPpr = propagateEntityPassagePpr(
        poolUnits.map((unit) => ({
          unitId: unit.id,
          claimIds: [],
          entityIds: [],
          bridgeTerms: extractNamedTerms(unit.text),
        })),
        { seedUnitIds: poolIds },
      ).slice(0, candidateLimit).map((item) => item.id);
      if (textPpr.length > 0) {
        structure2Ids = textPpr;
        sotaDiagnostics!.structure2Count = structure2Ids.length;
        fusionInput.structure2 = toRankedList(structure2Ids);
        fusionWeights.structure2 = SOTA_FUSION_WEIGHTS.structure2;
      }
    }
    const graphUnits = (() => {
      const byId = new Map<string, { id: string; text: string; claimIds: string[]; entityIds: string[] }>();
      for (const candidate of structurePool) {
        byId.set(candidate.unitId, {
          id: candidate.unitId, text: "", claimIds: [...candidate.claimIds], entityIds: [...candidate.entityIds],
        });
      }
      for (const unit of poolUnits) {
        byId.set(unit.id, {
          id: unit.id, text: unit.text, claimIds: [...(unit.claimIds ?? [])], entityIds: [...(unit.entityIds ?? [])],
        });
      }
      return [...byId.values()];
    })();
    if (pprConfig) {
      const channel = buildLocalPprChannel({
        units: graphUnits,
        question,
        denseRankedIds: denseIds,
        seedClaimIds,
        seedEntityIds,
        synonymyThreshold: pprConfig.synonymyThreshold,
        cooccurrenceCap: pprConfig.cooccurrenceCap,
      });
      const pprRun = runC1LocalPprDetailed({
        denseRegionScores: channel.denseRegionScores,
        matchedEntities: channel.matchedEntities,
        graph: channel.graph,
        entToRegionIds: channel.entToRegionIds,
        topK: pprConfig.topK,
        damping: pprConfig.damping,
        passageNodeWeight: pprConfig.passageWeight,
        maxEntitySeeds: pprConfig.maxEntitySeeds,
      });
      const list = pprRun.list;
      sotaDiagnostics!.pprCount = list.length;
      sotaDiagnostics!.pprEdgeCount = pprRun.diagnostics.mentionEdgeCount + pprRun.diagnostics.synonymyEdgeCount;
      sotaDiagnostics!.pprMentionEdgeCount = pprRun.diagnostics.mentionEdgeCount;
      sotaDiagnostics!.pprSynonymyEdgeCount = pprRun.diagnostics.synonymyEdgeCount;
      sotaDiagnostics!.pprMatchedEntityCount = channel.matchedEntities.length;
      sotaDiagnostics!.pprEntitySeedCount = pprRun.diagnostics.entitySeedCount;
      sotaDiagnostics!.pprDenseFallback = pprRun.diagnostics.denseFallback;
      if (list.length > 0) { fusionInput.ppr = list; fusionWeights.ppr = SOTA_FUSION_WEIGHTS.ppr; }
    }
    if (linkExpansionConfig) {
      const facts = linkExpansionFactsFromUnits(graphUnits);
      const links = buildExpansionLinks(facts, {
        cooccurrenceCap: linkExpansionConfig.cooccurrenceCap,
        semanticThreshold: linkExpansionConfig.semanticThreshold,
        semanticTopK: linkExpansionConfig.semanticTopK,
        temporalSigmaMs: linkExpansionConfig.temporalSigmaHours * 60 * 60 * 1000,
        maxLinksPerNode: linkExpansionConfig.maxLinksPerNode,
      });
      const expanded = expandLinksOneCte(poolIds.slice(0, contextLimit), links, {
        maxHops: linkExpansionConfig.maxHops,
        hopDecay: linkExpansionConfig.hopDecay,
        limit: Math.max(1, Math.min(200, linkExpansionConfig.maxLinksPerNode)),
      });
      const list = expanded.map((item) => ({ id: item.id, rank: item.rank }));
      sotaDiagnostics!.linkExpansionCount = list.length;
      sotaDiagnostics!.linkExpansionLinkCount = links.length;
      sotaDiagnostics!.linkExpansionFactCount = facts.length;
      sotaDiagnostics!.linkExpansionCooccurrenceCount = links.filter((link) => link.kind === "entity_cooccurrence").length;
      sotaDiagnostics!.linkExpansionSemanticCount = links.filter((link) => link.kind === "semantic_knn").length;
      sotaDiagnostics!.linkExpansionTemporalCount = links.filter((link) => link.kind === "temporal_proximity").length;
      sotaDiagnostics!.linkExpansionCausalCount = links.filter((link) => link.kind === "causal").length;
      if (list.length > 0) { fusionInput.linkExpansion = list; fusionWeights.linkExpansion = SOTA_FUSION_WEIGHTS.linkExpansion; }
    }
    if (sota.bm25) {
      // First-stage shaping for this channel only (chunk/claim keep sotaQueryTokens): heading tokens of the statements the
      // question names plus a boost for units headed by them, and figure labels made matchable. All are inert unless the
      // question names a statement or cites a figure, so any other question scores exactly as before.
      const bm25QueryTokens = concept.statementTokens.length > 0 ? [...sotaQueryTokens, ...concept.statementTokens] : sotaQueryTokens;
      const list = bm25List(bm25QueryTokens, poolUnits, sota.titleMention, sota.titleLink ? { question } : undefined, question, concept.statementTokens).slice(0, sotaChannelLimit);
      sotaDiagnostics!.bm25Count = list.length;
      if (list.length > 0) { fusionInput.bm25 = list; fusionWeights.bm25 = SOTA_FUSION_WEIGHTS.bm25; }
    }
    if (sota.exact) {
      const list = exactList(extractExactTerms(question), poolUnits).slice(0, sotaChannelLimit);
      sotaDiagnostics!.exactCount = list.length;
      if (list.length > 0) { fusionInput.exact = list; fusionWeights.exact = SOTA_FUSION_WEIGHTS.exact; }
    }
    if (sota.dates) {
      // The question's own date outranks the run-level configured anchor (one static date cannot be
      // right for every question of a run); a raw benchmark date ("2023/03/25 (Sat) 17:18") is normalised.
      const dateAnchor = resolveTemporalAnchor({ questionDate: input.questionDate, configuredAnchor: sota.dates.anchorDate });
      sotaDiagnostics!.dateAnchorSource = dateAnchor.source;
      sotaDiagnostics!.dateAnchorDisagreement = dateAnchor.disagreement;
      const channel = dateChannel(question, dateAnchor.anchorDate ?? sota.dates.anchorDate, poolUnits, new Map(lexicalIds.map((id, index) => [id, index + 1])), { extended: sota.dates.extended === true, sessionTier: sota.dates.sessionTier === true });
      const list = channel.list.slice(0, sotaChannelLimit);
      sotaDiagnostics!.dateCount = list.length;
      sotaDiagnostics!.dateMode = channel.mode;
      sotaDiagnostics!.matchedDateExpressions = channel.ranges.map((range) => range.matchedText);
      if (list.length > 0 && channel.weight > 0) { fusionInput.date = list; fusionWeights.date = channel.weight; }
    }
    if (sota.chunk) {
      const list = chunkChannel(sotaQueryTokens, poolUnits, sotaChannelLimit);
      sotaDiagnostics!.chunkCount = list.length;
      if (list.length > 0) { fusionInput.chunk = list; fusionWeights.chunk = SOTA_FUSION_WEIGHTS.chunk; }
    }
    if (sota.claim) {
      const list = claimChannel(sotaQueryTokens, poolUnits, seedClaimIds, sotaChannelLimit);
      sotaDiagnostics!.claimCount = list.length;
      if (list.length > 0) { fusionInput.claim = list; fusionWeights.claim = SOTA_FUSION_WEIGHTS.claim; }
    }
    if (sota.entity) {
      const list = entityChannel(question, poolUnits, seedEntityIds, sotaChannelLimit);
      sotaDiagnostics!.entityCount = list.length;
      if (list.length > 0) { fusionInput.entity = list; fusionWeights.entity = SOTA_FUSION_WEIGHTS.entity; }
    }
    if (sessionTiers?.aggregate) {
      // Session aggregation channel (session-channels.ts R2) reads the pool only; user turns are scored unless the
      // question asks what the assistant said.
      const sessionUnits = poolUnits.map((unit) => ({ id: unit.id, text: unit.text, documentId: unit.documentId }));
      const aggregate = sessionAggregateList(sotaQueryTokens, sessionUnits, { userOnly: !questionAsksAboutAssistant(question), sessionLimit: sessionTiers.sessionLimit });
      sotaDiagnostics!.sessionAggregateCount = aggregate.list.length;
      sotaDiagnostics!.sessionMatchedCount = aggregate.matchedSessionCount;
      if (aggregate.list.length > 0) { fusionInput.session = aggregate.list; fusionWeights.session = SOTA_FUSION_WEIGHTS.session; }
    }
    fused = fuseMultiSignalChannels(fusionInput, {
      k: sotaRrfK,
      perChannelLimit: Math.max(sotaChannelLimit, candidateLimit),
      weights: fusionWeights,
    });
    if (sessionTiers?.hop) {
      // Session hop (R3) is an additive score boost on the fused ranking, seeded by its own top sessions. It never
      // adds a list and never touches a seed session, so it cannot demote one.
      const sessionUnits = poolUnits.map((unit) => ({ id: unit.id, text: unit.text, documentId: unit.documentId }));
      const keyOfUnit = new Map(sessionUnits.map((unit) => [unit.id, sessionKeyOf(unit)]));
      const hop = sessionHopSimilarity(
        sessionUnits,
        fused.map((item) => ({ id: item.id, score: item.fusedScore })),
        { userOnly: !questionAsksAboutAssistant(question), hopSeeds: sessionTiers.hopSeeds },
      );
      const boosted = applySessionHopBoost(fused, hop, (id) => keyOfUnit.get(id), { hopBoost: sessionTiers.hopBoost });
      sotaDiagnostics!.sessionHopSeedCount = hop.seedSessionCount;
      sotaDiagnostics!.sessionHopCount = boosted.boostedUnitCount;
      fused = boosted.fused;
    }
  }

  // Text is fetched once, here, for only the fused survivors -- ranking ran on IDs alone,
  // which is exactly what makes RRF cheap.
  const fusedTopLimit = sota
    ? Math.max(candidateLimit, sotaDiagnostics!.expandedPoolCount + sotaDiagnostics!.pprCount + sotaDiagnostics!.linkExpansionCount)
    : candidateLimit;
  const fusedTop = fused.slice(0, fusedTopLimit);
  const hydrated = await loadUnitsByIds(
    input.workspaceKey,
    compileRunId,
    fusedTop.map((item) => item.id),
  );
  if (!hydrated.ok) return { ok: false, code: hydrated.code };
  // Every id here was admitted above; this is the per-unit rule once more, on the row itself.
  const units = projection ? hydrated.value.filter((unit) => projectionAdmits(projection, [unit.documentId])) : hydrated.value;
  const documentIds = [...new Set(units.map(unit => unit.documentId))];
  const sourceAccess = await checkConnectorSourceAccess(input.workspaceKey, documentIds);
  if (!sourceAccess.ok) return sourceAccess;
  // Before any unit text reaches the reranker provider or the caller.
  {
    const refused = await derivedCustomerDataRefusal(input.workspaceKey, documentIds);
    if (refused) return { ok: false, code: refused.code };
  }
  const unitById = new Map(units.map((unit) => [unit.unitId, unit]));

  // --- Temporal rerank context ---------------------------------------------------------
  // Patch 2 activates only when at least one hydrated unit carries valid-time metadata.
  // An undated corpus keeps the exact previous path: unchanged reranker input, unchanged
  // topK, unchanged ordering, unchanged request/response shape.
  const hasTemporalMetadata = units.some((unit) => unit.validFrom !== null || unit.validTo !== null);
  const questionTimeRange = hasTemporalMetadata
    ? parseQueryTimeRange(question, resolveTemporalAnchor({ questionDate: input.questionDate, configuredAnchor: sotaConfig?.dates?.anchorDate }).anchorDate)
    : null;
  const temporalMetadataUnitCount = units.filter((unit) => unit.validFrom !== null || unit.validTo !== null).length;
  const supersededUnitCount = units.filter((unit) => unit.validTo !== null).length;
  const invertedIntervalCount = units.filter((unit) => unit.invertedValidityInterval).length;
  let temporalBoostApplied = false;
  let temporalBoostedUnitCount = 0;

  // --- Rerank --------------------------------------------------------------------------
  let rerankerApplied = false;
  let orderedIds: string[];
  const scoreById = new Map<string, number | null>();
  // Reranker (or baseline fused) top-K, taken before post-rerank RRF overwrites orderedIds.
  // Stubs (< 20 chars, e.g. "Hey Caroline", "FIG") never consume an anchor slot.
  let semanticAnchorIds: string[] = [];
  const isAnchorEligible = (id: string): boolean => (unitById.get(id)?.text ?? "").trim().length >= 20;
  const pickSemanticAnchors = (ids: readonly string[], count = semanticAnchorK): string[] => distinctSourceAnchors
    ? pickDistinctSourceAnchors(ids, {
        count,
        scanDepth: distinctSourceAnchors.scanDepth,
        sourceOf: (id) => unitById.get(id)?.documentId,
        eligible: isAnchorEligible,
      })
    : ids.filter(isAnchorEligible).slice(0, count);

  const hasSotaSignal = sotaDiagnostics !== undefined && (
    sotaDiagnostics.bm25Count > 0
    || sotaDiagnostics.exactCount > 0
    || sotaDiagnostics.dateCount > 0
    || sotaDiagnostics.chunkCount > 0
    || sotaDiagnostics.claimCount > 0
    || sotaDiagnostics.entityCount > 0
    || sotaDiagnostics.pprCount > 0
    || sotaDiagnostics.linkExpansionCount > 0
    || sotaDiagnostics.structure2Count > 0
    || sotaDiagnostics.subQuestionCount > 0
    || sotaDiagnostics.bridgeRounds > 0
  );

  // Policy rrf1 (sota.rerankerFusion): only the first-pass head is reranked and fused (the measured K); the rest follows in first-pass order.
  const firstPassIds = fusedTop.map((item) => item.id).filter((id) => unitById.has(id));
  const rerankedHead = rerankerFusion ? new Set(firstPassIds.slice(0, rerankerFusion.depth)) : null;

  // TAVONEL_RETRIEVAL_MAX_PASSAGE_RRF (carried by the adapter): every fused candidate keeps its reranker
  // rank, which is then RRF-fused with the first-pass rank. No per-session cut. An explicit rrf1 arm wins.
  const passageFusion = !rerankerFusion && input.reranker?.maxPassageRrf === true;

  if (input.reranker) {
    const outcome = await rerankWithFallback(
      input.reranker,
      concept.retrievalQuery,
      fusedTop
        .filter((item) => unitById.has(item.id) && (rerankedHead === null || rerankedHead.has(item.id)))
        .map((item) => {
          const unit = unitById.get(item.id);
          return {
            id: item.id,
            // The [Date: ...] prefix exists only in the reranker input; stored unit text and
            // the ContextPacket carry the original text unchanged.
            text: unit ? buildRerankText({ text: unit.text, validFrom: unit.validFrom, validTo: unit.validTo }) : "",
            fusedRank: item.fusedRank,
          };
        }),
      // The reranker already scores every fused candidate (the hosted adapter chunks
      // at its 32-text cap); slicing to the context limit here threw away ranks
      // contextLimit+1..candidateLimit that World Gate backfill, entity tiers, post-rerank
      // SOTA RRF fusion, MMR deduplication, and reserved facet slots select from, at no saving.
      // A temporally annotated corpus needs the same full list so the bounded temporal boost
      // can reorder across the old contextLimit boundary.
      {
        topK: passageFusion || facetOn || sota !== null || hasTemporalMetadata ? fusedTop.length : contextLimit,
        attemptLifecycle: lifecycle("reranker", concept.retrievalQuery),
      },
    );
    rerankerApplied = outcome.rerankerApplied;
    if (!outcome.rerankerApplied && outcome.reason) degradations.push(`reranker not applied: ${outcome.reason}`);
    orderedIds = outcome.ranked.map((item) => item.id);
    // Bounded multiplicative temporal boost (Patch 2A): relevance * factor in [0.81, 1.21].
    // Runs on the reranker ranking so the boosted order feeds the World Gate, anchor
    // selection and post-rerank RRF. Skipped when the provider degraded (null scores).
    if (rerankerApplied && hasTemporalMetadata && outcome.ranked.every((item) => item.rerankerScore !== null)) {
      const boosted = applyTemporalBoost(
        outcome.ranked.map((item) => ({
          id: item.id,
          rerankerScore: item.rerankerScore as number,
          validFrom: unitById.get(item.id)?.validFrom ?? null,
          validTo: unitById.get(item.id)?.validTo ?? null,
        })),
        {
          now: input.now ?? new Date(),
          queryTimeRange: questionTimeRange,
          probabilityScores: input.reranker.temporalProbabilityScores === true,
        },
      );
      temporalBoostApplied = true;
      temporalBoostedUnitCount = boosted.length;
      orderedIds = boosted.map((item) => item.id);
    }
    semanticAnchorIds = pickSemanticAnchors(orderedIds);
    for (const item of outcome.ranked) scoreById.set(item.id, item.rerankerScore);

    // Post-rerank RRF (k=60): fuse the cross-encoder ranking with all active SOTA/base
    // channels so strong multi-signal evidence from BM25/Exact/Chunk/Claim/Entity/Date/Multihop
    // genuinely lifts new top-K candidates instead of being overwritten by cross-encoder order alone.
    // Not under rrf1: that policy fuses the single first-pass rank with the reranker rank itself (below), which is the measured arm.
    if (sota && rerankerApplied && hasSotaSignal && !rerankerFusion && !passageFusion) {
      const rerankerList = toRankedList(orderedIds);
      const postRerankFused = fuseMultiSignalChannels(
        { ...fusionInput, reranker: rerankerList },
        {
          k: sotaRrfK,
          perChannelLimit: Math.max(sotaChannelLimit, contextLimit),
          weights: { ...fusionWeights, reranker: SOTA_FUSION_WEIGHTS.reranker },
        },
      );
      const admittedSet = new Set(orderedIds);
      const postRerankIds = postRerankFused.map((item) => item.id).filter((id) => admittedSet.has(id));
      const postRerankSet = new Set(postRerankIds);
      const tailIds = orderedIds.filter((id) => !postRerankSet.has(id));
      if (postRerankIds.length > 0) {
        orderedIds = [...postRerankIds, ...tailIds];
        fused = postRerankFused;
      }
    }
  } else {
    degradations.push("reranker not applied: no reranker configured");
    orderedIds = fusedTop.filter((item) => unitById.has(item.id)).map((item) => item.id);
    semanticAnchorIds = pickSemanticAnchors(orderedIds);
  }

  // Policy rrf1: equal-weight RRF of the first-pass rank and the reranker rank over the head, ahead of the one-unit-per-session cut.
  // A reranker that did not run leaves the plain first-pass order (and says so); it never leaves a truncated candidate list.
  if (rerankerFusion) {
    if (rerankerApplied) {
      orderedIds = fuseRerankerRrf1(firstPassIds, orderedIds, rerankerFusion.depth);
    } else {
      orderedIds = firstPassIds;
      degradations.push("sota reranker fusion skipped: reranker not applied");
    }
    semanticAnchorIds = pickSemanticAnchors(orderedIds);
    sotaDiagnostics!.rerankerFusionApplied = rerankerApplied;
    sotaDiagnostics!.rerankerFusionDepth = Math.min(rerankerFusion.depth, firstPassIds.length);
  }

  // A reranker that did not run already left the first-pass order.
  if (passageFusion && rerankerApplied) {
    orderedIds = fuseRerankerRrf1(firstPassIds, orderedIds, firstPassIds.length);
    semanticAnchorIds = pickSemanticAnchors(orderedIds);
  }

  // A provider call can take time. Recheck before releasing context after reranking.
  const sourceAccessNow = await checkConnectorSourceAccess(input.workspaceKey, documentIds);
  if (!sourceAccessNow.ok) return sourceAccessNow;
  {
    const refused = await derivedCustomerDataRefusal(input.workspaceKey, documentIds);
    if (refused) return { ok: false, code: refused.code };
  }

  // --- World Gate ----------------------------------------------------------------------
  // The active world for this request is already resolved by the caller (world-store), so
  // the lookup is a constant here rather than a per-unit query: every unit in this run was
  // compiled against input.worldManifestDigest by construction, and the gate re-checks it
  // anyway because a unit reaching this point from another world would be a bug that must
  // fail closed, not be trusted.
  const gateCandidates = orderedIds
    .map((id) => unitById.get(id))
    .filter((unit): unit is NonNullable<typeof unit> => unit !== undefined)
    .map((unit) => ({
      unitId: unit.unitId,
      workspaceKey: input.workspaceKey,
      collectionId: input.collectionId,
      worldManifestDigest: input.worldManifestDigest,
      evidenceIds: unit.evidenceIds,
    }));

  const gated = applyWorldGate(input.workspaceKey, gateCandidates, () => input.worldManifestDigest);

  /*
    Entity terms first (WO-ASK-0, ask-evidence-window.ts rule 1), judged over every hydrated
    candidate by document. A stable sort: within each tier the fused/reranked order stands, and
    when the question has no entity term every tier is 0 and nothing moves. Every eligible unit was
    hydrated (gateCandidates reads unitById), so its tokens exist.
  */
  const terms = questionTerms(question);
  const tokensOf = new Map(units.map(unit => [unit.unitId, new Set(tokens(unit.text))]));
  const entities = entityTerms(terms, units.map(unit => ({ source: unit.documentId, tokens: tokensOf.get(unit.unitId)! })));
  const tierOf = new Map(gated.eligible.map(candidate => [candidate.unitId, entityTier(entities, tokensOf.get(candidate.unitId)!)]));
  // oneUnitPerSession measured on LME-S: the entity tier ranks units by question-word overlap, which pushes
  // evidence sessions out of the top-K ("before the Air Fryer"-type questions). Keep the fused order.
  // Mirrors the `!selection` guard of sessionSelection: facetExpansion still takes the tiered path.
  const keepFusedOrder = !expansion && sota?.oneUnitPerSession === true;
  const eligibleRanked = keepFusedOrder
    ? [...gated.eligible]
    : [...gated.eligible].sort((left, right) => tierOf.get(right.unitId)! - tierOf.get(left.unitId)!);
  // Label-only entity-view units ("OI", "Activision Blizzard") and bare greeting fragments
  // ("Hey John") carry no evidence but match question entity terms and consume reader slots
  // (Wave 2 R4: q-c03 3 of 9, locomo_c04_q015 2 of 10, locomo_c07_q000 1 of 8). Under the SOTA
  // measurement arm, prefer substantive candidates; a corpus holding only stubs keeps its
  // unfiltered list. OFF-arm behavior is unchanged.
  const eligible = sota !== null
    ? preferSubstantiveReaderCandidates(eligibleRanked, (candidate) => {
      const unit = unitById.get(candidate.unitId);
      return { unitType: unit?.unitType ?? "", text: unit?.text ?? "" };
    })
    : eligibleRanked;

  // --- ContextPacket -------------------------------------------------------------------
  const lexicalRankOf = new Map(lexicalIds.map((id, index) => [id, index + 1]));
  const denseRankOf = new Map(denseIds.map((id, index) => [id, index + 1]));
  const structureRankOf = new Map(structureIds.map((id, index) => [id, index + 1]));

  /*
    Final selection (context-selection.ts): ranked order fills most slots; a bounded
    number of reserved slots go to facet winners below the cut so a list/count/shared
    answer keeps coverage of every facet instead of near-duplicates of the strongest
    hit. Unspent slots backfill in ranked order, so a question with no facet winner
    gets exactly the old top-K.
  */
  const selection = expansion ? selectContextUnits(
    eligible.map((candidate) => {
      const unit = unitById.get(candidate.unitId);
      const tokenSet = tokensOf.get(candidate.unitId)!;
      return {
        unitId: candidate.unitId,
        text: unit?.text ?? "",
        facetRank: facetRankOf.get(candidate.unitId) ?? null,
        entityMentions: expansion.namedEntities.filter((entity) => tokenSet.has(entity)),
        tokenSet,
      };
    }),
    contextLimit,
    expansion.shape,
    expansion.namedEntities,
  ) : null;
  const eligibleById = new Map(eligible.map((candidate) => [candidate.unitId, candidate]));
  const fusedScoreById = new Map(fused.map((item) => [item.id, item.fusedScore]));
  const packingRequested = !selection && sota !== null && packing !== null;
  const activePacking = packingRequested && rerankerApplied ? packing : null;
  if (packingRequested && !rerankerApplied) {
    degradations.push("sota anchor packing skipped: reranker not applied");
  }
  // MMR also runs under packing: its selection is the backfill order below tau_min.
  // sota.oneUnitPerSession replaces MMR (the measured control never ran MMR): the two would pick different top-K sets.
  const runSotaMmr = !selection && sota !== null && sota.oneUnitPerSession !== true && (
    sota.mmr === true
    || (typeof sota.mmr === "object" && sota.mmr !== null)
    || (sota.mmr === undefined && hasSotaSignal && eligible.length > contextLimit)
  );
  const selectSotaMmr = () => {
    const mmrConfig = typeof sota!.mmr === "object" && sota!.mmr !== null ? sota!.mmr : {};
    return selectDiverseMmr(
      eligible.map((candidate, index) => {
        const unit = unitById.get(candidate.unitId);
        const tierBoost = (tierOf.get(candidate.unitId) ?? 0) * 0.05;
        const baseRel = fusedScoreById.get(candidate.unitId) ?? (1 / (sotaRrfK + index + 1));
        return {
          id: candidate.unitId,
          text: unit?.text ?? "",
          relevanceScore: baseRel + tierBoost,
          documentId: unit?.documentId,
          tokenSet: tokensOf.get(candidate.unitId),
        };
      }),
      {
        limit: contextLimit,
        pinnedIds: semanticAnchorIds.filter((id) => eligibleById.has(id)),
        ...(mmrConfig.lambda !== undefined ? { lambda: mmrConfig.lambda } : {}),
        ...(mmrConfig.nearDuplicateThreshold !== undefined ? { nearDuplicateThreshold: mmrConfig.nearDuplicateThreshold } : {}),
      },
    );
  };
  const mmrResult = runSotaMmr ? selectSotaMmr() : null;
  if (mmrResult) sotaDiagnostics!.mmrDeferredCount = mmrResult.deferredDuplicateIds.length;
  // Opt-in one-unit-per-session selection over the ranked eligible list (units with no document count as their own session).
  const sessionSelection = !selection && sota?.oneUnitPerSession === true
    ? selectOneUnitPerSession(
      eligible.map((candidate) => ({ id: candidate.unitId, sessionId: unitById.get(candidate.unitId)?.documentId })),
      contextLimit,
    )
    : null;
  if (sessionSelection) sotaDiagnostics!.oneUnitPerSessionBackfilled = sessionSelection.backfilledCount;
  let picked: typeof eligible;
  // Units packed in a shortened form (anchor packing, budget pressure only); replaces the unit text in the packet.
  const compactedTextByUnitId = new Map<string, string>();
  // Budget windows chosen by anchor packing (packing.windowToBudget): unit id -> verbatim excerpt.
  let packedExcerpts: Readonly<Record<string, string>> = {};
  if (selection) {
    picked = selection.unitIds.map((unitId) => eligibleById.get(unitId)!);
  } else if (activePacking) {
    let embeddings = new Map<string, number[]>();
    const eligibleIds = eligible.map((candidate) => candidate.unitId);
    if (eligibleIds.length > 0) {
      const loaded = await loadRetrievalEmbeddings({
        workspaceKey: input.workspaceKey,
        retrievalProfileId: input.profile.id,
        unitIds: eligibleIds,
      });
      if (loaded.ok) embeddings = loaded.value;
      else degradations.push(`sota anchor packing embeddings skipped: ${loaded.code}`);
    }
    // One winner per decomposed aspect (sub-question / formula operand): the best eligible unit of that aspect's own
    // lexical + dense lists. Packed right after the anchors so a multi-part question keeps a unit per part.
    const aspectIds = pickAspectWinners(
      subResults.map((result) => [result.lexical.ok ? result.lexical.value : [], result.dense]),
      new Set(eligible.map((candidate) => candidate.unitId)),
      { exclude: new Set(semanticAnchorIds) },
    );
    // Terms a compacted unit is trimmed toward: the question, every aspect and the matched concept's aliases.
    const compactionTerms = [...new Set([
      ...searchTokens,
      ...subQuestions.flatMap((sub) => expandedTokens(sub)),
      ...concept.lexicalTokens,
    ])];
    const packed = selectAnchorPacked(
      eligible.map((candidate) => {
        const unit = unitById.get(candidate.unitId);
        return {
          id: candidate.unitId,
          text: unit?.text ?? "",
          rerankScore: scoreById.get(candidate.unitId) ?? null,
          embedding: embeddings.get(candidate.unitId) ?? null,
        };
      }),
      {
        anchorIds: semanticAnchorIds.filter((id) => eligibleById.has(id)),
        aspectIds,
        compact: (id, fits) => {
          const unit = unitById.get(id);
          if (!unit) return null;
          // Dated conversation turns carry query-time date annotation applied to their full text; never shorten them.
          if (hasUnannotatedRelativeDateExpression(unit.text) || locomoTurnLabels(unit.text).length > 0) return null;
          // Shortened from the reader's presentation of the unit (table labels already filled per row).
          return compactUnitForBudget(normalizeMarkdownTablesForReader(unit.text), compactionTerms, fits);
        },
        tokenBudget: activePacking.tokenBudget,
        tauMin: activePacking.tauMin,
        duplicateCosineThreshold: activePacking.duplicateCosineThreshold,
        limit: contextLimit,
        // The MMR top-K is packed right after the anchors ahead of tau_min, and
        // fills any free slots left by duplicate/budget drops.
        backfillIds: sessionSelection?.selectedIds ?? mmrResult?.selectedIds ?? [],
        ...(activePacking.windowToBudget ? { windowToBudget: true, query: searchQuestion } : {}),
      },
    );
    sotaDiagnostics!.packingApplied = true;
    sotaDiagnostics!.packingSelectedCount = packed.selectedIds.length;
    sotaDiagnostics!.packingAnchorsSelected = packed.anchorsSelected.length;
    sotaDiagnostics!.packingUsedTokens = packed.usedTokens;
    sotaDiagnostics!.packingDroppedByTauMin = packed.droppedByTauMinIds.length;
    sotaDiagnostics!.packingDroppedByDuplicate = packed.droppedByDuplicateIds.length;
    sotaDiagnostics!.packingDroppedByBudget = packed.droppedByBudgetIds.length;
    if (activePacking.windowToBudget) {
      packedExcerpts = packed.excerptsById;
      sotaDiagnostics!.packingWindowedCount = Object.keys(packed.excerptsById).length;
    }
    picked = packed.selectedIds.map((unitId) => eligibleById.get(unitId)!);
    for (const [unitId, text] of Object.entries(packed.compactedTextById)) compactedTextByUnitId.set(unitId, text);
  } else if (sessionSelection) {
    picked = sessionSelection.selectedIds.map((unitId) => eligibleById.get(unitId)!);
  } else if (mmrResult) {
    picked = mmrResult.selectedIds.map((unitId) => eligibleById.get(unitId)!);
  } else {
    picked = eligible.slice(0, contextLimit);
  }
  /*
    Session evidence selection (sota.sessionChannels evidence / depth, session-channels.ts R4/R5): the unit shown for a
    selected session is the one whose user turns cover the most question terms, and with depth the window is the best
    unit of each of the first sessions followed by their second and third units. Anchor packing owns a token budget and
    compacted texts, so it is left alone (reported as a degradation) rather than swapped under its budget.
  */
  if (sessionTiers && (sessionTiers.evidence || sessionTiers.depth)) {
    if (activePacking) {
      degradations.push("sota session evidence selection skipped: anchor packing active");
    } else {
      const sessionCandidates = eligible.map((candidate) => {
        const unit = unitById.get(candidate.unitId);
        return { id: candidate.unitId, text: unit?.text ?? "", documentId: unit?.documentId };
      });
      const pickedBefore = picked.map((candidate) => candidate.unitId);
      let pickedAfter = pickedBefore;
      if (sessionTiers.depth) {
        const window = composeSessionFirstWindow(question, searchTokens, pickedBefore, sessionCandidates, {
          limit: contextLimit,
          windowSessions: sessionTiers.windowSessions,
        });
        pickedAfter = window.ids;
        sotaDiagnostics!.sessionWindowSessions = window.sessionCount;
      } else {
        const repicked = repickEvidenceUnits(question, searchTokens, pickedBefore, sessionCandidates);
        pickedAfter = repicked.ids;
        sotaDiagnostics!.sessionEvidenceSwaps = repicked.swapped;
      }
      picked = pickedAfter.map((unitId) => eligibleById.get(unitId)!);
    }
  }
  // The cut is the last unit selected by rank, captured BEFORE chronological packing:
  // packet order answers "in what order should the reader read this?", not "who was last
  // in by rank?", and the two diverge only when valid-time metadata is present.
  const cutoffCandidate = picked[picked.length - 1];

  /*
    Chronological packing before the reader (Patch 2B): dated units oldest -> newest, then
    undated units in ranked order. Stable and the identity when no selected unit has a
    validFrom, so undated corpora keep the ranked packet order unchanged.
  */
  const packed = hasTemporalMetadata
    ? orderForReader(picked.map((candidate) => ({
        candidate,
        validFrom: unitById.get(candidate.unitId)?.validFrom ?? null,
      }))).map((entry) => entry.candidate)
    : picked;
  const packingReordered = hasTemporalMetadata && packed.some((candidate, index) => candidate.unitId !== picked[index]?.unitId);
  const temporalDiagnostics: TemporalDiagnostics | undefined = hasTemporalMetadata || invertedIntervalCount > 0
    ? {
        temporalMetadataUnitCount,
        supersededUnitCount,
        invertedIntervalCount,
        questionTimeRangePresent: questionTimeRange !== null,
        boostApplied: temporalBoostApplied,
        boostedUnitCount: temporalBoostedUnitCount,
        chronologicalPackingApplied: hasTemporalMetadata,
        chronologicalPackingReordered: packingReordered,
      }
    : undefined;

  /*
    Query-time relative-date backfill for worlds compiled before #496's compile-time annotation.
    When the date arm is on, a selected section chunk that still carries an unannotated relative
    expression ("last week") resolves it from its own session heading, or -- when the heading
    landed in another chunk (the LoCoMo Session 5 heading and D5:1 turn are separate chunks in
    the indexed world) -- from the governing heading of the same document's preceding section
    chunks. The resolved range is added to the packet text exactly as compile-time annotation
    would have written it ("last week [2022-04-04..2022-04-10]" for locomo_c06_q010).
    Gated on the SOTA date arm and applied to packet text only: off-flag behavior, ranking and
    stored unit text are untouched; a failed lookup degrades to the unannotated text.
  */
  const annotatedTextByUnitId = new Map<string, string>();
  if (sota?.dates !== undefined) {
    const pending: Array<{ unit: StoredUnitRow; selfNormalized: string; needsLookup: boolean }> = [];
    // Undated LoCoMo turn chunks whose session heading or leading-turn speaker landed in
    // another OCR chunk: recover them from the document's section chunks (locomo_c07_q000
    // distractor sessions, locomo_c04_q015's headless "Anthony and I..." turn fragment).
    const pendingContext: Array<{ unit: StoredUnitRow; heading: boolean; speaker: boolean }> = [];
    const ISO_DATE_IN_TEXT = /\d{4}-\d{2}-\d{2}/u;
    for (const candidate of packed) {
      const unit = unitById.get(candidate.unitId);
      if (!unit || unit.unitType !== "section") continue;
      if (hasUnannotatedRelativeDateExpression(unit.text)) {
        const selfNormalized = normalizeTemporalTextWithReferenceDates(unit.text, null).text;
        pending.push({ unit, selfNormalized, needsLookup: hasUnannotatedRelativeDateExpression(selfNormalized) });
        continue;
      }
      // Chunks that already carry an inline ISO date (compile-time annotation) are self-dating;
      // their packet text stays byte-identical.
      if (ISO_DATE_IN_TEXT.test(unit.text)) continue;
      const labels = locomoTurnLabels(unit.text);
      if (labels.length === 0) continue;
      const sessions = locomoSessionNumbersFromTurnLabels(unit.text);
      const hasOwnHeading = sessions.length === 1
        && extractSessionReferences(unit.text).some((reference) => reference.sessionNumber === sessions[0]);
      const heading = sessions.length === 1 && !hasOwnHeading;
      const speaker = !startsWithLocomoTurnLabel(unit.text) && labels[0]!.turnNumber > 1;
      if (heading || speaker) pendingContext.push({ unit, heading, speaker });
    }
    /*
      One bounded look-back per (document, page), not one per document at its highest page.
      loadSectionChunksForDocument returns the newest pages first and stops at
      MAX_SECTION_LOOKBACK_ROWS, so a single load up to a document's highest selected page
      returns only the chunks nearest that page. Wave 2 R5 locomo_c06_q010: D5:1 (page 4) was
      packed beside D31 chunks (pages 25-26); the shared load went up to page 26, returned the
      newest pages only, and never saw the "Session 5 -- 12 April, 2022" heading on page 4, so
      "last week" stayed unresolved (R3, before #533 let pendingContext chunks raise the shared
      page, resolved it). Each unit now looks back from its own page, so a far-later selected
      chunk cannot push its neighbours' headings out of the window.
    */
    const lookbackKey = (unit: StoredUnitRow): string | null => {
      const page = unit.pageNumber1;
      if (page === null || !Number.isInteger(page) || page < 1) return null;
      return `${unit.documentId}\u0000${page}`;
    };
    const lookbackTargets = new Map<string, { documentId: string; upToPageNumber1: number }>();
    const noteLookback = (unit: StoredUnitRow) => {
      const key = lookbackKey(unit);
      if (key === null) return;
      lookbackTargets.set(key, { documentId: unit.documentId, upToPageNumber1: unit.pageNumber1! });
    };
    for (const entry of pending) {
      if (entry.needsLookup) noteLookback(entry.unit);
    }
    for (const entry of pendingContext) noteLookback(entry.unit);
    const chunksByLookback = new Map<string, Awaited<ReturnType<typeof loadSectionChunksForDocument>>>();
    await Promise.all([...lookbackTargets].map(async ([key, target]) => {
      chunksByLookback.set(key, await loadSectionChunksForDocument({
        workspaceKey: input.workspaceKey,
        compileRunId,
        documentId: target.documentId,
        upToPageNumber1: target.upToPageNumber1,
      }));
    }));
    const lookbackFor = (unit: StoredUnitRow) => {
      const key = lookbackKey(unit);
      return key === null ? undefined : chunksByLookback.get(key);
    };
    for (const entry of pending) {
      let text = entry.selfNormalized;
      const page = entry.unit.pageNumber1;
      if (entry.needsLookup && page !== null && Number.isInteger(page) && page >= 1) {
        const loaded = lookbackFor(entry.unit);
        if (loaded && !loaded.ok) {
          const degradation = `sota session heading lookup skipped: ${loaded.code}`;
          if (!degradations.includes(degradation)) degradations.push(degradation);
        } else if (loaded?.ok) {
          const fallback = recoverReferenceDate(entry.unit, loaded.value);
          if (fallback !== null) text = normalizeTemporalTextWithReferenceDates(entry.unit.text, fallback).text;
        }
      }
      if (text !== entry.unit.text) annotatedTextByUnitId.set(entry.unit.unitId, text);
    }
    for (const entry of pendingContext) {
      const page = entry.unit.pageNumber1;
      if (page === null || !Number.isInteger(page) || page < 1) continue;
      const loaded = lookbackFor(entry.unit);
      if (!loaded) continue;
      if (!loaded.ok) {
        const degradation = `sota session heading lookup skipped: ${loaded.code}`;
        if (!degradations.includes(degradation)) degradations.push(degradation);
        continue;
      }
      const header: string[] = [];
      if (entry.heading) {
        const recovered = recoverSessionHeading(entry.unit.text, loaded.value);
        if (recovered !== null) header.push(`[Session ${recovered.sessionNumber} — ${recovered.referenceDate}]`);
      }
      if (entry.speaker) {
        const recovered = recoverLeadingTurnSpeaker(entry.unit.text, loaded.value);
        if (recovered !== null) header.push(`[${recovered.turnId} ${recovered.speaker} — continued]`);
      }
      if (header.length === 0) continue;
      annotatedTextByUnitId.set(entry.unit.unitId, `${header.join("\n")}\n${entry.unit.text}`);
    }
  }

  /*
    Query-time list-continuation stitching (Wave 2 R4 q-d02). The compiler can store a filing's
    list lead-in ("Cost of products sold increased as a percent to sales driven by:") and its
    bullet list as separate section chunks. When such a lead-in is packed, join the immediately
    following same-page section chunk(s) that continue the list in bbox reading order, so the
    reader sees the drivers rather than the bare colon line. Gated on SOTA arm activation and
    applied to packet text only: ranking, stored text and off-flag behavior are unchanged; a
    failed lookup or unusable bbox degrades to the lead-in text alone.
  */
  const continuationTextByUnitId = new Map<string, string>();
  if (sota !== null) {
    const packedIds = new Set(packed.map((candidate) => candidate.unitId));
    const leadInGroups = new Map<string, { documentId: string; pageNumber1: number; units: StoredUnitRow[] }>();
    for (const candidate of packed) {
      const unit = unitById.get(candidate.unitId);
      if (!unit || unit.unitType !== "section" || !isListLeadInFragment(unit.text)) continue;
      if (unit.pageNumber1 === null || !Number.isInteger(unit.pageNumber1) || unit.pageNumber1 < 1 || unit.bbox1000 === null) continue;
      const key = `${unit.documentId}\u0000${unit.pageNumber1}`;
      const group = leadInGroups.get(key) ?? { documentId: unit.documentId, pageNumber1: unit.pageNumber1, units: [] };
      group.units.push(unit);
      leadInGroups.set(key, group);
    }
    for (const group of leadInGroups.values()) {
      const loaded = await loadSectionChunksOnPage({
        workspaceKey: input.workspaceKey,
        compileRunId,
        documentId: group.documentId,
        pageNumber1: group.pageNumber1,
      });
      if (!loaded.ok) {
        const degradation = `sota section continuation skipped: ${loaded.code}`;
        if (!degradations.includes(degradation)) degradations.push(degradation);
        continue;
      }
      const chunks: StoredSectionChunk[] = loaded.value.map((chunk) => ({ ...chunk }));
      for (const unit of group.units) {
        if (!chunks.some((chunk) => chunk.unitId === unit.unitId)) {
          chunks.push({
            unitId: unit.unitId, documentId: unit.documentId, text: unit.text,
            pageNumber1: unit.pageNumber1, bbox1000: unit.bbox1000,
          });
        }
      }
      for (const unit of group.units) {
        const continuation = collectListContinuationText(
          { unitId: unit.unitId, text: unit.text, pageNumber1: unit.pageNumber1, bbox1000: unit.bbox1000 },
          chunks,
          { excludeUnitIds: packedIds },
        );
        if (continuation.text.length === 0) continue;
        const baseText = annotatedTextByUnitId.get(unit.unitId) ?? unit.text;
        continuationTextByUnitId.set(unit.unitId, `${baseText}\n${continuation.text}`);
      }
    }
  }

  /*
    Query-time OCR table-label presentation for worlds compiled before #526 (Wave 2 R4
    q-b08). Compile-time normalization in retrieval-units.ts only reaches units compiled
    after it shipped; the stored a31a40db unit still carries its merged first-column sensor
    labels on the wrong rows (1/9/13 instead of group starts 1/6/11), so "empty first cell
    continues the label above" binds 2.6/90 to Sensor 1 and 5.5/90 to Sensor 2. Re-align
    and fill each row's label in packet text only -- stored unit text, ranking and packing
    inputs are untouched, and ambiguous or ordinary tables pass through byte-for-byte.
  */
  const readerTextOf = (text: string): string => normalizeMarkdownTablesForReader(text);
  /*
    Packet text of a unit. A unit packing compacted keeps that compacted form. A unit packing cut to a budget window is handed to the reader as that
    window, which is what the budget was charged for. When the packet text was extended after
    packing (session heading, list continuation) the extended text is windowed to the same
    allowance rather than sent whole.
  */
  const packetTextOf = (unitId: string, unitText: string): string => {
    // Compaction (budget pressure) and windowing (windowToBudget) are exclusive: windowing admits every unit whole.
    const compacted = compactedTextByUnitId.get(unitId);
    if (compacted !== undefined) return compacted;
    const full = continuationTextByUnitId.get(unitId) ?? annotatedTextByUnitId.get(unitId) ?? unitText;
    const excerpt = packedExcerpts[unitId];
    if (excerpt === undefined) return full;
    if (full === unitText) return excerpt;
    return windowTextToTokens(full, searchQuestion, anchorPackingTokenCost(excerpt))?.text ?? excerpt;
  };

  const ranked: RankedRetrievalUnit[] = packed.map((candidate) => {
    const unit = unitById.get(candidate.unitId);
    return {
      unitId: candidate.unitId,
      text: readerTextOf(packetTextOf(candidate.unitId, unit?.text ?? "")),
      claimIds: unit?.claimIds ?? [],
      entityIds: unit?.entityIds ?? [],
      sourceVersionId: unit?.documentVersionKey ?? "",
      evidenceIds: candidate.evidenceIds,
      pageNumber1: unit?.pageNumber1 ?? null,
      bbox1000: unit?.bbox1000 ?? null,
      // The authority model (audit §12) is not implemented: units carry whatever the
      // compiler recorded, and "unclassified" is the honest value for a unit with none --
      // not a default that implies a classification decision was made.
      authority: unit?.authority ?? "unclassified",
      ...(unit?.sourceAnchor ? { sourceAnchor: unit.sourceAnchor } : {}),
      lexicalRank: lexicalRankOf.get(candidate.unitId),
      denseRank: denseRankOf.get(candidate.unitId),
      structureRank: structureRankOf.get(candidate.unitId),
      rerankerScore: scoreById.get(candidate.unitId) ?? undefined,
    };
  });

  /*
    Read off the ranked selection, not recomputed from the packed packet: `cutoffCandidate`
    IS the last unit rank admitted, so the two cannot disagree.
    `eligibleBeyondLimit` is how many the gate would have allowed that the context limit did not,
    which is what says whether raising the limit is even the lever.
  */
  const contextCutoff = cutoffCandidate
    ? {
        unitId: cutoffCandidate.unitId,
        lexicalRank: lexicalRankOf.get(cutoffCandidate.unitId) ?? null,
        denseRank: denseRankOf.get(cutoffCandidate.unitId) ?? null,
        structureRank: structureRankOf.get(cutoffCandidate.unitId) ?? null,
        rerankerScore: scoreById.get(cutoffCandidate.unitId) ?? null,
        eligibleBeyondLimit: Math.max(0, gated.eligible.length - picked.length),
      }
    : null;

  const abstentionReasons: string[] = [];
  if (ranked.length === 0) {
    abstentionReasons.push(
      windowExhausted ? PROJECTION_INCOMPLETE_REASON
      : gated.rejected.length > 0
        ? "every retrieved candidate was rejected by the World Gate"
        : activePacking && eligible.length > 0
          ? "every eligible candidate was dropped by anchor packing"
          : "no candidate survived retrieval for this question",
    );
  }

  return {
    ok: true,
    ...(input.includeValidFrom
      ? { validFromByUnitId: Object.fromEntries(ranked.map((item) => [item.unitId, unitById.get(item.unitId)?.validFrom ?? null])) }
      : {}),
    packet: buildContextPacket(ranked, {
      worldId: input.collectionId,
      worldVersion: input.worldStateId,
      retrievalProfile: input.profile.id,
      question,
      // Contradiction/held state (audit §13) requires the bitemporal claim model the
      // semantic compiler has not built yet. Returning [] is the honest value; fabricating
      // conflict detection from data that does not exist is not.
      heldConflicts: [],
      abstentionReasons,
    }),
    diagnostics: {
      compileRunId,
      retrievalProfileId: input.profile.id,
      worldManifestDigest: input.worldManifestDigest,
      queryTokens,
      lexicalCandidateCount: lexicalIds.length,
      denseCandidateCount: denseIds.length,
      structureCandidateCount,
      fusedCandidateCount: fused.length,
      rerankerApplied,
      ...(selection ? { facetQueryCount: facetPromises.length, facetCandidateCount: facetRankOf.size, reservedContextCount: selection.reservedUnitIds.length } : {}),
      ...(conceptMatched ? { conceptMatchCount: concept.matches.length, conceptLexicalCount: conceptIds.length } : {}),
      ...(sotaDiagnostics ? { sota: sotaDiagnostics } : {}),
      ...(temporalDiagnostics ? { temporal: temporalDiagnostics } : {}),
      ...(userTurnDiagnostics ? { userTurnDense: userTurnDiagnostics } : {}),
      gateRejections: gated.rejected,
      contextCutoff,
      degradations,
    },
  };
}
