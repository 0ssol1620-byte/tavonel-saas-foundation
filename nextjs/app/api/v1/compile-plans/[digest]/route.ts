import { NextResponse } from "next/server";
import { requireFoundationSession } from "@/lib/developer-auth";
import { memberSourcesRefusal } from "@/lib/member-source-scope";
import { compileScopeHash } from "@/lib/v36/compile-plan";
import { readCompilePlan } from "@/lib/v36/compile-plan-store";
import { planRoutesEnabled } from "@/lib/v36/plan-routes-flag";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  W36-11 — one plan, as the person who is asked to approve it.

  The approval route
  (app/api/v1/compile-plans/[digest]/approve) minted a receipt for a plan the caller had to have been shown
  somewhere else: preflight_compile answered an agent with the digest and the cost, and a person holding that
  digest had no way to read the plan back before approving it. This is that read, and it is the only one: it
  names what the plan covers in counts, what it may cost, when it expires, whether it is still pending, and
  the scope hash the request will be bound to -- never the document list, which belongs to the person's own
  sources route.

  The plan's documents are checked in the caller's scope before any of that is shown (memberSourcesRefusal),
  exactly as the approval re-checks them before moving the row: a member who lost a source behind the plan
  reads nothing about it.

  Behind TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED (exactly "true"), like its siblings: off, the whole family is
  404 and no screen can offer an approval the server would refuse.
*/

const NO_STORE = { "Cache-Control": "no-store" } as const;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

const refuse = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status, headers: NO_STORE });

export async function GET(request: Request, context: { params: Promise<{ digest: string }> }) {
  if (!planRoutesEnabled()) return new NextResponse(null, { status: 404, headers: NO_STORE });
  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return refuse(auth.code, auth.status);
  const { digest } = await context.params;
  if (!DIGEST.test(digest)) return refuse("COMPILE_PLAN_NOT_FOUND", 404);

  const current = await readCompilePlan(auth.principal.workspaceKey, digest);
  if (!current.ok) {
    return refuse(current.code, current.code === "PLAN_NOT_FOUND" ? 404 : current.code === "PLAN_STORE_NOT_CONFIGURED" ? 503 : 500);
  }
  const record = current.value;
  const scopeRefusal = await memberSourcesRefusal(auth.principal, record.plan.documentIds);
  if (scopeRefusal) return refuse(scopeRefusal.code, scopeRefusal.status);

  return NextResponse.json({
    ok: true,
    plan_digest: record.planDigest,
    state: record.state,
    collection_id: record.collectionId,
    document_count: record.plan.documentIds.length,
    scope_hash: compileScopeHash(record.plan),
    snapshot_id: record.plan.snapshotId,
    policy_epoch: record.plan.policyEpoch,
    eligible_routes: record.plan.routes.map((route) => ({ ...route })),
    cost_interval: { ...record.plan.costInterval },
    budget_cap: { ...record.plan.budgetCap },
    expires_at: record.expiresAt,
    created_at: record.createdAt,
    approved_at: record.approvedAt,
    job_id: record.jobId,
    // The same reading the approval uses: a plan that expired is not approvable, and the screen says so first.
    expired: Date.parse(record.expiresAt) <= Date.now(),
  }, { status: 200, headers: NO_STORE });
}
