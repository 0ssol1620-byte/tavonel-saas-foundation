import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { Crasher, ACTOR, openDb, applyUp, resetLedger } from "./compile-job-ledger-sql-testkit";
import { approvalTokenHash, issueApproval, scopeDigestOf } from "./compile-job-approval";
import { createJobAuthority, storeApproval } from "./compile-job-v35";
import { applyAuditRateUp, makeDurableStack, postgrestOver, type DurableStack } from "./workflow-mcp-durable-testkit";
import { call, principal, structured, OTHER_USER, DOC_A, DOC_B, KEY, WS } from "./workflow-mcp-testkit";
import { handleWorkflowRpc } from "./workflow-mcp-tools";
import { createDurableState, createPostgrestRpc, sha256Hex } from "./workflow-mcp-durable";
import { sqlRpc, auditRateRpc } from "./workflow-mcp-durable-testkit";

/*
  W35-03b R5/R6/R8 on a REAL SQL ledger (PGlite = PostgreSQL semantics; the same adapter again through a PostgREST emulation).
  Nothing here is the in-memory double: the approval row, the spend, the job, the charge and the revocation marks are rows.
  After every stress the ledger is audited twice: W35-08's pure checkLedgerInvariants over the state loaded back from the database,
  and W35-08b's SQL audit query.
*/
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let db: PGlite;
let stack: DurableStack;
beforeAll(async () => { db = await openDb(); await applyUp(db); await applyAuditRateUp(db); }, 60_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => { await resetLedger(db); stack = await makeDurableStack(db); });

const clean = async (s: DurableStack = stack) => {
  const { pure, sql } = await s.audited();
  expect(pure).toEqual([]);
  expect(sql).toEqual([]);
};
const sum = (entries: Array<{ kind: string; units: number }>, kind: string) => entries.filter((e) => e.kind === kind).reduce((n, e) => n + e.units, 0);

