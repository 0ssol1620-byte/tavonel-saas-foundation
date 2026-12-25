import { INPUT_INVALID, READ, UNAVAILABLE, exact, object, type AgentTool, type AgentToolContext, type AgentToolResult } from "./agent-mcp-tools";
import { createSupabaseJevGateStore, jevRoutingStatus, type JevGateStore } from "./jev-gate-control-plane";
import { MAX_DOCUMENT_TYPES, MAX_DOCUMENT_TYPE_CHARS, MAX_GOAL_CHARS, ONBOARDING_FLAG, recommendOnboarding } from "./onboarding-goal-recommend";

/*
  Jev routing status for an agent, behind TAVONEL_JEV_AGENT_STATUS_TOOL_ENABLED (exactly "true"). Off (the default) the tool
  table, tools/list and the manifest are unchanged. Read-only: the mode, this workspace's admission and today's cap usage and
  active-mode page counts. It cannot change the mode; that stays an operator's database act.

  recommend_world_template (J12) is behind its own flag, same rule. It reads and writes no workspace data.
*/

type Env = Readonly<Record<string, string | undefined>>;
export const JEV_STATUS_TOOL_FLAG = "TAVONEL_JEV_AGENT_STATUS_TOOL_ENABLED";

export async function jevRoutingStatusResult(store: JevGateStore, workspaceKey: string, now: Date): Promise<AgentToolResult> {
  const status = await jevRoutingStatus({ store, workspaceKey, now });
  return { ok: true, output: status };
}

const getJevRoutingStatus = async ({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> => {
  if (!exact(args, [])) return INPUT_INVALID;
  try {
    return await jevRoutingStatusResult(createSupabaseJevGateStore(), principal.workspaceKey, new Date());
  } catch {
    return UNAVAILABLE;
  }
};

const recommendWorldTemplate = async (_context: AgentToolContext, args: unknown): Promise<AgentToolResult> => {
  const result = await recommendOnboarding(args);
  if (result.status === "INVALID_INPUT") return INPUT_INVALID;
  return result.status === "DISABLED" ? UNAVAILABLE : { ok: true, output: result };
};

const JEV_STATUS_TOOLS: readonly AgentTool[] = [
  { name: "get_jev_routing_status", mode: "read", scope: "agent:read", annotations: READ, handler: getJevRoutingStatus,
    description: "Whether automatic OCR routing (Jev) is off, observing or active for this workspace, why not if not admitted, today's spend cap use, and how many native-text pages were sent to OCR today.",
    inputSchema: object({}) },
];

const ONBOARDING_TOOLS: readonly AgentTool[] = [
  { name: "recommend_world_template", mode: "read", scope: "agent:read", annotations: READ, handler: recommendWorldTemplate,
    description: "Suggest a starting workflow and checklist from a short goal and document type names. Advice only: it changes nothing. Do not send document contents.",
    inputSchema: object({
      goal: { type: "string", minLength: 1, maxLength: MAX_GOAL_CHARS },
      documentTypes: { type: "array", maxItems: MAX_DOCUMENT_TYPES, items: { type: "string", minLength: 1, maxLength: MAX_DOCUMENT_TYPE_CHARS } },
    }, ["goal"]) },
];

export const jevAgentToolsFor = (env: Env = process.env): readonly AgentTool[] => [
  ...(env[JEV_STATUS_TOOL_FLAG] === "true" ? JEV_STATUS_TOOLS : []),
  ...(env[ONBOARDING_FLAG] === "true" ? ONBOARDING_TOOLS : []),
];
