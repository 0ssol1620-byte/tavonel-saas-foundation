import { createHmac } from "node:crypto";
import { defaultJobStorePort, type JobStorePort } from "./compile-job-v35";
import { googleDriveViewerLinkEnabled } from "./connector-oauth";
import { requireFoundationSession } from "./developer-auth";
import { remoteMcpSealingKey } from "./remote-mcp";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";
import { authorizeFoundationSessionProduct } from "./self-service-trial";
import { getWorkspaceMembership } from "./workspace-membership";
import { createApprovalService, type ApprovalService } from "./workflow-mcp-approval";
import { createDefaultPolicyEpochReader } from "./compile-job-ledger-production";
import type { PolicyEpochReader } from "./workspace-policy-epoch";
import { createSourceCatalog, type SourceCatalog } from "./workflow-mcp-sources";
import { workflowOntologyEnabled, workflowSourcesEnabled } from "./workflow-mcp";
import { createSqlOntologyDraftPort, type OntologyDraftPort } from "./workflow-mcp-ontology-store";
import { createSqlManifestPort } from "./workflow-mcp-manifest";
import { createViewerAccessPort, type WorkflowSourcesDeps } from "./workflow-mcp-sources-tools";
import { createSqlAuditSink, type AuditSink } from "./workflow-mcp-audit";
import { createDurableCompile } from "./workflow-mcp-compile";
import { createDurableState, createPostgrestRpc, type DurableRpc } from "./workflow-mcp-durable";
import { createCompileJobPort, type WorkflowJobPort } from "./workflow-mcp-jobs";
import type { WorkflowAuthDeps } from "./workflow-mcp-oauth";
import { createSqlRateLimiter, type RateLimiter } from "./workflow-mcp-ratelimit";
import type { WorkflowMcpDeps } from "./workflow-mcp-tools";

/*
  Wiring of the Workflow Control MCP (W35-03b). Everything the routes need, in one place, so a route file exports only the HTTP
  handlers Next.js allows.

  PRODUCTION (getWorkflowMcpRuntime): the durable state is W35-08b's SQL ledger over the service-role REST endpoint
  (createPostgrestRpc over supabaseAdminRequest): approvals, jobs, spends, revocations, one-use codes, idempotency pins, the audit
  trail and the rate windows are database rows, so a second instance, a restart or a crash anywhere sees the same answer. Missing
  signing secret or database configuration: the runtime is "unavailable" and every route answers as an unauthenticated server would
  (the reason goes to the operator's log only). There is NO in-memory fallback: an approval would be usable once per instance.

  The sealing key is DERIVED from the read-only MCP's secret (HMAC with a domain label), so a client registered, or a code or token
  issued, for the read-only issuer is not valid here and the other way round, with one secret to manage.

  There is no production way to inject a runtime. Tests inject one through workflow-mcp-testkit.ts, and the hook below is honoured
  only when NODE_ENV is not "production" (D10: setWorkflowMcpRuntimeForTests is no longer an export of this module).
*/

export type WorkflowMcpRuntime = {
  key: Buffer;
  auth: WorkflowAuthDeps;
  tools: WorkflowMcpDeps;
  /** The trusted approval service. Absent only in tests of the tools that never approve. */
  approvals?: ApprovalService;
  audit?: AuditSink | null;
  limiter?: RateLimiter | null;
} | { unavailable: string };

export const TEST_RUNTIME_SLOT = Symbol.for("tavonel.workflow-mcp.test-runtime");

export const workflowSealingKey = (root: Buffer): Buffer => createHmac("sha256", root).update("tavonel-workflow-mcp-v1").digest();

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

export type BuildRuntimeInput = {
  key: Buffer;
  rpc: DurableRpc;
  now: () => number;
  env?: Readonly<Record<string, string | undefined>>;
  identity: Pick<WorkflowAuthDeps, "session" | "product" | "directory">;
  jobs: WorkflowJobPort;
  store: JobStorePort;
  connectorViewerEnabled: () => boolean;
  /** Default (undefined): the SQL sink / limiter over `rpc`. An explicit null is "none": every effect then refuses (audit) or answers 503 (limiter). */
  audit?: AuditSink | null;
  limiter?: RateLimiter | null;
  /** What the approval screen may say about each bound source. Absent or null: the screen is not shown (no blind approval). Production passes the real intake tables. */
  sources?: SourceCatalog | null;
  /**
   * The WORKSPACE policy epoch (W35-08d reader), the one source of truth for what an approval is bound to and what the worker compares it with.
   * Required, no default: the approval screen (page, CSRF, bind) and the creation path both read it. Production: createDefaultPolicyEpochReader, no cache.
   */
  policyEpoch: PolicyEpochReader;
  /**
   * W35-55: what scan_sources / classify_sources need. Absent or null: both tools are not_supported and not listed. Production passes it only
   * while TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED is "true" (productionSources).
   */
  sourceTools?: WorkflowSourcesDeps | null;
  /** The ontology draft store. Production passes it only while TAVONEL_WORKFLOW_MCP_ONTOLOGY_ENABLED is "true". */
  ontologyDrafts?: OntologyDraftPort | null;
};

