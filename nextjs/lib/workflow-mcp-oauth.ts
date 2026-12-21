import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import {
  PKCE_VERIFIER, REMOTE_MCP_CODE_TTL_SECONDS, checkAuthorizationRequest, openClient, redirectWith, sameText, sha256, type AuthorizationParameters,
} from "./remote-mcp";
import { sealClaims, unsealClaims } from "./sealed-claims";
import { auditOutcome, auditRequired, auditSampled, type AuditSink } from "./workflow-mcp-audit";
import { WORKFLOW_RATE_CLASSES, bucketOf, type RateLimiter } from "./workflow-mcp-ratelimit";
import {
  WORKFLOW_MCP_METADATA_PATH, WORKFLOW_MCP_PATH, WORKFLOW_WRITE_SCOPES, isWorkflowScope, workflowScopesFor, workflowMcpCohortRefusal, workflowMcpEnabled,
  type WorkflowPrincipal, type WorkflowScope,
} from "./workflow-mcp";

/*
  W35-03: OAuth for the Workflow Control MCP, as the issuer's SECOND protected resource beside the
  read-only MCP and the agent MCP (the pattern of lib/agent-oauth.ts). One issuer, its client
  registration and its consent page are the existing ones; this module adds only what is specific to
  the workflow resource:

    - audience: a request whose `resource` is `<origin>/api/mcp-workflow` is answered here; the read-only
      and agent resources are refused as `invalid_target`, and a workflow code or token never opens at
      their steps (own prefix, own AES-GCM purpose)
    - scope: only the five workflow scopes; the two that cause an effect (compile:request, job:cancel)
      are granted only when the person ticked them (`allowRequest: true`)
    - code: sealed, 120 s, PKCE S256, one use (a second redemption is refused and revokes what the
      first issued: OAuth 2.1 section 4.1.3)
    - access token: sealed, self-contained, 900 s, audience-bound, NO refresh token (a person re-consents),
      re-verified on every call against the live membership epoch, role, cohort and a revocation list

  What this file does not do: the issuer's authorize and token routes (app/api/mcp/oauth/*) must hand a
  workflow request to `answerWorkflowAuthorization` / `answerWorkflowToken`; they are outside W35-03's
  write scope, so that two-line hook is a recorded request, not an edit (W35-03 receipt, requests R1-R2).
  State (code ledger, revocations) is a port: see lib/workflow-mcp-runtime.ts for the fail-closed default.
*/

type Env = Readonly<Record<string, string | undefined>>;

export const WORKFLOW_CODE_PREFIX = "tvwfl_code_";
export const WORKFLOW_TOKEN_PREFIX = "tvwfl_at_";
export const WORKFLOW_TOKEN_TTL_SECONDS = 900;
const CODE_PURPOSE = "workflow-code";
const ACCESS_PURPOSE = "workflow-access";
/** Clock skew tolerated on `iat`. */
const SKEW_SECONDS = 60;
const NO_STORE = { "Cache-Control": "no-store" };
const TOKEN_NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

/* ------------------------------------------------------------------- ports */

export type SessionResult =
  | { ok: true; principal: { userId: string; workspaceKey: string; workspaceRole: "owner" | "admin" | "member" | string; authorizationRevision: number; accessSource?: string; email?: string } }
  | { ok: false; code: string; status: number };
export type DirectoryAnswer = { ok: true; active: boolean; role: "owner" | "admin" | "member"; authorizationRevision: number } | { ok: false };
export type WorkflowAuthDeps = {
  env?: Env;
  now: () => number;
  /** The signed-in workspace member at the consent step (the existing cookie session). */
  session: (request: Request) => Promise<SessionResult>;
  /** Product access at the token step: a free evaluation never holds a workflow credential. */
  product: (workspaceKey: string, userId: string) => Promise<{ ok: true; source: string } | { ok: false; status: number; code: string }>;
  /** The live membership: read on every authenticated call, so a demoted or removed person stops at once. */
  directory: { current(workspaceKey: string, userId: string): Promise<DirectoryAnswer> };
  /** Revoked token ids (`jti`) and replayed code ids (`code:<id>`). */
  revocations: { revoke(id: string, untilMs: number): Promise<void>; isRevoked(id: string): Promise<boolean> };
  /** One-use ledger of authorization codes. `consume` is true exactly once per code id. */
  codes: { consume(codeId: string, untilMs: number): Promise<boolean> };
  /** W35-03b R7: the durable audit sink and the rate limiter. Both fail closed where they guard an effect (a code or a token). Absent: no limit, no record (tests of the pure checks only). */
  audit?: AuditSink | null;
  limiter?: RateLimiter | null;
};

