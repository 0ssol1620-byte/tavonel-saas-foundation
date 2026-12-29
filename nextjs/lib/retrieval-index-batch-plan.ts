import { createHash } from "node:crypto";

/*
  Splits one World's retrieval units into bounded batches a build can stop after and resume from
  (docs/adr/ADR-incremental-multi-doc-world-compile.md, PR2). Pure: no database, no embedder, no
  clock. Nothing in the product calls it yet.

  The plan is a function of the unit set alone, not of the order the units arrived in, so a later
  turn that recompiles the same artifact gets the same batches. A cursor carries the plan's digest:
  if the artifact, the profile or the bounds changed in between, the cursor is refused instead of
  being applied to different batches.

  Retry rule: the cursor moves only after a batch's vectors are stored. A failed batch (an embedder
  502, a killed function) leaves the cursor where it was and the same batch is read again. Writing a
  batch twice is the store's problem to make harmless; see the ADR.
*/

export type BatchPlanScope = {
  workspaceKey: string;
  collectionId: string;
  worldManifestDigest: string;
  retrievalProfileDigest: string;
};

export type BatchPlanUnit = { unitId: string; contentDigest: string; text: string };

export type BatchLimits = { maxUnits: number; maxTextChars: number };

export type RetrievalIndexBatch = {
  index: number;
  /** Position of this batch's first unit in the unit-id order. */
  offset: number;
  unitIds: string[];
  textChars: number;
};

export type RetrievalIndexBatchPlan = {
  planDigest: string;
  totalUnits: number;
  batches: RetrievalIndexBatch[];
};

/** Everything a later turn needs to continue: how many units, in plan order, are durably done. */
export type BatchCursor = { planDigest: string; nextOffset: number };

export type BatchPlanResult =
  | { ok: true; plan: RetrievalIndexBatchPlan }
  | { ok: false; code: "BATCH_LIMITS_INVALID" | "BATCH_UNIT_ID_DUPLICATE" };

export type BatchSliceResult =
  | { ok: true; batches: RetrievalIndexBatch[]; done: boolean }
  | { ok: false; code: "BATCH_SLICE_INVALID" | "BATCH_CURSOR_PLAN_MISMATCH" | "BATCH_CURSOR_OFFSET_INVALID" };

const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

export function planRetrievalIndexBatches(
  scope: BatchPlanScope,
  units: readonly BatchPlanUnit[],
  limits: BatchLimits,
): BatchPlanResult {
  if (!positive(limits.maxUnits) || !positive(limits.maxTextChars)) return { ok: false, code: "BATCH_LIMITS_INVALID" };
  // Code-unit order, not localeCompare: the order must not depend on the machine's locale.
  const ordered = [...units].sort((a, b) => (a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : 0));
  // (workspace_key, unit_id) is the units table's primary key, so a repeat could never be stored.
  if (ordered.some((unit, i) => i > 0 && unit.unitId === ordered[i - 1].unitId)) {
    return { ok: false, code: "BATCH_UNIT_ID_DUPLICATE" };
  }

  const batches: RetrievalIndexBatch[] = [];
  let open: RetrievalIndexBatch | null = null;
  ordered.forEach((unit, offset) => {
    // A single unit over the character bound still gets a batch of its own; it is never dropped.
    if (!open || open.unitIds.length >= limits.maxUnits || open.textChars + unit.text.length > limits.maxTextChars) {
      open = { index: batches.length, offset, unitIds: [], textChars: 0 };
      batches.push(open);
    }
    open.unitIds.push(unit.unitId);
    open.textChars += unit.text.length;
  });

  const planDigest = `sha256:${createHash("sha256").update(JSON.stringify([
    "retrieval-index-batch-plan/1",
    scope.workspaceKey, scope.collectionId, scope.worldManifestDigest, scope.retrievalProfileDigest,
    limits.maxUnits, limits.maxTextChars,
    ordered.map((unit) => [unit.unitId, unit.contentDigest]),
  ])).digest("hex")}`;

  return { ok: true, plan: { planDigest, totalUnits: ordered.length, batches } };
}

/** The next `maxBatches` batches after the cursor; `null` starts at the beginning. */
export function readBatchSlice(
  plan: RetrievalIndexBatchPlan,
  cursor: BatchCursor | null,
  maxBatches: number,
): BatchSliceResult {
  if (!positive(maxBatches)) return { ok: false, code: "BATCH_SLICE_INVALID" };
  if (cursor && cursor.planDigest !== plan.planDigest) return { ok: false, code: "BATCH_CURSOR_PLAN_MISMATCH" };
  const offset = cursor?.nextOffset ?? 0;
  if (offset === plan.totalUnits) return { ok: true, batches: [], done: true };
  const start = plan.batches.findIndex((batch) => batch.offset === offset);
  if (start < 0) return { ok: false, code: "BATCH_CURSOR_OFFSET_INVALID" };
  return {
    ok: true,
    batches: plan.batches.slice(start, start + maxBatches),
    done: false,
  };
}

/** The cursor to store once `batch` is durably written. */
export function cursorAfter(plan: RetrievalIndexBatchPlan, batch: RetrievalIndexBatch): BatchCursor {
  return { planDigest: plan.planDigest, nextOffset: batch.offset + batch.unitIds.length };
}
