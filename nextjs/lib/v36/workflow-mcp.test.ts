import { describe, expect, it } from "vitest";
import {
  JOB_STATES, LEGAL_TRANSITIONS, TERMINAL_JOB_STATES, WORKFLOW_ERROR_CODES, WORKFLOW_ERROR_MESSAGE, WORKFLOW_OPERATIONS,
  WORKFLOW_REQUEST_RULES, WORKFLOW_RESULT_LIMITS, WORKFLOW_SCHEMA_VERSION, advanceSequence, bindCursor, buildWorkflowResult,
  coverageConserves, isCancelable, isLegalTransition, isTerminalJobState, readCursor, validateWorkflowRequest, workflowFailure,
} from "@/lib/v36/workflow-mcp";

/*
  The W36-11 contract, held to itself. Everything here is a pure function over its arguments: no store, no route and
  no flag is read, so a failure below is a change in the contract and not in the deployment it was read from.
*/

const DIGEST = `sha256:${"a".repeat(64)}`;
const RECEIPT = "r".repeat(32);
const KEY = "client-key-1";
const BASE = { schema_version: WORKFLOW_SCHEMA_VERSION };

describe("the workflow error set is closed", () => {
  it("gives every code a sentence that names nothing internal", () => {
    for (const code of WORKFLOW_ERROR_CODES) {
      const message = WORKFLOW_ERROR_MESSAGE[code];
      expect(message.length).toBeGreaterThan(20);
      expect(message).not.toMatch(/\//);
      expect(message.toLowerCase()).not.toContain("token");
      expect(message.toLowerCase()).not.toContain("sha256");
    }
  });

  it("calls only a rate limit and a retryable failure retryable", () => {
    const retryable = WORKFLOW_ERROR_CODES.filter((code) => workflowFailure(code).retryable);
    expect(retryable).toEqual(["RATE_LIMIT", "RETRYABLE_FAILURE"]);
  });

  it("sends a stale plan back to a new plan and a revoked grant nowhere", () => {
    expect(workflowFailure("STALE_PLAN")).toMatchObject({ disposition: "new_plan", retryable: false });
    expect(workflowFailure("GRANT_REVOKED")).toMatchObject({ disposition: "terminal", retryable: false });
  });
});

describe("the request envelope carries no authority", () => {
  it("accepts the narrow request_compile the blueprint names", () => {
    const valid = validateWorkflowRequest("request_compile", { ...BASE, plan_digest: DIGEST, approval_receipt: RECEIPT, idempotency_key: KEY });
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;
    expect(valid.request.plan_digest).toBe(DIGEST);
    expect(valid.request.approval_receipt).toBe(RECEIPT);
  });

  it("refuses a request_compile that restates the scope, the budget or the revision", () => {
    for (const extra of [{ scope_handle: "scope-1" }, { budget_limit: { currency: "USD", units: 100 } }, { expected_revision: 3 }]) {
      const refused = validateWorkflowRequest("request_compile", { ...BASE, plan_digest: DIGEST, approval_receipt: RECEIPT, idempotency_key: KEY, ...extra });
      expect(refused).toMatchObject({ ok: false, code: "INVALID_REQUEST" });
    }
  });

  it("refuses a caller that names the actor or the workspace", () => {
    for (const named of [{ actor: "someone" }, { user_id: "someone" }, { workspace_key: "pilot-b" }]) {
      expect(validateWorkflowRequest("request_compile", { ...BASE, plan_digest: DIGEST, approval_receipt: RECEIPT, idempotency_key: KEY, ...named }))
        .toMatchObject({ ok: false, code: "INVALID_REQUEST" });
    }
  });

  it("refuses a malformed digest, receipt, idempotency key or schema version", () => {
    const bad = [
      { plan_digest: "sha256:not-a-digest", approval_receipt: RECEIPT, idempotency_key: KEY },
      { plan_digest: DIGEST, approval_receipt: "short", idempotency_key: KEY },
      { plan_digest: DIGEST, approval_receipt: RECEIPT, idempotency_key: "x" },
      { plan_digest: DIGEST, approval_receipt: RECEIPT, idempotency_key: KEY, schema_version: "tavonel-workflow-mcp-v2" },
    ];
    for (const input of bad) expect(validateWorkflowRequest("request_compile", { schema_version: WORKFLOW_SCHEMA_VERSION, ...input }).ok).toBe(false);
  });

  it("does not require an idempotency key to read a job, and refuses a plan digest there", () => {
    expect(validateWorkflowRequest("get_job", { ...BASE }).ok).toBe(true);
    expect(validateWorkflowRequest("get_job", { ...BASE, plan_digest: DIGEST })).toMatchObject({ ok: false, code: "INVALID_REQUEST" });
  });

  it("binds activation and rollback to an expected revision", () => {
    const missing = validateWorkflowRequest("request_activation", { ...BASE, plan_digest: DIGEST, approval_receipt: RECEIPT, idempotency_key: KEY });
    expect(missing).toMatchObject({ ok: false, code: "INVALID_REQUEST" });
    const complete = validateWorkflowRequest("request_activation", { ...BASE, plan_digest: DIGEST, approval_receipt: RECEIPT, idempotency_key: KEY, expected_revision: 0 });
    expect(complete.ok).toBe(true);
  });
});

describe("a cursor is bound to the snapshot and the principal that cut it", () => {
  const binding = { snapshotId: "snap-1", principalRef: "grant-1" };

  it("reads back only for the same binding", () => {
    const cursor = bindCursor(binding, 40);
    expect(typeof cursor).toBe("string");
    expect(readCursor(cursor, binding)).toBe(40);
    expect(readCursor(cursor, { ...binding, principalRef: "grant-2" })).toBeNull();
    expect(readCursor(cursor, { ...binding, snapshotId: "snap-2" })).toBeNull();
  });

  it("refuses a cursor with another part, another shape or no cursor at all", () => {
    expect(readCursor("snap-1.grant-1.40.extra", binding)).toBeNull();
    expect(readCursor("snap-1.grant-1.040", binding)).toBeNull();
    expect(readCursor(undefined, binding)).toBeNull();
    expect(bindCursor({ ...binding, snapshotId: "" }, 1)).toBeNull();
    expect(bindCursor(binding, -1)).toBeNull();
  });
});

describe("the counters of a result add up", () => {
  it("conserves exactly when the parts equal the denominator", () => {
    expect(coverageConserves({ discovered: 5, accepted: 2, held: 1, excluded: 1, failed: 1, pending: 0 })).toBe(true);
    expect(coverageConserves({ discovered: 5, accepted: 2, held: 1, excluded: 1, failed: 0, pending: 0 })).toBe(false);
    expect(coverageConserves({ discovered: 0, accepted: 0, held: 0, excluded: 0, failed: 0, pending: 0 })).toBe(true);
    expect(coverageConserves({ discovered: 1, accepted: 1, held: 0, excluded: 0, failed: 0, pending: -1 })).toBe(false);
  });

  it("answers CONFLICT and reports no counter when they do not", () => {
    const refused = buildWorkflowResult({ status: "settled", coverage: { discovered: 3, accepted: 1, held: 0, excluded: 0, failed: 0, pending: 0 } });
    expect(refused).toMatchObject({ ok: false, code: "CONFLICT" });
    expect(JSON.stringify(refused)).not.toContain("\"coverage\"");
  });

  it("cuts a long list and says that it cut it", () => {
    const built = buildWorkflowResult({
      status: "held",
      coverage: { discovered: 1, accepted: 0, held: 1, excluded: 0, failed: 0, pending: 0 },
      heldReasons: Array.from({ length: WORKFLOW_RESULT_LIMITS.held_reasons + 5 }, (_, index) => `reason-${index}`),
    });
    if (!built.ok) throw new Error("a conservative result was refused");
    expect(built.result.held_reasons).toHaveLength(WORKFLOW_RESULT_LIMITS.held_reasons);
    expect(built.result.truncated.held_reasons).toBe(true);
    expect(built.result.truncated.evidence_refs).toBe(false);
    expect(built.result.retryable).toBe(false);
  });

  it("refuses a sequence that is not a count", () => {
    expect(buildWorkflowResult({ status: "running", sequence: -2 })).toMatchObject({ ok: false, code: "INVALID_REQUEST" });
  });
});

describe("the job machine", () => {
  it("reaches ACTIVE only from a verified candidate and leaves it never", () => {
    expect(JOB_STATES.filter((state) => isLegalTransition(state, "ACTIVE"))).toEqual(["VERIFIED_CANDIDATE"]);
    expect(LEGAL_TRANSITIONS.ACTIVE).toEqual([]);
  });

  it("ends in the blueprint's five, and nothing leaves them", () => {
    for (const state of TERMINAL_JOB_STATES) {
      expect(isTerminalJobState(state)).toBe(true);
      expect(LEGAL_TRANSITIONS[state]).toEqual([]);
    }
    expect(isTerminalJobState("ACTIVE")).toBe(false);
    expect(isTerminalJobState("VERIFIED_CANDIDATE")).toBe(false);
  });

  it("never goes backwards along the pipeline", () => {
    expect(isLegalTransition("RUNNING", "AWAITING_APPROVAL")).toBe(false);
    expect(isLegalTransition("AWAITING_APPROVAL", "QUEUED")).toBe(true);
    expect(isLegalTransition("REVIEW_REQUIRED", "VERIFIED_CANDIDATE")).toBe(true);
  });

  it("cancels only where a worker holds the job", () => {
    expect(isCancelable("QUEUED")).toBe(true);
    expect(isCancelable("RUNNING")).toBe(true);
    expect(isCancelable("VERIFYING")).toBe(true);
    expect(isCancelable("AWAITING_APPROVAL")).toBe(false);
    expect(isCancelable("CANCELLED")).toBe(false);
  });

  it("reports a sequence only when it moves forward", () => {
    expect(advanceSequence(4, 5)).toBe(5);
    expect(advanceSequence(4, 4)).toBeNull();
    expect(advanceSequence(4, 3)).toBeNull();
    expect(advanceSequence(4, 4.5)).toBeNull();
    expect(advanceSequence(-1, 1)).toBeNull();
  });
});

describe("the operation registry says what exists and what does not", () => {
  it("names a reader for every row that is not DESIGN, and a gap for every row", () => {
    for (const row of WORKFLOW_OPERATIONS) {
      expect(row.gap.length).toBeGreaterThan(30);
      if (row.state === "DESIGN") expect(row.servedBy).toEqual({ kind: "none", name: null });
      else expect(row.servedBy.name).not.toBeNull();
    }
  });

  it("has exactly one rule and exactly one row per operation", () => {
    const operations = WORKFLOW_OPERATIONS.map((row) => row.operation).sort();
    expect(new Set(operations).size).toBe(operations.length);
    expect(Object.keys(WORKFLOW_REQUEST_RULES).sort()).toEqual(operations);
  });

  it("keeps the read surface out of the workflow rows", () => {
    const served = WORKFLOW_OPERATIONS.flatMap((row) => (row.servedBy.name === null ? [] : [row.servedBy.name]));
    for (const readTool of ["list_worlds", "search_world", "ask_world", "get_evidence"]) expect(served).not.toContain(readTool);
  });

  it("names the W36-11 tool that answers each Compile operation, and keeps what it lacks", () => {
    // Before the W36-11 tools existed, preflight was DESIGN and request_compile was propose_compile. Both rows now
    // name the tool that answers them, and neither claims to be deployed: each names its flags, and the cost is unmeasured.
    const preflightRow = WORKFLOW_OPERATIONS.find((row) => row.operation === "preflight_compile");
    expect(preflightRow?.servedBy).toEqual({ kind: "tool", name: "preflight_compile" });
    expect(preflightRow?.gap).toContain("route card");
    const requestCompile = WORKFLOW_OPERATIONS.find((row) => row.operation === "request_compile");
    expect(requestCompile?.servedBy).toEqual({ kind: "tool", name: "request_compile" });
    expect(requestCompile?.gap).toContain("approval receipt");
    for (const row of [preflightRow, requestCompile]) expect(row?.state).not.toBe("TESTED");
  });
});
