import { NextResponse } from "next/server";
import { admitCompile } from "@/lib/compile-admission";
import { enqueueCompileJob, isTerminalCompileState, readCompileJob } from "@/lib/compile-job-store";
import { isRetryableCompileFailure } from "@/lib/compile-job-retry";
import { compileLedgerEnforced } from "@/lib/compile-job-run-ledger";
import { memberSourcesRefusal } from "@/lib/member-source-scope";
import { authorizeFoundationRequest } from "@/lib/developer-auth";
import { googleDriveViewerLinkEnabled } from "@/lib/connector-oauth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = { "Cache-Control": "no-store" };

/*
  Retry a compile that failed, at the customer's request.

  The worker already retries a transient Core failure on its own, up to three times, and a
  job that spent all three settles failed -- so this endpoint is the second chance, not the
  first. It also covers the failures the worker never retried on its own: a reading that was
  not ready yet, a release gate that was not in the store, a listing that disagreed, or a
  blocked decision whose seven days ran out. Each one is a condition that can change between
  the failure and the retry, which is what makes asking worth it.

  A failed job is terminal, so it cannot be moved back in place: the retry enqueues a new
  job that follows the settled one. The rerun is keyed by the settled job, so pressing the
  button twice returns the same rerun instead of starting a second compile -- at-least-once
  delivery converges on one job. The rerun runs under the caller's identity and epoch, not
  the settled job's, because the caller's authority is what is current.

  An expired blocked decision failed the whole set, including the documents that read
  cleanly. Retrying the full set would re-block on the same documents, so the rerun
  carries only the ready subset -- the documents the decision never named. If every
  document was blocked, there is nothing to retry.

  A corpus part or a global-collection job is refused: its slot is held by the settled run,
  and the store refuses a rerun with a corpus. The automatic deferral path is the one that
  still covers corpus parts.
*/
export async function POST(request: Request, context: { params: Promise<{ jobId: string }> }) {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(contentLength) || contentLength > 2_048) {
    return NextResponse.json({ code: "METADATA_ONLY_ENDPOINT" }, { status: 415, headers: HEADERS });
  }

  const auth = await authorizeFoundationRequest(request, "collections:compile", "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: HEADERS });

  const { jobId } = await context.params;
  const existing = await readCompileJob(auth.principal.workspaceKey, jobId);
  if (!existing.ok) {
    const status = existing.code === "COMPILE_JOB_NOT_FOUND" ? 404
      : existing.code === "COMPILE_JOB_SCOPE_INVALID" ? 400
      : 503;
    return NextResponse.json({ code: existing.code }, { status, headers: HEADERS });
  }
  const scopeRefusal = await memberSourcesRefusal(auth.principal, existing.value.documentIds);
  if (scopeRefusal) return NextResponse.json({ code: scopeRefusal.code }, { status: scopeRefusal.status, headers: HEADERS });

  const failed = existing.value;
  // A rerun is a new job outside the ledger: for a job created from an approved plan it would be a compile past the approved cap.
  if (failed.approvedPlan && compileLedgerEnforced()) {
    return NextResponse.json({ code: "COMPILE_JOB_APPROVED_PLAN_REQUIRED" }, { status: 409, headers: HEADERS });
  }
  if (failed.state !== "failed") {
    // ready/cancelled: the result stands. Anything else is still running, and retrying a
    // running job would start a second compile of the same documents.
    return NextResponse.json({
      code: isTerminalCompileState(failed.state) ? "COMPILE_JOB_ALREADY_SETTLED" : "COMPILE_JOB_NOT_FAILED",
      state: failed.state,
    }, { status: 409, headers: HEADERS });
  }
  if (!failed.errorCode || !isRetryableCompileFailure(failed.errorCode)) {
    return NextResponse.json({
      code: "COMPILE_JOB_NOT_RETRYABLE",
      state: "failed",
      errorCode: failed.errorCode,
    }, { status: 409, headers: HEADERS });
  }
  if (failed.corpusId !== null || failed.compilationMode === "global_collection") {
    return NextResponse.json({
      code: "COMPILE_JOB_NOT_RETRYABLE",
      state: "failed",
      errorCode: failed.errorCode,
    }, { status: 409, headers: HEADERS });
  }

  const blockedIds = new Set(failed.blocked.map((entry) => entry.documentId));
  const documentIds = failed.errorCode === "BLOCKED_DECISION_EXPIRED"
    ? failed.documentIds.filter((id) => !blockedIds.has(id))
    : failed.documentIds;
  if (documentIds.length === 0) {
    return NextResponse.json({
      code: "COMPILE_JOB_NOT_RETRYABLE",
      state: "failed",
      errorCode: failed.errorCode,
    }, { status: 409, headers: HEADERS });
  }

  // A rerun is a new compile: what held at the first submission may not hold now (trial spent, source revoked).
  const admission = await admitCompile({
    workspaceKey: auth.principal.workspaceKey, userId: auth.principal.userId, documentIds,
    trial: auth.principal.accessSource === "trial", rerunOfJobId: jobId,
  });
  if (!admission.ok) return NextResponse.json({ code: admission.code }, { status: admission.status, headers: HEADERS });

  const enqueued = await enqueueCompileJob({
    workspaceKey: auth.principal.workspaceKey,
    createdByUserId: auth.principal.userId,
    authorizationRevision: auth.principal.authorizationRevision,
    connectorViewerEnabled: googleDriveViewerLinkEnabled(),
    documentIds,
    rerunOfJobId: jobId,
  });
  if (!enqueued.ok) {
    const status = enqueued.code === "COMPILE_JOB_SCOPE_INVALID" ? 400
      : enqueued.code === "COMPILE_JOB_SLOT_CONFLICT" ? 409
      : enqueued.code === "COMPILE_JOB_WORKSPACE_LIMIT_REACHED" ? 429
      : 503;
    return NextResponse.json({ code: enqueued.code }, { status, headers: HEADERS });
  }

  const job = await readCompileJob(auth.principal.workspaceKey, enqueued.value.jobId);
  return NextResponse.json({
    code: "OK",
    retriedFrom: jobId,
    created: enqueued.value.created,
    documentIds,
    job: job.ok ? job.value : null,
  }, { status: 202, headers: HEADERS });
}
