import { sha256Hex } from "./digest";
import { applyTrustedCounts, type LargeIntakePlan, type TrustedCount } from "./plan";
import { quoteLargeIntake, type LargeIntakeQuote } from "./quote";

/*
  WO-LI-1: the durable "large intake run" as a state machine, and what its owner sees of it.

  A run row is the checkpoint (DESIGN 2.4 / 2.3 (h)): terminal is terminal, every transition carries an
  idempotency key derived from the run, the target and a discriminator, and a receipt per transition is
  kept, so a redelivered or retried request lands on the first attempt's result and writes nothing twice.
  The same transition table is written in the migration (supabase/migrations/20261130210000_*) and
  `run-state.test.ts` reads that file and fails when the two disagree.

    planned -> quoted -> approved -> splitting -> running -> done
    failed_operational (a pod, a network, a capability that is not there yet: retryable, back to approved)
    failed_semantic    (the data or the request is wrong: terminal)
    cancelled          (the customer's own stop: terminal)

  Operational and semantic failures are separate states with separate codes because they have separate
  recoveries (CLAUDE.md "Separate operational failure from semantic failure").

  No splitter exists in this work order. `advanceApproved` is where that is said: a run that needs
  splitting while none is available goes to failed_operational with SPLITTER_UNAVAILABLE, from which
  the only ways out are a retry (back to approved, when a splitter exists) or a cancel. It is never
  parked in `splitting` pretending to work.
*/

export const RUN_STATES = [
  "planned", "quoted", "approved", "splitting", "running", "done", "failed_operational", "failed_semantic", "cancelled",
] as const;
export type RunState = (typeof RUN_STATES)[number];

export const TRANSITIONS: Readonly<Record<RunState, readonly RunState[]>> = {
  planned: ["quoted", "failed_semantic", "cancelled"],
  quoted: ["approved", "failed_semantic", "cancelled"],
  approved: ["splitting", "running", "failed_operational", "failed_semantic", "cancelled"],
  splitting: ["running", "failed_operational", "failed_semantic", "cancelled"],
  running: ["done", "failed_operational", "failed_semantic", "cancelled"],
  failed_operational: ["approved", "cancelled"],
  done: [],
  failed_semantic: [],
  cancelled: [],
};

export const TERMINAL_STATES: readonly RunState[] = RUN_STATES.filter((state) => TRANSITIONS[state].length === 0);
export const FAILURE_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
export const failureClassOf = (state: RunState): "operational" | "semantic" | null =>
  state === "failed_operational" ? "operational" : state === "failed_semantic" ? "semantic" : null;
export const canTransition = (from: RunState, to: RunState): boolean => TRANSITIONS[from].includes(to);

export type RunRecord = {
  runId: string;
  workspaceKey: string;
  userId: string;
  state: RunState;
  /** Increases by one on every real transition; a replay leaves it alone. */
  version: number;
  failureClass: "operational" | "semantic" | null;
  failureCode: string | null;
  planDigest: string;
  quoteDigest: string;
  priceFingerprint: string;
  plan: LargeIntakePlan;
  quote: LargeIntakeQuote;
  /** The server's clock when the quote was stored. Approval expiry counts from it. */
  quoteIssuedAtMs: number;
  approvedItemIds: readonly string[] | null;
  approvedMaximumCredits: number | null;
  createdAt: string;
  updatedAt: string;
};

export type RunReceipt = { key: string; from: RunState; to: RunState; code: string | null; version: number };
export type TransitionRequest = { key: string; to: RunState; code?: string | null };
export type TransitionRefusal = "TRANSITION_REFUSED" | "KEY_CONFLICT" | "FAILURE_CODE_REQUIRED" | "FAILURE_CODE_NOT_ALLOWED" | "KEY_INVALID";

/**
 * The key a caller derives for a transition, so the same intent always has the same key: the run, the
 * target and a discriminator the caller owns (an attempt number for a retry, the quote digest for an
 * approval). Never random: a retry after a crash must reach the first attempt's receipt.
 */
export const transitionKey = (runId: string, to: RunState, discriminator: string): string =>
  `tk-${sha256Hex(`${runId}|${to}|${discriminator}`)}`;
const KEY = /^tk-[a-f0-9]{64}$/;

