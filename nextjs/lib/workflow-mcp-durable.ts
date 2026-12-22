import { createHash } from "node:crypto";
import { createSqlLedger, createSqlTombstones, type LedgerRpc, type TombstoneKind, type TombstoneRpc } from "./compile-job-ledger-sql";
import type { LedgerPort } from "./compile-job-v35";
import type { AuditRpc, AuditRow } from "./workflow-mcp-audit";
import type { RateRpc } from "./workflow-mcp-ratelimit";
import type { WorkflowAuthDeps } from "./workflow-mcp-oauth";
import type { IdempotencyBegin, IdempotencyStore } from "./workflow-mcp-store";

/*
  W35-03b (R5/R6): the DURABLE state of the Workflow Control MCP, over W35-08b's SQL ledger. Nothing here keeps state in this process:
  an approval is spent once for good (a row, a unique constraint), a job is created in the same transaction that spends it, an
  authorization code is consumed once, a token or approval is revoked by an append-only mark, and the idempotency pins are the
  ledger's own client-key pins. A second server instance, a restart or a crash anywhere between two steps sees the same answer.

  What is NOT here: the database. `DurableRpc` is the only thing the database layer provides, and production gives it the
  PostgREST-shaped adapter below (`createPostgrestRpc`) over the service-role REST endpoint; the tests give it PGlite directly and
  through a PostgREST emulation. Real Supabase is NOT ASSESSED.
*/

export type DurableRpc = LedgerRpc & TombstoneRpc & AuditRpc & RateRpc;

export const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");
/** The shape every tombstone / pin column holds. */
export const sha256Ref = (domain: string, value: string): string => `sha256:${sha256Hex(`${domain}\n${value}`)}`;

/* ------------------------------------------------------------- PostgREST */

export class WorkflowRpcError extends Error {
  constructor(readonly fn: string, readonly status: number | null, readonly code: string | undefined) { super(`WORKFLOW_RPC_FAILED ${fn}`); }
}

/**
 * `request` sends one HTTP request to the database's REST endpoint and returns the response, or null when it could not (the
 * deployment passes `supabaseAdminRequest`). A function call is POST /rest/v1/rpc/<name> with the named arguments as the body;
 * a database error answers {code: <SQLSTATE>, message}, which becomes `error.code` (the SQL ledger retries 40001 / 40P01 / 23505 on it).
 * The error text never carries the database's message: it may quote a row.
 */
export function createPostgrestRpc(request: (path: string, init: RequestInit) => Promise<Response | null>): DurableRpc {
  async function call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const response = await request(`/rest/v1/rpc/${fn}`, { method: "POST", body: JSON.stringify(args) });
    if (!response) throw new WorkflowRpcError(fn, null, undefined);
    const text = await response.text().catch(() => "");
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    if (!response.ok) {
      const code = (parsed as { code?: unknown } | null)?.code;
      throw new WorkflowRpcError(fn, response.status, typeof code === "string" ? code : undefined);
    }
    return parsed as T;
  }
  return {
    load: (request) => call("load_foundation_job_ledger_rows", { p_request: request }),
    apply: (reads, diff) => call("apply_foundation_job_ledger", { p_reads: reads, p_diff: diff }),
    record: (kind, refHash, workspaceKey, reason) => call<boolean>("record_foundation_job_tombstone", { p_kind: kind, p_ref_hash: refHash, p_workspace_key: workspaceKey, p_reason: reason }),
    exists: async (kind, refHash) => {
      const answer = await call<unknown>("foundation_job_tombstoned", { p_kind: kind, p_ref_hash: refHash });
      // Only a literal boolean is an answer: anything else (a null, an object) cannot show "not revoked".
      if (typeof answer !== "boolean") throw new WorkflowRpcError("foundation_job_tombstoned", null, undefined);
      return answer;
    },
    recordAudit: (row: AuditRow) => call("record_foundation_workflow_audit", { p_event: row }),
    consumeRate: async (bucket, limit, windowSeconds) => {
      const answer = await call<{ allowed?: unknown; count?: unknown; retryAfterSeconds?: unknown }>("consume_foundation_workflow_rate", { p_bucket: bucket, p_limit: limit, p_window_seconds: windowSeconds });
      if (!answer || typeof answer.allowed !== "boolean" || typeof answer.retryAfterSeconds !== "number") throw new WorkflowRpcError("consume_foundation_workflow_rate", null, undefined);
      return { allowed: answer.allowed, count: Number(answer.count), retryAfterSeconds: answer.retryAfterSeconds };
    },
  };
}

