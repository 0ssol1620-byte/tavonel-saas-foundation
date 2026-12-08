/*
  W36-11 — the approval receipt `request_compile` presents.

  V36 §10: the plan is signed, and the approval is separate from the model. The person approves a plan in the
  trusted UI (app/api/v1/compile-plans/[digest]/approve), and what their approval hands back is this opaque
  string. The agent may carry it; the agent may not mint it, and cannot, because the secret is server-side only.

  The receipt is an HMAC over one canonical payload under a dedicated secret (TAVONEL_PLAN_APPROVAL_SECRET),
  not the export Ed25519 key: an approval is read once, by this server, at the queue boundary, and the
  contract calls the receipt opaque. It is bound to the plan digest, the workspace and the principal, and it
  expires with the plan. A plan digest that moved, another workspace, another person or a later moment is
  INVALID_SIGNATURE or STALE_PLAN, never "close enough".

  Nothing here reads a store: the plan row's state (preflighted -> approved -> requested) is the single-use
  control, and this module only says what was approved.
*/

import { createHmac, timingSafeEqual } from "node:crypto";

import { isPlanInstant } from "./compile-plan";

export const PLAN_APPROVAL_RECEIPT_SCHEMA = "tavonel.plan_approval_receipt.v1";

/** The secret this receipt is signed with. Unset, short or missing: no receipt is signed and none verifies. */
export const PLAN_APPROVAL_SECRET_ENV = "TAVONEL_PLAN_APPROVAL_SECRET";
const MIN_SECRET_LENGTH = 32;
const MAX_SECRET_LENGTH = 512;

/** How long an approval may be presented after it was given. Bounded by the plan's own expiry as well. */
export const PLAN_APPROVAL_MAX_AGE_MS = 60 * 60 * 1_000;

const SHA256 = /^sha256:[a-f0-9]{64}$/;
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const PRINCIPAL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const NONCE = /^[0-9a-f]{32}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function readPlanApprovalSecret(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const secret = env[PLAN_APPROVAL_SECRET_ENV]?.trim() ?? "";
  if (secret.length < MIN_SECRET_LENGTH || secret.length > MAX_SECRET_LENGTH) return null;
  if (CONTROL.test(secret)) return null;
  return secret;
}

export type PlanApprovalPayload = Readonly<{
  schemaVersion: typeof PLAN_APPROVAL_RECEIPT_SCHEMA;
  planDigest: string;
  workspaceKey: string;
  /** Who approved: an opaque server-side reference, never an email or a display name. */
  principalRef: string;
  approvedAt: string;
  expiresAt: string;
  nonce: string;
}>;

export type PlanApprovalRefusal = Readonly<{ ok: false; code: "PLAN_APPROVAL_INVALID" }>;
const refuse = (): PlanApprovalRefusal => ({ ok: false, code: "PLAN_APPROVAL_INVALID" });

const canonical = (payload: PlanApprovalPayload): string => JSON.stringify({
  schemaVersion: PLAN_APPROVAL_RECEIPT_SCHEMA,
  planDigest: payload.planDigest,
  workspaceKey: payload.workspaceKey,
  principalRef: payload.principalRef,
  approvedAt: payload.approvedAt,
  expiresAt: payload.expiresAt,
  nonce: payload.nonce,
});

const encode = (value: string | Buffer) => Buffer.from(value).toString("base64url");

export function signPlanApproval(secret: string, payload: unknown): string | null {
  if (secret.length < MIN_SECRET_LENGTH) return null;
  if (!isRecord(payload)) return null;
  const keys = ["schemaVersion", "planDigest", "workspaceKey", "principalRef", "approvedAt", "expiresAt", "nonce"];
  if (Object.keys(payload).some((key) => !keys.includes(key))) return null;
  const { planDigest, workspaceKey, principalRef, approvedAt, expiresAt, nonce } = payload;
  if (payload.schemaVersion !== PLAN_APPROVAL_RECEIPT_SCHEMA) return null;
  if (typeof planDigest !== "string" || !SHA256.test(planDigest)) return null;
  if (typeof workspaceKey !== "string" || !WORKSPACE.test(workspaceKey)) return null;
  if (typeof principalRef !== "string" || !PRINCIPAL.test(principalRef)) return null;
  if (typeof nonce !== "string" || !NONCE.test(nonce)) return null;
  if (!isPlanInstant(approvedAt) || !isPlanInstant(expiresAt)) return null;
  if (Date.parse(expiresAt) <= Date.parse(approvedAt)) return null;
  if (Date.parse(expiresAt) - Date.parse(approvedAt) > PLAN_APPROVAL_MAX_AGE_MS) return null;
  const value: PlanApprovalPayload = {
    schemaVersion: PLAN_APPROVAL_RECEIPT_SCHEMA, planDigest, workspaceKey, principalRef, approvedAt, expiresAt, nonce,
  };
  const body = canonical(value);
  const signature = createHmac("sha256", secret).update(body, "utf8").digest();
  return `${encode(body)}.${encode(signature)}`;
}

