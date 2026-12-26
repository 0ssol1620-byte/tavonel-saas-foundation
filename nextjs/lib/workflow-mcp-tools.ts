import { createHash } from "node:crypto";
import { COMPILE_MAX_DOCUMENTS } from "./compile-limits";
import { isTerminalCompileState, RESTING_COMPILE_STATES, type CompileState } from "./compile-job-store";
import { sealClaims, unsealClaims } from "./sealed-claims";
import {
  WORKFLOW_CONTRACT_TOOLS, WORKFLOW_ONTOLOGY_TOOLS, envelope, isWorkflowScope, listedTools, requestDigest, toolSupported, validateArguments, workflowToolDef,
  type WorkflowBacking, type WorkflowEnvelope, type WorkflowPrincipal, type WorkflowToolDef,
} from "./workflow-mcp";
import { getOntologyDraft, getOntologySchema, proposeOntologyChange, validateOntologyDraft } from "./workflow-mcp-ontology-tools";
import type { OntologyDraftPort } from "./workflow-mcp-ontology-store";
import { classifySources, CLASSIFY_LIMITS } from "./workflow-mcp-classify";
import { MANIFEST_MAX_READY, SCAN_PAGE_SIZE, scanSources, type SourcesRun, type WorkflowSourcesDeps } from "./workflow-mcp-sources-tools";
import type { WorkflowJobPort } from "./workflow-mcp-jobs";
import type { DurableCompilePort } from "./workflow-mcp-compile";
import { WORKFLOW_APPROVAL_PAGE_PATH } from "./workflow-mcp-paths";
import { planClaims, sealPlan, type ApprovalConsumer, type IdempotencyStore } from "./workflow-mcp-store";
import type { PolicyEpochReader } from "./workspace-policy-epoch";

/*
  W35-03 tool handlers: the JSON-RPC methods (initialize, ping, tools/list, tools/call) of the Workflow
  Control MCP, over an already authenticated principal. The route owns transport, origin, body bound
  and bearer verification; this module owns what a verified caller may ask for.

  Rules it enforces, each with a test:
    - the server supplies actor, workspace, epoch and time; a model-supplied identity, scope, path,
      cost or approval is refused by name (AUTHORITY_FIELD_REFUSED), and every schema is closed
    - request tools take an idempotency key; same principal+operation+key with another request is a conflict
    - request_compile spends exactly one trusted approval, bound to plan, quote, scope and epoch, and
      enqueues the APPROVED document set (read from the approval, never from an argument)
    - a tool nothing backs answers a machine-readable not_supported envelope, never an error or a guess
    - an exception's text never leaves: it is a constant WORKFLOW_INTERNAL_ERROR
*/

/**
 * `compile` is the PRODUCTION path (W35-08 job authority over W35-08b's SQL ledger): the approval is stored, spent and turned into a
 * job in one ledger transaction, and when it is present the in-memory `approvals` consumer is never called (the production runtime
 * passes a consumer that throws). Without `compile`, `approvals` is the adapter-contract double the W35-03 tests use.
 */
export type WorkflowMcpDeps = {
  /** Seals plans and cursors. */
  key: Buffer;
  now: () => number;
  jobs: WorkflowJobPort;
  approvals: ApprovalConsumer;
  idempotency: IdempotencyStore;
  compile?: DurableCompilePort;
  /**
   * W35-08e: the workspace policy epoch for the IN-MEMORY approval path only (the test double of the adapter contract; the production runtime never
   * reaches it). The durable path reads the epoch inside `compile`. Absent: the in-memory path refuses (AUTHORITY_UNAVAILABLE).
   */
  policyEpoch?: PolicyEpochReader;
  /**
   * W35-55: what scan_sources and classify_sources need (the source list, readiness, access, the manifest store, the text reader).
   * Absent -- the production runtime wires it only when TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED is "true" -- both tools are not_supported
   * and are not listed.
   */
  sources?: WorkflowSourcesDeps;
  /** The ontology draft store. Absent (TAVONEL_WORKFLOW_MCP_ONTOLOGY_ENABLED not "true"): the ontology tools are not_supported and not listed. */
  ontology?: OntologyDraftPort;
  /** This request's own origin (the route sets it), so a drafted plan can name the approval screen in full. */
  origin?: string;
};

