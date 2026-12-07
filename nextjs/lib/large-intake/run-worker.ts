import { sha256Hex } from "./digest";
import { FAILURE_CODE, TERMINAL_STATES, planNeedsSplitter, transitionKey, type RunRecord } from "./run-state";
import type { RunStore, StoreFailure, StoreResult } from "./run-store";

/*
  WO-LI-6: the durable corpus run. An approved LI-1 run advances batch by batch inside the envelope the
  customer approved, can be paused and resumed, and says how far it has got.

  Switch. TAVONEL_LARGE_INTAKE_RUN_WORKER (exact string "true", default OFF, read per request) turns on
  pause, resume, advance and the progress block. TAVONEL_LARGE_INTAKE_PLAN_ENABLED (LI-1) still gates the
  routes; with the worker switch off every one of the new actions answers 404 exactly as the routes do with
  the plan switch off, and GET answers what LI-1 answered, byte for byte.

  The order of one batch, and why each step is where it is (CLAUDE.md: a worker ACKs only after its output is
  durable and a receipt is committed; every consumer is idempotent):

    1. claim the run's turn (a courtesy lease against duplicate work; correctness does not depend on it)
    2. RESERVE the batch in the database. This is the per-batch approval, recorded BEFORE any spend. The
       database takes the batch's credits, pages and bytes from the stored quote and plan, refuses an item
       that was not approved or that sits in another batch that is not released, and refuses a batch past the
       envelope or past the account.
    3. RUN the batch through the executor with a key derived from the run and the ordinal. The executor is
       idempotent by that key, so a second call with it never spends a second time.
    4. SETTLE what was observed, capped at what was reserved. A reader that reports more than was approved
       holds the run (`count_exceeds`) until the customer cancels it; no switch of theirs lifts it.

  A crash anywhere leaves the batch `reserved`. The next turn finds it and does steps 3-4 again with the same
  key, and never reserves a second batch over the same items (the database would refuse). A failure the
  executor reports as "nothing was spent" releases the batch (its items can be chosen again); a failure it
  cannot tell (it threw) leaves the batch reserved and says so (`BATCH_RESULT_UNKNOWN`), because releasing
  money that may have moved is the one wrong answer.

  Nothing here is an ETA. Progress is pages done, parts done and a stage (DESIGN section 4: G-T1 has no
  receipt), and every number it carries is a count of something that happened.

  The executor is a port. No processor, queue or ledger code is bound here; with no executor wired the worker
  answers `EXECUTOR_UNAVAILABLE` and changes nothing (no silent fallback).
*/

export const RUN_WORKER_FLAG = "TAVONEL_LARGE_INTAKE_RUN_WORKER";
export const runWorkerEnabled = (env: Record<string, string | undefined> = process.env): boolean => env[RUN_WORKER_FLAG] === "true";

/** Start values, uncalibrated. A batch is at most this many files (DESIGN 2.3 (h): 32, never above the 128 of one approval). */
export const DEFAULT_BATCH_FILES = 32;
export const MAX_BATCH_FILES = 128;
/** The existing approval's own page bound for one set of files (the 10,240-page limit LI-1 leaves untouched). */
export const MAX_BATCH_PAGES = 10_240;
/** One batch per turn: a turn is one invocation of the compile runner's kind (about a minute), so it does at most one. */
export const MAX_BATCHES_PER_TURN = 1;
export const TURN_LEASE_SECONDS = 90;

export type PauseReason = "customer" | "allowance" | "envelope" | "count_exceeds";
export const PAUSE_REASONS: readonly PauseReason[] = ["customer", "allowance", "envelope", "count_exceeds"];
export type BatchState = "reserved" | "settled" | "released";

export type BatchRecord = {
  ordinal: number;
  itemIds: string[];
  files: number;
  bytes: number;
  pages: number;
  credits: number;
  state: BatchState;
  settledCredits: number | null;
  settledPages: number | null;
  exceeded: boolean;
};

export type RunProgressRecord = { pauseReason: PauseReason | null; controlCount: number; batches: BatchRecord[] };

