import { NextResponse } from "next/server";
import { requireFoundationSession } from "@/lib/developer-auth";
import { readBoundedJson } from "@/lib/enterprise-http";
import { memberSourcesRefusal } from "@/lib/member-source-scope";
import { compilePlanDigest, compilePlanRefusal, compilePreflight, createCompilePlan, COMPILE_PLAN_MAX_TTL_MS } from "@/lib/v36/compile-plan";
import { insertCompilePlan } from "@/lib/v36/compile-plan-store";
import { estimateRoutes, readPolicyEpoch, readRouteCard, scopeHandleFor, scopeSnapshotId } from "@/lib/v36/compile-routes";
import { planRoutesEnabled } from "@/lib/v36/plan-routes-flag";
import { randomBytes } from "node:crypto";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/*
  W36-11 — `preflight_compile`, as a signed-in person's POST.

  The answer is a plan: the eligible routes, the cost interval, the cap the person set, the policy epoch, the
  scope and a digest over all of it. The plan is stored before the digest is returned, so `request_compile`
  can point at it later. Nothing is dispatched: a preflight is the estimate the contract asks to see before
  the work is approved, and over-budget is answered here rather than after a compile has been paid for.

  Behind TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED (exactly "true"): off, the route is 404 and the app behaves as
  it did before. The route card (TAVONEL_COMPILE_ROUTE_CARD) supplies the routes; unset means none qualify,
  and a preflight with no eligible route is ROUTE_UNAVAILABLE rather than an invented route.

  No document list is returned: a caller sees the scope hash, not the sources in it.
*/

const NO_STORE = { "Cache-Control": "no-store" } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COLLECTION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY = /^[A-Z]{3}$/;
const MAX_PLAN_DOCUMENTS = 5_000;
/** How long a preflight waits for approval. A person who comes back later preflights again. */
const PLAN_APPROVAL_WINDOW_MS = 15 * 60 * 1_000;

const refuse = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status, headers: NO_STORE });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export async function POST(request: Request) {
  if (!planRoutesEnabled()) return new NextResponse(null, { status: 404, headers: NO_STORE });
  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return refuse(auth.code, auth.status);
  const parsed = await readBoundedJson(request, 8_192);
  if (!parsed.ok) return refuse(parsed.code, parsed.status);
  const body = parsed.value;
  if (!isRecord(body)) return refuse("COMPILE_PLAN_REQUEST_INVALID", 400);
  const keys = ["collectionId", "documentIds", "budgetLimit"];
  if (Object.keys(body).some((key) => !keys.includes(key))) return refuse("COMPILE_PLAN_REQUEST_INVALID", 400);
  const collectionId = body.collectionId;
  const documents = body.documentIds;
  const budget = body.budgetLimit;
  if (typeof collectionId !== "string" || !COLLECTION.test(collectionId)) return refuse("COMPILE_PLAN_REQUEST_INVALID", 400);
  if (!Array.isArray(documents) || documents.length < 1 || documents.length > MAX_PLAN_DOCUMENTS) return refuse("COMPILE_PLAN_REQUEST_INVALID", 400);
  if (!documents.every((id) => typeof id === "string" && UUID.test(id))) return refuse("COMPILE_PLAN_REQUEST_INVALID", 400);
  if (!isRecord(budget) || Object.keys(budget).some((key) => key !== "currency" && key !== "units")) return refuse("COMPILE_PLAN_REQUEST_INVALID", 400);
  if (typeof budget.currency !== "string" || !CURRENCY.test(budget.currency)) return refuse("COMPILE_PLAN_REQUEST_INVALID", 400);
  if (!Number.isSafeInteger(budget.units) || (budget.units as number) < 1) return refuse("COMPILE_PLAN_REQUEST_INVALID", 400);
  const documentIds = [...new Set(documents as string[])].sort();
  if (documentIds.length !== documents.length) return refuse("COMPILE_PLAN_REQUEST_INVALID", 400);

  // The plan names the sources it covers, so the person's access to every one of them is checked before it is cut.
  const scopeRefusal = await memberSourcesRefusal(auth.principal, documentIds);
  if (scopeRefusal) return refuse(scopeRefusal.code, scopeRefusal.status);

  const card = readRouteCard();
  const estimate = estimateRoutes(card, documentIds.length);
  if (estimate === null) return refuse("ROUTE_UNAVAILABLE", 409);

  const now = new Date();
  const built = createCompilePlan({
    workspaceKey: auth.principal.workspaceKey,
    collectionId,
    documentIds,
    scopeHandle: scopeHandleFor(auth.principal.workspaceKey, collectionId, documentIds),
    snapshotId: scopeSnapshotId(auth.principal.workspaceKey, collectionId, documentIds, auth.principal.authorizationRevision),
    policyEpoch: readPolicyEpoch(),
    // The card carries a per-document price; a plan names the route, not its price.
    routes: estimate.routes.map((route) => ({ routeId: route.routeId, provider: route.provider, region: route.region })),
    costInterval: estimate.costInterval,
    budgetCap: { currency: budget.currency, units: budget.units as number },
    expiresAt: new Date(now.getTime() + Math.min(PLAN_APPROVAL_WINDOW_MS, COMPILE_PLAN_MAX_TTL_MS)).toISOString(),
    nonce: randomBytes(16).toString("hex"),
    createdAt: now.toISOString(),
  });
  if (!built.ok) return refuse("COMPILE_PLAN_REQUEST_INVALID", 400);
  const digest = compilePlanDigest(built.plan);
  // The cheapest eligible route already costs more than the cap: hold before a row is written, as §5 requires.
  if (compilePlanRefusal(built.plan, { digest, workspaceKey: auth.principal.workspaceKey, now }) === "BUDGET_EXCEEDED") {
    return NextResponse.json({
      ok: false, code: "BUDGET_EXCEEDED", cost_interval: built.plan.costInterval, budget_cap: built.plan.budgetCap,
    }, { status: 409, headers: NO_STORE });
  }

  const stored = await insertCompilePlan(built.plan, digest, auth.principal.userId);
  if (!stored.ok) return refuse(stored.code, stored.code === "PLAN_STORE_NOT_CONFIGURED" ? 503 : 500);
  return NextResponse.json({
    ok: true,
    plan: compilePreflight(stored.value.record.plan, stored.value.record.planDigest),
    created: stored.value.created,
  }, { status: stored.value.created ? 201 : 200, headers: NO_STORE });
}
