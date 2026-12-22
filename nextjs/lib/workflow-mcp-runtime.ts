import { requireFoundationSession } from "./developer-auth";
import { remoteMcpSealingKey } from "./remote-mcp";
import { authorizeFoundationSessionProduct } from "./self-service-trial";
import { getWorkspaceMembership } from "./workspace-membership";
import { createCompileJobPort } from "./workflow-mcp-jobs";
import type { WorkflowAuthDeps } from "./workflow-mcp-oauth";
import type { ApprovalConsumer, IdempotencyStore } from "./workflow-mcp-store";
import type { WorkflowMcpDeps } from "./workflow-mcp-tools";

/*
  W35-03 wiring. Everything the workflow route needs, in one place, so the route file exports only the
  HTTP handlers Next.js allows.

  FAIL CLOSED: the durable state (approval consume-once, idempotency, code ledger, revocations) has no
  production adapter in W35-03, because the existing job store has no table for it and migrations are
  outside this work order. Until `configureWorkflowMcpState` is called with a durable adapter, the
  runtime is `unavailable` and the route answers 503 WORKFLOW_STATE_STORE_NOT_CONFIGURED. The route is
  also OFF by default (TAVONEL_WORKFLOW_MCP_ENABLED), so nothing is reachable until both are done on
  purpose. An in-memory store is NOT wired here: it would let an approval be spent once per server
  instance, which is not one use.
*/

export type WorkflowMcpState = {
  approvals: ApprovalConsumer;
  idempotency: IdempotencyStore;
  revocations: WorkflowAuthDeps["revocations"];
  codes: WorkflowAuthDeps["codes"];
};
export type WorkflowMcpRuntime = { key: Buffer; auth: WorkflowAuthDeps; tools: WorkflowMcpDeps } | { unavailable: string };

let configured: WorkflowMcpState | null = null;
let override: WorkflowMcpRuntime | null = null;

/** For the durable adapter's module (a follow-up work order). Not called anywhere in W35-03. */
export function configureWorkflowMcpState(state: WorkflowMcpState | null): void {
  configured = state;
}
export function setWorkflowMcpRuntimeForTests(runtime: WorkflowMcpRuntime | null): void {
  override = runtime;
}

/** The consent step's session, the token step's product check and the per-call membership read: the app's own, unchanged. */
export function liveIdentityDeps(): Pick<WorkflowAuthDeps, "session" | "product" | "directory"> {
  return {
    session: async (request) => {
      const auth = await requireFoundationSession(request, "observer");
      if (!auth.ok) return { ok: false, code: auth.code, status: auth.status };
      const { principal } = auth;
      return {
        ok: true,
        principal: {
          userId: principal.userId, workspaceKey: principal.workspaceKey, workspaceRole: principal.workspaceRole,
          authorizationRevision: principal.authorizationRevision, accessSource: principal.accessSource,
        },
      };
    },
    product: async (workspaceKey, userId) => {
      const product = await authorizeFoundationSessionProduct(workspaceKey, userId, "observer");
      return product.ok ? { ok: true, source: product.access.source } : { ok: false, status: product.status, code: product.code };
    },
    directory: {
      current: async (workspaceKey, userId) => {
        const found = await getWorkspaceMembership(workspaceKey, userId);
        if (!found.ok) return { ok: false };
        const member = found.membership;
        if (!member) return { ok: true, active: false, role: "member", authorizationRevision: -1 };
        return { ok: true, active: member.state === "active", role: member.role as "owner" | "admin" | "member", authorizationRevision: member.authorizationRevision };
      },
    },
  };
}

export function getWorkflowMcpRuntime(): WorkflowMcpRuntime {
  if (override) return override;
  const key = remoteMcpSealingKey();
  if (!key) return { unavailable: "WORKFLOW_SIGNING_KEY_NOT_CONFIGURED" };
  if (!configured) return { unavailable: "WORKFLOW_STATE_STORE_NOT_CONFIGURED" };
  const now = () => Date.now();
  const auth: WorkflowAuthDeps = { now, ...liveIdentityDeps(), revocations: configured.revocations, codes: configured.codes };
  return { key, auth, tools: { key, now, jobs: createCompileJobPort(), approvals: configured.approvals, idempotency: configured.idempotency } };
}

/** What the issuer's authorize and token routes pass to lib/workflow-mcp-oauth.ts (requests R1, R2); null while the runtime is unavailable. */
export function workflowAuthDeps(): WorkflowAuthDeps | null {
  const runtime = getWorkflowMcpRuntime();
  return "unavailable" in runtime ? null : runtime.auth;
}
