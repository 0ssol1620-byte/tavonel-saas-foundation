import { randomUUID } from "node:crypto";
import { after } from "next/server";
import { UNAVAILABLE, refuse, type AgentToolContext, type AgentToolResult } from "./agent-mcp-tools";
import { REMOTE_MCP_AUDIT_SCHEMA, remoteMcpAuditTableEnabled, remoteMcpWorkspaceRef, type RemoteMcpAuditOutcome } from "./remote-mcp";
import { persistRemoteMcpAudit } from "./remote-mcp-audit-store";
import { checkAuthenticatedLimit } from "./remote-mcp-limits";

/*
  WO-CN-09 -- what every added agent tool (lib/agent-mcp-tools-connect.ts, lib/agent-mcp-tools-workflow.ts) runs inside.

  Rate limit: the MCP-3H limiter (lib/remote-mcp-limits.ts), enforced only while TAVONEL_REMOTE_MCP_TOOL_LIMITS is exactly "true"
  (it does nothing otherwise). The limits below are this surface's own table, passed in, so the remote MCP's documented table
  is untouched; the workspace-wide bucket is the shared one (all of a workspace's MCP calls together). A store that cannot
  count is the limiter's own failure policy (authenticated reads: counted per instance, with an alarm). A refusal is RATE_LIMITED.

  Audit: the MCP-3H audit row (lib/remote-mcp-audit-store.ts), written only while TAVONEL_REMOTE_MCP_AUDIT_TABLE is exactly "true",
  after the answer, never awaited and never able to fail the call. The row holds the tool's name from the closed table below, the
  outcome from the closed set and a constant code: no argument, no id, no result.

  Every number is an uncalibrated start value.
*/

/** Calls per workspace per minute, per added tool. */
export const AGENT_ADDED_TOOL_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  get_connect_status: 30, list_ingest_plans: 30, get_ingest_plan: 60, get_ingest_progress: 60, get_allowance: 30,
  get_pending_decisions: 30, get_knowledge_status: 30, request_disconnect: 10, cancel_compile: 10,
  get_source_status: 30, request_reprocess_source: 10, request_recover_source: 10, request_cleanup_source: 10,
  get_job: 30, request_activation: 10,
  // Guidance and one gate read: a fixed answer, and one candidate read the way get_candidate_objects reads it.
  get_upload_instructions: 30, get_review_status: 30,
  // W36-11: a plan is cut and approved far less often than a job is polled; the request is the rarer of the two.
  preflight_compile: 10, request_compile: 5,
  // W36-11: a question is a deliberate act on the person's screen; reading them back is an ordinary read.
  ask_ontology_question: 10, list_ontology_questions: 60,
});

const OUTCOME_OF_CODE: Readonly<Record<string, RemoteMcpAuditOutcome>> = {
  NOT_FOUND: "not_found", RATE_LIMITED: "rate_limited", INPUT_INVALID: "invalid_request", UNAVAILABLE: "upstream_error",
};

function persistAudit(tool: string, workspaceKey: string, result: AgentToolResult) {
  if (!remoteMcpAuditTableEnabled()) return;
  const task = () => persistRemoteMcpAudit({
    record: {
      audit: REMOTE_MCP_AUDIT_SCHEMA, requestId: randomUUID(), method: "tools/call", tool, status: 200,
      outcome: result.ok ? "ok" : OUTCOME_OF_CODE[result.code] ?? "tool_error", code: result.ok ? null : result.code, workspaceRef: remoteMcpWorkspaceRef(workspaceKey),
    },
    workspaceKey,
  });
  // ponytail: outside a request scope (unit tests) after() throws; the task then just starts now.
  try { after(task); } catch { void task().catch(() => undefined); }
}

/**
 * The handler behind its gate, limiter and audit. `available` is re-checked on every call (flag, stage, cohort): a tool the
 * workspace may not have answers exactly as an unknown id does, so a stale tool list cannot reach a handler.
 */
export function guarded(
  name: string,
  available: (workspaceKey: string) => boolean,
  handler: (context: AgentToolContext, args: unknown) => Promise<AgentToolResult>,
): (context: AgentToolContext, args: unknown) => Promise<AgentToolResult> {
  return async (context, args) => {
    const { workspaceKey } = context.principal;
    if (!available(workspaceKey)) return refuse("NOT_FOUND");
    let allowed = true;
    try { allowed = (await checkAuthenticatedLimit({ workspaceKey, tool: name, limits: AGENT_ADDED_TOOL_LIMITS })).allowed; } catch { /* the limiter's own failure policy already ran; never fail a read on it */ }
    let result: AgentToolResult;
    if (!allowed) result = refuse("RATE_LIMITED");
    else {
      try { result = await handler(context, args); } catch { result = UNAVAILABLE; }
    }
    persistAudit(name, workspaceKey, result);
    return result;
  };
}