/** The workflow issuer's own identifier (RFC 8414 3.1: an issuer with a path). Distinct from the read-only issuer, which is the bare origin. */
export const workflowIssuer = (origin: string) => `${origin}${WORKFLOW_MCP_PATH}`;

/* ---------------------------------------------------------------- resource */

export const workflowUrls = (origin: string) => ({ resource: `${origin}${WORKFLOW_MCP_PATH}`, resourceMetadata: `${origin}${WORKFLOW_MCP_METADATA_PATH}` });
export const isWorkflowResource = (value: string | undefined, origin: string) =>
  typeof value === "string" && value.replace(/\/$/, "") === workflowUrls(origin).resource;

/** RFC 9728 document of the workflow resource. Public. The authorization server is the workflow issuer (W35-03b), not the read-only one. */
export function workflowResourceMetadata(origin: string, env: Readonly<Record<string, string | undefined>> = process.env) {
  return {
    resource: workflowUrls(origin).resource,
    authorization_servers: [workflowIssuer(origin)],
    scopes_supported: [...workflowScopesFor(env)],
    bearer_methods_supported: ["header"] as const,
    resource_name: "TAVONEL workflow control (setup requests a person has approved)",
  };
}

/** RFC 6750 section 3 challenge naming the workflow resource's own metadata. */
export function workflowBearerChallenge(origin: string, error?: { error: string; description: string; scope?: string }) {
  const parts = [`resource_metadata="${workflowUrls(origin).resourceMetadata}"`];
  if (error) {
    parts.push(`error="${error.error}"`, `error_description="${error.description.replace(/"/g, "'")}"`);
    if (error.scope) parts.push(`scope="${error.scope}"`);
  }
  return `Bearer ${parts.join(", ")}`;
}

/* ----------------------------------------------------- authorization step */

type WorkflowRequest = { clientId: string; clientName: string; redirectUri: string; codeChallenge: string; scopes: WorkflowScope[]; state: string | null };
export type WorkflowConsentView = { client: { name: string; redirectOrigin: string }; scopes: WorkflowScope[]; writeScopes: WorkflowScope[]; resource: "workflow-mcp"; lifetimeSeconds: number };
type WorkflowCheck =
  | { ok: true; request: WorkflowRequest; view: WorkflowConsentView }
  | { ok: false; redirectTo: string | null; error: string; description: string };

/** The read-only MCP's own checks for client, redirect URI, state, response type and PKCE; then this resource and these scopes. */
export function checkWorkflowAuthorizationRequest(params: AuthorizationParameters, key: Buffer, origin: string, env: Readonly<Record<string, string | undefined>> = process.env): WorkflowCheck {
  const { resource, scope, ...rest } = params;
  // The read-only check stamps `iss` with the origin it is given (RFC 9207): given this issuer's identifier, every redirect it builds names this issuer.
  const base = checkAuthorizationRequest(rest, key, workflowIssuer(origin));
  if (!base.ok) return base;
  const { clientId, client, redirectUri, codeChallenge, state } = base.request;
  const refuse = (error: string, description: string): WorkflowCheck => ({
    ok: false, redirectTo: redirectWith(redirectUri, workflowIssuer(origin), { error, error_description: description, state }), error, description,
  });
  if (!isWorkflowResource(resource, origin)) return refuse("invalid_target", "The resource is not this server's workflow MCP endpoint.");
  const requested = (scope ?? "").split(" ").filter(Boolean);
  // Only the scopes this deployment OFFERS (the source scopes exist behind their own flag); a token already issued keeps working as it was read.
  const offered: readonly string[] = workflowScopesFor(env);
  if (requested.length === 0 || !requested.every((item) => offered.includes(item))) return refuse("invalid_scope", "Name one or more workflow scopes; only workflow scopes can be granted for this endpoint.");
  const scopes = [...new Set(requested)].sort() as WorkflowScope[];
  return {
    ok: true,
    request: { clientId, clientName: client.n, redirectUri, codeChallenge, scopes, state },
    view: { client: base.view.client, scopes, writeScopes: scopes.filter((item) => WORKFLOW_WRITE_SCOPES.includes(item)), resource: "workflow-mcp", lifetimeSeconds: WORKFLOW_TOKEN_TTL_SECONDS },
  };
}

