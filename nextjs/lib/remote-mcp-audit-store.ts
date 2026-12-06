import { REMOTE_MCP_AUDIT_SCHEMA, type RemoteMcpAuditRecord } from "./remote-mcp";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";

/*
  WO-MCP-3H (R16): the remote MCP's audit as durable rows, behind TAVONEL_REMOTE_MCP_AUDIT_TABLE (exactly "true").

  The log line (lib/remote-mcp.ts `recordRemoteMcpAudit`) is always written and is unchanged; this module writes the
  same record to public.foundation_mcp_audit_events (migration 20261130014000), through public.record_mcp_audit_event.
  A call with no verified workspace -- unauthenticated, a bad token, a foreign origin, a malformed request -- is not
  stored one by one (an anonymous caller could fill the table): the function counts it in a five-minute rollup instead.

  What a row holds: the request id, the workspace key and its 12-hex ref (the one the log line carries), the JSON-RPC
  method, the tool's name from the closed tables, the HTTP status, the outcome from the closed set, the constant code and
  the worst upstream status. It cannot hold a token, an argument, a query, a document or a result: this function accepts
  no field that could, every text column is a closed set or a pattern, and the table has no free-text column.

  Contract: `persistRemoteMcpAudit` never throws and never delays an answer (the route schedules it after the response).
  `{ ok: false }` means the row is NOT durable: one `remote_mcp_audit_store_failed` line is written, which the alert rules
  count. A failed write never fails the call it describes: this surface is read-only, so the audit is evidence about reads,
  not a precondition of them (the agent surface, whose approvals are authority, does the opposite and refuses without its row).
*/

const WORKSPACE_KEY = /^pilot-[A-Za-z0-9]{1,16}$/;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RemoteMcpAuditPersistResult = { ok: true; stored: "event" | "rollup" } | { ok: false; code: "AUDIT_STORE_NOT_CONFIGURED" | "AUDIT_STORE_INVALID_RECORD" | "AUDIT_STORE_WRITE_FAILED" };

function failed(code: Extract<RemoteMcpAuditPersistResult, { ok: false }>["code"], reason: string): RemoteMcpAuditPersistResult {
  try { console.warn(JSON.stringify({ event: "remote_mcp_audit_store_failed", reason })); } catch { /* telemetry never breaks an answer */ }
  return { ok: false, code };
}

export async function persistRemoteMcpAudit(input: { record: RemoteMcpAuditRecord; workspaceKey: string | null; upstreamStatus?: number | null }): Promise<RemoteMcpAuditPersistResult> {
  try {
    const { record } = input;
    const workspaceKey = input.workspaceKey !== null && WORKSPACE_KEY.test(input.workspaceKey) ? input.workspaceKey : null;
    if (record.audit !== REMOTE_MCP_AUDIT_SCHEMA || !REQUEST_ID.test(record.requestId) || (workspaceKey !== null && record.workspaceRef === null)) return failed("AUDIT_STORE_INVALID_RECORD", "invalid_record");
    const config = readSupabaseAdminConfig();
    if (!config) return failed("AUDIT_STORE_NOT_CONFIGURED", "store_not_configured");
    const upstream = input.upstreamStatus ?? null;
    const response = await supabaseAdminRequest(config, "/rest/v1/rpc/record_mcp_audit_event", {
      method: "POST",
      body: JSON.stringify({
        p_request_id: record.requestId, p_workspace_key: workspaceKey, p_workspace_ref: workspaceKey === null ? null : record.workspaceRef,
        p_method: record.method, p_tool: record.tool, p_status: record.status, p_outcome: record.outcome, p_code: record.code,
        p_upstream_status: Number.isInteger(upstream) && upstream! >= 100 && upstream! <= 599 ? upstream : null,
      }),
    });
    return response.ok ? { ok: true, stored: workspaceKey === null ? "rollup" : "event" } : failed("AUDIT_STORE_WRITE_FAILED", `store_status_${response.status}`);
  } catch {
    return failed("AUDIT_STORE_WRITE_FAILED", "store_unreachable");
  }
}

/* ---------------------------------------------------------------- retention */

/** Exactly "true" lets the purge route delete anything. Off (the default) the route is an authenticated no-op. */
export const remoteMcpAuditPurgeEnabled = (env: Readonly<Record<string, string | undefined>> = process.env): boolean => env.TAVONEL_MCP_AUDIT_PURGE_ENABLED === "true";
/** How long audit events and anonymous rollup counts are kept. A start value (the database floor is 30 days and refuses less); the owner records the real number. */
export const REMOTE_MCP_AUDIT_RETENTION_DAYS = 90;

export type RemoteMcpPurgeResult = { ok: true; audit: number; rollup: number; windows: number } | { ok: false; code: "AUDIT_PURGE_NOT_CONFIGURED" | "AUDIT_PURGE_FAILED" };

/** public.purge_mcp_operational_rows with the documented cutoff, plus expired limiter windows. Counts only; never throws. */
export async function purgeRemoteMcpOperationalRows(now = Date.now()): Promise<RemoteMcpPurgeResult> {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false, code: "AUDIT_PURGE_NOT_CONFIGURED" };
  const cutoff = new Date(now - REMOTE_MCP_AUDIT_RETENTION_DAYS * 86_400_000).toISOString();
  try {
    const response = await supabaseAdminRequest(config, "/rest/v1/rpc/purge_mcp_operational_rows", {
      method: "POST",
      body: JSON.stringify({ p_audit_before: cutoff, p_rollup_before: cutoff }),
    });
    const body = response.ok ? await response.json().catch(() => null) as { audit?: unknown; rollup?: unknown; windows?: unknown } | null : null;
    const count = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);
    const [audit, rollup, windows] = [count(body?.audit), count(body?.rollup), count(body?.windows)];
    return audit === null || rollup === null || windows === null ? { ok: false, code: "AUDIT_PURGE_FAILED" } : { ok: true, audit, rollup, windows };
  } catch {
    return { ok: false, code: "AUDIT_PURGE_FAILED" };
  }
}
