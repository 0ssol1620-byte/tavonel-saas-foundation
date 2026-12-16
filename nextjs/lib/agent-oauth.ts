import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import {
  AGENT_OAUTH_REFRESH_IDLE_SECONDS,
  AGENT_OAUTH_REFRESH_MAX_SECONDS,
  AGENT_OAUTH_REFRESH_REUSE_GRACE_SECONDS,
  AGENT_OAUTH_TOKEN_TTL_SECONDS,
  AGENT_SCOPES,
  agentProposalsCohortRefusal,
  agentProposalsEnabled,
  type AgentScope,
} from "./agent-access";
import {
  AGENT_GRANT_STATUS, createAgentGrant, listAgentGrants, normalizeClientLabel, revokeAgentGrant, rotateAgentGrantKey, type AgentGrant,
} from "./agent-grants";
import { recordAgentAudit, recordAgentAuditLimited } from "./agent-audit";
import { grantHasOpenProposals } from "./change-proposals";
import { requireFoundationSession } from "./developer-auth";
import {
  OFFLINE_ACCESS,
  PKCE_VERIFIER,
  REMOTE_MCP_CODE_TTL_SECONDS,
  checkAuthorizationRequest,
  openClient,
  redirectWith,
  remoteMcpRefreshEnabled,
  remoteMcpUrls,
  sameText,
  seal,
  sha256,
  unseal,
  type AuthorizationParameters,
  type CimdConsentHost,
  type RemoteMcpTokenResponse,
} from "./remote-mcp";
import { authorizeFoundationSessionProduct } from "./self-service-trial";

/*
  WO-AGENT-OAUTH-1 (FOUNDER-DECISIONS-20261127 §C): OAuth 2.1 for the agent proposal MCP, so a hosted connector
  (ChatGPT, Claude) can connect to /api/agent-mcp the way it connects to the read-only /api/mcp.

  One issuer, two protected resources. The issuer, its metadata, client registration and the consent page are the
  read-only MCP's (lib/remote-mcp.ts); a request whose `resource` is `<origin>/api/agent-mcp` is answered here
  instead. The two never mix:
    - the authorization code is sealed with its own purpose ("agent-code") under its own prefix, so an agent code
      never opens at the read-only token step and a read-only code never opens here (AES-GCM additional data);
    - the token is a `tvnl_agt_` credential of a new agent grant (lib/agent-grants.ts), so it is served by
      /api/agent-mcp alone and refused by /api/mcp (checkBearer) and every /api/v1 route (authorizeFoundationRequest)
      by the audience rules that already exist; a read-only `tvnl_mcp_` token is refused at /api/agent-mcp the same way;
    - the token holds only the agent scopes the person allowed: agent:read always, agent:propose only when they
      ticked its own line on the consent page.
  A grant only ever reads or proposes: every proposal waits for a person in a signed-in session, exactly as with a
  credential made under Workspace > Developers, and is revoked there (it is the same grant row).

  Whole feature behind TAVONEL_AGENT_PROPOSALS_ENABLED and its cohort (and the issuer behind
  TAVONEL_REMOTE_MCP_ENABLED): off, a request naming the agent resource is the read-only MCP's `invalid_target`.

  Refresh (WO-AGENT-OAUTH-2) only with agentOAuthRefreshEnabled(): the code exchange then also returns a sealed
  `tvagt_refresh_` token bound to the grant and the key it was issued with, and grant_type=refresh_token with such a token
  rotates the key inside the SAME grant (rotate_foundation_agent_grant_key, migration 20261130000000), so the proposals the
  agent made stay its own. Every refresh re-checks the cohort, the plan, and in the RPC the grant, the membership (active,
  owner or admin, same authorization revision) and the key; scopes can only narrow. A rotated-out refresh token presented
  again is reuse and ends the family (every key of the grant), except within AGENT_OAUTH_REFRESH_REUSE_GRACE_SECONDS of the
  rotation while the successor is live, which is a concurrent duplicate and revokes nothing. Off (the default), nothing here
  differs from WO-AGENT-OAUTH-1: no refresh token is issued, and one presented falls through to the read-only token step,
  which cannot open it.
*/

type Env = Readonly<Record<string, string | undefined>>;

/** The flag on and a cohort that can admit someone: the agent route's own first check. */
export function agentOAuthEnabled(env: Env = process.env): boolean {
  return agentProposalsEnabled(env) && agentProposalsCohortRefusal("", env) !== "AGENT_COHORT_CONFIG_INVALID";
}

/**
 * Agent refresh: exactly "true", AND the issuer's own refresh flag (TAVONEL_REMOTE_MCP_REFRESH_ENABLED), because the shared
 * issuer's metadata and registration answers advertise refresh_token only under that flag (GPT OA06: what discovery says must
 * match what the token step does). Anything else is off.
 */
