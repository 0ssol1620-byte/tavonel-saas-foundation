/*
  W36-11 — the durable plan row.

  A preflight answer is only useful if a later request can point at it, so the plan is stored before its
  digest is returned. The row also carries the one control this contract needs that the receipt cannot:
  a plan is approved once and requested once. The approve and request updates are compare-and-swap on the
  state column, so two callers cannot both turn the same approval into two compile jobs.

    preflighted --approve--> approved --request--> requested

  The table is created by supabase/migrations/20261209010000_v36_workflow_plans_and_ontology.sql, which the
  DB rehearsal applies to a throwaway Postgres and which the hosted project has not been given yet. A database
  without it answers PLAN_STORE_NOT_CONFIGURED and every route that reads this module refuses with 503 rather
  than pretending a plan exists.
*/

import { readSupabaseAdminConfig, supabaseAdminRequest } from "../supabase-admin";
import { compilePlanDigest, createCompilePlan, type CompilePlan } from "./compile-plan";

export type CompilePlanState = "preflighted" | "approved" | "requested";

export type CompilePlanRecord = Readonly<{
  workspaceKey: string;
  planDigest: string;
  plan: CompilePlan;
  state: CompilePlanState;
  collectionId: string;
  jobId: string | null;
  approvedAt: string | null;
  approvedByUserId: string | null;
  expiresAt: string;
  createdAt: string;
}>;

export type CompilePlanStoreError =
  | "PLAN_STORE_NOT_CONFIGURED" | "PLAN_STORE_READ_FAILED" | "PLAN_STORE_WRITE_FAILED"
  | "PLAN_NOT_FOUND" | "PLAN_NOT_PENDING" | "PLAN_EXPIRED" | "PLAN_CONFLICT";

export type CompilePlanStoreResult<T> = { ok: true; value: T } | { ok: false; code: CompilePlanStoreError };

const TABLE = "/rest/v1/v36_compile_plans";
const STATES: readonly string[] = ["preflighted", "approved", "requested"];
const JOB_ID = /^cjob-[a-f0-9]{32}$/;

const fail = <T>(code: CompilePlanStoreError): CompilePlanStoreResult<T> => ({ ok: false, code });

type Row = Record<string, unknown>;

function toRecord(row: Row): CompilePlanRecord | null {
  const workspaceKey = row.workspace_key;
  const planDigest = row.plan_digest;
  const state = row.state;
  const collectionId = row.collection_id;
  const expiresAt = row.expires_at;
  const createdAt = row.created_at;
  if (typeof workspaceKey !== "string" || typeof planDigest !== "string" || typeof state !== "string") return null;
  if (!STATES.includes(state)) return null;
  if (typeof collectionId !== "string" || typeof expiresAt !== "string" || typeof createdAt !== "string") return null;
  const built = createCompilePlan(row.plan);
  if (!built.ok) return null;
  // The stored digest is recomputed from the stored plan: a row edited in place is not a plan this module reads.
  if (compilePlanDigest(built.plan) !== planDigest) return null;
  if (built.plan.workspaceKey !== workspaceKey || built.plan.collectionId !== collectionId) return null;
  return {
    workspaceKey,
    planDigest,
    plan: built.plan,
    state: state as CompilePlanState,
    collectionId,
    jobId: typeof row.job_id === "string" ? row.job_id : null,
    approvedAt: typeof row.approved_at === "string" ? row.approved_at : null,
    approvedByUserId: typeof row.approved_by_user_id === "string" ? row.approved_by_user_id : null,
    expiresAt,
    createdAt,
  };
}

async function readRows(response: Response): Promise<Row[] | null> {
  const body = await response.json().catch(() => null);
  return Array.isArray(body) ? body as Row[] : null;
}

const instant = (value: Date) => value.toISOString();

export async function readCompilePlan(workspaceKey: string, planDigest: string): Promise<CompilePlanStoreResult<CompilePlanRecord>> {
  const config = readSupabaseAdminConfig();
  if (!config) return fail("PLAN_STORE_NOT_CONFIGURED");
  const query = new URLSearchParams({
    workspace_key: `eq.${workspaceKey}`, plan_digest: `eq.${planDigest}`, select: "*", limit: "1",
  });
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `${TABLE}?${query}`);
  } catch {
    return fail("PLAN_STORE_READ_FAILED");
  }
  if (!response.ok) return fail("PLAN_STORE_READ_FAILED");
  const rows = await readRows(response);
  if (rows === null) return fail("PLAN_STORE_READ_FAILED");
  if (rows.length === 0) return fail("PLAN_NOT_FOUND");
  const record = toRecord(rows[0]!);
  return record === null ? fail("PLAN_STORE_READ_FAILED") : { ok: true, value: record };
}

/**
 * Stores a plan under its digest. A digest that already has a row is not an error if it is the same plan
 * (the same bytes produce the same digest), so the second preflight of one scope answers the first plan
 * rather than making a second one. A digest collision would be a different plan under the same digest, and
 * is refused as a conflict rather than overwritten.
 */