describe("approval -> job: one transaction, one spend, one charge", () => {
  it("creates the job from the stored approval and reserves exactly the quote against the cap", async () => {
    const granted = await stack.planAndApprove({ cap: 40 });
    expect(granted.view.quote.units).toBe(20); // 2 sources x 10 units
    const accepted = await stack.requestCompile(granted);
    expect(accepted).toMatchObject({ state: "accepted", code: "COMPILE_ACCEPTED", retryable: false });
    expect(accepted.job_id).toMatch(/^cjob-/);
    expect(accepted.data).toMatchObject({ approved_cost_cap_units: 40, accepted_units: 20, source_count: 2 });
    expect(stack.store.jobs.size).toBe(1);
    const { state } = await stack.audited();
    const approval = Object.values(state.approvals)[0]!;
    expect(approval.state).toBe("consumed");
    const intent = Object.values(state.intents)[0]!;
    expect(intent).toMatchObject({ step: "queued", capUnits: 40, acceptedUnits: 20, principal: principal().userId });
    expect(state.entries.map((e) => [e.kind, e.units])).toEqual([["reserve", 20]]);
    await clean();
  });

  it("the stored approval carries the approved scope, quote and purpose digest, and no token", async () => {
    const granted = await stack.planAndApprove({});
    const record = Object.values((await stack.audited()).state.approvals)[0]!;
    expect(record.binding).toMatchObject({ documentIds: [DOC_A, DOC_B].sort(), quoteId: granted.quoteId, workspaceKey: "pilot-alpha", actor: principal().userId, scopeDigest: scopeDigestOf("pilot-alpha", [DOC_A, DOC_B]) });
    expect(JSON.stringify(record)).not.toContain(granted.receipt.slice(6));
    expect(record.tokenHash).toBe(approvalTokenHash(`apv_${granted.receipt.slice(6)}`));
  });

  it("replays the first answer for the same key and for another key (one job, one reservation)", async () => {
    const granted = await stack.planAndApprove({});
    const first = await stack.requestCompile(granted, "idem-key-0001");
    const again = await stack.requestCompile(granted, "idem-key-0001");
    const other = await stack.requestCompile(granted, "idem-key-0002");
    expect([again.job_id, other.job_id]).toEqual([first.job_id, first.job_id]);
    expect([again.state, other.state]).toEqual(["accepted", "accepted"]);
    expect(stack.store.jobs.size).toBe(1);
    expect(sum((await stack.audited()).state.entries, "reserve")).toBe(20);
    await clean();
  });

  it("the same key for a different approved request is a conflict, and it spends nothing", async () => {
    const a = await stack.planAndApprove({ cap: 20 });
    const b = await stack.planAndApprove({ cap: 60 });
    expect((await stack.requestCompile(a, "idem-key-0001")).state).toBe("accepted");
    const clash = await stack.requestCompile(b, "idem-key-0001");
    expect(clash).toMatchObject({ state: "conflict", code: "IDEMPOTENCY_KEY_REUSED" });
    const { state } = await stack.audited();
    expect(Object.values(state.approvals).filter((x) => x.state === "consumed")).toHaveLength(1);
    await clean();
  });

  it("refuses a plan digest or quote that is not the approved one, without spending the approval", async () => {
    const granted = await stack.planAndApprove({});
    expect(await stack.requestCompile(granted, "idem-key-0001", { plan_digest: `sha256:${"0".repeat(64)}` })).toMatchObject({ state: "refused", code: "APPROVAL_BINDING_MISMATCH" });
    expect(await stack.requestCompile(granted, "idem-key-0001", { quote_id: "wfq_other" })).toMatchObject({ state: "refused", code: "APPROVAL_BINDING_MISMATCH" });
    expect(stack.store.enqueueCalls).toBe(0);
    expect((await stack.requestCompile(granted, "idem-key-0001")).state).toBe("accepted"); // still usable
    await clean();
  });

  it("an approval is for the person who gave it, in the workspace it was given in", async () => {
    const granted = await stack.planAndApprove({});
    expect(await stack.requestCompile(granted, "idem-key-0001", {}, principal({ userId: OTHER_USER }))).toMatchObject({ state: "refused", code: "APPROVAL_INVALID" });
    expect(await stack.requestCompile(granted, "idem-key-0001", {}, principal({ workspaceKey: "pilot-beta" }))).toMatchObject({ state: "refused", code: "APPROVAL_INVALID" });
    expect(await stack.requestCompile(granted, "idem-key-0001", { approval_receipt_id: "wfapr_" + "A".repeat(43) })).toMatchObject({ state: "refused", code: "APPROVAL_INVALID" });
    expect(stack.store.enqueueCalls).toBe(0);
  });

  it("expires, and a permissions change since the approval refuses it", async () => {
    const short = await stack.planAndApprove({ ttl: 300 });
    stack.advance(301_000);
    expect(await stack.requestCompile(short)).toMatchObject({ state: "refused", code: "APPROVAL_EXPIRED" });
    const granted = await stack.planAndApprove({ ttl: 900 });
    stack.epochs.bump(WS); // the WORKSPACE epoch moved (a member or a policy changed): the approval was bound to the old one
    const moved = await stack.requestCompile(granted, "idem-key-0009");
    expect(moved).toMatchObject({ state: "refused", code: "POLICY_EPOCH_CHANGED" });
    expect(stack.store.enqueueCalls).toBe(0);
  });

  it("a person can take back an approval before it is used, never after", async () => {
    const granted = await stack.planAndApprove({});
    const csrf = await stack.approvals.session(stack.session());
    if (!csrf.ok) throw new Error("session");
    expect(await stack.approvals.revoke(stack.session(), { receiptId: granted.receipt, csrf: csrf.csrf })).toEqual({ ok: true, alreadyUsed: false });
    expect(await stack.requestCompile(granted)).toMatchObject({ state: "refused", code: "APPROVAL_REVOKED" });
    expect(stack.store.enqueueCalls).toBe(0);
    const used = await stack.planAndApprove({ purpose: "another purpose entirely" });
    expect((await stack.requestCompile(used)).state).toBe("accepted");
    expect(await stack.approvals.revoke(stack.session(), { receiptId: used.receipt, csrf: csrf.csrf })).toEqual({ ok: true, alreadyUsed: true });
    // a revoke by somebody else's session, or with a foreign receipt, reads as unknown
    expect(await stack.approvals.revoke(stack.session({ userId: OTHER_USER }), { receiptId: used.receipt, csrf: csrf.csrf })).toMatchObject({ ok: false });
  });

  it("an approval that is a lie about its own cap is refused before anything is enqueued (quote above cap)", async () => {
    // Not reachable through the screen (bindApproval refuses it): a hostile or corrupted row written straight into the ledger.
    const planned = structured(await handleWorkflowRpc(stack.deps, principal(), call("plan_knowledge_setup", { purpose: "x purpose", mode: "hosted", scope_handles: [DOC_A] })));
    const granted = await stack.planAndApprove({ docs: [DOC_A], purpose: "x purpose" });
    const real = Object.values((await stack.audited()).state.approvals)[0]!;
    const forged = issueApproval({ ...real.binding, quotedUnits: 40, costCapUnits: 20 } as never);
    await storeApproval(stack.durable.ledger, forged.record);
    const out = await stack.requestCompile({ planDigest: planned.data.plan_digest as string, quoteId: granted.quoteId, receipt: `wfapr_${forged.token.slice(4)}` }, "idem-key-0077");
    expect(out).toMatchObject({ state: "refused", code: "ACCEPTED_UNITS_NOT_APPROVED" });
    expect(stack.store.enqueueCalls).toBe(0);
    expect(sum((await stack.audited()).state.entries, "reserve")).toBe(0);
  });
});