export function agentOAuthRefreshEnabled(env: Env = process.env): boolean {
  return agentOAuthEnabled(env) && remoteMcpRefreshEnabled(env) && env.TAVONEL_AGENT_OAUTH_REFRESH_ENABLED === "true";
}

/** The consent page's lifetime line for the agent endpoint with refresh on; off, the page keeps its 15-minute sentence. */
export function agentConsentLifetime(env: Env = process.env): string | undefined {
  if (!agentOAuthRefreshEnabled(env)) return undefined;
  return `The connection is bound to this workspace. Each access token expires after ${AGENT_OAUTH_TOKEN_TTL_SECONDS / 60} minutes and is renewed `
    + `automatically while the connection is in use; the connection ends after ${AGENT_OAUTH_REFRESH_IDLE_SECONDS / 86_400} days without use, and at the latest `
    + `${AGENT_OAUTH_REFRESH_MAX_SECONDS / 86_400} days after you allow it. Disconnect it at any time under Workspace › Developers › Agent access.`;
}

export function agentMcpUrls(origin: string) {
  return {
    resource: `${origin}/api/agent-mcp`,
    resourceMetadata: `${origin}/.well-known/oauth-protected-resource/api/agent-mcp`,
  };
}

export const isAgentResource = (value: string | undefined, origin: string) =>
  typeof value === "string" && value.replace(/\/$/, "") === agentMcpUrls(origin).resource;

/** RFC 9728 document of the agent resource. Public. Same issuer as the read-only MCP. */
export function agentResourceMetadata(origin: string) {
  return {
    resource: agentMcpUrls(origin).resource,
    authorization_servers: [remoteMcpUrls(origin).issuer],
    // P0 (MCP E2E 2026-12-09): refresh on, the issuer's metadata advertises refresh_token, so a standard client
    // asks for offline_access here too; naming it in the resource's own scopes_supported keeps discovery honest
    // and matches the read-only resource document (remote-mcp.ts). Off, it is not listed, because granting it
    // would mean nothing.
    scopes_supported: agentOAuthRefreshEnabled() ? [...AGENT_SCOPES, OFFLINE_ACCESS] : [...AGENT_SCOPES],
    bearer_methods_supported: ["header"] as const,
    resource_name: "TAVONEL agent proposals (each one reviewed by a person)",
  };
}

/** RFC 6750 §3 challenge naming the agent resource's metadata. */
export function agentBearerChallenge(origin: string, error?: { error: string; description: string; scope?: string }) {
  const parts = [`resource_metadata="${agentMcpUrls(origin).resourceMetadata}"`];
  if (error) {
    parts.push(`error="${error.error}"`, `error_description="${error.description.replace(/"/g, "'")}"`);
    if (error.scope) parts.push(`scope="${error.scope}"`);
  }
  return `Bearer ${parts.join(", ")}`;
}

/* --------------------------------------------------------- authorization step */

type AgentRequest = { clientId: string; clientName: string; redirectUri: string; codeChallenge: string; scopes: AgentScope[]; state: string | null };
/** `lifetime` only with refresh on, so the describe answer is byte-identical to WO-AGENT-OAUTH-1's with it off. */
export type AgentConsentView = { client: { name: string; redirectOrigin: string } & CimdConsentHost; scopes: AgentScope[]; resource: "agent-mcp"; lifetime?: string };
type AgentCheck =
  | { ok: true; request: AgentRequest; view: AgentConsentView }
  | { ok: false; redirectTo: string | null; error: string; description: string };

const isAgentScope = (scope: string): scope is AgentScope => (AGENT_SCOPES as readonly string[]).includes(scope);

/**
 * The read-only MCP's own checks for everything but resource and scope (client, redirect URI, state, response
 * type, PKCE), in its order and with its answers; then this resource and the agent scopes.
 */
