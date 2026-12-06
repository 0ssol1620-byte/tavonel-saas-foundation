import { NextResponse } from "next/server";
import { purgeRemoteMcpOperationalRows, remoteMcpAuditPurgeEnabled, REMOTE_MCP_AUDIT_RETENTION_DAYS } from "@/lib/remote-mcp-audit-store";
import { authorizeSyntheticCanary } from "@/lib/r2-synthetic-canary";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = { "Cache-Control": "no-store" };

function authorized(request: Request): boolean {
  const configured = [process.env.FOUNDATION_WORKER_SECRET, process.env.CRON_SECRET]
    .map(value => value?.trim() ?? "")
    .filter(value => value.length >= 32);
  return configured.some(secret => authorizeSyntheticCanary(request.headers.get("authorization"), secret));
}

/*
  Retention for the remote MCP's operational tables (migration 20261130014000): audit events and the anonymous rollup older
  than REMOTE_MCP_AUDIT_RETENTION_DAYS, and limiter windows older than a day.

  Same secret as the other internal workers (FOUNDATION_WORKER_SECRET / CRON_SECRET), closed when unset. A no-op, and says so,
  unless TAVONEL_MCP_AUDIT_PURGE_ENABLED is exactly "true": nothing is deleted by deploying this. It is NOT in vercel.json's
  crons (like deletions/retention, which a cron may drive with GET but none does): an operator drives it until the owner has
  recorded the retention window and agreed to one more scheduled invocation. The database refuses a cutoff inside 30 days.
  The reply is counts only; it names no workspace.
*/
async function purge(request: Request) {
  if (!authorized(request)) return NextResponse.json({ code: "REMOTE_MCP_PURGE_NOT_AUTHORIZED" }, { status: 401, headers: HEADERS });
  if (!remoteMcpAuditPurgeEnabled()) return NextResponse.json({ code: "REMOTE_MCP_PURGE_NOT_ENABLED", purged: false }, { headers: HEADERS });
  const result = await purgeRemoteMcpOperationalRows();
  if (!result.ok) return NextResponse.json({ code: result.code, purged: false }, { status: 503, headers: HEADERS });
  return NextResponse.json({ code: "OK", purged: true, retentionDays: REMOTE_MCP_AUDIT_RETENTION_DAYS, audit: result.audit, rollup: result.rollup, windows: result.windows }, { headers: HEADERS });
}

export const GET = purge;
export const POST = purge;
