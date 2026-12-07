import { applyTransition, type RunReceipt, type RunRecord } from "./run-state";
import type { RunStore, StoreResult } from "./run-store";
import type { BatchExecutor, BatchLookup, BatchOutcome, BatchRecord, BatchWork, PauseReason, RunProgressRecord, WorkerDeps, WorkerStore } from "./run-worker";

/*
  WO-LI-6 test support: the database's rules for batches, pause and the lease, in memory, plus an executor that
  keeps its own ledger of what it spent. supabase/tests/large_intake_run_worker.sql is the proof of the real
  rules; this mirrors them so the worker's tests can run without a database, the way handlers.test.ts mirrors LI-1.
  Not imported by any non-test file.
*/

const no = <T>(code: string, status: number): StoreResult<T> => ({ ok: false, code, status });

export type World = ReturnType<typeof memoryWorld>;

export function memoryWorld(initial: RunRecord, options: { creditsLeft?: number; billingHold?: boolean; fingerprint?: string } = {}) {
  let run = initial;
  const receipts: RunReceipt[] = [];
  const batches = new Map<number, BatchRecord>();
  const controls = new Map<string, "pause" | "resume">();
  let pauseReason: PauseReason | null = null;
  let lease: { holder: string; until: number } | null = null;
  const log: string[] = [];
  const clock = { now: 1_000_000 };
  const account = { creditsLeft: options.creditsLeft ?? 1_000_000, billingHold: options.billingHold ?? false, fails: false };
  const price = { fingerprint: options.fingerprint ?? run.priceFingerprint };

  const spentCredits = () => [...batches.values()].reduce((sum, batch) => sum + (batch.state === "reserved" ? batch.credits : batch.state === "settled" ? batch.settledCredits ?? 0 : 0), 0);

  const runs: Pick<RunStore, "read" | "transition"> = {
    async read(workspaceKey, runId) {
      return { ok: true, value: run.runId === runId && run.workspaceKey === workspaceKey ? run : null };
    },
    async transition(input) {
      if (run.runId !== input.runId || run.workspaceKey !== input.workspaceKey) return no("RUN_NOT_FOUND", 404);
      log.push(`transition:${input.to}`);
      const applied = applyTransition(run, receipts, { key: input.key, to: input.to, code: input.code ?? null });
      if (!applied.ok) return no(applied.code === "KEY_CONFLICT" ? "RUN_KEY_CONFLICT" : "RUN_TRANSITION_REFUSED", 409);
      if (!applied.replayed) receipts.push(applied.receipt);
      run = applied.run;
      return { ok: true, value: { replayed: applied.replayed, run } };
    },
  };

  const store: WorkerStore = {
    async claimTurn(input) {
      if (input.ttlSeconds === 0) { if (lease?.holder === input.holder) lease = null; return { ok: true, value: { granted: true } }; }
      if (lease && lease.until > clock.now && lease.holder !== input.holder) return { ok: true, value: { granted: false } };
      lease = { holder: input.holder, until: clock.now + input.ttlSeconds * 1000 };
      return { ok: true, value: { granted: true } };
    },
    async readProgress() {
      return { ok: true, value: { pauseReason, controlCount: controls.size, batches: [...batches.values()].sort((a, b) => a.ordinal - b.ordinal).map((batch) => ({ ...batch })) } satisfies RunProgressRecord };
    },
    async reserveBatch(input) {
      log.push(`reserve:${input.ordinal}`);
      const existing = batches.get(input.ordinal);
      if (existing) {
        return existing.state !== "released" && existing.itemIds.join() === input.itemIds.join()
          ? { ok: true, value: { replayed: true, batch: { ...existing } } } : no("BATCH_CONFLICT", 409);
      }
      if (run.state !== "running") return no("RUN_NOT_RUNNING", 409);
      if (pauseReason) return no("RUN_PAUSED", 409);
      const approved = new Set(run.approvedItemIds ?? []);
      const taken = new Set([...batches.values()].filter((batch) => batch.state !== "released").flatMap((batch) => batch.itemIds));
      if (new Set(input.itemIds).size !== input.itemIds.length || input.itemIds.some((id) => !approved.has(id))) return no("BATCH_ITEM_NOT_APPROVED", 409);
      if (input.itemIds.some((id) => taken.has(id))) return no("BATCH_ITEM_RESERVED", 409);
      const priced = run.quote.items.filter((item) => input.itemIds.includes(item.id));
      const files = run.plan.files.filter((file) => input.itemIds.includes(file.id));
      if (priced.length !== input.itemIds.length) return no("BATCH_ITEM_NOT_APPROVED", 409);
      const credits = priced.reduce((sum, item) => sum + item.maximumCredits, 0);
      if (spentCredits() + credits > (run.approvedMaximumCredits ?? 0)) return no("ENVELOPE_EXCEEDED", 409);
      if (credits > input.creditsLeft) return no("NEEDS_ALLOWANCE", 402);
      const batch: BatchRecord = {
        ordinal: input.ordinal, itemIds: [...input.itemIds], files: input.itemIds.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0),
        pages: priced.reduce((sum, item) => sum + item.reservedPages, 0), credits, state: "reserved", settledCredits: null, settledPages: null, exceeded: false,
      };
      batches.set(batch.ordinal, batch);
      return { ok: true, value: { replayed: false, batch: { ...batch } } };
    },
    async settleBatch(input) {
      log.push(`settle:${input.ordinal}`);
      const batch = batches.get(input.ordinal);
      if (!batch) return no("BATCH_NOT_FOUND", 404);
      if (batch.state === "released") return no("BATCH_RELEASED", 409);
      if (batch.state === "settled") {
        return Math.min(input.observedCredits, batch.credits) === batch.settledCredits && input.observedPages === batch.settledPages
          ? { ok: true, value: { replayed: true, held: batch.exceeded, batch: { ...batch } } } : no("BATCH_CONFLICT", 409);
      }
      const exceeded = input.observedCredits > batch.credits || input.observedPages > batch.pages;
      Object.assign(batch, { state: "settled", settledCredits: Math.min(input.observedCredits, batch.credits), settledPages: input.observedPages, exceeded });
      if (exceeded) pauseReason = "count_exceeds";
      return { ok: true, value: { replayed: false, held: exceeded, batch: { ...batch } } };
    },
    async releaseBatch(input) {
      log.push(`release:${input.ordinal}`);
      const batch = batches.get(input.ordinal);
      if (!batch) return no("BATCH_NOT_FOUND", 404);
      if (batch.state === "settled") return no("BATCH_SETTLED", 409);
      if (batch.state === "released") return { ok: true, value: { replayed: true, batch: { ...batch } } };
      batch.state = "released";
      return { ok: true, value: { replayed: false, batch: { ...batch } } };
    },
    async control(input) {
      const prior = controls.get(input.key);
      if (prior) return prior === input.action ? { ok: true, value: { replayed: true, pauseReason } } : no("RUN_KEY_CONFLICT", 409);
      if (run.state !== "running") return no("RUN_NOT_RUNNING", 409);
      if (input.action === "pause") {
        pauseReason ??= input.reason;
      } else {
        if (pauseReason === null) return no("RUN_NOT_PAUSED", 409);
        if (pauseReason === "count_exceeds") return no("RUN_HELD", 409);
        pauseReason = null;
      }
      controls.set(input.key, input.action);
      return { ok: true, value: { replayed: false, pauseReason } };
    },
  };

  /** An executor with its own ledger, idempotent by key like the real one must be. */
  function executor(behaviour: {
    /** Spend, then throw: the crash between the spend and the settle. */
    crashAfterSpend?: () => boolean;
    /** Throw before spending anything. */
    crashBeforeSpend?: () => boolean;
    fail?: () => { kind: "operational" | "semantic" | "allowance"; code: string } | null;
    /** What the reader says it read, per batch. Default: exactly what was approved. */
    observed?: (work: BatchWork) => { pages: number; credits: number };
  } = {}) {
    const spent = new Map<string, { pages: number; credits: number }>();
    const calls: BatchWork[] = [];
    const impl: BatchExecutor = {
      async run(work): Promise<BatchOutcome> {
        calls.push(work);
        log.push(`execute:${work.ordinal}`);
        const failure = behaviour.fail?.() ?? null;
        if (failure) return { ok: false, ...failure };
        if (behaviour.crashBeforeSpend?.()) throw new Error("pod died");
        if (!spent.has(work.key)) {
          const approved = { pages: work.items.reduce((sum, item) => sum + item.maxPages, 0), credits: work.items.reduce((sum, item) => sum + item.maxCredits, 0) };
          spent.set(work.key, behaviour.observed?.(work) ?? approved);
        }
        if (behaviour.crashAfterSpend?.()) throw new Error("pod died after the spend");
        return { ok: true, ...spent.get(work.key)! };
      },
      async outcome(work): Promise<BatchLookup> {
        const found = spent.get(work.key);
        return found ? { state: "spent", ...found } : { state: "unspent" };
      },
    };
    return { impl, spent, calls };
  }

  const deps = (overrides: Partial<WorkerDeps> = {}): WorkerDeps => ({
    runs, store, executor: null, holder: "worker-aaaa",
    readCredits: async () => (account.fails ? { ok: false, code: "LARGE_INTAKE_ALLOWANCE_UNAVAILABLE", status: 503 } : { ok: true, creditsLeft: account.creditsLeft, billingHold: account.billingHold }),
    pricingFingerprint: async () => price.fingerprint,
    ...overrides,
  });

  return {
    runs, store, executor, deps, log, clock, account, price, batches,
    get run() { return run; },
    set run(next: RunRecord) { run = next; },
    get pauseReason() { return pauseReason; },
    set pauseReason(next: PauseReason | null) { pauseReason = next; },
    holdLease(holder: string, seconds: number) { lease = { holder, until: clock.now + seconds * 1000 }; },
    receipts,
  };
}
