import { createHash, timingSafeEqual } from "node:crypto";
import type { ContextPacket } from "./context-packet";
import { assertSotaReaderConfig, type SotaReaderConfig, type SotaReaderResult } from "./sota-reader";
import { COLLECTION_ID_PATTERN, WORKSPACE_ID_PATTERN } from "./immutable-keys";
import type { RetrievalDiagnostics } from "./retrieval-pipeline";
import { assertSotaWiringConfig, sotaActive, type SotaWiringConfig } from "./sota-wiring";

/*
  SOTAWIRE-MEASURE: the measurement-only door to `input.sota` (sota-wiring.ts).

  The production search and ask routes never set `sota`; this is the one place that does, and it exists
  only so a benchmark arm can be run against the real pipeline. It is closed unless ALL of these hold,
  checked in this order, each read from the process environment by NAME and absent from every deployed
  config in this repository (no env, vercel.json or workflow file names them):

    1. TAVONEL_SOTA_MEASUREMENT_ROUTE === "enabled"     else the route does not exist (404)
    2. TAVONEL_SOTA_MEASUREMENT_TOKEN, >= 32 chars      Bearer, compared as sha256 digests in constant time
    3. TAVONEL_SOTA_MEASUREMENT_WORKSPACES              comma list of bench workspace keys; a workspace
                                                        outside it is refused before any store is read

  Flag on with a missing token or an empty allow-list is a 503, never an open door.

  What it deliberately is not: no member principal, no trial/KQU metering, no billing. The bench
  workspace is read as a whole (owner-equivalent), so only workspaces that hold nothing but bench
  corpora may ever be listed. Source-access and derived-data gates still run inside the pipeline.
*/

export const SOTA_MEASUREMENT_ENV = Object.freeze({
  enable: "TAVONEL_SOTA_MEASUREMENT_ROUTE",
  token: "TAVONEL_SOTA_MEASUREMENT_TOKEN",
  workspaces: "TAVONEL_SOTA_MEASUREMENT_WORKSPACES",
  codeSha: "TAVONEL_SOTA_MEASUREMENT_CODE_SHA",
});

const MIN_TOKEN_LENGTH = 32;
const MAX_ALLOWED_WORKSPACES = 20;
export const SOTA_MEASUREMENT_MAX_BODY_BYTES = 4_096;
export const SOTA_MEASUREMENT_CODE_SHA_PLACEHOLDER = "UNPINNED_PLACEHOLDER";

type Env = Readonly<Record<string, string | undefined>>;

export type MeasurementGate =
  | { state: "closed" }
  | { state: "misconfigured" }
  | { state: "open"; token: string; workspaces: ReadonlySet<string> };

export function readMeasurementGate(env: Env): MeasurementGate {
  if (env[SOTA_MEASUREMENT_ENV.enable] !== "enabled") return { state: "closed" };
  const token = env[SOTA_MEASUREMENT_ENV.token]?.trim() ?? "";
  const workspaces = (env[SOTA_MEASUREMENT_ENV.workspaces] ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  if (token.length < MIN_TOKEN_LENGTH || workspaces.length === 0 || workspaces.length > MAX_ALLOWED_WORKSPACES
    || !workspaces.every((key) => WORKSPACE_ID_PATTERN.test(key))) return { state: "misconfigured" };
  return { state: "open", token, workspaces: new Set(workspaces) };
}

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

/** Constant-time Bearer check: both sides are hashed to 32 bytes first, so neither content nor length leaks. */
export function measurementTokenMatches(authorization: string | null, token: string): boolean {
  if (!authorization?.startsWith("Bearer ")) return false;
  return timingSafeEqual(digest(authorization.slice("Bearer ".length)), digest(token));
}

export type MeasurementBody = {
  workspaceKey: string;
  collectionId: string;
  query: string;
  limit: number;
  sota: SotaWiringConfig | undefined;
  reader?: SotaReaderConfig;
};
export type MeasurementBodyError = { code: string; status: 400; detail?: string };

const BODY_KEYS = new Set(["workspace_key", "collection_id", "query", "limit", "sota", "reader"]);
const DATES_KEYS = new Set(["anchorDate", "extended", "sessionTier"]);

/** Strict: an unknown key at any level is a typo that would silently measure the wrong arm, so it is a 400. */
export function parseMeasurementBody(raw: unknown): { ok: true; value: MeasurementBody } | { ok: false; error: MeasurementBodyError } {
  const fail = (code: string, detail?: string) => ({ ok: false as const, error: { code, status: 400 as const, ...(detail ? { detail: detail.slice(0, 200) } : {}) } });
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail("MEASUREMENT_BODY_INVALID");
  const body = raw as Record<string, unknown>;
  const unknown = Object.keys(body).find((key) => !BODY_KEYS.has(key));
  if (unknown !== undefined) return fail("MEASUREMENT_FIELD_UNKNOWN", unknown);
  if (typeof body.workspace_key !== "string" || !WORKSPACE_ID_PATTERN.test(body.workspace_key)) return fail("WORKSPACE_ID_INVALID");
  if (typeof body.collection_id !== "string" || !COLLECTION_ID_PATTERN.test(body.collection_id)) return fail("COLLECTION_ID_INVALID");
  const query = typeof body.query === "string" ? body.query : "";
  if (query.normalize("NFKC").replace(/\s+/g, " ").trim().length < 3 || query.length > 500) return fail("QUERY_INVALID");
  const limit = body.limit === undefined ? 10 : body.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 25) return fail("LIMIT_INVALID");
  let sota: SotaWiringConfig | undefined;
  if (body.sota !== undefined) {
    try {
      const dates = (body.sota as { dates?: unknown } | null)?.dates;
      if (typeof dates === "object" && dates !== null) {
        const extra = Object.keys(dates).find((key) => !DATES_KEYS.has(key));
        if (extra !== undefined) throw new Error(`SotaWiringConfig.dates: unknown key ${extra}`);
      }
      sota = assertSotaWiringConfig(body.sota);
    } catch (error) {
      return fail("SOTA_CONFIG_INVALID", error instanceof Error ? error.message : "invalid");
    }
  }
  let reader: SotaReaderConfig | undefined;
  if (body.reader !== undefined) {
    try {
      reader = assertSotaReaderConfig(body.reader);
    } catch (error) {
      return fail("SOTA_READER_CONFIG_INVALID", error instanceof Error ? error.message : "invalid");
    }
  }
  return { ok: true, value: { workspaceKey: body.workspace_key, collectionId: body.collection_id, query, limit, sota, ...(reader ? { reader } : {}) } };
}

