import type { DeveloperScope } from "./developer-contracts";
import { COLLECTION_ID_PATTERN } from "./immutable-keys";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";
import { withinWorldSourceListing } from "./remote-mcp-dispatch";
import { WORLD_GRANT_MAX_WORLDS, parseWorldIds } from "./remote-mcp-world-ids";
import { listFoundationActiveWorlds } from "./world-store";

/*
  WO-MCP-3G (R12): World-granular grants for the remote read MCP, behind TAVONEL_REMOTE_MCP_WORLD_GRANTS (exactly "true"; off by default).

  A grant is: user + client + workspace + the set of Worlds + scopes + the workspace authorization revision + an expiry + the
  entitlement the workspace held when it was given. It is one row (migration 20261206085000) bound to the one key the token
  endpoint minted for it, so a revoked key is a revoked grant and a refresh copies the row (it never widens it).

  Where it is enforced. Every tool of every layer (bridge, canonical, stage 2, stage 3, resources) reaches the data through the
  eight in-process /api/v1 and /api/compile-jobs requests of app/api/mcp/route.ts. `guardWorldDispatch` wraps that one dispatcher,
  so a tool added later is covered without being named here: a request for a World outside the set is answered by the route's own
  handler as a World that does not exist (the id is swapped for one that cannot exist), and a list is rebuilt from the set.
  The grant row is read once per call, never cached, so a change is seen by the next call: revocation does not wait.

  What a grant that names no World is: no row, a legacy key, today's behaviour exactly. The one thing that is not allowed is a
  half state: a key whose name carries WORLD_GRANT_NAME_MARK but whose row is missing is refused (fail closed), so a failure
  between minting the key and writing the row can never leave a key broader than the person chose.

  Public and internal shapes are separate types: `RemoteMcpWorldChoice` is all the consent page ever receives; the stored grant,
  its client tag, entitlement and key id never leave the server.
*/

type Env = Readonly<Record<string, string | undefined>>;

/** Exactly "true" turns World-granular grants on. Any other value, or none, leaves the read MCP as it was. */
export const remoteMcpWorldGrantsEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_WORLD_GRANTS === "true";

export { WORLD_GRANT_MAX_WORLDS, parseWorldIds };
/** A grant ends this many days after it was given at the latest, refresh or not. A start value, uncalibrated. */
export const WORLD_GRANT_MAX_DAYS = 90;
/** The scan of a workspace's active Worlds is bounded: a page is 50, so 200 Worlds. Past that it refuses rather than guess. */
export const WORLD_SCAN_PAGES = 4;
export const WORLD_GRANT_CONSENT_VERSION = "mcp-world-consent-v1";
/** A key minted for a grant is named `MCP: <client> [Worlds] ~<tag> #<code>`; the database reads this mark to know the row must exist. */
export const WORLD_GRANT_NAME_MARK = " [Worlds]";
/** What the route's own handlers do not have: a collection id no World can hold. An out-of-grant id is swapped for it. */
export const ABSENT_WORLD_ID = "collection-00000000000000000000000000000000";

const KEY_NAME_MAX = 80;
const KEY_NAME_PREFIX = "MCP: ";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKSPACE_KEY = /^pilot-[A-Za-z0-9]{1,16}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/* ------------------------------------------------------------------- consent */

/** A grant that names Worlds never carries documents:read, which is the whole workspace's source list; its sources are listed from the Worlds (WO-E2E-10). */
export const worldGrantScopes = (scopes: readonly DeveloperScope[]): DeveloperScope[] => scopes.filter((scope) => scope !== "documents:read");

const PURPOSE_BY_SCOPE: Readonly<Partial<Record<DeveloperScope, readonly [string, string]>>> = {
  "ask:read": ["search_and_ask", "Search and ask questions of the Worlds you pick, and get answers with their cited evidence."],
  "worlds:read": ["read_evidence", "Read the objects, relations and cited evidence of those Worlds."],
  "collections:read": ["list_worlds", "List the Worlds you pick."],
  "collections:download": ["download_package", "Download a signed package of each World you pick."],
};
/** The stored purposes and the sentences the person was shown, both derived from the scopes: one table, so they cannot disagree. */
export function worldGrantPurposes(scopes: readonly DeveloperScope[]): { ids: string[]; sentences: string[] } {
  const rows = new Map<string, string>();
  for (const scope of scopes) {
    const row = PURPOSE_BY_SCOPE[scope];
    if (row) rows.set(row[0], row[1]);
  }
  return { ids: [...rows.keys()], sentences: [...rows.values()] };
}

