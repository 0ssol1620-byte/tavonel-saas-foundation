import { AGENT_SCOPES, type AgentScope } from "./agent-access";
import { insideAgentMcpDispatch } from "./agent-mcp-dispatch";
import type { ConnectionBatchInput, ConnectionInput, DeveloperScope } from "./developer-contracts";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";

/*
  Three token forms over one table. `tvnl_live_` is a key made in Workspace > Developers; `tvnl_mcp_`
  is one the remote MCP's OAuth flow minted, usable only through /api/mcp (lib/remote-mcp-dispatch.ts);
  `tvnl_agt_` is an agent credential (lib/agent-grants.ts), usable only through /api/agent-mcp
  (lib/agent-mcp-dispatch.ts) and refused here everywhere else.
  The form is inside the stored sha256, so a token cannot be relabelled from one to the other.

  Which form a row holds is its stored `token_kind` (migrations 20261105000000, 20261117130000),
  never its name: a hand-made key someone named "MCP: ..." is still a manual key in every list and
  every revoke (review R2 N1). Authentication refuses a token whose form differs from its row's kind.
*/
const API_KEY_PATTERN = /^tvnl_(live|mcp|agt)_([A-Za-z0-9_-]{12})_([A-Za-z0-9_-]{43})$/;
export type ApiKeyAudience = "api" | "mcp" | "agent";
type TokenForm = "live" | "mcp" | "agt";
type StoredTokenKind = "live" | "mcp" | "agent";

/**
 * The one place a token form maps to its audience and to the `token_kind` its row must store.
 * Exhaustive: a fourth form fails to compile here before it can reach a caller.
 */
function tokenForm(form: TokenForm): { audience: ApiKeyAudience; storedKind: StoredTokenKind } {
  switch (form) {
    case "live": return { audience: "api", storedKind: "live" };
    case "mcp": return { audience: "mcp", storedKind: "mcp" };
    case "agt": return { audience: "agent", storedKind: "agent" };
    default: {
      const unknownForm: never = form;
      throw new TypeError(`unknown token form ${String(unknownForm)}`);
    }
  }
}

/** A fresh token of `form` and the sha256 that is all the store ever keeps of it. */
export async function mintApiKeyToken(form: TokenForm) {
  const prefix = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(9)));
  const secret = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const token = `tvnl_${form}_${prefix}_${secret}`;
  return { prefix, token, sha256: await tokenSha256(token) };
}

/*
  WO-D19-8 (DN-2). With TAVONEL_REMOTE_MCP_REFRESH_ENABLED=true a remote MCP key stays refreshable
  until it is revoked or its refresh token (this TTL) runs out, expired or not. Defined here, not in
  lib/remote-mcp.ts (which re-exports both), because remote-mcp imports this module and the
  Developers inventory below has to apply the same window.
*/
export const REMOTE_MCP_REFRESH_TTL_SECONDS = 30 * 24 * 3600;
export const remoteMcpRefreshEnabled = (env: Readonly<Record<string, string | undefined>> = process.env): boolean =>
  env.TAVONEL_REMOTE_MCP_REFRESH_ENABLED === "true";

/** The most rows one remote MCP key read returns. A read that matches more fails closed, never silently short. */
const REMOTE_MCP_READ_LIMIT = 200;

/** The most keys of each kind the Developers inventory lists; more is reported as `truncated`, never cut silently. */
export const DEVELOPER_INVENTORY_LIMIT = 100;

