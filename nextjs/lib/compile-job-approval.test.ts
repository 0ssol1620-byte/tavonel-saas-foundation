import { describe, expect, it } from "vitest";
import {
  APPROVAL_MAX_TTL_MS, type ApprovalBinding, type TrustedPlan, approvalTokenHash, bindApproval, bindingDigest, issueApproval, scopeDigestOf, verifyApprovalUse,
} from "./compile-job-approval";

const DOCS = ["00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000001"];
const plan: TrustedPlan = { planDigest: `sha256:${"a".repeat(64)}`, quotedUnits: 40, destination: "world:cand-1", workspaceKey: "pilot-alpha", documentIds: DOCS, state: "AWAITING_APPROVAL" };
const session = { actorUserId: "11111111-1111-4111-8111-111111111111", policyEpoch: 7, nowMs: 1_000_000 };
const decision = { granted: true, costCapUnits: 60, ttlMs: 10 * 60_000 };

function bound(): ApprovalBinding {
  const result = bindApproval({ plan, session, decision });
  if (!result.ok) throw new Error(result.code);
  return result.binding;
}
const ctx = (over: Partial<{ principal: string; nowMs: number; currentPolicyEpoch: number; logicalKey: string }> = {}) =>
  ({ principal: session.actorUserId, nowMs: session.nowMs + 1, currentPolicyEpoch: 7, logicalKey: "k1", ...over });

describe("approval binding", () => {
  it("binds plan digest, cap, destination, scope, epoch, actor and expiry from server-held inputs", () => {
    const b = bound();
    expect(b).toMatchObject({ planDigest: plan.planDigest, quotedUnits: 40, costCapUnits: 60, destination: "world:cand-1", workspaceKey: "pilot-alpha",
      policyEpoch: 7, actor: session.actorUserId, expiresAtMs: session.nowMs + decision.ttlMs });
    expect(b.scopeDigest).toBe(scopeDigestOf("pilot-alpha", [...DOCS].reverse()));
  });

  it("ignores a model-supplied actor or cost: the binding is byte-identical with or without them", () => {
    const hostile = { actor: "attacker", actorUserId: "attacker", costCapUnits: 1_000_000, cost: 1, costCap: 1e9, policyEpoch: 99, planDigest: "sha256:x" };
    const withModel = bindApproval({ plan, session, decision, modelInput: hostile });
    const without = bindApproval({ plan, session, decision });
    expect(withModel).toEqual(without);
    expect(withModel.ok && withModel.binding.actor).toBe(session.actorUserId);
    expect(withModel.ok && withModel.binding.costCapUnits).toBe(60);
  });

  it.each([
    ["a plan that is not awaiting approval", { plan: { ...plan, state: "PREFLIGHTED" } }, "PLAN_NOT_APPROVABLE"],
    ["a person who did not grant", { decision: { ...decision, granted: false } }, "APPROVAL_NOT_GRANTED"],
    ["a cap below the quote", { decision: { ...decision, costCapUnits: 39 } }, "COST_CAP_BELOW_QUOTE"],
    ["a ttl beyond the maximum", { decision: { ...decision, ttlMs: APPROVAL_MAX_TTL_MS + 1 } }, "APPROVAL_INPUT_INVALID"],
    ["a fractional cap", { decision: { ...decision, costCapUnits: 60.5 } }, "APPROVAL_INPUT_INVALID"],
    ["a bad plan digest", { plan: { ...plan, planDigest: "nope" } }, "APPROVAL_INPUT_INVALID"],
  ])("refuses %s", (_name, over, code) => {
    expect(bindApproval({ plan, session, decision, ...over })).toEqual({ ok: false, code });
  });

  it("changing ANY bound field is a different binding and the old approval does not cover it", () => {
    const { record } = issueApproval(bound());
    const mutations: Array<[keyof ApprovalBinding, unknown]> = [
      ["planDigest", `sha256:${"b".repeat(64)}`], ["quotedUnits", 39], ["costCapUnits", 61], ["destination", "world:other"], ["workspaceKey", "pilot-beta"],
      ["scopeDigest", scopeDigestOf("pilot-alpha", [DOCS[0]!])], ["policyEpoch", 8], ["actor", "someone-else"], ["expiresAtMs", session.nowMs + 1],
    ];
    expect(mutations).toHaveLength(9);
    for (const [field, value] of mutations) {
      const presented = { ...record.binding, [field]: value } as ApprovalBinding;
      expect(bindingDigest(presented)).not.toBe(record.bindingDigest);
      expect(verifyApprovalUse(record, presented, ctx())).toEqual({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: [field] });
    }
  });

  it("is use-once: the consuming logical key may replay, any other key is refused", () => {
    const { record } = issueApproval(bound());
    expect(verifyApprovalUse(record, record.binding, ctx())).toEqual({ ok: true, replay: false });
    record.state = "consumed";
    record.consumedBy = "k1";
    expect(verifyApprovalUse(record, record.binding, ctx())).toEqual({ ok: true, replay: true });
    expect(verifyApprovalUse(record, record.binding, ctx({ logicalKey: "k2" }))).toEqual({ ok: false, code: "APPROVAL_ALREADY_CONSUMED" });
  });

  it("expires at the boundary, follows the epoch, belongs to its actor, and is unknown when absent", () => {
    const { record } = issueApproval(bound());
    expect(verifyApprovalUse(record, record.binding, ctx({ nowMs: record.binding.expiresAtMs - 1 })).ok).toBe(true);
    expect(verifyApprovalUse(record, record.binding, ctx({ nowMs: record.binding.expiresAtMs }))).toEqual({ ok: false, code: "APPROVAL_EXPIRED" });
    expect(verifyApprovalUse(record, record.binding, ctx({ currentPolicyEpoch: 8 }))).toEqual({ ok: false, code: "POLICY_EPOCH_CHANGED" });
    expect(verifyApprovalUse(record, record.binding, ctx({ principal: "mallory" }))).toEqual({ ok: false, code: "APPROVAL_ACTOR_MISMATCH" });
    expect(verifyApprovalUse(undefined, record.binding, ctx())).toEqual({ ok: false, code: "APPROVAL_UNKNOWN" });
  });

  it("a clock that is not a finite number is treated as expired, for a fresh use", () => {
    const { record } = issueApproval(bound());
    for (const bad of [Number.NaN, undefined, "1000001", null, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(verifyApprovalUse(record, record.binding, ctx({ nowMs: bad as unknown as number }))).toEqual({ ok: false, code: "APPROVAL_EXPIRED" });
    }
  });

  it("refuses an actor that is not a uuid and document ids the store would refuse", () => {
    expect(bindApproval({ plan, session: { ...session, actorUserId: "someone" }, decision })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(bindApproval({ plan: { ...plan, documentIds: ["DOC-1"] }, session, decision })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
  });

  it("stores only the token hash; the token is not in the record or its digest", () => {
    const { record, token } = issueApproval(bound());
    expect(record.tokenHash).toBe(approvalTokenHash(token));
    expect(JSON.stringify(record)).not.toContain(token);
    expect(issueApproval(bound()).token).not.toBe(token);
  });
});