/** The audit record an effect needs first. An absent sink (deps.audit undefined: the pure checks in unit tests) records nothing; a sink that is present but cannot record, or an explicit null, refuses. */
const recorded = async (deps: WorkflowAuthDeps, event: Parameters<typeof auditRequired>[1]): Promise<boolean> => (deps.audit === undefined ? true : auditRequired(deps.audit, event));

/** A refusal when the class's limit is spent (429 + Retry-After) or cannot be checked (503: a limiter that fails open is no limiter); null to go on. */
async function limit(deps: WorkflowAuthDeps, name: "consent" | "token", parts: readonly string[]): Promise<Response | null> {
  if (!deps.limiter) return null;
  try {
    const { limit: max, windowSeconds } = WORKFLOW_RATE_CLASSES[name];
    const verdict = await deps.limiter.consume(bucketOf([name, ...parts]), max, windowSeconds);
    if (verdict.allowed) return null;
    // One row per window: the caller of the token step is not authenticated, the rest of the refusals are counted in the rate windows.
    await auditSampled(deps.audit, deps.limiter, name === "token" ? ["token"] : [name, ...parts], { event: "rate_limited", state: "refused", code: name === "token" ? "TOKEN_RATE_LIMITED" : "CONSENT_RATE_LIMITED" });
    return NextResponse.json({ code: "RATE_LIMITED", error: "slow_down" }, { status: 429, headers: { ...TOKEN_NO_STORE, "Retry-After": String(Math.max(1, verdict.retryAfterSeconds)) } });
  } catch {
    return NextResponse.json({ code: "WORKFLOW_RATE_LIMIT_UNAVAILABLE", error: "temporarily_unavailable" }, { status: 503, headers: NO_STORE });
  }
}

type CodeClaims = { v: 1; c: string; r: string; ch: string; s: WorkflowScope[]; u: string; w: string; a: number; exp: number; j: string };

/**
 * POST /api/mcp/oauth/authorize for a request naming the workflow resource: describe, deny, or approve.
 * Approve needs a signed-in owner or admin, no free evaluation, inside the cohort. Effect scopes are
 * granted only when the person ticked them.
 */
