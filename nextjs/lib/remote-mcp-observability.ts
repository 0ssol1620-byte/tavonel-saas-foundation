import type { RemoteMcpAuditOutcome } from "./remote-mcp";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";

/*
  WO-MCP-3H (R17): the remote MCP's dashboards, alerts and error budget as code.

  What this file is. The rules an operator reads (and a scheduled job evaluates) over the two things the endpoint already
  emits: the closed-set audit outcomes (the durable store of migration 20261130014000, read through
  public.summarize_mcp_audit) and the structured log events its guards write. Pure data and one pure evaluator, so a
  rule can be reviewed, tested and changed in a diff.

  What it is not. Nothing here delivers an alert, schedules itself or draws a chart: the route that would run
  `evaluateRemoteMcpAlerts` on a timer and hand a firing rule to `deliverOperationsAlert`, and a dashboard rendered from
  REMOTE_MCP_DASHBOARD, are not built (they need a hosted cron and a log drain this repository does not own; see
  receipts/WO-MCP-3F/NOTES.md "unbuilt"). A rule that has never fired in production is untested against real traffic.

  Every threshold is an uncalibrated start value (no measured traffic exists). The objective is a number to
  be argued with, not a promise: `REMOTE_MCP_SLO.availability` is the share of calls that must not end in a server-side
  failure, measured over `windowDays`, and a customer-facing claim of it needs a receipt this repository does not hold.
*/

const OUTCOMES = {
  ok: true, tool_error: true, unauthenticated: true, token_expired: true, token_invalid: true, forbidden_scope: true, forbidden_cohort: true,
  origin_refused: true, not_found: true, rate_limited: true, invalid_request: true, too_large: true, upstream_error: true, not_configured: true,
} as const satisfies Record<RemoteMcpAuditOutcome, true>;
export const REMOTE_MCP_AUDIT_OUTCOMES = Object.keys(OUTCOMES) as RemoteMcpAuditOutcome[];

/** Log events the guards write (lib/remote-mcp-limits.ts, lib/remote-mcp-audit-store.ts, app/api/mcp/route.ts). */
export const REMOTE_MCP_LOG_EVENTS = ["remote_mcp_limiter_degraded", "remote_mcp_limiter_unavailable", "remote_mcp_audit_store_failed", "remote_mcp_dispatch_threw", "remote_mcp_tool_error_redacted", "remote_mcp_call_near_timeout"] as const;
export type RemoteMcpLogEvent = (typeof REMOTE_MCP_LOG_EVENTS)[number];

export const REMOTE_MCP_SLO = Object.freeze({
  /** Share of calls that must not end in `upstream_error`. */
  availability: 0.995,
  windowDays: 28,
  /** Below this many calls in a window a ratio is not evaluated: three failures of four calls is not an incident. */
  minCallsForRatio: 20,
});

/** Budget arithmetic over one window. A window with no calls has no ratio: `null`, never a zero that reads as a measurement. */
export function remoteMcpErrorBudget(calls: number, failures: number, objective: number = REMOTE_MCP_SLO.availability) {
  if (!Number.isInteger(calls) || !Number.isInteger(failures) || calls < 0 || failures < 0 || failures > calls || !(objective > 0 && objective < 1)) {
    throw new RangeError("REMOTE_MCP_BUDGET_INPUT_INVALID");
  }
  const allowed = Math.floor(calls * (1 - objective));
  return {
    calls, failures, allowedFailures: allowed, remainingFailures: allowed - failures,
    failureRatio: calls === 0 ? null : failures / calls,
    /** 1 means the budget is exactly spent; above 1 it is overspent. null with no calls or a budget of zero failures with none yet. */
    burn: calls === 0 || allowed === 0 ? (failures > 0 ? Number.POSITIVE_INFINITY : null) : failures / allowed,
  };
}

export type AlertRule =
  | { id: string; severity: "page" | "warn"; title: string; windowMinutes: number; kind: "ratio"; numerator: readonly RemoteMcpAuditOutcome[]; threshold: number; minCalls: number; runbook: string }
  | { id: string; severity: "page" | "warn"; title: string; windowMinutes: number; kind: "outcome_count"; outcomes: readonly RemoteMcpAuditOutcome[]; threshold: number; runbook: string }
  | { id: string; severity: "page" | "warn"; title: string; windowMinutes: number; kind: "log_count"; event: RemoteMcpLogEvent; threshold: number; runbook: string };