const backingOf = (deps: WorkflowMcpDeps): WorkflowBacking => ({ sources: deps.sources !== undefined, ontology: deps.ontology !== undefined });
export type RpcOutcome = { status: number; body: unknown; scopeNeeded?: string };

const NEWEST_PROTOCOL = "2025-06-18";
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"];
export const PLAN_TTL_SECONDS = 3600;
const CURSOR_PURPOSE = "workflow-cursor";
const CURSOR_PREFIX = "wfcur_";
const CURSOR_TTL_SECONDS = 3600;
const POLL_SECONDS = 5;
const POLL_SECONDS_RESTING = 30;

const rpcResult = (id: unknown, result: unknown): RpcOutcome => ({ status: 200, body: { jsonrpc: "2.0", id, result } });
const rpcError = (id: unknown, code: number, message: string, status = 200, extra: Partial<RpcOutcome> = {}): RpcOutcome =>
  ({ status, body: { jsonrpc: "2.0", id, error: { code, message } }, ...extra });
const toolResult = (id: unknown, env: WorkflowEnvelope): RpcOutcome => rpcResult(id, {
  content: [{ type: "text", text: JSON.stringify(env) }],
  structuredContent: env,
  isError: !(env.state === "ok" || env.state === "draft" || env.state === "accepted"),
});

/** JSON-RPC 2.0 / MCP: a request id is a string or a number, never null (MCP) and never a structure. */
export const validRpcId = (id: unknown): id is string | number => typeof id === "string" || (typeof id === "number" && Number.isFinite(id));

export async function handleWorkflowRpc(deps: WorkflowMcpDeps, principal: WorkflowPrincipal, message: unknown): Promise<RpcOutcome> {
  const { id = null, method, params } = (message ?? {}) as { id?: unknown; method?: unknown; params?: unknown };
  // An id of another type cannot be echoed (it would put a structure in the response's id): Invalid Request, answered with id null.
  if (!validRpcId(id)) return rpcError(null, -32600, "Invalid Request", 400);
  const rpcParams = params !== null && typeof params === "object" && !Array.isArray(params) ? params as Record<string, unknown> : {};
  switch (method) {
    case "initialize": {
      const asked = rpcParams.protocolVersion;
      const protocolVersion = typeof asked === "string" && PROTOCOL_VERSIONS.includes(asked) ? asked : NEWEST_PROTOCOL;
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "tavonel-workflow", version: "1" },
        instructions: "Plan with plan_knowledge_setup, then give the person data.approval_url to approve in the TAVONEL workspace. This server cannot approve for them. Poll get_job_status; no push channel is used.",
      });
    }
    case "ping": return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: listedTools(principal.scopes, backingOf(deps)).map((tool) => ({
          name: tool.name, description: tool.description, inputSchema: tool.inputSchema, ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}), annotations: tool.annotations,
        })),
      });
    case "tools/call": {
      const def = workflowToolDef(rpcParams.name);
      if (!def) return rpcError(id, -32602, "Unknown tool");
      if (toolSupported(def, backingOf(deps)) && !principal.scopes.includes(def.scope as never)) {
        return rpcError(id, -32001, "API_SCOPE_REQUIRED", 403, { scopeNeeded: def.scope });
      }
      try {
        return toolResult(id, await runTool(deps, principal, def, rpcParams.arguments));
      } catch {
        // The exception's text may quote a query, a path or a key: only a constant leaves.
        return toolResult(id, envelope(principal.authorizationRevision, { state: "unavailable", code: "WORKFLOW_INTERNAL_ERROR", retryable: true }));
      }
    }
    default:
      return rpcError(id, -32601, "Method not found");
  }
}

