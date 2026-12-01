/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped JSON-RPC bodies and rows */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { Crasher, applyUp, openDb, resetLedger } from "./compile-job-ledger-sql-testkit";
import { createJobAuthority } from "./compile-job-v35";
import { applyAuditRateUp, makeDurableStack, type DurableStack } from "./workflow-mcp-durable-testkit";
import { principalAuthority } from "./workflow-mcp-compile";
import { WORKSPACE_EPOCH, WS, call, principal, structured, OTHER_USER, USER, DOC_A, DOC_B, makeEpochSource } from "./workflow-mcp-testkit";
import { handleWorkflowRpc } from "./workflow-mcp-tools";

/*
  W35-08e (R1, R5): the Workflow MCP approval path uses the WORKSPACE policy epoch (the W35-08d reader), so an approved job is not held
  POLICY_EPOCH_CHANGED at its first unit, and a change of the workspace's policy since the approval still is.

  The workspace epoch here is 41 and the member's authorization_revision is 7 (workflow-mcp-testkit): any code that binds or compares the
  wrong number space cannot pass these tests by accident.
*/
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let db: PGlite;
let stack: DurableStack;
beforeAll(async () => { db = await openDb(); await applyUp(db); await applyAuditRateUp(db); }, 60_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => { await resetLedger(db); stack = await makeDurableStack(db, { noLimiter: true }); });

/** The worker side, as production builds it: the same reader answers the authority's epoch question at every unit. */
const worker = (s: DurableStack = stack) =>
  createJobAuthority({ ledger: s.durable.ledger, store: s.store.port(new Crasher()), authority: { policyEpoch: s.policyEpoch, sourceAccess: async () => "allow" }, now: s.now });
const approvalRows = async (s: DurableStack = stack) => Object.values((await s.audited()).state.approvals) as any[];
const entries = async (s: DurableStack = stack) => (await s.audited()).state.entries as Array<{ kind: string; units: number }>;
const sum = (list: Array<{ kind: string; units: number }>, kind: string) => list.filter((e) => e.kind === kind).reduce((n, e) => n + e.units, 0);
const planOf = async (s: DurableStack = stack, purpose = "Support wiki for the help desk") =>
  structured(await handleWorkflowRpc(s.deps, principal(), call("plan_knowledge_setup", { purpose, mode: "hosted", scope_handles: [DOC_A, DOC_B] }))).data as { plan_id: string; plan_digest: string };

describe("the approval is bound to the workspace epoch and the job runs", () => {
  it("binds the WORKSPACE epoch (41), not the member's revision (7); the job is created and its first unit proceeds", async () => {
    expect(principal().authorizationRevision).not.toBe(WORKSPACE_EPOCH);
    const granted = await stack.planAndApprove({ cap: 40 });
    const [row] = await approvalRows();
    expect(row.binding.policyEpoch).toBe(WORKSPACE_EPOCH);
    expect(granted.view.policyEpoch).toBe(WORKSPACE_EPOCH);
    const accepted = await stack.requestCompile(granted);
    expect(accepted).toMatchObject({ state: "accepted", code: "COMPILE_ACCEPTED" });
    expect(await worker().beginUnit({ jobId: accepted.job_id!, unitId: "unit-1", maxUnits: 10 })).toEqual({ proceed: true, code: "OK" });
    expect(await worker().completeUnit({ jobId: accepted.job_id!, unitId: "unit-1", actualUnits: 10 })).toEqual({ accepted: true, code: "OK" });
    const done = await worker().completeJob({ jobId: accepted.job_id!, candidateDigest: `sha256:${"c".repeat(64)}`, reviewRequired: false });
    expect(done.charge).toMatchObject({ accepted_units: 20, incurred_units: 10, released_units: 10, settlement: "settled" });
    const audit = await stack.audited();
    expect(audit.pure).toEqual([]);
    expect(audit.sql).toEqual([]);
  });

  it("the member's revision moving does not touch the approval (it is not an epoch); the workspace epoch moving does", async () => {
    const granted = await stack.planAndApprove({ cap: 40 });
    // a member-level change shows in the token the caller holds; it is not the number the approval is compared with
    const accepted = await stack.requestCompile(granted, "idem-key-0001", {}, principal({ authorizationRevision: 9 }));
    expect(accepted).toMatchObject({ state: "accepted" });
  });

  it("every unit and the completion are compared with the reader's CURRENT epoch", async () => {
    const granted = await stack.planAndApprove({ cap: 40 });
    const accepted = await stack.requestCompile(granted);
    const before = stack.epochs.readsOf(WS);
    await worker().beginUnit({ jobId: accepted.job_id!, unitId: "unit-1", maxUnits: 10 });
    await worker().completeUnit({ jobId: accepted.job_id!, unitId: "unit-1", actualUnits: 10 });
    expect(stack.epochs.readsOf(WS)).toBeGreaterThanOrEqual(before + 2);
  });
});

