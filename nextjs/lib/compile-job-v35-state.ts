import type { CompileState } from "./compile-job-store";

/*
  W35-08: the V35 job state machine (Masterplan section 04) as a PROJECTION of the stored states.

  The store's thirteen states (`COMPILE_STATES`) are the only durable truth and are not forked here.
  A V35 state is derived from (stored state, error code, scope); the terminal V35 states that the
  store has no word for (DECLINED, EXPIRED, HELD) are stored as `failed` plus a machine code, so the
  database's "terminal is terminal" rule covers them without a migration.

    DRAFT -> SCOPED -> PREFLIGHTED -> AWAITING_APPROVAL -> QUEUED -> RUNNING -> VERIFYING
          -> REVIEW_REQUIRED | VERIFIED_CANDIDATE
    terminal: DECLINED CANCELLED FAILED EXPIRED HELD

  There is deliberately no ACTIVE state and no edge to one: a finished job is a candidate, and moving
  a world's active pointer is a separate compare-and-set owned by the release path, never by a job.
*/

export const V35_STATES = [
  "DRAFT", "SCOPED", "PREFLIGHTED", "AWAITING_APPROVAL", "QUEUED", "RUNNING", "VERIFYING",
  "REVIEW_REQUIRED", "VERIFIED_CANDIDATE", "DECLINED", "CANCELLED", "FAILED", "EXPIRED", "HELD",
] as const;
export type V35State = (typeof V35_STATES)[number];

export const V35_TERMINAL: readonly V35State[] = ["DECLINED", "CANCELLED", "FAILED", "EXPIRED", "HELD"];
/** The job's work is over and a candidate exists. It is still not active. */
export const V35_COMPLETE: readonly V35State[] = ["REVIEW_REQUIRED", "VERIFIED_CANDIDATE"];

export const V35_TRANSITIONS: Readonly<Record<V35State, readonly V35State[]>> = {
  DRAFT: ["SCOPED", "CANCELLED", "FAILED"],
  SCOPED: ["PREFLIGHTED", "CANCELLED", "FAILED"],
  PREFLIGHTED: ["AWAITING_APPROVAL", "HELD", "CANCELLED", "FAILED"],
  AWAITING_APPROVAL: ["QUEUED", "DECLINED", "EXPIRED", "HELD", "CANCELLED", "FAILED"],
  QUEUED: ["RUNNING", "HELD", "EXPIRED", "CANCELLED", "FAILED"],
  RUNNING: ["VERIFYING", "HELD", "CANCELLED", "FAILED"],
  VERIFYING: ["REVIEW_REQUIRED", "VERIFIED_CANDIDATE", "HELD", "CANCELLED", "FAILED"],
  REVIEW_REQUIRED: ["VERIFIED_CANDIDATE", "DECLINED", "CANCELLED"],
  VERIFIED_CANDIDATE: [],
  DECLINED: [], CANCELLED: [], FAILED: [], EXPIRED: [], HELD: [],
};

export const canTransitionV35 = (from: V35State, to: V35State) => V35_TRANSITIONS[from].includes(to);

/** Forward reachability: the store may skip states a legacy job never visits (no approval step). */
export function canReachV35(from: V35State, to: V35State): boolean {
  if (from === to) return true;
  const seen = new Set<V35State>([from]);
  const queue: V35State[] = [from];
  while (queue.length) {
    for (const next of V35_TRANSITIONS[queue.shift()!]) {
      if (next === to) return true;
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }
  return false;
}

export const APPROVAL_DECLINED = "APPROVAL_DECLINED";
export const APPROVAL_EXPIRED = "APPROVAL_EXPIRED";
/** Stored `failed` + one of these means the job stopped on purpose and may be retried only by a new approval. */
const EXPIRED_CODES = new Set([APPROVAL_EXPIRED, "BLOCKED_DECISION_EXPIRED"]);
const HELD_CODE = /^(HELD_|COMPILE_SOURCE_AUTHORITY_|COST_CAP_|POLICY_EPOCH_|SOURCE_GRANT_)/;

export function isHeldCode(code: string | null | undefined): boolean {
  return typeof code === "string" && HELD_CODE.test(code);
}

export function projectV35State(job: { state: CompileState; errorCode: string | null; documentIds: readonly string[] }): V35State {
  switch (job.state) {
    case "draft": return job.documentIds.length > 0 ? "SCOPED" : "DRAFT";
    case "preflight": return "PREFLIGHTED";
    case "awaiting_confirmation": return "AWAITING_APPROVAL";
    case "uploading": case "sanitizing": case "reading": return "QUEUED";
    case "structuring": case "resolving": return "RUNNING";
    case "building_world": return "VERIFYING";
    case "review_required": return "REVIEW_REQUIRED";
    case "ready": return "VERIFIED_CANDIDATE";
    case "cancelled": return "CANCELLED";
    case "failed":
      if (job.errorCode === APPROVAL_DECLINED) return "DECLINED";
      if (job.errorCode && EXPIRED_CODES.has(job.errorCode)) return "EXPIRED";
      return isHeldCode(job.errorCode) ? "HELD" : "FAILED";
  }
}

/** The store row a V35 terminal state is written as. Everything stays inside the existing states. */
export function storeTargetFor(state: "DECLINED" | "EXPIRED" | "HELD" | "FAILED" | "CANCELLED", code?: string): { state: CompileState; errorCode: string | null } {
  if (state === "CANCELLED") return { state: "cancelled", errorCode: null };
  if (state === "DECLINED") return { state: "failed", errorCode: APPROVAL_DECLINED };
  if (state === "EXPIRED") return { state: "failed", errorCode: code && EXPIRED_CODES.has(code) ? code : APPROVAL_EXPIRED };
  if (state === "HELD") return { state: "failed", errorCode: isHeldCode(code) ? code! : "HELD_UNSPECIFIED" };
  return { state: "failed", errorCode: code && !isHeldCode(code) && !EXPIRED_CODES.has(code) && code !== APPROVAL_DECLINED ? code : "JOB_FAILED" };
}

export type StreamCheck =
  | { ok: true; states: V35State[] }
  | { ok: false; code: "SEQUENCE_NOT_MONOTONIC" | "ILLEGAL_TRANSITION" | "EVENT_AFTER_TERMINAL"; at: number };

/**
 * An event stream as the ledger trigger writes it. The sequence must strictly increase, a settled
 * job must not appear again, and each projected state must be reachable from the one before it.
 */
export function checkEventStream(
  events: ReadonlyArray<{ sequence: number; state: CompileState; errorCode: string | null }>,
  documentIds: readonly string[] = ["x"],
): StreamCheck {
  const states: V35State[] = [];
  let last = Number.NEGATIVE_INFINITY;
  for (const [index, event] of events.entries()) {
    if (!(event.sequence > last)) return { ok: false, code: "SEQUENCE_NOT_MONOTONIC", at: index };
    last = event.sequence;
    const next = projectV35State({ state: event.state, errorCode: event.errorCode, documentIds });
    const prev = states[states.length - 1];
    if (prev !== undefined) {
      if (V35_TERMINAL.includes(prev) || prev === "VERIFIED_CANDIDATE") {
        if (next !== prev) return { ok: false, code: "EVENT_AFTER_TERMINAL", at: index };
      } else if (!canReachV35(prev, next)) return { ok: false, code: "ILLEGAL_TRANSITION", at: index };
    }
    states.push(next);
  }
  return { ok: true, states };
}
