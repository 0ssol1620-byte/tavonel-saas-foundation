import { createHash } from "node:crypto";
import {
  scopeDigestOf, approvalTokenHash, type ApprovalBinding,
} from "./compile-job-approval";
import { createJobAuthority, type AuthorityPort, type JobEnvelope, type JobStorePort, type LedgerPort } from "./compile-job-v35";
import type { TombstoneKind } from "./compile-job-ledger-sql";
import { envelope, type WorkflowEnvelope, type WorkflowPrincipal } from "./workflow-mcp";
import type { WorkflowJobPort } from "./workflow-mcp-jobs";
import { approvalRevocationRef } from "./workflow-mcp-durable";

/*
  W35-03b (R5/R8): request_compile, get_job_status and request_cancel over W35-08's job authority and W35-08b's SQL ledger.

  The approval is the trusted screen's (`workflow-mcp-approval.ts`), stored in the ledger. Here it is only SPENT, and spending it and
  creating the job are one transaction in the ledger (`createJobFromApprovedPlan`): there is no reserve / enqueue / commit window
  for a crash to fall into, and nothing frees an approval by time. A retry after any failure, with the same idempotency key or another,
  lands on the first outcome (the logical job is keyed by what was approved, not by the call).

  The cost cap binds in the controller: the quote is the only amount a job may be accepted for, it must not exceed the cap the person
  approved (refused before anything is enqueued), the reservation is written once, and every billable unit the worker runs is checked
  against min(accepted, cap) inside the transaction that opens it (beginUnit / completeUnit).

  What the approval record carries beyond W35-08's binding fields (bound by the binding digest, so immutable): `documentIds` (the
  approved scope), `quoteId`, `purposeDigest`. The model supplies only plan_digest, quote_id, the receipt and a key; everything else
  here comes from the server's own records and the verified principal.
*/

export type ApprovedBinding = ApprovalBinding & Readonly<{ documentIds: readonly string[]; quoteId: string; purposeDigest: string }>;

export const RECEIPT_PREFIX = "wfapr_";
const TOKEN_PREFIX = "apv_";
/** The model-facing receipt id <-> the ledger's approval token. The receipt is the token with another prefix: no second secret. */
export const receiptOfToken = (token: string) => `${RECEIPT_PREFIX}${token.slice(TOKEN_PREFIX.length)}`;
export const tokenOfReceipt = (receipt: string) => `${TOKEN_PREFIX}${receipt.slice(RECEIPT_PREFIX.length)}`;

/** The MCP idempotency key -> the ledger's client key (16-128 of [A-Za-z0-9_-]); scoped by person so a key is never shared. */
export const clientKeyOf = (principal: WorkflowPrincipal, key: string): string =>
  createHash("sha256").update(`workflow-compile\n${principal.workspaceKey}\n${principal.userId}\n${key}`).digest("hex");

/** One principal's authority port: the epoch is the one just verified live, source access is the same preflight the compile route runs. */
export function principalAuthority(principal: WorkflowPrincipal, jobs: Pick<WorkflowJobPort, "checkSources">): AuthorityPort {
  return {
    policyEpoch: async (workspaceKey) => (workspaceKey === principal.workspaceKey ? principal.authorizationRevision : null),
    sourceAccess: async (ctx) => {
      if (ctx.workspaceKey !== principal.workspaceKey || ctx.actor !== principal.userId) return "deny";
      const checked = await jobs.checkSources(principal, ctx.documentIds);
      return checked.ok ? "allow" : checked.retryable ? "unavailable" : "deny";
    },
  };
}

export type DurableCompileDeps = {
  ledger: LedgerPort;
  tombstones: { isRevoked(kind: TombstoneKind, refHash: string): Promise<boolean> };
  store: JobStorePort;
  jobs: Pick<WorkflowJobPort, "checkSources">;
  now: () => number;
  connectorViewerEnabled: () => boolean;
};
export type CompileRequest = { approvalReceiptId: string; planDigest: string; quoteId: string; idempotencyKey: string };
export type DurableCompilePort = {
  create(principal: WorkflowPrincipal, input: CompileRequest): Promise<WorkflowEnvelope>;
  read(principal: WorkflowPrincipal, jobId: string): Promise<{ ok: true; job: JobEnvelope } | { ok: false; envelope: WorkflowEnvelope }>;
  cancel(principal: WorkflowPrincipal, jobId: string): Promise<WorkflowEnvelope>;
};

const REFUSAL_CODES: Record<string, string> = {
  APPROVAL_UNKNOWN: "APPROVAL_INVALID",
  APPROVAL_ACTOR_MISMATCH: "APPROVAL_INVALID",
  APPROVAL_ALREADY_CONSUMED: "APPROVAL_CONSUMED",
  IDEMPOTENCY_CONFLICT: "IDEMPOTENCY_KEY_REUSED",
};