export type Failure = { ok: false; code: string; status: number; detail?: Record<string, unknown> };

// ---- the ports ------------------------------------------------------------------------------------------------

export interface WorkerStore {
  /** One worker at a time per run, for `ttlSeconds` (0 gives the turn up). A courtesy lease. */
  claimTurn(input: { workspaceKey: string; runId: string; holder: string; ttlSeconds: number }): Promise<StoreResult<{ granted: boolean }>>;
  readProgress(workspaceKey: string, runId: string): Promise<StoreResult<RunProgressRecord | null>>;
  /** Idempotent by (run, ordinal). The database derives credits, pages and bytes from the stored quote and plan. */
  reserveBatch(input: { workspaceKey: string; runId: string; ordinal: number; itemIds: readonly string[]; creditsLeft: number }): Promise<StoreResult<{ replayed: boolean; batch: BatchRecord }>>;
  /** Charges at most what the batch reserved; a count above the approval holds the run. */
  settleBatch(input: { workspaceKey: string; runId: string; ordinal: number; observedCredits: number; observedPages: number }): Promise<StoreResult<{ replayed: boolean; held: boolean; batch: BatchRecord }>>;
  releaseBatch(input: { workspaceKey: string; runId: string; ordinal: number }): Promise<StoreResult<{ replayed: boolean; batch: BatchRecord }>>;
  /** Pause or resume, idempotent by key. Pausing never overwrites a reason already there. */
  control(input: { workspaceKey: string; runId: string; key: string; action: "pause" | "resume"; reason: Exclude<PauseReason, "count_exceeds"> | null }): Promise<StoreResult<{ replayed: boolean; pauseReason: PauseReason | null }>>;
}

export type BatchWork = {
  workspaceKey: string;
  runId: string;
  ordinal: number;
  /** Derived from the run and the ordinal: the same batch always has the same key. */
  key: string;
  items: { id: string; bytes: number; maxPages: number; maxCredits: number }[];
};
export type BatchOutcome =
  | { ok: true; pages: number; credits: number }
  /** The executor KNOWS nothing was spent. If it cannot tell, it throws instead. */
  | { ok: false; kind: "operational" | "semantic" | "allowance"; code: string };
export type BatchLookup = { state: "spent"; pages: number; credits: number } | { state: "unspent" };

export interface BatchExecutor {
  /** Idempotent by `work.key`: a second call with the same key never spends a second time. */
  run(work: BatchWork): Promise<BatchOutcome>;
  /** What became of this key. Never spends. Used to close a batch of a run that was cancelled while it was in flight. */
  outcome(work: BatchWork): Promise<BatchLookup>;
}

export type WorkerDeps = {
  runs: Pick<RunStore, "read" | "transition">;
  store: WorkerStore;
  executor: BatchExecutor | null;
  /** The account's credits right now, for the run's owner. A failure is a failure, never an empty or a full allowance. */
  readCredits: (workspaceKey: string, userId: string) => Promise<{ ok: true; creditsLeft: number; billingHold: boolean } | Failure>;
  pricingFingerprint: () => Promise<string>;
  /** Names this worker for the turn lease (8 to 80 characters). */
  holder: string;
  maxBatchFiles?: number;
};

// ---- pure rules -----------------------------------------------------------------------------------------------

export type ItemInfo = { id: string; bytes: number; maxPages: number; maxCredits: number; parts: number };

/** The approved items in the quote's order, each joined to its plan file; null when an approved id is in neither (fail closed). */
export function approvedItems(run: Pick<RunRecord, "plan" | "quote" | "approvedItemIds">): ItemInfo[] | null {
  const approved = new Set(run.approvedItemIds ?? []);
  const files = new Map(run.plan.files.map((file) => [file.id, file]));
  const items: ItemInfo[] = [];
  for (const priced of run.quote.items) {
    if (!approved.has(priced.id)) continue;
    const file = files.get(priced.id);
    if (!file) return null;
    items.push({ id: priced.id, bytes: file.bytes, maxPages: priced.reservedPages, maxCredits: priced.maximumCredits, parts: Math.max(1, file.split?.parts ?? 1) });
  }
  return items.length === approved.size ? items : null;
}

