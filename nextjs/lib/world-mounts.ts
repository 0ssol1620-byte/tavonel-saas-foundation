import { COLLECTION_ID_PATTERN } from "./immutable-keys";
import {
  LICENCE_ID_PATTERN, LISTING_ID_PATTERN, RELEASE_ID_PATTERN, UUID_PATTERN, WORKSPACE_KEY_PATTERN,
  catalogMountsEnabled, entitlementRpc, isRecord, refusal, type EntitlementRefusal,
} from "./world-entitlements";

/*
  WO-CN-17: read-only mounts of entitled catalog Worlds (design 8.3), behind TAVONEL_CATALOG_MOUNTS_ENABLED.

  A mount exposes an entitled release to the workspace's readers as one more collection id. This module owns what a mount IS and what
  it may be used for; it does not touch the readers. The one lookup that makes a mounted World appear in `list_worlds`, `get_world`,
  `search`, `ask_world` and `fetch` belongs in `lib/world-store.ts` and is CN-17R, a separately approved work order with the I-18
  read-MCP regression suite as its gate. What CN-17R calls is here:

    readWorldMount(workspace, ref)      the single reader check: none | active (ids, licence, terms) | ended, from the database row at the
                                        instant of the call. No cache: a revoke is seen by the next read.
    mountProvenance(mount)              the additive `provenance` field, pinned to exactly three keys.
    downloadDecision(workspace, ref)    `download_package` of a mounted World is allowed only when the terms the entitlement was given
                                        under allow redistribution.
    refuseMountedTargets(workspace, ids)  a mounted World is never a compile input and never a `propose_*` target: the same NOT_FOUND an
                                        id that does not exist gets, so a caller learns nothing it did not already hold.

  A mounted ref has the shape of a collection id (`collection-` and 32 hex) so the readers that take collection ids accept it; that is
  also why the exclusion has to look the ref up and cannot rely on the pattern. Flag off, every function here answers as if mounts did not
  exist (no store call), so the paths a caller added them to are exactly as before.

  Fail closed: a store that cannot answer, or a body this cannot parse, is a refusal. A doubt about whether a ref is a mount is never
  resolved by treating it as the workspace's own World.
*/

export const MOUNT_DOWNLOAD_REFUSED = "MOUNT_DOWNLOAD_NOT_ALLOWED" as const;

export type MountedWorld = {
  mountId: string;
  listingId: string;
  releaseId: string;
  licenceId: string;
  updates: "pinned" | "follow";
  redistribution: boolean;
};
export type MountRead =
  | { ok: true; state: "none" }
  | { ok: true; state: "ended" }
  | { ok: true; state: "active"; mount: MountedWorld }
  | EntitlementRefusal;

/** The reader's one question. A ref that is not collection-shaped is not a mount, and is not sent to the store. */
export async function readWorldMount(workspaceKey: string, collectionRef: string): Promise<MountRead> {
  if (!WORKSPACE_KEY_PATTERN.test(workspaceKey)) return refusal("ENTITLEMENT_INVALID");
  if (!COLLECTION_ID_PATTERN.test(collectionRef)) return { ok: true, state: "none" };
  const answer = await entitlementRpc("read_foundation_world_mount", { p_workspace_key: workspaceKey, p_mounted_collection_ref: collectionRef });
  if (!answer.ok) return answer;
  const body = answer.body;
  if (!isRecord(body)) return refusal("ENTITLEMENT_STORE_UNAVAILABLE");
  if (body.state === "none" || body.state === "ended") return { ok: true, state: body.state };
  if (
    body.state === "active" && typeof body.mountId === "string" && UUID_PATTERN.test(body.mountId)
    && typeof body.listingId === "string" && LISTING_ID_PATTERN.test(body.listingId)
    && typeof body.releaseId === "string" && RELEASE_ID_PATTERN.test(body.releaseId)
    && typeof body.licenceId === "string" && LICENCE_ID_PATTERN.test(body.licenceId)
    && (body.updates === "pinned" || body.updates === "follow") && typeof body.redistribution === "boolean"
  ) {
    return {
      ok: true, state: "active",
      mount: { mountId: body.mountId, listingId: body.listingId, releaseId: body.releaseId, licenceId: body.licenceId, updates: body.updates, redistribution: body.redistribution },
    };
  }
  // A state this does not know, or an active row missing a field, is the store failing: never "active", never "none".
  return refusal("ENTITLEMENT_STORE_UNAVAILABLE");
}

/** The additive field a reader puts on a mounted World. Exactly these three keys: a test pins them, so a field cannot be added by accident. */
export type MountProvenance = { kind: "mounted"; releaseId: string; licence: string };
export const mountProvenance = (mount: Pick<MountedWorld, "releaseId" | "licenceId">): MountProvenance => ({
  kind: "mounted", releaseId: mount.releaseId, licence: mount.licenceId,
});

export type DownloadDecision =
  /** Not a mount (or mounts are off): the caller applies the rules of the workspace's own World. */
  | { ok: true; mounted: false }
  | { ok: true; mounted: true; provenance: MountProvenance }
  | { ok: false; code: typeof MOUNT_DOWNLOAD_REFUSED | EntitlementRefusal["code"]; status: number };

/** Gate for `download_package` / the package download route. A mount is exportable only when its entitlement says redistribution is allowed. */
export async function downloadDecision(workspaceKey: string, collectionRef: string, env?: Readonly<Record<string, string | undefined>>): Promise<DownloadDecision> {
  if (!catalogMountsEnabled(env)) return { ok: true, mounted: false };
  const read = await readWorldMount(workspaceKey, collectionRef);
  if (!read.ok) return read;
  if (read.state === "none") return { ok: true, mounted: false };
  // An ended mount is not exportable and does not say why: to the caller it is a World that is not there.
  if (read.state === "ended") return refusal("NOT_FOUND");
  if (!read.mount.redistribution) return { ok: false, code: MOUNT_DOWNLOAD_REFUSED, status: 403 };
  return { ok: true, mounted: true, provenance: mountProvenance(read.mount) };
}

