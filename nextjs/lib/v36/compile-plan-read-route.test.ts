import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requireSession, readPlan, memberScope } = vi.hoisted(() => ({
  requireSession: vi.fn(), readPlan: vi.fn(), memberScope: vi.fn(),
}));

vi.mock("@/lib/developer-auth", () => ({ requireFoundationSession: requireSession }));
vi.mock("@/lib/member-source-scope", () => ({ memberSourcesRefusal: memberScope }));
vi.mock("@/lib/v36/compile-plan-store", () => ({ readCompilePlan: readPlan }));

import { compilePlanDigest, createCompilePlan } from "@/lib/v36/compile-plan";
import { GET } from "@/app/api/v1/compile-plans/[digest]/route";

/* The plan as the person who approves it reads it: the numbers, never the document list. */

const WORKSPACE = "pilot-969dc192daa24119";
const USER = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const DOC_A = "11111111-1111-4111-8111-111111111111";
const DOC_B = "22222222-2222-4222-8222-222222222222";

const NOW = Date.parse("2026-12-08T09:03:00.000Z");

function planOf(expiresAt = "2026-12-08T09:15:00.000Z") {
  const built = createCompilePlan({
    workspaceKey: WORKSPACE, collectionId: "collection-cccc", documentIds: [DOC_A, DOC_B],
    scopeHandle: "scope-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", snapshotId: "snap-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    policyEpoch: "p7", routes: [{ routeId: "route-a", provider: "provider-a", region: "kr" }],
    costInterval: { currency: "USD", minUnits: 5, maxUnits: 9 }, budgetCap: { currency: "USD", units: 100 },
    expiresAt, nonce: "0123456789abcdef0123456789abcdef", createdAt: "2026-12-08T09:00:00.000Z",
  });
  if (!built.ok) throw new Error("fixture plan refused");
  return built.plan;
}

function storedOf(overrides: Record<string, unknown> = {}) {
  const plan = planOf();
  return {
    workspaceKey: WORKSPACE, planDigest: compilePlanDigest(plan), plan, state: "preflighted" as const,
    collectionId: "collection-cccc", jobId: null, approvedAt: null, approvedByUserId: null,
    expiresAt: plan.expiresAt, createdAt: plan.createdAt, ...overrides,
  };
}

const call = (digest: string) => GET(new Request(`https://tavonel.test/api/v1/compile-plans/${digest}`),
  { params: Promise.resolve({ digest }) });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  process.env.TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED = "true";
  memberScope.mockResolvedValue(null);
  requireSession.mockResolvedValue({ ok: true, principal: {
    kind: "session", workspaceKey: WORKSPACE, userId: USER, scopes: [], authorizationRevision: 4, workspaceRole: "owner",
  } });
  readPlan.mockResolvedValue({ ok: true, value: storedOf() });
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED;
  vi.clearAllMocks();
});

describe("reading a plan to approve it", () => {
  it("is 404 while the plan routes are off", async () => {
    delete process.env.TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED;
    expect((await call(compilePlanDigest(planOf()))).status).toBe(404);
    expect(requireSession).not.toHaveBeenCalled();
    expect(readPlan).not.toHaveBeenCalled();
  });

  it("answers the digest, the cost interval, the expiry and the state, and no document id", async () => {
    const digest = compilePlanDigest(planOf());
    const response = await call(digest);
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true, plan_digest: digest, state: "preflighted", collection_id: "collection-cccc", document_count: 2,
      policy_epoch: "p7", expires_at: "2026-12-08T09:15:00.000Z", expired: false,
      cost_interval: { currency: "USD", minUnits: 5, maxUnits: 9 }, budget_cap: { currency: "USD", units: 100 },
    });
    expect(body.scope_hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(body.scope_hash).not.toBe(digest);
    // The person's own sources route names their documents; an approval screen does not.
    expect(JSON.stringify(body)).not.toContain(DOC_A);
    expect(JSON.stringify(body)).not.toContain(DOC_B);
  });

  it("says an expired plan is expired rather than hiding it", async () => {
    const expired = planOf("2026-12-08T09:01:00.000Z");
    readPlan.mockResolvedValue({ ok: true, value: storedOf({ plan: expired, planDigest: compilePlanDigest(expired), expiresAt: expired.expiresAt }) });
    const body = await (await call(compilePlanDigest(expired))).json() as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, expired: true, state: "preflighted" });
  });

  it("answers 404 for a digest that is not a digest, without reading a plan", async () => {
    expect((await call("not-a-digest")).status).toBe(404);
    expect(readPlan).not.toHaveBeenCalled();
  });

  it("answers 404 for a plan this workspace does not hold, and 503 when the store is not configured", async () => {
    readPlan.mockResolvedValue({ ok: false, code: "PLAN_NOT_FOUND" });
    expect((await call(compilePlanDigest(planOf()))).status).toBe(404);

    readPlan.mockResolvedValue({ ok: false, code: "PLAN_STORE_NOT_CONFIGURED" });
    expect((await call(compilePlanDigest(planOf()))).status).toBe(503);
  });

  it("refuses a plan whose documents are outside the member's scope, and shows nothing of it", async () => {
    memberScope.mockResolvedValue({ code: "MEMBER_SOURCE_SCOPE_DENIED", status: 403 });
    const response = await call(compilePlanDigest(planOf()));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ ok: false, code: "MEMBER_SOURCE_SCOPE_DENIED" });
  });
});
