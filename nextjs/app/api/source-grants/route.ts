import { NextResponse } from "next/server";
import { connectBridgeEnabled, connectCohortRefusal } from "@/lib/connect/connect-flags";
import { NO_STORE, connectStoreRefusal } from "@/lib/connect/connect-http";
import { requireFoundationRevokeSession } from "@/lib/developer-auth";
import { SOURCE_GRANT_STATUS, listSourceGrants } from "@/lib/source-grants";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  GET /api/source-grants (WO-CN-05) -- "This computer": the grants the signed-in person made in their workspace, ended ones included,
  with their limits and what has been used. Never behind the flag and never plan-gated: a person must always be able to find what to
  disconnect (revocation never waits). No token, no hash, no prefix. `creatable` is whether allowing a new computer is open for this
  workspace: one boolean, never the flag's name or the cohort.
*/
export async function GET(request: Request) {
  const auth = await requireFoundationRevokeSession(request);
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  const result = await listSourceGrants(auth.principal.workspaceKey, auth.principal.userId);
  if (!result.ok) return connectStoreRefusal(result.code, SOURCE_GRANT_STATUS[result.code]);
  return NextResponse.json({
    code: "OK", grants: result.grants, truncated: result.truncated,
    creatable: connectBridgeEnabled() && connectCohortRefusal(auth.principal.workspaceKey) === null,
  }, { headers: NO_STORE });
}
