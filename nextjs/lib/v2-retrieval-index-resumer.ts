import { RETRIEVAL_BUILD_BATCH_LIMITS, RETRIEVAL_BUILD_MAX_BATCHES_PER_TICK } from "./large-world-config";
import {
  cursorAfter, readBatchSlice,
  type BatchCursor, type BatchLimits, type RetrievalIndexBatchPlan,
} from "./retrieval-index-batch-plan";

/*
  The chunked retrieval-index build: one compile run, many worker turns
  (docs/adr/ADR-incremental-multi-doc-world-compile.md §2b). Pure: the database, the embedder, the
  access checks and the clock are all ports, implemented in v2-retrieval-index-ports.ts behind
  largeWorldCompileEnabled(). The corpus_reduce tick (v2-corpus-reduce-retrieval.ts) starts them for the active Worlds
  of a published corpus. The inline build is untouched.

  State lives in public.retrieval_index_build_state (migration 20261229050000). The compile run stays
  `running`, so no query can read it, until every unit and vector is stored.

  Two rules make a turn safe to repeat or to run beside a stale one:
  - every state write is a compare-and-set, so a turn that lost its lease cannot move the cursor;
  - unit and vector writes are idempotent for one run, so a stale turn's late write to a live run changes
    nothing. One that lands after the run failed leaves rows of a failed run, which reclaim removes.

  With the flag on, reclaimAbandonedCompileRuns asks chunkedBuildIsAbandoned() for any run that has
  a build-state row instead of judging it by `started_at`.
*/

export const MAX_BATCHES_PER_TURN = RETRIEVAL_BUILD_MAX_BATCHES_PER_TICK;
/** Renewed before and after every batch, so it has to outlast one batch and not the whole turn. */
export const BUILD_LEASE_MS = 120_000;
/** How long a build may go without any turn touching it before it counts as abandoned. */
export const BUILD_IDLE_ABANDON_MS = 15 * 60_000;
/** Consecutive turns that may fail to move the cursor before the build is failed. */
export const BUILD_MAX_ATTEMPTS = 5;
/** A further batch is started only if the slowest one of this turn, this much slower, would still fit. */
export const BATCH_BUDGET_MARGIN = 1.25;

/*
  The vector write of this path. A batch may be written again after a crash between the insert and
  the cursor move, or by a stale turn. An existing row for (workspace, unit, profile) belongs to this
  run's unit -- a vector cascades with its unit -- so it was computed from the same text and is kept.
*/
export const CHUNKED_VECTOR_INSERT = Object.freeze({
  path: "/rest/v1/foundation_retrieval_embeddings?on_conflict=workspace_key,unit_id,retrieval_profile_id",
  headers: Object.freeze({ Prefer: "return=minimal,resolution=ignore-duplicates" }),
});

export type BuildStatus = "pending" | "building" | "ready" | "failed";

/** One row of retrieval_index_build_state. Times are ISO 8601. */
export type BuildState = {
  workspaceKey: string;
  runId: string;
  collectionId: string;
  cursor: BatchCursor;
  totalUnits: number;
  completedUnits: number;
  batchSize: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  state: BuildStatus;
  errorCode: string | null;
  attempts: number;
  updatedAt: string;
};

export function buildPlanLimits(batchSize: number = RETRIEVAL_BUILD_BATCH_LIMITS.maxUnits): BatchLimits {
  return { maxUnits: batchSize, maxTextChars: RETRIEVAL_BUILD_BATCH_LIMITS.maxTextChars };
}

/** The row to insert with a new compile run. The cursor pins the plan from the first turn on. */
export function newBuildState(input: {
  workspaceKey: string;
  collectionId: string;
  runId: string;
  plan: RetrievalIndexBatchPlan;
  batchSize: number;
  now: number;
}): BuildState {
  return {
    workspaceKey: input.workspaceKey,
    runId: input.runId,
    collectionId: input.collectionId,
    cursor: { planDigest: input.plan.planDigest, nextOffset: 0 },
    totalUnits: input.plan.totalUnits,
    completedUnits: 0,
    batchSize: input.batchSize,
    leaseOwner: null,
    leaseExpiresAt: null,
    state: "pending",
    errorCode: null,
    attempts: 0,
    updatedAt: new Date(input.now).toISOString(),
  };
}

// ---- Lease ---------------------------------------------------------------------------

/** A lease is over at its expiry instant, not after it. */
export function leaseIsLive(state: BuildState, now: number): boolean {
  return state.leaseOwner !== null && state.leaseExpiresAt !== null && Date.parse(state.leaseExpiresAt) > now;
}

export type LeaseResult =
  | { ok: true; next: BuildState; reclaimed: boolean }
  | { ok: false; code: "BUILD_FINISHED" | "BUILD_LEASE_HELD" | "BUILD_LEASE_LOST" };

