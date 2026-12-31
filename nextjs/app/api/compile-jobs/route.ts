import { NextResponse } from "next/server";
import { admitCompile } from "@/lib/compile-admission";
import { COMPILE_MAX_DOCUMENTS } from "@/lib/compile-limits";
import {
  enqueueCompileJob,
  enqueueCorpusCompile,
  listWorkspaceCompileJobs,
  type CompileJobFailure,
} from "@/lib/compile-job-store";
import { CORPUS_MAX_DOCUMENTS, judgeCorpusSet, needsCorpusCompile } from "@/lib/corpus-batching";
import { authorizeFoundationRequest } from "@/lib/developer-auth";
import { googleDriveViewerLinkEnabled } from "@/lib/connector-oauth";
import { readBoundedJson } from "@/lib/enterprise-http";
import { recordServerFunnel } from "@/lib/funnel-events";
import { DOCUMENT_ID_PATTERN } from "@/lib/immutable-keys";
import { filterMemberReadableDocumentIds, readsEverything } from "@/lib/member-source-scope";
import { resolveCorpusParts } from "@/lib/v2-corpus-reduce-parts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// With TAVONEL_CORPUS_REDUCE on, a corpus submission reads each document's OCR result (PART_MEASURE_BUDGET_MS).
export const maxDuration = 60;

const HEADERS = { "Cache-Control": "no-store" };

function enqueueFailureStatus(code: CompileJobFailure) {
  if (code === "COMPILE_JOB_SCOPE_INVALID") return 400;
  if (code === "COMPILE_JOB_SLOT_CONFLICT") return 409;
  // 429, not 402: the workspace is not out of money, it is using its whole share of the worker
  // pool. The difference matters to a client library, which should back off rather than ask a
  // person for a card.
  if (code === "COMPILE_JOB_WORKSPACE_LIMIT_REACHED") return 429;
  return 503;
}