export function checkAgentAuthorizationRequest(params: AuthorizationParameters, key: Buffer, origin: string): AgentCheck {
  const { resource, scope, ...rest } = params;
  const base = checkAuthorizationRequest(rest, key, origin);
  if (!base.ok) return base;
  const { clientId, client, redirectUri, codeChallenge, state } = base.request;
  const refuse = (error: string, description: string): AgentCheck => ({
    ok: false, redirectTo: redirectWith(redirectUri, origin, { error, error_description: description, state }), error, description,
  });
  if (!isAgentResource(resource, origin)) return refuse("invalid_target", "The resource is not this server's agent MCP endpoint.");
  /*
    P0 (MCP E2E 2026-12-09): offline_access is accepted and ignored here, exactly as the read-only surface does
    (remote-mcp.ts, checkAuthorizationRequest). It grants no agent scope; it only says the client would like a
    refresh token, and whether one is issued is agentOAuthRefreshEnabled()'s call. The issuer advertises
    refresh_token, so every standard client (Claude Code, ChatGPT) asks for it, and refusing it kept all of them
    off this endpoint. Asking for it alone asks for the default set, as on the read-only surface.
  */
  const requested = (scope ?? "").split(" ").filter((entry) => entry !== "" && entry !== OFFLINE_ACCESS);
  if (!requested.every(isAgentScope)) return refuse("invalid_scope", "Only agent:read and agent:propose can be granted for the agent endpoint.");
  const scopes = (requested.length > 0 ? [...new Set(requested)] : [...AGENT_SCOPES]).sort();
  // Every agent request, initialize included, is authorized with agent:read: a token without it could do nothing.
  if (!scopes.includes("agent:read")) return refuse("invalid_scope", "The agent endpoint needs agent:read.");
  const lifetime = agentConsentLifetime();
  return {
    ok: true,
    request: { clientId, clientName: client.n, redirectUri, codeChallenge, scopes, state },
    view: { client: base.view.client, scopes, resource: "agent-mcp", ...(lifetime === undefined ? {} : { lifetime }) },
  };
}

const AGENT_CODE_PREFIX = "tvagt_code_";
const AGENT_CODE_PURPOSE = "agent-code";

/** Internal. Sealed into the agent authorization code. */
type AgentCodeClaims = {
  v: 1; c: string; r: string; ch: string; s: AgentScope[]; u: string; w: string; a: number;
  /** The grantor's address, shown beside the agent's proposals as with a panel-made grant. */
  e: string | null;
  exp: number; j: string;
};

function issueAgentCode(
  request: AgentRequest,
  scopes: AgentScope[],
  principal: { userId: string; workspaceKey: string; authorizationRevision: number; email?: string },
  key: Buffer,
  origin: string,
  codeId: string,
  now = Date.now(),
) {
  const claims: AgentCodeClaims = {
    v: 1, c: sha256(request.clientId), r: request.redirectUri, ch: request.codeChallenge, s: scopes,
    u: principal.userId, w: principal.workspaceKey, a: principal.authorizationRevision, e: principal.email ?? null,
    exp: Math.floor(now / 1000) + REMOTE_MCP_CODE_TTL_SECONDS, j: codeId,
  };
  return redirectWith(request.redirectUri, origin, { code: `${AGENT_CODE_PREFIX}${seal(AGENT_CODE_PURPOSE, claims, key)}`, state: request.state });
}

const NO_STORE = { "Cache-Control": "no-store" };

/** One structured line per consent decision and per token issued: the event, the scopes, nothing that names a person. */
function audit(event: "agent_oauth_consent" | "agent_oauth_token_issued" | "agent_oauth_token_refreshed" | "agent_oauth_refresh_refused", fields: Record<string, unknown>) {
  try { console.info(JSON.stringify({ event, ...fields })); } catch { /* telemetry never breaks an answer */ }
}

/**
 * POST /api/mcp/oauth/authorize for a request naming the agent resource. The same answers as the read-only MCP's
 * route (describe, deny, approve; no readiness precheck, which is the read-only MCP's cohort), and on approve:
 * a signed-in owner or admin, no free evaluation, inside the agent cohort. agent:propose is granted only when the
 * person ticked its own line (`allowPropose: true`); otherwise the code carries agent:read alone.
 */