/** UUID-shaped, derived: a client's retry with the same request id reaches the same run. */
export function deriveRunId(workspaceKey: string, userId: string, clientRequestId: string): string {
  const hex = sha256Hex(`large-intake-run|${workspaceKey}|${userId}|${clientRequestId}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export type Applied =
  | { ok: true; run: RunRecord; receipt: RunReceipt; replayed: boolean }
  | { ok: false; code: TransitionRefusal };

/** The pure rule. The database function applies the same rule under a row lock; this one drives tests and the in-memory store. */
export function applyTransition(run: RunRecord, receipts: readonly RunReceipt[], request: TransitionRequest): Applied {
  if (!KEY.test(request.key)) return { ok: false, code: "KEY_INVALID" };
  const prior = receipts.find((receipt) => receipt.key === request.key);
  if (prior) return prior.to === request.to ? { ok: true, run, receipt: prior, replayed: true } : { ok: false, code: "KEY_CONFLICT" };
  if (!canTransition(run.state, request.to)) return { ok: false, code: "TRANSITION_REFUSED" };
  const failure = failureClassOf(request.to);
  const code = request.code ?? null;
  if (failure && (code === null || !FAILURE_CODE.test(code))) return { ok: false, code: "FAILURE_CODE_REQUIRED" };
  if (!failure && code !== null) return { ok: false, code: "FAILURE_CODE_NOT_ALLOWED" };
  const version = run.version + 1;
  return {
    ok: true,
    replayed: false,
    receipt: { key: request.key, from: run.state, to: request.to, code, version },
    run: { ...run, state: request.to, version, failureClass: failure, failureCode: failure ? code : null },
  };
}

/**
 * What happens to an approved run. A run with nothing to split goes on to the existing pipeline
 * (`running`); one that needs splitting goes to `splitting` only when a splitter can take it, and
 * otherwise says so, honestly, as an operational failure that a later retry can clear.
 */
export function advanceApproved(needsSplitter: boolean, splitterAvailable: boolean): { to: RunState; code: string | null } {
  if (!needsSplitter) return { to: "running", code: null };
  return splitterAvailable ? { to: "splitting", code: null } : { to: "failed_operational", code: "SPLITTER_UNAVAILABLE" };
}

export const planNeedsSplitter = (run: Pick<RunRecord, "plan" | "quote" | "approvedItemIds">): boolean => {
  const approved = new Set(run.approvedItemIds ?? []);
  return run.plan.files.some((file) => file.disposition === "needs_splitter" && approved.has(file.id));
};

// ---- what the owner sees ----------------------------------------------------------------------------------------

export type RunPhase = "waiting_for_you" | "waiting" | "working" | "finished" | "stopped";

const FAILURE_TEXT: Readonly<Record<string, { message: string; retryable: boolean }>> = {
  SPLITTER_UNAVAILABLE: {
    message: "Splitting long files is not available yet, so this run was not started. Nothing was reserved or charged. Keep it and retry once splitting is available, or cancel it.",
    retryable: true,
  },
};
const GENERIC_FAILURE = {
  operational: { message: "A step of this run stopped before it finished. Nothing was lost; you can retry it or cancel it.", retryable: true },
  semantic: { message: "This run cannot continue with what it was given. Start a new run with a corrected selection.", retryable: false },
} as const;

export type RunItemView = {
  id: string;
  state: "covered" | "held" | "refused" | "needs_worker_count";
  approved: boolean;
  disposition: "ready" | "needs_splitter" | "needs_worker_count" | "refused";
  pages: { basis: string; value: number | null; upperBound: number | null };
  maximumCredits: number | null;
  refusalCode: string | null;
  /** For a file waiting for a worker count: why, and what happens next. */
  notice: string | null;
};

export type RunStatusView = {
  runId: string;
  state: RunState;
  version: number;
  phase: RunPhase;
  summary: string;
  canApprove: boolean;
  canCancel: boolean;
  canRetry: boolean;
  failure: { class: "operational" | "semantic"; code: string; message: string; retryable: boolean } | null;
  counts: { items: number; covered: number; held: number; refused: number; needsWorkerCount: number; approved: number };
  totals: { pages: number; maximumCredits: number; maximumUsdCents: number } | null;
  items: RunItemView[];
  options: LargeIntakeQuote["options"];
  createdAt: string;
  updatedAt: string;
};

const PHASE: Readonly<Record<RunState, RunPhase>> = {
  planned: "waiting", quoted: "waiting_for_you", approved: "waiting", splitting: "working", running: "working",
  done: "finished", failed_operational: "stopped", failed_semantic: "stopped", cancelled: "stopped",
};
const SUMMARY: Readonly<Record<RunState, string>> = {
  planned: "Counting pages and preparing a quote.",
  quoted: "The quote is ready. Nothing starts until you approve it.",
  approved: "Approved. Waiting to start.",
  splitting: "Splitting long files into parts.",
  running: "Reading your files.",
  done: "Finished.",
  failed_operational: "Stopped before finishing.",
  failed_semantic: "Cannot continue.",
  cancelled: "Cancelled.",
};

const WAITING_FOR_COUNT = "Some pages could not be counted here. Our processing step counts them exactly, nothing is charged before that, and you approve the exact quote first.";

export function runStatusView(run: RunRecord): RunStatusView {
  const quoted = new Map(run.quote.items.map((item) => [item.id, item]));
  const approved = new Set(run.approvedItemIds ?? []);
  const items: RunItemView[] = run.plan.files.map((file) => {
    const price = quoted.get(file.id);
    const facts = file.pages;
    return {
      id: file.id,
      state: file.disposition === "needs_worker_count" ? "needs_worker_count" : !price ? "refused" : price.state,
      approved: approved.has(file.id),
      disposition: file.disposition,
      pages: facts === null ? { basis: "none", value: null, upperBound: null }
        : facts.basis === "server_probe_advisory" ? { basis: facts.basis, value: facts.pages, upperBound: facts.pages }
        : facts.basis === "worker_counted" ? { basis: facts.basis, value: facts.pages, upperBound: facts.pages }
        : facts.basis === "claimed" ? { basis: facts.basis, value: facts.pages, upperBound: facts.upperBound }
        : facts.basis === "unknown" ? { basis: facts.basis, value: null, upperBound: facts.upperBound }
        : { basis: facts.basis, value: null, upperBound: facts.upperBound },
      maximumCredits: price?.maximumCredits ?? null,
      refusalCode: file.refusal?.code ?? null,
      notice: file.notice,
    };
  });
  const failure = run.failureClass && run.failureCode
    ? { class: run.failureClass, code: run.failureCode, ...(FAILURE_TEXT[run.failureCode] ?? GENERIC_FAILURE[run.failureClass]) }
    : null;
  const live = !TERMINAL_STATES.includes(run.state);
  return {
    runId: run.runId,
    state: run.state,
    version: run.version,
    phase: PHASE[run.state],
    summary: failure ? failure.message
      : run.state === "quoted" && items.some((item) => item.state === "needs_worker_count") ? WAITING_FOR_COUNT
      : SUMMARY[run.state],
    // Not while any file still waits for its exact count: there is no exact quote to approve yet.
    canApprove: run.state === "quoted" && !items.some((item) => item.state === "needs_worker_count"),
    canCancel: live,
    canRetry: run.state === "failed_operational" && (failure?.retryable ?? false),
    failure,
    counts: {
      items: items.length,
      covered: items.filter((item) => item.state === "covered").length,
      held: items.filter((item) => item.state === "held").length,
      refused: items.filter((item) => item.state === "refused").length,
      needsWorkerCount: items.filter((item) => item.state === "needs_worker_count").length,
      approved: items.filter((item) => item.approved).length,
    },
    totals: run.quote.items.length === 0 ? null
      : { pages: run.quote.totals.pages, maximumCredits: run.quote.totals.maximumCredits, maximumUsdCents: run.quote.totals.maximumUsdCents },
    items,
    options: run.quote.options,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

// ---- the worker's count reaches a run ----------------------------------------------------------------------------

/**
 * The stub of the path WO-LI-2's worker will take: it counted the pages of the files that were waiting, and the
 * run's plan and quote are made again from those counts, with the SAME allowance, envelope, order and price
 * fingerprint the run was quoted with. The result has a new plan digest and a new quote digest, so approval
 * is of the new quote only; a run that is not `quoted` is not touched (an approved run's quote is what was
 * approved). Pure: persisting the new plan and quote (and the receipt) is the worker's work order.
 */
export function withWorkerCounts(run: RunRecord, counts: Readonly<Record<string, TrustedCount>>):
  { ok: true; plan: LargeIntakePlan; quote: LargeIntakeQuote; stillWaiting: number } | { ok: false; code: "RUN_NOT_QUOTED" | "QUOTE_UNAVAILABLE" } {
  if (run.state !== "quoted") return { ok: false, code: "RUN_NOT_QUOTED" };
  const plan = applyTrustedCounts(run.plan, counts);
  const quoted = quoteLargeIntake({ plan, allowance: run.quote.allowance, pricingFingerprint: run.quote.pricingFingerprint, order: run.quote.order });
  if (!quoted.ok) return { ok: false, code: "QUOTE_UNAVAILABLE" };
  return { ok: true, plan, quote: quoted.quote, stillWaiting: plan.totals.needsWorkerCount };
}
