import { NextResponse } from "next/server";
import { connectCohortRefusal, connectPlansEnabled } from "@/lib/connect/connect-flags";
import { NO_STORE, connectIngestRefusal, connectNotFound, connectRefusal } from "@/lib/connect/connect-http";
import { requireConnectionManager, requireFoundationSession } from "@/lib/developer-auth";
import { listIngestPlans } from "@/lib/ingest-plans";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  GET /api/ingest-plans (WO-CN-06) -- the plans waiting on, or approved for, this workspace's computers: state, counts, when they end.
  A session; an owner or administrator; flag off or outside the cohort is a 404. No item, no name, no digest.
*/
export async function GET(request: Request) {
  if (!connectPlansEnabled()) return connectNotFound();
  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  if (auth.principal.kind !== "session" || connectCohortRefusal(auth.principal.workspaceKey) !== null) return connectNotFound();
  const role = requireConnectionManager(auth.principal);
  if (role) return connectRefusal(role.code, role.status);
  const listed = await listIngestPlans(auth.principal.workspaceKey);
  if (!listed.ok) return connectIngestRefusal(listed);
  return NextResponse.json({ code: "OK", plans: listed.plans, truncated: listed.truncated }, { headers: NO_STORE });
}
