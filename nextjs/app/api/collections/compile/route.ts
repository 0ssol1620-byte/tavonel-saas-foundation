import { NextResponse } from "next/server";
import { runCollectionCompile } from "@/lib/collection-compile-run";
import { COMPILE_MAX_DOCUMENTS, judgeCompileSet } from "@/lib/compile-limits";
import { memberSourcesRefusal } from "@/lib/member-source-scope";
import { authorizeFoundationRequest } from "@/lib/developer-auth";
import { readBoundedJson } from "@/lib/enterprise-http";
import { recordServerFunnel } from "@/lib/funnel-events";
import { DOCUMENT_ID_PATTERN } from "@/lib/immutable-keys";
import { assertFoundationIntakeCompileSet } from "@/lib/compute-reservation";
import { compileLedgerEnforced } from "@/lib/compile-job-run-ledger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/*
  Compile a set of read documents, synchronously.

  This is a paid/owner primitive, not the customer's orchestration. A free evaluation must use
  /api/compile-jobs, where the one-World cap, idempotency and resumable lifecycle are enforced
  before work is enqueued. Keeping this primitive outside the trial also prevents a caller from
  bypassing that cap with repeated synchronous requests.
*/
export async function POST(request: Request) {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(contentLength) || contentLength > 4_096) {
    return NextResponse.json({ code: "METADATA_ONLY_ENDPOINT" }, { status: 415, headers: { "Cache-Control": "no-store" } });
  }
  const auth = await authorizeFoundationRequest(request, "collections:compile", "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: { "Cache-Control": "no-store" } });
  if (auth.principal.accessSource === "trial") {
    return NextResponse.json({ code: "TRIAL_DURABLE_COMPILE_REQUIRED" }, { status: 402, headers: { "Cache-Control": "no-store" } });
  }
  // W35-08c: a compile without a job has no unit, no cap and no charge. With the job ledger enforced it is refused; use /api/compile-jobs.
  if (compileLedgerEnforced()) {
    return NextResponse.json({ code: "COMPILE_JOB_REQUIRED" }, { status: 409, headers: { "Cache-Control": "no-store" } });
  }

  const parsed = await readBoundedJson(request, 4_096);
  if (!parsed.ok) return NextResponse.json(
    { code: parsed.code === "REQUEST_TOO_LARGE" ? "METADATA_ONLY_ENDPOINT" : "INVALID_JSON" },
    { status: parsed.code === "REQUEST_TOO_LARGE" ? 415 : 400, headers: { "Cache-Control": "no-store" } },
  );
  const body = parsed.value as { documentIds?: unknown };
  if (!Array.isArray(body.documentIds)) {
    return NextResponse.json({ code: "DOCUMENT_IDS_REQUIRED" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const documentIds = [...new Set(body.documentIds.filter((item): item is string => typeof item === "string"))];
  if (documentIds.some((id) => !DOCUMENT_ID_PATTERN.test(id))) {
    return NextResponse.json({ code: "DOCUMENT_SET_UNQUALIFIED" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const verdict = judgeCompileSet(documentIds.length);
  if (!verdict.ok) {
    return NextResponse.json(
      { code: verdict.code, message: verdict.message, maximumDocuments: COMPILE_MAX_DOCUMENTS },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  // A member compiles only sources in their scope (WO-C-T3, TC-D7).
  const scopeRefusal = await memberSourcesRefusal(auth.principal, documentIds);
  if (scopeRefusal) return NextResponse.json({ code: scopeRefusal.code }, { status: scopeRefusal.status, headers: { "Cache-Control": "no-store" } });

  /*
    The synchronous primitive both starts the compile and finishes it, so it fires both events
    -- `compile_started` before the work, because a run that dies is still a run that started,
    and `candidate_ready` only on a package that exists. `review_required` is a candidate too:
    it is the state that asks for a person, not a failed compile.
  */
  const intakeSet = await assertFoundationIntakeCompileSet({ workspaceKey: auth.principal.workspaceKey, userId: auth.principal.userId, documentIds });
  if (!intakeSet.ok) return NextResponse.json({ code: intakeSet.code }, { status: intakeSet.status, headers: { "Cache-Control": "no-store" } });

  recordServerFunnel("compile_started", {
    mode: "sync",
    plan: auth.principal.accessSource ?? "unknown",
    sources: String(documentIds.length),
  });
  const run = await runCollectionCompile(auth.principal.workspaceKey, documentIds, undefined, undefined, {
    userId: auth.principal.userId, provenance: "authenticated_request",
    authorizationRevision: auth.principal.authorizationRevision,
  });
  if (!run.ok) {
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (run.retryAfterSeconds) headers["Retry-After"] = String(run.retryAfterSeconds);
    return NextResponse.json({ code: run.code, ...run.payload }, { status: run.status, headers });
  }
  recordServerFunnel("candidate_ready", { mode: "sync", status: run.payload.coreExecution.status });
  return NextResponse.json(run.payload, { headers: { "Cache-Control": "no-store" } });
}
