import { NextResponse } from "next/server";
import { connectCohortRefusal, connectPlansEnabled } from "@/lib/connect/connect-flags";
import { NO_STORE, connectIngestRefusal, connectNotFound, connectRefusal } from "@/lib/connect/connect-http";
import { parseSourceIngestPlanInput } from "@/lib/connect/executors/source-ingest-plan";
import { requireConnectionManager, requireFoundationSession } from "@/lib/developer-auth";
import { readBoundedJson } from "@/lib/enterprise-http";
import { approveIngestPlan } from "@/lib/ingest-plans";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  POST /api/ingest-plans/{id}/approve (WO-CN-06; threat T-7, T-12, T-24) -- the person approves the quote they were shown:
  `{ quoteDigest, consents, approve: { mode: "all" } | { mode: "subset", itemIds } }`. The digest and the consents must be the issued
  ones; the price and the allowance must still be what the quote used (otherwise QUOTE_STALE: ask for a new quote); a subset covers only
  the chosen items and the rest of the cloud items stay held. The quote is consumed once, inside the transaction that raises the grant's
  counters: a second approval of the same quote is 409. The agreement per route is recorded with the text version, on the approval.
  A session only (no Bridge or agent credential can approve); an owner or administrator; flag off or outside the cohort is a 404.
*/
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!connectPlansEnabled()) return connectNotFound();
  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  if (auth.principal.kind !== "session" || connectCohortRefusal(auth.principal.workspaceKey) !== null) return connectNotFound();
  const role = requireConnectionManager(auth.principal);
  if (role) return connectRefusal(role.code, role.status);
  const body = await readBoundedJson(request, 8_192);
  if (!body.ok) return connectRefusal(body.code, body.status);
  const { id } = await context.params;
  const record = body.value;
  if (record === null || typeof record !== "object" || Array.isArray(record)) return connectRefusal("INPUT_INVALID", 400);
  // The same strict shape the proposal executor parses: the plan id is the path's, never the body's.
  const parsed = parseSourceIngestPlanInput({ ...(record as Record<string, unknown>), planId: id });
  if (parsed === null || "planId" in (record as Record<string, unknown>)) return connectRefusal("INPUT_INVALID", 400);
  const approved = await approveIngestPlan({
    workspaceKey: auth.principal.workspaceKey, userId: auth.principal.userId, authorizationRevision: auth.principal.authorizationRevision,
    planId: parsed.planId, quoteDigest: parsed.quoteDigest, consents: parsed.consents, approve: parsed.approve,
  });
  if (!approved.ok) return approved.status === 404 ? connectNotFound() : connectIngestRefusal(approved);
  return NextResponse.json({
    code: "PLAN_APPROVED", planId: approved.planId, approvedFiles: approved.approvedFiles, approvedCredits: approved.approvedCredits,
    heldItems: approved.heldItemCount, routes: approved.consentRecords.map((r) => r.kind),
  }, { headers: NO_STORE });
}
