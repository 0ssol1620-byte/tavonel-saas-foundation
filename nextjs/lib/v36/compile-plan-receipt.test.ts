import { describe, expect, it } from "vitest";
import {
  PLAN_APPROVAL_MAX_AGE_MS, PLAN_APPROVAL_RECEIPT_SCHEMA, readPlanApprovalSecret, signPlanApproval, verifyPlanApproval,
} from "@/lib/v36/compile-plan-receipt";

/*
  The approval receipt: minted only by the person's approval route, opaque to the agent, bound to one plan,
  one workspace and one principal, and expiring. The secret comes from the environment; unset, nothing signs
  and nothing verifies.
*/

const SECRET = "test-plan-approval-secret-0123456789abcdef";
const DIGEST = `sha256:${"a".repeat(64)}`;
const APPROVED_AT = "2026-12-08T09:00:00.000Z";
const EXPIRES_AT = "2026-12-08T09:15:00.000Z";
const NOW = new Date("2026-12-08T09:05:00.000Z");
const PRINCIPAL = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";

const PAYLOAD = {
  schemaVersion: PLAN_APPROVAL_RECEIPT_SCHEMA,
  planDigest: DIGEST,
  workspaceKey: "pilot-969dc192daa24119",
  principalRef: PRINCIPAL,
  approvedAt: APPROVED_AT,
  expiresAt: EXPIRES_AT,
  nonce: "0123456789abcdef0123456789abcdef",
};

const EXPECTED = {
  planDigest: DIGEST, workspaceKey: PAYLOAD.workspaceKey, principalRef: PRINCIPAL, now: NOW,
};

const mint = (payload: unknown = PAYLOAD) => {
  const receipt = signPlanApproval(SECRET, payload);
  if (receipt === null) throw new Error("the fixture receipt was refused");
  return receipt;
};

describe("the approval secret", () => {
  it("is read only from a dedicated variable of a usable length", () => {
    expect(readPlanApprovalSecret({ TAVONEL_PLAN_APPROVAL_SECRET: SECRET })).toBe(SECRET);
    expect(readPlanApprovalSecret({})).toBeNull();
    expect(readPlanApprovalSecret({ TAVONEL_PLAN_APPROVAL_SECRET: "short" })).toBeNull();
    expect(readPlanApprovalSecret({ TAVONEL_PLAN_APPROVAL_SECRET: `${"x".repeat(32)}\u0000` })).toBeNull();
  });
});

describe("a receipt is one approval", () => {
  it("verifies for the plan, workspace and principal it was cut for", () => {
    const verified = verifyPlanApproval(SECRET, mint(), EXPECTED);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.payload).toMatchObject({ planDigest: DIGEST, workspaceKey: PAYLOAD.workspaceKey, principalRef: PRINCIPAL });
  });

  it("is opaque: no plan field, workspace or principal appears in the string", () => {
    const receipt = mint();
    expect(receipt).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(receipt).not.toContain(PAYLOAD.workspaceKey);
    expect(receipt).not.toContain(PRINCIPAL);
    expect(receipt).not.toContain("sha256");
  });

  it("does not verify for another plan, another workspace, another principal or another secret", () => {
    expect(verifyPlanApproval(SECRET, mint(), { ...EXPECTED, planDigest: `sha256:${"b".repeat(64)}` })).toMatchObject({ ok: false, code: "INVALID_SIGNATURE" });
    expect(verifyPlanApproval(SECRET, mint(), { ...EXPECTED, workspaceKey: "pilot-another" })).toMatchObject({ ok: false, code: "INVALID_SIGNATURE" });
    expect(verifyPlanApproval(SECRET, mint(), { ...EXPECTED, principalRef: "8b8b8b8b-8b8b-4b8b-8b8b-8b8b8b8b8b8b" })).toMatchObject({ ok: false, code: "INVALID_SIGNATURE" });
    expect(verifyPlanApproval("another-secret-0123456789abcdefghij", mint(), EXPECTED)).toMatchObject({ ok: false, code: "INVALID_SIGNATURE" });
  });

  it("refuses a tampered body and a receipt with no secret behind it", () => {
    const [body, signature] = mint().split(".") as [string, string];
    const decoded = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>;
    const forged = Buffer.from(JSON.stringify({ ...decoded, expiresAt: "2026-12-09T09:00:00.000Z" }), "utf8").toString("base64url");
    expect(verifyPlanApproval(SECRET, `${forged}.${signature}`, EXPECTED)).toMatchObject({ ok: false, code: "INVALID_SIGNATURE" });
    expect(verifyPlanApproval(null, mint(), EXPECTED)).toMatchObject({ ok: false, code: "INVALID_SIGNATURE" });
    expect(verifyPlanApproval(SECRET, "not-a-receipt", EXPECTED)).toMatchObject({ ok: false, code: "INVALID_SIGNATURE" });
  });

  it("is stale after its own expiry, not invalid", () => {
    expect(verifyPlanApproval(SECRET, mint(), { ...EXPECTED, now: new Date(EXPIRES_AT) }))
      .toMatchObject({ ok: false, code: "STALE_PLAN" });
  });

  it("refuses to mint an approval that outlives the bounded age, or that is already over", () => {
    const tooLong = new Date(Date.parse(APPROVED_AT) + PLAN_APPROVAL_MAX_AGE_MS + 1).toISOString();
    expect(signPlanApproval(SECRET, { ...PAYLOAD, expiresAt: tooLong })).toBeNull();
    expect(signPlanApproval(SECRET, { ...PAYLOAD, expiresAt: APPROVED_AT })).toBeNull();
    expect(signPlanApproval(SECRET, { ...PAYLOAD, planDigest: "not-a-digest" })).toBeNull();
    expect(signPlanApproval(SECRET, { ...PAYLOAD, actor: "someone" })).toBeNull();
  });
});
