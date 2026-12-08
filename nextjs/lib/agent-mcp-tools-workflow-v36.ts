import { COLLECTION_ID_PATTERN } from "./immutable-keys";
import { memberCollectionScopeRefusal, SCOPE_DENIED } from "./member-source-scope";
import { getFoundationActiveWorld } from "./world-store";
import { isRestingCompileState, readCompileJob } from "./compile-job-store";
import { readLatestCompileJobSequence } from "./v36/compile-job-sequence";
import {
  JOB_ID, NOT_FOUND, READ, READ_FAILED, UNAVAILABLE, access, deciding, exact, object, refuse, text,
  type AgentTool, type AgentToolContext, type AgentToolResult,
} from "./agent-mcp-tools";
import { guarded } from "./agent-mcp-tools-guard";


/*
  W36-11 — `request_activation`: the agent-facing half of the Governance operation, and nothing more.

  The blueprint's Governance row is "trusted explicit approval + CAS". The CAS already exists where the act
  happens: POST /api/collections/{id}/promote takes `expectedCurrentRevision` and the transition RPC refuses a
  revision that moved. What an agent lacked is a way to ask *about* that act: which revision it must name, and
  whether the one its request was built on is still the current one.

  So this tool decides nothing. It reads the active pointer, compares it with the `expectedRevision` the
  caller names, and answers `performed: false` with where the person activates. A mismatch is not hidden and
  not retried: `matches: false` says the request is stale, which is exactly the CAS the person's route will
  refuse. No tool in this surface activates, and this one does not either.

  Behind its own flag, TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED (exactly "true"): a workspace can have the
  existing workflow table without this operation, and the table's own 22-tool pin stays exactly as it was.
  Off, the name is an unknown tool.
*/

export const AGENT_WORKFLOW_V36_TOOLS_FLAG = "TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED";
export const agentWorkflowV36ToolsEnabled = (env: Readonly<Record<string, string | undefined>> = process.env): boolean =>
  env[AGENT_WORKFLOW_V36_TOOLS_FLAG] === "true";

const SCHEMA = object({
  collectionId: { type: "string", pattern: COLLECTION_ID_PATTERN.source },
  expectedRevision: { type: "integer", minimum: 0 },
}, ["collectionId", "expectedRevision"]);

function activationLink(collectionId: string): string {
  return `/workspace/collections/${encodeURIComponent(collectionId)}?review=activation`;
}

async function requestActivation({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const input = exact(args, ["collectionId", "expectedRevision"]);
  if (!input) return refuse("INPUT_INVALID");
  const collectionId = input.collectionId;
  const expectedRevision = input.expectedRevision;
  if (typeof collectionId !== "string" || !COLLECTION_ID_PATTERN.test(collectionId)) return refuse("INPUT_INVALID");
  if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0) return refuse("INPUT_INVALID");

  // Existence and the viewer's scope in one check: a collection the person cannot read is not found, and a
  // check that could not answer is a failed deciding read, not "no revision".
  let scope: Awaited<ReturnType<typeof memberCollectionScopeRefusal>>;
  try {
    scope = await memberCollectionScopeRefusal(principal, collectionId);
  } catch {
    return READ_FAILED;
  }
  if (scope !== null) return scope.code === SCOPE_DENIED.code ? refuse("NOT_FOUND") : UNAVAILABLE;

  let active: Awaited<ReturnType<typeof getFoundationActiveWorld>>;
  try {
    active = await getFoundationActiveWorld(principal.workspaceKey, collectionId);
  } catch {
    return UNAVAILABLE;
  }
  // Expected-revision 0 is the first activation: no active pointer is the state it names, not a missing collection.
  const currentRevision = active.ok ? active.world.revision : active.code === "ACTIVE_WORLD_NOT_FOUND" ? 0 : null;
  if (currentRevision === null) return UNAVAILABLE;

  return {
    ok: true,
    output: {
      collectionId,
      expectedRevision,
      currentRevision,
      matches: currentRevision === expectedRevision,
      // What the person's route will do with the revision this request names.
      activation: currentRevision === expectedRevision
        ? "ready_for_person"
        : "stale_request",
      performed: false,
      requiresPerson: true,
      where: activationLink(collectionId),
    },
  };
}

