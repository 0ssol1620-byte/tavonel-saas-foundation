import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { requireFoundationSession } from "@/lib/developer-auth";
import { memberSourcesRefusal } from "@/lib/member-source-scope";
import { compilePlanRefusal } from "@/lib/v36/compile-plan";
import { approveCompilePlan, readCompilePlan } from "@/lib/v36/compile-plan-store";
import { PLAN_APPROVAL_MAX_AGE_MS, PLAN_APPROVAL_RECEIPT_SCHEMA, readPlanApprovalSecret, signPlanApproval } from "@/lib/v36/compile-plan-receipt";
import { planRoutesEnabled } from "@/lib/v36/plan-routes-flag";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/*
  W36-11 — the person's approval of one plan.

  This route is the only place an approval receipt is minted. It is a signed-in person's POST for a plan they
  were shown; the compare-and-swap on the plan row makes one approval, and the receipt it returns is what
  `request_compile` later presents. The agent never calls this route and could not sign what it returns.

  The receipt is bound to (plan digest, workspace, principal) and expires at the earlier of the plan's own
  expiry and one hour: an approval is not a standing permission.
*/

const NO_STORE = { "Cache-Control": "no-store" } as const;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

const refuse = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status, headers: NO_STORE });

export async function POST(request: Request, context: { params: Promise<{ digest: string }> }) {
  if (!planRoutesEnabled()) return new NextResponse(null, { status: 404, headers: NO_STORE });
  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return refuse(auth.code, auth.status);
  const { digest } = await context.params;
  if (!DIGEST.test(digest)) return refuse("COMPILE_PLAN_NOT_FOUND", 404);

  const secret = readPlanApprovalSecret();
  if (secret === null) return refuse("PLAN_APPROVAL_NOT_CONFIGURED", 503);

  const current = await readCompilePlan(auth.principal.workspaceKey, digest);
  if (!current.ok) {
    return refuse(current.code, current.code === "PLAN_NOT_FOUND" ? 404 : current.code === "PLAN_STORE_NOT_CONFIGURED" ? 503 : 500);
  }
  // Approving is a person's act on a scope: every source the plan covers is in their scope now, or nothing is approved.
  const scopeRefusal = await memberSourcesRefusal(auth.principal, current.value.plan.documentIds);
  if (scopeRefusal) return refuse(scopeRefusal.code, scopeRefusal.status);
  const now = new Date();
  const refusal = compilePlanRefusal(current.value.plan, { digest, workspaceKey: auth.principal.workspaceKey, now });
  if (refusal !== null) return refuse(refusal, refusal === "CONFLICT" ? 409 : 409);

  const approved = await approveCompilePlan({
    workspaceKey: auth.principal.workspaceKey, planDigest: digest, approvedByUserId: auth.principal.userId, now,
  });
  if (!approved.ok) {
    const status = approved.code === "PLAN_STORE_NOT_CONFIGURED" ? 503 : approved.code.endsWith("NOT_FOUND") ? 404 : 409;
    return refuse(approved.code === "PLAN_NOT_PENDING" ? "CONFLICT" : approved.code, status);
  }

  const planExpiry = Date.parse(approved.value.expiresAt);
  const expiresAt = new Date(Math.min(planExpiry, now.getTime() + PLAN_APPROVAL_MAX_AGE_MS)).toISOString();
  const receipt = signPlanApproval(secret, {
    schemaVersion: PLAN_APPROVAL_RECEIPT_SCHEMA,
    planDigest: digest,
    workspaceKey: auth.principal.workspaceKey,
    principalRef: auth.principal.userId,
    approvedAt: now.toISOString(),
    expiresAt,
    nonce: randomBytes(16).toString("hex"),
  });
  // A signer that produced nothing is not an approval: the row moved to approved, and the person is told to retry.
  if (receipt === null) return refuse("PLAN_APPROVAL_NOT_CONFIGURED", 503);
  return NextResponse.json({
    ok: true, plan_digest: digest, approval_receipt: receipt, approved_at: now.toISOString(), expires_at: expiresAt,
  }, { status: 200, headers: NO_STORE });
}