const held = (batches: readonly BatchRecord[]) => batches.filter((batch) => batch.state !== "released");

/** Credits the run's batches hold or have been charged: reserved at what was reserved, settled at what was charged. */
export const creditsInUse = (batches: readonly BatchRecord[]): number =>
  batches.reduce((sum, batch) => sum + (batch.state === "reserved" ? batch.credits : batch.state === "settled" ? batch.settledCredits ?? 0 : 0), 0);

export const envelopeLeft = (run: Pick<RunRecord, "approvedMaximumCredits">, batches: readonly BatchRecord[]): number =>
  Math.max(0, (run.approvedMaximumCredits ?? 0) - creditsInUse(batches));

export type NextBatch = { itemIds: string[]; credits: number; pages: number; bytes: number };

/** The next batch: approved items no live batch holds, in order, at most `maxFiles` and `MAX_BATCH_PAGES`. Null when none are left. */
export function nextBatch(items: readonly ItemInfo[], batches: readonly BatchRecord[], maxFiles: number): NextBatch | null {
  const taken = new Set(held(batches).flatMap((batch) => batch.itemIds));
  const limit = Math.min(Math.max(1, Math.floor(maxFiles)), MAX_BATCH_FILES);
  const chosen: ItemInfo[] = [];
  let pages = 0;
  for (const item of items) {
    if (taken.has(item.id)) continue;
    if (chosen.length >= limit || (chosen.length > 0 && pages + item.maxPages > MAX_BATCH_PAGES)) break;
    chosen.push(item);
    pages += item.maxPages;
  }
  if (chosen.length === 0) return null;
  return {
    itemIds: chosen.map((item) => item.id),
    credits: chosen.reduce((sum, item) => sum + item.maxCredits, 0),
    pages,
    bytes: chosen.reduce((sum, item) => sum + item.bytes, 0),
  };
}

/** Every approved item is in a settled batch. */
export const allSettled = (items: readonly ItemInfo[], batches: readonly BatchRecord[]): boolean => {
  const done = new Set(batches.filter((batch) => batch.state === "settled").flatMap((batch) => batch.itemIds));
  return items.length > 0 && items.every((item) => done.has(item.id));
};

export const batchKey = (runId: string, ordinal: number): string => `bk-${sha256Hex(`${runId}|batch|${ordinal}`)}`;
export const controlKey = (runId: string, action: "pause" | "resume", discriminator: string): string =>
  `ck-${sha256Hex(`${runId}|${action}|${discriminator}`)}`;

const workFor = (run: RunRecord, batch: BatchRecord, items: readonly ItemInfo[]): BatchWork => {
  const byId = new Map(items.map((item) => [item.id, item]));
  return {
    workspaceKey: run.workspaceKey, runId: run.runId, ordinal: batch.ordinal, key: batchKey(run.runId, batch.ordinal),
    items: batch.itemIds.map((id) => { const item = byId.get(id)!; return { id, bytes: item.bytes, maxPages: item.maxPages, maxCredits: item.maxCredits }; }),
  };
};

// ---- what the owner is shown ----------------------------------------------------------------------------------

export type ProgressStage = "waiting" | "reading" | "paused_by_you" | "paused_allowance" | "paused_envelope" | "held_count" | "finished" | "stopped";

/** Counts and a stage. There is deliberately no field for time remaining: nothing here measured one (G-T1). */
export type RunProgressView = {
  stage: ProgressStage;
  files: { done: number; total: number };
  pages: { done: number; atMost: number };
  parts: { done: number; total: number };
  credits: { used: number; envelope: number };
  pauseReason: PauseReason | null;
  canPause: boolean;
  canResume: boolean;
};