export function createDurableCompile(deps: DurableCompileDeps): DurableCompilePort {
  const authorityFor = (principal: WorkflowPrincipal) =>
    createJobAuthority({ ledger: deps.ledger, store: deps.store, authority: principalAuthority(principal, deps.jobs), now: deps.now });

  /** The approval row the ledger holds for this receipt, or null (also null for another person's or another workspace's: no oracle). */
  async function approvalFor(principal: WorkflowPrincipal, tokenHash: string): Promise<ApprovedBinding | null> {
    const record = await deps.ledger.transact((s) => s.approvals[tokenHash]);
    const binding = record?.binding as Partial<ApprovedBinding> | undefined;
    if (!binding || binding.workspaceKey !== principal.workspaceKey || binding.actor !== principal.userId
      || !Array.isArray(binding.documentIds) || typeof binding.quoteId !== "string") return null;
    return binding as ApprovedBinding;
  }

  return {
    async create(principal, input) {
      const epoch = principal.authorizationRevision;
      const refuse = (code: string, state: "refused" | "conflict" = "refused") => envelope(epoch, { state, code });
      const token = tokenOfReceipt(input.approvalReceiptId);
      const tokenHash = approvalTokenHash(token);
      // A person who withdrew the approval before it was used: refused before anything is read or written.
      if (await deps.tombstones.isRevoked("approval_token", approvalRevocationRef(tokenHash))) return refuse("APPROVAL_REVOKED");
      const approved = await approvalFor(principal, tokenHash);
      if (!approved) return refuse("APPROVAL_INVALID");
      // What the model said must be what the person approved; a mismatch spends nothing.
      if (input.planDigest !== approved.planDigest || input.quoteId !== approved.quoteId) return refuse("APPROVAL_BINDING_MISMATCH");
      // Rebuilt from the call's own facts (plan digest, quote, workspace, person) and the server's record of what was approved. The
      // controller's verifyApprovalUse compares each field against the stored approval; the policy epoch is the approved one here and
      // the CURRENT epoch is passed separately (the authority port), so a permissions change reads POLICY_EPOCH_CHANGED, not a mismatch.
      const presented: ApprovedBinding = {
        schema: approved.schema, planDigest: input.planDigest, quotedUnits: approved.quotedUnits, costCapUnits: approved.costCapUnits,
        destination: approved.destination, workspaceKey: principal.workspaceKey, scopeDigest: scopeDigestOf(principal.workspaceKey, approved.documentIds),
        policyEpoch: approved.policyEpoch, actor: principal.userId, expiresAtMs: approved.expiresAtMs,
        documentIds: approved.documentIds, quoteId: input.quoteId, purposeDigest: approved.purposeDigest,
      };
      const result = await authorityFor(principal).createJobFromApprovedPlan({
        principal: principal.userId, clientKey: clientKeyOf(principal, input.idempotencyKey), approvalToken: token, presented,
        documentIds: [...approved.documentIds], acceptedUnits: approved.quotedUnits, authorizationRevision: epoch, connectorViewerEnabled: deps.connectorViewerEnabled(),
      });
      if (result.code === "OK" && result.job_id) {
        return envelope(epoch, {
          state: "accepted", code: "COMPILE_ACCEPTED", job_id: result.job_id,
          data: {
            job_state: result.state, approved_cost_cap_units: approved.costCapUnits, accepted_units: approved.quotedUnits, source_count: approved.documentIds.length,
            charge: result.charge,
          },
        });
      }
      const code = REFUSAL_CODES[result.code] ?? result.code;
      if (result.retryable) return envelope(epoch, { state: "unavailable", code, retryable: true, ...(result.job_id ? { job_id: result.job_id } : {}) });
      return envelope(epoch, { state: code === "IDEMPOTENCY_KEY_REUSED" ? "conflict" : "refused", code, ...(result.job_id ? { job_id: result.job_id } : {}) });
    },

    async read(principal, jobId) {
      const epoch = principal.authorizationRevision;
      const view = await authorityFor(principal).readJobStatus({ principal: principal.userId, jobId });
      // A job somebody else started is the same answer as a job that does not exist.
      if (view.code === "JOB_NOT_FOUND") return { ok: false, envelope: envelope(epoch, { state: "refused", code: "JOB_NOT_FOUND" }) };
      if (view.retryable) return { ok: false, envelope: envelope(epoch, { state: "unavailable", code: view.code, retryable: true }) };
      return { ok: true, job: view };
    },

    async cancel(principal, jobId) {
      const epoch = principal.authorizationRevision;
      const done = await authorityFor(principal).cancelJob({ principal: principal.userId, jobId });
      if (done.code === "JOB_NOT_FOUND") return envelope(epoch, { state: "refused", code: "JOB_NOT_FOUND" });
      if (done.retryable) return envelope(epoch, { state: "unavailable", code: done.code, retryable: true });
      // Only a job the ledger now shows as cancelled is a cancellation. Anything else (already settled, finished outside the ledger) is left alone.
      if (done.state !== "CANCELLED" || done.code !== "OK") return envelope(epoch, { state: "conflict", code: "COMPILE_JOB_ALREADY_SETTLED" });
      return envelope(epoch, {
        state: "accepted", code: "CANCEL_ACCEPTED", job_id: jobId,
        data: { job_state: done.state, settlement_status: done.charge.settlement, charge: done.charge },
      });
    },
  };
}
