import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/connect/connect-http";
import { withdrawAllIngestPlans } from "@/lib/ingest-plans";
import { authorizeSyntheticCanary } from "@/lib/r2-synthetic-canary";
import { revokeAllSourceGrants } from "@/lib/source-grants";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// The secret check of app/api/internal/agent-grants/revoke-all/route.ts, copied: closed when neither secret is set.
function authorized(request: Request): boolean {
  const configured = [process.env.FOUNDATION_WORKER_SECRET, process.env.CRON_SECRET]
    .map((value) => value?.trim() ?? "")
    .filter((value) => value.length >= 32);
  return configured.some((secret) => authorizeSyntheticCanary(request.headers.get("authorization"), secret));
}

/*
  POST /api/internal/source-grants/revoke-all -- the Connect kill switch (WO-CN-05; design 13, threat T-9): every source grant and
  every Bridge credential in every workspace ends in one transaction, every code still waiting for a decision is closed, and every
  open ingest plan is withdrawn. After it every Bridge call is refused and people must allow their computers again. Works with every
  flag off. POST only, so a cron GET can never fire it. The reversible lever is unsetting the flag, which needs a redeploy.
  The answer is counts; no workspace, device name or key material.
*/
export async function POST(request: Request) {
  if (!authorized(request)) return NextResponse.json({ code: "SOURCE_GRANTS_REVOKE_NOT_AUTHORIZED" }, { status: 401, headers: NO_STORE });
  const result = await revokeAllSourceGrants();
  if (!result.ok) return NextResponse.json({ code: result.code }, { status: 503, headers: NO_STORE });
  // Grants are already ended and nothing can approve a plan on one; the withdrawal is bookkeeping, reported either way.
  const plans = await withdrawAllIngestPlans();
  console.info(JSON.stringify({ event: "source_grants_revoked_in_bulk", grants: result.grants, credentials: result.credentials, logins: result.logins, plans: plans.ok ? plans.withdrawn : null }));
  return NextResponse.json({
    code: "REVOKED", grants: result.grants, credentials: result.credentials, logins: result.logins,
    plans: plans.ok ? plans.withdrawn : null, plansWithdrawn: plans.ok,
  }, { headers: NO_STORE });
}
