import type { AgentScope } from "./agent-access";
import { AGENT_MCP_TOOLS, agentTool, agentToolList, type AgentTool } from "./agent-mcp-tools";
import { connectAgentToolsFor } from "./agent-mcp-tools-connect";
import { jevAgentToolsFor } from "./agent-mcp-tools-jev";
import { workflowAgentToolsFor } from "./agent-mcp-tools-workflow";
import { workflowV36AgentToolsFor } from "./agent-mcp-tools-workflow-v36";

/*
  WO-CN-09 -- the one place the agent tool table and the flag-gated additions meet. Both lib/agent-mcp-tools-connect.ts and
  lib/agent-mcp-tools-workflow.ts import from lib/agent-mcp-tools.ts, so the table there cannot import them back; the route asks here.

  With every added flag off (the default) `agentToolsFor` is the nine-tool table itself, so tools/list, tools/call and the manifest are
  exactly what they were before this file existed. The additions are per workspace (stage and cohort), so the list is asked for one.
*/

type Env = Readonly<Record<string, string | undefined>>;

export function agentToolsFor(workspaceKey: string, env: Env = process.env): readonly AgentTool[] {
  const added = [...connectAgentToolsFor(workspaceKey, env), ...workflowAgentToolsFor(workspaceKey, env), ...workflowV36AgentToolsFor(workspaceKey, env), ...jevAgentToolsFor(env)];
  return added.length === 0 ? AGENT_MCP_TOOLS : [...AGENT_MCP_TOOLS, ...added];
}

/** The tool a name selects for this workspace, or null: a name outside the workspace's table is an unknown tool, whatever flag is set elsewhere. */
export function agentToolFor(name: unknown, workspaceKey: string, env: Env = process.env): AgentTool | null {
  const base = agentTool(name);
  if (base !== null) return base;
  return typeof name === "string" ? agentToolsFor(workspaceKey, env).find((tool) => tool.name === name) ?? null : null;
}

export const agentToolListFor = (workspaceKey: string, env: Env = process.env) => agentToolList(agentToolsFor(workspaceKey, env));

/**
 * The scope a resolved tool needs that the credential does not hold, or null. The route authorizes before the tool is resolved
 * (a flag-gated tool is looked up only once the workspace is known), so it asks for agent:read there and checks the tool's own scope here.
 */
export const missingToolScope = (credentialScopes: readonly AgentScope[], tool: AgentTool | null): AgentScope | null =>
  tool !== null && !credentialScopes.includes(tool.scope) ? tool.scope : null;
