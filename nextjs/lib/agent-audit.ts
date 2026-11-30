import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";

/*
  The agent consent audit as durable rows (WO-AGENT-OAUTH-2 B2; migration 20261130010000_agent_consent_audit.sql).
  One row of foundation_developer_audit_events per consent decision, disconnect and proposal decision of an agent, the
  ledger that already holds api_key_created / api_key_rotated / api_key_revoked. Until now these were console lines.

  A row names the person (actor_user_id), the target (a grant or proposal id; a client hash for a refusal) and a small
  details object. It never holds a token, a code, a prompt, document text or an email (the table's own CHECK refuses the
  key names that look like secrets; this module refuses anything but short scalar details).

  Contract: `recordAgentAudit` never throws. `{ ok: false }` means the row is NOT durable. Callers decide what that means:
  an approval and a confirmation (an authority or an effect for the agent) are refused without the row; a refusal,
  a disconnect and an undo are never blocked by it (they only reduce what the agent can do or have already happened,
  and are recorded in their own tables), and log `agent_audit_write_failed` instead.
*/

export const AGENT_AUDIT_ACTIONS = [
  "agent_consent_approved", "agent_consent_denied", "agent_grant_disconnected",
  "agent_proposal_confirmed", "agent_proposal_rejected", "agent_proposal_undone",
] as const;
export type AgentAuditAction = (typeof AGENT_AUDIT_ACTIONS)[number];

const WORKSPACE_KEY = /^pilot-[A-Za-z0-9]{1,16}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Scalar = string | number | boolean | null | readonly string[];
export type AgentAuditEvent = Readonly<{
  workspaceKey: string; action: AgentAuditAction; targetId: string; actorUserId: string; details: Readonly<Record<string, Scalar>>;
}>;
export type AgentAuditResult = { ok: true } | { ok: false; code: "AGENT_AUDIT_NOT_RECORDED" | "AGENT_AUDIT_RATE_LIMITED" };
/**
 * Review N2: a refusal at the consent screen is the one row a person can write as often as they like (approve and the proposal rows are bounded by
 * grants, proposals and the once-only index). So it is capped per person per window, counted from the ledger's own rows as lib/activation-rate-limit.ts
 * counts its own: the deny is still answered, only the row is not written past the cap. Start values, uncalibrated.
 */
export const AGENT_DENY_AUDIT_PER_HOUR = 20;
export const AGENT_DENY_AUDIT_WINDOW_MS = 3_600_000;
const NOT_RECORDED: AgentAuditResult = { ok: false, code: "AGENT_AUDIT_NOT_RECORDED" };

/** One structured line when a row could not be written: the action and the reason, nothing that names a person. */
function logFailure(action: string, reason: string) {
  try { console.warn(JSON.stringify({ event: "agent_audit_write_failed", action, reason })); } catch { /* telemetry never breaks an answer */ }
}

/**
 * `recordAgentAudit` for an action a person can repeat at will: at most `perHour` rows of this action by this person in this workspace per window.
 * A ledger that cannot be counted is a refusal to write (an unbounded writer is what the cap is for). Count and insert are two calls, so
 * simultaneous requests can overshoot by their number; the ceiling is for a flood, not an exact quota.
 */
export async function recordAgentAuditLimited(event: AgentAuditEvent, perHour = AGENT_DENY_AUDIT_PER_HOUR, now = Date.now()): Promise<AgentAuditResult> {
  try {
    const config = readSupabaseAdminConfig();
    if (!config || !WORKSPACE_KEY.test(event.workspaceKey) || !UUID.test(event.actorUserId)) { logFailure(String(event.action), "limit_unavailable"); return NOT_RECORDED; }
    const query = new URLSearchParams({
      workspace_key: `eq.${event.workspaceKey}`, action: `eq.${event.action}`, actor_user_id: `eq.${event.actorUserId}`,
      created_at: `gte.${new Date(now - AGENT_DENY_AUDIT_WINDOW_MS).toISOString()}`, select: "event_id", limit: String(perHour),
    });
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_developer_audit_events?${query}`);
    const rows = response.ok ? await response.json().catch(() => null) as unknown : null;
    if (!Array.isArray(rows)) { logFailure(event.action, "limit_unavailable"); return NOT_RECORDED; }
    if (rows.length >= perHour) { logFailure(event.action, "rate_limited"); return { ok: false, code: "AGENT_AUDIT_RATE_LIMITED" }; }
  } catch {
    logFailure(String(event?.action), "limit_unavailable");
    return NOT_RECORDED;
  }
  return recordAgentAudit(event);
}

/** Writes one row; `{ ok: true }` only when it is durable (or already there). */
export async function recordAgentAudit(event: AgentAuditEvent): Promise<AgentAuditResult> {
  try {
    if (!(AGENT_AUDIT_ACTIONS as readonly string[]).includes(event.action) || !WORKSPACE_KEY.test(event.workspaceKey) || !UUID.test(event.actorUserId)
      || event.targetId.length < 1 || event.targetId.length > 128) {
      logFailure(String(event.action), "invalid_event");
      return NOT_RECORDED;
    }
    const details = JSON.stringify(event.details);
    if (details.length > 2_048) { logFailure(event.action, "details_too_large"); return NOT_RECORDED; }
    const config = readSupabaseAdminConfig();
    if (!config) { logFailure(event.action, "store_not_configured"); return NOT_RECORDED; }
    const response = await supabaseAdminRequest(config, "/rest/v1/foundation_developer_audit_events", {
      method: "POST",
      headers: { prefer: "return=minimal" },
      body: JSON.stringify({
        workspace_key: event.workspaceKey, action: event.action, target_id: event.targetId, actor_user_id: event.actorUserId,
        actor_key_id: null, details: JSON.parse(details) as unknown,
      }),
    });
    if (response.ok) return { ok: true };
    // 23505 on the once-only index: the row for this (workspace, action, target) is already there. A foreign-key 409 is not that.
    if (response.status === 409 && (await response.json().catch(() => null) as { code?: unknown } | null)?.code === "23505") return { ok: true };
    logFailure(event.action, `store_status_${response.status}`);
    return NOT_RECORDED;
  } catch {
    logFailure(String(event?.action), "store_unreachable");
    return NOT_RECORDED;
  }
}
