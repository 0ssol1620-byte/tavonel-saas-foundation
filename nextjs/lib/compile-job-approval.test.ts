import { describe, expect, it } from "vitest";
import {
  APPROVAL_MAX_TTL_MS, APPROVAL_SCHEMA, OPERATION_APPROVAL_SCHEMA, type ApprovalBinding, type TrustedPlan, approvalTokenHash, bindApproval, bindingDigest, issueApproval, scopeDigestOf, verifyApprovalUse,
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

// ---- W35-15 review C9: one approval primitive, two consumers, and neither can use the other's approval ---------------------

/** What a non-money consumer (the world transfer) binds: its own schema id, NO money fields. */
const transferBinding = () => ({
  schema: OPERATION_APPROVAL_SCHEMA, kind: "world_transfer", workspaceKey: "pilot-alpha", transferId: "transfer-1",
  policyEpoch: 7, actor: session.actorUserId, expiresAtMs: session.nowMs + 600_000,
}) as const;

describe("approval schema: a compile approval and a transfer approval are never interchangeable", () => {
  it("the two schema ids are distinct, and bindApproval only ever binds the compile one", () => {
    expect(OPERATION_APPROVAL_SCHEMA).toBe("tavonel.v35.operation_approval.v1");
    expect(APPROVAL_SCHEMA).toBe("tavonel.v35.job_approval.v1");
    expect(bound().schema).toBe(APPROVAL_SCHEMA);
  });

  it("the money rules of bindApproval are untouched: no zero-unit approval, no zero cap", () => {
    expect(bindApproval({ plan: { ...plan, quotedUnits: 0 }, session, decision })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(bindApproval({ plan, session, decision: { ...decision, costCapUnits: 0 } })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
  });

  it("a transfer-schema approval is refused by the compile verifier, even when record and presented binding are identical", () => {
    const { record } = issueApproval(transferBinding());
    expect(verifyApprovalUse(record, record.binding, ctx())).toEqual({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["schema"] });
    expect(record).toMatchObject({ state: "issued", consumedBy: null });
  });

  it("a compile approval is refused by a transfer-schema consumer", () => {
    const { record } = issueApproval(bound());
    expect(verifyApprovalUse(record, record.binding, ctx(), OPERATION_APPROVAL_SCHEMA)).toEqual({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["schema"] });
    expect(record).toMatchObject({ state: "issued", consumedBy: null });
  });

  it("a mixed presentation is refused by both: record of one kind, binding of the other", () => {
    const compile = issueApproval(bound()).record;
    const transfer = issueApproval(transferBinding()).record;
    expect(verifyApprovalUse(compile, transfer.binding as never, ctx())).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: expect.arrayContaining(["schema"]) });
    expect(verifyApprovalUse(transfer, compile.binding as never, ctx())).toEqual({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["schema"] });
    expect(verifyApprovalUse(transfer, transfer.binding, ctx(), OPERATION_APPROVAL_SCHEMA)).toEqual({ ok: true, replay: false });
    // a binding whose schema was relabelled is a different digest and is refused on the schema first
    const relabelled = { ...compile.binding, schema: OPERATION_APPROVAL_SCHEMA } as never;
    expect(verifyApprovalUse(compile, relabelled, ctx())).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["schema"] });
  });

  it("replay across kinds: an approval consumed by one kind is not a replay for the other kind, in either direction", () => {
    const compile = issueApproval(bound()).record;
    compile.state = "consumed"; compile.consumedBy = "k1";
    expect(verifyApprovalUse(compile, compile.binding, ctx({ logicalKey: "k1" }), OPERATION_APPROVAL_SCHEMA)).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH" });
    const transfer = issueApproval(transferBinding()).record;
    transfer.state = "consumed"; transfer.consumedBy = "k1";
    expect(verifyApprovalUse(transfer, transfer.binding, ctx({ logicalKey: "k1" }))).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH" });
    // and each still replays for its own kind
    expect(verifyApprovalUse(compile, compile.binding, ctx({ logicalKey: "k1" }))).toEqual({ ok: true, replay: true });
    expect(verifyApprovalUse(transfer, transfer.binding, ctx({ logicalKey: "k1" }), OPERATION_APPROVAL_SCHEMA)).toEqual({ ok: true, replay: true });
  });

  it("the schema is judged before actor, expiry and epoch, so a foreign approval learns nothing about them", () => {
    const foreign = ctx({ principal: "someone-else", nowMs: 9e12, currentPolicyEpoch: 99 });
    const transfer = issueApproval(transferBinding()).record;
    expect(verifyApprovalUse(transfer, transfer.binding, foreign)).toMatchObject({ code: "APPROVAL_BINDING_MISMATCH" });
    const compile = issueApproval(bound()).record;
    expect(verifyApprovalUse(compile, compile.binding, foreign, OPERATION_APPROVAL_SCHEMA)).toMatchObject({ code: "APPROVAL_BINDING_MISMATCH" });
  });

  it("an unknown approval is still APPROVAL_UNKNOWN for either consumer", () => {
    expect(verifyApprovalUse(undefined, bound(), ctx())).toEqual({ ok: false, code: "APPROVAL_UNKNOWN" });
    expect(verifyApprovalUse(undefined, transferBinding(), ctx(), OPERATION_APPROVAL_SCHEMA)).toEqual({ ok: false, code: "APPROVAL_UNKNOWN" });
  });

  it("a transfer consumer gets the same six rules from the same verifier: replay, other key, actor, expiry, epoch, binding change", () => {
    const { record } = issueApproval(transferBinding());
    const use = (over: Parameters<typeof ctx>[0] = {}, presented: Record<string, unknown> = record.binding) =>
      verifyApprovalUse(record, presented as never, ctx(over), OPERATION_APPROVAL_SCHEMA);
    expect(use()).toEqual({ ok: true, replay: false });
    expect(use({ principal: "someone-else" })).toEqual({ ok: false, code: "APPROVAL_ACTOR_MISMATCH" });
    expect(use({ nowMs: record.binding.expiresAtMs })).toEqual({ ok: false, code: "APPROVAL_EXPIRED" });
    expect(use({ currentPolicyEpoch: 8 })).toEqual({ ok: false, code: "POLICY_EPOCH_CHANGED" });
    expect(use({}, { ...record.binding, transferId: "transfer-2" })).toEqual({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["transferId"] });
    record.state = "consumed"; record.consumedBy = "t1";
    expect(use({ logicalKey: "t1" })).toEqual({ ok: true, replay: true });
    expect(use({ logicalKey: "t2" })).toEqual({ ok: false, code: "APPROVAL_ALREADY_CONSUMED" });
  });

  it("issuing a transfer approval stores only the token hash and a digest over the whole binding", () => {
    const { record, token } = issueApproval(transferBinding());
    expect(record.tokenHash).toBe(approvalTokenHash(token));
    expect(record.bindingDigest).toBe(bindingDigest(transferBinding()));
    expect(JSON.stringify(record)).not.toContain(token);
    expect(bindingDigest({ ...transferBinding(), transferId: "transfer-2" })).not.toBe(record.bindingDigest);
  });
});