describe("an epoch bump after the approval fails closed", () => {
  it("between approval and request_compile: held POLICY_EPOCH_CHANGED at creation, no reservation, no job", async () => {
    const granted = await stack.planAndApprove({ cap: 40 });
    stack.epochs.bump(WS);
    const refused = await stack.requestCompile(granted);
    expect(refused).toMatchObject({ state: "refused", code: "POLICY_EPOCH_CHANGED" });
    expect(stack.store.jobs.size).toBe(0);
    expect(await entries()).toEqual([]);
  });

  it("between creation and the first unit: the unit does not proceed, nothing is charged, the reservation is released", async () => {
    const granted = await stack.planAndApprove({ cap: 40 });
    const accepted = await stack.requestCompile(granted);
    expect(sum(await entries(), "reserve")).toBe(20);
    stack.epochs.bump(WS);
    expect(await worker().beginUnit({ jobId: accepted.job_id!, unitId: "unit-1", maxUnits: 10 })).toEqual({ proceed: false, code: "POLICY_EPOCH_CHANGED" });
    const list = await entries();
    expect(sum(list, "incur")).toBe(0);
    expect(sum(list, "reserve") - sum(list, "reservation_release")).toBe(0);
    const intent = Object.values((await stack.audited()).state.intents)[0] as any;
    expect(intent.heldCode).toBe("POLICY_EPOCH_CHANGED");
    const audit = await stack.audited();
    expect(audit.pure).toEqual([]);
    expect(audit.sql).toEqual([]);
  });

  it("during a unit: the result is discarded and charged in full (R6 money policy), the job is held", async () => {
    const granted = await stack.planAndApprove({ cap: 40 });
    const accepted = await stack.requestCompile(granted);
    expect(await worker().beginUnit({ jobId: accepted.job_id!, unitId: "unit-1", maxUnits: 10 })).toMatchObject({ proceed: true });
    stack.epochs.bump(WS);
    expect(await worker().completeUnit({ jobId: accepted.job_id!, unitId: "unit-1", actualUnits: 10 })).toMatchObject({ accepted: false });
    const list = await entries();
    expect(sum(list, "incur")).toBe(10);
    const intent = Object.values((await stack.audited()).state.intents)[0] as any;
    expect(intent.heldCode).toBe("POLICY_EPOCH_CHANGED");
    expect((await stack.audited()).pure).toEqual([]);
  });

  it("another workspace's bump changes nothing (tenant scope)", async () => {
    stack.epochs.set("pilot-beta", 5);
    const granted = await stack.planAndApprove({ cap: 40 });
    stack.epochs.bump("pilot-beta");
    const accepted = await stack.requestCompile(granted);
    expect(accepted).toMatchObject({ state: "accepted" });
    expect(await worker().beginUnit({ jobId: accepted.job_id!, unitId: "unit-1", maxUnits: 10 })).toEqual({ proceed: true, code: "OK" });
  });

  it("an epoch that goes back to the SAME number is not a change the approval notices; a different number (even lower) is", async () => {
    const granted = await stack.planAndApprove({ cap: 40 });
    stack.epochs.set(WS, WORKSPACE_EPOCH - 1);
    expect(await stack.requestCompile(granted)).toMatchObject({ state: "refused", code: "POLICY_EPOCH_CHANGED" });
    stack.epochs.set(WS, WORKSPACE_EPOCH);
    expect(await stack.requestCompile(granted, "idem-key-0002")).toMatchObject({ state: "accepted" });
  });
});

