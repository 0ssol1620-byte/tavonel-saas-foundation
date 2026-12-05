import { NextResponse } from "next/server";
import { connectCohortRefusal, connectPlansEnabled } from "@/lib/connect/connect-flags";
import { NO_STORE, connectIngestRefusal, connectNotFound, connectRefusal } from "@/lib/connect/connect-http";
import { requireConnectionManager, requireFoundationSession } from "@/lib/developer-auth";
import { readIngestPlan, viewOfPlan } from "@/lib/ingest-plans";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  GET /api/ingest-plans/{id} (WO-CN-06) -- one plan of this workspace for the person to review: state, counts, the quote. A session; an
  owner or administrator; another workspace's, an absent or a malformed id is the same 404. At the grant's `aggregates` level (the
  default) nothing in the answer names a file: the plan holds none.
*/
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!connectPlansEnabled()) return connectNotFound();
  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  if (auth.principal.kind !== "session" || connectCohortRefusal(auth.principal.workspaceKey) !== null) return connectNotFound();
  const role = requireConnectionManager(auth.principal);
  if (role) return connectRefusal(role.code, role.status);
  const { id } = await context.params;
  const read = await readIngestPlan(auth.principal.workspaceKey, id, null);
  if (!read.ok) return read.status === 404 ? connectNotFound() : connectIngestRefusal(read);
  return NextResponse.json({ code: "OK", plan: viewOfPlan(read.plan) }, { headers: NO_STORE });
}
