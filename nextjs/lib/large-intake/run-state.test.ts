import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import { planLargeIntake, type PlanSource, type TrustedCount } from "./plan";
import { LARGE_QUOTE_TTL_MS, quoteLargeIntake, verifyLargeApproval } from "./quote";
import {
  RUN_STATES, TERMINAL_STATES, TRANSITIONS, advanceApproved, applyTransition, canTransition, deriveRunId, failureClassOf,
  planNeedsSplitter, runStatusView, transitionKey, withWorkerCounts, type RunReceipt, type RunRecord, type RunState,
} from "./run-state";

const MIGRATION = readFileSync(resolve(import.meta.dirname, "../../../supabase/migrations/20261130013000_large_intake_runs.sql"), "utf8");
const PDF = "application/pdf";
const MIB = 1024 * 1024;
const FP = `sha256:${"f".repeat(64)}`;
const HASH_U = `sha256:${"u".charCodeAt(0).toString(16).repeat(32)}`;
/** The worker's answer for the waiting file `u` of `waitingSources()`. */
const countU = (pages: number, patch: Partial<TrustedCount> = {}): TrustedCount => ({ pages, sha256: HASH_U, bytes: 3 * MIB, ...patch });
const RUN = "11111111-1111-4111-8111-111111111111";

function record(state: RunState, patch: Partial<RunRecord> = {}, sources: PlanSource[] = []): RunRecord {
  const list: PlanSource[] = sources.length > 0 ? sources : [
    { id: "a", name: "a", mime: PDF, bytes: MIB, claimedPages: null, probe: { status: "counted", pages: 5, basis: "page_tree_walked", scannedBytes: 1 } },
    { id: "b", name: "b", mime: PDF, bytes: MIB, claimedPages: null, probe: { status: "refused", code: "ENCRYPTED_SOURCE", scannedBytes: 1 } },
  ];
  const plan = planLargeIntake(list, { splitterAvailable: false });
  const made = quoteLargeIntake({ plan, allowance: { creditsLeft: 10_000, envelopeCredits: null, billingHold: false, upgradeUrl: "/pricing" }, pricingFingerprint: FP });
  if (!made.ok) throw new Error(made.reason);
  return {
    runId: RUN, workspaceKey: "pilot-li1", userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", state, version: 2,
    failureClass: null, failureCode: null, planDigest: plan.digest, quoteDigest: made.quote.digest, priceFingerprint: FP,
    plan, quote: made.quote, quoteIssuedAtMs: 0, approvedItemIds: null, approvedMaximumCredits: null,
    createdAt: "2026-11-30T00:00:00Z", updatedAt: "2026-11-30T00:00:00Z", ...patch,
  };
}

describe("the transition table", () => {
  it("is the one in the migration, pair for pair", () => {
    const body = MIGRATION.slice(MIGRATION.indexOf("foundation_intake_run_transition_allowed(p_from"), MIGRATION.indexOf("foundation_intake_run_json("));
    const sql = [...body.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => `${m[1]}>${m[2]}`).sort();
    const ts = RUN_STATES.flatMap((from) => TRANSITIONS[from].map((to) => `${from}>${to}`)).sort();
    expect(sql).toEqual(ts);
  });

  it("names the same states as the migration's CHECK", () => {
    const check = /state text not null check \(state in\s*\(([^)]*)\)\)/.exec(MIGRATION)![1]!;
    expect([...check.matchAll(/'([a-z_]+)'/g)].map((m) => m[1])).toEqual([...RUN_STATES]);
  });

  it("expires a quote after the same 15 minutes the database counts", () => {
    expect(MIGRATION).toContain("interval '15 minutes'");
    expect(LARGE_QUOTE_TTL_MS).toBe(15 * 60 * 1000);
  });

  it("has no way out of a terminal state, and only two ways into the failure states' classes", () => {
    expect([...TERMINAL_STATES].sort()).toEqual(["cancelled", "done", "failed_semantic"]);
    for (const from of TERMINAL_STATES) for (const to of RUN_STATES) expect(canTransition(from, to), `${from}>${to}`).toBe(false);
    expect(failureClassOf("failed_operational")).toBe("operational");
    expect(failureClassOf("failed_semantic")).toBe("semantic");
    expect(RUN_STATES.filter((state) => failureClassOf(state) === null)).toHaveLength(7);
  });

  it("derives the receipt key the way the database does", () => {
    const expected = `tk-${createHash("sha256").update(`${RUN}|planned|create`, "utf8").digest("hex")}`;
    expect(transitionKey(RUN, "planned", "create")).toBe(expected);
    // supabase/tests/large_intake_runs.sql pins the same string for the same inputs.
    expect(MIGRATION).toContain("p_run_id::text || '|' || p_to || '|' || p_discriminator");
  });

  it("derives a run id from the request, so a retry reaches the same run and nobody else's", () => {
    const id = deriveRunId("pilot-li1", "u1", "req-0001");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(deriveRunId("pilot-li1", "u1", "req-0001")).toBe(id);
    expect(new Set([deriveRunId("pilot-li2", "u1", "req-0001"), deriveRunId("pilot-li1", "u2", "req-0001"), deriveRunId("pilot-li1", "u1", "req-0002")]).has(id)).toBe(false);
  });
});