/* ---------------------------------------------------------- durable state */

export type DurableState = {
  ledger: LedgerPort;
  tombstones: ReturnType<typeof createSqlTombstones>;
  revocations: WorkflowAuthDeps["revocations"];
  codes: WorkflowAuthDeps["codes"];
  idempotency: IdempotencyStore;
};

const CODE_PREFIX = "code:";
const jtiRef = (jti: string) => sha256Ref("workflow-token-jti", jti);
const codeConsumedRef = (codeId: string) => sha256Ref("workflow-code-consumed", codeId);
const codeRevokedRef = (codeId: string) => sha256Ref("workflow-code-revoked", codeId);
export const approvalRevocationRef = (tokenHashHex: string) => `sha256:${tokenHashHex}`;

export function createDurableState(rpc: LedgerRpc & TombstoneRpc, options: { ledgerAttempts?: number } = {}): DurableState {
  const ledger = createSqlLedger(rpc, options.ledgerAttempts ? { maxAttempts: options.ledgerAttempts } : {});
  const tombstones = createSqlTombstones(rpc);

  const revocations: DurableState["revocations"] = {
    async revoke(id) {
      if (id.startsWith(CODE_PREFIX)) await tombstones.revoke("auth_code", codeRevokedRef(id.slice(CODE_PREFIX.length)), "REPLAYED_CODE");
      else await tombstones.revoke("token_jti", jtiRef(id), "REVOKED");
    },
    // Throws when the database cannot answer: verifyWorkflowBearer catches it and answers 503, never "not revoked".
    async isRevoked(id) {
      return id.startsWith(CODE_PREFIX)
        ? tombstones.isRevoked("auth_code", codeRevokedRef(id.slice(CODE_PREFIX.length)))
        : tombstones.isRevoked("token_jti", jtiRef(id));
    },
  };
  const codes: DurableState["codes"] = {
    // true exactly once per code id, across processes and restarts: the first insert wins.
    consume: (codeId) => tombstones.consumeOnce("auth_code", codeConsumedRef(codeId), "CONSUMED"),
  };

  /*
    Idempotency for the tools whose effect is itself idempotent against the ledger (cancel): the key is pinned to the digest of
    its first request in the ledger's own client-key table. The same key with the same request runs the effect again (it answers
    the same), the same key with another request is a conflict.
    ponytail: a pin that never became a job is evictable (the ledger keeps 256 per person), so a very old unused key can be reused
    with another request; the effect is idempotent and the actor is authenticated, so that costs a missed conflict, not a double effect.
  */
  const idempotency: IdempotencyStore = {
    async begin(scopeKey, requestDigest, _now, owner): Promise<IdempotencyBegin> {
      const pinned = sha256Ref("workflow-idempotency", scopeKey);
      const principal = owner ?? "workflow";
      return ledger.transact((state): IdempotencyBegin => {
        const found = state.clientKeys[pinned];
        if (!found) { state.clientKeys[pinned] = { digest: requestDigest, principal }; return { kind: "new" }; }
        return found.digest === requestDigest ? { kind: "new" } : { kind: "conflict" };
      });
    },
    async complete() { /* nothing to store: a replay re-runs the idempotent effect and answers the same */ },
    async abandon() { /* the pin stays: it is the key's record */ },
  };
  return { ledger, tombstones, revocations, codes, idempotency };
}

export type { TombstoneKind };
