import { NextResponse } from "next/server";
import { requireFoundationSession, type FoundationPrincipal } from "./developer-auth";
import { catalogMountsEnabled } from "./world-entitlements";

/*
  WO-CN-17: what the three /api/v1/entitlements routes share. Every answer is no-store, refusals included. Flag off, the route does not
  exist: 404 with the uniform NOT_FOUND body, before any credential is read. The credential is a signed-in person's session (Bearer
  JWT); a developer key, an MCP token and a Bridge credential are not accepted here, because an entitlement is a commercial record of
  the person's workspace, not something an agent holds. Mounting and unmounting change what the whole workspace reads, so they are an
  owner's or admin's act.
*/
export const NO_STORE = { "Cache-Control": "no-store" } as const;

export const entitlementJson = (body: Record<string, unknown>, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });
export const entitlementRefused = (code: string, status: number) => entitlementJson({ code }, status);
export const entitlementNotFound = () => entitlementRefused("NOT_FOUND", 404);

/** Null when the route may proceed; the 404 when the flag is off. */
export const mountsOffRefusal = (): NextResponse | null => (catalogMountsEnabled() ? null : entitlementNotFound());

const isManager = (role: unknown) => role === "owner" || role === "admin";

export async function authorizeEntitlementRequest(
  request: Request,
  options: { manage: boolean },
): Promise<{ ok: true; principal: FoundationPrincipal } | { ok: false; response: NextResponse }> {
  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return { ok: false, response: entitlementRefused(auth.code, auth.status) };
  if (options.manage && !isManager(auth.principal.workspaceRole)) {
    return { ok: false, response: entitlementRefused("ENTITLEMENT_ROLE_REQUIRED", 403) };
  }
  return { ok: true, principal: auth.principal };
}
