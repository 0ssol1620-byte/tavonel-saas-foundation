import { describe, expect, it } from "vitest";
import { approvalTokenHash, bindApproval, issueApproval, verifyApprovalUse, type ApprovalBinding } from "./compile-job-approval";

/*
  W35-08e (merge defect found while merging W35-03b into the W35-08d tree): W35-08b made verifyApprovalUse compare EVERY field of the stored
  binding with the presented one by `!==`. W35-03b's approval binding carries array fields (documentIds), and the ledger hands each
  transaction its own copy of the stored record, so the same list never compared equal by reference: every Workflow-MCP approval was
  refused APPROVAL_BINDING_MISMATCH. The comparison is now by VALUE (canonical form) for objects and arrays. It is not looser: a changed
  element, a changed order of a different list, an added or a removed field still mismatch, and the binding digest is checked as before.
*/

const DOCS = ["0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", "1b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e"];
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const NOW = 1_800_000_000_000;
type Extended = ApprovalBinding & { documentIds: string[]; quoteId: string };

function approved(extra: Partial<Extended> = {}) {
  const bound = bindApproval({
    plan: { planDigest: `sha256:${"a".repeat(64)}`, quotedUnits: 20, destination: "workflow-compile:x", workspaceKey: "pilot-alpha", documentIds: DOCS, state: "AWAITING_APPROVAL" },
    session: { actorUserId: USER, policyEpoch: 41, nowMs: NOW }, decision: { granted: true, costCapUnits: 40, ttlMs: 600_000 },
  });
  if (!bound.ok) throw new Error(bound.code);
  const binding = { ...bound.binding, documentIds: [...DOCS], quoteId: "wfq_x", ...extra } as Extended;
  return { binding, ...issueApproval(binding) };
}
const ctx = { principal: USER, nowMs: NOW + 1, currentPolicyEpoch: 41, logicalKey: "k1" };

describe("verifyApprovalUse compares an extended binding by value", () => {
  it("accepts the same list held in another array (what each ledger transaction has)", () => {
    const { record, binding } = approved();
    const presented = { ...binding, documentIds: [...binding.documentIds] };
    expect(presented.documentIds).not.toBe(record.binding.documentIds);
    expect(verifyApprovalUse(record, presented, ctx)).toEqual({ ok: true, replay: false });
  });

  it("still refuses a changed, reordered, added or removed element, and a changed scalar", () => {
    const { record, binding } = approved();
    for (const documentIds of [[DOCS[0]!], [...DOCS, "2c3d4e5f-6a7b-4c8d-8e9f-1a2b3c4d5e6f"], [DOCS[1]!, DOCS[0]!], [DOCS[0]!, "3d4e5f6a-7b8c-4d9e-9fa0-2b3c4d5e6f70"]]) {
      expect(verifyApprovalUse(record, { ...binding, documentIds }, ctx), JSON.stringify(documentIds)).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["documentIds"] });
    }
    expect(verifyApprovalUse(record, { ...binding, quoteId: "wfq_y" }, ctx)).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["quoteId"] });
    expect(verifyApprovalUse(record, { ...binding, costCapUnits: 41 }, ctx)).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH" });
    const { quoteId: _gone, ...without } = binding;
    expect(verifyApprovalUse(record, without as Extended, ctx)).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["quoteId"] });
    expect(verifyApprovalUse(record, { ...binding, extra: 1 } as Extended, ctx)).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["extra"] });
  });

  it("an array is never equal to a string or a number that prints the same, and null is not an empty array", () => {
    const { record, binding } = approved();
    for (const documentIds of [DOCS.join(","), null, {}, 2] as unknown[]) {
      expect(verifyApprovalUse(record, { ...binding, documentIds } as Extended, ctx), String(documentIds)).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH" });
    }
  });

  it("the epoch and the digest checks are unchanged", () => {
    const { record, binding } = approved();
    expect(verifyApprovalUse(record, binding, { ...ctx, currentPolicyEpoch: 42 })).toMatchObject({ ok: false, code: "POLICY_EPOCH_CHANGED" });
    expect(verifyApprovalUse({ ...record, bindingDigest: `sha256:${"0".repeat(64)}` }, binding, ctx)).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH" });
    expect(approvalTokenHash("x")).toMatch(/^[0-9a-f]{64}$/);
  });
});
