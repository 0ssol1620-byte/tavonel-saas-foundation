import { createHash } from "node:crypto";
import type { R2SignerEnv } from "./r2-synthetic-canary";
import {
  BATCHED_MAX_OBJECTS,
  BATCHED_MAX_TOTAL_BYTES,
  VERIFY_PAGE_OBJECTS,
  type InventoryCursor,
  type InventoryPage,
  type listFoundationSourceInventoryPage,
} from "./source-deletion-inventory-pages-r2";
import type {
  hashFoundationSourceInventoryObject,
  SourceInventoryHashedObject,
  SourceInventoryObject,
} from "./source-deletion-inventory-r2";
import type {
  finalizeSourceDeletionInventoryBatches,
  readSourceDeletionInventoryProgress,
  recordSourceDeletionInventoryBatch,
  restartSourceDeletionInventory,
  SourceDeletionInventoryCandidate,
} from "./source-deletion-inventory-store";

/**
 * WO-LI-3: inventory a source that does not fit one attestation, in resumable batches.
 *
 * Off by default. `TAVONEL_SOURCE_DELETION_BATCHED=1` lets the worker (a) continue a source it
 * already started batching and (b) take over a source the single attestation refused for its size
 * (`SOURCE_INVENTORY_OBJECT_LIMIT`, `SOURCE_INVENTORY_TOTAL_TOO_LARGE`). A source that fits one
 * attestation never reaches this module, flag or no flag.
 *
 * Exactness: the pages are the legacy scans (a document's own two prefixes, an exact World key),
 * every key is checked against that scope here and again in the database, and nothing is deleted
 * from this module. The seal enqueues the batched objects for the existing per-object purge, which
 * still gives each its own receipt. Nothing becomes purgeable before the seal.
 */

export const BATCHED_FLAG = "TAVONEL_SOURCE_DELETION_BATCHED";
/** The single attestation's refusals that mean "too big for one pass", not "something is wrong". */
export const SIZE_REFUSALS: ReadonlySet<string> = new Set([
  "SOURCE_INVENTORY_OBJECT_LIMIT",
  "SOURCE_INVENTORY_TOTAL_TOO_LARGE",
]);
/** One worker run stops starting new batches after this, well inside the route's maxDuration. */
export const BATCH_RUN_BUDGET_MS = 30_000;

export function batchedInventoryEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[BATCHED_FLAG]?.trim() === "1";
}

export const CHAIN_SEED = `sha256:${createHash("sha256").update("tavonel.source_deletion_inventory_chain.v1", "utf8").digest("hex")}`;

/**
 * One link per object, in listing order: independent of where batch boundaries fall, so a
 * verification pass that pages differently still reproduces the same chain.
 */
export function extendInventoryChain(chain: string, object: SourceInventoryObject): string {
  return `sha256:${createHash("sha256").update(`${chain}\n${object.key}\u0000${object.sizeBytes}`, "utf8").digest("hex")}`;
}

