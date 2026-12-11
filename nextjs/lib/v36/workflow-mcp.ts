/*
  W36-11 — the Workflow MCP contract, as a pure module.

  V36 (§10, and the W36-11 line in EXECUTION.md) separates two agent surfaces: the read-only Knowledge MCP,
  whose wire compatibility must not change, and a Workflow MCP whose operations propose and request work under
  an approval a person gives somewhere else. The repository already answers part of that surface
  (lib/agent-mcp-tools.ts, lib/agent-mcp-tools-workflow.ts); what it had no single copy of is the contract
  around it: the request envelope, the result envelope, the closed error set, the job state machine and the
  counters that have to add up before any of it is reported.

  This module is that copy. It reads no database, starts no job, mints no receipt and imports nothing, so a
  route, a tool and a test can hold the same rules without a deployment in between. The rows in
  WORKFLOW_OPERATIONS say, operation by operation, what answers it today and which part of the contract that
  answer does not yet carry; docs/v36/W36-11_AUDIT_AND_CONTRACT.md holds the evidence for each row.

  Nothing here is a claim that the Workflow MCP is deployed. Every row that is not DESIGN describes a reader
  that exists at this head; no row claims a tool the repository does not have.
*/

export const WORKFLOW_SCHEMA_VERSION = "tavonel-workflow-mcp-v1";

/* ---------------------------------------------------------------------------------------------------------
   Errors: one closed set. V36 §10 lists twelve codes; a malformed envelope had none, so INVALID_REQUEST is
   added here and marked as the addition it is rather than being folded into CONFLICT.
---------------------------------------------------------------------------------------------------------- */

export const WORKFLOW_ERROR_CODES = [
  "SCOPE_REQUIRED", "UNSUPPORTED_HOST", "GRANT_REVOKED", "STALE_PLAN", "BUDGET_EXCEEDED", "ROUTE_UNAVAILABLE",
  "NEEDS_REVIEW", "INCOMPATIBLE_PACKAGE", "INVALID_SIGNATURE", "CONFLICT", "RATE_LIMIT", "RETRYABLE_FAILURE",
  "INVALID_REQUEST",
] as const;
export type WorkflowErrorCode = (typeof WORKFLOW_ERROR_CODES)[number];

/** What the caller may do about it. `terminal` means trying again is the same answer. */
export type ErrorDisposition = "retry" | "ask_person" | "new_plan" | "unsupported" | "terminal";

export const WORKFLOW_ERROR_DISPOSITION: Readonly<Record<WorkflowErrorCode, ErrorDisposition>> = {
  SCOPE_REQUIRED: "ask_person",
  UNSUPPORTED_HOST: "unsupported",
  GRANT_REVOKED: "terminal",
  STALE_PLAN: "new_plan",
  BUDGET_EXCEEDED: "new_plan",
  ROUTE_UNAVAILABLE: "unsupported",
  NEEDS_REVIEW: "ask_person",
  INCOMPATIBLE_PACKAGE: "terminal",
  INVALID_SIGNATURE: "terminal",
  CONFLICT: "terminal",
  RATE_LIMIT: "retry",
  RETRYABLE_FAILURE: "retry",
  INVALID_REQUEST: "terminal",
};

/**
 * The sentence an agent may show a person: a closed table, so no store message, path, token or id can reach
 * it. A code the table does not name cannot exist — the record is typed over the tuple above.
 */
export const WORKFLOW_ERROR_MESSAGE: Readonly<Record<WorkflowErrorCode, string>> = {
  SCOPE_REQUIRED: "This connection has not been given a scope for that request. Choose the sources in the TAVONEL app first.",
  UNSUPPORTED_HOST: "This AI host cannot carry that step. Open the TAVONEL app to finish it.",
  GRANT_REVOKED: "Access for this connection was withdrawn, so nothing was done.",
  STALE_PLAN: "The plan changed since it was prepared. Prepare it again and approve the new one.",
  BUDGET_EXCEEDED: "The estimated cost is above the budget you set, so the work was held.",
  ROUTE_UNAVAILABLE: "No qualified way to process this material is available right now. Nothing was sent.",
  NEEDS_REVIEW: "This needs your review before it can continue.",
  INCOMPATIBLE_PACKAGE: "That package was built for a different version and was not loaded.",
  INVALID_SIGNATURE: "The signature on that package could not be verified, so it was not loaded.",
  CONFLICT: "Something else changed the same thing first. Read the current state before trying again.",
  RATE_LIMIT: "Too many requests from this connection. Try again in a moment.",
  RETRYABLE_FAILURE: "The step did not complete. Trying again may work.",
  INVALID_REQUEST: "That request was not in the form this connection accepts, so nothing was done.",
};