export function progressView(run: RunRecord, progress: RunProgressRecord | null): RunProgressView {
  const items = approvedItems(run) ?? [];
  const batches = progress?.batches ?? [];
  const settled = new Set(batches.filter((batch) => batch.state === "settled").flatMap((batch) => batch.itemIds));
  const pauseReason = run.state === "running" ? progress?.pauseReason ?? null : null;
  const stage: ProgressStage =
    run.state === "done" ? "finished"
    : TERMINAL_STATES.includes(run.state) || run.state === "failed_operational" ? "stopped"
    : pauseReason === "customer" ? "paused_by_you"
    : pauseReason === "allowance" ? "paused_allowance"
    : pauseReason === "envelope" ? "paused_envelope"
    : pauseReason === "count_exceeds" ? "held_count"
    : run.state === "running" && batches.length > 0 ? "reading"
    : "waiting";
  return {
    stage,
    files: { done: items.filter((item) => settled.has(item.id)).length, total: items.length },
    pages: { done: batches.reduce((sum, batch) => sum + (batch.state === "settled" ? batch.settledPages ?? 0 : 0), 0), atMost: items.reduce((sum, item) => sum + item.maxPages, 0) },
    parts: { done: items.filter((item) => settled.has(item.id)).reduce((sum, item) => sum + item.parts, 0), total: items.reduce((sum, item) => sum + item.parts, 0) },
    credits: { used: creditsInUse(batches.filter((batch) => batch.state === "settled")), envelope: run.approvedMaximumCredits ?? 0 },
    pauseReason,
    canPause: run.state === "running" && pauseReason === null,
    canResume: run.state === "running" && (pauseReason === "customer" || pauseReason === "allowance" || pauseReason === "envelope"),
  };
}

// ---- one turn -------------------------------------------------------------------------------------------------

export type TurnOutcome =
  | { kind: "advanced"; ordinal: number; files: number; credits: number }
  | { kind: "done" }
  | { kind: "paused"; reason: PauseReason }
  | { kind: "busy" }
  | { kind: "idle"; code: "RUN_NOT_RUNNING" | "RUN_TERMINAL" }
  /** Nothing was spent or changed, and the reason is named. */
  | { kind: "blocked"; code: "EXECUTOR_UNAVAILABLE" | "SPLITTER_UNAVAILABLE" | "RUN_ITEM_UNKNOWN" | "ALLOWANCE_UNAVAILABLE" }
  | { kind: "failed"; failureClass: "operational" | "semantic"; code: string }
  /** The batch stays reserved; the next turn resumes it with the same key. */
  | { kind: "unresolved"; ordinal: number; code: "BATCH_RESULT_UNKNOWN" }
  | { kind: "error"; code: string; status: number };

const storeError = (failure: StoreFailure | Failure): TurnOutcome => ({ kind: "error", code: failure.code, status: failure.status });
const sanitizeCode = (code: string, fallback: string) => (FAILURE_CODE.test(code) ? code : fallback);

async function pause(run: RunRecord, reason: Exclude<PauseReason, "count_exceeds">, progress: RunProgressRecord, deps: WorkerDeps): Promise<TurnOutcome> {
  const done = await deps.store.control({
    workspaceKey: run.workspaceKey, runId: run.runId, action: "pause", reason,
    key: controlKey(run.runId, "pause", `worker:${reason}:${progress.controlCount}`),
  });
  return done.ok ? { kind: "paused", reason: done.value.pauseReason ?? reason } : storeError(done);
}

/** What became of the batches a run left open: spent ones are settled, unspent ones released. Used when a run ends mid-batch. */
async function closeOpenBatches(run: RunRecord, progress: RunProgressRecord, items: readonly ItemInfo[], deps: WorkerDeps): Promise<TurnOutcome | null> {
  for (const batch of progress.batches.filter((candidate) => candidate.state === "reserved")) {
    if (!deps.executor) return { kind: "blocked", code: "EXECUTOR_UNAVAILABLE" };
    let found: BatchLookup;
    try { found = await deps.executor.outcome(workFor(run, batch, items)); } catch { return { kind: "unresolved", ordinal: batch.ordinal, code: "BATCH_RESULT_UNKNOWN" }; }
    const closed = found.state === "spent"
      ? await deps.store.settleBatch({ workspaceKey: run.workspaceKey, runId: run.runId, ordinal: batch.ordinal, observedCredits: found.credits, observedPages: found.pages })
      : await deps.store.releaseBatch({ workspaceKey: run.workspaceKey, runId: run.runId, ordinal: batch.ordinal });
    if (!closed.ok) return storeError(closed);
  }
  return null;
}