export async function answerWorkflowAuthorization(
  request: Request,
  body: { decision?: unknown; allowRequest?: unknown },
  parameters: AuthorizationParameters,
  key: Buffer,
  origin: string,
  deps: WorkflowAuthDeps,
): Promise<Response> {
  const checked = checkWorkflowAuthorizationRequest(parameters, key, origin, deps.env ?? process.env);
  if (!checked.ok) {
    return checked.redirectTo === null
      ? NextResponse.json({ code: "AUTHORIZATION_REQUEST_INVALID", error: checked.error, description: checked.description }, { status: 400, headers: NO_STORE })
      : NextResponse.json({ code: "AUTHORIZATION_REQUEST_REJECTED", error: checked.error, description: checked.description, redirectTo: checked.redirectTo }, { headers: NO_STORE });
  }
  if (body.decision === "describe") return NextResponse.json({ code: "AUTHORIZATION_REQUEST_VALID", ...checked.view }, { headers: NO_STORE });
  if (body.decision === "deny") {
    const redirectTo = redirectWith(checked.request.redirectUri, workflowIssuer(origin), { error: "access_denied", error_description: "The workspace member declined.", state: checked.request.state });
    // Only a signed-in person's decision is a security record. An anonymous deny writes nothing: the table is append-only and anyone can call this.
    if (request.headers.get("authorization")) {
      const who = await deps.session(request);
      if (who.ok) await auditOutcome(deps.audit, { event: "oauth_consent_denied", workspaceKey: who.principal.workspaceKey, actor: who.principal.userId, state: "refused", code: "AUTHORIZATION_DENIED" });
    }
    return NextResponse.json({ code: "AUTHORIZATION_DENIED", redirectTo }, { headers: NO_STORE });
  }
  if (body.decision !== "approve") return NextResponse.json({ code: "AUTHORIZATION_DECISION_INVALID" }, { status: 400, headers: NO_STORE });

  const auth = await deps.session(request);
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  if (auth.principal.workspaceRole !== "owner" && auth.principal.workspaceRole !== "admin") {
    return NextResponse.json({ code: "WORKFLOW_MCP_MEMBER_UNAVAILABLE" }, { status: 403, headers: NO_STORE });
  }
  if (auth.principal.accessSource === "trial") return NextResponse.json({ code: "TRIAL_FEATURE_NOT_INCLUDED" }, { status: 402, headers: NO_STORE });
  if (workflowMcpCohortRefusal(auth.principal.workspaceKey, deps.env ?? process.env) !== null) return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: NO_STORE });
  const limited = await limit(deps, "consent", [auth.principal.workspaceKey, auth.principal.userId]);
  if (limited) return limited;
  const scopes = body.allowRequest === true ? checked.request.scopes : checked.request.scopes.filter((scope) => !WORKFLOW_WRITE_SCOPES.includes(scope));
  if (scopes.length === 0) return NextResponse.json({ code: "AUTHORIZATION_SCOPE_EMPTY" }, { status: 400, headers: NO_STORE });
  // The security record first: no code exists that the audit does not know about.
  if (!await recorded(deps, { event: "oauth_consent_granted", phase: "attempt", workspaceKey: auth.principal.workspaceKey, actor: auth.principal.userId, state: scopes.some((s) => WORKFLOW_WRITE_SCOPES.includes(s)) ? "with_effect_scopes" : "read_scopes", code: "OK" })) {
    return NextResponse.json({ code: "WORKFLOW_AUDIT_UNAVAILABLE" }, { status: 503, headers: NO_STORE });
  }
  const claims: CodeClaims = {
    v: 1, c: sha256(checked.request.clientId), r: checked.request.redirectUri, ch: checked.request.codeChallenge, s: scopes,
    u: auth.principal.userId, w: auth.principal.workspaceKey, a: auth.principal.authorizationRevision,
    exp: Math.floor(deps.now() / 1000) + REMOTE_MCP_CODE_TTL_SECONDS, j: randomBytes(16).toString("base64url"),
  };
  const code = `${WORKFLOW_CODE_PREFIX}${sealClaims(CODE_PURPOSE, claims, key)}`;
  return NextResponse.json({ code: "AUTHORIZATION_GRANTED", redirectTo: redirectWith(checked.request.redirectUri, workflowIssuer(origin), { code, state: checked.request.state }) }, { headers: NO_STORE });
}

/* -------------------------------------------------------------- token step */

/** Whether a token request is a workflow code exchange (the issuer's token route hands it here). Flag off or cohort unreadable: never. */
export function isWorkflowTokenRequest(form: URLSearchParams, env: Env = process.env): boolean {
  return workflowMcpEnabled(env) && workflowMcpCohortRefusal("", env) !== "WORKFLOW_COHORT_CONFIG_INVALID"
    && form.get("grant_type") === "authorization_code" && (form.get("code") ?? "").startsWith(WORKFLOW_CODE_PREFIX);
}

type Grant = { userId: string; workspaceKey: string; authorizationRevision: number; scopes: WorkflowScope[]; clientHash: string; codeId: string };
type TokenCheck = { ok: true; grant: Grant } | { ok: false; status: 400 | 401; error: string; error_description: string };

