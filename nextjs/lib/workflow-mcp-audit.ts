import { createHash } from "node:crypto";
import { WORKFLOW_RATE_CLASSES, bucketOf } from "./workflow-mcp-ratelimit";

/*
  W35-03b (R7): the audit sink of the Workflow Control MCP. One append-only row per security-relevant event: consent, token,
  approval and tool call. A row names WHAT happened (an event name, a constant outcome code), to WHICH workspace, by a HASHED actor.
  It never carries a token, an approval receipt, a document id, a path or free text; the database columns refuse those shapes
  (supabase/migrations/20261221150300_v35_workflow_mcp_audit_rate.sql), so a bug here cannot write one.

  Fail closed: an effectful step calls `auditRequired` BEFORE it acts and refuses to act when the sink cannot record. An outcome
  line afterwards is best effort (the effect already happened) and is also written to the server log as one constant line.
*/

export type AuditEventName =
  | "oauth_registered" | "oauth_consent_granted" | "oauth_consent_denied" | "oauth_token_issued" | "oauth_code_replayed" | "oauth_token_revoked"
  | "approval_described" | "approval_issued" | "approval_denied" | "approval_revoked" | "approval_refused" | "source_root_granted"
  | "tool_call" | "rate_limited" | "auth_refused";

export type AuditEvent = {
  event: AuditEventName;
  phase?: "attempt" | "outcome";
  workspaceKey?: string | null;
  /** The user id: stored only as a hash. */
  actor?: string | null;
  tool?: string | null;
  state?: string | null;
  code?: string | null;
  /** A hex digest naming the subject (a token id hash, an approval hash): never the value itself. */
  ref?: string | null;
};

export type AuditRow = { event: string; phase: string; workspaceKey: string | null; actorRef: string | null; tool: string | null; state: string | null; code: string | null; ref: string | null };
export type AuditRpc = { recordAudit(row: AuditRow): Promise<unknown> };
export type AuditSink = { record(event: AuditEvent): Promise<void> };

export const actorRef = (userId: string): string => createHash("sha256").update(`wf-actor\n${userId}`).digest("hex").slice(0, 32);

const rowOf = (event: AuditEvent): AuditRow => ({
  event: event.event, phase: event.phase ?? "outcome", workspaceKey: event.workspaceKey ?? null,
  actorRef: event.actor ? actorRef(event.actor) : null, tool: event.tool ?? null, state: event.state ?? null, code: event.code ?? null, ref: event.ref ?? null,
});

/** Throws when the row cannot be written (the database refuses a malformed row, or is unreachable). */
export function createSqlAuditSink(rpc: AuditRpc): AuditSink {
  return { async record(event) { await rpc.recordAudit(rowOf(event)); } };
}

export function createMemoryAuditSink(): AuditSink & { rows: AuditRow[] } {
  const rows: AuditRow[] = [];
  return { rows, async record(event) { rows.push(rowOf(event)); } };
}

/** true when the event was recorded. Never throws: a caller that gets false refuses the effect. */
export async function auditRequired(sink: AuditSink | null | undefined, event: AuditEvent): Promise<boolean> {
  if (!sink) return false;
  try {
    await sink.record(event);
    return true;
  } catch {
    try { console.error(JSON.stringify({ event: "workflow_mcp_audit_unrecorded", audit_event: event.event })); } catch { /* the log never breaks an answer */ }
    return false;
  }
}

/**
 * A refusal that can repeat without bound (a rate limit hit again and again) is written once per window per subject: the limiter says
 * whether this refusal is the first. The rest are counted in the rate windows, which are bounded and purged. Never throws; a limiter
 * that cannot answer writes nothing (the append-only table must not be the thing that grows).
 */
export async function auditSampled(sink: AuditSink | null | undefined, limiter: { consume(bucket: string, limit: number, windowSeconds: number): Promise<{ allowed: boolean }> } | null | undefined, subject: readonly string[], event: AuditEvent): Promise<void> {
  if (!sink || !limiter) return;
  try {
    const { limit, windowSeconds } = WORKFLOW_RATE_CLASSES.refusalAudit;
    if ((await limiter.consume(bucketOf(["audit-sample", ...subject]), limit, windowSeconds)).allowed) await auditOutcome(sink, event);
  } catch { /* sampling never breaks an answer */ }
}

/** Best effort, for the outcome after the effect: a failure is a constant log line, never an error to the caller. */
export async function auditOutcome(sink: AuditSink | null | undefined, event: AuditEvent): Promise<void> {
  await auditRequired(sink, { ...event, phase: event.phase ?? "outcome" });
}