/** What the consent page says about keeping and ending. Each sentence states something the code does; none promises more. */
export const worldGrantRetention = (): string[] => [
  "TAVONEL keeps a record of this permission: the AI client, the Worlds you pick, the date, and when it ends.",
  "TAVONEL logs that a call happened (which tool, when, whether it worked), never your question or any document text.",
  `It ends on its own within ${WORLD_GRANT_MAX_DAYS} days, or at once when you revoke it under Workspace › Developers. Anything the AI client already received stays with that client under its own terms; TAVONEL cannot take it back.`,
  "No writing: it cannot upload, compile, activate, roll back or change billing.",
];

/**
 * WO-E2E-10: the scopes the tool gate of /api/mcp and tools/list read for a key limited to Worlds, flag on. The key's own scopes are not changed
 * (nothing is stored or minted): list_sources, which needs documents:read, is let through to the grant's dispatcher when the key holds worlds:read,
 * because there it is answered from the granted Worlds' sources alone. A key without worlds:read gets no stand-in and keeps API_SCOPE_REQUIRED.
 */
export const worldGrantGateScopes = (scopes: readonly DeveloperScope[]): readonly DeveloperScope[] =>
  scopes.includes("worlds:read") && !scopes.includes("documents:read") ? [...scopes, "documents:read"] : scopes;

/* ------------------------------------------------------- public DTO (consent) */

/** The only thing the consent page learns about a World. No digest, no workspace, no source. */
export type RemoteMcpWorldChoice = { worldId: string; revision: number; updatedAt: string };
export type RemoteMcpWorldChoices = {
  worlds: RemoteMcpWorldChoice[];
  /** More Worlds exist than the page lists: the person may pick the listed ones, or all of them. */
  truncated: boolean;
  scopes: DeveloperScope[];
  purposes: string[];
  retention: string[];
  maxDays: number;
};

/** A workspace's active Worlds for the consent list (one page, as the readiness check reads them). Null when the store cannot answer. */
export async function listWorldChoices(workspaceKey: string): Promise<{ worlds: RemoteMcpWorldChoice[]; truncated: boolean } | null> {
  const listed = await listFoundationActiveWorlds(workspaceKey, { limit: WORLD_GRANT_MAX_WORLDS }).catch(() => null);
  if (!listed || !listed.ok) return null;
  return {
    worlds: listed.worlds.map((world) => ({ worldId: world.collectionId, revision: world.revision, updatedAt: world.updatedAt })),
    truncated: listed.nextCursor !== null,
  };
}

/** Is every id in `picked` an active World of this workspace? "unavailable" when the store cannot say: a doubt is not a yes. */
export async function checkActiveWorlds(workspaceKey: string, picked: readonly string[]): Promise<"ok" | "not_active" | "unavailable"> {
  const wanted = new Set(picked);
  let cursor: string | null = null;
  for (let page = 0; page < WORLD_SCAN_PAGES && wanted.size > 0; page++) {
    const listed: Awaited<ReturnType<typeof listFoundationActiveWorlds>> | null = await listFoundationActiveWorlds(workspaceKey, { limit: WORLD_GRANT_MAX_WORLDS, cursor }).catch(() => null);
    if (!listed || !listed.ok) return "unavailable";
    for (const world of listed.worlds) wanted.delete(world.collectionId);
    if (listed.nextCursor === null) return wanted.size === 0 ? "ok" : "not_active";
    cursor = listed.nextCursor;
  }
  return wanted.size === 0 ? "ok" : "unavailable";
}

/* ---------------------------------------------------------------- key naming */

/**
 * The key's name for a grant: the client's own name is cut so the whole name fits the 80 characters the table allows
 * (the legacy name has no such cut and a long client name is refused by the table; this path never relies on that).
 */