describe("applyTransition", () => {
  const key = (to: RunState, d = "x") => transitionKey(RUN, to, d);

  it("moves a run and records the receipt", () => {
    const applied = applyTransition(record("approved"), [], { key: key("cancelled"), to: "cancelled" });
    expect(applied).toMatchObject({ ok: true, replayed: false, run: { state: "cancelled", version: 3 }, receipt: { from: "approved", to: "cancelled", version: 3 } });
  });

  it("replays a request that already landed, changing nothing (crash and retry)", () => {
    const first = applyTransition(record("approved"), [], { key: key("cancelled"), to: "cancelled" });
    if (!first.ok) throw new Error("setup");
    const again = applyTransition(first.run, [first.receipt], { key: key("cancelled"), to: "cancelled" });
    expect(again).toMatchObject({ ok: true, replayed: true, run: { state: "cancelled", version: 3 } });
    // a third time, after the run has gone elsewhere, still answers with the receipt
    const receipts: RunReceipt[] = [first.receipt];
    expect(applyTransition({ ...first.run, version: 9 }, receipts, { key: key("cancelled"), to: "cancelled" })).toMatchObject({ ok: true, replayed: true, run: { version: 9 } });
  });

  it("refuses the same key for another target", () => {
    const receipt: RunReceipt = { key: key("cancelled"), from: "approved", to: "cancelled", code: null, version: 3 };
    expect(applyTransition(record("cancelled", { version: 3 }), [receipt], { key: key("cancelled"), to: "running" })).toEqual({ ok: false, code: "KEY_CONFLICT" });
  });

  it("refuses every move the table does not list, from every state", () => {
    for (const from of RUN_STATES) for (const to of RUN_STATES) {
      if (canTransition(from, to)) continue;
      const code = failureClassOf(to) ? "oops" : null;
      expect(applyTransition(record(from), [], { key: key(to, `${from}`), to, code: code === null ? null : "SOME_FAILURE" }), `${from}>${to}`).toEqual({ ok: false, code: "TRANSITION_REFUSED" });
    }
  });

  it("requires a failure code on a failure and forbids one elsewhere", () => {
    const run = record("approved");
    expect(applyTransition(run, [], { key: key("failed_operational"), to: "failed_operational" })).toEqual({ ok: false, code: "FAILURE_CODE_REQUIRED" });
    expect(applyTransition(run, [], { key: key("failed_operational"), to: "failed_operational", code: "lower" })).toEqual({ ok: false, code: "FAILURE_CODE_REQUIRED" });
    expect(applyTransition(run, [], { key: key("cancelled"), to: "cancelled", code: "SOME_CODE" })).toEqual({ ok: false, code: "FAILURE_CODE_NOT_ALLOWED" });
    expect(applyTransition(run, [], { key: key("failed_semantic"), to: "failed_semantic", code: "BAD_INPUT" })).toMatchObject({ ok: true, run: { failureClass: "semantic", failureCode: "BAD_INPUT" } });
  });

  it("clears a failure on retry and keeps the approval", () => {
    const failed = record("failed_operational", { failureClass: "operational", failureCode: "SPLITTER_UNAVAILABLE", approvedItemIds: ["a"], approvedMaximumCredits: 30 });
    expect(applyTransition(failed, [], { key: key("approved", "retry-3"), to: "approved" })).toMatchObject({
      ok: true, run: { state: "approved", failureClass: null, failureCode: null, approvedItemIds: ["a"], approvedMaximumCredits: 30 },
    });
  });

  it("refuses a key that is not derived", () => {
    expect(applyTransition(record("approved"), [], { key: "random", to: "cancelled" })).toEqual({ ok: false, code: "KEY_INVALID" });
  });
});