export async function answerAgentAuthorization(
  request: Request,
  body: { decision?: unknown; allowPropose?: unknown },
  parameters: AuthorizationParameters,
  key: Buffer,
  origin: string,
): Promise<Response> {
  const checked = checkAgentAuthorizationRequest(parameters, key, origin);
  if (!checked.ok) {
    return checked.redirectTo === null
      ? NextResponse.json({ code: "AUTHORIZATION_REQUEST_INVALID", error: checked.error, description: checked.description }, { status: 400, headers: NO_STORE })
      : NextResponse.json({ code: "AUTHORIZATION_REQUEST_REJECTED", error: checked.error, description: checked.description, redirectTo: checked.redirectTo }, { headers: NO_STORE });
  }
  if (body.decision === "describe") return NextResponse.json({ code: "AUTHORIZATION_REQUEST_VALID", ...checked.view }, { headers: NO_STORE });
  if (body.decision === "deny") {
    audit("agent_oauth_consent", { decision: "deny", requested: checked.request.scopes, redirectOrigin: checked.view.client.redirectOrigin });
    // WO-AGENT-OAUTH-2 B2: a durable row, only for a signed-in person (an anonymous POST must not write the ledger). A refusal is never blocked by it.
    try {
      const person = await requireFoundationSession(request, "observer");
      // Owner or admin only (as approve is), and capped per person: see AGENT_DENY_AUDIT_PER_HOUR.
      if (person?.ok && (person.principal.workspaceRole === "owner" || person.principal.workspaceRole === "admin")) {
        await recordAgentAuditLimited({ workspaceKey: person.principal.workspaceKey, action: "agent_consent_denied", targetId: randomBytes(16).toString("base64url"),
          actorUserId: person.principal.userId, details: { requested: checked.request.scopes, redirectOrigin: checked.view.client.redirectOrigin, clientIdSha256: sha256(checked.request.clientId) } });
      }
    } catch { /* a refusal is never blocked by the session lookup or the ledger */ }
    const redirectTo = redirectWith(checked.request.redirectUri, origin, { error: "access_denied", error_description: "The workspace member declined.", state: checked.request.state });
    return NextResponse.json({ code: "AUTHORIZATION_DENIED", redirectTo }, { headers: NO_STORE });
  }
  if (body.decision !== "approve") return NextResponse.json({ code: "AUTHORIZATION_DECISION_INVALID" }, { status: 400, headers: NO_STORE });

  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  // The agent route serves owners and admins only (WO-C-T3); a member is told before a code exists.
  if (auth.principal.workspaceRole !== "owner" && auth.principal.workspaceRole !== "admin") {
    return NextResponse.json({ code: "AGENT_MCP_MEMBER_UNAVAILABLE" }, { status: 403, headers: NO_STORE });
  }
  // As POST /api/agent-grants: a free evaluation never holds an agent credential; outside the cohort is "not found".
  if (auth.principal.accessSource === "trial") return NextResponse.json({ code: "TRIAL_FEATURE_NOT_INCLUDED" }, { status: 402, headers: NO_STORE });
  if (agentProposalsCohortRefusal(auth.principal.workspaceKey) !== null) return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: NO_STORE });
  const scopes = body.allowPropose === true ? checked.request.scopes : checked.request.scopes.filter((scope) => scope !== "agent:propose");
  audit("agent_oauth_consent", { decision: "approve", requested: checked.request.scopes, granted: scopes, redirectOrigin: checked.view.client.redirectOrigin });
  // WO-AGENT-OAUTH-2 B2: no row, no code. The target is the code's id, which the grant's label carries (#<first 12>) once the code is redeemed.
  const codeId = randomBytes(16).toString("base64url");
  const recorded = await recordAgentAudit({
    workspaceKey: auth.principal.workspaceKey, action: "agent_consent_approved", targetId: codeId, actorUserId: auth.principal.userId,
    details: { requested: checked.request.scopes, granted: scopes, redirectOrigin: checked.view.client.redirectOrigin, clientIdSha256: sha256(checked.request.clientId) },
  });
  if (!recorded.ok) return NextResponse.json({ code: "AGENT_CONSENT_AUDIT_NOT_RECORDED" }, { status: 503, headers: NO_STORE });
  return NextResponse.json({
    code: "AUTHORIZATION_GRANTED",
    redirectTo: issueAgentCode(checked.request, scopes, auth.principal, key, origin, codeId),
  }, { headers: NO_STORE });
}

/* ----------------------------------------------------------------- token step */

const AGENT_REFRESH_PREFIX = "tvagt_refresh_";
const AGENT_REFRESH_PURPOSE = "agent-refresh";

/**
 * Whether the token request is an agent code exchange, or (refresh on) an agent refresh (the route answers both here).
 * Flags off: never, so every such request takes the read-only step, as before.
 */
export function isAgentTokenRequest(form: URLSearchParams, env: Env = process.env): boolean {
  if (!agentOAuthEnabled(env)) return false;
  if (form.get("grant_type") === "authorization_code") return (form.get("code") ?? "").startsWith(AGENT_CODE_PREFIX);
  return agentOAuthRefreshEnabled(env) && form.get("grant_type") === "refresh_token" && (form.get("refresh_token") ?? "").startsWith(AGENT_REFRESH_PREFIX);
}

/** Internal. Sealed into the agent refresh token: the grant and the key it rotates, and the family's absolute end `fx`. */
type AgentRefreshClaims = { v: 1; c: string; s: AgentScope[]; u: string; w: string; a: number; g: string; k: string; exp: number; fx: number };
export type AgentRefreshGrant = {
  userId: string; workspaceKey: string; authorizationRevision: number; grantId: string; keyId: string;
  /** The scopes the new key gets: the sealed ones, or the narrower set the request named. */
  scopes: AgentScope[]; clientId: string; familyExpiresAt: number;
};

