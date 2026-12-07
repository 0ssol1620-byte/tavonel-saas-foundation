import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";

/*
  WO-CN-17: what a workspace may read of a catalog listing (migration 20261207010000), behind TAVONEL_CATALOG_MOUNTS_ENABLED
  (exactly "true"; off by default).

  An entitlement is the right; a mount (lib/world-mounts.ts) is the pointer that makes it appear to readers. This module is the right:
  grant (idempotent by order or by workspace and listing), revoke (refund, chargeback, takedown, by id or by order), a listing-wide
  takedown, and the workspace's own list. Every call is one security-definer RPC, so the state change and its consequences (a revoke
  removes the mounts) are one database transaction: revocation does not wait for a worker or a reindex.

  The listing id is an opaque text contract frozen by the lead from the catalog registry. Nothing here imports the registry (CN-16
  owns it): a listing's price, licence and terms arrive as arguments, and the terms are copied into the row at grant time.

  There is deliberately no route that grants. A grant follows a payment (CN-18's webhook) or a free claim that must check the
  registry's price (CN-16), and neither exists on this branch: a route that granted on the caller's say-so would be an entitlement
  anyone could give themselves. `grantWorldEntitlement` is a library call for those two callers.

  Fail closed: a store that cannot answer, a body this cannot parse, or an error text it does not know is ENTITLEMENT_STORE_UNAVAILABLE,
  never "allowed" and never "not found". Public and internal shapes are separate: `PublicEntitlement` is all a client ever receives; the
  order reference stays in the database.
*/

type Env = Readonly<Record<string, string | undefined>>;

/** Exactly "true" turns entitlements and mounts on. Any other value, or none, leaves every route and reader as it was. */
export const catalogMountsEnabled = (env: Env = process.env): boolean => env.TAVONEL_CATALOG_MOUNTS_ENABLED === "true";

export const WORKSPACE_KEY_PATTERN = /^pilot-[A-Za-z0-9]{1,16}$/;
/** Assumed registry id shape (UNVERIFIED against CN-16): lower-case, 3 to 64 characters. The database enforces the same text. */
export const LISTING_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/;
export const RELEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/;
export const LICENCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{1,63}$/;
export const ORDER_REF_PATTERN = /^[A-Za-z0-9._:-]{3,128}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ENTITLEMENT_SOURCES = ["free", "purchase", "grant"] as const;
export type EntitlementSource = (typeof ENTITLEMENT_SOURCES)[number];
export const ENTITLEMENT_REVOCATIONS = ["revoked", "refunded", "takedown"] as const;
export type EntitlementRevocation = (typeof ENTITLEMENT_REVOCATIONS)[number];
export type EntitlementState = "active" | EntitlementRevocation;
export type EntitlementUpdates = "pinned" | "follow";

export type EntitlementRefusalCode =
  | "ENTITLEMENT_INVALID"
  | "ENTITLEMENT_ORDER_CONFLICT"
  | "ENTITLEMENT_ALREADY_ACTIVE"
  | "ENTITLEMENT_INACTIVE"
  | "ENTITLEMENT_STORE_UNAVAILABLE"
  | "NOT_FOUND";
export type EntitlementRefusal = { ok: false; code: EntitlementRefusalCode; status: number };

const REFUSALS: Readonly<Record<EntitlementRefusalCode, number>> = {
  ENTITLEMENT_INVALID: 400,
  ENTITLEMENT_ORDER_CONFLICT: 409,
  ENTITLEMENT_ALREADY_ACTIVE: 409,
  ENTITLEMENT_INACTIVE: 403,
  ENTITLEMENT_STORE_UNAVAILABLE: 503,
  NOT_FOUND: 404,
};
export const refusal = (code: EntitlementRefusalCode): EntitlementRefusal => ({ ok: false, code, status: REFUSALS[code] });