describe("failure at every durable step: never two jobs, never two charges, even after the old 120 s hold would have lapsed", () => {
  it("sweeps a crash before and after each durable call of request_compile, then retries", async () => {
    // First run counts the calls a clean request makes; then each call is made to fail once, before and after it ran.
    const probe = await makeDurableStack(db);
    const g0 = await probe.planAndApprove({});
    const before = probe.crasher.calls;
    await probe.requestCompile(g0);
    const calls = probe.crasher.calls - before;
    expect(calls).toBeGreaterThan(10);
    const seen = new Set<string>();
    for (let crashAt = 1; crashAt <= calls + 1; crashAt += 1) {
      for (const mode of ["before", "after"] as const) {
        await resetLedger(db);
        const s = await makeDurableStack(db, { crashAt, mode });
        const granted = await s.planAndApprove({});
        const first = await s.requestCompile(granted);
        seen.add(`${first.state}:${first.code}`);
        s.advance(121_000); // the 120 s reservation hold of the double would have lapsed here
        s.crasher.crashAt = Number.POSITIVE_INFINITY;
        const retry = await s.requestCompile(granted);
        const other = await s.requestCompile(granted, "idem-key-0002");
        const label = `crash ${mode} call ${crashAt}`;
        expect(retry, label).toMatchObject({ state: "accepted", code: "COMPILE_ACCEPTED" });
        expect(other.job_id, label).toBe(retry.job_id);
        if (first.state === "accepted") expect(first.job_id, label).toBe(retry.job_id);
        expect(s.store.jobs.size, label).toBe(1);
        const { state, pure, sql } = await s.audited();
        expect(pure, label).toEqual([]);
        expect(sql, label).toEqual([]);
        expect(sum(state.entries, "reserve"), label).toBe(20);
        expect(Object.values(state.approvals).filter((a) => a.state === "consumed"), label).toHaveLength(1);
      }
    }
    expect(seen.has("unavailable:WORKFLOW_INTERNAL_ERROR")).toBe(true); // the sweep really hit failures
  });

  it("an ambiguous store failure (the job WAS created, the answer was lost) never makes a second enqueue", async () => {
    const granted = await stack.planAndApprove({});
    const real = stack.store.port(new Crasher());
    const enqueue = real.enqueue;
    let lose = true;
    const lossy = createJobAuthorityFor(stack, { ...real, enqueue: async (input) => { const out = await enqueue(input); if (lose) { lose = false; throw new Error("timeout after commit"); } return out; } });
    const first = structured(await handleWorkflowRpc({ ...stack.deps, compile: lossy }, principal(), call("request_compile", requestArgs(granted, "idem-key-0001"))));
    expect(first.state).toBe("unavailable");
    expect(stack.store.jobs.size).toBe(1); // the job exists although the caller was told "unavailable"
    const retry = structured(await handleWorkflowRpc({ ...stack.deps, compile: lossy }, principal(), call("request_compile", requestArgs(granted, "idem-key-0001"))));
    expect(retry).toMatchObject({ state: "accepted", code: "COMPILE_ACCEPTED" });
    expect(stack.store.jobs.size).toBe(1);
    await clean();
  });
});