export type DeveloperApiKey = {
  keyId: string;
  name: string;
  prefix: string;
  scopes: DeveloperScope[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export type FoundationConnection = {
  connectionId: string;
  provider: ConnectionInput["provider"];
  mode: ConnectionInput["mode"];
  displayName: string;
  configuration: Record<string, unknown>;
  secretReference: string | null;
  status: "pending" | "active" | "paused" | "error" | "revoked";
  cursorSha256: string | null;
  lastSyncAt: string | null;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
};

function bytesToBase64Url(bytes: Uint8Array) {
  return Buffer.from(bytes).toString("base64url");
}

async function tokenSha256(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function parseApiKey(row: Record<string, unknown>): DeveloperApiKey | null {
  if (typeof row.key_id !== "string" || typeof row.name !== "string" || typeof row.key_prefix !== "string" || !Array.isArray(row.scopes) || typeof row.created_at !== "string") return null;
  return {
    keyId: row.key_id,
    name: row.name,
    prefix: row.key_prefix,
    scopes: row.scopes as DeveloperScope[],
    createdAt: row.created_at,
    expiresAt: typeof row.expires_at === "string" ? row.expires_at : null,
    lastUsedAt: typeof row.last_used_at === "string" ? row.last_used_at : null,
    revokedAt: typeof row.revoked_at === "string" ? row.revoked_at : null,
  };
}

function parseConnection(row: Record<string, unknown>): FoundationConnection | null {
  if (typeof row.connection_id !== "string" || typeof row.provider !== "string" || typeof row.mode !== "string" || typeof row.display_name !== "string" || typeof row.status !== "string" || typeof row.created_at !== "string" || typeof row.updated_at !== "string") return null;
  return {
    connectionId: row.connection_id,
    provider: row.provider as FoundationConnection["provider"],
    mode: row.mode as FoundationConnection["mode"],
    displayName: row.display_name,
    configuration: row.configuration && typeof row.configuration === "object" ? row.configuration as Record<string, unknown> : {},
    secretReference: typeof row.secret_reference === "string" ? row.secret_reference : null,
    status: row.status as FoundationConnection["status"],
    cursorSha256: typeof row.cursor_sha256 === "string" ? row.cursor_sha256 : null,
    lastSyncAt: typeof row.last_sync_at === "string" ? row.last_sync_at : null,
    lastErrorCode: typeof row.last_error_code === "string" ? row.last_error_code : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function insertAudit(workspaceKey: string, action: string, targetId: string, actor: { userId?: string; keyId?: string }, details: Record<string, unknown> = {}) {
  const config = readSupabaseAdminConfig();
  if (!config) return false;
  try {
    const response = await supabaseAdminRequest(config, "/rest/v1/foundation_developer_audit_events", {
      method: "POST",
      body: JSON.stringify({
        workspace_key: workspaceKey,
        action,
        target_id: targetId,
        actor_user_id: actor.keyId ? null : actor.userId ?? null,
        actor_key_id: actor.keyId ?? null,
        details,
      }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * The Developers inventory, in two reads so the remote MCP's hourly keys never push a hand-made key
 * out of view (review R1 M6): `keys` is the newest 100 keys made by hand (`token_kind` live), any
 * state; `remoteMcpKeys` is the `token_kind` mcp keys that can still be used. Refresh flag off, that
 * is the unexpired ones, a null expiry counting as live. Flag on, it is every unrevoked one minted
 * within the refresh TTL, expired included, because an expired key still refreshes until revoked;
 * that includes keys minted before the flag was turned on, which carry no refresh token (DN-7
 * decides whether to drop them). Every key either list shows is revocable from it.
 *
 * Each list stops at DEVELOPER_INVENTORY_LIMIT, and `truncated` says when more rows matched (DN-7
 * precondition 2): the total comes from the same statement as the rows (`Prefer: count=exact`). A full
 * page whose total is missing or below the rows it holds is DEVELOPER_STORE_BINDING_INVALID, never
 * presented as complete. A short page is complete by `limit` alone, so it needs no total.
 */
export async function listDeveloperApiKeys(workspaceKey: string) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "DEVELOPER_STORE_NOT_CONFIGURED" };
  const read = async (filters: Record<string, string>) => {
    const query = new URLSearchParams({
      select: "key_id,name,key_prefix,scopes,created_at,expires_at,last_used_at,revoked_at",
      workspace_key: `eq.${workspaceKey}`,
      ...filters,
      order: "created_at.desc",
      limit: String(DEVELOPER_INVENTORY_LIMIT),
    });
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_api_keys?${query}`, { headers: { Prefer: "count=exact" } });
    if (!response.ok) return null;
    const rows = await response.json() as unknown;
    if (!Array.isArray(rows) || rows.length > DEVELOPER_INVENTORY_LIMIT) return undefined;
    const parsed = (rows as Array<Record<string, unknown>>).map(parseApiKey);
    if (parsed.some((key) => key === null)) return undefined;
    // PostgREST answers "0-99/250", or "*/0" for no rows; the number after the slash is every row that matched.
    const total = /^(?:\d+-\d+|\*)\/(\d{1,9})$/.exec(response.headers.get("content-range") ?? "")?.[1];
    if (total !== undefined && Number(total) < parsed.length) return undefined;
    if (total === undefined && parsed.length === DEVELOPER_INVENTORY_LIMIT) return undefined;
    return { keys: parsed as DeveloperApiKey[], truncated: total !== undefined && Number(total) > parsed.length };
  };
  try {
    const [manual, remote] = await Promise.all([
      read({ token_kind: "eq.live" }),
      read(remoteMcpRefreshEnabled()
        ? { token_kind: "eq.mcp", revoked_at: "is.null", created_at: `gt.${new Date(Date.now() - REMOTE_MCP_REFRESH_TTL_SECONDS * 1000).toISOString()}` }
        : { token_kind: "eq.mcp", revoked_at: "is.null", or: `(expires_at.is.null,expires_at.gt.${new Date().toISOString()})` }),
    ]);
    if (manual === null || remote === null) return { ok: false as const, code: "DEVELOPER_STORE_READ_FAILED" };
    if (manual === undefined || remote === undefined) return { ok: false as const, code: "DEVELOPER_STORE_BINDING_INVALID" };
    return { ok: true as const, keys: manual.keys, remoteMcpKeys: remote.keys, truncated: { keys: manual.truncated, remoteMcpKeys: remote.truncated } };
  } catch {
    return { ok: false as const, code: "DEVELOPER_STORE_READ_FAILED" };
  }
}

/**
 * The remote MCP keys one member minted in one workspace since `since`, newest first, revoked and
 * expired included unless `narrow` says otherwise. A token lives 3600 s, so a window of TTL + code TTL
 * holds every live one and every one a code could still be replayed against.
 *
 * `narrow` lets a caller read only the rows its decision is about (`nameLike` is a PostgREST like
 * pattern, `*` the wildcard; the caller re-checks the exact name), so other keys cannot crowd them out.
 * More than REMOTE_MCP_READ_LIMIT matching rows is DEVELOPER_STORE_READ_TRUNCATED: a revoke or replay
 * decision taken over a list cut short would miss rows with no signal (review r13 Q1).
 */
export async function listRecentRemoteMcpKeys(workspaceKey: string, userId: string, since: string, narrow?: { nameLike?: string; unrevokedOnly?: boolean }) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "DEVELOPER_STORE_NOT_CONFIGURED" };
  const query = new URLSearchParams({
    select: "key_id,name,key_prefix,scopes,created_at,expires_at,last_used_at,revoked_at",
    workspace_key: `eq.${workspaceKey}`,
    created_by: `eq.${userId}`,
    token_kind: "eq.mcp",
    created_at: `gt.${since}`,
    ...(narrow?.nameLike === undefined ? {} : { name: `like.${narrow.nameLike}` }),
    ...(narrow?.unrevokedOnly ? { revoked_at: "is.null" } : {}),
    order: "created_at.desc",
    limit: String(REMOTE_MCP_READ_LIMIT + 1),
  });
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_api_keys?${query}`);
    if (!response.ok) return { ok: false as const, code: "DEVELOPER_STORE_READ_FAILED" };
    const parsed = ((await response.json()) as Array<Record<string, unknown>>).map(parseApiKey);
    if (parsed.some((key) => key === null)) return { ok: false as const, code: "DEVELOPER_STORE_BINDING_INVALID" };
    if (parsed.length > REMOTE_MCP_READ_LIMIT) return { ok: false as const, code: "DEVELOPER_STORE_READ_TRUNCATED" };
    return { ok: true as const, keys: parsed as DeveloperApiKey[] };
  } catch {
    return { ok: false as const, code: "DEVELOPER_STORE_READ_FAILED" };
  }
}

/** One MCP-kind key by id, revoked or expired included; `key: null` when the member has no such key. */
export async function getRemoteMcpKey(workspaceKey: string, userId: string, keyId: string) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "DEVELOPER_STORE_NOT_CONFIGURED" };
  const query = new URLSearchParams({
    select: "key_id,name,key_prefix,scopes,created_at,expires_at,last_used_at,revoked_at",
    workspace_key: `eq.${workspaceKey}`,
    created_by: `eq.${userId}`,
    token_kind: "eq.mcp",
    key_id: `eq.${keyId}`,
    limit: "1",
  });
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_api_keys?${query}`);
    if (!response.ok) return { ok: false as const, code: "DEVELOPER_STORE_READ_FAILED" };
    const row = ((await response.json()) as Array<Record<string, unknown>>)[0];
    if (!row) return { ok: true as const, key: null };
    const key = parseApiKey(row);
    return key ? { ok: true as const, key } : { ok: false as const, code: "DEVELOPER_STORE_BINDING_INVALID" };
  } catch {
    return { ok: false as const, code: "DEVELOPER_STORE_READ_FAILED" };
  }
}

/**
 * The unrevoked MCP key behind a token presented for revocation, expired included (its refresh token is still live).
 * Unlike authenticateDeveloperApiKey, a store that cannot answer is `ok: false`, never "no such key".
 */
export async function findRemoteMcpKeyByToken(token: string) {
  const match = API_KEY_PATTERN.exec(token);
  if (!match || tokenForm(match[1] as TokenForm).storedKind !== "mcp") return { ok: true as const, key: null };
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "DEVELOPER_STORE_NOT_CONFIGURED" };
  const query = new URLSearchParams({
    select: "key_id,workspace_key,created_by,name,authorization_revision",
    key_prefix: `eq.${match[2]}`,
    token_sha256: `eq.${await tokenSha256(token)}`,
    token_kind: "eq.mcp",
    revoked_at: "is.null",
    limit: "1",
  });
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_api_keys?${query}`);
    if (!response.ok) return { ok: false as const, code: "DEVELOPER_STORE_READ_FAILED" };
    const rows: unknown = await response.json();
    if (!Array.isArray(rows)) return { ok: false as const, code: "DEVELOPER_STORE_BINDING_INVALID" };
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) return { ok: true as const, key: null };
    if (typeof row.key_id !== "string" || typeof row.workspace_key !== "string" || typeof row.created_by !== "string" || typeof row.name !== "string" || !Number.isSafeInteger(row.authorization_revision)) {
      return { ok: false as const, code: "DEVELOPER_STORE_BINDING_INVALID" };
    }
    return { ok: true as const, key: { keyId: row.key_id, workspaceKey: row.workspace_key, userId: row.created_by, name: row.name, authorizationRevision: Number(row.authorization_revision) } };
  } catch {
    return { ok: false as const, code: "DEVELOPER_STORE_READ_FAILED" };
  }
}

export async function createDeveloperApiKey(input: { workspaceKey: string; userId: string; authorizationRevision: number; name: string; scopes: DeveloperScope[]; expiresAt: string | null; audience?: "api" | "mcp" }) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "DEVELOPER_STORE_NOT_CONFIGURED" };
  // Agent credentials are minted only by lib/agent-grants.ts (the grant RPC); this path makes live or mcp keys.
  const { prefix, token, sha256 } = await mintApiKeyToken(input.audience === "mcp" ? "mcp" : "live");
  try {
    const response = await supabaseAdminRequest(config, "/rest/v1/rpc/create_foundation_api_key_authorized", {
      method: "POST",
      body: JSON.stringify({
        p_workspace_key: input.workspaceKey,
        p_name: input.name,
        p_key_prefix: prefix,
        p_token_sha256: sha256,
        p_scopes: input.scopes,
        p_expires_at: input.expiresAt,
        p_actor_user_id: input.userId,
        p_authorization_revision: input.authorizationRevision,
        p_token_kind: input.audience === "mcp" ? "mcp" : "live",
      }),
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      const message = typeof body.message === "string" ? body.message : "";
      return { ok: false as const, code: message.includes("api_key_authorization_changed") ? "AUTHORIZATION_CHANGED_RETRY" : "API_KEY_CREATE_FAILED" };
    }
    const key = parseApiKey(body);
    if (!key) return { ok: false as const, code: "DEVELOPER_STORE_BINDING_INVALID" };
    return { ok: true as const, key, token };
  } catch {
    return { ok: false as const, code: "API_KEY_CREATE_FAILED" };
  }
}

/**
 * Revokes every live remote MCP key (`token_kind` mcp) in every workspace in one write: the operator's
 * rollback lever (app/api/internal/remote-mcp/revoke-all). Returns what it revoked, per workspace.
 */
export async function revokeAllRemoteMcpKeys(now = new Date()) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "DEVELOPER_STORE_NOT_CONFIGURED" };
  const revokedAt = now.toISOString();
  const query = new URLSearchParams({ token_kind: "eq.mcp", revoked_at: "is.null", select: "key_id,workspace_key" });
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_api_keys?${query}`, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ revoked_at: revokedAt }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return { ok: false as const, code: "API_KEY_REVOKE_FAILED" };
    const rows = await response.json() as Array<{ key_id?: unknown; workspace_key?: unknown }>;
    if (!Array.isArray(rows) || rows.some((row) => typeof row.key_id !== "string" || typeof row.workspace_key !== "string")) {
      return { ok: false as const, code: "DEVELOPER_STORE_BINDING_INVALID" };
    }
    const byWorkspace: Record<string, number> = {};
    for (const row of rows) byWorkspace[row.workspace_key as string] = (byWorkspace[row.workspace_key as string] ?? 0) + 1;
    return { ok: true as const, revoked: rows.length, byWorkspace, revokedAt };
  } catch {
    return { ok: false as const, code: "API_KEY_REVOKE_FAILED" };
  }
}

export async function revokeDeveloperApiKey(workspaceKey: string, userId: string, authorizationRevision: number, keyId: string) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "DEVELOPER_STORE_NOT_CONFIGURED" };
  try {
    const response = await supabaseAdminRequest(config, "/rest/v1/rpc/revoke_foundation_api_key_authorized", {
      method: "POST",
      body: JSON.stringify({
        p_workspace_key: workspaceKey,
        p_key_id: keyId,
        p_actor_user_id: userId,
        p_authorization_revision: authorizationRevision,
      }),
    });
    const body = await response.json().catch(() => ({})) as { message?: unknown };
    if (!response.ok) {
      const message = typeof body.message === "string" ? body.message : "";
      if (message.includes("api_key_authorization_changed")) return { ok: false as const, code: "AUTHORIZATION_CHANGED_RETRY" };
      if (message.includes("api_key_not_found")) return { ok: false as const, code: "API_KEY_NOT_FOUND" };
      return { ok: false as const, code: "API_KEY_REVOKE_FAILED" };
    }
    return { ok: true as const };
  } catch {
    return { ok: false as const, code: "API_KEY_REVOKE_FAILED" };
  }
}

export async function rotateDeveloperApiKey(input: {
  workspaceKey: string;
  userId: string;
  authorizationRevision: number;
  oldKeyId: string;
  name: string;
  scopes: DeveloperScope[];
  expiresAt: string | null;
}) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "DEVELOPER_STORE_NOT_CONFIGURED" };
  const prefix = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(9)));
  const secret = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const token = `tvnl_live_${prefix}_${secret}`;
  try {
    const response = await supabaseAdminRequest(config, "/rest/v1/rpc/rotate_foundation_api_key", {
      method: "POST",
      body: JSON.stringify({
        p_workspace_key: input.workspaceKey,
        p_old_key_id: input.oldKeyId,
        p_new_name: input.name,
        p_new_prefix: prefix,
        p_new_token_sha256: await tokenSha256(token),
        p_new_scopes: input.scopes,
        p_new_expires_at: input.expiresAt,
        p_actor_user_id: input.userId,
        p_authorization_revision: input.authorizationRevision,
      }),
    });
    const row = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      const message = typeof row.message === "string" ? row.message : "";
      if (message.includes("api_key_authorization_changed")) return { ok: false as const, code: "AUTHORIZATION_CHANGED_RETRY" };
      return { ok: false as const, code: message.includes("api_key_rotation_source_invalid") ? "API_KEY_NOT_FOUND" : "API_KEY_ROTATE_FAILED" };
    }
    if (typeof row.keyId !== "string" || typeof row.keyPrefix !== "string" || typeof row.name !== "string" || !Array.isArray(row.scopes) || typeof row.createdAt !== "string") {
      return { ok: false as const, code: "DEVELOPER_STORE_BINDING_INVALID" };
    }
    return {
      ok: true as const,
      token,
      replacedKeyId: input.oldKeyId,
      key: {
        keyId: row.keyId,
        name: row.name,
        prefix: row.keyPrefix,
        scopes: row.scopes as DeveloperScope[],
        createdAt: row.createdAt,
        expiresAt: typeof row.expiresAt === "string" ? row.expiresAt : null,
        lastUsedAt: null,
        revokedAt: null,
      } satisfies DeveloperApiKey,
    };
  } catch {
    return { ok: false as const, code: "API_KEY_ROTATE_FAILED" };
  }
}

export async function listDeveloperAuditEvents(workspaceKey: string, limit = 100) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "DEVELOPER_STORE_NOT_CONFIGURED" };
  const query = new URLSearchParams({
    select: "event_id,action,target_id,actor_user_id,actor_key_id,details,created_at",
    workspace_key: `eq.${workspaceKey}`,
    order: "created_at.desc",
    limit: String(Math.max(1, Math.min(limit, 200))),
  });
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_developer_audit_events?${query}`);
    if (!response.ok) return { ok: false as const, code: "DEVELOPER_AUDIT_READ_FAILED" };
    const rows = await response.json() as Array<Record<string, unknown>>;
    if (rows.some((row) => typeof row.event_id !== "string" || typeof row.action !== "string" || typeof row.target_id !== "string" || typeof row.created_at !== "string")) {
      return { ok: false as const, code: "DEVELOPER_STORE_BINDING_INVALID" };
    }
    return {
      ok: true as const,
      events: rows.map((row) => ({
        eventId: row.event_id,
        action: row.action,
        targetId: row.target_id,
        actorUserId: typeof row.actor_user_id === "string" ? row.actor_user_id : null,
        actorKeyId: typeof row.actor_key_id === "string" ? row.actor_key_id : null,
        details: row.details && typeof row.details === "object" ? row.details as Record<string, unknown> : {},
        createdAt: row.created_at,
      })),
    };
  } catch {
    return { ok: false as const, code: "DEVELOPER_AUDIT_READ_FAILED" };
  }
}