const RUNBOOK = "docs/runbooks/REMOTE_MCP_OPERATIONS.md";
// Windows. Audit outcomes come from public.summarize_mcp_audit: per-call rows by their timestamp, and anonymous calls from the
// rollup in five-minute buckets read only when the bucket STARTS inside the window. So a count never exceeds its window; an
// anonymous count can miss up to the first five minutes of a fifteen-minute window (an alert is late, never false).
const RULES: AlertRule[] = [
  { id: "server_error_ratio", severity: "page", title: "Server-side failures above 5% of calls", windowMinutes: 15, kind: "ratio", numerator: ["upstream_error"], threshold: 0.05, minCalls: REMOTE_MCP_SLO.minCallsForRatio, runbook: `${RUNBOOK}#server-errors` },
  { id: "not_configured", severity: "page", title: "The endpoint answered not_configured (a signing secret, cohort or store is missing)", windowMinutes: 15, kind: "outcome_count", outcomes: ["not_configured"], threshold: 1, runbook: `${RUNBOOK}#not-configured` },
  { id: "rate_limited_spike", severity: "warn", title: "Rate-limited calls spiking", windowMinutes: 15, kind: "outcome_count", outcomes: ["rate_limited"], threshold: 100, runbook: `${RUNBOOK}#rate-limits` },
  { id: "auth_failure_spike", severity: "warn", title: "Unauthenticated or invalid-token calls spiking", windowMinutes: 15, kind: "outcome_count", outcomes: ["unauthenticated", "token_invalid", "token_expired"], threshold: 300, runbook: `${RUNBOOK}#auth-failures` },
  { id: "origin_refused_spike", severity: "warn", title: "Foreign-origin calls refused in bulk (DNS-rebinding probe?)", windowMinutes: 15, kind: "outcome_count", outcomes: ["origin_refused"], threshold: 50, runbook: `${RUNBOOK}#origin-refused` },
  { id: "limiter_degraded", severity: "page", title: "The limiter store failed and calls were counted per instance only (authenticated reads, registration)", windowMinutes: 5, kind: "log_count", event: "remote_mcp_limiter_degraded", threshold: 1, runbook: `${RUNBOOK}#limiter-store` },
  { id: "limiter_unavailable", severity: "page", title: "The limiter store failed and the CIMD fetch refused callers", windowMinutes: 5, kind: "log_count", event: "remote_mcp_limiter_unavailable", threshold: 1, runbook: `${RUNBOOK}#limiter-store` },
  { id: "audit_store_failed", severity: "page", title: "Audit rows are not being written", windowMinutes: 15, kind: "log_count", event: "remote_mcp_audit_store_failed", threshold: 5, runbook: `${RUNBOOK}#audit-store` },
  { id: "call_near_timeout", severity: "warn", title: "A call was still running near the 60 s function limit", windowMinutes: 15, kind: "log_count", event: "remote_mcp_call_near_timeout", threshold: 1, runbook: `${RUNBOOK}#call-timeouts` },
  { id: "dispatch_threw", severity: "warn", title: "A tool's route handler threw", windowMinutes: 15, kind: "log_count", event: "remote_mcp_dispatch_threw", threshold: 3, runbook: `${RUNBOOK}#server-errors` },
];
export const REMOTE_MCP_ALERT_RULES: readonly AlertRule[] = Object.freeze(RULES);

export type WindowCounts = {
  /** Calls per audit outcome inside the window (public.summarize_mcp_audit, summed over tools). */
  outcomes: Partial<Record<RemoteMcpAuditOutcome, number>>;
  /** Log events inside the window, by name (the log drain's count). */
  logEvents: Partial<Record<RemoteMcpLogEvent, number>>;
};
export type FiringAlert = { id: string; severity: "page" | "warn"; title: string; observed: number; threshold: number; runbook: string };

/** The rules whose condition holds over `counts`, where `counts` was measured over each rule's own window by the caller. Pure. */
export function evaluateRemoteMcpAlerts(countsFor: (windowMinutes: number) => WindowCounts, rules: readonly AlertRule[] = REMOTE_MCP_ALERT_RULES): FiringAlert[] {
  const firing: FiringAlert[] = [];
  for (const rule of rules) {
    const counts = countsFor(rule.windowMinutes);
    const sum = (names: readonly RemoteMcpAuditOutcome[]) => names.reduce((total, name) => total + (counts.outcomes[name] ?? 0), 0);
    let observed: number;
    if (rule.kind === "ratio") {
      const calls = REMOTE_MCP_AUDIT_OUTCOMES.reduce((total, name) => total + (counts.outcomes[name] ?? 0), 0);
      if (calls < rule.minCalls) continue;
      observed = sum(rule.numerator) / calls;
    } else if (rule.kind === "outcome_count") {
      observed = sum(rule.outcomes);
    } else {
      observed = counts.logEvents[rule.event] ?? 0;
    }
    if (observed >= rule.threshold) firing.push({ id: rule.id, severity: rule.severity, title: rule.title, observed, threshold: rule.threshold, runbook: rule.runbook });
  }
  return firing;
}