describe("advanceApproved: splitting is not implemented, and says so", () => {
  it("sends a run with nothing to split on, and one that needs a splitter to an honest failure when there is none", () => {
    expect(advanceApproved(false, false)).toEqual({ to: "running", code: null });
    expect(advanceApproved(true, false)).toEqual({ to: "failed_operational", code: "SPLITTER_UNAVAILABLE" });
    expect(advanceApproved(true, true)).toEqual({ to: "splitting", code: null });
  });

  it("finds a splitter-needing source only among the approved ones", () => {
    const sources: PlanSource[] = [{ id: "big", name: "big", mime: PDF, bytes: 3 * MIB, claimedPages: null, probe: { status: "counted", pages: Math.round(PROCESSING_CEILING.maxSourcePages * 2.5), basis: "page_tree_walked", scannedBytes: 1 } }];
    const plan = planLargeIntake(sources, { splitterAvailable: true });
    const made = quoteLargeIntake({ plan, allowance: { creditsLeft: 100_000, envelopeCredits: null, billingHold: false, upgradeUrl: null }, pricingFingerprint: FP });
    if (!made.ok) throw new Error("setup");
    const run = record("approved", { plan, quote: made.quote, approvedItemIds: ["big"] });
    expect(planNeedsSplitter(run)).toBe(true);
    expect(planNeedsSplitter({ ...run, approvedItemIds: [] })).toBe(false);
  });
});

describe("runStatusView", () => {
  it("shows a quoted run as waiting for the customer, with what can be approved and what is refused", () => {
    const view = runStatusView(record("quoted"));
    expect(view).toMatchObject({ phase: "waiting_for_you", canApprove: true, canCancel: true, canRetry: false, failure: null, counts: { items: 2, covered: 1, held: 0, refused: 1, approved: 0 } });
    expect(view.items.map((item) => [item.id, item.state, item.refusalCode])).toEqual([["a", "covered", null], ["b", "refused", "ENCRYPTED_SOURCE"]]);
    expect(view.items[0]!.pages).toEqual({ basis: "server_probe_advisory", value: 5, upperBound: 5 });
  });

  it("says plainly that splitting is not available, that nothing was charged, and that a retry is possible", () => {
    const view = runStatusView(record("failed_operational", { failureClass: "operational", failureCode: "SPLITTER_UNAVAILABLE", approvedItemIds: ["a"], approvedMaximumCredits: 30 }));
    expect(view).toMatchObject({ phase: "stopped", canRetry: true, canCancel: true, canApprove: false, failure: { class: "operational", code: "SPLITTER_UNAVAILABLE", retryable: true } });
    expect(view.summary).toContain("not available yet");
    expect(view.summary).toContain("Nothing was reserved or charged");
  });

  it("does not offer a retry for a semantic failure or a terminal run, and a cancelled run cannot be cancelled again", () => {
    expect(runStatusView(record("failed_semantic", { failureClass: "semantic", failureCode: "BAD_INPUT" }))).toMatchObject({ canRetry: false, canCancel: false, failure: { retryable: false } });
    expect(runStatusView(record("cancelled"))).toMatchObject({ canCancel: false, canRetry: false, phase: "stopped" });
    expect(runStatusView(record("done"))).toMatchObject({ phase: "finished", canCancel: false });
  });

  it("marks approved items, and exposes no stored plan internals", () => {
    const view = runStatusView(record("approved", { approvedItemIds: ["a"], approvedMaximumCredits: 30 }));
    expect(view.items[0]).toMatchObject({ id: "a", approved: true });
    expect(Object.keys(view).sort()).toEqual(["canApprove", "canCancel", "canRetry", "counts", "createdAt", "failure", "items", "options", "phase", "runId", "state", "summary", "totals", "updatedAt", "version"]);
    expect(JSON.stringify(view)).not.toMatch(/workspace|userId|priceFingerprint|digest/i);
  });
});