async function runTool(deps: WorkflowMcpDeps, principal: WorkflowPrincipal, def: WorkflowToolDef, args: unknown): Promise<WorkflowEnvelope> {
  const epoch = principal.authorizationRevision;
  if (!toolSupported(def, backingOf(deps))) {
    return envelope(epoch, { state: "not_supported", code: "NOT_SUPPORTED", missing_capability: def.capability });
  }
  const checked = validateArguments(def, args);
  if (!checked.ok) {
    // A scan without a root grant is not malformed: it is waiting for a person (the trusted workspace screen is the only place one is given).
    if (def.name === "scan_sources" && checked.code === "INPUT_INVALID" && checked.field === "root_grant_id" && (args === undefined || args === null || typeof args !== "object" || (args as Record<string, unknown>).root_grant_id === undefined)) {
      return envelope(epoch, {
        state: "refused", code: "ROOT_GRANT_REQUIRED",
        data: { next_step: "A person allows a source root for you in the TAVONEL workspace (Approvals > Workflow) and gives you the root grant; pass it as root_grant_id." },
      });
    }
    return envelope(epoch, { state: "refused", code: checked.code });
  }
  const input = checked.value;
  switch (def.name) {
    case "discover_capabilities": return discover(deps, principal);
    case "scan_sources": return scanSources(sourcesRun(deps, principal), principal, input);
    case "classify_sources": return classifySources(sourcesRun(deps, principal), principal, input);
    case "plan_knowledge_setup": return plan(deps, principal, input);
    case "get_job_status": return jobStatus(deps, principal, input);
    case "request_compile": return requestCompile(deps, principal, input);
    case "request_cancel": return requestCancel(deps, principal, input);
    case "get_ontology_schema": return getOntologySchema(principal);
    case "validate_ontology_draft": return validateOntologyDraft(principal, input);
    case "propose_ontology_change": return proposeOntologyChange({ drafts: deps.ontology!, now: deps.now }, principal, input);
    case "get_ontology_draft": return getOntologyDraft({ drafts: deps.ontology!, now: deps.now }, principal, input);
    default: return envelope(epoch, { state: "not_supported", code: "NOT_SUPPORTED", missing_capability: def.capability });
  }
}

/* ----------------------------------------------------------------- discover */

/** What scan_sources and classify_sources are handed: the deps they need plus this call's idempotency wrapper. Only called when deps.sources exists. */
function sourcesRun(deps: WorkflowMcpDeps, principal: WorkflowPrincipal): SourcesRun {
  return {
    key: deps.key, now: deps.now, jobs: deps.jobs, sources: deps.sources!,
    once: (operation, input, effect) => once(deps, principal, operation, input, () => effect()),
  };
}

function discover(deps: WorkflowMcpDeps, principal: WorkflowPrincipal): WorkflowEnvelope {
  const backing = backingOf(deps);
  // The ontology tools are named only where they exist, so a server without them answers as before.
  const operations = [...WORKFLOW_CONTRACT_TOOLS, ...(backing.ontology ? WORKFLOW_ONTOLOGY_TOOLS : [])];
  const unsupported = WORKFLOW_CONTRACT_TOOLS.filter((tool) => !toolSupported(tool, backing)).map((tool) => tool.capability);
  return envelope(principal.authorizationRevision, {
    state: "ok", code: "OK",
    data: {
      supported_modes: ["hosted"],
      operations: operations.map((tool) => ({
        name: tool.name, kind: tool.kind, required_scope: tool.scope, supported: toolSupported(tool, backing), ...(toolSupported(tool, backing) ? {} : { code: "NOT_SUPPORTED" }),
      })),
      granted_scopes: [...principal.scopes].filter(isWorkflowScope),
      limits: {
        max_documents_per_plan: COMPILE_MAX_DOCUMENTS, plan_ttl_seconds: PLAN_TTL_SECONDS, status_page_events: 50,
        ...(backing.sources ? { max_manifest_documents: MANIFEST_MAX_READY, scan_page_size: SCAN_PAGE_SIZE, classify_documents_per_call: CLASSIFY_LIMITS.docsPerCall } : {}),
      },
      polling: { tool: "get_job_status", cursor_field: "next_cursor", min_interval_seconds: POLL_SECONDS, push_required: false },
      approval: {
        channel: "trusted_workspace_ui", model_can_approve: false, one_use: true, bound_to: ["plan_digest", "quote_id", "scope", "cost_cap", "policy_epoch", "expiry"],
        ...(backing.sources ? { source_roots: "A person allows a source root in the trusted workspace screen; the root grant they give you is the only way to scan." } : {}),
      },
      missing_capabilities: ["local_mode", ...unsupported],
    },
  });
}

/* --------------------------------------------------------------------- plan */

function failureEnvelope(epoch: number, failure: { code: string; retryable: boolean }): WorkflowEnvelope {
  return envelope(epoch, { state: failure.retryable ? "unavailable" : "refused", code: failure.code, retryable: failure.retryable });
}

