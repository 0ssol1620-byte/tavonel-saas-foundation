/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped rows and JSON-RPC bodies */
import { resolve } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { sqlOf, sqlRpc, type Sql } from "./compile-job-ledger-sql-testkit";
import type { AuditRow, AuditRpc } from "./workflow-mcp-audit";
import type { RateRpc } from "./workflow-mcp-ratelimit";

/*
  W35-03b test support for the durable path. Nothing here is imported by production code (it pulls in PGlite).
  - the audit/rate migration, applied and rolled back like W35-08b's testkit does for the ledger
  - `postgrestOver`: a PostgREST emulation over PGlite: POST /rest/v1/rpc/<fn> with named arguments, errors as {code: SQLSTATE, message}.
    It is how the tests drive the SAME adapter production uses (createPostgrestRpc), without a Supabase project.
*/

export const AUDIT_RATE_UP = resolve(import.meta.dirname, "../../supabase/migrations/20261201000000_v35_workflow_mcp_audit_rate.sql");
export const AUDIT_RATE_DOWN = resolve(import.meta.dirname, "../../supabase/drafts/rollback-20261201000000-v35-workflow-mcp-audit-rate.sql");

const run = async (db: Sql, sql: string) => { try { return await db.exec(sql); } catch (error) { await db.exec("rollback").catch(() => undefined); throw error; } };
export const applyAuditRateUp = (db: Sql, edit?: (sql: string) => string) => run(db, sqlOf(AUDIT_RATE_UP, edit));
export const applyAuditRateDown = (db: Sql) => run(db, sqlOf(AUDIT_RATE_DOWN));

/** The audit and rate functions, called directly on a connection. */
export const auditRateRpc = (db: Sql): AuditRpc & RateRpc => ({
  async recordAudit(row: AuditRow) {
    return (await db.query<{ r: unknown }>("select public.record_foundation_workflow_audit($1::jsonb) as r", [JSON.stringify(row)])).rows[0]!.r;
  },
  async consumeRate(bucket, limit, windowSeconds) {
    const r = (await db.query<{ r: any }>("select public.consume_foundation_workflow_rate($1, $2::integer, $3::integer) as r", [bucket, String(limit), String(windowSeconds)])).rows[0]!.r;
    return { allowed: r.allowed, count: r.count, retryAfterSeconds: r.retryAfterSeconds };
  },
});

const SIGNATURES: Record<string, Array<[name: string, cast: string]>> = {
  load_foundation_job_ledger_rows: [["p_request", "jsonb"]],
  apply_foundation_job_ledger: [["p_reads", "jsonb"], ["p_diff", "jsonb"]],
  record_foundation_job_tombstone: [["p_kind", "text"], ["p_ref_hash", "text"], ["p_workspace_key", "text"], ["p_reason", "text"]],
  foundation_job_tombstoned: [["p_kind", "text"], ["p_ref_hash", "text"]],
  record_foundation_workflow_audit: [["p_event", "jsonb"]],
  consume_foundation_workflow_rate: [["p_bucket", "text"], ["p_limit", "integer"], ["p_window_seconds", "integer"]],
};

/** What the production adapter calls: (path, init) => Response | null. A failure comes back as PostgREST does: {code, message}. */
export function postgrestOver(db: Pick<PGlite, "query"> | Sql, onCall?: (path: string, body: unknown) => void, hooks: { before?: (fn: string) => Promise<void> | void } = {}) {
  return async (path: string, init: RequestInit): Promise<Response | null> => {
    onCall?.(path, init.body);
    const fn = path.replace("/rest/v1/rpc/", "");
    const signature = SIGNATURES[fn];
    if (!signature || init.method !== "POST") return new Response(JSON.stringify({ code: "PGRST202", message: "no such function" }), { status: 404 });
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    await hooks.before?.(fn);
    const params = signature.map(([name, cast]) => {
      const value = body[name];
      return value === null || value === undefined ? null : cast === "jsonb" ? JSON.stringify(value) : String(value);
    });
    const call = `select public.${fn}(${signature.map(([name, cast], index) => `${name} => $${index + 1}::${cast}`).join(", ")}) as r`;
    try {
      const rows = (await (db as Sql).query<{ r: unknown }>(call, params)).rows;
      return new Response(JSON.stringify(rows[0]?.r ?? null), { status: 200, headers: { "content-type": "application/json" } });
    } catch (error) {
      const code = (error as { code?: string }).code ?? "XX000";
      const status = code === "23505" || code === "40001" || code === "40P01" ? 409 : 400;
      return new Response(JSON.stringify({ code, message: "database error", details: null, hint: null }), { status, headers: { "content-type": "application/json" } });
    }
  };
}

export { sqlRpc };
