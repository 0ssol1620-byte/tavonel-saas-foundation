import { NextResponse } from "next/server";
import { connectNotFound, connectStoreRefusal, NO_STORE } from "@/lib/connect/connect-http";
import { requireFoundationRevokeSession } from "@/lib/developer-auth";
import { SOURCE_GRANT_STATUS, revokeSourceGrant } from "@/lib/source-grants";
import { withdrawIngestPlansOfGrant } from "@/lib/ingest-plans";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  DELETE /api/source-grants/{id} -- disconnect this computer (WO-CN-05; threat T-9). The grant and its credential end in one
  transaction and the very next call from that computer is refused; the plans still waiting on it are withdrawn after. Works with every
  flag off and is never plan-gated. Only the person who allowed the computer can disconnect it; any other id -- another person's,
  another workspace's, absent, malformed or already ended -- is the same 404.
*/
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireFoundationRevokeSession(request);
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  const { id } = await context.params;
  const result = await revokeSourceGrant(auth.principal.workspaceKey, auth.principal.userId, id);
  if (!result.ok) return result.code === "NOT_FOUND" ? connectNotFound() : connectStoreRefusal(result.code, SOURCE_GRANT_STATUS[result.code]);
  // The revoke has committed and is what stops the computer. Plans waiting on the grant can no longer be approved either way (the
  // approval step reads the grant under its lock); withdrawing them is bookkeeping that never undoes or delays the revoke.
  await withdrawIngestPlansOfGrant(auth.principal.workspaceKey, id);
  return NextResponse.json({ code: "REVOKED", revokedAt: result.revokedAt, credentialsRevoked: result.credentialsRevoked }, { headers: NO_STORE });
}
