import { collectionSourceGroups } from "./member-source-scope";
import type { DocumentListPartial, PipelineDocument } from "./pipeline";
import { listFoundationActiveWorlds } from "./world-store";

/*
  The metadata summary behind GET /api/v1/discovery and the MCP tool discover_sources.

  Counts only. Nothing here may carry a file name, a path or storage key, a digest, a document, version, World or workspace
  id, or any document text. The input is the rows GET /api/documents already answers -- so tenant, plan, member source
  scope, tombstone and connector-access rules are that route's -- and every output key is written out below, so a field
  added to a source row later cannot travel. The one string that comes out of a stored receipt, a reason code, is kept only
  when it is a constant-shaped code, else counted as OTHER.
*/

export const DISCOVERY_SCHEMA_VERSION = "tavonel.discovery_summary.v1" as const;

const REASON_CODE = /^[A-Z][A-Z_]{2,63}$/;
const REASON_CODES_MAX = 20;
const MB = 1024 * 1024;
/** Active Worlds read per call: each one is a package read, so the walk is bounded and says when it stopped. */
export const DISCOVERY_WORLDS_MAX = 20;
const WORLD_CONCURRENCY = 4;

export type WorldMatches = {
  /** Active Worlds whose every source is among the caller's listed sources. */
  readable_active_worlds: number;
  sources_in_an_active_world: number;
  sources_not_in_an_active_world: number;
  /** False when a World was not read (more than the bound, or a store that could not answer): the counts are then partial. */
  scan_complete: boolean;
};

export type DiscoverySummary = {
  sources: {
    total: number;
    status: { sanitized: number; ocr_ready: number; operator_review: number; refused: number; stored: number };
    size_buckets: { under_1_mb: number; from_1_to_10_mb: number; from_10_to_50_mb: number; from_50_mb: number; unknown: number };
    lifecycle: { current: number; version_ambiguous: number; awaiting_preparation: number; refused: number };
    ocr: { with_ocr_output: number; without_ocr_output: number; held_for_review: number; review_reasons: Record<string, number> };
    refusal_reasons: Record<string, number>;
  };
  worlds: WorldMatches;
  /** False when the source listing itself was incomplete. */
  listing_complete: boolean;
};

function countReason(into: Record<string, number>, raw: unknown) {
  if (typeof raw !== "string") return;
  const known = REASON_CODE.test(raw) && (Object.hasOwn(into, raw) || Object.keys(into).length < REASON_CODES_MAX);
  const code = known ? raw : "OTHER";
  into[code] = (into[code] ?? 0) + 1;
}

export function summarizeSources(documents: readonly PipelineDocument[]): DiscoverySummary["sources"] {
  const out: DiscoverySummary["sources"] = {
    total: documents.length,
    status: { sanitized: 0, ocr_ready: 0, operator_review: 0, refused: 0, stored: 0 },
    size_buckets: { under_1_mb: 0, from_1_to_10_mb: 0, from_10_to_50_mb: 0, from_50_mb: 0, unknown: 0 },
    lifecycle: { current: 0, version_ambiguous: 0, awaiting_preparation: 0, refused: 0 },
    ocr: { with_ocr_output: 0, without_ocr_output: 0, held_for_review: 0, review_reasons: {} },
    refusal_reasons: {},
  };
  for (const row of documents) {
    if (Object.hasOwn(out.status, row.processingState)) out.status[row.processingState] += 1;

    const size = row.processingState === "refused" ? row.refusal?.observedBytes : row.sanitizedSize;
    const bucket = typeof size !== "number" || !Number.isFinite(size) || size < 0 ? "unknown"
      : size < MB ? "under_1_mb" : size < 10 * MB ? "from_1_to_10_mb" : size < 50 * MB ? "from_10_to_50_mb" : "from_50_mb";
    out.size_buckets[bucket] += 1;

    const ambiguous = row.ocrReviewReasonCode === "SOURCE_VERSION_AMBIGUOUS";
    out.lifecycle[row.processingState === "refused" ? "refused" : row.processingState === "stored" ? "awaiting_preparation"
      : ambiguous ? "version_ambiguous" : "current"] += 1;

    if (row.processingState === "refused") countReason(out.refusal_reasons, row.refusal?.reasonCode);
    if (row.hasOcrJson) out.ocr.with_ocr_output += 1;
    else if (row.processingState === "sanitized") out.ocr.without_ocr_output += 1;
    if (row.processingState === "operator_review") {
      out.ocr.held_for_review += 1;
      countReason(out.ocr.review_reasons, row.ocrReviewReasonCode);
    }
  }
  return out;
}

/**
 * How many of the listed sources an active World already covers. A World counts only when every source behind it is in
 * `sourceIds`: that is the member rule (a member reads a World only with all its sources in scope) applied to everyone,
 * so nothing is said about a World the caller may not read.
 */
export async function matchActiveWorlds(workspaceKey: string, sourceIds: readonly string[]): Promise<WorldMatches> {
  const listedIds = new Set(sourceIds.map((id) => id.toLowerCase()));
  const covered = new Set<string>();
  let readable = 0;
  let complete = true;
  const listed = await listFoundationActiveWorlds(workspaceKey, { limit: DISCOVERY_WORLDS_MAX });
  if (!listed.ok) complete = false;
  else {
    if (listed.nextCursor !== null) complete = false;
    const queue = [...listed.worlds];
    await Promise.all(Array.from({ length: WORLD_CONCURRENCY }, async () => {
      for (let world = queue.shift(); world; world = queue.shift()) {
        const groups = await collectionSourceGroups(workspaceKey, world.collectionId, world.manifestDigest);
        if (groups === "unavailable") { complete = false; continue; }
        const ids = (groups ?? []).flat().map((id) => id.toLowerCase());
        if (ids.length === 0 || !ids.every((id) => listedIds.has(id))) continue;
        readable += 1;
        for (const id of ids) covered.add(id);
      }
    }));
  }
  return {
    readable_active_worlds: readable,
    sources_in_an_active_world: covered.size,
    sources_not_in_an_active_world: listedIds.size - covered.size,
    scan_complete: complete,
  };
}

export async function buildDiscoverySummary(
  workspaceKey: string, documents: readonly PipelineDocument[], partial?: DocumentListPartial,
): Promise<DiscoverySummary> {
  return {
    sources: summarizeSources(documents),
    worlds: await matchActiveWorlds(workspaceKey, documents.map((row) => row.documentId)),
    listing_complete: !partial,
  };
}