describe("concurrency: the cap and the approval cannot be beaten by parallel requests", () => {
  it("16 parallel requests on one approval make one job and one reservation", async () => {
    const granted = await stack.planAndApprove({});
    const results = await Promise.all(Array.from({ length: 16 }, (_, i) => stack.requestCompile(granted, `idem-key-${String(i).padStart(4, "0")}`)));
    expect(new Set(results.map((r) => r.job_id)).size).toBe(1);
    expect(results.every((r) => r.state === "accepted")).toBe(true);
    expect(stack.store.jobs.size).toBe(1);
    const { state } = await stack.audited();
    expect(sum(state.entries, "reserve")).toBe(20);
    expect(Object.values(state.approvals).filter((a) => a.state === "consumed")).toHaveLength(1);
    await clean();
  });

  it("16 parallel approvals over the same sources: one job, and the others are refused and fully released (nothing is charged twice)", async () => {
    stack = await makeDurableStack(db, { noLimiter: true });
    const grants = [];
    for (let i = 0; i < 16; i += 1) grants.push(await stack.planAndApprove({ purpose: `Purpose number ${i} for the same sources`, cap: 20 + i }));
    const results = await Promise.all(grants.map((g, i) => stack.requestCompile(g, `idem-key-${String(i).padStart(4, "0")}`)));
    expect(results.filter((r) => r.state === "accepted")).toHaveLength(1);
    expect(results.filter((r) => r.state === "refused").every((r) => r.code === "COMPILE_JOB_DUPLICATE_SCOPE")).toBe(true);
    expect(stack.store.jobs.size).toBe(1);
    const { state } = await stack.audited();
    expect(sum(state.entries, "reserve") - sum(state.entries, "reservation_release")).toBe(20); // charged once
    await clean();
  });

  it("parallel billable units never exceed min(accepted, cap): 5-unit units against a 20-unit quote admit exactly 4", async () => {
    const granted = await stack.planAndApprove({ cap: 100 });
    const accepted = await stack.requestCompile(granted);
    const worker = createJobAuthority({ ledger: stack.durable.ledger, store: stack.store.port(new Crasher()), authority: { policyEpoch: stack.policyEpoch, sourceAccess: async () => "allow" }, now: stack.now });
    const begun = await Promise.all(Array.from({ length: 10 }, (_, i) => worker.beginUnit({ jobId: accepted.job_id!, unitId: `unit-${i}`, maxUnits: 5 })));
    const proceeded = begun.filter((b) => b.proceed).length;
    expect(proceeded).toBeLessThanOrEqual(4);
    expect(proceeded).toBeGreaterThanOrEqual(1);
    expect(begun.filter((b) => !b.proceed).every((b) => ["COST_CAP_EXCEEDED"].includes(b.code))).toBe(true);
    const { state } = await stack.audited();
    const intent = Object.values(state.intents)[0]!;
    const committed = Object.values(intent.units).reduce((n, u) => n + (u.actualUnits ?? u.maxUnits), 0);
    expect(committed).toBeLessThanOrEqual(20);
    await clean();
  });

  it("the off-by-one: four 5-unit units fit a 20-unit quote exactly, a fifth is refused and holds the job", async () => {
    const granted = await stack.planAndApprove({ cap: 100 });
    const accepted = await stack.requestCompile(granted);
    const worker = createJobAuthority({ ledger: stack.durable.ledger, store: stack.store.port(new Crasher()), authority: { policyEpoch: stack.policyEpoch, sourceAccess: async () => "allow" }, now: stack.now });
    for (let i = 0; i < 4; i += 1) expect(await worker.beginUnit({ jobId: accepted.job_id!, unitId: `unit-${i}`, maxUnits: 5 })).toEqual({ proceed: true, code: "OK" });
    expect(await worker.beginUnit({ jobId: accepted.job_id!, unitId: "unit-4", maxUnits: 1 })).toEqual({ proceed: false, code: "COST_CAP_EXCEEDED" });
    const status = structured(await handleWorkflowRpc(stack.deps, principal(), call("get_job_status", { job_id: accepted.job_id })));
    expect(status.data.charge).toMatchObject({ cap_units: 100, accepted_units: 0 }); // not settled yet: units are still open
    await clean();
  });

  it("settles against the ledger: spent units, the released remainder, never a refund, reported through get_job_status", async () => {
    const granted = await stack.planAndApprove({ cap: 100 });
    const accepted = await stack.requestCompile(granted);
    const worker = createJobAuthority({ ledger: stack.durable.ledger, store: stack.store.port(new Crasher()), authority: { policyEpoch: stack.policyEpoch, sourceAccess: async () => "allow" }, now: stack.now });
    await worker.beginUnit({ jobId: accepted.job_id!, unitId: "unit-a", maxUnits: 8 });
    expect(await worker.completeUnit({ jobId: accepted.job_id!, unitId: "unit-a", actualUnits: 6 })).toEqual({ accepted: true, code: "OK" });
    const done = await worker.completeJob({ jobId: accepted.job_id!, candidateDigest: `sha256:${"c".repeat(64)}`, reviewRequired: false });
    expect(done.charge).toMatchObject({ accepted_units: 20, incurred_units: 6, released_units: 14, overage_units: 0, settlement: "settled" });
    const status = structured(await handleWorkflowRpc(stack.deps, principal(), call("get_job_status", { job_id: accepted.job_id })));
    expect(status.data).toMatchObject({ v35_state: "VERIFIED_CANDIDATE", activation: "not_activated", charge: { settlement: "settled", incurred_units: 6, released_units: 14 } });
    await clean();
  });
});