export function issueAgentRefreshToken(grant: AgentRefreshGrant, key: Buffer, now = Date.now()): string {
  const claims: AgentRefreshClaims = {
    v: 1, c: sha256(grant.clientId), s: grant.scopes, u: grant.userId, w: grant.workspaceKey, a: grant.authorizationRevision,
    g: grant.grantId, k: grant.keyId, exp: Math.min(Math.floor(now / 1000) + AGENT_OAUTH_REFRESH_IDLE_SECONDS, grant.familyExpiresAt), fx: grant.familyExpiresAt,
  };
  return `${AGENT_REFRESH_PREFIX}${seal(AGENT_REFRESH_PURPOSE, claims, key)}`;
}

type AgentRefreshCheck = { ok: true; grant: AgentRefreshGrant } | { ok: false; status: 400 | 401; error: string; error_description: string };

/** grant_type=refresh_token for the agent resource: the client, the sealed token, its idle and absolute expiry, resource, scope. */
export function checkAgentRefreshRequest(form: URLSearchParams, key: Buffer, origin: string, now = Date.now()): AgentRefreshCheck {
  const bad = (error: string, error_description: string, status: 400 | 401 = 400): AgentRefreshCheck => ({ ok: false, status, error, error_description });
  const clientId = form.get("client_id") ?? "";
  if (!openClient(clientId, key)) return bad("invalid_client", "The client is not registered with this server.", 401);
  const token = form.get("refresh_token") ?? "";
  const claims = token.startsWith(AGENT_REFRESH_PREFIX) ? unseal(AGENT_REFRESH_PURPOSE, token.slice(AGENT_REFRESH_PREFIX.length), key) : null;
  if (!claims || claims.v !== 1 || typeof claims.exp !== "number" || typeof claims.fx !== "number" || typeof claims.c !== "string"
    || typeof claims.u !== "string" || typeof claims.w !== "string" || typeof claims.g !== "string" || typeof claims.k !== "string"
    || !Number.isSafeInteger(claims.a) || !Array.isArray(claims.s)) {
    return bad("invalid_grant", "The refresh token is not valid.");
  }
  const seconds = Math.floor(now / 1000);
  if (claims.exp <= seconds || claims.fx <= seconds) return bad("invalid_grant", "The refresh token has expired.");
  if (!sameText(claims.c, sha256(clientId))) return bad("invalid_grant", "The refresh token was issued to another client.");
  const resource = form.get("resource");
  if (resource !== null && !isAgentResource(resource, origin)) return bad("invalid_target", "The resource is not this server's agent MCP endpoint.");
  const sealed = (claims.s as unknown[]).filter((scope): scope is AgentScope => typeof scope === "string" && isAgentScope(scope));
  if (sealed.length !== claims.s.length || !sealed.includes("agent:read")) return bad("invalid_grant", "The refresh token carries a scope this server does not grant.");
  // The same acceptance of offline_access as at the authorization step: a client may repeat it on refresh, and it
  // names no agent scope. Asking for it alone is asking for the sealed set, as on the read-only refresh path.
  const requested = form.get("scope");
  const asked = requested === null ? [] : requested.split(" ").filter((entry) => entry !== "" && entry !== OFFLINE_ACCESS);
  const scopes = requested === null || (asked.length === 0 && requested.trim() === OFFLINE_ACCESS) ? sealed : asked;
  if (!scopes.includes("agent:read") || !scopes.every((scope) => (sealed as string[]).includes(scope))) {
    return bad("invalid_scope", "The requested scope exceeds the granted scope.");
  }
  return {
    ok: true,
    grant: {
      userId: claims.u, workspaceKey: claims.w, authorizationRevision: Number(claims.a), grantId: claims.g, keyId: claims.k,
      scopes: (scopes as AgentScope[]).sort(), clientId, familyExpiresAt: claims.fx,
    },
  };
}

type AgentGrantClaims = {
  userId: string; workspaceKey: string; authorizationRevision: number; scopes: AgentScope[]; clientName: string; email: string | null; codeId: string;
  clientId: string;
};
type AgentTokenCheck = { ok: true; grant: AgentGrantClaims } | { ok: false; status: 400 | 401; error: string; error_description: string };