async function finish(run: RunRecord, deps: WorkerDeps): Promise<TurnOutcome> {
  const moved = await deps.runs.transition({ workspaceKey: run.workspaceKey, runId: run.runId, key: transitionKey(run.runId, "done", "finish"), to: "done" });
  return moved.ok ? { kind: "done" } : storeError(moved);
}

async function execute(run: RunRecord, batch: BatchRecord, items: readonly ItemInfo[], deps: WorkerDeps): Promise<TurnOutcome> {
  const executor = deps.executor!;
  const work = workFor(run, batch, items);
  let outcome: BatchOutcome;
  try { outcome = await executor.run(work); } catch { return { kind: "unresolved", ordinal: batch.ordinal, code: "BATCH_RESULT_UNKNOWN" }; }
  const base = { workspaceKey: run.workspaceKey, runId: run.runId, ordinal: batch.ordinal };
  if (outcome.ok) {
    const settled = await deps.store.settleBatch({ ...base, observedCredits: outcome.credits, observedPages: outcome.pages });
    if (!settled.ok) return storeError(settled);
    if (settled.value.held) return { kind: "paused", reason: "count_exceeds" };
    return { kind: "advanced", ordinal: batch.ordinal, files: batch.files, credits: settled.value.batch.settledCredits ?? 0 };
  }
  // The executor says nothing was spent: the batch is released so its items can be chosen again.
  const released = await deps.store.releaseBatch(base);
  if (!released.ok) return storeError(released);
  if (outcome.kind === "allowance") {
    const progress = await deps.store.readProgress(run.workspaceKey, run.runId);
    return progress.ok && progress.value ? pause(run, "allowance", progress.value, deps) : { kind: "error", code: "LARGE_INTAKE_STORE_FAILED", status: 503 };
  }
  const to = outcome.kind === "semantic" ? "failed_semantic" : "failed_operational";
  const code = sanitizeCode(outcome.code, outcome.kind === "semantic" ? "BATCH_FAILED_SEMANTIC" : "BATCH_FAILED_OPERATIONAL");
  const moved = await deps.runs.transition({ workspaceKey: run.workspaceKey, runId: run.runId, key: transitionKey(run.runId, to, `batch-${batch.ordinal}`), to, code });
  return moved.ok ? { kind: "failed", failureClass: outcome.kind, code } : storeError(moved);
}

/**
 * One turn of the worker for one run. Advances at most MAX_BATCHES_PER_TURN batches. Safe to call twice at once
 * and to call again after a crash anywhere: the database, not this function, is what refuses a double reservation.
 */
