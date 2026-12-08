import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requireSession, memberScope, insertPlan } = vi.hoisted(() => ({
  requireSession: vi.fn(),
  memberScope: vi.fn(),
  insertPlan: vi.fn(),
}));

vi.mock("@/lib/developer-auth", () => ({ requireFoundationSession: requireSession }));
vi.mock("@/lib/member-source-scope", () => ({ memberSourcesRefusal: memberScope }));
vi.mock("@/lib/v36/compile-plan-store", () => ({ insertCompilePlan: insertPlan }));

import { compilePlanDigest, type CompilePlan } from "@/lib/v36/compile-plan";
import { POST } from "@/app/api/v1/compile-plans/route";

/* The preflight route: a person's POST that cuts a plan from the route card, holds an over-budget one, and returns no document. */

const WORKSPACE = "pilot-969dc192daa24119";
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const CARD = JSON.stringify([{ routeId: "route-a", provider: "provider-a", region: "kr", currency: "USD", unitsPerDocument: 5 }]);

const request = (body: unknown) => new Request("https://tavonel.test/api/v1/compile-plans", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const BODY = { collectionId: "collection-cccc", documentIds: [A, B], budgetLimit: { currency: "USD", units: 100 } };

beforeEach(() => {
  process.env.TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED = "true";
  process.env.TAVONEL_COMPILE_ROUTE_CARD = CARD;
  process.env.TAVONEL_POLICY_EPOCH = "p7";
  requireSession.mockResolvedValue({ ok: true, principal: {
    kind: "session", workspaceKey: WORKSPACE, userId: "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a",
    scopes: [], authorizationRevision: 4, workspaceRole: "owner",
  } });
  memberScope.mockResolvedValue(null);
  insertPlan.mockImplementation(async (plan: CompilePlan) => ({
    ok: true,
    value: {
      created: true,
      record: {
        workspaceKey: WORKSPACE, planDigest: compilePlanDigest(plan), plan, state: "preflighted", collectionId: plan.documentIds.length ? "collection-cccc" : "",
        jobId: null, approvedAt: null, approvedByUserId: null, expiresAt: plan.documentIds.length ? "2030-01-01T00:00:00.000Z" : "", createdAt: "2030-01-01T00:00:00.000Z",
      },
    },
  }));
});

afterEach(() => {
  delete process.env.TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED;
  delete process.env.TAVONEL_COMPILE_ROUTE_CARD;
  delete process.env.TAVONEL_POLICY_EPOCH;
  vi.clearAllMocks();
});

describe("preflight_compile", () => {
  it("is 404 while its flag is off", async () => {
    delete process.env.TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED;
    const response = await POST(request(BODY));
    expect(response.status).toBe(404);
    expect(requireSession).not.toHaveBeenCalled();
  });

  it("cuts a plan from the route card and answers the digest, the interval and the cap", async () => {
    const response = await POST(request(BODY));
    expect(response.status).toBe(201);
    const body = await response.json() as Record<string, unknown>;
    const plan = body.plan as Record<string, unknown>;
    expect(plan.plan_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(plan.policy_epoch).toBe("p7");
    expect(plan.cost_interval).toEqual({ currency: "USD", minUnits: 10, maxUnits: 10 });
    expect(plan.budget_cap).toEqual({ currency: "USD", units: 100 });
    // The answer names the scope, not the sources.
    expect(JSON.stringify(body)).not.toContain(A);
    expect(insertPlan).toHaveBeenCalledTimes(1);
  });

  it("refuses a plan whose cheapest route already exceeds the cap, before it is stored", async () => {
    const response = await POST(request({ ...BODY, budgetLimit: { currency: "USD", units: 3 } }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, code: "BUDGET_EXCEEDED" });
    expect(insertPlan).not.toHaveBeenCalled();
  });

  it("answers ROUTE_UNAVAILABLE when the card names no route", async () => {
    process.env.TAVONEL_COMPILE_ROUTE_CARD = "[]";
    const response = await POST(request(BODY));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, code: "ROUTE_UNAVAILABLE" });
  });

  it("refuses a body that names the actor, the workspace, the documents' owner or a duplicate id", async () => {
    for (const extra of [
      { ...BODY, actor: "someone" },
      { ...BODY, workspaceKey: "pilot-another" },
      { ...BODY, documentIds: [A, A] },
      { ...BODY, budgetLimit: { currency: "usd", units: 100 } },
    ]) {
      const response = await POST(request(extra));
      expect(response.status).toBe(400);
    }
  });

  it("refuses before cutting a plan when a source is outside the person's scope", async () => {
    memberScope.mockResolvedValue({ code: "MEMBER_SOURCE_SCOPE_DENIED", status: 403 });
    const response = await POST(request(BODY));
    expect(response.status).toBe(403);
    expect(insertPlan).not.toHaveBeenCalled();
  });
});