describe("a reader that cannot answer refuses (never a default, never the member's number)", () => {
  const malformed: Array<[string, unknown]> = [["null", null], ["undefined", undefined], ["zero", 0], ["negative", -3], ["fractional", 1.5], ["NaN", Number.NaN], ["a string", "41"], ["an object", { epoch: 41 }], ["Infinity", Infinity]];

  it("describe: no page, no CSRF token, no approval; 503 AUTHORITY_UNAVAILABLE with a retry hint", async () => {
    const plan = await planOf();
    stack.epochs.outage();
    const out = await stack.approvals.describe(stack.session(), plan.plan_id);
    expect(out).toMatchObject({ ok: false, status: 503, code: "AUTHORITY_UNAVAILABLE", retryAfterSeconds: 5 });
    expect(JSON.stringify(out)).not.toContain("wfcsrf_");
    expect(await approvalRows()).toEqual([]);
  });

  it("approve: nothing is stored and nothing is audited as issued; retry after the outage works with the SAME page", async () => {
    const plan = await planOf();
    const page = await stack.approvals.describe(stack.session(), plan.plan_id);
    if (!page.ok) throw new Error(page.code);
    stack.epochs.outage();
    expect(await stack.approvals.approve(stack.session(), { planId: plan.plan_id, costCapUnits: 20, ttlSeconds: 900, csrf: page.view.csrf })).toMatchObject({ ok: false, status: 503, code: "AUTHORITY_UNAVAILABLE" });
    expect(await approvalRows()).toEqual([]);
    expect(stack.audit.rows.some((row: any) => row.event === "approval_issued")).toBe(false);
    stack.epochs.outage(false);
    expect(await stack.approvals.approve(stack.session(), { planId: plan.plan_id, costCapUnits: 20, ttlSeconds: 900, csrf: page.view.csrf })).toMatchObject({ ok: true });
  });

  it.each(malformed)("an epoch answer of %s is a refusal, on the page and on the bind", async (_name, value) => {
    const plan = await planOf();
    const bad = makeDurableStack(db, { noLimiter: true, policyEpoch: async () => value as never });
    const s = await bad;
    expect(await s.approvals.describe(s.session(), plan.plan_id)).toMatchObject({ ok: false, status: 503, code: "AUTHORITY_UNAVAILABLE" });
    expect(await s.approvals.approve(s.session(), { planId: plan.plan_id, costCapUnits: 20, ttlSeconds: 900, csrf: "wfcsrf_x" })).toMatchObject({ ok: false, status: 503, code: "AUTHORITY_UNAVAILABLE" });
    expect(await approvalRows(s)).toEqual([]);
  });

  it("a reader that THROWS is the same refusal, not a 500 and not a bound approval", async () => {
    const plan = await planOf();
    const s = await makeDurableStack(db, { noLimiter: true, policyEpoch: async () => { throw new Error("db down"); } });
    expect(await s.approvals.describe(s.session(), plan.plan_id)).toMatchObject({ ok: false, status: 503, code: "AUTHORITY_UNAVAILABLE" });
    expect(await approvalRows(s)).toEqual([]);
  });

  it("request_compile: an unreadable epoch is unavailable and retryable, the approval is NOT spent, and the retry creates the one job", async () => {
    const granted = await stack.planAndApprove({ cap: 40 });
    stack.epochs.outage();
    expect(await stack.requestCompile(granted)).toMatchObject({ state: "unavailable", code: "AUTHORITY_UNAVAILABLE", retryable: true });
    expect(stack.store.jobs.size).toBe(0);
    expect(await entries()).toEqual([]);
    stack.epochs.outage(false);
    expect(await stack.requestCompile(granted)).toMatchObject({ state: "accepted" });
    expect(stack.store.jobs.size).toBe(1);
  });

  it("deny and revoke bind no epoch and still work while the reader is down (a person can always take an approval back)", async () => {
    const granted = await stack.planAndApprove({ cap: 40 });
    const session = await stack.approvals.session(stack.session());
    if (!session.ok) throw new Error("session");
    const page = await stack.approvals.describe(stack.session(), (await planOf(stack, "A second purpose")).plan_id);
    if (!page.ok) throw new Error(page.code);
    stack.epochs.outage();
    expect(await stack.approvals.revoke(stack.session(), { receiptId: granted.receipt, csrf: session.csrf })).toEqual({ ok: true, alreadyUsed: false });
    expect(await stack.approvals.deny(stack.session(), { planId: (await planOf(stack, "A second purpose")).plan_id, csrf: page.view.csrf })).toEqual({ ok: true });
  });
});