export function checkAgentTokenRequest(form: URLSearchParams, key: Buffer, origin: string, now = Date.now()): AgentTokenCheck {
  const bad = (error: string, error_description: string, status: 400 | 401 = 400): AgentTokenCheck => ({ ok: false, status, error, error_description });
  if (form.get("grant_type") !== "authorization_code") return bad("unsupported_grant_type", "Only authorization_code is supported for the agent endpoint.");
  const clientId = form.get("client_id") ?? "";
  const client = openClient(clientId, key);
  if (!client) return bad("invalid_client", "The client is not registered with this server.", 401);
  const code = form.get("code") ?? "";
  const claims = code.startsWith(AGENT_CODE_PREFIX) ? unseal(AGENT_CODE_PURPOSE, code.slice(AGENT_CODE_PREFIX.length), key) : null;
  if (!claims || claims.v !== 1 || typeof claims.exp !== "number" || typeof claims.ch !== "string" || typeof claims.c !== "string"
    || typeof claims.r !== "string" || typeof claims.u !== "string" || typeof claims.w !== "string" || typeof claims.j !== "string"
    || !Number.isSafeInteger(claims.a) || !Array.isArray(claims.s) || (claims.e !== null && typeof claims.e !== "string")) {
    return bad("invalid_grant", "The authorization code is not valid.");
  }
  if (claims.exp <= Math.floor(now / 1000)) return bad("invalid_grant", "The authorization code has expired.");
  if (!sameText(claims.c, sha256(clientId))) return bad("invalid_grant", "The authorization code was issued to another client.");
  const redirectUri = form.get("redirect_uri");
  if (redirectUri !== null && redirectUri !== claims.r) return bad("invalid_grant", "The redirect URI does not match the authorization request.");
  const resource = form.get("resource");
  if (resource !== null && !isAgentResource(resource, origin)) return bad("invalid_target", "The resource is not this server's agent MCP endpoint.");
  const verifier = form.get("code_verifier") ?? "";
  if (!PKCE_VERIFIER.test(verifier) || !sameText(sha256(verifier), claims.ch)) return bad("invalid_grant", "The PKCE verifier does not match.");
  const scopes = (claims.s as unknown[]).filter((scope): scope is AgentScope => typeof scope === "string" && isAgentScope(scope));
  if (scopes.length !== claims.s.length || !scopes.includes("agent:read")) return bad("invalid_grant", "The authorization code carries a scope this server does not grant.");
  return {
    ok: true,
    grant: {
      userId: claims.u, workspaceKey: claims.w, authorizationRevision: Number(claims.a), scopes,
      clientName: client.n, email: claims.e as string | null, codeId: claims.j, clientId,
    },
  };
}

/** The grant's label: the client's self-chosen name and the code's marker, by which a second redemption is recognised. */
const codeMarker = (codeId: string) => ` #${codeId.slice(0, 12)}`;
const OAUTH_LABEL = / #[A-Za-z0-9_-]{12}$/;

/** An expired OAuth grant is swept only this long after its key expired: twice the agent route's maxDuration, so no call it authorized is still running. */
export const AGENT_OAUTH_SWEEP_GRACE_MS = 120_000;
/** Grants swept per issuance. Start value, uncalibrated. */
export const AGENT_OAUTH_SWEEP_MAX = 10;

/**
 * Review P1 (r1): without refresh every re-consent adds a grant, and an expired-but-unrevoked grant sorts with the live ones in
 * the Agent access list (cap 100), so enough of them could push a live panel credential out of the list that revokes it.
 * After a new token is issued, the person's OAuth-made grants whose credential expired (past the grace) are revoked -- but only
 * those with no open proposal, because revoking a grant withdraws its open proposals and a reconnect must never do that.
 * A revoked row sorts after every live one, so it can no longer hide one. Best effort: a failure here never fails the token.
 * ponytail: a grant whose proposals stay open stays listed until they are decided; the complete fix is the list RPC ordering
 * live credentials first (receipts/WO-AGENT-OAUTH-1/DRAFT-list-live-agent-grants-first.sql, not applied).
 */
/** What one sweep did. Identity: candidates = swept + keptOpen + unknown + deferred (deferred = past the per-issuance cap). */
export type AgentOAuthSweep = { candidates: number; swept: number; keptOpen: number; unknown: number; deferred: number };

/** A server-initiated disconnect (the sweep, a replayed code): the revoke, then its durable row (never blocks the revoke). */
async function revokeAndAudit(grant: AgentGrantClaims, grantId: string, via: "sweep" | "code_replay") {
  const revoked = await revokeAgentGrant(grant.workspaceKey, grant.userId, grantId);
  if (revoked.ok) {
    await recordAgentAudit({ workspaceKey: grant.workspaceKey, action: "agent_grant_disconnected", targetId: grantId, actorUserId: grant.userId,
      details: { via, keysRevoked: revoked.keysRevoked, proposalsWithdrawn: revoked.proposalsWithdrawn } });
  }
  return revoked;
}

