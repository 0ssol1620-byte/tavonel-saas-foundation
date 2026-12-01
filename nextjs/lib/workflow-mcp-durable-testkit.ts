/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped rows and JSON-RPC bodies */
import { resolve } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { sqlOf, sqlRpc, type Sql } from "./compile-job-ledger-sql-testkit";
import type { AuditRow, AuditRpc } from "./workflow-mcp-audit";
import type { RateRpc } from "./workflow-mcp-ratelimit";
import { checkLedgerInvariants } from "./compile-job-v35-invariants";
import { Crasher, FakeStore, crashingLedger, sqlSnapshot } from "./compile-job-ledger-sql-testkit";
import type { WorkflowJobPort } from "./workflow-mcp-jobs";
import { createApprovalService, type ApprovalSession } from "./workflow-mcp-approval";
import { createMemoryAuditSink } from "./workflow-mcp-audit";
import { createDurableCompile } from "./workflow-mcp-compile";
import { createDurableState, createPostgrestRpc, type DurableRpc } from "./workflow-mcp-durable";
import { createMemoryRateLimiter } from "./workflow-mcp-ratelimit";
import { handleWorkflowRpc, type WorkflowMcpDeps } from "./workflow-mcp-tools";
import { KEY, USER, WS, DOC_A, DOC_B, WORKSPACE_EPOCH, call, makeEpochSource, principal, structured } from "./workflow-mcp-testkit";
import { shortHandle } from "./document-names";
import type { SourceCatalog } from "./workflow-mcp-sources";
import { auditLedger } from "./compile-job-ledger-sql-audit";

/*
  W35-03b test support for the durable path. Nothing here is imported by production code (it pulls in PGlite).
  - the audit/rate migration, applied and rolled back like W35-08b's testkit does for the ledger
  - `postgrestOver`: a PostgREST emulation over PGlite: POST /rest/v1/rpc/<fn> with named arguments, errors as {code: SQLSTATE, message}.
    It is how the tests drive the SAME adapter production uses (createPostgrestRpc), without a Supabase project.
*/

export const AUDIT_RATE_UP = resolve(import.meta.dirname, "../../supabase/migrations/20261201210000_v35_workflow_mcp_audit_rate.sql");
export const AUDIT_RATE_DOWN = resolve(import.meta.dirname, "../../supabase/drafts/rollback-20261201210000-v35-workflow-mcp-audit-rate.sql");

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

/* ------------------------------------------------------------------ the durable stack */

export const TEST_ENV = { TAVONEL_WORKFLOW_MCP_COHORT: "pilot-alpha" } as const;