export function worldGrantKeyName(clientName: string, tag: string, codeId: string): string {
  const tail = `${WORLD_GRANT_NAME_MARK} ~${tag} #${codeId}`;
  return `${KEY_NAME_PREFIX}${clientName.slice(0, Math.max(1, KEY_NAME_MAX - KEY_NAME_PREFIX.length - tail.length))}${tail}`;
}

/* ----------------------------------------------------------------- the store */

/** The stored grant: internal, never serialised to a client. */
export type WorldGrant = { worldIds: string[]; expiresAt: string; grantRevision: number };
export type WorldGrantRead =
  | { ok: true; state: "none" }
  | { ok: true; state: "active"; grant: WorldGrant }
  /** The grant row's end has passed: the connection is over; the client authorizes again. */
  | { ok: true; state: "expired" }
  /** The key says it was minted for a grant and no row exists: refuse, never fall back to the whole workspace. */
  | { ok: true; state: "missing" }
  | { ok: false; code: "WORLD_GRANT_UNAVAILABLE" };
export type WorldGrantWrite = { ok: true } | { ok: false; code: "WORLD_GRANT_UNAVAILABLE" | "WORLD_GRANT_INVALID" };

async function rpc(name: string, args: Record<string, unknown>): Promise<{ ok: true; body: unknown } | { ok: false; message: string } | null> {
  const config = readSupabaseAdminConfig();
  if (!config) return null;
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/rpc/${name}`, { method: "POST", body: JSON.stringify(args) });
    const text = await response.text();
    const body: unknown = text === "" ? null : JSON.parse(text);
    if (!response.ok) return { ok: false, message: isRecord(body) && typeof body.message === "string" ? body.message : "" };
    return { ok: true, body };
  } catch {
    return { ok: false, message: "" };
  }
}

/** The call-time read. Every answer the store gives that this cannot parse is UNAVAILABLE: a doubt is a refusal. */
export async function readWorldGrant(workspaceKey: string, keyId: string): Promise<WorldGrantRead> {
  if (!WORKSPACE_KEY.test(workspaceKey) || !UUID.test(keyId)) return { ok: false, code: "WORLD_GRANT_UNAVAILABLE" };
  const answer = await rpc("read_foundation_mcp_world_grant", { p_workspace_key: workspaceKey, p_key_id: keyId });
  if (!answer || !answer.ok || !isRecord(answer.body)) return { ok: false, code: "WORLD_GRANT_UNAVAILABLE" };
  const body = answer.body;
  if (body.state === "none" || body.state === "expired" || body.state === "missing") return { ok: true, state: body.state };
  if (body.state !== "active") return { ok: false, code: "WORLD_GRANT_UNAVAILABLE" };
  const worldIds = parseWorldIds(body.worldIds);
  if (!worldIds || typeof body.expiresAt !== "string" || !Number.isFinite(Date.parse(body.expiresAt)) || !Number.isSafeInteger(body.grantRevision)) {
    return { ok: false, code: "WORLD_GRANT_UNAVAILABLE" };
  }
  return { ok: true, state: "active", grant: { worldIds, expiresAt: body.expiresAt, grantRevision: Number(body.grantRevision) } };
}

export type WorldGrantInput = {
  workspaceKey: string;
  keyId: string;
  userId: string;
  clientTag: string;
  clientName: string;
  worldIds: string[];
  scopes: readonly DeveloperScope[];
  authorizationRevision: number;
  entitlement: string;
  expiresAt: string;
};

/** Writes the grant row for a key just minted. The store re-checks that the key is this member's live MCP key. */
export async function createWorldGrant(input: WorldGrantInput): Promise<WorldGrantWrite> {
  const purposes = worldGrantPurposes(input.scopes).ids;
  if (!WORKSPACE_KEY.test(input.workspaceKey) || !UUID.test(input.keyId) || !UUID.test(input.userId) || parseWorldIds(input.worldIds) === null || purposes.length === 0) {
    return { ok: false, code: "WORLD_GRANT_INVALID" };
  }
  const answer = await rpc("create_foundation_mcp_world_grant", {
    p_workspace_key: input.workspaceKey,
    p_key_id: input.keyId,
    p_user_id: input.userId,
    p_client_tag: input.clientTag,
    p_client_name: input.clientName.slice(0, 48),
    p_world_ids: input.worldIds,
    p_scopes: [...input.scopes],
    p_purposes: purposes,
    p_authorization_revision: input.authorizationRevision,
    p_entitlement: input.entitlement,
    p_consent_text_version: WORLD_GRANT_CONSENT_VERSION,
    p_expires_at: input.expiresAt,
  });
  if (!answer) return { ok: false, code: "WORLD_GRANT_UNAVAILABLE" };
  if (answer.ok) return { ok: true };
  return { ok: false, code: /mcp_world_grant_(?:request|key)_invalid/.test(answer.message) ? "WORLD_GRANT_INVALID" : "WORLD_GRANT_UNAVAILABLE" };
}

/* --------------------------------------------------------------------- guard */

type Dispatch = (url: string, init: RequestInit) => Promise<Response>;
const NO_STORE = { "Cache-Control": "no-store" };
const refused = (code: string, status: number) => Response.json({ code }, { status, headers: NO_STORE });

const WORLD_PATH = /^\/api\/v1\/world\/([^/]+)(?:\/(?:objects|relations|evidence|page-images|review))?$/;
const COLLECTION_PATH = /^\/api\/v1\/collections\/([^/]+)\/(?:search|ask|download)$/;

/**
 * The dispatcher a World-limited token reaches data through. Closed: the eight request shapes the route knows and nothing else.
 *  - a World path: an id inside the set goes through untouched; an id that is a well-formed collection id outside it is swapped for
 *    ABSENT_WORLD_ID, so the route's own handler gives the answer it gives for a World that does not exist (the same bytes for
 *    "not yours" and "not there", so a denial never says the id exists); a malformed id goes through and gets its own 400.
 *  - the World list: rebuilt from the set (see `listGrantedWorlds`).
 *  - the source list (only when `sources` is given, WO-E2E-10): see `listGrantedSources`. Without it, and for a compile job, which is bound to no
 *    World: ACCESS_DENIED, said as a category and naming no id.
 */
export function guardWorldDispatch(worldIds: readonly string[], send: Dispatch, sources?: GrantedSources): Dispatch {
  const granted = new Set(worldIds);
  return async (url, init) => {
    const target = new URL(url);
    const method = (init.method ?? "GET").toUpperCase();
    const path = target.pathname;
    if (method === "GET" && path === "/api/v1/collections") return listGrantedWorlds(granted, target, init, send);
    if (method === "GET" && path === "/api/v1/documents" && sources) return listGrantedSources(worldIds, sources, url, init, send);
    const id = (WORLD_PATH.exec(path) ?? COLLECTION_PATH.exec(path))?.[1];
    if (id === undefined) return refused("ACCESS_DENIED", 403);
    if (!COLLECTION_ID_PATTERN.test(id) || granted.has(id)) return send(url, init);
    target.pathname = path.replace(id, ABSENT_WORLD_ID);
    return send(target.toString(), init);
  };
}

/**
 * GET /api/v1/collections for a World-limited token: the route's own pages (so its auth, plan and member scope still apply) are
 * read until the granted Worlds are found, then cut to the caller's cursor and limit in the route's own order
 * (newest first, the cursor is the last id returned). A page cannot be dropped from, because its cursor would name a World that is
 * not granted. A scan that cannot finish in WORLD_SCAN_PAGES pages refuses (503) instead of answering with a partial list.
 */
async function listGrantedWorlds(granted: ReadonlySet<string>, target: URL, init: RequestInit, send: Dispatch): Promise<Response> {
  const rawLimit = target.searchParams.get("limit");
  const limit = rawLimit === null ? 25 : Number(rawLimit);
  const cursor = target.searchParams.get("cursor");
  // Anything the route would refuse is the route's to refuse, in its own words.
  if (!Number.isInteger(limit) || limit < 1 || limit > WORLD_GRANT_MAX_WORLDS || (cursor !== null && !COLLECTION_ID_PATTERN.test(cursor))) return send(target.toString(), init);
  const kept: Array<Record<string, unknown>> = [];
  const seen: string[] = [];
  let after: string | null = null;
  for (let page = 0; ; page++) {
    const next = new URL(target.toString());
    next.searchParams.set("limit", String(WORLD_GRANT_MAX_WORLDS));
    if (after === null) next.searchParams.delete("cursor"); else next.searchParams.set("cursor", after);
    const response = await send(next.toString(), init);
    if (!response.ok) return response;
    const body: unknown = await response.json().catch(() => null);
    const rows = isRecord(body) && Array.isArray(body.collections) ? body.collections : null;
    const pageInfo = isRecord(body) && isRecord(body.page) ? body.page : null;
    if (!rows || !pageInfo) return refused("WORLD_GRANT_UNAVAILABLE", 503);
    for (const row of rows) {
      if (!isRecord(row) || typeof row.collectionId !== "string") continue;
      seen.push(row.collectionId);
      if (granted.has(row.collectionId)) kept.push(row);
    }
    const more = typeof pageInfo.nextCursor === "string" ? pageInfo.nextCursor : null;
    if (more === null || kept.length >= granted.size) break;
    if (page + 1 >= WORLD_SCAN_PAGES) return refused("WORLD_GRANT_UNAVAILABLE", 503);
    after = more;
  }
  // The cursor's place is its place in the route's order, granted or not. One the scan never reached is older than every
  // granted World (or names nothing), so nothing follows it.
  const from = cursor === null ? 0 : seen.indexOf(cursor) + 1;
  const later = new Set(cursor !== null && from === 0 ? [] : seen.slice(from));
  const rest = kept.filter((row) => cursor === null || later.has(row.collectionId as string));
  const slice = rest.slice(0, limit);
  return Response.json(
    { code: "COLLECTIONS_LISTED", collections: slice, page: { limit, cursor, nextCursor: rest.length > limit ? (slice[slice.length - 1]!.collectionId as string) : null } },
    { headers: NO_STORE },
  );
}

/* ------------------------------------------------------------ the source list */

/**
 * What the dispatcher needs to answer the source list: the workspace and how to read the sources a World's served package is made of
 * (member-source-scope's collectionSourceGroups). Null is "no readable package" (that World contributes no source); "unavailable" refuses.
 */
export type GrantedSources = {
  workspaceKey: string;
  groups: (workspaceKey: string, worldId: string) => Promise<string[][] | null | "unavailable">;
};

/**
 * GET /api/v1/documents for a World-limited token (WO-E2E-10). The allowed sources are derived, per call, from the granted World ids alone: the
 * sources of each granted World's served package. The route's own listing is read once, with the one documents:read stand-in of
 * developer-auth (so its tenant, plan, member-scope and tombstone rules still apply), and the answer is rebuilt from an allowlist of fields:
 *  - a source outside the granted Worlds is absent, the same as an id nobody has (there is no per-source read to compare);
 *  - the rows are the granted ones only, `partial` keeps only granted ids, and no count or total of the workspace is carried over;
 *  - a store that cannot say which sources a World has, or an answer that is not a source list, is a refusal, never a short list passed off as whole.
 */
async function listGrantedSources(worldIds: readonly string[], sources: GrantedSources, url: string, init: RequestInit, send: Dispatch): Promise<Response> {
  const allowed = new Set<string>();
  const packages = await Promise.all(worldIds.map((worldId) => sources.groups(sources.workspaceKey, worldId).catch((): "unavailable" => "unavailable")));
  for (const groups of packages) {
    if (groups === "unavailable") return refused("WORLD_GRANT_UNAVAILABLE", 503);
    for (const group of groups ?? []) for (const documentId of group) allowed.add(documentId.toLowerCase());
  }
  const response = await withinWorldSourceListing(() => send(url, init));
  if (!response.ok) return response;
  const body: unknown = await response.json().catch(() => null);
  if (!isRecord(body) || body.code !== "OK" || !Array.isArray(body.documents)) return refused("WORLD_GRANT_UNAVAILABLE", 503);
  const granted = (value: unknown) => typeof value === "string" && allowed.has(value.toLowerCase());
  const documents = body.documents.filter((row) => isRecord(row) && granted(row.documentId));
  const partial = isRecord(body.partial) ? body.partial : {};
  const partialIds: unknown[] = Array.isArray(partial.documentIds) ? partial.documentIds.filter(granted) : [];
  const truncated = partial.truncated === true;
  return Response.json(
    { code: "OK", workspaceId: body.workspaceId, documents, ...(truncated || partialIds.length > 0 ? { partial: { documentIds: partialIds, truncated } } : {}) },
    { headers: NO_STORE },
  );
}