export async function advanceRun(workspaceKey: string, runId: string, deps: WorkerDeps): Promise<TurnOutcome> {
  const read = await deps.runs.read(workspaceKey, runId);
  if (!read.ok) return storeError(read);
  let run = read.value;
  if (!run) return { kind: "error", code: "RUN_NOT_FOUND", status: 404 };
  const items = approvedItems(run);
  const settledOrOpen = async () => deps.store.readProgress(workspaceKey, runId);

  if (TERMINAL_STATES.includes(run.state)) {
    const progress = await settledOrOpen();
    if (!progress.ok) return storeError(progress);
    if (progress.value && items && progress.value.batches.some((batch) => batch.state === "reserved")) {
      // The same lease an advancing turn holds: a batch another worker is executing is not ours to release, or its spend lands unrecorded.
      const claim = await deps.store.claimTurn({ workspaceKey, runId, holder: deps.holder, ttlSeconds: TURN_LEASE_SECONDS });
      if (!claim.ok) return storeError(claim);
      if (!claim.value.granted) return { kind: "busy" };
      try {
        // Read again under the lease: what a turn settled while we waited is no longer open.
        const current = await settledOrOpen();
        if (!current.ok) return storeError(current);
        const closed = current.value ? await closeOpenBatches(run, current.value, items, deps) : null;
        if (closed) return closed;
      } finally {
        await deps.store.claimTurn({ workspaceKey, runId, holder: deps.holder, ttlSeconds: 0 }).catch(() => undefined);
      }
    }
    return { kind: "idle", code: "RUN_TERMINAL" };
  }
  if (run.state === "approved") {
    if (planNeedsSplitter(run)) return { kind: "blocked", code: "SPLITTER_UNAVAILABLE" };
    // Nothing starts, charges or is recorded for a run that cannot be executed: the checks come before the transition.
    if (!items) return { kind: "blocked", code: "RUN_ITEM_UNKNOWN" };
    if (!deps.executor) return { kind: "blocked", code: "EXECUTOR_UNAVAILABLE" };
    // Keyed by the version it starts from: a retry (failed_operational -> approved) is a new start, not a replay of the first.
    const started = await deps.runs.transition({ workspaceKey, runId, key: transitionKey(runId, "running", `start-${run.version}`), to: "running" });
    if (!started.ok) return storeError(started);
    run = started.value.run;
  }
  if (run.state !== "running") return { kind: "idle", code: "RUN_NOT_RUNNING" };
  if (!items) return { kind: "blocked", code: "RUN_ITEM_UNKNOWN" };
  if (!deps.executor) return { kind: "blocked", code: "EXECUTOR_UNAVAILABLE" };

  const claim = await deps.store.claimTurn({ workspaceKey, runId, holder: deps.holder, ttlSeconds: TURN_LEASE_SECONDS });
  if (!claim.ok) return storeError(claim);
  if (!claim.value.granted) return { kind: "busy" };
  try {
    const progressRead = await settledOrOpen();
    if (!progressRead.ok) return storeError(progressRead);
    const progress = progressRead.value;
    if (!progress) return { kind: "error", code: "RUN_NOT_FOUND", status: 404 };
    if (progress.pauseReason) return { kind: "paused", reason: progress.pauseReason };

    // A batch a crash left open is finished first, with the same key: no second batch over the same items.
    const open = progress.batches.find((batch) => batch.state === "reserved");
    if (open) return await execute(run, open, items, deps);

    const next = nextBatch(items, progress.batches, deps.maxBatchFiles ?? DEFAULT_BATCH_FILES);
    if (!next) return allSettled(items, progress.batches) ? await finish(run, deps) : { kind: "error", code: "RUN_BATCH_STATE_INVALID", status: 409 };

    if (next.credits > envelopeLeft(run, progress.batches)) return await pause(run, "envelope", progress, deps);
    const credits = await deps.readCredits(run.workspaceKey, run.userId);
    if (!credits.ok) return { kind: "blocked", code: "ALLOWANCE_UNAVAILABLE" };
    if (credits.billingHold || credits.creditsLeft < next.credits) return await pause(run, "allowance", progress, deps);

    const ordinal = progress.batches.reduce((most, batch) => Math.max(most, batch.ordinal), 0) + 1;
    const reserved = await deps.store.reserveBatch({ workspaceKey, runId, ordinal, itemIds: next.itemIds, creditsLeft: credits.creditsLeft });
    if (!reserved.ok) {
      // The database is the authority on both: a refusal there is a pause here, never a retry that could spend.
      if (reserved.code === "NEEDS_ALLOWANCE") return await pause(run, "allowance", progress, deps);
      if (reserved.code === "ENVELOPE_EXCEEDED") return await pause(run, "envelope", progress, deps);
      return storeError(reserved);
    }
    return await execute(run, reserved.value.batch, items, deps);
  } finally {
    await deps.store.claimTurn({ workspaceKey, runId, holder: deps.holder, ttlSeconds: 0 }).catch(() => undefined);
  }
}

// ---- the customer's controls ----------------------------------------------------------------------------------

export type ControlResult = { ok: true; replayed: boolean; progress: RunProgressView } | Failure;

export type ControlDeps = Pick<WorkerDeps, "runs" | "store" | "readCredits" | "pricingFingerprint">;

