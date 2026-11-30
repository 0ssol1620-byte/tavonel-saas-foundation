import { isCollectionCandidateKey } from "./immutable-keys";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";
import type { InventoryCursor } from "./source-deletion-inventory-pages-r2";
import type { SourceInventoryHashedObject } from "./source-deletion-inventory-r2";

const SHA256 = /^sha256:[a-f0-9]{64}$/;
// Connector sources are `src-<sha256 hex>`; upload tombstones (20260927102000) use the document uuid.
const SOURCE_ID = /^(src-[a-f0-9]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const WORKSPACE = /^[A-Za-z0-9_-]{1,80}$/;
const DOCUMENT = /^[A-Za-z0-9_-]{1,80}$/;

export type SourceDeletionInventoryCandidate = {
  deletionId: string;
  workspaceKey: string;
  sourceId: string;
  documentIds: string[];
  /** Exact candidate-world.json keys of every World compiled from these documents (20260930010000). */
  worldObjectKeys: string[];
};

export type SourceDeletionInventoryAttestation = {
  status: "recorded" | "replayed";
  manifestSha256: string;
  artifactCount: number;
};

function candidate(value: unknown): SourceDeletionInventoryCandidate | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.deletionId !== "string" || !SHA256.test(row.deletionId) ||
    typeof row.workspaceKey !== "string" || !WORKSPACE.test(row.workspaceKey) ||
    typeof row.sourceId !== "string" || !SOURCE_ID.test(row.sourceId) ||
    !Array.isArray(row.documentIds) || row.documentIds.length > 128 ||
    !row.documentIds.every((id) => typeof id === "string" && DOCUMENT.test(id)) ||
    new Set(row.documentIds as string[]).size !== row.documentIds.length ||
    // At most 65 keys: one past the limit, so the worker refuses an oversized set and records it
    // against the tombstone instead of this parse stalling the whole queue.
    !Array.isArray(row.worldObjectKeys) || row.worldObjectKeys.length > 65 ||
    !row.worldObjectKeys.every((key) =>
      typeof key === "string" && isCollectionCandidateKey(row.workspaceKey as string, key)) ||
    new Set(row.worldObjectKeys as string[]).size !== row.worldObjectKeys.length
  ) return null;
  return {
    deletionId: row.deletionId,
    workspaceKey: row.workspaceKey,
    sourceId: row.sourceId,
    documentIds: [...(row.documentIds as string[])].sort(),
    worldObjectKeys: [...(row.worldObjectKeys as string[])].sort(),
  };
}

function attestation(value: unknown): SourceDeletionInventoryAttestation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    (row.status !== "recorded" && row.status !== "replayed") ||
    typeof row.manifestSha256 !== "string" || !SHA256.test(row.manifestSha256) ||
    typeof row.artifactCount !== "number" || !Number.isSafeInteger(row.artifactCount) ||
    row.artifactCount < 0 || row.artifactCount > 512
  ) return null;
  return {
    status: row.status,
    manifestSha256: row.manifestSha256,
    artifactCount: row.artifactCount,
  };
}