async function plan(deps: WorkflowMcpDeps, principal: WorkflowPrincipal, input: Record<string, unknown>): Promise<WorkflowEnvelope> {
  const epoch = principal.authorizationRevision;
  if (input.mode !== "hosted") return envelope(epoch, { state: "not_supported", code: "MODE_NOT_SUPPORTED", missing_capability: "local_mode" });
  const documentIds = [...new Set(input.scope_handles as string[])].sort();
  if (documentIds.length > COMPILE_MAX_DOCUMENTS) {
    return envelope(epoch, { state: "not_supported", code: "CORPUS_PLAN_NOT_SUPPORTED", missing_capability: "workflow.corpus_compile" });
  }
  const sources = await deps.jobs.checkSources(principal, documentIds);
  if (!sources.ok) return failureEnvelope(epoch, sources);
  const now = deps.now();
  const claims = planClaims({ workspaceKey: principal.workspaceKey, userId: principal.userId, documentIds, mode: "hosted", purpose: input.purpose as string, now, ttlSeconds: PLAN_TTL_SECONDS });
  const planId = sealPlan(claims, deps.key);
  const approvalPath = `${WORKFLOW_APPROVAL_PAGE_PATH}#plan=${planId}`;
  const approvalUrl = deps.origin ? `${deps.origin}${approvalPath}` : null;
  return envelope(epoch, {
    state: "draft", code: "PLAN_DRAFTED", plan_handle: planId,
    data: {
      plan_id: planId, plan_digest: claims.pd, mode: "hosted", source_count: documentIds.length, expires_at: new Date(now + PLAN_TTL_SECONDS * 1000).toISOString(),
      missing_decisions: ["human_approval", "cost_cap"],
      approval_path: approvalPath, ...(approvalUrl ? { approval_url: approvalUrl } : {}),
      next_step: `The person who connected this client, as a workspace owner or admin, opens ${approvalUrl ?? approvalPath} and approves. The screen shows an approval receipt and a quote id; call request_compile with both.`,
    },
  });
}

/* ------------------------------------------------------------------- status */

const bindingKey = (principal: WorkflowPrincipal) => `${principal.workspaceKey}\n${principal.userId}`;

function sealCursor(deps: WorkflowMcpDeps, principal: WorkflowPrincipal, jobId: string, sequence: number): string {
  return `${CURSOR_PREFIX}${sealClaims(CURSOR_PURPOSE, {
    v: 1, w: principal.workspaceKey, u: principal.userId, a: principal.authorizationRevision, j: jobId, s: sequence,
    exp: Math.floor(deps.now() / 1000) + CURSOR_TTL_SECONDS,
  }, deps.key)}`;
}

/** The sequence a cursor resumes after, or null when it is not this caller's, this job's, this epoch's or is stale. */
function openCursor(deps: WorkflowMcpDeps, principal: WorkflowPrincipal, jobId: string, cursor: string): number | null {
  const c = unsealClaims(CURSOR_PURPOSE, cursor.slice(CURSOR_PREFIX.length), deps.key);
  if (!c || c.v !== 1 || c.w !== principal.workspaceKey || c.u !== principal.userId || c.a !== principal.authorizationRevision || c.j !== jobId
    || typeof c.s !== "number" || !Number.isSafeInteger(c.s) || c.s < 0 || typeof c.exp !== "number" || c.exp * 1000 <= deps.now()) return null;
  return c.s;
}

const notFound = (epoch: number) => envelope(epoch, { state: "refused", code: "JOB_NOT_FOUND" });
const isNotFound = (code: string) => code === "COMPILE_JOB_NOT_FOUND" || code === "COMPILE_JOB_SCOPE_INVALID";