function listingSha256(objects: readonly SourceInventoryObject[]): string {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(objects.map((object) => [object.key, object.sizeBytes])), "utf8").digest("hex")}`;
}

/**
 * What a refused scan means. Exhaustive over every code the runner can return after it has read the
 * progress (the table-driven test walks them):
 *   terminal   the source can never be inventoried automatically: too large, a key outside its scope,
 *              a listing the lister itself calls invalid, a cursor that cannot advance. Ends the scan
 *              now (exhausted marker, cause stored); the owner is told to contact support.
 *   restart    the recorded generation can never be sealed because the listing moved: a new
 *              generation after a backoff, at most four times.
 *   transient  retry next rotation; nothing durable is wrong (R2 or store error, an empty listing
 *              that may have failed open, a store that disagrees about a count).
 */
export const TERMINAL_SCAN_CODES: ReadonlySet<string> = new Set([
  "SOURCE_INVENTORY_OBJECT_LIMIT",
  "SOURCE_INVENTORY_TOTAL_TOO_LARGE",
  "SOURCE_INVENTORY_OBJECT_TOO_LARGE",
  "SOURCE_INVENTORY_WORLD_LIMIT",
  "SOURCE_INVENTORY_OBJECT_OUT_OF_SCOPE",
  "SOURCE_INVENTORY_SCOPE_INVALID",
  "SOURCE_INVENTORY_LIST_INVALID",
  "SOURCE_INVENTORY_CURSOR_STALLED",
  "SOURCE_INVENTORY_PAGE_LIMIT_INVALID",
]);
export const RESTART_SCAN_CODES: ReadonlySet<string> = new Set([
  "SOURCE_INVENTORY_CHANGED_DURING_SCAN",
  "SOURCE_INVENTORY_LIST_CHANGED",
  "SOURCE_INVENTORY_CURSOR_INVALID",
]);
/**
 * Refusals that restate a terminal state already durable: the scan was ended earlier (or the
 * deletion is sealed), and this run changed nothing. They are reported to the caller but never
 * appended to the failure record: every rotation would add a row with no state change. The
 * transition itself is durable in the generation-5 marker (with its cause); a structural refusal is
 * also recorded once, under its own cause code, when it ends the scan. State change, or nothing.
 */
export const UNCHANGED_TERMINAL_CODES: ReadonlySet<string> = new Set([
  "SOURCE_INVENTORY_RESCAN_EXHAUSTED",
  "SOURCE_INVENTORY_ALREADY_ATTESTED",
]);
export function classifyScanFailure(code: string): "terminal" | "restart" | "transient" {
  return TERMINAL_SCAN_CODES.has(code) ? "terminal" : RESTART_SCAN_CODES.has(code) ? "restart" : "transient";
}

export type BatchedInventoryResult =
  | { ok: true; code: "ATTESTED"; processed: 1; artifactCount: number; status: "recorded" | "replayed" }
  | { ok: true; code: "BATCH_PROGRESS"; processed: 0; batchesRecorded: number; objectsRecorded: number }
  | { ok: false; code: string; processed: 0 };

export type BatchedInventoryDependencies = {
  list: typeof listFoundationSourceInventoryPage;
  hash: typeof hashFoundationSourceInventoryObject;
  readProgress: typeof readSourceDeletionInventoryProgress;
  recordBatch: typeof recordSourceDeletionInventoryBatch;
  finalize: typeof finalizeSourceDeletionInventoryBatches;
  restart: typeof restartSourceDeletionInventory;
  now?: () => number;
  budgetMs?: number;
};

export async function runBatchedInventory(
  candidate: SourceDeletionInventoryCandidate,
  signer: R2SignerEnv,
  deps: BatchedInventoryDependencies,
): Promise<BatchedInventoryResult> {
  const now = deps.now ?? Date.now;
  const budgetMs = deps.budgetMs ?? BATCH_RUN_BUDGET_MS;
  const started = now();
  const fail = (code: string): BatchedInventoryResult => ({ ok: false, code, processed: 0 });

  const read = await deps.readProgress(candidate.deletionId);
  if (!read.ok) return fail(read.code);
  const progress = read.progress;
  // The candidate list excludes attested deletions; one that arrives anyway is not worked on.
  if (progress.attested) return fail("SOURCE_INVENTORY_ALREADY_ATTESTED");
  // After the fifth refused seal nothing more is recorded: an honest operational state, not a retry.
  if (progress.exhausted) return fail("SOURCE_INVENTORY_RESCAN_EXHAUSTED");
  // A restart's backoff: the database refuses a batch before this too; not spending R2 work first.
  if (progress.notBefore !== null && now() < Date.parse(progress.notBefore)) {
    return fail("SOURCE_INVENTORY_RESCAN_BACKOFF");
  }
  const generation = progress.generation;

  // Every refusal below goes through this one function: a transient fault is simply retried next
  // rotation (the durable cursor resumes it); a changed listing restarts under a new generation; a
  // structural fault (too large, out of scope, a stalled cursor) can never be fixed by retrying, so
  // it ends the scan at once, durably, with the cause stored for the owner.
  const settle = async (code: string): Promise<BatchedInventoryResult> => {
    const kind = classifyScanFailure(code);
    if (kind === "transient") return fail(code);
    const restarted = await deps.restart(candidate.deletionId, generation, code, kind === "terminal");
    if (!restarted.ok) return fail(restarted.code);
    if (restarted.status !== "exhausted") return fail(code);
    return fail(kind === "terminal" ? code : "SOURCE_INVENTORY_RESCAN_EXHAUSTED");
  };

  let cursor: InventoryCursor | null = progress.nextCursor;
  let chain = progress.chainSha256 ?? CHAIN_SEED;
  let batchIndex = progress.batchCount;
  let objectCount = progress.objectCount;
  let totalBytes = progress.totalBytes;
  let done = false;

  while (!done) {
    // Always one batch per run at least, so a source whose first batch is slow still moves.
    if (batchIndex > progress.batchCount && now() - started > budgetMs) {
      return { ok: true, code: "BATCH_PROGRESS", processed: 0, batchesRecorded: batchIndex, objectsRecorded: objectCount };
    }
    const page: InventoryPage = await deps.list(
      signer, candidate.workspaceKey, candidate.documentIds, candidate.worldObjectKeys, cursor,
    );
    if (!page.ok) return settle(page.code);
    // A page that is neither final nor carries an object would never advance: refuse, never spin.
    if (!page.done && page.objects.length === 0) return settle("SOURCE_INVENTORY_CURSOR_STALLED");
    if (page.objects.length > 0) {
      objectCount += page.objects.length;
      totalBytes += page.objects.reduce((sum, object) => sum + object.sizeBytes, 0);
      if (objectCount > BATCHED_MAX_OBJECTS) return settle("SOURCE_INVENTORY_OBJECT_LIMIT");
      if (totalBytes > BATCHED_MAX_TOTAL_BYTES) return settle("SOURCE_INVENTORY_TOTAL_TOO_LARGE");

      const hashed: SourceInventoryHashedObject[] = [];
      for (const object of page.objects) {
        const result = await deps.hash(signer, candidate.workspaceKey, object);
        if (!result.ok) return settle(result.code);
        hashed.push(result.object);
      }
      const prevChain = batchIndex === 0 ? null : chain;
      let nextChain = chain;
      for (const object of page.objects) nextChain = extendInventoryChain(nextChain, object);
      const recorded = await deps.recordBatch({
        deletionId: candidate.deletionId,
        generation,
        batchIndex,
        objects: hashed,
        listingSha256: listingSha256(page.objects),
        prevChainSha256: prevChain,
        chainSha256: nextChain,
        nextCursor: page.nextCursor,
      });
      if (!recorded.ok) return settle(recorded.code);
      chain = nextChain;
      batchIndex += 1;
    }
    cursor = page.nextCursor;
    done = page.done;
  }

  // An R2 listing that returned nothing for a source that still has bound documents is a listing
  // that failed open, exactly as in the single attestation.
  if (objectCount === 0) return settle("SOURCE_INVENTORY_EMPTY_LISTING");

  // A CDR/OCR writer racing the scan changes the key set or a byte length somewhere in the chain.
  // Re-list everything, names and sizes only, and refuse unless it reproduces the recorded chain.
  let verifyChain = CHAIN_SEED;
  let verified = 0;
  let verifyCursor: InventoryCursor | null = null;
  for (;;) {
    const page: InventoryPage = await deps.list(
      signer, candidate.workspaceKey, candidate.documentIds, candidate.worldObjectKeys, verifyCursor,
      { maxObjects: VERIFY_PAGE_OBJECTS, maxBytes: Number.MAX_SAFE_INTEGER },
    );
    if (!page.ok) return settle(page.code);
    if (!page.done && page.objects.length === 0) return settle("SOURCE_INVENTORY_CURSOR_STALLED");
    for (const object of page.objects) {
      verifyChain = extendInventoryChain(verifyChain, object);
      verified += 1;
    }
    // Over the cap while verifying: the source will never fit by retrying, so this is the same
    // structural refusal as exceeding it while recording, not a changed listing.
    if (verified > BATCHED_MAX_OBJECTS) return settle("SOURCE_INVENTORY_OBJECT_LIMIT");
    if (page.done) break;
    verifyCursor = page.nextCursor;
  }
  if (verified !== objectCount || verifyChain !== chain) {
    // The recorded generation can never be sealed. Start a fresh one (after a backoff) rather than
    // re-verifying the same batches forever; the old rows stay as evidence. A partial set is never
    // sealed, and the fifth refusal marks the deletion exhausted.
    return settle("SOURCE_INVENTORY_CHANGED_DURING_SCAN");
  }

  const sealed = await deps.finalize({
    deletionId: candidate.deletionId,
    generation,
    batchCount: batchIndex,
    objectCount,
    chainSha256: chain,
    worldObjectKeys: candidate.worldObjectKeys,
  });
  if (!sealed.ok) return settle(sealed.code);
  if (sealed.attestation.artifactCount !== objectCount) {
    return settle("SOURCE_INVENTORY_ATTESTATION_COUNT_MISMATCH");
  }
  return {
    ok: true,
    code: "ATTESTED",
    processed: 1,
    artifactCount: objectCount,
    status: sealed.attestation.status,
  };
}