/** Calls per outcome from the rows public.summarize_mcp_audit returns. A row that is not in the closed set is dropped, not counted. */
export function outcomeCountsFromSummary(rows: unknown): Partial<Record<RemoteMcpAuditOutcome, number>> {
  const counts: Partial<Record<RemoteMcpAuditOutcome, number>> = {};
  if (!Array.isArray(rows)) return counts;
  for (const row of rows as Array<{ outcome?: unknown; calls?: unknown } | null>) {
    if (row === null || typeof row !== "object") continue;
    const calls = typeof row.calls === "string" ? (/^[0-9]{1,15}$/.test(row.calls) ? Number(row.calls) : Number.NaN) : row.calls;
    if (typeof row.outcome === "string" && Object.hasOwn(OUTCOMES, row.outcome) && typeof calls === "number" && Number.isSafeInteger(calls) && calls >= 0) {
      const name = row.outcome as RemoteMcpAuditOutcome;
      counts[name] = (counts[name] ?? 0) + calls;
    }
  }
  return counts;
}

/** The audit counts of one window, read through the summary function; null when the store cannot be read (never a zero). */
export async function readRemoteMcpAuditCounts(windowMinutes: number, now = Date.now()): Promise<Partial<Record<RemoteMcpAuditOutcome, number>> | null> {
  const config = readSupabaseAdminConfig();
  if (!config || !Number.isInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 7 * 24 * 60) return null;
  try {
    const response = await supabaseAdminRequest(config, "/rest/v1/rpc/summarize_mcp_audit", {
      method: "POST",
      body: JSON.stringify({ p_since: new Date(now - windowMinutes * 60_000).toISOString(), p_until: new Date(now + 1_000).toISOString() }),
    });
    return response.ok ? outcomeCountsFromSummary(await response.json().catch(() => null)) : null;
  } catch {
    return null;
  }
}

/**
 * The dashboard as data: one panel per question an operator asks of this endpoint, each with the source it reads and the
 * query to run there. `audit` panels run over the summary function; `log` panels over the log drain's structured lines
 * (`sli` is tavonel.remote_mcp_sli.v1, `audit` is tavonel.remote_mcp_audit.v1).
 */
export const REMOTE_MCP_DASHBOARD = Object.freeze({
  title: "Remote MCP",
  panels: Object.freeze([
    { id: "calls_by_outcome", title: "Calls by outcome", source: "audit", query: "select outcome, sum(calls) from public.summarize_mcp_audit(now() - interval '24 hours', now()) group by outcome order by 2 desc", unit: "calls" },
    { id: "calls_by_tool", title: "Calls by tool", source: "audit", query: "select tool, sum(calls) from public.summarize_mcp_audit(now() - interval '24 hours', now()) group by tool order by 2 desc", unit: "calls" },
    { id: "server_error_ratio", title: "Server-side failure ratio", source: "audit", query: "failures = outcome 'upstream_error'; ratio = failures / all calls, per 15 minutes", unit: "ratio" },
    { id: "error_budget", title: "Error budget, 28 days", source: "audit", query: "remoteMcpErrorBudget(calls, upstream_error calls) over summarize_mcp_audit(now() - interval '28 days'... in 7-day steps)", unit: "failures" },
    { id: "latency", title: "p50 / p95 latency", source: "log", query: "sli = 'tavonel.remote_mcp_sli.v1' | percentiles(durationMs, 50, 95) by tool", unit: "ms" },
    { id: "limiter_health", title: "Limiter store failures", source: "log", query: "event in ('remote_mcp_limiter_degraded', 'remote_mcp_limiter_unavailable') | count by event", unit: "events" },
    { id: "audit_store_health", title: "Audit write failures", source: "log", query: "event = 'remote_mcp_audit_store_failed' | count", unit: "events" },
  ]),
});
