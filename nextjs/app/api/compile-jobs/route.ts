import { NextResponse } from "next/server";
import { COMPILE_MAX_DOCUMENTS } from "@/lib/compile-limits";
import {
  compileIdempotencyKey,
  enqueueCompileJob,
  enqueueCorpusCompile,
  listWorkspaceCompileJobs,
  type CompileJobFailure,
} from "@/lib/compile-job-store";
import { CORPUS_MAX_DOCUMENTS, judgeCorpusSet, needsCorpusCompile } from "@/lib/corpus-batching";
import { authorizeFoundationRequest } from "@/lib/developer-auth";
import { checkConnectorSourceAccessForViewer } from "@/lib/connector-source-access";
import { googleDriveViewerLinkEnabled } from "@/lib/connector-oauth";
import { canAdmitCustomerSource } from "@/lib/customer-data-admission";
import { readCustomerSourceScope } from "@/lib/customer-source-scope";
import { readBoundedJson } from "@/lib/enterprise-http";
import { recordServerFunnel } from "@/lib/funnel-events";
import { DOCUMENT_ID_PATTERN } from "@/lib/immutable-keys";
import { checkTrialCompileCapacity } from "@/lib/self-service-trial";
import { assertFoundationIntakeCompileSet } from "@/lib/compute-reservation";
import { compileLedgerEnforced } from "@/lib/compile-job-run-ledger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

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
  // W35-08c: a job created here is unknown to the job ledger, so it has no cap and no charge. With the ledger enforced the only way
  // to create a compile job is an approved plan (which also covers the agent-MCP executor that dispatches to this route).
  if (compileLedgerEnforced()) {
    return NextResponse.json({ code: "COMPILE_JOB_APPROVED_PLAN_REQUIRED" }, { status: 409, headers: HEADERS });
  }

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

  const intakeSet = await assertFoundationIntakeCompileSet({ workspaceKey: auth.principal.workspaceKey, userId: auth.principal.userId, documentIds });
  if (!intakeSet.ok) return NextResponse.json({ code: intakeSet.code }, { status: intakeSet.status, headers: HEADERS });

  // Do not enqueue work the compiler must later reject for a missing or revoked receipt.
  let sourceScope: "direct_upload" | "connector" = "direct_upload";
  if (process.env.TAVONEL_CUSTOMER_DATA_GATE_VERSION === "v2") {
    const source = await readCustomerSourceScope(auth.principal.workspaceKey, documentIds);
    if (!source.ok) return NextResponse.json({ code: source.code }, { status: 503, headers: HEADERS });
    sourceScope = source.scope;
  }
  if (!await canAdmitCustomerSource(auth.principal.workspaceKey, sourceScope)) {
    return NextResponse.json({ code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE" }, { status: 403, headers: HEADERS });
  }

  // A deleted or suspended source would be refused by the worker anyway, but a queued job for it
  // also holds its deletion inventory open ("not quiescent") until the job is terminal.
  const sourceAccess = await checkConnectorSourceAccessForViewer(
    auth.principal.workspaceKey, documentIds, auth.principal.userId,
  );
  if (!sourceAccess.ok) {
    return NextResponse.json({ code: sourceAccess.code }, {
      status: sourceAccess.code === "CONNECTOR_SOURCE_ACCESS_DENIED" ? 403 : 503, headers: HEADERS,
    });
  }
  // The processing actor is the authenticated requester, and the membership epoch is durable.
  // The enqueue RPC also captures connector binding and ACL evidence transactionally; this
  // preflight is only an early rejection and is never the worker's authority.

  // The evaluation includes one Compiled World. A retry of the exact same document set must
  // remain idempotent rather than becoming "World #2", so the capacity check is given the same
  // identity the enqueue function will use. The free file cap is three, therefore an evaluation
  // never reaches the corpus path below.
  if (auth.principal.accessSource === "trial") {
    const capacity = await checkTrialCompileCapacity(
      auth.principal.workspaceKey,
      auth.principal.userId,
      compileIdempotencyKey(auth.principal.workspaceKey, documentIds),
    );
    if (!capacity.ok) {
      return NextResponse.json({ code: capacity.code }, { status: 503, headers: HEADERS });
    }
    if (!capacity.allowed) {
      // TRIAL_WORLD_LIMIT_REACHED, or TRIAL_COMPILE_ATTEMPTS_EXHAUSTED once its compiles nobody can activate are spent.
      return NextResponse.json({ code: capacity.code }, { status: 402, headers: HEADERS });
    }
  }

  if (needsCorpusCompile(documentIds.length)) {
    const corpus = await enqueueCorpusCompile({
      workspaceKey: auth.principal.workspaceKey,
      createdByUserId: auth.principal.userId,
      authorizationRevision: auth.principal.authorizationRevision,
      connectorViewerEnabled: googleDriveViewerLinkEnabled(),
      documentIds,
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

/** The workspace's recent compiles, so a returning tab can pick a run back up. */
export async function GET(request: Request) {
  const auth = await authorizeFoundationRequest(request, "collections:read", "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: HEADERS });
  const jobs = await listWorkspaceCompileJobs(auth.principal.workspaceKey);
  if (!jobs.ok) return NextResponse.json({ code: jobs.code }, { status: 503, headers: HEADERS });
  return NextResponse.json({ code: "OK", jobs: jobs.value }, { headers: HEADERS });
}