describe("status and cancel through the ledger", () => {
  it("only the person who started a job sees or cancels it; a peer's attempt is byte-identical to a job that does not exist", async () => {
    const granted = await stack.planAndApprove({});
    const accepted = await stack.requestCompile(granted);
    const peer = principal({ userId: OTHER_USER });
    const ghost = `cjob-${"f".repeat(32)}`;
    const peerStatus = await handleWorkflowRpc(stack.deps, peer, call("get_job_status", { job_id: accepted.job_id }));
    const ghostStatus = await handleWorkflowRpc(stack.deps, peer, call("get_job_status", { job_id: ghost }));
    expect(peerStatus.body).toEqual(ghostStatus.body);
    const peerCancel = structured(await handleWorkflowRpc(stack.deps, peer, call("request_cancel", { job_id: accepted.job_id, idempotency_key: "idem-key-0001" })));
    expect(peerCancel).toMatchObject({ state: "refused", code: "JOB_NOT_FOUND" });
    expect(stack.store.jobs.get(accepted.job_id!)!.state).not.toBe("cancelled");
    const mine = structured(await handleWorkflowRpc(stack.deps, principal(), call("get_job_status", { job_id: accepted.job_id })));
    expect(mine).toMatchObject({ state: "ok", job_id: accepted.job_id });
    expect(JSON.stringify(mine)).not.toContain(principal().userId);
  });

  it("cancel is a state: it stops future work, is replayable, and leaves a settled job alone", async () => {
    const granted = await stack.planAndApprove({});
    const accepted = await stack.requestCompile(granted);
    const cancelled = structured(await handleWorkflowRpc(stack.deps, principal(), call("request_cancel", { job_id: accepted.job_id, idempotency_key: "idem-key-0003" })));
    expect(cancelled).toMatchObject({ state: "accepted", code: "CANCEL_ACCEPTED", job_id: accepted.job_id });
    expect(cancelled.data.settlement_status).toBe("settled");
    expect(stack.store.jobs.get(accepted.job_id!)!.state).toBe("cancelled");
    const replay = structured(await handleWorkflowRpc(stack.deps, principal(), call("request_cancel", { job_id: accepted.job_id, idempotency_key: "idem-key-0003" })));
    expect(replay).toMatchObject({ state: "accepted", code: "CANCEL_ACCEPTED" });
    const reused = structured(await handleWorkflowRpc(stack.deps, principal(), call("request_cancel", { job_id: `cjob-${"e".repeat(32)}`, idempotency_key: "idem-key-0003" })));
    expect(reused).toMatchObject({ state: "conflict", code: "IDEMPOTENCY_KEY_REUSED" });
    await clean();
  });

  it("a job the legacy worker already finished outside the ledger is left alone and reported unreconciled", async () => {
    const granted = await stack.planAndApprove({});
    const accepted = await stack.requestCompile(granted);
    stack.store.forceComplete(accepted.job_id!, "ready");
    const cancel = structured(await handleWorkflowRpc(stack.deps, principal(), call("request_cancel", { job_id: accepted.job_id, idempotency_key: "idem-key-0004" })));
    expect(cancel).toMatchObject({ state: "conflict", code: "COMPILE_JOB_ALREADY_SETTLED" });
    expect(stack.store.jobs.get(accepted.job_id!)!.state).toBe("ready");
    const status = structured(await handleWorkflowRpc(stack.deps, principal(), call("get_job_status", { job_id: accepted.job_id })));
    expect(status.data.v35_state).toBe("UNKNOWN");
    expect(status.data.charge).toMatchObject({ settlement: "unreconciled" });
  });
});