describe("a run with a PDF nobody could count: it waits for the worker's count, and is complete once it has it", () => {
  const waitingSources = (): PlanSource[] => [
    { id: "a", name: "a", mime: PDF, bytes: MIB, claimedPages: null, probe: { status: "counted", pages: 5, basis: "page_tree_walked", scannedBytes: 1 } },
    { id: "u", name: "u", mime: PDF, bytes: 3 * MIB, sha256: HASH_U, claimedPages: null, probe: { status: "unknown", reason: "AMBIGUOUS_STRUCTURE", lowerBound: 2, upperBound: 80, scannedBytes: 1 } },
  ];
  const approveAll = (run: RunRecord, nowMs = 1000) => verifyLargeApproval({
    quote: run.quote, issuedAtMs: 0, nowMs, presentedDigest: run.quote.digest, currentPricingFingerprint: FP, current: run.quote.allowance, approve: { mode: "all" },
  });

  it("shows the waiting file honestly, offers no approval, and prices nothing for it", () => {
    const run = record("quoted", {}, waitingSources());
    const view = runStatusView(run);
    expect(view).toMatchObject({ state: "quoted", phase: "waiting_for_you", canApprove: false, canCancel: true, counts: { covered: 1, needsWorkerCount: 1, refused: 0 } });
    expect(view.summary).toContain("approve the exact quote first");
    expect(view.items.find((item) => item.id === "u")).toMatchObject({ state: "needs_worker_count", maximumCredits: null, refusalCode: null });
    expect(approveAll(run)).toMatchObject({ ok: false, code: "PLAN_HAS_UNCOUNTED_ITEM" });
  });

  it("is complete when the worker's count arrives: a new plan and a new quote, approvable, priced from the count", () => {
    const run = record("quoted", {}, waitingSources());
    const counted = withWorkerCounts(run, { u: countU(12) });
    if (!counted.ok) throw new Error("setup");
    expect(counted.stillWaiting).toBe(0);
    expect(counted.plan.digest).not.toBe(run.plan.digest);
    expect(counted.quote.digest).not.toBe(run.quote.digest);
    expect(counted.quote.items.find((item) => item.id === "u")).toMatchObject({ pageBasis: "measured", reservedPages: 12, state: "covered" });
    expect(counted.quote.allowance).toEqual(run.quote.allowance);
    expect(counted.quote.pricingFingerprint).toBe(run.quote.pricingFingerprint);
    const next = record("quoted", { plan: counted.plan, quote: counted.quote, planDigest: counted.plan.digest, quoteDigest: counted.quote.digest }, waitingSources());
    expect(next.quote.digest).toBe(counted.quote.digest);
    expect(approveAll(next)).toMatchObject({ ok: true, approvedIds: expect.arrayContaining(["a", "u"]) });
    expect(runStatusView(next)).toMatchObject({ canApprove: true, counts: { needsWorkerCount: 0 } });
    // The old quote's digest does not approve the new plan, and the new one does not approve the old.
    expect(verifyLargeApproval({ quote: counted.quote, issuedAtMs: 0, nowMs: 1000, presentedDigest: run.quote.digest, currentPricingFingerprint: FP, current: run.quote.allowance, approve: { mode: "all" } }))
      .toMatchObject({ ok: false, code: "QUOTE_DIGEST_MISMATCH" });
  });

  it("keeps waiting for a file the worker did not count, and still refuses to approve", () => {
    const run = record("quoted", {}, waitingSources());
    const partial = withWorkerCounts(run, {});
    if (!partial.ok) throw new Error("setup");
    expect(partial.stillWaiting).toBe(1);
    expect(partial.quote.refused).toEqual([{ id: "u", code: "NEEDS_WORKER_COUNT" }]);
  });

  it("does not touch a run that is no longer quoted: an approved run's quote is what was approved", () => {
    for (const state of RUN_STATES.filter((value) => value !== "quoted")) {
      expect(withWorkerCounts(record(state, {}, waitingSources()), { u: countU(12) }), state).toEqual({ ok: false, code: "RUN_NOT_QUOTED" });
    }
  });

  it("does not take a count made for another file: the id alone binds nothing (review LI-1 r4, LI-2 gate)", () => {
    const run = record("quoted", {}, waitingSources());
    for (const claim of [countU(12, { sha256: `sha256:${"0".repeat(64)}` }), countU(12, { bytes: 3 * MIB - 1 })]) {
      const result = withWorkerCounts(run, { u: claim });
      if (!result.ok) throw new Error("setup");
      expect(result.stillWaiting).toBe(1);
      expect(result.quote.refused).toEqual([{ id: "u", code: "NEEDS_WORKER_COUNT" }]);
      expect(result.plan.files.find((file) => file.id === "u")).toMatchObject({ disposition: "needs_worker_count" });
    }
  });

  it("applies the ceilings to the worker's number as to any other", () => {
    const run = record("quoted", {}, waitingSources());
    const huge = withWorkerCounts(run, { u: countU(5_000_000) });
    if (!huge.ok) throw new Error("setup");
    expect(huge.plan.files.find((file) => file.id === "u")).toMatchObject({ disposition: "refused" });
    expect(approveAll({ ...run, plan: huge.plan, quote: huge.quote })).toMatchObject({ ok: false, code: "PLAN_HAS_REFUSED_ITEM" });
  });
});
