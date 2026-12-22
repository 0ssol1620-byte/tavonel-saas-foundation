import {
  advanceCompileJob, enqueueCompileJob, isTerminalCompileState, readCompileJob, readCompileJobEvents, type CompileJob,
} from "./compile-job-store";
import { assertFoundationIntakeCompileSet } from "./compute-reservation";
import { googleDriveViewerLinkEnabled } from "./connector-oauth";
import { checkConnectorSourceAccessForViewer } from "./connector-source-access";
import { judgeCorpusSet } from "./corpus-batching";
import { canAdmitCustomerSource } from "./customer-data-admission";
import { readCustomerSourceScope } from "./customer-source-scope";
import type { WorkflowPrincipal } from "./workflow-mcp";

/*
  W35-03 -> the existing durable job store, through one narrow port. This module calls the interfaces
  W35-08 owns (lib/compile-job-store.ts) and edits none of them; any change it needs is recorded as a
  request in the W35-03 receipt. It is the same preflight the compile route (/api/compile-jobs) runs,
  so a request through MCP can never admit what the route would refuse:

    sources  : assertFoundationIntakeCompileSet, customer data gate (v2 scope), canAdmitCustomerSource,
               checkConnectorSourceAccessForViewer
    enqueue  : enqueueCompileJob (idempotent by document set; the epoch is the principal's, not an argument)
    cancel   : advanceCompileJob(cancelled), exactly the cancel route's rule (settled jobs are left alone)

  A job view carries counts and reason codes only: never document ids, titles, paths or raw events.
*/

export type JobFailure = { ok: false; code: string; retryable: boolean };
export type JobView = {
  jobId: string;
  createdByUserId: string | null;
  state: string;
  documentsTotal: number;
  documentsReady: number;
  blocked: Array<{ kind: "input" | "security"; reason: string }>;
  errorCode: string | null;
  updatedAt: string;
};
export type EventView = { sequence: number; state: string; documentsReady: number; occurredAt: string };

export type WorkflowJobPort = {
  checkSources(principal: WorkflowPrincipal, documentIds: readonly string[]): Promise<{ ok: true } | JobFailure>;
  enqueue(principal: WorkflowPrincipal, documentIds: readonly string[]): Promise<{ ok: true; jobId: string; state: string; created: boolean } | JobFailure>;
  read(principal: WorkflowPrincipal, jobId: string): Promise<{ ok: true; job: JobView } | JobFailure>;
  events(principal: WorkflowPrincipal, jobId: string, afterSequence: number): Promise<{ ok: true; events: EventView[] } | JobFailure>;
  cancel(principal: WorkflowPrincipal, jobId: string): Promise<{ ok: true; state: string; cancelled: boolean } | JobFailure>;
};

const RETRYABLE = /UNAVAILABLE|_STORE_|WORKSPACE_LIMIT_REACHED|NOT_CONFIGURED|READ_FAILED|WRITE_FAILED/;
const failure = (code: string, retryable = RETRYABLE.test(code)): JobFailure => ({ ok: false, code, retryable });
const view = (job: CompileJob): JobView => ({
  jobId: job.jobId, createdByUserId: job.createdByUserId, state: job.state, documentsTotal: job.documentsTotal, documentsReady: job.documentsReady,
  blocked: job.blocked.map(({ kind, reason }) => ({ kind, reason })), errorCode: job.errorCode, updatedAt: job.updatedAt,
});

export function createCompileJobPort(options: { env?: Readonly<Record<string, string | undefined>> } = {}): WorkflowJobPort {
  const env = options.env ?? process.env;

  async function checkSources(principal: WorkflowPrincipal, documentIds: readonly string[]): Promise<{ ok: true } | JobFailure> {
    try {
      const verdict = judgeCorpusSet(documentIds.length);
      if (!verdict.ok) return failure(verdict.code, false);
      const intake = await assertFoundationIntakeCompileSet({ workspaceKey: principal.workspaceKey, userId: principal.userId, documentIds: [...documentIds] });
      if (!intake.ok) return failure(intake.code, intake.status >= 500);
      let scope: "direct_upload" | "connector" = "direct_upload";
      if (env.TAVONEL_CUSTOMER_DATA_GATE_VERSION === "v2") {
        const found = await readCustomerSourceScope(principal.workspaceKey, documentIds);
        if (!found.ok) return failure(found.code, true);
        scope = found.scope;
      }
      if (!await canAdmitCustomerSource(principal.workspaceKey, scope)) return failure("CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE", false);
      const access = await checkConnectorSourceAccessForViewer(principal.workspaceKey, [...documentIds], principal.userId);
      if (!access.ok) return failure(access.code, access.code === "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE");
      return { ok: true };
    } catch {
      return failure("WORKFLOW_SOURCE_CHECK_FAILED", true);
    }
  }

  return {
    checkSources,

    async enqueue(principal, documentIds) {
      // Checked again at request time: the plan may be an hour old and a source may have been revoked since.
      const checked = await checkSources(principal, documentIds);
      if (!checked.ok) return checked;
      try {
        const enqueued = await enqueueCompileJob({
          workspaceKey: principal.workspaceKey, createdByUserId: principal.userId, authorizationRevision: principal.authorizationRevision,
          connectorViewerEnabled: googleDriveViewerLinkEnabled(), documentIds: [...documentIds],
        });
        if (!enqueued.ok) return failure(enqueued.code);
        return { ok: true, jobId: enqueued.value.jobId, state: enqueued.value.state, created: enqueued.value.created };
      } catch {
        return failure("COMPILE_JOB_STORE_WRITE_FAILED", true);
      }
    },

    async read(principal, jobId) {
      try {
        const found = await readCompileJob(principal.workspaceKey, jobId);
        return found.ok ? { ok: true, job: view(found.value) } : failure(found.code);
      } catch {
        return failure("COMPILE_JOB_STORE_READ_FAILED", true);
      }
    },

    async events(principal, jobId, afterSequence) {
      try {
        const found = await readCompileJobEvents(principal.workspaceKey, jobId, afterSequence, 50);
        if (!found.ok) return failure(found.code);
        return { ok: true, events: found.value.map((event) => ({ sequence: event.sequence, state: event.state, documentsReady: event.documentsReady, occurredAt: event.occurredAt })) };
      } catch {
        return failure("COMPILE_JOB_STORE_READ_FAILED", true);
      }
    },

    async cancel(principal, jobId) {
      try {
        const found = await readCompileJob(principal.workspaceKey, jobId);
        if (!found.ok) return failure(found.code);
        if (found.value.state === "cancelled") return { ok: true, state: "cancelled", cancelled: true };
        if (isTerminalCompileState(found.value.state)) return failure("COMPILE_JOB_ALREADY_SETTLED", false);
        const advanced = await advanceCompileJob({ workspaceKey: principal.workspaceKey, jobId, state: "cancelled" });
        if (!advanced.ok) return failure(advanced.code);
        // The database refuses to move a settled job, so a cancel that raced a finish reports the settled state.
        return advanced.value.state === "cancelled" ? { ok: true, state: "cancelled", cancelled: true } : failure("COMPILE_JOB_ALREADY_SETTLED", false);
      } catch {
        return failure("COMPILE_JOB_STORE_WRITE_FAILED", true);
      }
    },
  };
}