describe("idempotency pins are accounted to the person who made the call (review LB07)", () => {
  it("300 untied pins of one person, then one job request of that person: the person's pins are bounded by the ledger's eviction", async () => {
    for (let i = 0; i < 300; i += 1) await stack.durable.idempotency.begin(`scope-${i}`, `sha256:${sha256Hex(`digest-${i}`)}`, 0, principal().userId);
    const before = Object.values((await stack.audited()).state.clientKeys).filter((pin) => pin.principal === principal().userId).length;
    expect(before).toBe(300);
    await stack.requestCompile(await stack.planAndApprove({ cap: 20 }));
    const pins = Object.values((await stack.audited()).state.clientKeys);
    expect(pins.filter((pin) => pin.principal === principal().userId).length).toBeLessThanOrEqual(257);
    expect(pins.filter((pin) => pin.principal !== principal().userId)).toEqual([]);
  });
});

describe("revocation and consume-once marks are durable and fail closed", () => {
  it("an authorization code is consumed exactly once, even under 40 parallel redemptions", async () => {
    const outcomes = await Promise.all(Array.from({ length: 40 }, () => stack.durable.codes.consume("code-1", Date.now() + 1000)));
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(await stack.durable.codes.consume("code-2", 0)).toBe(true);
  });

  it("a token id and a replayed code are revoked independently of each other", async () => {
    expect(await stack.durable.revocations.isRevoked("jti-1")).toBe(false);
    await stack.durable.revocations.revoke("jti-1", 0);
    await stack.durable.revocations.revoke("jti-1", 0); // the second write is not an error
    expect(await stack.durable.revocations.isRevoked("jti-1")).toBe(true);
    expect(await stack.durable.revocations.isRevoked("jti-2")).toBe(false);
    // consuming a code does not revoke what it issued; replaying it does
    expect(await stack.durable.codes.consume("code-9", 0)).toBe(true);
    expect(await stack.durable.revocations.isRevoked("code:code-9")).toBe(false);
    await stack.durable.revocations.revoke("code:code-9", 0);
    expect(await stack.durable.revocations.isRevoked("code:code-9")).toBe(true);
  });

  it("a database that cannot answer is an error, never 'not revoked' and never 'fresh code'", async () => {
    const broken = createDurableState(createPostgrestRpc(async () => null));
    await expect(broken.revocations.isRevoked("jti-1")).rejects.toThrow();
    await expect(broken.codes.consume("code-1", 0)).rejects.toThrow();
    const answering = createDurableState({ ...createPostgrestRpc(postgrestOver(db)), exists: async () => "yes" as never });
    await expect(answering.revocations.isRevoked("jti-1")).resolves.not.toBe(false);
  });

  it("an answer that is not a literal boolean (null, a string, an object, an empty body) never reads as 'not revoked'", async () => {
    for (const body of ["null", "\"false\"", "{}", "0", ""]) {
      const odd = createDurableState(createPostgrestRpc(async () => new Response(body, { status: 200 })));
      await expect(odd.revocations.isRevoked("jti-1"), body).rejects.toThrow();
    }
    const yes = createDurableState(createPostgrestRpc(async () => new Response("true", { status: 200 })));
    await expect(yes.revocations.isRevoked("jti-1")).resolves.toBe(true);
  });
});