const isAgentScope = (scope: unknown): scope is AgentScope => (AGENT_SCOPES as readonly unknown[]).includes(scope);

/**
 * The key a token names, or why not. Never throws: a malformed token, an unreachable store and a
 * store answer of any shape all end as a refusal.
 *
 * Audience (workorders/agent-native.md §2.2): an agent token (`tvnl_agt_`) is refused with
 * API_KEY_AUDIENCE_INVALID outside the agent MCP dispatch, before the store is asked. Inside it, its
 * principal holds no developer scope at all (`scopes` is empty) and carries its grant and agent
 * scopes in `agent`, so a REST scope check can never pass for it either.
 */
/** The mark lib/remote-mcp-world-grants.ts puts in the name of a key limited to Worlds (WORLD_GRANT_NAME_MARK plus the tag separator); a test holds the two equal. */
export const WORLD_LIMITED_KEY_MARK = " [Worlds] ~";

export async function authenticateDeveloperApiKey(token: string) {
  const match = typeof token === "string" ? API_KEY_PATTERN.exec(token) : null;
  const config = readSupabaseAdminConfig();
  if (!match || !config) return { ok: false as const, code: "API_KEY_INVALID" };
  const form = tokenForm(match[1] as TokenForm);
  if (form.audience === "agent" && !insideAgentMcpDispatch()) return { ok: false as const, code: "API_KEY_AUDIENCE_INVALID" };
  try {
    const query = new URLSearchParams({
      select: "key_id,workspace_key,created_by,scopes,expires_at,revoked_at,authorization_revision,token_kind,agent_grant_id,name",
      key_prefix: `eq.${match[2]}`,
      token_sha256: `eq.${await tokenSha256(token)}`,
      limit: "1",
    });
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_api_keys?${query}`);
    if (!response.ok) return { ok: false as const, code: "API_KEY_INVALID" };
    const rows: unknown = await response.json();
    const row = Array.isArray(rows) && rows[0] !== null && typeof rows[0] === "object" && !Array.isArray(rows[0]) ? rows[0] as Record<string, unknown> : null;
    // The row's stored kind must be the one this token form maps to -- never the form's own text (`agt` is stored as `agent`).
    if (!row || row.revoked_at || row.token_kind !== form.storedKind || typeof row.key_id !== "string" || typeof row.workspace_key !== "string" || typeof row.created_by !== "string" || !Array.isArray(row.scopes) || !Number.isSafeInteger(row.authorization_revision) || Number(row.authorization_revision) < 1) return { ok: false as const, code: "API_KEY_INVALID" };
    const agent = form.audience === "agent" ? row.agent_grant_id : null;
    if (form.audience === "agent" && (typeof agent !== "string" || row.scopes.length === 0 || !row.scopes.every(isAgentScope))) return { ok: false as const, code: "API_KEY_INVALID" };
    if (row.expires_at !== null && row.expires_at !== undefined && (typeof row.expires_at !== "string" || !(Date.parse(row.expires_at) > Date.now()))) return { ok: false as const, code: "API_KEY_EXPIRED" };
    return {
      ok: true as const,
      principal: {
        kind: "api-key" as const,
        audience: form.audience,
        keyId: row.key_id,
        workspaceKey: row.workspace_key,
        userId: row.created_by,
        scopes: form.audience === "agent" ? [] as DeveloperScope[] : row.scopes as DeveloperScope[],
        agent: typeof agent === "string" ? { grantId: agent, scopes: row.scopes as AgentScope[] } : null,
        authorizationRevision: Number(row.authorization_revision),
        // WO-MCP-3G: a remote-MCP key minted for a grant that names Worlds carries this mark in its name. Present only then, so every other key's principal is unchanged.
        ...(form.audience === "mcp" && typeof row.name === "string" && row.name.includes(WORLD_LIMITED_KEY_MARK) ? { worldLimited: true as const } : {}),
      },
    };
  } catch {
    return { ok: false as const, code: "API_KEY_INVALID" };
  }
}

export async function consumeDeveloperApiRateLimit(input: { keyId: string; workspaceKey: string; scope: DeveloperScope | AgentScope; limit: number }) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "API_RATE_LIMIT_UNAVAILABLE" };
  try {
    const response = await supabaseAdminRequest(config, "/rest/v1/rpc/consume_foundation_api_rate_limit", {
      method: "POST",
      body: JSON.stringify({
        p_key_id: input.keyId,
        p_workspace_key: input.workspaceKey,
        p_scope: input.scope,
        p_limit: input.limit,
      }),
    });
    if (!response.ok) return { ok: false as const, code: "API_RATE_LIMIT_UNAVAILABLE" };
    const allowed = await response.json();
    return allowed === true
      ? { ok: true as const }
      : { ok: false as const, code: "API_RATE_LIMITED" };
  } catch {
    return { ok: false as const, code: "API_RATE_LIMIT_UNAVAILABLE" };
  }
}

export async function listFoundationConnections(workspaceKey: string) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "DEVELOPER_STORE_NOT_CONFIGURED" };
  const query = new URLSearchParams({
    select: "connection_id,provider,mode,display_name,configuration,secret_reference,status,cursor_sha256,last_sync_at,last_error_code,created_at,updated_at",
    workspace_key: `eq.${workspaceKey}`,
    status: "neq.revoked",
    order: "created_at.desc",
    limit: "100",
  });
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_connections?${query}`);
    if (!response.ok) return { ok: false as const, code: "DEVELOPER_STORE_READ_FAILED" };
    const parsed = ((await response.json()) as Array<Record<string, unknown>>).map(parseConnection);
    if (parsed.some((connection) => connection === null)) return { ok: false as const, code: "DEVELOPER_STORE_BINDING_INVALID" };
    return { ok: true as const, connections: parsed as FoundationConnection[] };
  } catch {
    return { ok: false as const, code: "DEVELOPER_STORE_READ_FAILED" };
  }
}