async function rpc(name: string, body: Record<string, unknown>) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "SOURCE_INVENTORY_STORE_NOT_CONFIGURED" };
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/rpc/${name}`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false as const, code: "SOURCE_INVENTORY_STORE_FAILED" };
    }
    return { ok: true as const, value: await response.json().catch(() => null) as unknown };
  } catch {
    return { ok: false as const, code: "SOURCE_INVENTORY_STORE_FAILED" };
  }
}

export async function readSourceDeletionInventoryCandidate(): Promise<
  { ok: true; candidate: SourceDeletionInventoryCandidate | null } | { ok: false; code: string }
> {
  const result = await rpc("source_deletion_inventory_candidate", {});
  if (!result.ok) return result;
  if (result.value === null) return { ok: true, candidate: null };
  const parsed = candidate(result.value);
  return parsed
    ? { ok: true, candidate: parsed }
    : { ok: false, code: "SOURCE_INVENTORY_CANDIDATE_INVALID" };
}

/** Append-only; moves this tombstone behind every other candidate until they have been tried. */
export async function recordSourceDeletionInventoryFailure(deletionId: string, code: string): Promise<
  { ok: true } | { ok: false; code: string }
> {
  if (!SHA256.test(deletionId) || !/^[A-Z0-9_]{1,80}$/.test(code)) {
    return { ok: false, code: "SOURCE_INVENTORY_FAILURE_INVALID" };
  }
  const result = await rpc("record_source_deletion_worker_failure", {
    p_deletion_id: deletionId, p_stage: "inventory", p_code: code,
  });
  return result.ok ? { ok: true } : result;
}

export async function recordSourceDeletionInventoryAttestation(
  deletionId: string,
  objects: readonly SourceInventoryHashedObject[],
  worldObjectKeys: readonly string[],
): Promise<
  { ok: true; attestation: SourceDeletionInventoryAttestation } | { ok: false; code: string }
> {
  if (!SHA256.test(deletionId) || objects.length > 512 || worldObjectKeys.length > 64) {
    return { ok: false, code: "SOURCE_INVENTORY_ATTESTATION_INVALID" };
  }
  const result = await rpc("attest_source_deletion_inventory", {
    p_deletion_id: deletionId,
    p_objects: objects.map((object) => ({
      key: object.key,
      sha256: object.sha256,
      sizeBytes: object.sizeBytes,
    })),
    // The database re-derives this set and refuses any other; present keys are in `objects`.
    p_world_object_keys: [...worldObjectKeys],
  });
  if (!result.ok) return result;
  const parsed = attestation(result.value);
  return parsed
    ? { ok: true, attestation: parsed }
    : { ok: false, code: "SOURCE_INVENTORY_ATTESTATION_INVALID" };
}

// ---------------------------------------------------------------------------------------------
// WO-LI-3: batched inventory (20261130012000). Additive; the single-attestation calls above are
// unchanged.
// ---------------------------------------------------------------------------------------------

export type SourceDeletionInventoryProgress = {
  /** 0 is the first scan; 1..4 are restarts after a refused seal; 5 is the exhausted marker. */
  generation: number;
  /** Earliest time the current generation may record a batch (restart backoff); null for generation 0. */
  notBefore: string | null;
  exhausted: boolean;
  batchCount: number;
  objectCount: number;
  totalBytes: number;
  /** Listing chain at the last durable batch; null before the first. */
  chainSha256: string | null;
  /** Where the next page starts; null before the first batch. */
  nextCursor: InventoryCursor | null;
  attested: boolean;
};

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function cursor(value: unknown): InventoryCursor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (!count(row.scan) || !(row.after === null || (typeof row.after === "string" && row.after.length <= 1024))) {
    return null;
  }
  return { scan: row.scan, after: row.after };
}

export async function readSourceDeletionInventoryProgress(deletionId: string): Promise<
  { ok: true; progress: SourceDeletionInventoryProgress } | { ok: false; code: string }
> {
  if (!SHA256.test(deletionId)) return { ok: false, code: "SOURCE_INVENTORY_PROGRESS_INVALID" };
  const result = await rpc("source_deletion_inventory_progress", { p_deletion_id: deletionId });
  if (!result.ok) return result;
  const row = result.value as Record<string, unknown> | null;
  const hasBatches = row !== null && typeof row === "object" && count(row.batchCount) && row.batchCount > 0;
  if (!row || typeof row !== "object" || !count(row.batchCount) || !count(row.objectCount)
      || !count(row.totalBytes) || typeof row.attested !== "boolean"
      || !count(row.generation) || row.generation > 5 || typeof row.exhausted !== "boolean"
      || row.exhausted !== (row.generation === 5)
      || !(row.notBefore === null || (typeof row.notBefore === "string" && Number.isFinite(Date.parse(row.notBefore))))
      || !(row.chainSha256 === null || (typeof row.chainSha256 === "string" && SHA256.test(row.chainSha256)))
      || (hasBatches ? row.chainSha256 === null || cursor(row.nextCursor) === null
        : row.chainSha256 !== null || row.nextCursor !== null)) {
    return { ok: false, code: "SOURCE_INVENTORY_PROGRESS_INVALID" };
  }
  return {
    ok: true,
    progress: {
      generation: row.generation,
      notBefore: row.notBefore as string | null,
      exhausted: row.exhausted,
      batchCount: row.batchCount,
      objectCount: row.objectCount,
      totalBytes: row.totalBytes,
      chainSha256: row.chainSha256 as string | null,
      nextCursor: hasBatches ? cursor(row.nextCursor) : null,
      attested: row.attested,
    },
  };
}

export type SourceDeletionInventoryBatch = {
  deletionId: string;
  generation: number;
  batchIndex: number;
  objects: readonly SourceInventoryHashedObject[];
  listingSha256: string;
  prevChainSha256: string | null;
  chainSha256: string;
  nextCursor: InventoryCursor;
};

/** Idempotent by (deletion, index): a replay answers `replayed`, a different batch is refused. */
export async function recordSourceDeletionInventoryBatch(batch: SourceDeletionInventoryBatch): Promise<
  { ok: true; status: "recorded" | "replayed" } | { ok: false; code: string }
> {
  if (!SHA256.test(batch.deletionId) || !SHA256.test(batch.listingSha256) || !SHA256.test(batch.chainSha256)
      || !(batch.prevChainSha256 === null || SHA256.test(batch.prevChainSha256))
      || (batch.batchIndex === 0) !== (batch.prevChainSha256 === null)
      || !Number.isSafeInteger(batch.generation) || batch.generation < 0 || batch.generation > 4
      || !Number.isSafeInteger(batch.batchIndex) || batch.batchIndex < 0 || batch.batchIndex > 19_999
      || batch.objects.length < 1 || batch.objects.length > 128) {
    return { ok: false, code: "SOURCE_INVENTORY_BATCH_INVALID" };
  }
  const result = await rpc("record_source_deletion_inventory_batch", {
    p_deletion_id: batch.deletionId,
    p_generation: batch.generation,
    p_batch_index: batch.batchIndex,
    p_objects: batch.objects.map((object) => ({
      key: object.key, sha256: object.sha256, sizeBytes: object.sizeBytes,
    })),
    p_listing_sha256: batch.listingSha256,
    p_prev_chain_sha256: batch.prevChainSha256,
    p_chain_sha256: batch.chainSha256,
    p_next_cursor: batch.nextCursor,
  });
  if (!result.ok) return result;
  const row = result.value as Record<string, unknown> | null;
  return row && (row.status === "recorded" || row.status === "replayed") && row.batchIndex === batch.batchIndex
    && row.objectCount === batch.objects.length
    ? { ok: true, status: row.status }
    : { ok: false, code: "SOURCE_INVENTORY_BATCH_INVALID" };
}

/** The seal: enqueues every batched object for the existing purge and writes the attestation. */
export async function finalizeSourceDeletionInventoryBatches(input: {
  deletionId: string;
  generation: number;
  batchCount: number;
  objectCount: number;
  chainSha256: string;
  worldObjectKeys: readonly string[];
}): Promise<{ ok: true; attestation: SourceDeletionInventoryAttestation } | { ok: false; code: string }> {
  if (!SHA256.test(input.deletionId) || !SHA256.test(input.chainSha256)
      || !Number.isSafeInteger(input.generation) || input.generation < 0 || input.generation > 4
      || !Number.isSafeInteger(input.batchCount) || input.batchCount < 1
      || !Number.isSafeInteger(input.objectCount) || input.objectCount < 1
      || input.worldObjectKeys.length > 64) {
    return { ok: false, code: "SOURCE_INVENTORY_ATTESTATION_INVALID" };
  }
  const result = await rpc("finalize_source_deletion_inventory_batches", {
    p_deletion_id: input.deletionId,
    p_generation: input.generation,
    p_batch_count: input.batchCount,
    p_object_count: input.objectCount,
    p_chain_sha256: input.chainSha256,
    p_world_object_keys: [...input.worldObjectKeys],
  });
  if (!result.ok) return result;
  // The single-attestation parser caps artifactCount at 512; a batched seal is bounded by its own cap.
  const row = result.value as Record<string, unknown> | null;
  return row && (row.status === "recorded" || row.status === "replayed")
    && typeof row.manifestSha256 === "string" && SHA256.test(row.manifestSha256)
    && count(row.artifactCount) && row.artifactCount >= 1 && row.artifactCount <= 20_000
    ? { ok: true, attestation: { status: row.status, manifestSha256: row.manifestSha256, artifactCount: row.artifactCount } }
    : { ok: false, code: "SOURCE_INVENTORY_ATTESTATION_INVALID" };
}

export type SourceDeletionInventoryRestart =
  | { ok: true; status: "restarted" | "replayed"; generation: number; notBefore: string }
  | { ok: true; status: "exhausted"; generation: 5; notBefore: string | null }
  | { ok: false; code: string };

/**
 * The re-list disagreed with the recorded batches, so that generation can never be sealed. Starts a
 * new generation (after a backoff) or, at the fifth refusal, marks the deletion exhausted. Earlier
 * generations' rows stay as evidence. Idempotent for a worker that read an older generation.
 */
export async function restartSourceDeletionInventory(
  deletionId: string,
  expectedGeneration: number,
  code: string,
  /** A structural refusal: end the scan now (the exhausted marker) instead of starting another generation. */
  terminal = false,
): Promise<SourceDeletionInventoryRestart> {
  if (!SHA256.test(deletionId) || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0
      || expectedGeneration > 5 || !/^[A-Z0-9_]{1,80}$/.test(code)) {
    return { ok: false, code: "SOURCE_INVENTORY_RESTART_INVALID" };
  }
  const result = await rpc("restart_source_deletion_inventory", {
    p_deletion_id: deletionId, p_expected_generation: expectedGeneration, p_code: code, p_terminal: terminal,
  });
  if (!result.ok) return result;
  const row = result.value as Record<string, unknown> | null;
  if (!row || !count(row.generation) || row.generation > 5) return { ok: false, code: "SOURCE_INVENTORY_RESTART_INVALID" };
  if (row.status === "exhausted" && row.generation === 5) {
    return { ok: true, status: "exhausted", generation: 5, notBefore: typeof row.notBefore === "string" ? row.notBefore : null };
  }
  if ((row.status === "restarted" || row.status === "replayed") && row.generation < 5
      && typeof row.notBefore === "string" && Number.isFinite(Date.parse(row.notBefore))) {
    return { ok: true, status: row.status, generation: row.generation, notBefore: row.notBefore };
  }
  return { ok: false, code: "SOURCE_INVENTORY_RESTART_INVALID" };
}