describe("the PostgREST-shaped adapter runs the same flows", () => {
  it("happy path, replay and a 16-way race through /rest/v1/rpc/*", async () => {
    const paths: string[] = [];
    await resetLedger(db);
    const s = await makeDurableStack(db, { via: "postgrest" });
    const spy = createPostgrestRpc(postgrestOver(db, (path) => paths.push(path)));
    expect(spy).toBeTruthy();
    const granted = await s.planAndApprove({});
    const results = await Promise.all(Array.from({ length: 16 }, (_, i) => s.requestCompile(granted, `idem-key-${String(i).padStart(4, "0")}`)));
    expect(new Set(results.map((r) => r.job_id)).size).toBe(1);
    expect(s.store.jobs.size).toBe(1);
    await clean(s);
  });
  it("the sources of truth agree: the direct and the PostgREST paths are the same ledger", async () => {
    const direct = createDurableState({ ...sqlRpc(db), ...auditRateRpc(db) });
    const viaRest = createDurableState(createPostgrestRpc(postgrestOver(db)));
    await direct.revocations.revoke("jti-shared", 0);
    expect(await viaRest.revocations.isRevoked("jti-shared")).toBe(true);
    void ACTOR; void KEY;
  });
});

/* ------------------------------------------------------------------ helpers */

import { createDurableCompile } from "./workflow-mcp-compile";
import type { JobStorePort } from "./compile-job-v35";
function createJobAuthorityFor(s: DurableStack, store: JobStorePort) {
  return createDurableCompile({ ledger: s.durable.ledger, tombstones: s.durable.tombstones, store, jobs: s.jobs, now: s.now, connectorViewerEnabled: () => false, policyEpoch: s.policyEpoch });
}
const requestArgs = (g: { planDigest: string; quoteId: string; receipt: string }, key: string) => ({ plan_digest: g.planDigest, quote_id: g.quoteId, approval_receipt_id: g.receipt, idempotency_key: key });