export async function insertCompilePlan(
  plan: CompilePlan,
  planDigest: string,
  createdByUserId: string,
): Promise<CompilePlanStoreResult<{ created: boolean; record: CompilePlanRecord }>> {
  const config = readSupabaseAdminConfig();
  if (!config) return fail("PLAN_STORE_NOT_CONFIGURED");
  const existing = await readCompilePlan(plan.workspaceKey, planDigest);
  if (existing.ok) return { ok: true, value: { created: false, record: existing.value } };
  if (existing.code !== "PLAN_NOT_FOUND") return existing;

  let response: Response;
  try {
    response = await supabaseAdminRequest(config, TABLE, {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        workspace_key: plan.workspaceKey,
        plan_digest: planDigest,
        plan,
        state: "preflighted",
        collection_id: plan.collectionId,
        expires_at: plan.expiresAt,
        created_at: plan.createdAt,
        created_by_user_id: createdByUserId,
      }),
    });
  } catch {
    return fail("PLAN_STORE_WRITE_FAILED");
  }
  // Another writer inserted the same digest between the read and this insert: one row exists, which is the point.
  if (response.status === 409) {
    const again = await readCompilePlan(plan.workspaceKey, planDigest);
    return again.ok ? { ok: true, value: { created: false, record: again.value } } : fail("PLAN_CONFLICT");
  }
  if (!response.ok) return fail("PLAN_STORE_WRITE_FAILED");
  const rows = await readRows(response);
  if (rows === null || rows.length !== 1) return fail("PLAN_STORE_WRITE_FAILED");
  const record = toRecord(rows[0]!);
  return record === null ? fail("PLAN_STORE_WRITE_FAILED") : { ok: true, value: { created: true, record } };
}

/**
 * `preflighted` -> `approved`, only while the plan has not expired. Zero rows is classified afterwards by
 * one read, because "already approved", "already requested", "not found" and "expired" are four different
 * answers to the person, and a CAS that only said "no" would flatten them.
 */
export async function approveCompilePlan(input: Readonly<{
  workspaceKey: string; planDigest: string; approvedByUserId: string; now: Date;
}>): Promise<CompilePlanStoreResult<CompilePlanRecord>> {
  const config = readSupabaseAdminConfig();
  if (!config) return fail("PLAN_STORE_NOT_CONFIGURED");
  const query = new URLSearchParams({
    workspace_key: `eq.${input.workspaceKey}`, plan_digest: `eq.${input.planDigest}`,
    state: "eq.preflighted", expires_at: `gt.${instant(input.now)}`, select: "*",
  });
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `${TABLE}?${query}`, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ state: "approved", approved_at: instant(input.now), approved_by_user_id: input.approvedByUserId }),
    });
  } catch {
    return fail("PLAN_STORE_WRITE_FAILED");
  }
  if (!response.ok) return fail("PLAN_STORE_WRITE_FAILED");
  const rows = await readRows(response);
  if (rows === null) return fail("PLAN_STORE_WRITE_FAILED");
  if (rows.length === 1) {
    const record = toRecord(rows[0]!);
    return record === null ? fail("PLAN_STORE_WRITE_FAILED") : { ok: true, value: record };
  }
  const current = await readCompilePlan(input.workspaceKey, input.planDigest);
  if (!current.ok) return current;
  if (Date.parse(current.value.expiresAt) <= input.now.getTime()) return fail("PLAN_EXPIRED");
  return fail("PLAN_NOT_PENDING");
}

/**
 * `approved` -> `requested`, carrying the job id. This is the row that makes an approval single-use: the
 * second request finds `requested` and is a conflict, however valid its receipt.
 */
export async function bindCompilePlanJob(input: Readonly<{
  workspaceKey: string; planDigest: string; jobId: string; now: Date;
}>): Promise<CompilePlanStoreResult<CompilePlanRecord>> {
  if (!JOB_ID.test(input.jobId)) return fail("PLAN_CONFLICT");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("PLAN_STORE_NOT_CONFIGURED");
  const query = new URLSearchParams({
    workspace_key: `eq.${input.workspaceKey}`, plan_digest: `eq.${input.planDigest}`,
    state: "eq.approved", expires_at: `gt.${instant(input.now)}`, select: "*",
  });
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `${TABLE}?${query}`, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ state: "requested", job_id: input.jobId }),
    });
  } catch {
    return fail("PLAN_STORE_WRITE_FAILED");
  }
  if (!response.ok) return fail("PLAN_STORE_WRITE_FAILED");
  const rows = await readRows(response);
  if (rows === null) return fail("PLAN_STORE_WRITE_FAILED");
  if (rows.length === 1) {
    const record = toRecord(rows[0]!);
    return record === null ? fail("PLAN_STORE_WRITE_FAILED") : { ok: true, value: record };
  }
  const current = await readCompilePlan(input.workspaceKey, input.planDigest);
  if (!current.ok) return current;
  // A row already carrying this job is the same request arriving twice: the answer is that job, not a second one.
  if (current.value.state === "requested" && current.value.jobId === input.jobId) return { ok: true, value: current.value };
  return fail("PLAN_CONFLICT");
}