async function jobStatus(deps: WorkflowMcpDeps, principal: WorkflowPrincipal, input: Record<string, unknown>): Promise<WorkflowEnvelope> {
  const epoch = principal.authorizationRevision;
  const jobId = input.job_id as string;
  let after = 0;
  if (typeof input.cursor === "string") {
    const opened = openCursor(deps, principal, jobId, input.cursor);
    if (opened === null) return envelope(epoch, { state: "refused", code: "CURSOR_INVALID" });
    after = opened;
  }
  // Durable path: the ledger knows whose job it is (only the person who started it reads it, so a peer's job reads as unknown) and what it cost.
  let charge: Record<string, unknown> | undefined;
  if (deps.compile) {
    const ledgerView = await deps.compile.read(principal, jobId);
    if (!ledgerView.ok) return ledgerView.envelope;
    charge = { v35_state: ledgerView.job.state, charge: ledgerView.job.charge, activation: ledgerView.job.activation };
  }
  // Every poll re-reads through the principal's own workspace: a revoked or moved job stops answering at once.
  const read = await deps.jobs.read(principal, jobId);
  if (!read.ok) return isNotFound(read.code) ? notFound(epoch) : failureEnvelope(epoch, read);
  const events = await deps.jobs.events(principal, jobId, after);
  if (!events.ok) return isNotFound(events.code) ? notFound(epoch) : failureEnvelope(epoch, events);
  const { job } = read;
  const sequence = events.events.reduce((highest, event) => Math.max(highest, event.sequence), after);
  const terminal = isTerminalCompileState(job.state as CompileState);
  const resting = RESTING_COMPILE_STATES.includes(job.state as CompileState);
  return envelope(epoch, {
    state: "ok", code: "OK", job_id: job.jobId,
    data: {
      job_state: job.state, sequence, terminal,
      ...(resting ? { awaiting_person: true } : {}),
      unit_census: { documents_total: job.documentsTotal, documents_ready: job.documentsReady, blocked: job.blocked.length },
      held_reasons: job.blocked,
      ...(charge ?? {}),
      ...(job.errorCode ? { error_code: job.errorCode } : {}),
      events: events.events.map((event) => ({ sequence: event.sequence, state: event.state, documents_ready: event.documentsReady, occurred_at: event.occurredAt })),
      next_cursor: sealCursor(deps, principal, jobId, sequence),
      ...(terminal ? {} : { next_poll_after_seconds: resting ? POLL_SECONDS_RESTING : POLL_SECONDS }),
    },
  });
}

/* --------------------------------------------------------- request: shared */

const idempotencyScope = (principal: WorkflowPrincipal, operation: string, key: string) =>
  createHash("sha256").update(`${bindingKey(principal)}\n${operation}\n${key}`).digest("hex");

/**
 * Runs `effect` once per principal+operation+key. A replay of the same request returns the stored answer;
 * the same key with another request is a conflict; only an `accepted` answer is stored, so a refusal or an
 * outage can be retried with the same key after the cause is fixed.
 */
async function once(deps: WorkflowMcpDeps, principal: WorkflowPrincipal, operation: string, input: Record<string, unknown>, effect: (scope: string) => Promise<WorkflowEnvelope>): Promise<WorkflowEnvelope> {
  const epoch = principal.authorizationRevision;
  const { idempotency_key: key, ...request } = input as { idempotency_key: string } & Record<string, unknown>;
  const scope = idempotencyScope(principal, operation, key);
  const begun = await deps.idempotency.begin(scope, requestDigest({ operation, ...request }), deps.now(), principal.userId);
  if (begun.kind === "replay") return begun.result as WorkflowEnvelope;
  if (begun.kind === "conflict") return envelope(epoch, { state: "conflict", code: "IDEMPOTENCY_KEY_REUSED" });
  if (begun.kind === "in_progress") return envelope(epoch, { state: "conflict", code: "REQUEST_IN_PROGRESS", retryable: true });
  let result: WorkflowEnvelope | undefined;
  try {
    result = await effect(scope);
    return result;
  } finally {
    // Recording the outcome is best effort once the effect happened: a failure here must never turn an accepted job into
    // an error (the caller would retry) -- the approval's own recorded job id answers a retry of the same request.
    try {
      if (result?.state === "accepted") await deps.idempotency.complete(scope, result);
      else await deps.idempotency.abandon(scope);
    } catch {
      unrecorded("idempotency", operation);
    }
  }
}

/** One constant line: which record could not be written. Never an id, a key or an exception's text. */
function unrecorded(record: "idempotency" | "approval", operation: string) {
  try { console.error(JSON.stringify({ event: "workflow_mcp_outcome_unrecorded", record, operation })); } catch { /* telemetry never breaks an answer */ }
}

/* ------------------------------------------------------------------ compile */