const finished = (state: BuildState) => state.state === "ready" || state.state === "failed";

const leased = (state: BuildState, owner: string, now: number, ttlMs: number): BuildState => ({
  ...state,
  leaseOwner: owner,
  leaseExpiresAt: new Date(now + ttlMs).toISOString(),
  updatedAt: new Date(now).toISOString(),
});

/**
 * Take a free or expired lease. `owner` must be unique to the turn, not to the worker: two turns
 * sharing a name would both pass. `reclaimed` says an earlier holder never released it.
 */
export function acquireLease(state: BuildState, owner: string, now: number, ttlMs = BUILD_LEASE_MS): LeaseResult {
  if (finished(state)) return { ok: false, code: "BUILD_FINISHED" };
  if (leaseIsLive(state, now) && state.leaseOwner !== owner) return { ok: false, code: "BUILD_LEASE_HELD" };
  return { ok: true, next: leased(state, owner, now, ttlMs), reclaimed: state.leaseOwner !== null && state.leaseOwner !== owner };
}

/** Extend a lease this owner still holds. An expired one is lost even if nobody else has taken it. */
export function renewLease(state: BuildState, owner: string, now: number, ttlMs = BUILD_LEASE_MS): LeaseResult {
  if (finished(state)) return { ok: false, code: "BUILD_FINISHED" };
  if (state.leaseOwner !== owner || !leaseIsLive(state, now)) return { ok: false, code: "BUILD_LEASE_LOST" };
  return { ok: true, next: leased(state, owner, now, ttlMs), reclaimed: false };
}

const released = (state: BuildState, now: number): BuildState => ({
  ...state, leaseOwner: null, leaseExpiresAt: null, updatedAt: new Date(now).toISOString(),
});

/**
 * May this run's units be reclaimed? A released lease is not abandonment -- the runner comes back
 * once a minute -- so the build must also have been idle for `idleMs`. `started_at` is not read:
 * a healthy build may be far older than 15 minutes.
 */
export function chunkedBuildIsAbandoned(state: BuildState, now: number, idleMs = BUILD_IDLE_ABANDON_MS): boolean {
  if (state.state === "ready") return false;
  if (state.state === "failed") return true;
  if (leaseIsLive(state, now)) return false;
  const lastSeen = Math.max(Date.parse(state.updatedAt), state.leaseExpiresAt ? Date.parse(state.leaseExpiresAt) : 0);
  return now - lastSeen >= idleMs;
}

// ---- One turn ------------------------------------------------------------------------

export type PortResult = { ok: true } | { ok: false; code: string; retryable: boolean };

export type BuildPorts = {
  load(): Promise<BuildState | null>;
  /** Store `next` only while the row still has `expected`'s lease_owner and updated_at. */
  save(expected: BuildState, next: BuildState): Promise<boolean>;
  /** The World is still active, the sources still readable, derived processing still admitted. */
  admit(): Promise<PortResult>;
  /**
   * Store these units under this run. A unit already stored is success only if its row has this run
   * id and this content digest; any other row under the same id is a failure, never adopted.
   */
  writeUnits(unitIds: readonly string[]): Promise<PortResult>;
  /** Embed these units and insert their vectors as CHUNKED_VECTOR_INSERT describes. */
  writeVectors(unitIds: readonly string[]): Promise<PortResult>;
  /** Stored rows of this run, vectors for the primary profile only (no user-turn companion). */
  countStored(): Promise<{ ok: true; units: number; vectors: number } | { ok: false; code: string }>;
  /** Mark the compile run `completed`. Must succeed again if it already is, and never revive a failed run. */
  completeRun(counts: { unitCount: number; embeddingCount: number }): Promise<PortResult>;
  /** Mark the compile run `failed` if it is still running; otherwise change nothing. */
  failRun(code: string): Promise<PortResult>;
  now(): number;
};

export type TurnResult =
  | { outcome: "not_found" }
  /** Another turn holds the lease, or won the race for it. */
  | { outcome: "busy" }
  | { outcome: "lease_lost" }
  | { outcome: "progress"; completedUnits: number; totalUnits: number }
  /** Nothing is lost; the cursor stays where the last stored batch left it. */
  | { outcome: "retry"; errorCode: string }
  | { outcome: "failed"; errorCode: string }
  | { outcome: "ready"; unitCount: number };

/**
 * Run at most MAX_BATCHES_PER_TURN batches of one build.
 *
 * `deadline` (same clock as ports.now()) is when the turn must have returned; leave the runtime's hard
 * timeout some room past it. Short of budget, the turn releases the lease at the stored cursor instead of
 * being killed and leaving it to expire. The first batch always runs, so every turn can make progress and
 * a single batch slower than the budget is still cut off.
 *
 * `plan` is recomputed by the caller from the artifact each turn with buildPlanLimits(batchSize);
 * a plan that differs from the one in the cursor fails the build. A port that throws is left to
 * propagate: the lease expires and the turn is counted, because `attempts` is raised at claim time.
 */
