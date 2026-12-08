import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requireSession, readPlan, approvePlan, memberScope } = vi.hoisted(() => ({
  requireSession: vi.fn(), readPlan: vi.fn(), approvePlan: vi.fn(), memberScope: vi.fn(),
}));

vi.mock("@/lib/developer-auth", () => ({ requireFoundationSession: requireSession }));
vi.mock("@/lib/member-source-scope", () => ({ memberSourcesRefusal: memberScope }));
vi.mock("@/lib/v36/compile-plan-store", () => ({ readCompilePlan: readPlan, approveCompilePlan: approvePlan }));

import { compilePlanDigest, createCompilePlan } from "@/lib/v36/compile-plan";
import { POST } from "@/app/api/v1/compile-plans/[digest]/approve/route";

/* The person's approval: one CAS on the plan row, one receipt bound to that plan, this workspace and this principal. */

const WORKSPACE = "pilot-969dc192daa24119";
const USER = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const A = "11111111-1111-4111-8111-111111111111";

const NOW = Date.parse("2026-12-08T09:03:00.000Z");

function planOf(expiresAt = "2026-12-08T09:15:00.000Z") {
  const built = createCompilePlan({
    workspaceKey: WORKSPACE, collectionId: "collection-cccc", documentIds: [A],
    scopeHandle: "scope-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", snapshotId: "snap-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    policyEpoch: "p7", routes: [{ routeId: "route-a", provider: "provider-a", region: "kr" }],
    costInterval: { currency: "USD", minUnits: 5, maxUnits: 5 }, budgetCap: { currency: "USD", units: 100 },
    expiresAt, nonce: "0123456789abcdef0123456789abcdef", createdAt: "2026-12-08T09:00:00.000Z",
  });
  if (!built.ok) throw new Error("fixture plan refused");
  return built.plan;
}

const call = (digest: string) => POST(new Request(`https://tavonel.test/api/v1/compile-plans/${digest}/approve`, { method: "POST" }),
  { params: Promise.resolve({ digest }) });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  process.env.TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED = "true";
  process.env.TAVONEL_PLAN_APPROVAL_SECRET = "test-plan-approval-secret-0123456789abcdef";
  memberScope.mockResolvedValue(null);
  requireSession.mockResolvedValue({ ok: true, principal: {
    kind: "session", workspaceKey: WORKSPACE, userId: USER, scopes: [], authorizationRevision: 4, workspaceRole: "owner",
  } });
  const plan = planOf();
  readPlan.mockResolvedValue({ ok: true, value: {
    workspaceKey: WORKSPACE, planDigest: compilePlanDigest(plan), plan, state: "preflighted", collectionId: "collection-cccc",
    jobId: null, approvedAt: null, approvedByUserId: null, expiresAt: plan.expiresAt, createdAt: plan.createdAt,
  } });
  approvePlan.mockResolvedValue({ ok: true, value: {
    workspaceKey: WORKSPACE, planDigest: compilePlanDigest(plan), plan, state: "approved", collectionId: "collection-cccc",
    jobId: null, approvedAt: new Date(NOW).toISOString(), approvedByUserId: USER, expiresAt: plan.expiresAt, createdAt: plan.createdAt,
  } });
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED;
  delete process.env.TAVONEL_PLAN_APPROVAL_SECRET;
  vi.clearAllMocks();
});

describe("approving a plan", () => {
  it("returns an opaque receipt bound to the plan digest", async () => {
    const digest = compilePlanDigest(planOf());
    const response = await call(digest);
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body.plan_digest).toBe(digest);
    expect(typeof body.approval_receipt).toBe("string");
    expect(String(body.approval_receipt)).not.toContain(digest);
    expect(body.expires_at).toBe("2026-12-08T09:15:00.000Z");
    expect(approvePlan).toHaveBeenCalledTimes(1);
  });

  it("answers 404 for a digest that is not a digest, without reading a plan", async () => {
    const response = await call("not-a-digest" as unknown as string);
    expect(response.status).toBe(404);
    expect(readPlan).not.toHaveBeenCalled();
  });

  it("refuses an expired plan and does not move its row", async () => {
    const expired = planOf("2026-12-08T09:01:00.000Z");
    readPlan.mockResolvedValue({ ok: true, value: {
      workspaceKey: WORKSPACE, planDigest: compilePlanDigest(expired), plan: expired, state: "preflighted", collectionId: "collection-cccc",
      jobId: null, approvedAt: null, approvedByUserId: null, expiresAt: expired.expiresAt, createdAt: expired.createdAt,
    } });
    const response = await call(compilePlanDigest(expired));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, code: "STALE_PLAN" });
    expect(approvePlan).not.toHaveBeenCalled();
  });

  it("refuses to mint a receipt when no approval secret is configured", async () => {
    delete process.env.TAVONEL_PLAN_APPROVAL_SECRET;
    const response = await call(compilePlanDigest(planOf()));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, code: "PLAN_APPROVAL_NOT_CONFIGURED" });
    expect(approvePlan).not.toHaveBeenCalled();
  });
});
