import { authorizeEntitlementRequest, entitlementJson, entitlementRefused, mountsOffRefusal } from "@/lib/world-entitlements-http";
import { listWorldEntitlements } from "@/lib/world-entitlements";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  GET /api/v1/entitlements (WO-CN-17). The signed-in person's workspace's own catalog entitlements, newest first (at most 200): which
  listing and release, the licence, how it was given, whether it is still active, the terms (updates, redistribution) and whether it
  is mounted. Never an order reference. There is no POST: an entitlement follows a payment or a checked free claim, neither of which
  this route can know, so nothing here can give one (lib/world-entitlements.ts). Flag off: 404.
*/
export async function GET(request: Request) {
  const off = mountsOffRefusal();
  if (off) return off;
  const auth = await authorizeEntitlementRequest(request, { manage: false });
  if (!auth.ok) return auth.response;
  const listed = await listWorldEntitlements(auth.principal.workspaceKey);
  if (!listed.ok) return entitlementRefused(listed.code, listed.status);
  return entitlementJson({ code: "OK", entitlements: listed.entitlements });
}
