import { workspaceDocuments } from "./agent-mcp-tools";
import { assertFoundationIntakeCompileSet } from "./compute-reservation";
import { enqueueCompileJob, compileRerunIdempotencyKey, listWorkspaceCompileJobs, type CompileJobFailure } from "./compile-job-store";
import { googleDriveViewerLinkEnabled } from "./connector-oauth";
import { checkConnectorSourceAccessForViewer } from "./connector-source-access";
import { judgeCorpusSet, needsCorpusCompile } from "./corpus-batching";
import { canAdmitCustomerSource } from "./customer-data-admission";
import { readCustomerSourceDeletionStatus, readSourceLegalHoldState } from "./customer-source-lifecycle";
import { readCustomerSourceScope } from "./customer-source-scope";
import { checkTrialCompileCapacity } from "./self-service-trial";
import type { ReprocessDeps } from "./source-reprocess";

/*
  The real readers and the one writer behind lib/source-reprocess.ts. Every one of them already existed: the listing is
  list_documents' own, access is the viewer chokepoint every source route calls, the deletion and hold reads are the lifecycle
  route's, the runs are the workspace's compile jobs, and the pre-spend checks and the enqueue are the Compile button's
  (app/api/compile-jobs/route.ts) in the same order. The only thing added is the key the enqueue is called with.
*/

function enqueueFailureStatus(code: CompileJobFailure) {
  if (code === "COMPILE_JOB_SCOPE_INVALID") return 400;
  if (code === "COMPILE_JOB_SLOT_CONFLICT") return 409;
  // 429, as the Compile button: the workspace is using its whole share of the worker pool, not out of money.
  if (code === "COMPILE_JOB_WORKSPACE_LIMIT_REACHED") return 429;
  return 503;
}

/** The readers and the writer for one request; `stillAuthorized` is that request's own revalidation (the route binds it to the principal). */
export const realReprocessDeps = (stillAuthorized: ReprocessDeps["stillAuthorized"]): ReprocessDeps => ({
  stillAuthorized,
  listDocuments: async (workspaceKey) => {
    const listed = await workspaceDocuments(workspaceKey);
    return listed.ok ? { ok: true, documents: listed.documents } : { ok: false };
  },
  access: async (workspaceKey, documentIds, userId) => {
    const checked = await checkConnectorSourceAccessForViewer(workspaceKey, [...documentIds], userId);
    return checked.ok ? "ok" : checked.code === "CONNECTOR_SOURCE_ACCESS_DENIED" ? "denied" : "unavailable";
  },
  deletion: async (workspaceKey, documentId) => {
    const status = await readCustomerSourceDeletionStatus(workspaceKey, documentId);
    return !status.ok ? "unavailable" : status.status ? "pending" : "none";
  },
  legalHold: readSourceLegalHoldState,
  // ponytail: the newest 50 runs. A source whose last run is older than that reads as "no prior run" and the person uses Compile selected; page it if that bites.
  runs: async (workspaceKey) => {
    const jobs = await listWorkspaceCompileJobs(workspaceKey, 50);
    return jobs.ok ? { ok: true, runs: jobs.value } : { ok: false };
  },
  preflight: async ({ workspaceKey, userId, documentIds, followsJobId, trial }) => {
    const ids = [...documentIds];
    if (!judgeCorpusSet(ids.length).ok || needsCorpusCompile(ids.length)) return { ok: false, code: "SOURCE_REPROCESS_CORPUS_RUN", status: 409 };
    const intake = await assertFoundationIntakeCompileSet({ workspaceKey, userId, documentIds: ids });
    if (!intake.ok) return { ok: false, code: intake.code, status: intake.status };
    let scope: "direct_upload" | "connector" = "direct_upload";
    if (process.env.TAVONEL_CUSTOMER_DATA_GATE_VERSION === "v2") {
      const source = await readCustomerSourceScope(workspaceKey, ids);
      if (!source.ok) return { ok: false, code: source.code, status: 503 };
      scope = source.scope;
    }
    if (!await canAdmitCustomerSource(workspaceKey, scope)) return { ok: false, code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE", status: 403 };
    if (trial) {
      const capacity = await checkTrialCompileCapacity(workspaceKey, userId, compileRerunIdempotencyKey(workspaceKey, ids, followsJobId));
      if (!capacity.ok) return { ok: false, code: capacity.code, status: 503 };
      if (!capacity.allowed) return { ok: false, code: capacity.code, status: 402 };
    }
    return { ok: true };
  },
  enqueue: async ({ workspaceKey, userId, authorizationRevision, documentIds, followsJobId }) => {
    const enqueued = await enqueueCompileJob({
      workspaceKey, createdByUserId: userId, documentIds, rerunOfJobId: followsJobId,
      authorizationRevision, connectorViewerEnabled: googleDriveViewerLinkEnabled(),
    });
    return enqueued.ok ? { ok: true, ...enqueued.value } : { ok: false, code: enqueued.code, status: enqueueFailureStatus(enqueued.code) };
  },
});