export type WorkflowFailure = Readonly<{
  ok: false;
  code: WorkflowErrorCode;
  disposition: ErrorDisposition;
  retryable: boolean;
  safe_message: string;
}>;

export function workflowFailure(code: WorkflowErrorCode): WorkflowFailure {
  const disposition = WORKFLOW_ERROR_DISPOSITION[code];
  return { ok: false, code, disposition, retryable: disposition === "retry", safe_message: WORKFLOW_ERROR_MESSAGE[code] };
}

/* ---------------------------------------------------------------------------------------------------------
   The request envelope (V36 §10). Authority is not in it: the actor, the workspace and the grant come from
   the authenticated connection on the server, so a key that tries to name one is an unknown key and the whole
   request is refused. That is why the allowed key list is exact rather than a denylist.
---------------------------------------------------------------------------------------------------------- */

export type BudgetLimit = Readonly<{ currency: string; units: number }>;

export const WORKFLOW_REQUEST_KEYS = [
  "schema_version", "idempotency_key", "scope_handle", "plan_digest", "expected_revision", "budget_limit",
  "approval_receipt", "cursor",
] as const;
export type WorkflowRequestKey = (typeof WORKFLOW_REQUEST_KEYS)[number];

export type WorkflowRequest = Readonly<{
  schema_version: string;
  idempotency_key?: string;
  scope_handle?: string;
  plan_digest?: string;
  expected_revision?: number;
  budget_limit?: BudgetLimit;
  approval_receipt?: string;
  cursor?: string;
}>;

export type WorkflowOperationName =
  | "preflight_compile" | "request_compile" | "get_job" | "cancel_job" | "review_candidate"
  | "request_activation" | "request_rollback" | "request_revoke";

export type RequestRule = Readonly<{ requires: readonly WorkflowRequestKey[]; forbidden: readonly WorkflowRequestKey[] }>;

/**
 * Per operation, what the envelope must and must not carry. `request_compile` is the narrow one the blueprint
 * names: a plan digest, the receipt of an approval given elsewhere, and an idempotency key. It cannot restate
 * the scope, the budget or the expected revision — those are in the plan the person approved, and a caller
 * allowed to send them could send different ones.
 */
export const WORKFLOW_REQUEST_RULES: Readonly<Record<WorkflowOperationName, RequestRule>> = {
  preflight_compile: { requires: ["idempotency_key"], forbidden: ["plan_digest", "approval_receipt"] },
  request_compile: { requires: ["plan_digest", "approval_receipt", "idempotency_key"], forbidden: ["scope_handle", "budget_limit", "expected_revision"] },
  get_job: { requires: [], forbidden: ["plan_digest", "approval_receipt", "budget_limit"] },
  cancel_job: { requires: ["idempotency_key"], forbidden: ["plan_digest", "approval_receipt", "budget_limit"] },
  review_candidate: { requires: ["idempotency_key"], forbidden: ["approval_receipt", "budget_limit"] },
  request_activation: { requires: ["plan_digest", "approval_receipt", "expected_revision", "idempotency_key"], forbidden: ["scope_handle", "budget_limit"] },
  request_rollback: { requires: ["plan_digest", "approval_receipt", "expected_revision", "idempotency_key"], forbidden: ["scope_handle", "budget_limit"] },
  request_revoke: { requires: ["idempotency_key"], forbidden: ["plan_digest", "approval_receipt", "budget_limit"] },
};