async function sweepEndedOAuthGrants(grant: AgentGrantClaims, grants: readonly AgentGrant[], now = Date.now()): Promise<AgentOAuthSweep> {
  // WO-AGENT-OAUTH-2: with refresh on, a grant whose access token ended may still be renewed for the idle window; only past it is it ended.
  const grace = AGENT_OAUTH_SWEEP_GRACE_MS + (agentOAuthRefreshEnabled() ? AGENT_OAUTH_REFRESH_IDLE_SECONDS * 1000 : 0);
  const ended = grants.filter((entry) => entry.revokedAt === null && entry.expiresAt !== null && OAUTH_LABEL.test(entry.clientLabel)
    && Date.parse(entry.expiresAt) + grace <= now);
  const result: AgentOAuthSweep = { candidates: ended.length, swept: 0, keptOpen: 0, unknown: 0, deferred: Math.max(0, ended.length - AGENT_OAUTH_SWEEP_MAX) };
  for (const entry of ended.slice(0, AGENT_OAUTH_SWEEP_MAX)) {
    const open = await grantHasOpenProposals(grant.workspaceKey, entry.grantId);
    if (!open.ok) result.unknown += 1;
    else if (open.open) result.keptOpen += 1;
    else if ((await revokeAndAudit(grant, entry.grantId, "sweep")).ok) result.swept += 1;
    else result.unknown += 1;
  }
  return result;
}
function grantLabel(grant: AgentGrantClaims) {
  const name = [...(normalizeClientLabel(grant.clientName) ?? "MCP client")].slice(0, 30).join("").trim();
  return `${name}${codeMarker(grant.codeId)}`;
}

const TOKEN_NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };
const oauthError = (status: number, error: string, error_description: string, code?: string) =>
  NextResponse.json({ error, error_description, ...(code ? { code } : {}) }, { status, headers: TOKEN_NO_STORE });

/**
 * POST /api/mcp/oauth/token for an agent code: the code, then the cohort, the plan (no free evaluation) and the
 * replay check at issue time, then one new agent grant holding the consented scopes for
 * AGENT_OAUTH_TOKEN_TTL_SECONDS. The grant RPC re-checks the membership revision and writes the api_key_created
 * audit row; Workspace > Developers > Agent access lists and revokes it like any other grant.
 */
export async function answerAgentToken(form: URLSearchParams, key: Buffer, origin: string): Promise<Response> {
  if (form.get("grant_type") === "refresh_token") return answerAgentRefresh(form, key, origin);
  const checked = checkAgentTokenRequest(form, key, origin);
  if (!checked.ok) return oauthError(checked.status, checked.error, checked.error_description);
  const { grant } = checked;
  const cohort = agentProposalsCohortRefusal(grant.workspaceKey);
  // Outside the cohort (or a cohort that admits nobody now) reads exactly like a resource this server does not have.
  if (cohort) return oauthError(400, "invalid_target", "The resource is not this server's agent MCP endpoint.");
  const product = await authorizeFoundationSessionProduct(grant.workspaceKey, grant.userId, "observer");
  if (!product.ok) return oauthError(product.status, product.status >= 500 ? "temporarily_unavailable" : "access_denied", product.code, product.code);
  if (product.access.source === "trial") return oauthError(402, "access_denied", "TRIAL_FEATURE_NOT_INCLUDED", "TRIAL_FEATURE_NOT_INCLUDED");

  // OAuth 2.1 §4.1.3: a second redemption is refused and what the first one issued is revoked.
  // ponytail: list-then-create, as the read-only MCP's token step; two simultaneous redemptions by the PKCE holder can both mint.
  const listed = await listAgentGrants(grant.workspaceKey, grant.userId);
  if (!listed.ok) return oauthError(503, "temporarily_unavailable", listed.code);
  // A list cut at its cap cannot prove the code unused (a revoked first grant sorts past the cap): unknown, so refused.
  if (listed.truncated) return oauthError(503, "temporarily_unavailable", "AGENT_GRANT_LIST_TRUNCATED");
  const marker = codeMarker(grant.codeId);
  const replayed = listed.grants.filter((entry) => entry.clientLabel.endsWith(marker));
  if (replayed.length > 0) {
    for (const entry of replayed) if (entry.revokedAt === null) await revokeAndAudit(grant, entry.grantId, "code_replay");
    return oauthError(400, "invalid_grant", "The authorization code was already used.");
  }

  const created = await createAgentGrant({
    workspaceKey: grant.workspaceKey,
    userId: grant.userId,
    authorizationRevision: grant.authorizationRevision,
    clientLabel: grantLabel(grant),
    grantorEmail: grant.email,
    scopes: grant.scopes,
    ttlSeconds: AGENT_OAUTH_TOKEN_TTL_SECONDS,
  });
  if (!created.ok) {
    if (created.code === "AUTHORIZATION_CHANGED_RETRY") return oauthError(400, "invalid_grant", "The workspace authorization changed since consent.");
    const status = AGENT_GRANT_STATUS[created.code];
    return oauthError(status, status >= 500 ? "temporarily_unavailable" : "access_denied", created.code, created.code);
  }
  audit("agent_oauth_token_issued", { scopes: grant.scopes, sweep: await sweepEndedOAuthGrants(grant, listed.grants).catch(() => null) });
  const response: RemoteMcpTokenResponse = {
    access_token: created.token,
    token_type: "Bearer",
    expires_in: AGENT_OAUTH_TOKEN_TTL_SECONDS,
    scope: grant.scopes.join(" "),
    ...(agentOAuthRefreshEnabled() ? { refresh_token: issueAgentRefreshToken({
      userId: grant.userId, workspaceKey: grant.workspaceKey, authorizationRevision: grant.authorizationRevision, grantId: created.grant.grantId,
      keyId: created.keyId, scopes: grant.scopes, clientId: grant.clientId, familyExpiresAt: Math.floor(Date.now() / 1000) + AGENT_OAUTH_REFRESH_MAX_SECONDS,
    }, key) } : {}),
  };
  return NextResponse.json(response, { headers: TOKEN_NO_STORE });
}