/** The whole graph over one database port. Used by production (PostgREST) and by the tests (PGlite), so both run the same code. */
export function buildWorkflowMcpRuntime(input: BuildRuntimeInput): Exclude<WorkflowMcpRuntime, { unavailable: string }> {
  const { key, rpc, now } = input;
  const durable = createDurableState(rpc);
  const audit = input.audit === undefined ? createSqlAuditSink(rpc) : input.audit;
  const limiter = input.limiter === undefined ? createSqlRateLimiter(rpc) : input.limiter;
  const compile = createDurableCompile({ ledger: durable.ledger, tombstones: durable.tombstones, store: input.store, jobs: input.jobs, now, connectorViewerEnabled: input.connectorViewerEnabled, policyEpoch: input.policyEpoch });
  const approvals = createApprovalService({ key, now, ledger: durable.ledger, tombstones: durable.tombstones, audit, limiter, sources: input.sources ?? null, env: input.env, policyEpoch: input.policyEpoch });
  const unreachable = async (): Promise<never> => { throw new Error("WORKFLOW_IN_MEMORY_APPROVALS_UNREACHABLE"); };
  return {
    key, approvals, audit, limiter,
    auth: { env: input.env, now, ...input.identity, revocations: durable.revocations, codes: durable.codes, audit, limiter },
    tools: {
      key, now, jobs: input.jobs, idempotency: durable.idempotency, compile, ...(input.sourceTools ? { sources: input.sourceTools } : {}), ...(input.ontologyDrafts ? { ontology: input.ontologyDrafts } : {}),
      // The durable path never reaches the in-memory consumer: an approval is a ledger row (workflow-mcp-compile.ts).
      approvals: { reserve: unreachable, commit: unreachable, release: unreachable },
    },
  };
}

/**
 * The production adapters of scan_sources / classify_sources. The bucket readers (source-text-read.ts) are loaded on first use, so a route that
 * never scans does not load the compile's modules. The classifier is not a parameter anywhere: classify_sources always uses the rule classifier.
 */
function productionSources(request: (path: string, init?: RequestInit) => Promise<Response | null>, policyEpoch: PolicyEpochReader): WorkflowSourcesDeps {
  const catalog = createSourceCatalog(request);
  const reader = async () => import("./source-text-read");
  return {
    catalog, lister: catalog, access: createViewerAccessPort(), policyEpoch,
    manifests: createSqlManifestPort(async (path, init) => request(path, init)),
    readiness: { check: async (workspaceKey, documentIds) => (await reader()).createR2SourceReadiness().check(workspaceKey, documentIds) },
    texts: { read: async (input) => (await reader()).createR2SourceTextPort().read(input) },
  };
}

let cached: { signature: string; runtime: Exclude<WorkflowMcpRuntime, { unavailable: string }> } | null = null;

export function getWorkflowMcpRuntime(): WorkflowMcpRuntime {
  if (process.env.NODE_ENV !== "production") {
    const injected = (globalThis as Record<symbol, unknown>)[TEST_RUNTIME_SLOT] as WorkflowMcpRuntime | null | undefined;
    if (injected) return injected;
  }
  const root = remoteMcpSealingKey();
  if (!root) return { unavailable: "WORKFLOW_SIGNING_KEY_NOT_CONFIGURED" };
  const config = readSupabaseAdminConfig();
  if (!config) return { unavailable: "WORKFLOW_STATE_STORE_NOT_CONFIGURED" };
  const sourcesOn = workflowSourcesEnabled(process.env);
  const ontologyOn = workflowOntologyEnabled(process.env);
  const signature = `${config.url}\n${config.serviceRoleKey.length}\n${root.toString("hex")}\n${sourcesOn ? "sources" : "no-sources"}\n${ontologyOn ? "ontology" : "no-ontology"}`;
  if (cached?.signature === signature) return cached.runtime;
  const rpc = createPostgrestRpc(async (path, init) => {
    try { return await supabaseAdminRequest(config, path, init); } catch { return null; }
  });
  const request = async (path: string, init?: RequestInit): Promise<Response | null> => {
    try { return await supabaseAdminRequest(config, path, init); } catch { return null; }
  };
  const policyEpoch = createDefaultPolicyEpochReader({ cacheMs: 0 });
  const runtime = buildWorkflowMcpRuntime({
    key: workflowSealingKey(root), rpc, now: () => Date.now(), identity: liveIdentityDeps(), jobs: createCompileJobPort(), store: defaultJobStorePort,
    connectorViewerEnabled: googleDriveViewerLinkEnabled,
    // No cache: the epoch is read live at every page, approval and creation (same as the worker). A missing Supabase configuration answers null.
    policyEpoch,
    sources: createSourceCatalog(request),
    sourceTools: sourcesOn ? productionSources(request, policyEpoch) : null,
    ontologyDrafts: ontologyOn ? createSqlOntologyDraftPort(request) : null,
  });
  cached = { signature, runtime };
  return runtime;
}

/** What the issuer's authorize and token routes pass to lib/workflow-mcp-oauth.ts; null while the runtime is unavailable. */
export function workflowAuthDeps(): WorkflowAuthDeps | null {
  const runtime = getWorkflowMcpRuntime();
  return "unavailable" in runtime ? null : runtime.auth;
}