const IDEMPOTENCY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const CURRENCY = /^[A-Z]{3}$/;
/** A receipt is opaque: shape only, never parsed, decoded or interpreted here. */
const OPAQUE_RECEIPT = /^[A-Za-z0-9._~+=/-]{16,2048}$/;
const CURSOR = /^[A-Za-z0-9._~=-]{1,1024}$/;
const HANDLE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function validateWorkflowRequest(
  operation: WorkflowOperationName,
  value: unknown,
): { ok: true; request: WorkflowRequest } | WorkflowFailure {
  const invalid = workflowFailure("INVALID_REQUEST");
  if (!isRecord(value)) return invalid;
  // A const copy, so the narrowed record type survives into the helper below.
  const body = value;
  const keys = Object.keys(body);
  if (keys.some((key) => !(WORKFLOW_REQUEST_KEYS as readonly string[]).includes(key))) return invalid;
  const rule = WORKFLOW_REQUEST_RULES[operation];
  if (rule.requires.some((key) => !Object.hasOwn(body, key))) return invalid;
  if (rule.forbidden.some((key) => Object.hasOwn(body, key))) return invalid;
  if (body.schema_version !== WORKFLOW_SCHEMA_VERSION) return invalid;

  const request: { -readonly [K in keyof WorkflowRequest]: WorkflowRequest[K] } = { schema_version: WORKFLOW_SCHEMA_VERSION };
  const text = (key: string, pattern: RegExp): boolean => {
    const candidate = body[key];
    return candidate === undefined || (typeof candidate === "string" && pattern.test(candidate));
  };
  if (!text("idempotency_key", IDEMPOTENCY) || !text("scope_handle", HANDLE) || !text("plan_digest", DIGEST)
    || !text("approval_receipt", OPAQUE_RECEIPT) || !text("cursor", CURSOR)) return invalid;

  const revision = body.expected_revision;
  if (revision !== undefined) {
    if (!Number.isSafeInteger(revision) || (revision as number) < 0) return invalid;
    request.expected_revision = revision as number;
  }
  if (body.budget_limit !== undefined) {
    const budget = body.budget_limit;
    if (!isRecord(budget) || Object.keys(budget).some((key) => key !== "currency" && key !== "units")) return invalid;
    const currency = budget.currency;
    const units = budget.units;
    if (typeof currency !== "string" || !CURRENCY.test(currency)) return invalid;
    if (!Number.isSafeInteger(units) || (units as number) < 1) return invalid;
    request.budget_limit = { currency, units: units as number };
  }
  const idempotencyKey = body.idempotency_key;
  const scope = body.scope_handle;
  const digest = body.plan_digest;
  const receipt = body.approval_receipt;
  const cursor = body.cursor;
  if (typeof idempotencyKey === "string") request.idempotency_key = idempotencyKey;
  if (typeof scope === "string") request.scope_handle = scope;
  if (typeof digest === "string") request.plan_digest = digest;
  if (typeof receipt === "string") request.approval_receipt = receipt;
  if (typeof cursor === "string") request.cursor = cursor;
  return { ok: true, request };
}

/* ---------------------------------------------------------------------------------------------------------
   Cursors: bounded, and bound to the snapshot and the principal that cut them.

   This is the shape of the binding, not its signature. The signature belongs to whoever issues the cursor
   (the same signing material lib/action-receipt-signing.ts uses); what this refuses is a cursor presented by
   a caller whose snapshot or principal is not the one it was cut for, which is the check that survives a
   copy-paste between connections.
---------------------------------------------------------------------------------------------------------- */

export type CursorBinding = Readonly<{ snapshotId: string; principalRef: string }>;

export function bindCursor(binding: CursorBinding, position: number): string | null {
  if (!HANDLE.test(binding.snapshotId) || !HANDLE.test(binding.principalRef)) return null;
  if (!Number.isSafeInteger(position) || position < 0) return null;
  return `${binding.snapshotId}.${binding.principalRef}.${position}`;
}

