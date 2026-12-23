import { NextResponse } from "next/server";
import { admitCompile } from "@/lib/compile-admission";
import { enqueueCompileJob, type CompileJobFailure } from "@/lib/compile-job-store";
import { googleDriveViewerLinkEnabled } from "@/lib/connector-oauth";
import { requireFoundationSession } from "@/lib/developer-auth";
import { readBoundedJson } from "@/lib/enterprise-http";
import { memberSourcesRefusal } from "@/lib/member-source-scope";
import { compilePlanRefusal, policyEpochRefusal } from "@/lib/v36/compile-plan";
import { bindCompilePlanJob, readCompilePlan } from "@/lib/v36/compile-plan-store";
import { readPlanApprovalSecret, verifyPlanApproval } from "@/lib/v36/compile-plan-receipt";
import { readPolicyEpoch } from "@/lib/v36/compile-routes";
import { planRoutesEnabled } from "@/lib/v36/plan-routes-flag";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/*
  W36-11 — `request_compile`, bound to an approved plan.

  The body is the contract's narrow request: a plan digest, the approval receipt the person's approval
  returned, and an idempotency key. It may not restate the documents, the scope, the budget or an expected
  revision — those live in the plan the person approved, and a caller that could send them could send
  different ones. The plan row is read here, its digest is recomputed, the receipt is verified against the
  plan and this principal, and only then is a compile job enqueued.

  Single use is the row, not this function: the job is enqueued, then `approved -> requested` is the
  compare-and-swap that carries the job id. A second request finds the row requested and answers CONFLICT
  with the job the first one started; `enqueueCompileJob` is itself idempotent for one document set, so a
  retry that lost the race still points at the same job rather than starting a second.
*/

const NO_STORE = { "Cache-Control": "no-store" } as const;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const IDEMPOTENCY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const RECEIPT = /^[A-Za-z0-9._~+=/-]{16,4096}$/;

const refuse = (code: string, status: number, extra: Record<string, unknown> = {}) =>
  NextResponse.json({ ok: false, code, ...extra }, { status, headers: NO_STORE });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function enqueueFailureStatus(code: CompileJobFailure) {
  if (code === "COMPILE_JOB_SCOPE_INVALID") return 400;
  if (code === "COMPILE_JOB_SLOT_CONFLICT") return 409;
  if (code === "COMPILE_JOB_WORKSPACE_LIMIT_REACHED") return 429;
  return 503;
}

export async function POST(request: Request, context: { params: Promise<{ digest: string }> }) {
  if (!planRoutesEnabled()) return new NextResponse(null, { status: 404, headers: NO_STORE });
  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return refuse(auth.code, auth.status);
  const { digest } = await context.params;
  if (!DIGEST.test(digest)) return refuse("COMPILE_PLAN_NOT_FOUND", 404);

  const parsed = await readBoundedJson(request, 8_192);
  if (!parsed.ok) return refuse(parsed.code, parsed.status);
  const body = parsed.value;
  if (!isRecord(body)) return refuse("INVALID_REQUEST", 400);
  const keys = ["plan_digest", "approval_receipt", "idempotency_key"];
  if (Object.keys(body).some((key) => !keys.includes(key))) return refuse("INVALID_REQUEST", 400);
  if (body.plan_digest !== digest) return refuse("INVALID_REQUEST", 400);
  const receipt = body.approval_receipt;
  const idempotencyKey = body.idempotency_key;
  if (typeof receipt !== "string" || !RECEIPT.test(receipt)) return refuse("INVALID_REQUEST", 400);
  if (typeof idempotencyKey !== "string" || !IDEMPOTENCY.test(idempotencyKey)) return refuse("INVALID_REQUEST", 400);

  const current = await readCompilePlan(auth.principal.workspaceKey, digest);
  if (!current.ok) {
    const status = current.code === "PLAN_NOT_FOUND" ? 404 : current.code === "PLAN_STORE_NOT_CONFIGURED" ? 503 : 500;
    return refuse(current.code, status);
  }
  const now = new Date();
  // The receipt first: a request without a valid approval learns nothing about whether the plan exists beyond
  // what its own 404 already said, and the digest it named has to be the digest this approval was for.
  const verified = verifyPlanApproval(readPlanApprovalSecret(), receipt, {
    planDigest: digest, workspaceKey: auth.principal.workspaceKey, principalRef: auth.principal.userId, now,
  });
  if (!verified.ok) return refuse(verified.code, verified.code === "STALE_PLAN" ? 409 : 403);

  const refusal = compilePlanRefusal(current.value.plan, { digest, workspaceKey: auth.principal.workspaceKey, now })
    ?? policyEpochRefusal(current.value.plan, readPolicyEpoch());
  if (refusal !== null) return refuse(refusal, 409);
  // A row that already carries a job is the same approval arriving again: answer that job, do not start another.
  if (current.value.state === "requested" && current.value.jobId !== null) {
    return NextResponse.json({ ok: true, job_id: current.value.jobId, plan_digest: digest, created: false },
      { status: 200, headers: NO_STORE });
  }
  if (current.value.state !== "approved") return refuse("CONFLICT", 409);
  // Re-checked at the queue, not only where the plan was cut: a member whose scope moved since loses the request.
  const scopeRefusal = await memberSourcesRefusal(auth.principal, current.value.plan.documentIds);
  if (scopeRefusal) return refuse(scopeRefusal.code, scopeRefusal.status);
  // An approval is not an admission: the checks a direct submission passes are run here too, at the time of queueing.
  const admission = await admitCompile({
    workspaceKey: auth.principal.workspaceKey, userId: auth.principal.userId, documentIds: current.value.plan.documentIds,
    trial: auth.principal.accessSource === "trial",
  });
  if (!admission.ok) return refuse(admission.code, admission.status, { documentIds: admission.documentIds });

  const enqueued = await enqueueCompileJob({
    workspaceKey: auth.principal.workspaceKey,
    createdByUserId: auth.principal.userId,
    authorizationRevision: auth.principal.authorizationRevision,
    connectorViewerEnabled: googleDriveViewerLinkEnabled(),
    documentIds: current.value.plan.documentIds,
  });
  if (!enqueued.ok) return refuse(enqueued.code, enqueueFailureStatus(enqueued.code));

  const bound = await bindCompilePlanJob({
    workspaceKey: auth.principal.workspaceKey, planDigest: digest, jobId: enqueued.value.jobId, now,
  });
  if (!bound.ok) {
    // The job exists and is idempotent for this document set: report it with the conflict, so the caller reads
    // the job it started rather than starting a second one.
    return refuse(bound.code === "PLAN_STORE_NOT_CONFIGURED" ? "PLAN_STORE_NOT_CONFIGURED" : "CONFLICT",
      bound.code === "PLAN_STORE_NOT_CONFIGURED" ? 503 : 409, { job_id: enqueued.value.jobId });
  }
  return NextResponse.json({
    ok: true, job_id: enqueued.value.jobId, plan_digest: digest, created: enqueued.value.created,
    document_count: current.value.plan.documentIds.length,
  }, { status: 202, headers: NO_STORE });
}