export function checkWorkflowTokenRequest(form: URLSearchParams, key: Buffer, origin: string, now: number): TokenCheck {
  const bad = (error: string, error_description: string, status: 400 | 401 = 400): TokenCheck => ({ ok: false, status, error, error_description });
  if (form.get("grant_type") !== "authorization_code") return bad("unsupported_grant_type", "Only authorization_code is supported for the workflow endpoint.");
  const clientId = form.get("client_id") ?? "";
  if (!openClient(clientId, key)) return bad("invalid_client", "The client is not registered with this server.", 401);
  const code = form.get("code") ?? "";
  const claims = code.startsWith(WORKFLOW_CODE_PREFIX) ? unsealClaims(CODE_PURPOSE, code.slice(WORKFLOW_CODE_PREFIX.length), key) : null;
  if (!claims || claims.v !== 1 || typeof claims.exp !== "number" || typeof claims.ch !== "string" || typeof claims.c !== "string"
    || typeof claims.r !== "string" || typeof claims.u !== "string" || typeof claims.w !== "string" || typeof claims.j !== "string"
    || !Number.isSafeInteger(claims.a) || !Array.isArray(claims.s)) return bad("invalid_grant", "The authorization code is not valid.");
  if (claims.exp <= Math.floor(now / 1000)) return bad("invalid_grant", "The authorization code has expired.");
  if (!sameText(claims.c, sha256(clientId))) return bad("invalid_grant", "The authorization code was issued to another client.");
  const redirectUri = form.get("redirect_uri");
  // Always bound at authorize (checkAuthorizationRequest requires a registered redirect_uri), so always required here (RFC 6749 4.1.3).
  // The read-only MCP's token step accepts its absence; that path is not touched here (owner note in the W35-03 receipt).
  if (redirectUri === null || redirectUri !== claims.r) return bad("invalid_grant", "The redirect URI is required and must match the authorization request.");
  const resource = form.get("resource");
  if (resource !== null && !isWorkflowResource(resource, origin)) return bad("invalid_target", "The resource is not this server's workflow MCP endpoint.");
  const verifier = form.get("code_verifier") ?? "";
  if (!PKCE_VERIFIER.test(verifier) || !sameText(sha256(verifier), claims.ch)) return bad("invalid_grant", "The PKCE verifier does not match.");
  const scopes = (claims.s as unknown[]).filter(isWorkflowScope);
  if (scopes.length !== claims.s.length || scopes.length === 0) return bad("invalid_grant", "The authorization code carries a scope this server does not grant.");
  return { ok: true, grant: { userId: claims.u, workspaceKey: claims.w, authorizationRevision: Number(claims.a), scopes, clientHash: claims.c, codeId: claims.j } };
}

const oauthError = (status: number, error: string, error_description: string, code?: string) =>
  NextResponse.json({ error, error_description, ...(code ? { code } : {}) }, { status, headers: TOKEN_NO_STORE });

/**
 * POST /api/mcp/oauth/token for a workflow code. In order: the code's own checks (expiry, client, redirect,
 * resource, PKCE), the cohort and the plan, then the replay ledger, then one access token.
 */