/** What the database says when it refuses, and the code the caller gets. Anything not named here is the store failing, not a refusal. */
const DB_REFUSALS: Readonly<Record<string, EntitlementRefusalCode>> = {
  world_entitlement_request_invalid: "ENTITLEMENT_INVALID",
  world_entitlement_workspace_unknown: "ENTITLEMENT_INVALID",
  world_entitlement_order_conflict: "ENTITLEMENT_ORDER_CONFLICT",
  world_entitlement_already_active: "ENTITLEMENT_ALREADY_ACTIVE",
  world_entitlement_inactive: "ENTITLEMENT_INACTIVE",
  // An id that is another workspace's and an id that is nobody's are the same answer.
  world_entitlement_not_found: "NOT_FOUND",
  world_mount_not_found: "NOT_FOUND",
  world_mount_request_invalid: "ENTITLEMENT_INVALID",
};

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** One RPC to the store as the service role. Null body fields are kept; the caller parses. A refusal the database names is mapped; the rest is unavailable. */
export async function entitlementRpc(name: string, args: Record<string, unknown>): Promise<{ ok: true; body: unknown } | EntitlementRefusal> {
  const config = readSupabaseAdminConfig();
  if (!config) return refusal("ENTITLEMENT_STORE_UNAVAILABLE");
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/rpc/${name}`, { method: "POST", body: JSON.stringify(args) });
    const text = await response.text();
    const body: unknown = text === "" ? null : JSON.parse(text);
    if (response.ok) return { ok: true, body };
    const message = isRecord(body) && typeof body.message === "string" ? body.message : "";
    return refusal(DB_REFUSALS[message] ?? "ENTITLEMENT_STORE_UNAVAILABLE");
  } catch {
    return refusal("ENTITLEMENT_STORE_UNAVAILABLE");
  }
}

/* ------------------------------------------------------------------ the public DTO */

/** All a client ever learns of an entitlement. No order reference, no workspace key. */
export type PublicEntitlement = {
  entitlementId: string;
  listingId: string;
  releaseId: string;
  licence: string;
  source: EntitlementSource;
  state: EntitlementState;
  updates: EntitlementUpdates;
  redistribution: boolean;
  startedAt: string;
  endsAt: string | null;
  mounted: boolean;
};

const isIso = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

/** Strict: one field out of shape and the whole row is refused (and so the list), never half-shown. */
export function parsePublicEntitlement(value: unknown): PublicEntitlement | null {
  if (!isRecord(value)) return null;
  const { entitlementId, listingId, releaseId, licenceId, source, state, updates, redistribution, startedAt, endsAt, mounted } = value;
  if (typeof entitlementId !== "string" || !UUID_PATTERN.test(entitlementId)) return null;
  if (typeof listingId !== "string" || !LISTING_ID_PATTERN.test(listingId)) return null;
  if (typeof releaseId !== "string" || !RELEASE_ID_PATTERN.test(releaseId)) return null;
  if (typeof licenceId !== "string" || !LICENCE_ID_PATTERN.test(licenceId)) return null;
  if (!(ENTITLEMENT_SOURCES as readonly unknown[]).includes(source)) return null;
  if (state !== "active" && !(ENTITLEMENT_REVOCATIONS as readonly unknown[]).includes(state)) return null;
  if (updates !== "pinned" && updates !== "follow") return null;
  if (typeof redistribution !== "boolean" || typeof mounted !== "boolean" || !isIso(startedAt)) return null;
  if (endsAt !== null && !isIso(endsAt)) return null;
  return {
    entitlementId, listingId, releaseId, licence: licenceId, source: source as EntitlementSource, state: state as EntitlementState,
    updates, redistribution, startedAt, endsAt: endsAt as string | null, mounted,
  };
}

/* --------------------------------------------------------------------- the store */

export type EntitlementGrantInput = {
  workspaceKey: string;
  listingId: string;
  releaseId: string;
  licenceId: string;
  source: EntitlementSource;
  /** Required for a purchase; the key a webhook replay is recognised by. Never sent to a client. */
  orderRef?: string | null;
  updates: EntitlementUpdates;
  redistribution: boolean;
  endsAt?: string | null;
};

/** Grants an entitlement. Called by a paid-order webhook (CN-18) or a free claim that has checked the registry (CN-16), never by a route of its own. */
export async function grantWorldEntitlement(
  input: EntitlementGrantInput,
): Promise<{ ok: true; entitlementId: string; state: EntitlementState; created: boolean } | EntitlementRefusal> {
  const order = input.orderRef ?? null;
  if (
    !WORKSPACE_KEY_PATTERN.test(input.workspaceKey) || !LISTING_ID_PATTERN.test(input.listingId) || !RELEASE_ID_PATTERN.test(input.releaseId)
    || !LICENCE_ID_PATTERN.test(input.licenceId) || !(ENTITLEMENT_SOURCES as readonly string[]).includes(input.source)
    || (order !== null && !ORDER_REF_PATTERN.test(order)) || (input.source === "purchase" && order === null)
    || (input.updates !== "pinned" && input.updates !== "follow") || typeof input.redistribution !== "boolean"
    || (input.endsAt != null && !isIso(input.endsAt))
  ) {
    return refusal("ENTITLEMENT_INVALID");
  }
  const answer = await entitlementRpc("grant_foundation_world_entitlement", {
    p_workspace_key: input.workspaceKey, p_listing_id: input.listingId, p_release_id: input.releaseId, p_licence_id: input.licenceId,
    p_source: input.source, p_order_ref: order, p_updates: input.updates, p_redistribution: input.redistribution, p_ends_at: input.endsAt ?? null,
  });
  if (!answer.ok) return answer;
  const body = answer.body;
  if (!isRecord(body) || typeof body.entitlementId !== "string" || !UUID_PATTERN.test(body.entitlementId) || typeof body.created !== "boolean"
    || (body.state !== "active" && !(ENTITLEMENT_REVOCATIONS as readonly unknown[]).includes(body.state))) {
    return refusal("ENTITLEMENT_STORE_UNAVAILABLE");
  }
  return { ok: true, entitlementId: body.entitlementId, state: body.state as EntitlementState, created: body.created };
}

export type RevokeResult = { ok: true; revoked: number; mountsRemoved: number; replayed: boolean };
const parseRevokeResult = (body: unknown): RevokeResult | EntitlementRefusal => {
  if (!isRecord(body) || !Number.isSafeInteger(body.revoked) || !Number.isSafeInteger(body.mountsRemoved) || typeof body.replayed !== "boolean") {
    return refusal("ENTITLEMENT_STORE_UNAVAILABLE");
  }
  return { ok: true, revoked: Number(body.revoked), mountsRemoved: Number(body.mountsRemoved), replayed: body.replayed };
};

/**
 * Ends an entitlement by its id or by the order that made it (a refund webhook knows the order). The entitlement flips and its mounts
 * go in the one transaction the database runs: when this answers, no reader can find the World. Exactly one selector.
 */
export async function revokeWorldEntitlement(
  workspaceKey: string,
  selector: { entitlementId: string } | { orderRef: string },
  state: EntitlementRevocation,
): Promise<RevokeResult | EntitlementRefusal> {
  const entitlementId = "entitlementId" in selector ? selector.entitlementId : null;
  const orderRef = "orderRef" in selector ? selector.orderRef : null;
  if (
    !WORKSPACE_KEY_PATTERN.test(workspaceKey) || !(ENTITLEMENT_REVOCATIONS as readonly string[]).includes(state)
    || (entitlementId === null) === (orderRef === null)
    || (entitlementId !== null && !UUID_PATTERN.test(entitlementId)) || (orderRef !== null && !ORDER_REF_PATTERN.test(orderRef))
  ) {
    return refusal("ENTITLEMENT_INVALID");
  }
  const answer = await entitlementRpc("revoke_foundation_world_entitlement", {
    p_workspace_key: workspaceKey, p_entitlement_id: entitlementId, p_order_ref: orderRef, p_state: state,
  });
  return answer.ok ? parseRevokeResult(answer.body) : answer;
}

/** A listing taken down: every active entitlement of it, in every workspace, ends and loses its mounts in one transaction. */
export async function takedownWorldListing(listingId: string): Promise<RevokeResult | EntitlementRefusal> {
  if (!LISTING_ID_PATTERN.test(listingId)) return refusal("ENTITLEMENT_INVALID");
  const answer = await entitlementRpc("takedown_foundation_world_listing", { p_listing_id: listingId });
  return answer.ok ? parseRevokeResult(answer.body) : answer;
}

/** The workspace's own entitlements, newest first, at most 200. One malformed row refuses the list. */
export async function listWorldEntitlements(workspaceKey: string): Promise<{ ok: true; entitlements: PublicEntitlement[] } | EntitlementRefusal> {
  if (!WORKSPACE_KEY_PATTERN.test(workspaceKey)) return refusal("ENTITLEMENT_INVALID");
  const answer = await entitlementRpc("list_foundation_world_entitlements", { p_workspace_key: workspaceKey });
  if (!answer.ok) return answer;
  if (!Array.isArray(answer.body) || answer.body.length > 200) return refusal("ENTITLEMENT_STORE_UNAVAILABLE");
  const entitlements: PublicEntitlement[] = [];
  for (const row of answer.body) {
    const parsed = parsePublicEntitlement(row);
    if (!parsed) return refusal("ENTITLEMENT_STORE_UNAVAILABLE");
    entitlements.push(parsed);
  }
  return { ok: true, entitlements };
}