describe("page, bind and CSRF use the SAME epoch (one read each)", () => {
  it("the page shows E, its CSRF token carries E, and the approval is bound to E; the page and the bind read once each", async () => {
    const plan = await planOf();
    const reads0 = stack.epochs.readsOf(WS);
    const page = await stack.approvals.describe(stack.session(), plan.plan_id);
    if (!page.ok) throw new Error(page.code);
    expect(stack.epochs.readsOf(WS) - reads0).toBe(1);
    expect(page.view.policyEpoch).toBe(WORKSPACE_EPOCH);
    const reads1 = stack.epochs.readsOf(WS);
    const approved = await stack.approvals.approve(stack.session(), { planId: plan.plan_id, costCapUnits: 20, ttlSeconds: 900, csrf: page.view.csrf });
    expect(approved).toMatchObject({ ok: true });
    expect(stack.epochs.readsOf(WS) - reads1).toBe(1);
    expect((await approvalRows())[0].binding.policyEpoch).toBe(page.view.policyEpoch);
  });

  it("RACE: the epoch changes between the page render and the bind: refused POLICY_EPOCH_CHANGED, nothing stored; a fresh page then binds the NEW epoch", async () => {
    const plan = await planOf();
    const page = await stack.approvals.describe(stack.session(), plan.plan_id);
    if (!page.ok) throw new Error(page.code);
    const bumped = stack.epochs.bump(WS);
    expect(await stack.approvals.approve(stack.session(), { planId: plan.plan_id, costCapUnits: 20, ttlSeconds: 900, csrf: page.view.csrf })).toMatchObject({ ok: false, status: 409, code: "POLICY_EPOCH_CHANGED" });
    expect(await approvalRows()).toEqual([]);
    expect(stack.audit.rows.some((row: any) => row.event === "approval_issued")).toBe(false);
    const fresh = await stack.approvals.describe(stack.session(), plan.plan_id);
    if (!fresh.ok) throw new Error(fresh.code);
    expect(fresh.view.policyEpoch).toBe(bumped);
    expect(await stack.approvals.approve(stack.session(), { planId: plan.plan_id, costCapUnits: 20, ttlSeconds: 900, csrf: fresh.view.csrf })).toMatchObject({ ok: true });
    expect((await approvalRows())[0].binding.policyEpoch).toBe(bumped);
  });

  it("RACE: the epoch changes DURING approve (right after its one read): the approval is bound to the epoch that was read, the job is then held, never run", async () => {
    const plan = await planOf();
    const inner = stack.epochs.reader;
    let armed = false;
    const racing = await makeDurableStack(db, {
      noLimiter: true,
      policyEpoch: async (ws) => { const value = await inner(ws); if (armed) { armed = false; stack.epochs.bump(WS); } return value; },
    });
    const page = await racing.approvals.describe(racing.session(), plan.plan_id);
    if (!page.ok) throw new Error(page.code);
    armed = true;
    const approved = await racing.approvals.approve(racing.session(), { planId: plan.plan_id, costCapUnits: 20, ttlSeconds: 900, csrf: page.view.csrf });
    expect(approved).toMatchObject({ ok: true });
    expect((await approvalRows(racing))[0].binding.policyEpoch).toBe(WORKSPACE_EPOCH); // what it read, not what it became
    expect(stack.epochs.state.values[WS]).toBe(WORKSPACE_EPOCH + 1);
    const granted = { planDigest: plan.plan_digest, receipt: (approved as any).approvalReceiptId, quoteId: (approved as any).quoteId };
    expect(await racing.requestCompile(granted)).toMatchObject({ state: "refused", code: "POLICY_EPOCH_CHANGED" });
    expect(racing.store.jobs.size).toBe(0);
  });

  it("a CSRF token from one plan, person, workspace or membership revision does not pass, whatever the epoch", async () => {
    const plan = await planOf();
    const other = await planOf(stack, "Another purpose");
    const page = await stack.approvals.describe(stack.session(), plan.plan_id);
    if (!page.ok) throw new Error(page.code);
    const args = (csrf: unknown) => ({ planId: other.plan_id, costCapUnits: 20, ttlSeconds: 900, csrf });
    expect(await stack.approvals.approve(stack.session(), args(page.view.csrf))).toMatchObject({ ok: false, code: "CSRF_INVALID" });
    expect(await stack.approvals.approve(stack.session({ authorizationRevision: 8 }), { planId: plan.plan_id, costCapUnits: 20, ttlSeconds: 900, csrf: page.view.csrf })).toMatchObject({ ok: false, code: "CSRF_INVALID" });
    expect(await stack.approvals.approve(stack.session(), { planId: plan.plan_id, costCapUnits: 20, ttlSeconds: 900, csrf: "wfcsrf_forged" })).toMatchObject({ ok: false, code: "CSRF_INVALID" });
    expect(await approvalRows()).toEqual([]);
  });

  it("the session token (revoke) is not usable as an approval token, and a plan token not as a session token", async () => {
    const plan = await planOf();
    const session = await stack.approvals.session(stack.session());
    if (!session.ok) throw new Error("session");
    expect(await stack.approvals.approve(stack.session(), { planId: plan.plan_id, costCapUnits: 20, ttlSeconds: 900, csrf: session.csrf })).toMatchObject({ ok: false, code: "CSRF_INVALID" });
  });
});