/*
  The response. PUBLIC type, built by an explicit allow-list mapper from the internal pipeline result
  (which carries RetrievalDiagnostics: ranks, reranker scores, the cut line, route and degradation
  detail). Nothing is spread from the internal object, so a field added there cannot reach a caller by
  accident. Items keep their evidence fields and order; the per-source ranks and reranker score the
  search route returns are dropped.
*/
export type SotaMeasurementReceipt = {
  receiptVersion: "sota-measurement-receipt-v1";
  requestId: string;
  codeSha: string;
  workspaceKey: string;
  collectionId: string;
  worldManifestDigest: string;
  /** The SOTAWIRE config exactly as handed to the pipeline; null = the base pipeline (OFF arm). */
  flagsApplied: SotaWiringConfig | null;
  sotaActive: boolean;
};

export type SotaMeasurementResponse = {
  code: "MEASUREMENT_RESULTS" | "MEASUREMENT_EMPTY";
  receipt: SotaMeasurementReceipt;
  items: Array<{
    position: number;
    unitId: string;
    text: string;
    claimIds: string[];
    entityIds: string[];
    sourceVersionId: string;
    evidenceIds: string[];
    pageNumber1: number | null;
    bbox1000: [number, number, number, number] | null;
    authority: string;
  }>;
  /** Present only when the request asked for the reader. */
  /** `citedEvidenceIds` is set on success only; it covers units merged before the reader, unlike items[]. */
  reader?: { result: SotaReaderResult & { citedEvidenceIds?: string[] }; withheldUnits: number };
  heldConflicts: ContextPacket["heldConflicts"];
  abstentionReasons: string[];
  /**
   * Whether each requested list actually produced candidates; integers only. PPR edge counts
   * and valid-time counts are structured integers (booleans encoded as 0/1); no entity keys,
   * term text, dates, or scores are exposed.
   */
  channelCounts: { fused: number } & Partial<Record<
    "bm25" | "exact" | "dates" | "chunk" | "claim" | "entity" | "ppr" | "linkExpansion" | "mmrDeferred" | "subQuestions" | "structure2" | "bridgeRounds"
    | "packingSelected" | "packingAnchors" | "packingTokens" | "packingDroppedByTau" | "packingDroppedByDuplicate" | "packingDroppedByBudget"
    | "pprEdgeCount" | "pprMentionEdgeCount" | "pprSynonymyEdgeCount" | "pprMatchedEntityCount" | "pprEntitySeedCount" | "pprDenseFallback"
    | "linkExpansionLinkCount" | "linkExpansionFactCount" | "linkExpansionCooccurrenceCount" | "linkExpansionSemanticCount"
    | "linkExpansionTemporalCount" | "linkExpansionCausalCount"
    | "temporalMetadataUnitCount" | "temporalSupersededUnitCount" | "temporalInvertedIntervalCount"
    | "temporalQuestionRangePresent" | "temporalBoostApplied" | "temporalBoostedUnitCount"
    | "temporalChronologicalPackingApplied" | "temporalChronologicalPackingReordered",
    number
  >>;
};