export async function createFoundationConnection(workspaceKey: string, actor: { userId?: string; keyId?: string }, input: ConnectionInput) {
  const config = readSupabaseAdminConfig();
  const userId = actor.userId;
  if (!config || !userId) return { ok: false as const, code: "DEVELOPER_STORE_NOT_CONFIGURED" };
  try {
    const response = await supabaseAdminRequest(config, "/rest/v1/foundation_connections?select=connection_id,provider,mode,display_name,configuration,secret_reference,status,cursor_sha256,last_sync_at,last_error_code,created_at,updated_at", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        workspace_key: workspaceKey,
        provider: input.provider,
        mode: input.mode,
        display_name: input.displayName,
        configuration: input.configuration,
        secret_reference: input.secretReference,
        created_by: userId,
        updated_by: userId,
      }),
    });
    if (!response.ok) return { ok: false as const, code: "CONNECTION_CREATE_FAILED" };
    const connection = parseConnection(((await response.json()) as Array<Record<string, unknown>>)[0] ?? {});
    if (!connection) return { ok: false as const, code: "DEVELOPER_STORE_BINDING_INVALID" };
    if (!await insertAudit(workspaceKey, "connection_created", connection.connectionId, actor, { provider: input.provider, mode: input.mode })) {
      await supabaseAdminRequest(config, `/rest/v1/foundation_connections?connection_id=eq.${connection.connectionId}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "revoked", updated_at: new Date().toISOString() }),
      }).catch(() => undefined);
      return { ok: false as const, code: "DEVELOPER_AUDIT_WRITE_FAILED" };
    }
    return { ok: true as const, connection };
  } catch {
    return { ok: false as const, code: "CONNECTION_CREATE_FAILED" };
  }
}

export async function revokeFoundationConnection(workspaceKey: string, connectionId: string, actor: { userId?: string; keyId?: string }) {
  const config = readSupabaseAdminConfig();
  if (!config || !actor.userId) return { ok: false as const, code: "DEVELOPER_STORE_NOT_CONFIGURED" };
  const query = new URLSearchParams({ connection_id: `eq.${connectionId}`, workspace_key: `eq.${workspaceKey}`, status: "neq.revoked" });
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_connections?${query}`, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ status: "revoked", updated_by: actor.userId, updated_at: new Date().toISOString() }),
    });
    if (!response.ok) return { ok: false as const, code: "CONNECTION_REVOKE_FAILED" };
    const rows = await response.json() as Array<Record<string, unknown>>;
    if (rows.length === 0) return { ok: false as const, code: "CONNECTION_NOT_FOUND" };
    if (!await insertAudit(workspaceKey, "connection_revoked", connectionId, actor)) return { ok: false as const, code: "DEVELOPER_AUDIT_WRITE_FAILED" };
    return { ok: true as const };
  } catch {
    return { ok: false as const, code: "CONNECTION_REVOKE_FAILED" };
  }
}