export async function runBuildTurn(
  ports: BuildPorts,
  plan: RetrievalIndexBatchPlan,
  owner: string,
  deadline = Number.POSITIVE_INFINITY,
): Promise<TurnResult> {
  let current = await ports.load();
  if (!current) return { outcome: "not_found" };
  if (current.state === "ready") return { outcome: "ready", unitCount: current.totalUnits };
  if (current.state === "failed") {
    // Heals a turn that died between recording the failure and closing the compile run.
    const errorCode = current.errorCode ?? "RETRIEVAL_BUILD_FAILED";
    await ports.failRun(errorCode);
    return { outcome: "failed", errorCode };
  }

  const commit = async (next: BuildState) => {
    if (!(await ports.save(current!, next))) return false;
    current = next;
    return true;
  };
  const renew = async () => {
    const lease = renewLease(current!, owner, ports.now());
    return lease.ok && commit(lease.next);
  };
  const fail = async (errorCode: string): Promise<TurnResult> => {
    // State first: if the lease is gone, this turn has no say over the run either.
    if (!(await commit({ ...released(current!, ports.now()), state: "failed", errorCode }))) return { outcome: "lease_lost" };
    await ports.failRun(errorCode);
    return { outcome: "failed", errorCode };
  };
  const retry = async (errorCode: string): Promise<TurnResult> =>
    (await commit({ ...released(current!, ports.now()), errorCode }))
      ? { outcome: "retry", errorCode }
      : { outcome: "lease_lost" };
  const stop = (result: { code: string; retryable: boolean }) =>
    result.retryable && current!.attempts < BUILD_MAX_ATTEMPTS ? retry(result.code) : fail(result.code);

  const lease = acquireLease(current, owner, ports.now());
  if (!lease.ok) return { outcome: "busy" };
  const exhausted = current.attempts >= BUILD_MAX_ATTEMPTS;
  if (!(await commit({ ...lease.next, state: "building", attempts: current.attempts + 1 }))) return { outcome: "busy" };
  // Turns that were killed outright never reach stop(); this is where they end.
  if (exhausted) return fail(current.errorCode ?? "RETRIEVAL_BUILD_ATTEMPTS_EXHAUSTED");

  const admitted = await ports.admit();
  if (!admitted.ok) return stop(admitted);

  if (plan.totalUnits !== current.totalUnits) return fail("BATCH_CURSOR_PLAN_MISMATCH");
  const slice = readBatchSlice(plan, current.cursor, MAX_BATCHES_PER_TURN);
  if (!slice.ok) return fail(slice.code);

  let slowestBatchMs: number | null = null;
  for (const batch of slice.batches) {
    const startedAt = ports.now();
    if (slowestBatchMs !== null && startedAt + slowestBatchMs * BATCH_BUDGET_MARGIN > deadline) break;
    if (!(await renew())) return { outcome: "lease_lost" };
    const units = await ports.writeUnits(batch.unitIds);
    if (!units.ok) return stop(units);
    const vectors = await ports.writeVectors(batch.unitIds);
    if (!vectors.ok) return stop(vectors);

    const after = renewLease(current, owner, ports.now());
    const cursor = cursorAfter(plan, batch);
    if (!after.ok || !(await commit({
      ...after.next, cursor, completedUnits: cursor.nextOffset, attempts: 0, errorCode: null,
    }))) return { outcome: "lease_lost" };
    slowestBatchMs = Math.max(slowestBatchMs ?? 0, ports.now() - startedAt);
  }

  if (current.cursor.nextOffset < plan.totalUnits) {
    const { completedUnits, totalUnits } = current;
    return (await commit(released(current, ports.now())))
      ? { outcome: "progress", completedUnits, totalUnits }
      : { outcome: "lease_lost" };
  }

  // The World may have been superseded or access revoked while the batches ran.
  const stillAdmitted = await ports.admit();
  if (!stillAdmitted.ok) return stop(stillAdmitted);
  if (!(await renew())) return { outcome: "lease_lost" };

  const stored = await ports.countStored();
  if (!stored.ok) return stop({ code: stored.code, retryable: true });
  // Both must equal the plan. Equal to each other is not enough: two short counts would pass.
  if (stored.units !== plan.totalUnits || stored.vectors !== plan.totalUnits) return fail("RETRIEVAL_BUILD_INCOMPLETE");

  const completed = await ports.completeRun({ unitCount: stored.units, embeddingCount: stored.vectors });
  if (!completed.ok) return stop(completed);
  return (await commit({ ...released(current, ports.now()), state: "ready", errorCode: null }))
    ? { outcome: "ready", unitCount: stored.units }
    : { outcome: "lease_lost" };
}