export async function answerWorkflowToken(form: URLSearchParams, key: Buffer, origin: string, deps: WorkflowAuthDeps): Promise<Response> {
  const now = deps.now();
  // Per registered client, before any check of the code: a guesser of verifiers is stopped here. An unregistered client id costs one decryption and is refused below.
  const client = form.get("client_id") ?? "";
  if (openClient(client, key)) {
    const limited = await limit(deps, "token", [sha256(client)]);
    if (limited) return limited;
  }
  const checked = checkWorkflowTokenRequest(form, key, origin, now);
  if (!checked.ok) return oauthError(checked.status, checked.error, checked.error_description);
  const { grant } = checked;
  if (workflowMcpCohortRefusal(grant.workspaceKey, deps.env ?? process.env) !== null) return oauthError(400, "invalid_target", "The resource is not this server's workflow MCP endpoint.");
  const product = await deps.product(grant.workspaceKey, grant.userId);
  if (!product.ok) return oauthError(product.status, product.status >= 500 ? "temporarily_unavailable" : "access_denied", product.code, product.code);
  if (product.source === "trial") return oauthError(402, "access_denied", "TRIAL_FEATURE_NOT_INCLUDED", "TRIAL_FEATURE_NOT_INCLUDED");

  // The security record first: nothing is issued that the audit does not know about, and a code is not burnt by a refused attempt.
  if (!await recorded(deps, { event: "oauth_token_issued", phase: "attempt", workspaceKey: grant.workspaceKey, actor: grant.userId, state: "issuing", code: "OK", ref: createHash("sha256").update(grant.codeId).digest("hex").slice(0, 32) })) {
    return oauthError(503, "temporarily_unavailable", "WORKFLOW_AUDIT_UNAVAILABLE", "WORKFLOW_AUDIT_UNAVAILABLE");
  }
  // OAuth 2.1 section 4.1.3: a second redemption is refused and what the first one issued is revoked.
  const untilMs = now + (REMOTE_MCP_CODE_TTL_SECONDS + WORKFLOW_TOKEN_TTL_SECONDS + SKEW_SECONDS) * 1000;
  let fresh: boolean;
  try {
    fresh = await deps.codes.consume(grant.codeId, untilMs);
  } catch {
    return oauthError(503, "temporarily_unavailable", "WORKFLOW_STATE_STORE_UNAVAILABLE");
  }
  if (!fresh) {
    // A replay whose first token cannot be revoked is not answered as a plain refusal: the first token may still be live.
    try {
      await deps.revocations.revoke(`code:${grant.codeId}`, untilMs);
    } catch {
      return oauthError(503, "temporarily_unavailable", "The replayed authorization code could not be revoked.", "WORKFLOW_REVOCATION_UNAVAILABLE");
    }
    await auditOutcome(deps.audit, { event: "oauth_code_replayed", workspaceKey: grant.workspaceKey, actor: grant.userId, state: "refused", code: "AUTHORIZATION_CODE_REPLAYED" });
    return oauthError(400, "invalid_grant", "The authorization code was already used.");
  }
  const iat = Math.floor(now / 1000);
  const accessToken = `${WORKFLOW_TOKEN_PREFIX}${sealClaims(ACCESS_PURPOSE, {
    v: 1, iss: workflowIssuer(origin), aud: workflowUrls(origin).resource, iat, exp: iat + WORKFLOW_TOKEN_TTL_SECONDS, jti: randomBytes(16).toString("base64url"), cj: grant.codeId,
    u: grant.userId, w: grant.workspaceKey, a: grant.authorizationRevision, s: grant.scopes, c: grant.clientHash,
  }, key)}`;
  // One structured line per token: the event and the scopes, nothing that names a person or carries the token.
  try { console.info(JSON.stringify({ event: "workflow_oauth_token_issued", scopes: grant.scopes })); } catch { /* telemetry never breaks an answer */ }
  return NextResponse.json({ access_token: accessToken, token_type: "Bearer", expires_in: WORKFLOW_TOKEN_TTL_SECONDS, scope: grant.scopes.join(" ") }, { headers: TOKEN_NO_STORE });
}

/* --------------------------------------------------------------- bearer */

export type WorkflowBearer =
  | { kind: "anonymous" }
  | { kind: "principal"; principal: WorkflowPrincipal }
  | { kind: "rejected"; status: 401 | 403 | 404 | 503; description: string };

/**
 * Authenticates a workflow access token on every call. Nothing but a `tvwfl_at_` token of this audience is
 * accepted (a read-only MCP, agent or developer credential is refused here as it is refused for them), and
 * a sealed token is only the claim: the live membership, cohort and revocation list decide on each call.
 */