const SOURCE_BINDING_ERRORS: ReadonlyArray<readonly [string, string]> = [
  ["connection_batch_contract_invalid", "CONNECTION_BATCH_INVALID"],
  ["connection_batch_source_unadmitted", "CONNECTION_SOURCE_NOT_ADMITTED"],
  ["connection_batch_source_invalid", "CONNECTION_SOURCE_MISMATCH"],
  ["connection_batch_source_conflict", "CONNECTION_SOURCE_CONFLICT"],
];

const CONNECTION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The upload capability and confirm refusal for a connection's agent (WO-LF-2): null admits.
 * An absent `connectionId` is today's upload, unchanged. A present one is read on every call: revoked
 * or paused is 423, and a connection of another workspace or a missing one answers exactly the same.
 */
export async function uploadConnectionRefusal(workspaceKey: string, connectionId: unknown): Promise<
  { status: 400 | 423 | 503; code: "CONNECTION_ID_INVALID" | "CONNECTION_NOT_SYNCABLE" | "CONNECTION_STATE_UNAVAILABLE" } | null
> {
  if (connectionId === undefined) return null;
  if (typeof connectionId !== "string" || !CONNECTION_UUID.test(connectionId)) return { status: 400, code: "CONNECTION_ID_INVALID" };
  const config = readSupabaseAdminConfig();
  if (!config) return { status: 503, code: "CONNECTION_STATE_UNAVAILABLE" };
  const query = new URLSearchParams({
    select: "status", connection_id: `eq.${connectionId.toLowerCase()}`, workspace_key: `eq.${workspaceKey}`, limit: "1",
  });
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_connections?${query}`);
    if (!response.ok) return { status: 503, code: "CONNECTION_STATE_UNAVAILABLE" };
    const rows: unknown = await response.json();
    if (!Array.isArray(rows) || rows.length > 1) return { status: 503, code: "CONNECTION_STATE_UNAVAILABLE" };
    // The batch's own rule: revoked and paused are not syncable; pending (before the first batch) is.
    const status = (rows[0] as { status?: unknown } | undefined)?.status;
    if (status === "pending" || status === "active" || status === "error") return null;
    return { status: 423, code: "CONNECTION_NOT_SYNCABLE" };
  } catch {
    return { status: 503, code: "CONNECTION_STATE_UNAVAILABLE" };
  }
}

export async function applyFoundationConnectionBatch(workspaceKey: string, connectionId: string, actor: { userId?: string; keyId?: string }, batch: ConnectionBatchInput) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "DEVELOPER_STORE_NOT_CONFIGURED" };
  try {
    const response = await supabaseAdminRequest(config, "/rest/v1/rpc/apply_foundation_connection_batch", {
      method: "POST",
      body: JSON.stringify({
        p_batch_id: batch.batchId,
        p_workspace_key: workspaceKey,
        p_connection_id: connectionId,
        p_previous_cursor_sha256: batch.previousCursorSha256,
        p_next_cursor_sha256: batch.nextCursorSha256,
        p_manifest_sha256: batch.manifestSha256,
        p_event_count: batch.events.length,
        p_event_manifest: batch.events,
        p_actor_user_id: actor.keyId ? null : actor.userId ?? null,
        p_actor_key_id: actor.keyId ?? null,
      }),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { message?: unknown };
      const message = typeof body.message === "string" ? body.message : "";
      if (message.includes("connection_cursor_conflict")) return { ok: false as const, code: "CONNECTION_CURSOR_CONFLICT" };
      if (message.includes("connection_batch_idempotency_conflict")) return { ok: false as const, code: "CONNECTION_BATCH_CONFLICT" };
      if (message.includes("connection_not_syncable")) return { ok: false as const, code: "CONNECTION_NOT_SYNCABLE" };
      if (message.includes("connection_batch_approved_source_invalid") || message.includes("connection_batch_approved_source_unavailable")) {
        return { ok: false as const, code: "CONNECTION_BATCH_CONFLICT" };
      }
      // 20261127110000: a local document is bound only as a confirmed upload of this workspace.
      for (const [needle, code] of SOURCE_BINDING_ERRORS) if (message.includes(needle)) return { ok: false as const, code };
      return { ok: false as const, code: "CONNECTION_BATCH_FAILED" };
    }
    return { ok: true as const, result: await response.json() as Record<string, unknown> };
  } catch {
    return { ok: false as const, code: "CONNECTION_BATCH_FAILED" };
  }
}