async function loadForControl(workspaceKey: string, runId: string, deps: ControlDeps): Promise<{ ok: true; run: RunRecord; progress: RunProgressRecord } | Failure> {
  const read = await deps.runs.read(workspaceKey, runId);
  if (!read.ok) return read;
  if (!read.value) return { ok: false, code: "RUN_NOT_FOUND", status: 404 };
  const progress = await deps.store.readProgress(workspaceKey, runId);
  if (!progress.ok) return progress;
  if (!progress.value) return { ok: false, code: "RUN_NOT_FOUND", status: 404 };
  return { ok: true, run: read.value, progress: progress.value };
}

/** The customer's pause. Idempotent: `requestId` makes a redelivered request the same request; without one, one pause per cycle. */
export async function pauseRun(workspaceKey: string, runId: string, requestId: string | null, deps: ControlDeps): Promise<ControlResult> {
  const loaded = await loadForControl(workspaceKey, runId, deps);
  if (!loaded.ok) return loaded;
  const { run, progress } = loaded;
  if (run.state !== "running") return { ok: false, code: "RUN_NOT_RUNNING", status: 409 };
  const done = await deps.store.control({
    workspaceKey, runId, action: "pause", reason: "customer",
    key: controlKey(runId, "pause", requestId ? `customer:${requestId}` : `customer:${progress.controlCount}`),
  });
  if (!done.ok) return done;
  return { ok: true, replayed: done.value.replayed, progress: progressView(run, { ...progress, pauseReason: done.value.pauseReason, controlCount: progress.controlCount + (done.value.replayed ? 0 : 1) }) };
}

/**
 * The customer's resume. Refused while the price the run was approved at is no longer the current price (a changed
 * price is a new confirmation: start a new run), while the account cannot cover the next batch, and for a hold.
 */
export async function resumeRun(workspaceKey: string, runId: string, requestId: string | null, deps: ControlDeps): Promise<ControlResult> {
  const loaded = await loadForControl(workspaceKey, runId, deps);
  if (!loaded.ok) return loaded;
  const { run, progress } = loaded;
  if (run.state !== "running") return { ok: false, code: "RUN_NOT_RUNNING", status: 409 };
  if (progress.pauseReason === null) return { ok: false, code: "RUN_NOT_PAUSED", status: 409 };
  if (progress.pauseReason === "count_exceeds") return { ok: false, code: "RUN_HELD", status: 409 };

  const fingerprint = await deps.pricingFingerprint().catch(() => "");
  if (fingerprint === "" || fingerprint !== run.priceFingerprint) return { ok: false, code: "PRICE_CHANGED_RECONFIRM", status: 409 };
  const items = approvedItems(run);
  if (!items) return { ok: false, code: "RUN_ITEM_UNKNOWN", status: 409 };
  const next = nextBatch(items, progress.batches, DEFAULT_BATCH_FILES);
  if (next) {
    const credits = await deps.readCredits(run.workspaceKey, run.userId);
    if (!credits.ok) return credits;
    if (credits.billingHold) return { ok: false, code: "BILLING_HOLD", status: 402 };
    if (credits.creditsLeft < next.credits) return { ok: false, code: "NEEDS_ALLOWANCE", status: 402, detail: { creditsNeeded: next.credits, creditsLeft: credits.creditsLeft } };
  }
  const done = await deps.store.control({
    workspaceKey, runId, action: "resume", reason: null,
    key: controlKey(runId, "resume", requestId ? `customer:${requestId}` : `customer:${progress.controlCount}`),
  });
  if (!done.ok) return done;
  return { ok: true, replayed: done.value.replayed, progress: progressView(run, { ...progress, pauseReason: done.value.pauseReason, controlCount: progress.controlCount + (done.value.replayed ? 0 : 1) }) };
}

export async function readProgress(workspaceKey: string, runId: string, deps: Pick<ControlDeps, "runs" | "store">): Promise<{ ok: true; progress: RunProgressView } | Failure> {
  const loaded = await loadForControl(workspaceKey, runId, deps as ControlDeps);
  return loaded.ok ? { ok: true, progress: progressView(loaded.run, loaded.progress) } : loaded;
}