// ---- get_job ---------------------------------------------------------------------------------------------------

const GET_JOB_SCHEMA = object({ jobId: { type: "string", pattern: JOB_ID.source } }, ["jobId"]);

/**
 * `get_job`: one compile job, with the durable monotonic sequence the contract's result envelope names.
 *
 * `get_compile_job` on the nine-tool surface answers state, counts and blockers; the ledger's sequence is not in
 * it, and adding a field there would change a shipped answer that other suites pin byte for byte. This tool is the
 * Workflow MCP's own `get_job`, behind its own flag: the same job read, the same access decision, plus the highest
 * `event_sequence` the events route would resume from. A job whose ledger cannot be read is UNAVAILABLE, never a
 * job reported with no progress: a caller resuming from an invented number would skip frames.
 */
async function getJob({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const input = exact(args, ["jobId"]);
  if (!input || !text(input.jobId, JOB_ID)) return refuse("INPUT_INVALID");
  const { jobId } = input;
  const read = await deciding(() => readCompileJob(principal.workspaceKey, jobId));
  if (!read?.ok) return read?.code === "COMPILE_JOB_NOT_FOUND" ? NOT_FOUND : READ_FAILED;
  const job = read.value;
  if (job.workspaceKey !== principal.workspaceKey) return NOT_FOUND;
  const readable = await access(principal, job.documentIds);
  if (readable !== "readable") return readable === "denied" ? NOT_FOUND : READ_FAILED;
  const sequence = await readLatestCompileJobSequence(principal.workspaceKey, job.jobId);
  if (!sequence.ok) return UNAVAILABLE;
  return {
    ok: true,
    output: {
      jobId: job.jobId, state: job.state, sequence: sequence.sequence, events: `/api/compile-jobs/${job.jobId}/events`,
      collectionId: job.collectionId, documentsTotal: job.documentsTotal, documentsReady: job.documentsReady,
      blocked: job.blocked.map((blocker) => ({ documentId: blocker.documentId, kind: blocker.kind, reason: blocker.reason })),
      blockedResolution: job.blockedResolution, resting: isRestingCompileState(job.state),
    },
  };
}

const GET_JOB: AgentTool = {
  name: "get_job",
  mode: "read",
  scope: "agent:read",
  annotations: READ,
  description: "One compile job: state, exact counts, blockers, and the durable sequence its progress stream resumes from.",
  inputSchema: GET_JOB_SCHEMA,
  handler: guarded("get_job", () => agentWorkflowV36ToolsEnabled(), getJob),
};

const REQUEST_ACTIVATION: AgentTool & { stage: () => boolean } = {
  name: "request_activation",
  mode: "read",
  scope: "agent:read",
  annotations: READ,
  description: "Checks the revision one World activation must name and whether it is still current, and says where the person activates. It activates nothing: only the person does that, in the TAVONEL app.",
  inputSchema: SCHEMA,
  stage: () => true,
  handler: guarded("request_activation", () => agentWorkflowV36ToolsEnabled(), requestActivation),
};

export const WORKFLOW_V36_AGENT_TOOLS: readonly AgentTool[] = [GET_JOB, REQUEST_ACTIVATION];

/** The W36-11 workflow tools this workspace has right now: none unless this surface's own flag holds. */
export const workflowV36AgentToolsFor = (workspaceKey: string, env: Readonly<Record<string, string | undefined>> = process.env): readonly AgentTool[] =>
  (agentWorkflowV36ToolsEnabled(env) && workspaceKey.length > 0 ? WORKFLOW_V36_AGENT_TOOLS : []);
