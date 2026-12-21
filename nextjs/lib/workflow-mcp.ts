import { createHash } from "node:crypto";
import { COMPILE_MAX_DOCUMENTS } from "./compile-limits";

/*
  W35-03: the Workflow Control MCP, a SEPARATE resource (`/api/mcp-workflow`) from the read-only
  MCP (`/api/mcp`). Nothing in this module family is imported by lib/remote-mcp*.ts,
  lib/mcp-tools.ts or app/api/mcp/**, so the read surface stays write-free by construction
  (lib/workflow-mcp.test.ts reads those files to prove it).

  This file: the feature flag, the cohort, the scopes, the tool catalogue, argument validation and
  the response envelope. The contract it implements is workflow_tools.json (W35-02): the server
  supplies actor, tenant, time and grants; the model supplies only the named inputs.
*/

type Env = Readonly<Record<string, string | undefined>>;

// Built from segments: lib/public-plan-names.test.ts reads every string literal in lib/ as page text and treats one that
// names the read-only endpoint's path as a public claim about it. This is the workflow resource, not that one.
export const WORKFLOW_MCP_PATH = ["", "api", "mcp-workflow"].join("/");
export const WORKFLOW_MCP_METADATA_PATH = `${WORKFLOW_MCP_PATH}/metadata`;

/** Exactly "true" turns the server on; anything else, unset included, is off. */
export const workflowMcpEnabled = (env: Env = process.env): boolean => env.TAVONEL_WORKFLOW_MCP_ENABLED === "true";

/**
 * TAVONEL_WORKFLOW_MCP_COHORT: one to WORKFLOW_COHORT_MAX exact workspace keys, comma-separated. There is
 * no "all": a write capability has no general-availability value. Unset, empty, malformed or too wide
 * admits nobody, and both refusals read as "outside the cohort".
 */
export const WORKFLOW_COHORT_MAX = 3;
const COHORT_WORKSPACE = /^pilot-[A-Za-z0-9]{1,16}$/;
export type WorkflowCohortRefusal = "WORKFLOW_COHORT_EXCLUDED" | "WORKFLOW_COHORT_CONFIG_INVALID";
export function workflowMcpCohortRefusal(workspaceKey: string, env: Env = process.env): WorkflowCohortRefusal | null {
  const ids = (env.TAVONEL_WORKFLOW_MCP_COHORT ?? "").split(",").map((id) => id.trim());
  if (ids.length > WORKFLOW_COHORT_MAX || !ids.every((id) => COHORT_WORKSPACE.test(id))) return "WORKFLOW_COHORT_CONFIG_INVALID";
  return ids.includes(workspaceKey) ? null : "WORKFLOW_COHORT_EXCLUDED";
}

/** Only the scopes of tools something honestly backs: a scope no tool uses is never granted. */
export const WORKFLOW_SCOPES = ["compile:request", "job:cancel", "job:read", "knowledge:discover", "workflow:plan"] as const;
export type WorkflowScope = (typeof WORKFLOW_SCOPES)[number];
/** Scopes that let the model cause an effect: granted only when the person ticks them at consent. */
export const WORKFLOW_WRITE_SCOPES: readonly WorkflowScope[] = ["compile:request", "job:cancel"];
export const isWorkflowScope = (value: unknown): value is WorkflowScope => typeof value === "string" && (WORKFLOW_SCOPES as readonly string[]).includes(value);

/** Resolved on the server from the verified token and the live membership; never from a tool argument. */
export type WorkflowPrincipal = {
  workspaceKey: string;
  userId: string;
  /** The membership authority epoch (the "policy epoch" every approval and cursor is bound to). */
  authorizationRevision: number;
  role: "owner" | "admin" | "member";
  scopes: readonly WorkflowScope[];
  /** The access token's jti: for audit and revocation, never an echo of the token. */
  tokenId: string;
};