export async function verifyWorkflowBearer(authorization: string | null, origin: string, key: Buffer, deps: WorkflowAuthDeps): Promise<WorkflowBearer> {
  if (authorization === null || authorization === "") return { kind: "anonymous" };
  const reject = (description: string, status: 401 | 403 | 404 | 503 = 401): WorkflowBearer => ({ kind: "rejected", status, description });
  // RFC 7235 2.1: the auth scheme is case-insensitive (D10).
  const scheme = /^bearer[ \t]+(\S+)[ \t]*$/i.exec(authorization);
  const token = scheme ? scheme[1] : "";
  if (!token.startsWith(WORKFLOW_TOKEN_PREFIX)) return reject("The bearer is not a TAVONEL workflow access token.");
  const c = unsealClaims(ACCESS_PURPOSE, token.slice(WORKFLOW_TOKEN_PREFIX.length), key);
  if (!c || c.v !== 1 || typeof c.aud !== "string" || typeof c.iat !== "number" || typeof c.exp !== "number" || typeof c.jti !== "string"
    || typeof c.cj !== "string" || typeof c.u !== "string" || typeof c.w !== "string" || !Number.isSafeInteger(c.a)
    || !Array.isArray(c.s) || c.s.length === 0 || !c.s.every(isWorkflowScope)) return reject("The access token is not valid.");
  if (c.aud !== workflowUrls(origin).resource) return reject("The access token was not issued for this resource.");
  const nowSeconds = Math.floor(deps.now() / 1000);
  if (c.exp <= nowSeconds) return reject("The access token has expired.");
  // The verifier, not the sealed text, decides how long a token can live: a validly sealed token that names a longer life is refused.
  if (!Number.isSafeInteger(c.iat) || !Number.isSafeInteger(c.exp) || c.exp - c.iat > WORKFLOW_TOKEN_TTL_SECONDS || c.exp <= c.iat) return reject("The access token lifetime is not valid.");
  if (c.iss !== undefined && c.iss !== workflowIssuer(origin)) return reject("The access token was not issued by this server.");
  if (c.iat > nowSeconds + SKEW_SECONDS) return reject("The access token is not valid yet.");
  // The cohort is re-read on every call, so removing a workspace stops its tokens at once.
  if (workflowMcpCohortRefusal(c.w, deps.env ?? process.env) !== null) return reject("Not found.", 404);
  try {
    if (await deps.revocations.isRevoked(c.jti) || await deps.revocations.isRevoked(`code:${c.cj}`)) return reject("The access token was revoked.");
    const member = await deps.directory.current(c.w, c.u);
    if (!member.ok) return reject("Workspace membership could not be read.", 503);
    if (member.authorizationRevision !== c.a) return reject("The workspace authorization changed; connect again.");
    if (!member.active || (member.role !== "owner" && member.role !== "admin")) return reject("This membership may not use the workflow endpoint.", 403);
    return {
      kind: "principal",
      principal: { workspaceKey: c.w, userId: c.u, authorizationRevision: c.a as number, role: member.role, scopes: c.s as WorkflowScope[], tokenId: c.jti },
    };
  } catch {
    return reject("Authorization state could not be read.", 503);
  }
}

/* ------------------------------------------------------------ revocation */

/**
 * RFC 7009 revocation of a workflow access token, by the client it was issued to. Public clients identify themselves by `client_id`
 * only, so the token's client hash must match: another client's token, a token of another audience or a made-up one all answer 200
 * and change nothing (the endpoint is no oracle). Only a request with no token is an error. The mark is durable (deps.revocations).
 */
export async function answerWorkflowRevocation(form: URLSearchParams, key: Buffer, origin: string, deps: WorkflowAuthDeps): Promise<Response> {
  const token = form.get("token");
  if (!token) return NextResponse.json({ error: "invalid_request", error_description: "token is required." }, { status: 400, headers: TOKEN_NO_STORE });
  const clientId = form.get("client_id") ?? "";
  if (!openClient(clientId, key)) return NextResponse.json({}, { headers: TOKEN_NO_STORE });
  const limited = await limit(deps, "token", [sha256(clientId)]);
  if (limited) return limited;
  const claims = token.startsWith(WORKFLOW_TOKEN_PREFIX) ? unsealClaims(ACCESS_PURPOSE, token.slice(WORKFLOW_TOKEN_PREFIX.length), key) : null;
  if (claims && typeof claims.jti === "string" && typeof claims.u === "string" && typeof claims.w === "string"
    && claims.aud === workflowUrls(origin).resource && typeof claims.c === "string" && sameText(claims.c, sha256(clientId))) {
    try {
      await deps.revocations.revoke(claims.jti, deps.now() + (WORKFLOW_TOKEN_TTL_SECONDS + SKEW_SECONDS) * 1000);
    } catch {
      return oauthError(503, "temporarily_unavailable", "The token could not be revoked; try again.", "WORKFLOW_REVOCATION_UNAVAILABLE");
    }
    await auditOutcome(deps.audit, { event: "oauth_token_revoked", workspaceKey: claims.w, actor: claims.u, state: "revoked", code: "OK", ref: createHash("sha256").update(claims.jti).digest("hex").slice(0, 32) });
  }
  return NextResponse.json({}, { headers: TOKEN_NO_STORE });
}