export async function POST(request: Request) {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(contentLength) || contentLength > 4_096) {
    return NextResponse.json({ code: "METADATA_ONLY_ENDPOINT" }, { status: 415, headers: HEADERS });
  }
  const auth = await authorizeFoundationRequest(request, "collections:compile", "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: HEADERS });
  const parsed = await readBoundedJson(request, 4_096);
  if (!parsed.ok) return NextResponse.json(
    { code: parsed.code === "REQUEST_TOO_LARGE" ? "METADATA_ONLY_ENDPOINT" : "INVALID_JSON" },
    { status: parsed.code === "REQUEST_TOO_LARGE" ? 415 : 400, headers: HEADERS },
  );
  const body = parsed.value as { documentIds?: unknown };
  if (!Array.isArray(body.documentIds)) {
    return NextResponse.json({ code: "DOCUMENT_IDS_REQUIRED" }, { status: 400, headers: HEADERS });
  }
  const documentIds = [...new Set(body.documentIds.filter((item): item is string => typeof item === "string"))];
  if (documentIds.some((id) => !DOCUMENT_ID_PATTERN.test(id))) {
    return NextResponse.json({ code: "DOCUMENT_SET_UNQUALIFIED" }, { status: 400, headers: HEADERS });
  }

  const verdict = judgeCorpusSet(documentIds.length);
  if (!verdict.ok) {
    return NextResponse.json(
      {
        code: verdict.code,
        message: verdict.message,
        maximumDocuments: CORPUS_MAX_DOCUMENTS,
        documentsPerCompile: COMPILE_MAX_DOCUMENTS,
      },
      { status: 400, headers: HEADERS },
    );
  }

  const admission = await admitCompile({
    workspaceKey: auth.principal.workspaceKey, userId: auth.principal.userId, documentIds,
    trial: auth.principal.accessSource === "trial",
  });
  if (!admission.ok) {
    // JSON drops `documentIds` and `message` when the refusal has none.
    return NextResponse.json(
      { code: admission.code, documentIds: admission.documentIds, message: admission.message },
      { status: admission.status, headers: HEADERS },
    );
  }
  // The processing actor is the authenticated requester, and the membership epoch is durable.
  // The enqueue RPC also captures connector binding and ACL evidence transactionally; this
  // preflight is only an early rejection and is never the worker's authority.

  if (needsCorpusCompile(documentIds.length)) {
    // `null` unless TAVONEL_CORPUS_REDUCE is on: then the parts are the planner's shards, so each compiles once.
    const partition = await resolveCorpusParts(auth.principal.workspaceKey, documentIds);
    if (!partition.ok) {
      return NextResponse.json({ code: partition.code }, { status: enqueueFailureStatus(partition.code), headers: HEADERS });
    }
    const corpus = await enqueueCorpusCompile({
      workspaceKey: auth.principal.workspaceKey,
      createdByUserId: auth.principal.userId,
      authorizationRevision: auth.principal.authorizationRevision,
      connectorViewerEnabled: googleDriveViewerLinkEnabled(),
      documentIds,
      ...(partition.value ? { parts: partition.value } : {}),
    });
    if (!corpus.ok) {
      const status = enqueueFailureStatus(corpus.code);
      return NextResponse.json({ code: corpus.code }, { status, headers: HEADERS });
    }
    /*
      §15.2: the server accepting and enqueueing the work, which is what `compile_started`
      means here. `workspace_compile_started` is the button; this is the job.

      Only when a part was actually enqueued. `enqueueCompileJob` returns `created: false` for a
      retry of the same document set -- the idempotency the capacity check above is handed the
      same key to preserve -- so a redelivered POST (client timeout, double submit, at-least-once
      redelivery) starts nothing a second time, and a second `compile_started` for it would
      inflate the numerator of `starts_without_candidate_or_approval` in the direction that
      looks like a product failure.
    */
    if (corpus.value.parts.some((part) => part.created)) {
      recordServerFunnel("compile_started", {
        mode: "corpus",
        plan: auth.principal.accessSource ?? "unknown",
        sources: String(documentIds.length),
      });
    }
    return NextResponse.json({
      code: "COMPILE_CORPUS_ACCEPTED",
      corpusId: corpus.value.corpusId,
      batchCount: corpus.value.batchCount,
      partsEnqueued: corpus.value.parts.length,
      incompleteReason: corpus.value.incompleteReason,
      parts: corpus.value.parts,
      documentsTotal: documentIds.length,
      documentsPerCompile: COMPILE_MAX_DOCUMENTS,
    }, {
      status: 202,
      headers: { ...HEADERS, Location: `/api/compile-jobs/corpus/${corpus.value.corpusId}` },
    });
  }

  const enqueued = await enqueueCompileJob({
    workspaceKey: auth.principal.workspaceKey,
    createdByUserId: auth.principal.userId,
    authorizationRevision: auth.principal.authorizationRevision,
    connectorViewerEnabled: googleDriveViewerLinkEnabled(),
    documentIds,
  });
  if (!enqueued.ok) {
    const status = enqueueFailureStatus(enqueued.code);
    return NextResponse.json({ code: enqueued.code }, { status, headers: HEADERS });
  }
  // Same rule on the single-job path: `created: false` is the already-enqueued job coming back.
  if (enqueued.value.created) {
    recordServerFunnel("compile_started", {
      mode: "durable",
      plan: auth.principal.accessSource ?? "unknown",
      sources: String(documentIds.length),
    });
  }

  return NextResponse.json({
    code: "COMPILE_JOB_ACCEPTED",
    jobId: enqueued.value.jobId,
    state: enqueued.value.state,
    documentsTotal: documentIds.length,
  }, {
    status: 202,
    headers: { ...HEADERS, Location: `/api/compile-jobs/${enqueued.value.jobId}` },
  });
}

const LIST_DEFAULT = 10;
const LIST_MAX = 50;

/*
  The workspace's recent compiles, so a returning tab can pick a run back up.

  A member sees only the jobs whose every source is in their scope, as GET /api/compile-jobs/[jobId] answers one
  (WO-C-T3): a job carries its document ids. Their page is filtered from the newest LIST_MAX jobs.
*/
export async function GET(request: Request) {
  const auth = await authorizeFoundationRequest(request, "collections:read", "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: HEADERS });
  const asked = Number(new URL(request.url).searchParams.get("limit"));
  const limit = Number.isInteger(asked) && asked >= 1 && asked <= LIST_MAX ? asked : LIST_DEFAULT;
  const all = readsEverything(auth.principal);
  const jobs = await listWorkspaceCompileJobs(auth.principal.workspaceKey, all ? limit : LIST_MAX);
  if (!jobs.ok) return NextResponse.json({ code: jobs.code }, { status: 503, headers: HEADERS });
  if (all) return NextResponse.json({ code: "OK", jobs: jobs.value }, { headers: HEADERS });
  const scope = await filterMemberReadableDocumentIds(auth.principal, [...new Set(jobs.value.flatMap((job) => job.documentIds))]);
  if (!scope.ok) return NextResponse.json({ code: scope.code }, { status: 503, headers: HEADERS });
  // A job that names no source has nothing to establish a member's right to it, so it is not listed.
  const readable = jobs.value.filter((job) => job.documentIds.length > 0 && job.documentIds.every((id) => scope.documentIds.has(id)));
  return NextResponse.json({ code: "OK", jobs: readable.slice(0, limit) }, { headers: HEADERS });
}