export type PlanApprovalVerification =
  | { ok: true; payload: PlanApprovalPayload }
  | { ok: false; code: "INVALID_SIGNATURE" | "STALE_PLAN" };

/**
 * Signature first, over the exact stored bytes; then shape and binding.
 *
 * A receipt for another plan digest, another workspace or another principal is INVALID_SIGNATURE: it is not
 * evidence for this request. One that is this request's but has expired is STALE_PLAN, which is the one
 * disposition that asks for a new plan rather than a different approval.
 */
export function verifyPlanApproval(
  secret: string | null,
  receipt: unknown,
  expected: Readonly<{ planDigest: string; workspaceKey: string; principalRef: string; now: Date }>,
): PlanApprovalVerification {
  if (secret === null || typeof receipt !== "string" || receipt.length > 4_096) return { ok: false, code: "INVALID_SIGNATURE" };
  const parts = receipt.split(".");
  if (parts.length !== 2) return { ok: false, code: "INVALID_SIGNATURE" };
  const [encodedBody, encodedSignature] = parts as [string, string];
  if (!BASE64URL.test(encodedBody) || !BASE64URL.test(encodedSignature)) return { ok: false, code: "INVALID_SIGNATURE" };

  let body: string;
  let presented: Buffer;
  try {
    body = Buffer.from(encodedBody, "base64url").toString("utf8");
    presented = Buffer.from(encodedSignature, "base64url");
  } catch {
    return { ok: false, code: "INVALID_SIGNATURE" };
  }
  const expectedSignature = createHmac("sha256", secret).update(body, "utf8").digest();
  if (presented.length !== expectedSignature.length || !timingSafeEqual(presented, expectedSignature)) {
    return { ok: false, code: "INVALID_SIGNATURE" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, code: "INVALID_SIGNATURE" };
  }
  if (!isRecord(parsed)) return { ok: false, code: "INVALID_SIGNATURE" };
  const keys = ["schemaVersion", "planDigest", "workspaceKey", "principalRef", "approvedAt", "expiresAt", "nonce"];
  if (Object.keys(parsed).some((key) => !keys.includes(key))) return { ok: false, code: "INVALID_SIGNATURE" };
  const { planDigest, workspaceKey, principalRef, approvedAt, expiresAt, nonce } = parsed;
  if (parsed.schemaVersion !== PLAN_APPROVAL_RECEIPT_SCHEMA) return { ok: false, code: "INVALID_SIGNATURE" };
  if (typeof planDigest !== "string" || !SHA256.test(planDigest)) return { ok: false, code: "INVALID_SIGNATURE" };
  if (typeof workspaceKey !== "string" || !WORKSPACE.test(workspaceKey)) return { ok: false, code: "INVALID_SIGNATURE" };
  if (typeof principalRef !== "string" || !PRINCIPAL.test(principalRef)) return { ok: false, code: "INVALID_SIGNATURE" };
  if (typeof nonce !== "string" || !NONCE.test(nonce)) return { ok: false, code: "INVALID_SIGNATURE" };
  if (!isPlanInstant(approvedAt) || !isPlanInstant(expiresAt)) return { ok: false, code: "INVALID_SIGNATURE" };
  if (canonical({ schemaVersion: PLAN_APPROVAL_RECEIPT_SCHEMA, planDigest, workspaceKey, principalRef, approvedAt, expiresAt, nonce }) !== body) {
    return { ok: false, code: "INVALID_SIGNATURE" };
  }
  if (planDigest !== expected.planDigest || workspaceKey !== expected.workspaceKey || principalRef !== expected.principalRef) {
    return { ok: false, code: "INVALID_SIGNATURE" };
  }
  if (Date.parse(expiresAt) <= expected.now.getTime() || Date.parse(approvedAt) > expected.now.getTime() + 60_000) {
    return { ok: false, code: "STALE_PLAN" };
  }
  return {
    ok: true,
    payload: { schemaVersion: PLAN_APPROVAL_RECEIPT_SCHEMA, planDigest, workspaceKey, principalRef, approvedAt, expiresAt, nonce },
  };
}