async function requestCompile(deps: WorkflowMcpDeps, principal: WorkflowPrincipal, input: Record<string, unknown>): Promise<WorkflowEnvelope> {
  const epoch = principal.authorizationRevision;
  const receipt = input.approval_receipt_id as string;
  // Durable path: the ledger's own idempotency (client key bound to the request, one logical job per approved request) is the only one.
  if (deps.compile) {
    return deps.compile.create(principal, { approvalReceiptId: receipt, planDigest: input.plan_digest as string, quoteId: input.quote_id as string, idempotencyKey: input.idempotency_key as string });
  }
  const approvals = deps.approvals;
  return once(deps, principal, "request_compile", input, async (scope) => {
    // The approval was bound to the WORKSPACE epoch (workflow-mcp-store.ts); it is compared with the same reader, never with the member's revision.
    let workspaceEpoch: number | null = null;
    try { workspaceEpoch = deps.policyEpoch ? await deps.policyEpoch(principal.workspaceKey) : null; } catch { workspaceEpoch = null; }
    if (workspaceEpoch === null) return envelope(epoch, { state: "unavailable", code: "AUTHORITY_UNAVAILABLE", retryable: true });
    const reserved = await approvals.reserve(receipt, {
      workspaceKey: principal.workspaceKey, userId: principal.userId, planDigest: input.plan_digest as string,
      quoteId: input.quote_id as string, policyEpoch: workspaceEpoch, now: deps.now(), scope,
    });
    // The same request, retried after its outcome could not be stored in the idempotency record: the first job, not a second.
    if (!reserved.ok && reserved.jobId) return envelope(epoch, { state: "accepted", code: "COMPILE_ACCEPTED", job_id: reserved.jobId, data: { replayed: true } });
    if (!reserved.ok) return envelope(epoch, { state: "refused", code: reserved.code });
    let enqueued: Awaited<ReturnType<WorkflowJobPort["enqueue"]>>;
    try {
      enqueued = await deps.jobs.enqueue(principal, reserved.record.documentIds);
    } catch (error) {
      await approvals.release(receipt);
      throw error;
    }
    if (!enqueued.ok) {
      // Nothing was enqueued, so the person's approval is given back: the same request may be retried.
      await approvals.release(receipt);
      return failureEnvelope(epoch, enqueued);
    }
    // The job exists. If recording it fails the approval stays spent (nothing frees it), so no second job can follow.
    try { await approvals.commit(receipt, enqueued.jobId); } catch { unrecorded("approval", "request_compile"); }
    return envelope(epoch, {
      state: "accepted", code: "COMPILE_ACCEPTED", job_id: enqueued.jobId,
      data: { job_state: enqueued.state, created: enqueued.created, approved_cost_cap_units: reserved.record.costCapUnits, source_count: reserved.record.documentIds.length },
    });
  });
}

/* ------------------------------------------------------------------- cancel */

async function requestCancel(deps: WorkflowMcpDeps, principal: WorkflowPrincipal, input: Record<string, unknown>): Promise<WorkflowEnvelope> {
  const epoch = principal.authorizationRevision;
  const jobId = input.job_id as string;
  return once(deps, principal, "request_cancel", input, async () => {
    if (deps.compile) return deps.compile.cancel(principal, jobId);
    const read = await deps.jobs.read(principal, jobId);
    if (!read.ok) return isNotFound(read.code) ? notFound(epoch) : failureEnvelope(epoch, read);
    // Only a job this person started: another member's compile is not theirs to stop through an agent.
    if (read.job.createdByUserId !== principal.userId) return envelope(epoch, { state: "refused", code: "JOB_NOT_OWNED" });
    const cancelled = await deps.jobs.cancel(principal, jobId);
    if (!cancelled.ok) {
      if (cancelled.code === "COMPILE_JOB_ALREADY_SETTLED") return envelope(epoch, { state: "conflict", code: cancelled.code });
      return isNotFound(cancelled.code) ? notFound(epoch) : failureEnvelope(epoch, cancelled);
    }
    return envelope(epoch, {
      state: "accepted", code: "CANCEL_ACCEPTED", job_id: jobId,
      // Whether any billed usage is settled for this job is not read here: the job store holds no settlement.
      data: { job_state: cancelled.state, settlement_status: "not_assessed" },
    });
  });
}