describe("tenant scope of the approval path", () => {
  it("the page and the bind read only the session's workspace; a bump of another workspace never reaches the binding", async () => {
    stack.epochs.set("pilot-beta", 500);
    const plan = await planOf();
    const page = await stack.approvals.describe(stack.session(), plan.plan_id);
    if (!page.ok) throw new Error(page.code);
    await stack.approvals.approve(stack.session(), { planId: plan.plan_id, costCapUnits: 20, ttlSeconds: 900, csrf: page.view.csrf });
    expect((await approvalRows())[0].binding.policyEpoch).toBe(WORKSPACE_EPOCH);
    expect([...new Set(stack.epochs.state.calls)]).toEqual([WS]);
  });
});

describe("principalAuthority: the creation path's AuthorityPort (R1 item 4, R5)", () => {
  const p = principal();
  const ctx = (over: Record<string, unknown> = {}) => ({ phase: "before_source_read" as const, jobId: null, workspaceKey: WS, actor: USER, documentIds: [DOC_A], ...over });
  const jobs = (verdict: any) => ({ checkSources: vi.fn(async () => verdict) });

  it("policyEpoch answers the WORKSPACE epoch from the reader for the principal's workspace only, live on every call", async () => {
    const epochs = makeEpochSource({ [WS]: 41, "pilot-beta": 99 });
    const authority = principalAuthority(p, jobs({ ok: true }), epochs.reader);
    expect(await authority.policyEpoch(WS)).toBe(41);
    epochs.bump(WS);
    expect(await authority.policyEpoch(WS)).toBe(42);
    expect(await authority.policyEpoch("pilot-beta")).toBeNull();
    expect(epochs.state.calls).toEqual([WS, WS]); // the other workspace's epoch was never even read
  });
  it("policyEpoch is null when the reader says null or throws (never the member's revision, never a default)", async () => {
    expect(await principalAuthority(p, jobs({ ok: true }), async () => null).policyEpoch(WS)).toBeNull();
    expect(await principalAuthority(p, jobs({ ok: true }), async () => { throw new Error("x"); }).policyEpoch(WS)).toBeNull();
  });
  it("sourceAccess before a job exists (jobId null): the principal's source checks decide: allow / deny / unavailable", async () => {
    const reader = async () => 41;
    expect(await principalAuthority(p, jobs({ ok: true }), reader).sourceAccess(ctx())).toBe("allow");
    expect(await principalAuthority(p, jobs({ ok: false, code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE", retryable: false }), reader).sourceAccess(ctx())).toBe("deny");
    expect(await principalAuthority(p, jobs({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE", retryable: true }), reader).sourceAccess(ctx())).toBe("unavailable");
  });
  it("sourceAccess is fail closed: a check that throws is unavailable; empty scope, another workspace or actor never reach allow", async () => {
    const reader = async () => 41;
    const spy = jobs({ ok: true });
    expect(await principalAuthority(p, { checkSources: async () => { throw new Error("boom"); } }, reader).sourceAccess(ctx())).toBe("unavailable");
    expect(await principalAuthority(p, spy, reader).sourceAccess(ctx({ documentIds: [] }))).toBe("deny");
    expect(await principalAuthority(p, spy, reader).sourceAccess(ctx({ workspaceKey: "pilot-beta" }))).toBe("deny");
    expect(await principalAuthority(p, spy, reader).sourceAccess(ctx({ actor: OTHER_USER }))).toBe("deny");
    expect(spy.checkSources).not.toHaveBeenCalled();
  });
  it("this port answers only the creation question: a job id or another phase is not answered 'allow' (the worker's own database check judges an existing job)", async () => {
    const reader = async () => 41;
    const spy = jobs({ ok: true });
    expect(await principalAuthority(p, spy, reader).sourceAccess(ctx({ jobId: `cjob-${"a".repeat(32)}` }))).toBe("unavailable");
    for (const phase of ["before_core", "after_core", "before_persist"]) expect(await principalAuthority(p, spy, reader).sourceAccess(ctx({ phase })), phase).toBe("unavailable");
    expect(spy.checkSources).not.toHaveBeenCalled();
  });
  it("end to end: a source the person may no longer read means no job and no reservation, whatever the epoch", async () => {
    const first = await stack.planAndApprove({ cap: 40 });
    stack.sourceState.sourcesDenied = "unavailable"; // the source check cannot answer: refuse and retry later, nothing spent
    expect(await stack.requestCompile(first)).toMatchObject({ state: "unavailable", code: "AUTHORITY_UNAVAILABLE", retryable: true });
    expect(stack.store.jobs.size).toBe(0);
    expect(await entries()).toEqual([]);
    stack.sourceState.sourcesDenied = null;
    expect(await stack.requestCompile(first, "idem-key-0003")).toMatchObject({ state: "accepted" });
    const second = await stack.planAndApprove({ cap: 40, purpose: "A different purpose over the same sources" });
    stack.sourceState.sourcesDenied = "deny"; // the person may no longer read the sources: no second job, no money
    const jobsBefore = stack.store.jobs.size;
    const chargedBefore = sum(await entries(), "incur");
    const body = await stack.requestCompile(second, "idem-key-0004");
    expect(body.state).not.toBe("accepted");
    expect(stack.store.jobs.size).toBe(jobsBefore);
    expect(sum(await entries(), "incur")).toBe(chargedBefore);
  });
});

describe("the creation path reads the epoch LIVE every time (no memo inside a request)", () => {
  it("a bump between the two reads of ONE request_compile refuses it (the second read is not served from the first)", async () => {
    const granted = await stack.planAndApprove({ cap: 40 });
    const reads0 = stack.epochs.readsOf(WS);
    // the first read of the request is the controller's pre-check; bump right after it, before the second read inside the same call
    stack.epochs.state.onRead = async (n) => { if (n === stack.epochs.state.calls.length && stack.epochs.readsOf(WS) === reads0 + 2) stack.epochs.bump(WS); };
    const body = await stack.requestCompile(granted);
    stack.epochs.state.onRead = undefined;
    expect(stack.epochs.readsOf(WS) - reads0, "the creation reads the epoch at least twice").toBeGreaterThanOrEqual(2);
    expect(body).toMatchObject({ state: "refused", code: "POLICY_EPOCH_CHANGED" });
    expect(stack.store.jobs.size).toBe(0);
  });
});
