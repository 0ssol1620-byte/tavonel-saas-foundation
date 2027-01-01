import { NextResponse } from "next/server";
import { countExpiredRemoteMcpAuditCalls, purgeRemoteMcpOperationalRows, remoteMcpAuditCutoff, remoteMcpAuditPurgeEnabled, remoteMcpAuditRetentionDays } from "@/lib/remote-mcp-audit-store";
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
  than TAVONEL_MCP_AUDIT_RETENTION_DAYS (default 90), and limiter windows older than a day.

  Same secret as the other internal workers (FOUNDATION_WORKER_SECRET / CRON_SECRET), closed when unset. Dry run by default:
  unless TAVONEL_MCP_AUDIT_PURGE_ENABLED is exactly "true", or when the URL has ?dryRun, it deletes nothing and answers what
  is past the cutoff. vercel.json drives it daily with GET, so deploying this deletes nothing until the owner sets the flag.
  The database refuses a cutoff inside 30 days. The reply and the log line are counts only; they name no workspace.
*/
async function purge(request: Request) {
  if (!authorized(request)) return NextResponse.json({ code: "REMOTE_MCP_PURGE_NOT_AUTHORIZED" }, { status: 401, headers: HEADERS });
  const retentionDays = remoteMcpAuditRetentionDays();
  if (retentionDays === null) return reply({ code: "REMOTE_MCP_PURGE_RETENTION_INVALID", purged: false }, 503);
  const enabled = remoteMcpAuditPurgeEnabled();
  if (!enabled || new URL(request.url).searchParams.has("dryRun")) {
    const expired = await countExpiredRemoteMcpAuditCalls(retentionDays);
    return reply({
      code: enabled ? "OK" : "REMOTE_MCP_PURGE_NOT_ENABLED", purged: false, dryRun: true, retentionDays,
      cutoff: remoteMcpAuditCutoff(retentionDays), expiredCalls: expired?.calls ?? null, countedSince: expired?.countedSince ?? null,
    });
  }
  const result = await purgeRemoteMcpOperationalRows(Date.now(), retentionDays);
  if (!result.ok) return reply({ code: result.code, purged: false }, 503);
  return reply({ code: "OK", purged: true, retentionDays, audit: result.audit, rollup: result.rollup, windows: result.windows });
}

/** The reply is also the one log line of a run, so what the cron did is visible without its response. */
function reply(body: Record<string, unknown>, status = 200) {
  console.info(JSON.stringify({ event: "remote_mcp_purge", status, ...body }));
  return NextResponse.json(body, { status, headers: HEADERS });
}

export const GET = purge;
export const POST = purge;