// integration fix D-INT-1: an extension field that is an array (W35-03b documentIds) is compared by value, never by reference.
describe("verifyApprovalUse compares binding fields by canonical value (integration fix D-INT-1)", () => {
  const withDocs = (documentIds: string[]) => ({ ...bound(), documentIds });
  const issued = () => issueApproval(withDocs(["doc-1", "doc-2"]) as never).record;
  const use = (presented: Record<string, unknown>) => verifyApprovalUse(issued(), presented as never, ctx());

  it("the same array content in a fresh array is accepted (a rebuilt array is not !== the stored one in value terms)", () => {
    expect(use(withDocs(["doc-1", "doc-2"]))).toEqual({ ok: true, replay: false });
  });

  it("a genuinely different array is still refused: changed element, changed order, shorter, longer", () => {
    for (const docs of [["doc-1", "doc-X"], ["doc-2", "doc-1"], ["doc-1"], ["doc-1", "doc-2", "doc-3"], []]) {
      expect(use(withDocs(docs))).toEqual({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["documentIds"] });
    }
  });

  it("a missing or extra field is still refused", () => {
    const { documentIds: _omit, ...without } = withDocs(["doc-1", "doc-2"]);
    expect(use(without)).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["documentIds"] });
    expect(use({ ...withDocs(["doc-1", "doc-2"]), extra: ["x"] })).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["extra"] });
  });

  it("a changed scalar next to an equal array is still refused, and the money fields are still compared exactly", () => {
    expect(use({ ...withDocs(["doc-1", "doc-2"]), costCapUnits: 61 })).toEqual({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["costCapUnits"] });
    expect(use({ ...withDocs(["doc-1", "doc-2"]), quotedUnits: 41 })).toEqual({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["quotedUnits"] });
  });
});