/**
 * The exclusion: mounted Worlds are read-only evidence, never compile inputs and never `propose_*` targets. Any id of `ids` that is an
 * active or ended mount of this workspace makes the whole request NOT_FOUND (the answer for an id that does not exist). Flag off: ok
 * with no store call. A store that cannot answer refuses (503): a compile that cannot tell must not include a mount.
 */
export async function refuseMountedTargets(workspaceKey: string, ids: readonly string[], env?: Readonly<Record<string, string | undefined>>): Promise<{ ok: true } | EntitlementRefusal> {
  if (!catalogMountsEnabled(env)) return { ok: true };
  for (const id of new Set(ids)) {
    if (!COLLECTION_ID_PATTERN.test(id)) continue;
    const read = await readWorldMount(workspaceKey, id);
    if (!read.ok) return read;
    if (read.state !== "none") return refusal("NOT_FOUND");
  }
  return { ok: true };
}

/* ----------------------------------------------------------------- mount, unmount, list */

/** All a client learns of a mount. */
export type PublicMount = { mountId: string; collectionId: string; listingId: string; releaseId: string; licence: string; redistribution: boolean };

export function parsePublicMount(value: unknown): PublicMount | null {
  if (!isRecord(value)) return null;
  const { mountId, mountedCollectionRef, listingId, releaseId, licenceId, redistribution } = value;
  if (typeof mountId !== "string" || !UUID_PATTERN.test(mountId)) return null;
  if (typeof mountedCollectionRef !== "string" || !COLLECTION_ID_PATTERN.test(mountedCollectionRef)) return null;
  if (typeof listingId !== "string" || !LISTING_ID_PATTERN.test(listingId)) return null;
  if (typeof releaseId !== "string" || !RELEASE_ID_PATTERN.test(releaseId)) return null;
  if (typeof licenceId !== "string" || !LICENCE_ID_PATTERN.test(licenceId) || typeof redistribution !== "boolean") return null;
  return { mountId, collectionId: mountedCollectionRef, listingId, releaseId, licence: licenceId, redistribution };
}

/** Mounts one of the workspace's own active entitlements. Another workspace's id and a missing id are the same NOT_FOUND. */
export async function mountWorld(workspaceKey: string, entitlementId: string): Promise<{ ok: true; mount: Omit<PublicMount, "licence" | "redistribution">; replayed: boolean } | EntitlementRefusal> {
  if (!WORKSPACE_KEY_PATTERN.test(workspaceKey) || !UUID_PATTERN.test(entitlementId)) return refusal("ENTITLEMENT_INVALID");
  const answer = await entitlementRpc("mount_foundation_world", { p_workspace_key: workspaceKey, p_entitlement_id: entitlementId });
  if (!answer.ok) return answer;
  const body = answer.body;
  if (!isRecord(body) || typeof body.replayed !== "boolean") return refusal("ENTITLEMENT_STORE_UNAVAILABLE");
  const { mountId, mountedCollectionRef, listingId, releaseId } = body;
  if (
    typeof mountId !== "string" || !UUID_PATTERN.test(mountId) || typeof mountedCollectionRef !== "string" || !COLLECTION_ID_PATTERN.test(mountedCollectionRef)
    || typeof listingId !== "string" || !LISTING_ID_PATTERN.test(listingId) || typeof releaseId !== "string" || !RELEASE_ID_PATTERN.test(releaseId)
  ) {
    return refusal("ENTITLEMENT_STORE_UNAVAILABLE");
  }
  return { ok: true, mount: { mountId, collectionId: mountedCollectionRef, listingId, releaseId }, replayed: body.replayed };
}

export async function unmountWorld(workspaceKey: string, mountId: string): Promise<{ ok: true; removed: boolean } | EntitlementRefusal> {
  if (!WORKSPACE_KEY_PATTERN.test(workspaceKey) || !UUID_PATTERN.test(mountId)) return refusal("ENTITLEMENT_INVALID");
  const answer = await entitlementRpc("unmount_foundation_world", { p_workspace_key: workspaceKey, p_mount_id: mountId });
  if (!answer.ok) return answer;
  if (!isRecord(answer.body) || !Number.isSafeInteger(answer.body.removed)) return refusal("ENTITLEMENT_STORE_UNAVAILABLE");
  return { ok: true, removed: Number(answer.body.removed) > 0 };
}

/** The workspace's readable mounts (active entitlement, not ended), newest first, at most 200. */
export async function listWorldMounts(workspaceKey: string): Promise<{ ok: true; mounts: PublicMount[] } | EntitlementRefusal> {
  if (!WORKSPACE_KEY_PATTERN.test(workspaceKey)) return refusal("ENTITLEMENT_INVALID");
  const answer = await entitlementRpc("list_foundation_world_mounts", { p_workspace_key: workspaceKey });
  if (!answer.ok) return answer;
  if (!Array.isArray(answer.body) || answer.body.length > 200) return refusal("ENTITLEMENT_STORE_UNAVAILABLE");
  const mounts: PublicMount[] = [];
  for (const row of answer.body) {
    const parsed = parsePublicMount(row);
    if (!parsed) return refusal("ENTITLEMENT_STORE_UNAVAILABLE");
    mounts.push(parsed);
  }
  return { ok: true, mounts };
}