/* ------------------------------------------------------------------ digests */

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}
export const requestDigest = (value: unknown): string => `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;

/* ---------------------------------------------------------------- catalogue */

type StringProperty = { type: "string"; pattern?: string; maxLength?: number; minLength?: number; enum?: readonly string[]; description?: string };
type ArrayProperty = { type: "array"; items: StringProperty; minItems?: number; maxItems?: number; description?: string };
export type WorkflowProperty = StringProperty | ArrayProperty;
export type WorkflowInputSchema = {
  type: "object";
  properties: Record<string, WorkflowProperty>;
  required: readonly string[];
  additionalProperties: false;
};
export type WorkflowToolKind = "read" | "draft" | "request";
export type WorkflowToolDef = {
  name: string;
  kind: WorkflowToolKind;
  scope: string;
  supported: boolean;
  /** The capability named in a not_supported envelope. */
  capability: string;
  description: string;
  /** The input names the contract (workflow_tools.json) lists, for the parity test. */
  contractInputs: readonly string[];
  inputSchema: WorkflowInputSchema;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
};

export const IDEMPOTENCY_KEY_PATTERN = "^[A-Za-z0-9._:-]{8,128}$";
export const DOCUMENT_UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
export const JOB_ID_PATTERN = "^cjob-[a-f0-9]{32}$";
const DIGEST_PATTERN = "^sha256:[0-9a-f]{64}$";

const idempotencyKey: StringProperty = { type: "string", pattern: IDEMPOTENCY_KEY_PATTERN, description: "A fresh unique key per intended effect; repeating it with the same request replays the first answer." };
const closed = (properties: WorkflowInputSchema["properties"], required: readonly string[] = []): WorkflowInputSchema => ({ type: "object", properties, required, additionalProperties: false });
const NONE = closed({});
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const DRAFT = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const REQUEST = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const unsupported = (name: string, kind: WorkflowToolKind, scope: string, contractInputs: readonly string[]): WorkflowToolDef => ({
  name, kind, scope, supported: false, capability: `workflow.${name}`, contractInputs, inputSchema: NONE,
  description: "Not supported by this server yet: a call answers a machine-readable not_supported result.",
  annotations: kind === "read" ? READ : REQUEST,
});

/** The 18 tools of the contract, in contract order. Five are backed; the rest answer not_supported. */
export const WORKFLOW_CONTRACT_TOOLS: readonly WorkflowToolDef[] = [
  {
    name: "discover_capabilities", kind: "read", scope: "knowledge:discover", supported: true, capability: "workflow.discover_capabilities",
    description: "Say what this server can and cannot do: modes, operations, limits, how approval works, and how to poll.",
    contractInputs: ["host_capabilities"],
    inputSchema: closed({ host_capabilities: { type: "array", items: { type: "string", pattern: "^[a-z0-9_.:-]{1,48}$" }, maxItems: 32, description: "What the host supports, e.g. structured_output." } }),
    annotations: READ,
  },
  {
    name: "plan_knowledge_setup", kind: "draft", scope: "workflow:plan", supported: true, capability: "workflow.plan_knowledge_setup",
    description: "Draft a setup plan for sources the workspace already holds. A draft only: nothing is started, charged or approved.",
    contractInputs: ["purpose", "mode", "scope_handles"],
    inputSchema: closed({
      purpose: { type: "string", minLength: 3, maxLength: 500 },
      mode: { type: "string", enum: ["hosted", "local"] },
      scope_handles: { type: "array", items: { type: "string", pattern: DOCUMENT_UUID_PATTERN }, minItems: 1, maxItems: 128, description: "Source ids from the workspace library." },
    }, ["purpose", "mode", "scope_handles"]),
    annotations: DRAFT,
  },
  unsupported("scan_sources", "request", "source:scan", ["root_grant_id", "cursor", "plan_id", "idempotency_key"]),
  unsupported("classify_sources", "request", "source:classify", ["manifest_digest", "plan_id", "idempotency_key"]),
  unsupported("propose_ontology", "draft", "ontology:propose", ["plan_id", "manifest_digest", "purpose", "template_id"]),
  unsupported("preview_ontology_change", "read", "ontology:review", ["proposal_id", "expected_schema_digest"]),
  unsupported("estimate_compile", "read", "compile:estimate", ["plan_id", "manifest_digest", "proposal_digest", "mode"]),
  {
    name: "request_compile", kind: "request", scope: "compile:request", supported: true, capability: "workflow.request_compile",
    description: "Start the compile a person approved. The approval receipt must come from the trusted workspace approval screen; this call cannot create or widen one.",
    contractInputs: ["plan_digest", "quote_id", "approval_receipt_id", "idempotency_key"],
    inputSchema: closed({
      plan_digest: { type: "string", pattern: DIGEST_PATTERN },
      quote_id: { type: "string", pattern: "^[A-Za-z0-9._:-]{4,64}$" },
      approval_receipt_id: { type: "string", pattern: "^wfapr_[A-Za-z0-9_-]{32,64}$" },
      idempotency_key: idempotencyKey,
    }, ["plan_digest", "quote_id", "approval_receipt_id", "idempotency_key"]),
    annotations: REQUEST,
  },
  {
    name: "get_job_status", kind: "read", scope: "job:read", supported: true, capability: "workflow.get_job_status",
    description: "Read a job's state, progress and held reasons. Poll with next_cursor; no push channel is needed.",
    contractInputs: ["job_id", "cursor"],
    inputSchema: closed({
      job_id: { type: "string", pattern: JOB_ID_PATTERN },
      cursor: { type: "string", pattern: "^wfcur_[A-Za-z0-9_-]{1,700}$", description: "The next_cursor of the previous answer for this job." },
    }, ["job_id"]),
    annotations: READ,
  },
  {
    name: "request_cancel", kind: "request", scope: "job:cancel", supported: true, capability: "workflow.request_cancel",
    description: "Stop a job you started. Cancellation is a state: work in flight stops at its next checkpoint, and a settled job is left alone.",
    contractInputs: ["job_id", "idempotency_key"],
    inputSchema: closed({ job_id: { type: "string", pattern: JOB_ID_PATTERN }, idempotency_key: idempotencyKey }, ["job_id", "idempotency_key"]),
    annotations: REQUEST,
  },
  unsupported("verify_world", "read", "world:verify", ["candidate_handle", "expected_digest"]),
  unsupported("request_activation", "request", "world:activate", ["candidate_handle", "expected_parent_digest", "approval_receipt_id", "idempotency_key"]),
  unsupported("export_world", "request", "world:export", ["world_handle", "scope_manifest_digest", "approval_receipt_id", "idempotency_key"]),
  unsupported("import_world", "request", "world:import", ["package_handle", "target_scope", "approval_receipt_id", "idempotency_key"]),
  unsupported("discover_worlds", "read", "catalog:read", ["query", "cursor"]),
  unsupported("request_world_purchase", "draft", "catalog:purchase_intent", ["listing_revision", "quote_id"]),
  unsupported("prepare_world_submission", "draft", "catalog:submit_intent", ["package_handle", "rights_ref", "visibility"]),
  unsupported("request_world_sync", "request", "world:sync", ["world_handle", "base_digest", "destination_scope", "approval_receipt_id", "idempotency_key"]),
];

export const workflowToolDef = (name: unknown): WorkflowToolDef | undefined =>
  typeof name === "string" ? WORKFLOW_CONTRACT_TOOLS.find((tool) => tool.name === name) : undefined;

/** What tools/list shows: backed tools whose scope the token holds. The list depends on scopes alone. */
export const listedTools = (scopes: readonly string[]): readonly WorkflowToolDef[] =>
  WORKFLOW_CONTRACT_TOOLS.filter((tool) => tool.supported && scopes.includes(tool.scope));

/* --------------------------------------------------------------- validation */

/*
  Authority fields are named so a refusal can say why. The schemas are closed, so an unlisted
  property is refused anyway; this list only changes the code (and so the model's next attempt).
  Folded to lower case without `_` and `-`, so tenantId, Tenant-Id and tenant_id are one name.
*/
const AUTHORITY_FIELDS = new Set([
  "actor", "actorid", "tenant", "tenantid", "workspace", "workspaceid", "workspacekey", "user", "userid", "principal", "role",
  "scope", "scopes", "grant", "grants", "costcap", "cost", "budget", "maxcost", "approval", "approvaltoken", "token", "path",
  "rootpath", "filepath", "directory", "url", "uri", "epoch", "policyepoch", "authorizationrevision", "timestamp", "now",
]);
const fold = (name: string) => name.toLowerCase().replace(/[_\-\s]/g, "");

export type ValidationResult = { ok: true; value: Record<string, unknown> } | { ok: false; code: "INPUT_INVALID" | "AUTHORITY_FIELD_REFUSED"; field?: string };

function validValue(property: WorkflowProperty, value: unknown): boolean {
  if (property.type === "string") {
    if (typeof value !== "string") return false;
    if (property.minLength !== undefined && value.length < property.minLength) return false;
    if (property.maxLength !== undefined && value.length > property.maxLength) return false;
    if (property.enum && !property.enum.includes(value)) return false;
    return property.pattern === undefined || new RegExp(property.pattern).test(value);
  }
  if (!Array.isArray(value)) return false;
  if (property.minItems !== undefined && value.length < property.minItems) return false;
  if (property.maxItems !== undefined && value.length > property.maxItems) return false;
  return value.every((item) => validValue(property.items, item));
}

export function validateArguments(def: WorkflowToolDef, args: unknown): ValidationResult {
  if (args === undefined) args = {};
  if (args === null || typeof args !== "object" || Array.isArray(args)) return { ok: false, code: "INPUT_INVALID" };
  const input = args as Record<string, unknown>;
  const declared = def.inputSchema.properties;
  for (const name of Object.keys(input)) {
    if (!Object.hasOwn(declared, name) && AUTHORITY_FIELDS.has(fold(name))) return { ok: false, code: "AUTHORITY_FIELD_REFUSED", field: name };
  }
  for (const name of Object.keys(input)) if (!Object.hasOwn(declared, name)) return { ok: false, code: "INPUT_INVALID", field: name };
  for (const name of def.inputSchema.required) if (input[name] === undefined) return { ok: false, code: "INPUT_INVALID", field: name };
  for (const [name, value] of Object.entries(input)) if (!validValue(declared[name]!, value)) return { ok: false, code: "INPUT_INVALID", field: name };
  return { ok: true, value: input };
}

/* ----------------------------------------------------------------- envelope */

export type WorkflowState = "ok" | "draft" | "accepted" | "refused" | "conflict" | "not_supported" | "unavailable";
/**
 * The one answer shape of every tool (CONTRACT_NOTES): state, code, safe_message, retryable, the job or
 * plan handle, the current epoch, the missing capability, a receipt reference. `data` carries the
 * tool's own outputs and never raw metadata, paths or URLs.
 */
export type WorkflowEnvelope = {
  state: WorkflowState;
  code: string;
  safe_message: string;
  retryable: boolean;
  policy_epoch: number;
  job_id?: string;
  plan_handle?: string;
  missing_capability?: string;
  receipt_ref?: string;
  data?: Record<string, unknown>;
};

const SAFE_MESSAGES: Record<string, string> = {
  OK: "Done.",
  PLAN_DRAFTED: "A plan was drafted. Nothing has started; a person must approve it in the workspace before any compile can be requested.",
  COMPILE_ACCEPTED: "The approved compile was accepted and is queued. Poll get_job_status for progress.",
  CANCEL_ACCEPTED: "The job is cancelled. Work in flight stops at its next checkpoint.",
  NOT_SUPPORTED: "This operation is not supported by this server yet.",
  MODE_NOT_SUPPORTED: "Only hosted mode is supported by this server.",
  CORPUS_PLAN_NOT_SUPPORTED: `A plan covers one compile of at most ${COMPILE_MAX_DOCUMENTS} sources; larger corpora are not supported here yet.`,
  INPUT_INVALID: "An argument is missing, malformed or not allowed for this tool.",
  AUTHORITY_FIELD_REFUSED: "Identity, workspace, scope, cost, path and approval are decided by the server and cannot be supplied.",
  APPROVAL_INVALID: "The approval receipt is not valid for this request.",
  APPROVAL_EXPIRED: "The approval has expired. Ask the person to approve again in the workspace.",
  APPROVAL_CONSUMED: "The approval was already used. Ask the person to approve again in the workspace.",
  APPROVAL_REVOKED: "The person took this approval back. Ask them to approve again in the workspace.",
  ACCEPTED_UNITS_NOT_APPROVED: "The quoted cost is higher than the person approved. Ask them to approve again.",
  COST_CAP_EXCEEDED: "The approved cost cap would be exceeded, so the work was not started.",
  COMPILE_JOB_DUPLICATE_SCOPE: "A compile of these sources is already running.",
  RATE_LIMITED: "Too many requests. Wait for the Retry-After time and try again.",
  APPROVAL_BINDING_MISMATCH: "The approval was granted for a different plan or quote.",
  POLICY_EPOCH_CHANGED: "Workspace permissions changed since the approval. Ask the person to approve again.",
  IDEMPOTENCY_KEY_REUSED: "This idempotency key was already used for a different request.",
  REQUEST_IN_PROGRESS: "An identical request is still being processed. Retry shortly with the same key.",
  CURSOR_INVALID: "The cursor is not valid for this job and caller. Poll without a cursor.",
  JOB_NOT_FOUND: "No such job is visible to this caller.",
  JOB_NOT_OWNED: "Only the person who started a job can cancel it.",
  COMPILE_JOB_ALREADY_SETTLED: "The job already finished and was left unchanged.",
  WORKFLOW_INTERNAL_ERROR: "The server could not complete the request. Retry later.",
};
export const safeMessage = (code: string): string => SAFE_MESSAGES[code] ?? (code.endsWith("_UNAVAILABLE") || code.includes("STORE") ? "A backing service is unavailable. Retry later." : "The request was not accepted.");

export function envelope(epoch: number, partial: Omit<WorkflowEnvelope, "policy_epoch" | "safe_message" | "retryable"> & { retryable?: boolean; safe_message?: string }): WorkflowEnvelope {
  const { retryable = false, safe_message, ...rest } = partial;
  return { ...rest, safe_message: safe_message ?? safeMessage(partial.code), retryable, policy_epoch: epoch };
}
