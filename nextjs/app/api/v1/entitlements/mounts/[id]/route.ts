import { UUID_PATTERN } from "@/lib/world-entitlements";
import { authorizeEntitlementRequest, entitlementJson, entitlementNotFound, entitlementRefused, mountsOffRefusal } from "@/lib/world-entitlements-http";
import { unmountWorld } from "@/lib/world-mounts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  DELETE /api/v1/entitlements/mounts/{id} (WO-CN-17). Takes a mounted World out of the workspace's readers. The entitlement stays: the
  person can mount it again. An owner's or admin's act. A malformed id, another workspace's mount and one that is gone are the same
  404. Flag off: 404.
*/
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const off = mountsOffRefusal();
  if (off) return off;
  const auth = await authorizeEntitlementRequest(request, { manage: true });
  if (!auth.ok) return auth.response;
  const { id } = await context.params;
  if (!UUID_PATTERN.test(id)) return entitlementNotFound();
  const removed = await unmountWorld(auth.principal.workspaceKey, id);
  if (!removed.ok) return entitlementRefused(removed.code, removed.status);
  if (!removed.removed) return entitlementNotFound();
  return entitlementJson({ code: "WORLD_UNMOUNTED" });
}
