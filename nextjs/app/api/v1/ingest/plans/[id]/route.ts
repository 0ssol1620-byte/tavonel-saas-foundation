import { NextResponse } from "next/server";
import { authorizeBridgeRequest } from "@/lib/bridge-auth";
import { connectPlansEnabled } from "@/lib/connect/connect-flags";
import { NO_STORE, connectIngestRefusal, connectNotFound, connectRefusal } from "@/lib/connect/connect-http";
import { readIngestPlan, viewOfPlan } from "@/lib/ingest-plans";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  GET /api/v1/ingest/plans/{id} (WO-CN-06). A Bridge reads one of its own grant's plans: state, counts, the quote, and -- once the person
  has approved -- the opaque item ids it may send and how many cloud items stay held. Another grant's, another workspace's, an absent or
  a malformed id is the same 404. Never the items, never a manifest digest.
*/
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!connectPlansEnabled()) return connectNotFound();
  const auth = await authorizeBridgeRequest(request);
  if (!auth.ok) return connectRefusal(auth.code, auth.status);
  const { id } = await context.params;
  const read = await readIngestPlan(auth.principal.workspaceKey, id, auth.principal.grantId);
  if (!read.ok) return read.status === 404 ? connectNotFound() : connectIngestRefusal(read);
  return NextResponse.json({ code: "OK", plan: viewOfPlan(read.plan) }, { headers: NO_STORE });
}
