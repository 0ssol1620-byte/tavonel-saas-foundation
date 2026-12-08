import { COLLECTION_ID_PATTERN } from "./immutable-keys";
import { memberCollectionScopeRefusal, SCOPE_DENIED } from "./member-source-scope";
import { getFoundationActiveWorld } from "./world-store";
import {
  READ, READ_FAILED, UNAVAILABLE, exact, object, refuse, type AgentTool, type AgentToolContext, type AgentToolResult,
} from "./agent-mcp-tools";
import { guarded } from "./agent-mcp-tools-guard";
import { agentWorkflowToolsEnabled } from "./agent-mcp-tools-workflow";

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

  Behind TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED, as the workflow table is: off, the name is an unknown tool.
*/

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

const REQUEST_ACTIVATION: AgentTool & { stage: () => boolean } = {
  name: "request_activation",
  mode: "read",
  scope: "agent:read",
  annotations: READ,
  description: "Checks the revision one World activation must name and whether it is still current, and says where the person activates. It activates nothing: only the person does that, in the TAVONEL app.",
  inputSchema: SCHEMA,
  stage: () => true,
  handler: guarded("request_activation", () => agentWorkflowToolsEnabled(), requestActivation),
};

export const WORKFLOW_V36_AGENT_TOOLS: readonly AgentTool[] = [REQUEST_ACTIVATION];

/** The W36-11 workflow tools this workspace has right now: none unless the workflow flag holds. */
export const workflowV36AgentToolsFor = (workspaceKey: string, env: Readonly<Record<string, string | undefined>> = process.env): readonly AgentTool[] =>
  (agentWorkflowToolsEnabled(env) && workspaceKey.length > 0 ? WORKFLOW_V36_AGENT_TOOLS : []);
