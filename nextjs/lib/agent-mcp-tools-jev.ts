import { INPUT_INVALID, READ, UNAVAILABLE, exact, object, type AgentTool, type AgentToolContext, type AgentToolResult } from "./agent-mcp-tools";
import { createSupabaseJevGateStore, jevRoutingStatus, type JevGateStore } from "./jev-gate-control-plane";

/*
  Jev routing status for an agent, behind TAVONEL_JEV_AGENT_STATUS_TOOL_ENABLED (exactly "true"). Off (the default) the tool
  table, tools/list and the manifest are unchanged. Read-only: the mode, this workspace's admission and today's cap usage and
  active-mode page counts. It cannot change the mode; that stays an operator's database act.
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

const JEV_AGENT_TOOLS: readonly AgentTool[] = [
  { name: "get_jev_routing_status", mode: "read", scope: "agent:read", annotations: READ, handler: getJevRoutingStatus,
    description: "Whether automatic OCR routing (Jev) is off, observing or active for this workspace, why not if not admitted, today's spend cap use, and how many native-text pages were sent to OCR today.",
    inputSchema: object({}) },
];

export const jevAgentToolsFor = (env: Env = process.env): readonly AgentTool[] =>
  env[JEV_STATUS_TOOL_FLAG] === "true" ? JEV_AGENT_TOOLS : [];