/** The job port the durable path reads through, backed by the SAME FakeStore the job authority writes to. */
export function storeBackedJobPort(store: FakeStore, state: { sourcesDenied?: "deny" | "unavailable" | null } = {}): WorkflowJobPort {
  return {
    async checkSources() {
      if (state.sourcesDenied === "deny") return { ok: false, code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE", retryable: false };
      if (state.sourcesDenied === "unavailable") return { ok: false, code: "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE", retryable: true };
      return { ok: true };
    },
    async enqueue() { throw new Error("the durable path creates jobs through the job authority, never through this port"); },
    async read(p, jobId) {
      const job = store.jobs.get(jobId);
      if (!job || job.workspaceKey !== p.workspaceKey) return { ok: false, code: "COMPILE_JOB_NOT_FOUND", retryable: false };
      return { ok: true, job: { jobId, createdByUserId: job.createdByUserId, state: job.state, documentsTotal: job.documentsTotal, documentsReady: job.documentsReady, blocked: [], errorCode: job.errorCode, updatedAt: job.updatedAt } };
    },
    async events(p, jobId, after) {
      const job = store.jobs.get(jobId);
      if (!job || job.workspaceKey !== p.workspaceKey) return { ok: false, code: "COMPILE_JOB_NOT_FOUND", retryable: false };
      return { ok: true, events: store.events.filter((event) => event.jobId === jobId && event.sequence > after).map((event) => ({ sequence: event.sequence, state: event.state, documentsReady: 0, occurredAt: "1970-01-01T00:00:00.000Z" })) };
    },
    async cancel() { throw new Error("the durable path cancels through the job authority"); },
  };
}

export type DurableStackOptions = {
  via?: "direct" | "postgrest"; crashAt?: number; mode?: "before" | "after"; attempts?: number; noLimiter?: boolean; sources?: SourceCatalog | null;
  /** The workspace policy-epoch reader the approval screen binds with and the creation path compares with (W35-08e). Default: a scripted source at WORKSPACE_EPOCH. */
  policyEpoch?: import("./workspace-policy-epoch").PolicyEpochReader;
};

/** A catalog that knows every id: one 1 KiB PDF upload each (the tests of the money path do not care what the sources are). */
export const everySource: SourceCatalog = {
  async describe(_workspaceKey, ids) {
    return { ok: true, sources: ids.map((id) => ({ id, handle: shortHandle(id), origin: "upload" as const, provider: null, mimeType: "application/pdf", bytes: 1024, addedAt: "2026-11-29T10:00:00.000Z" })) };
  },
};

/** Everything the MCP needs, on a real SQL ledger: the compile port, the approval service, the memory audit sink and a fake job store. */
export async function makeDurableStack(db: PGlite, options: DurableStackOptions = {}) {
  const crasher = new Crasher(options.crashAt, options.mode);
  const store = new FakeStore();
  const sourceState: { sourcesDenied?: "deny" | "unavailable" | null } = {};
  let clock = Date.parse("2026-11-30T00:00:00.000Z");
  const now = () => clock;
  const rpc: DurableRpc = options.via === "postgrest" ? createPostgrestRpc(postgrestOver(db)) : { ...sqlRpc(db), ...auditRateRpc(db) };
  const durable = createDurableState(rpc, { ledgerAttempts: options.attempts });
  const jobs = storeBackedJobPort(store, sourceState);
  const audit = createMemoryAuditSink();
  const limiter = createMemoryRateLimiter(now);
  const epochs = makeEpochSource({ [WS]: WORKSPACE_EPOCH });
  const policyEpoch = options.policyEpoch ?? epochs.reader;
  const compile = createDurableCompile({ ledger: crashingLedger(durable.ledger, crasher), tombstones: durable.tombstones, store: store.port(crasher), jobs, now, connectorViewerEnabled: () => false, policyEpoch });
  const approvals = createApprovalService({ key: KEY, now, ledger: durable.ledger, tombstones: durable.tombstones, audit, limiter: options.noLimiter ? null : limiter, sources: options.sources === undefined ? everySource : options.sources, env: TEST_ENV, policyEpoch });
  const deps: WorkflowMcpDeps = {
    key: KEY, now, jobs, idempotency: durable.idempotency, compile,
    approvals: { async reserve() { throw new Error("in-memory approvals must not be reached on the durable path"); }, async commit() { throw new Error("unreachable"); }, async release() { throw new Error("unreachable"); } },
  };
  const session = (over: Partial<ApprovalSession> = {}): ApprovalSession => ({ userId: USER, workspaceKey: WS, role: "owner", authorizationRevision: 7, accessSource: "paid", ...over });

  /** The model plans; the person approves on the trusted screen (the real service); the model gets the receipt and quote id. */
  async function planAndApprove(over: { docs?: string[]; purpose?: string; cap?: number; ttl?: number; who?: Partial<ApprovalSession> } = {}) {
    const planned = structured(await handleWorkflowRpc(deps, principal(), call("plan_knowledge_setup", { purpose: over.purpose ?? "Support wiki for the help desk", mode: "hosted", scope_handles: over.docs ?? [DOC_A, DOC_B] })));
    const planId = planned.data.plan_id as string;
    const described = await approvals.describe(session(over.who), planId);
    if (!described.ok) throw new Error(`describe refused ${described.code}`);
    const approved = await approvals.approve(session(over.who), { planId, costCapUnits: over.cap ?? described.view.quote.units, ttlSeconds: over.ttl ?? 900, csrf: described.view.csrf });
    if (!approved.ok) throw new Error(`approve refused ${approved.code}`);
    return { planId, planDigest: planned.data.plan_digest as string, view: described.view, receipt: approved.approvalReceiptId, quoteId: approved.quoteId, approved };
  }
  const requestCompile = async (granted: { planDigest: string; receipt: string; quoteId: string }, key = "idem-key-0001", over: Record<string, unknown> = {}, who = principal()) =>
    structured(await handleWorkflowRpc(deps, who, call("request_compile", { plan_digest: granted.planDigest, quote_id: granted.quoteId, approval_receipt_id: granted.receipt, idempotency_key: key, ...over })));

  /** The ledger as stored, audited by W35-08's invariants (pure) AND W35-08b's SQL audit query. */
  async function audited() {
    const state = await sqlSnapshot(db);
    return { state, pure: checkLedgerInvariants(state), sql: await auditLedger(db) };
  }
  return { db, rpc, durable, store, crasher, jobs, audit, limiter, compile, approvals, deps, session, epochs, policyEpoch, planAndApprove, requestCompile, audited, sourceState, advance: (ms: number) => { clock += ms; }, now };
}
export type DurableStack = Awaited<ReturnType<typeof makeDurableStack>>;
export { DOC_A, DOC_B, KEY, USER, WS };