export function buildMeasurementResponse(input: {
  requestId: string;
  codeSha: string;
  body: MeasurementBody;
  worldManifestDigest: string;
  packet: ContextPacket;
  diagnostics: Pick<RetrievalDiagnostics, "fusedCandidateCount" | "sota" | "temporal">;
  reader?: SotaMeasurementResponse["reader"];
}): SotaMeasurementResponse {
  const { packet, diagnostics, body } = input;
  const sota = diagnostics.sota;
  const temporal = diagnostics.temporal;
  return {
    code: packet.items.length > 0 ? "MEASUREMENT_RESULTS" : "MEASUREMENT_EMPTY",
    receipt: {
      receiptVersion: "sota-measurement-receipt-v1",
      requestId: input.requestId,
      codeSha: input.codeSha,
      workspaceKey: body.workspaceKey,
      collectionId: body.collectionId,
      worldManifestDigest: input.worldManifestDigest,
      flagsApplied: body.sota ?? null,
      sotaActive: body.sota !== undefined && sotaActive(body.sota),
    },
    items: packet.items.map((item, index) => ({
      position: index + 1,
      unitId: item.unitId,
      text: item.text,
      claimIds: item.claimIds,
      entityIds: item.entityIds,
      sourceVersionId: item.sourceVersionId,
      evidenceIds: item.evidenceIds,
      pageNumber1: item.pageNumber1,
      bbox1000: item.bbox1000,
      authority: item.authority,
    })),
    ...(input.reader ? { reader: input.reader } : {}),
    heldConflicts: packet.heldConflicts,
    abstentionReasons: packet.abstentionReasons,
    channelCounts: {
      fused: diagnostics.fusedCandidateCount,
      ...(sota ? {
        bm25: sota.bm25Count, exact: sota.exactCount, dates: sota.dateCount,
        chunk: sota.chunkCount, claim: sota.claimCount, entity: sota.entityCount,
        ppr: sota.pprCount, linkExpansion: sota.linkExpansionCount,
        pprEdgeCount: sota.pprEdgeCount,
        pprMentionEdgeCount: sota.pprMentionEdgeCount,
        pprSynonymyEdgeCount: sota.pprSynonymyEdgeCount,
        pprMatchedEntityCount: sota.pprMatchedEntityCount,
        pprEntitySeedCount: sota.pprEntitySeedCount,
        pprDenseFallback: sota.pprDenseFallback ? 1 : 0,
        linkExpansionLinkCount: sota.linkExpansionLinkCount,
        linkExpansionFactCount: sota.linkExpansionFactCount,
        linkExpansionCooccurrenceCount: sota.linkExpansionCooccurrenceCount,
        linkExpansionSemanticCount: sota.linkExpansionSemanticCount,
        linkExpansionTemporalCount: sota.linkExpansionTemporalCount,
        linkExpansionCausalCount: sota.linkExpansionCausalCount,
        mmrDeferred: sota.mmrDeferredCount,
        subQuestions: sota.subQuestionCount, structure2: sota.structure2Count, bridgeRounds: sota.bridgeRounds,
        ...(sota.packingApplied !== undefined ? {
          packingSelected: sota.packingSelectedCount ?? 0,
          packingAnchors: sota.packingAnchorsSelected ?? 0,
          packingTokens: sota.packingUsedTokens ?? 0,
          packingDroppedByTau: sota.packingDroppedByTauMin ?? 0,
          packingDroppedByDuplicate: sota.packingDroppedByDuplicate ?? 0,
          packingDroppedByBudget: sota.packingDroppedByBudget ?? 0,
        } : {}),
      } : {}),
      ...(temporal ? {
        temporalMetadataUnitCount: temporal.temporalMetadataUnitCount,
        temporalSupersededUnitCount: temporal.supersededUnitCount,
        temporalInvertedIntervalCount: temporal.invertedIntervalCount,
        temporalQuestionRangePresent: temporal.questionTimeRangePresent ? 1 : 0,
        temporalBoostApplied: temporal.boostApplied ? 1 : 0,
        temporalBoostedUnitCount: temporal.boostedUnitCount,
        temporalChronologicalPackingApplied: temporal.chronologicalPackingApplied ? 1 : 0,
        temporalChronologicalPackingReordered: temporal.chronologicalPackingReordered ? 1 : 0,
      } : {}),
    },
  };
}
