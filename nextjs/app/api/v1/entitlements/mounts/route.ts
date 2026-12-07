import { readBoundedJson } from "@/lib/enterprise-http";
import { UUID_PATTERN } from "@/lib/world-entitlements";
import { authorizeEntitlementRequest, entitlementJson, entitlementRefused, mountsOffRefusal } from "@/lib/world-entitlements-http";
import { listWorldMounts, mountWorld } from "@/lib/world-mounts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const BODY_MAX_BYTES = 512;

/*
  GET /api/v1/entitlements/mounts (WO-CN-17). The workspace's readable mounts: an active entitlement that has not ended.
  POST /api/v1/entitlements/mounts {entitlementId}. Mounts one of the workspace's own active entitlements as a read-only collection.
  An owner's or admin's act. Another workspace's id and an id that does not exist are the same 404; a revoked or ended entitlement
  is refused; mounting twice answers 200 with the same mount (201 the first time). The body is exactly one field.
  Flag off: 404.
*/
export async function GET(request: Request) {
  const off = mountsOffRefusal();
  if (off) return off;
  const auth = await authorizeEntitlementRequest(request, { manage: false });
  if (!auth.ok) return auth.response;
  const listed = await listWorldMounts(auth.principal.workspaceKey);
  if (!listed.ok) return entitlementRefused(listed.code, listed.status);
  return entitlementJson({ code: "OK", mounts: listed.mounts });
}

export async function POST(request: Request) {
  const off = mountsOffRefusal();
  if (off) return off;
  const auth = await authorizeEntitlementRequest(request, { manage: true });
  if (!auth.ok) return auth.response;
  const body = await readBoundedJson(request, BODY_MAX_BYTES);
  if (!body.ok) return entitlementRefused(body.code, body.status);
  const value = body.value;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return entitlementRefused("INPUT_INVALID", 400);
  const keys = Object.keys(value);
  const entitlementId = (value as Record<string, unknown>).entitlementId;
  if (keys.length !== 1 || typeof entitlementId !== "string" || !UUID_PATTERN.test(entitlementId)) return entitlementRefused("INPUT_INVALID", 400);
  const mounted = await mountWorld(auth.principal.workspaceKey, entitlementId);
  if (!mounted.ok) return entitlementRefused(mounted.code, mounted.status);
  return entitlementJson({ code: "WORLD_MOUNTED", mount: mounted.mount }, mounted.replayed ? 200 : 201);
}
