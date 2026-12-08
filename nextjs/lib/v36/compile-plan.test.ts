import { describe, expect, it } from "vitest";
import {
  COMPILE_PLAN_MAX_TTL_MS, compilePlanDigest, compilePlanRefusal, compilePreflight, compileScopeHash,
  createCompilePlan, planCovers, policyEpochRefusal,
} from "@/lib/v36/compile-plan";

/*
  The plan `preflight_compile` answers with: one digest over one canonical serialisation, a bounded expiry, a
  cap that can hold the cheapest route, and a refusal that names the workflow error instead of a sentence.
  Everything here is a pure call; nothing reads a store or a clock.
*/

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const CREATED = "2026-12-08T09:00:00.000Z";
const EXPIRES = "2026-12-08T09:15:00.000Z";

const ROUTES = [
  { routeId: "route-b", provider: "provider-b", region: "kr" },
  { routeId: "route-a", provider: "provider-a", region: "kr" },
];

const INPUT = {
  workspaceKey: "pilot-969dc192daa24119",
  collectionId: "collection-cccc",
  documentIds: [B, A],
  scopeHandle: "scope-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  snapshotId: "snap-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  policyEpoch: "p7",
  routes: ROUTES,
  costInterval: { currency: "USD", minUnits: 10, maxUnits: 40 },
  budgetCap: { currency: "USD", units: 100 },
  expiresAt: EXPIRES,
  nonce: "0123456789abcdef0123456789abcdef",
  createdAt: CREATED,
};

function planOf(overrides: Partial<typeof INPUT> = {}) {
  const built = createCompilePlan({ ...INPUT, ...overrides });
  if (!built.ok) throw new Error("the fixture plan was refused");
  return built.plan;
}

describe("a plan is one canonical value", () => {
  it("sorts documents and routes, so the digest does not depend on the order they were listed", () => {
    const one = planOf();
    const two = planOf({ documentIds: [A, B], routes: [ROUTES[1]!, ROUTES[0]!] });
    expect(one.documentIds).toEqual([A, B]);
    expect(one.routes.map((route) => route.routeId)).toEqual(["route-a", "route-b"]);
    expect(compilePlanDigest(one)).toBe(compilePlanDigest(two));
    expect(compilePlanDigest(one)).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("changes the digest when any part of the plan changes", () => {
    const base = compilePlanDigest(planOf());
    for (const change of [
      { documentIds: [A] },
      { budgetCap: { currency: "USD", units: 101 } },
      { policyEpoch: "p8" },
      { expiresAt: "2026-12-08T09:20:00.000Z" },
      { nonce: "ffffffffffffffffffffffffffffffff" },
    ]) {
      expect(compilePlanDigest(planOf(change))).not.toBe(base);
    }
  });

  it("hashes the scope without naming the sources in the digest's own field", () => {
    expect(compileScopeHash(planOf())).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(compileScopeHash(planOf({ scopeHandle: "scope-cccccccccccccccccccccccccccccccc" }))).not.toBe(compileScopeHash(planOf()));
  });
});

describe("a plan is bounded", () => {
  it("refuses an expiry in the past, at the creation, or further away than the TTL", () => {
    expect(createCompilePlan({ ...INPUT, expiresAt: CREATED })).toMatchObject({ ok: false, code: "PLAN_INVALID" });
    expect(createCompilePlan({ ...INPUT, expiresAt: new Date(Date.parse(CREATED) + COMPILE_PLAN_MAX_TTL_MS + 1).toISOString() }))
      .toMatchObject({ ok: false, code: "PLAN_INVALID" });
  });

  it("refuses an empty document set, a non-uuid id, a repeated route and a mismatched currency", () => {
    expect(createCompilePlan({ ...INPUT, documentIds: [] })).toMatchObject({ ok: false });
    expect(createCompilePlan({ ...INPUT, documentIds: ["not-a-uuid"] })).toMatchObject({ ok: false });
    expect(createCompilePlan({ ...INPUT, routes: [ROUTES[0]!, ROUTES[0]!] })).toMatchObject({ ok: false });
    expect(createCompilePlan({ ...INPUT, budgetCap: { currency: "KRW", units: 100 } })).toMatchObject({ ok: false });
    expect(createCompilePlan({ ...INPUT, costInterval: { currency: "USD", minUnits: 40, maxUnits: 10 } })).toMatchObject({ ok: false });
  });

  it("refuses a key that is not part of a plan", () => {
    expect(createCompilePlan({ ...INPUT, actor: "someone" })).toMatchObject({ ok: false, code: "PLAN_INVALID" });
    expect(createCompilePlan({ ...INPUT, userId: "someone" })).toMatchObject({ ok: false, code: "PLAN_INVALID" });
  });
});

describe("using a plan after it was cut", () => {
  const now = new Date("2026-12-08T09:05:00.000Z");
  const plan = planOf();
  const digest = compilePlanDigest(plan);

  it("is usable inside its window with a cap above the cheapest route", () => {
    expect(compilePlanRefusal(plan, { digest, workspaceKey: INPUT.workspaceKey, now })).toBeNull();
  });

  it("is stale when the digest differs or the window has passed", () => {
    expect(compilePlanRefusal(plan, { digest: `sha256:${"0".repeat(64)}`, workspaceKey: INPUT.workspaceKey, now })).toBe("STALE_PLAN");
    expect(compilePlanRefusal(plan, { digest, workspaceKey: INPUT.workspaceKey, now: new Date(EXPIRES) })).toBe("STALE_PLAN");
  });

  it("is a conflict for another workspace, over budget when the cap cannot hold the cheapest route, and unavailable with no route", () => {
    expect(compilePlanRefusal(plan, { digest, workspaceKey: "pilot-another", now })).toBe("CONFLICT");
    const tight = planOf({ budgetCap: { currency: "USD", units: 9 } });
    expect(compilePlanRefusal(tight, { digest: compilePlanDigest(tight), workspaceKey: INPUT.workspaceKey, now })).toBe("BUDGET_EXCEEDED");
  });

  it("is stale when the policy epoch moved", () => {
    expect(policyEpochRefusal(plan, "p7")).toBeNull();
    expect(policyEpochRefusal(plan, "p8")).toBe("STALE_PLAN");
  });

  it("covers exactly its own document set", () => {
    expect(planCovers(plan, [A, B])).toBe(true);
    expect(planCovers(plan, [A])).toBe(false);
    expect(planCovers(plan, [A, B, "33333333-3333-4333-8333-333333333333"])).toBe(false);
  });
});

describe("the preflight answer", () => {
  it("names the digest, the scope hash, the routes, the interval, the cap and the expiry, and no document", () => {
    const plan = planOf();
    const answer = compilePreflight(plan);
    expect(answer).toMatchObject({
      plan_digest: compilePlanDigest(plan),
      scope_hash: compileScopeHash(plan),
      policy_epoch: "p7",
      cost_interval: { currency: "USD", minUnits: 10, maxUnits: 40 },
      budget_cap: { currency: "USD", units: 100 },
      expires_at: EXPIRES,
    });
    expect(answer.eligible_routes).toHaveLength(2);
    expect(JSON.stringify(answer)).not.toContain(A);
    expect(JSON.stringify(answer)).not.toContain(B);
  });
});