export function readCursor(cursor: unknown, expected: CursorBinding): number | null {
  if (typeof cursor !== "string" || !CURSOR.test(cursor)) return null;
  const parts = cursor.split(".");
  if (parts.length !== 3) return null;
  const [snapshotId, principalRef, position] = parts as [string, string, string];
  if (snapshotId !== expected.snapshotId || principalRef !== expected.principalRef) return null;
  if (!/^(?:0|[1-9][0-9]{0,8})$/.test(position)) return null;
  return Number(position);
}

/* ---------------------------------------------------------------------------------------------------------
   The result envelope (V36 §10) and the census invariant behind its counters.

   discovered = accepted + held + excluded + failed + pending, mutually exclusive at one fixed snapshot. A
   result whose counters do not conserve is not reported with a smaller number: the read that produced them is
   wrong, and the answer is CONFLICT with nothing in it.
---------------------------------------------------------------------------------------------------------- */

export type CoverageCounters = Readonly<{
  discovered: number;
  accepted: number;
  held: number;
  excluded: number;
  failed: number;
  pending: number;
}>;

const COUNTER_KEYS = ["discovered", "accepted", "held", "excluded", "failed", "pending"] as const;

export function coverageConserves(counters: CoverageCounters): boolean {
  if (COUNTER_KEYS.some((key) => !Number.isSafeInteger(counters[key]) || counters[key] < 0)) return false;
  const rest = COUNTER_KEYS.filter((key) => key !== "discovered")
    .reduce((sum, key) => sum + counters[key], 0);
  return rest === counters.discovered;
}

/** Bounded output: a long list is cut and says so, rather than being sent whole or quietly shortened. */
export const WORKFLOW_RESULT_LIMITS = { held_reasons: 20, evidence_refs: 50 } as const;

export const WORKFLOW_NEXT_ACTIONS = [
  "none", "wait", "open_app", "approve_plan", "prepare_plan_again", "choose_scope", "retry", "review_candidate",
] as const;
export type WorkflowNextAction = (typeof WORKFLOW_NEXT_ACTIONS)[number];

export type WorkflowStatus = "accepted" | "held" | "failed" | "needs_review" | "running" | "settled";

export type WorkflowResult = Readonly<{
  status: WorkflowStatus;
  job_id: string | null;
  sequence: number | null;
  coverage: CoverageCounters | null;
  held_reasons: readonly string[];
  evidence_refs: readonly string[];
  receipt_id: string | null;
  retryable: boolean;
  safe_message: string;
  next_action: WorkflowNextAction;
  truncated: Readonly<{ held_reasons: boolean; evidence_refs: boolean }>;
}>;

export type WorkflowResultInput = Readonly<{
  status: WorkflowStatus;
  jobId?: string | null;
  sequence?: number | null;
  coverage?: CoverageCounters | null;
  heldReasons?: readonly string[];
  evidenceRefs?: readonly string[];
  receiptId?: string | null;
  nextAction?: WorkflowNextAction;
}>;

const STATUS_MESSAGE: Readonly<Record<WorkflowStatus, string>> = {
  accepted: "The request was accepted. The work continues outside this conversation, and its progress is read from the job.",
  held: "The request was held. Nothing ran, and the reasons are listed.",
  failed: "The step did not complete.",
  needs_review: "The result needs your review before it can become Active.",
  running: "The work is running. Its progress is read from the job.",
  settled: "The work is finished.",
};

export function buildWorkflowResult(
  input: WorkflowResultInput,
): { ok: true; result: WorkflowResult } | WorkflowFailure {
  const coverage = input.coverage ?? null;
  if (coverage !== null && !coverageConserves(coverage)) return workflowFailure("CONFLICT");
  if (input.sequence !== undefined && input.sequence !== null && (!Number.isSafeInteger(input.sequence) || input.sequence < 0)) {
    return workflowFailure("INVALID_REQUEST");
  }
  const held = [...(input.heldReasons ?? [])];
  const evidence = [...(input.evidenceRefs ?? [])];
  return {
    ok: true,
    result: {
      status: input.status,
      job_id: input.jobId ?? null,
      sequence: input.sequence ?? null,
      coverage,
      held_reasons: held.slice(0, WORKFLOW_RESULT_LIMITS.held_reasons),
      evidence_refs: evidence.slice(0, WORKFLOW_RESULT_LIMITS.evidence_refs),
      receipt_id: input.receiptId ?? null,
      retryable: input.status === "failed",
      safe_message: STATUS_MESSAGE[input.status],
      next_action: input.nextAction ?? "none",
      truncated: {
        held_reasons: held.length > WORKFLOW_RESULT_LIMITS.held_reasons,
        evidence_refs: evidence.length > WORKFLOW_RESULT_LIMITS.evidence_refs,
      },
    },
  };
}