/** What ended a refresh that the connector must answer by connecting again: the grant, the membership or the key moved. */
const REFRESH_ENDED = new Set(["AGENT_GRANT_NOT_FOUND", "AUTHORIZATION_CHANGED_RETRY", "AGENT_REFRESH_INVALID"]);

/**
 * POST /api/mcp/oauth/token, grant_type=refresh_token with an agent refresh token (refresh on only). The token's own checks,
 * then the cohort and the plan as at issue, then one rotation in the store, which re-checks the grant, the membership and the
 * key under their locks. Answers: a new access token and a new refresh token (same family end, possibly narrower scopes), or
 * invalid_grant (reused, superseded, revoked, membership or role moved: connect again), invalid_target (outside the cohort),
 * or 503 (store). A refused refresh never mints.
 */
async function answerAgentRefresh(form: URLSearchParams, key: Buffer, origin: string): Promise<Response> {
  const checked = checkAgentRefreshRequest(form, key, origin);
  if (!checked.ok) return oauthError(checked.status, checked.error, checked.error_description);
  const { grant } = checked;
  if (agentProposalsCohortRefusal(grant.workspaceKey)) return oauthError(400, "invalid_target", "The resource is not this server's agent MCP endpoint.");
  const product = await authorizeFoundationSessionProduct(grant.workspaceKey, grant.userId, "observer");
  if (!product.ok) return oauthError(product.status, product.status >= 500 ? "temporarily_unavailable" : "access_denied", product.code, product.code);
  if (product.access.source === "trial") return oauthError(402, "access_denied", "TRIAL_FEATURE_NOT_INCLUDED", "TRIAL_FEATURE_NOT_INCLUDED");
  const rotated = await rotateAgentGrantKey({
    workspaceKey: grant.workspaceKey, userId: grant.userId, grantId: grant.grantId, authorizationRevision: grant.authorizationRevision,
    presentedKeyId: grant.keyId, scopes: grant.scopes, ttlSeconds: AGENT_OAUTH_TOKEN_TTL_SECONDS, reuseGraceSeconds: AGENT_OAUTH_REFRESH_REUSE_GRACE_SECONDS,
  });
  if (!rotated.ok) {
    if (REFRESH_ENDED.has(rotated.code)) return oauthError(400, "invalid_grant", "The connection was disconnected or the workspace access changed. Connect again.");
    const status = AGENT_GRANT_STATUS[rotated.code];
    return oauthError(status, status >= 500 ? "temporarily_unavailable" : "access_denied", rotated.code, rotated.code);
  }
  if (!rotated.rotated) {
    audit("agent_oauth_refresh_refused", { reason: rotated.reason, keysRevoked: rotated.reason === "reuse" ? rotated.keysRevoked : 0 });
    return oauthError(400, "invalid_grant", "The refresh token was already used.");
  }
  audit("agent_oauth_token_refreshed", { scopes: rotated.scopes });
  const response: RemoteMcpTokenResponse = {
    access_token: rotated.token,
    token_type: "Bearer",
    expires_in: AGENT_OAUTH_TOKEN_TTL_SECONDS,
    scope: rotated.scopes.join(" "),
    refresh_token: issueAgentRefreshToken({ ...grant, keyId: rotated.keyId, scopes: rotated.scopes }, key),
  };
  return NextResponse.json(response, { headers: TOKEN_NO_STORE });
}
