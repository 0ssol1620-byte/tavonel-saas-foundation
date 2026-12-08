import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { readConfig, adminRequest } = vi.hoisted(() => ({ readConfig: vi.fn(), adminRequest: vi.fn() }));

vi.mock("@/lib/supabase-admin", () => ({ readSupabaseAdminConfig: readConfig, supabaseAdminRequest: adminRequest }));

import { compilePlanDigest, createCompilePlan, type CompilePlan } from "@/lib/v36/compile-plan";
import { approveCompilePlan, bindCompilePlanJob, insertCompilePlan, readCompilePlan } from "@/lib/v36/compile-plan-store";

/*
  The plan row. Every function is a small, bounded store call; these tests hold the answers apart that a
  compare-and-swap would otherwise flatten: not found, not pending, expired, conflict.
*/

const WORKSPACE = "pilot-969dc192daa24119";
const USER = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const A = "11111111-1111-4111-8111-111111111111";
const JOB = `cjob-${"a".repeat(32)}`;
const NOW = new Date("2026-12-08T09:05:00.000Z");

function planOf(): CompilePlan {
  const built = createCompilePlan({
    workspaceKey: WORKSPACE, collectionId: "collection-cccc", documentIds: [A],
    scopeHandle: "scope-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", snapshotId: "snap-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    policyEpoch: "p7", routes: [{ routeId: "route-a", provider: "provider-a", region: "kr" }],
    costInterval: { currency: "USD", minUnits: 5, maxUnits: 5 }, budgetCap: { currency: "USD", units: 100 },
    expiresAt: "2026-12-08T09:15:00.000Z", nonce: "0123456789abcdef0123456789abcdef", createdAt: "2026-12-08T09:00:00.000Z",
  });
  if (!built.ok) throw new Error("fixture plan refused");
  return built.plan;
}

const plan = planOf();
const digest = compilePlanDigest(plan);

const row = (overrides: Record<string, unknown> = {}) => ({
  workspace_key: WORKSPACE, plan_digest: digest, plan, state: "preflighted", collection_id: "collection-cccc",
  job_id: null, approved_at: null, approved_by_user_id: null, expires_at: plan.expiresAt, created_at: plan.createdAt,
  ...overrides,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  readConfig.mockReturnValue({ url: "https://supabase.test", serviceRoleKey: "s".repeat(40) });
});

afterEach(() => vi.clearAllMocks());

describe("reading a plan row", () => {
  it("reads a stored plan back and recomputes its digest", async () => {
    adminRequest.mockResolvedValue(json([row()]));
    const read = await readCompilePlan(WORKSPACE, digest);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.planDigest).toBe(digest);
    expect(read.value.state).toBe("preflighted");
  });

  it("refuses a row whose plan was edited after it was stored", async () => {
    adminRequest.mockResolvedValue(json([row({ plan: { ...plan, budgetCap: { currency: "USD", units: 1 } } })]));
    expect(await readCompilePlan(WORKSPACE, digest)).toMatchObject({ ok: false, code: "PLAN_STORE_READ_FAILED" });
  });

  it("answers NOT_FOUND for no row and NOT_CONFIGURED without a store", async () => {
    adminRequest.mockResolvedValue(json([]));
    expect(await readCompilePlan(WORKSPACE, digest)).toMatchObject({ ok: false, code: "PLAN_NOT_FOUND" });
    readConfig.mockReturnValue(null);
    expect(await readCompilePlan(WORKSPACE, digest)).toMatchObject({ ok: false, code: "PLAN_STORE_NOT_CONFIGURED" });
  });
});

describe("storing a preflight", () => {
  it("returns the row that already holds the digest instead of making a second one", async () => {
    adminRequest.mockResolvedValue(json([row()]));
    const stored = await insertCompilePlan(plan, digest, USER);
    expect(stored).toMatchObject({ ok: true, value: { created: false } });
    expect(adminRequest).toHaveBeenCalledTimes(1);
    expect(adminRequest.mock.calls[0]?.[2]).toBeUndefined();
  });

  it("inserts the plan when the digest is new, and re-reads on a conflict", async () => {
    adminRequest.mockResolvedValueOnce(json([])).mockResolvedValueOnce(json([], 409)).mockResolvedValueOnce(json([row()]));
    const stored = await insertCompilePlan(plan, digest, USER);
    expect(stored).toMatchObject({ ok: true, value: { created: false } });
    expect(adminRequest.mock.calls[1]?.[1]).toBe("/rest/v1/v36_compile_plans");
  });
});

describe("the state machine of one row", () => {
  it("approves a pending plan, and says which way a zero-row CAS failed", async () => {
    adminRequest.mockResolvedValueOnce(json([row({ state: "approved", approved_at: NOW.toISOString(), approved_by_user_id: USER })]));
    expect(await approveCompilePlan({ workspaceKey: WORKSPACE, planDigest: digest, approvedByUserId: USER, now: NOW })).toMatchObject({ ok: true, value: { state: "approved" } });

    adminRequest.mockResolvedValueOnce(json([])).mockResolvedValueOnce(json([row({ state: "requested", job_id: JOB })]));
    expect(await approveCompilePlan({ workspaceKey: WORKSPACE, planDigest: digest, approvedByUserId: USER, now: NOW }))
      .toMatchObject({ ok: false, code: "PLAN_NOT_PENDING" });

    adminRequest.mockResolvedValueOnce(json([])).mockResolvedValueOnce(json([row({ expires_at: "2026-12-08T09:01:00.000Z" })]));
    expect(await approveCompilePlan({ workspaceKey: WORKSPACE, planDigest: digest, approvedByUserId: USER, now: NOW }))
      .toMatchObject({ ok: false, code: "PLAN_EXPIRED" });
  });

  it("binds one job to an approved plan, and answers the same job when it is asked again", async () => {
    adminRequest.mockResolvedValueOnce(json([row({ state: "requested", job_id: JOB })]));
    expect(await bindCompilePlanJob({ workspaceKey: WORKSPACE, planDigest: digest, jobId: JOB, now: NOW }))
      .toMatchObject({ ok: true, value: { jobId: JOB } });

    adminRequest.mockResolvedValueOnce(json([])).mockResolvedValueOnce(json([row({ state: "requested", job_id: JOB })]));
    expect(await bindCompilePlanJob({ workspaceKey: WORKSPACE, planDigest: digest, jobId: JOB, now: NOW }))
      .toMatchObject({ ok: true, value: { jobId: JOB } });

    adminRequest.mockResolvedValueOnce(json([])).mockResolvedValueOnce(json([row({ state: "requested", job_id: `cjob-${"b".repeat(32)}` })]));
    expect(await bindCompilePlanJob({ workspaceKey: WORKSPACE, planDigest: digest, jobId: JOB, now: NOW }))
      .toMatchObject({ ok: false, code: "PLAN_CONFLICT" });
  });

  it("refuses a job id that is not one, before any write", async () => {
    expect(await bindCompilePlanJob({ workspaceKey: WORKSPACE, planDigest: digest, jobId: "job-1", now: NOW }))
      .toMatchObject({ ok: false, code: "PLAN_CONFLICT" });
    expect(adminRequest).not.toHaveBeenCalled();
  });
});