/* ---------------------------------------------------------------------------------------------------------
   The job state machine (V36 §10). ACTIVE is reachable only through the activation approval, which is a
   separate request; nothing leaves ACTIVE, because a rollback is that request too and not a transition of the
   job that produced it.
---------------------------------------------------------------------------------------------------------- */

export const JOB_STATES = [
  "DRAFT", "SCOPED", "PREFLIGHTED", "AWAITING_APPROVAL", "QUEUED", "RUNNING", "VERIFYING",
  "REVIEW_REQUIRED", "VERIFIED_CANDIDATE", "ACTIVE", "CANCELLED", "DECLINED", "FAILED", "HELD", "EXPIRED",
] as const;
export type JobState = (typeof JOB_STATES)[number];

/** The blueprint's terminal five. ACTIVE is not one of them: it is the end of this pipeline, not an ending. */
export const TERMINAL_JOB_STATES = ["CANCELLED", "DECLINED", "FAILED", "HELD", "EXPIRED"] as const;

export const LEGAL_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  DRAFT: ["SCOPED"],
  SCOPED: ["PREFLIGHTED", "EXPIRED", "HELD"],
  PREFLIGHTED: ["AWAITING_APPROVAL", "DECLINED", "EXPIRED", "HELD"],
  AWAITING_APPROVAL: ["QUEUED", "DECLINED", "EXPIRED"],
  QUEUED: ["RUNNING", "CANCELLED", "FAILED", "HELD"],
  RUNNING: ["VERIFYING", "CANCELLED", "FAILED", "HELD"],
  VERIFYING: ["REVIEW_REQUIRED", "VERIFIED_CANDIDATE", "FAILED", "HELD"],
  REVIEW_REQUIRED: ["VERIFIED_CANDIDATE", "HELD", "FAILED"],
  VERIFIED_CANDIDATE: ["ACTIVE", "HELD", "EXPIRED"],
  ACTIVE: [],
  CANCELLED: [],
  DECLINED: [],
  FAILED: [],
  HELD: [],
  EXPIRED: [],
};

export function isJobState(value: unknown): value is JobState {
  return typeof value === "string" && (JOB_STATES as readonly string[]).includes(value);
}

export function isTerminalJobState(state: JobState): boolean {
  return (TERMINAL_JOB_STATES as readonly string[]).includes(state);
}

export function isLegalTransition(from: JobState, to: JobState): boolean {
  return LEGAL_TRANSITIONS[from].includes(to);
}

/** Cancelling is safe only where a worker is holding the job; before QUEUED the answer is a decline. */
export function isCancelable(state: JobState): boolean {
  return state === "QUEUED" || state === "RUNNING" || state === "VERIFYING";
}

/** The sequence a reader may report: an answer older than the last one seen is not an answer. */
export function advanceSequence(previous: number, next: number): number | null {
  if (!Number.isSafeInteger(previous) || previous < 0) return null;
  if (!Number.isSafeInteger(next) || next < 0) return null;
  return next > previous ? next : null;
}

/* ---------------------------------------------------------------------------------------------------------
   What this repository answers today, operation by operation.

   `state` is the truth label of the reader named in `servedBy`, and only of that reader: TESTED means a suite
   at this head drives it, CODE means it exists and no suite covers this part of it, DESIGN means no reader
   exists. `gap` is the part of the operation's contract the reader does not carry — it is never empty for a
   row that is not TESTED, and never a promise of when it will be.
---------------------------------------------------------------------------------------------------------- */

export type TruthState = "CODE" | "TESTED" | "DESIGN" | "UNKNOWN";
export type ServedBy = Readonly<{ kind: "tool" | "route" | "none"; name: string | null }>;

export type WorkflowOperation = Readonly<{
  operation: WorkflowOperationName;
  group: "Compile" | "Governance";
  state: TruthState;
  servedBy: ServedBy;
  gap: string;
}>;

export const WORKFLOW_OPERATIONS: readonly WorkflowOperation[] = [
  { operation: "preflight_compile", group: "Compile", state: "CODE", servedBy: { kind: "tool", name: "preflight_compile" },
    gap: "Behind two flags: the tool is listed only while TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED and TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED are both exactly \"true\"; this registry does not record whether an operator has set them. Its cost interval comes from an operator's route card, not from a measurement or a benchmark." },
  { operation: "request_compile", group: "Compile", state: "CODE", servedBy: { kind: "tool", name: "request_compile" },
    gap: "Binds the plan a person actually approved, through the approval receipt, so the agent cannot choose the scope or the budget it spends. Behind the same two flags: where they are not both set no workspace can start a compile this way, and propose_compile remains the surface that takes document ids." },
  { operation: "get_job", group: "Compile", state: "CODE", servedBy: { kind: "tool", name: "get_job" },
    gap: "The W36-11 tool carries the durable sequence the events stream resumes from, behind TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED; get_compile_job on the nine-tool table still answers state, counts and blockers without it, because its answer is pinned byte for byte." },
  { operation: "cancel_job", group: "Compile", state: "TESTED", servedBy: { kind: "tool", name: "cancel_compile" },
    gap: "A request only (performed:false, where: the app). Whether the state allows cancelling is reported, not decided." },
  { operation: "review_candidate", group: "Compile", state: "CODE", servedBy: { kind: "route", name: "POST /api/v1/reviews" },
    gap: "A signed-in person's route. No agent tool reads or records a review, and no digest of the reviewed candidate is bound into the record's request." },
  { operation: "request_activation", group: "Governance", state: "CODE", servedBy: { kind: "tool", name: "request_activation" },
    gap: "A request only: it reads the active revision, says whether the revision the caller names still matches, and answers performed:false with where the person activates. The compare-and-swap itself stays in POST /api/collections/{id}/promote, and the tool is behind its own flag." },
  { operation: "request_rollback", group: "Governance", state: "CODE", servedBy: { kind: "route", name: "POST /api/collections/{id}/world/rollback" },
    gap: "A signed-in person's route; no agent tool, and no approval receipt ties a rollback to the request that asked for it." },
  { operation: "request_revoke", group: "Governance", state: "DESIGN", servedBy: { kind: "none", name: null },
    gap: "The workflow table's request_disconnect is the closest request, and it is about a computer's grant, not a source, a world or a key. No agent tool asks for a revoke of those." },
];

/** The surface rules W36-11 is judged on, so a reader does not have to infer them from the rows above. */
export const WORKFLOW_SURFACE = {
  readMcpUnchanged: "The nine read-only tools and the published bridge are a separate wire surface; no workflow operation is added to them.",
  distinctScopes: "Workflow tools carry their own gate (TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED, exactly \"true\"), so a connection that has the read surface does not thereby have this one.",
  approvalElsewhere: "Every write-shaped operation is a request that answers where the person acts; no tool in the surface decides, spends, activates or revokes.",
  hostNegotiation: "Not implemented: nothing asks a host which release, task or elicitation support it has, so the portable job-id polling path is the only one exercised.",
  bounded: "Answers are cut at their limits and say they were cut; a cursor is bound to the snapshot and principal that cut it.",
} as const;

export const WORKFLOW_CONTRACT_GAPS = [
  "A plan digest, policy epoch, cost interval and approval receipt now exist, but only behind two flags; this registry holds no record that a workspace has preflighted or requested a compile through MCP, and the receipt is an HMAC under a server secret rather than a trust-store signature.",
  "No host capability discovery or negotiation exists; the host matrix in the blueprint has no reader.",
  "Job progress has a durable sequence in the events route but not in any MCP answer.",
] as const;
