import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  WO-AGENT-OAUTH-2: refresh for the agent resource, against the real route handlers (register, authorize, token,
  authorization-server metadata, /api/agent-mcp, the grant revoke route), the real lib/agent-oauth.ts and the real
  authorizeAgentRequest. GPT OA10 and the refresh test list (receipts/decisions/FOUNDER-DECISIONS-20261127-GPT-LANES-Q1Q5.md).

  The grant store is an in-memory stand-in for lib/agent-grants.ts whose rotation answers as rotate_foundation_agent_grant_key
  (migration 20261130000000) is written to: grant live and the caller's, membership active + owner/admin + same revision, the
  key the grant's, scopes only narrowing, a rotated-out key inside the grace window with a live successor `superseded`, any
  other rotated-out key `reuse` (every key of the grant revoked, the grant kept). That the SQL really does this is
  supabase/tests/agent_grant_rotation.sql's (hosted rehearsal), not this file's. No real store, deployment or host here.
*/

const WS = "pilot-alpha";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const ORIGIN = "https://tavonel.test";
const AGENT_RESOURCE = `${ORIGIN}/api/agent-mcp`;
const GRACE_S = 30;

type Key = { keyId: string; grantId: string; token: string; scopes: string[]; expiresAt: number; revokedAt: number | null };
type Grant = { grantId: string; clientLabel: string; revision: number; revokedAt: string | null; createdAt: string };

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  revokeSession: vi.fn(),
  sessionProduct: vi.fn(),
  product: vi.fn(),
  membership: vi.fn(),
  pilot: vi.fn(),
  authenticate: vi.fn(),
  rate: vi.fn(),
  createGrant: vi.fn(),
  rotate: vi.fn(),
  openProposals: vi.fn(),
  audit: vi.fn(),
  auditRows: [] as Array<Record<string, unknown>>,
  grants: [] as Grant[],
  keys: [] as Key[],
  member: { state: "active", role: "owner", revision: 4 },
}));

vi.mock("@/lib/agent-audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-audit")>()),
  recordAgentAudit: mocks.audit,
  recordAgentAuditLimited: mocks.audit,
}));
vi.mock("@/lib/developer-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./developer-auth")>()),
  requireFoundationSession: mocks.session,
  requireFoundationRevokeSession: mocks.revokeSession,
}));
vi.mock("@/lib/self-service-trial", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./self-service-trial")>()),
  authorizeFoundationSessionProduct: mocks.sessionProduct,
}));
vi.mock("@/lib/billing-product-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./billing-product-access")>()),
  authorizeFoundationProduct: mocks.product,
}));
vi.mock("@/lib/workspace-membership", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./workspace-membership")>()),
  getWorkspaceMembership: mocks.membership,
}));
vi.mock("@/lib/foundation-pilot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./foundation-pilot")>()),
  foundationPilotAccess: mocks.pilot,
}));
vi.mock("@/lib/developer-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./developer-store")>()),
  authenticateDeveloperApiKey: mocks.authenticate,
  consumeDeveloperApiRateLimit: mocks.rate,
}));
vi.mock("@/lib/agent-grants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-grants")>()),
  createAgentGrant: mocks.createGrant,
  rotateAgentGrantKey: mocks.rotate,
  listAgentGrants: async () => ({ ok: true, truncated: false, grants: mocks.grants.map((grant) => ({
    grantId: grant.grantId, clientLabel: grant.clientLabel, createdAt: grant.createdAt, revokedAt: grant.revokedAt, lastUsedAt: null,
    expiresAt: new Date(Math.max(...mocks.keys.filter((key) => key.grantId === grant.grantId).map((key) => key.expiresAt))).toISOString() })) }),
  readAgentGrant: async (_ws: string, grantId: string) => {
    const grant = mocks.grants.find((entry) => entry.grantId === grantId);
    return { ok: true, grant: grant ? { grantId, authorizationRevision: grant.revision, createdAt: grant.createdAt, revokedAt: grant.revokedAt } : null };
  },
  revokeAgentGrant: async (_ws: string, _user: string, grantId: string) => {
    const grant = mocks.grants.find((entry) => entry.grantId === grantId && entry.revokedAt === null);
    if (!grant) return { ok: false, code: "AGENT_GRANT_NOT_FOUND" };
    grant.revokedAt = new Date().toISOString();
    for (const key of mocks.keys) if (key.grantId === grantId && key.revokedAt === null) key.revokedAt = Date.now();
    return { ok: true, revokedAt: grant.revokedAt, keysRevoked: 1, proposalsWithdrawn: 0 };
  },
}));
vi.mock("@/lib/change-proposals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./change-proposals")>()),
  grantHasOpenProposals: mocks.openProposals,
}));

import { insideAgentMcpDispatch } from "./agent-mcp-dispatch";
import { agentConsentLifetime, agentOAuthRefreshEnabled, isAgentTokenRequest } from "./agent-oauth";
import { POST as register } from "../app/api/mcp/oauth/register/route";
import { POST as authorizeRoute } from "../app/api/mcp/oauth/authorize/route";
import { POST as token } from "../app/api/mcp/oauth/token/route";
import { POST as agentMcp } from "../app/api/agent-mcp/route";
import { DELETE as revokeGrant } from "../app/api/agent-grants/[id]/route";
import { GET as authorizationServer } from "../app/.well-known/oauth-authorization-server/route";
import { GET as protectedResource } from "../app/.well-known/oauth-protected-resource/[[...resource]]/route";

const VERIFIER = "agent-oauth-pkce-verifier-0123456789-abcdefghij";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const REDIRECT = "https://client.example/oauth/callback";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
let minted = 0;

const sessionPrincipal = () => ({ ok: true, principal: { kind: "session", workspaceKey: WS, userId: USER, scopes: [], accessSource: "paid",
  authorizationRevision: 4, workspaceRole: "owner", email: "owner@example.com" } });

function newKey(grantId: string, scopes: string[], ttlSeconds: number): Key {
  minted += 1;
  const key: Key = { keyId: id(1000 + minted), grantId, token: `tvnl_agt_${String(minted).padStart(12, "k")}_${"s".repeat(43)}`,
    scopes: [...scopes], expiresAt: Date.now() + ttlSeconds * 1000, revokedAt: null };
  mocks.keys.push(key);
  return key;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.grants.length = 0;
  mocks.keys.length = 0;
  Object.assign(mocks.member, { state: "active", role: "owner", revision: 4 });
  mocks.openProposals.mockResolvedValue({ ok: true, open: false });
  mocks.auditRows.length = 0;
  mocks.audit.mockImplementation(async (event: Record<string, unknown>) => { mocks.auditRows.push(event); return { ok: true }; });
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "agent-oauth-unit-test-sealing-secret-value");
  vi.stubEnv("TAVONEL_REMOTE_MCP_COHORT", WS);
  vi.stubEnv("TAVONEL_AGENT_PROPOSALS_ENABLED", "true");
  vi.stubEnv("TAVONEL_AGENT_PROPOSALS_COHORT", WS);
  vi.stubEnv("TAVONEL_REMOTE_MCP_REFRESH_ENABLED", "true");
  vi.stubEnv("TAVONEL_AGENT_OAUTH_REFRESH_ENABLED", "true");
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  mocks.session.mockResolvedValue(sessionPrincipal());
  mocks.revokeSession.mockResolvedValue(sessionPrincipal());
  mocks.sessionProduct.mockResolvedValue({ ok: true, access: { source: "paid", accessPlan: "studio_access", billingExempt: false, expiresAt: null } });
  mocks.product.mockResolvedValue({ ok: true, source: "paid" });
  mocks.membership.mockImplementation(async () => ({ ok: true, membership: { state: mocks.member.state, authorizationRevision: mocks.member.revision, role: mocks.member.role } }));
  mocks.pilot.mockReturnValue({ membership: { workspaceId: WS }, entitlement: {} });
  mocks.rate.mockResolvedValue({ ok: true });
  mocks.createGrant.mockImplementation(async (input: { clientLabel: string; scopes: string[]; ttlSeconds: number; authorizationRevision: number }) => {
    const grant: Grant = { grantId: id(++minted), clientLabel: input.clientLabel, revision: input.authorizationRevision, revokedAt: null,
      createdAt: new Date().toISOString() };
    mocks.grants.push(grant);
    const key = newKey(grant.grantId, input.scopes, input.ttlSeconds);
    return { ok: true, token: key.token, keyId: key.keyId, grant: { grantId: grant.grantId, clientLabel: grant.clientLabel, createdAt: grant.createdAt,
      expiresAt: new Date(key.expiresAt).toISOString(), revokedAt: null, lastUsedAt: null } };
  });
  // rotate_foundation_agent_grant_key, as the migration is written.
  mocks.rotate.mockImplementation(async (input: { grantId: string; userId: string; authorizationRevision: number; presentedKeyId: string;
    scopes: string[]; ttlSeconds: number; reuseGraceSeconds: number }) => {
    const grant = mocks.grants.find((entry) => entry.grantId === input.grantId);
    if (!grant || grant.revokedAt !== null || input.userId !== USER) return { ok: false, code: "AGENT_GRANT_NOT_FOUND" };
    if (mocks.member.state !== "active" || !["owner", "admin"].includes(mocks.member.role) || mocks.member.revision !== input.authorizationRevision
      || grant.revision !== input.authorizationRevision) return { ok: false, code: "AUTHORIZATION_CHANGED_RETRY" };
    const old = mocks.keys.find((key) => key.keyId === input.presentedKeyId && key.grantId === input.grantId);
    if (!old) return { ok: false, code: "AGENT_REFRESH_INVALID" };
    const now = Date.now();
    if (old.revokedAt !== null) {
      const sibling = mocks.keys.some((key) => key.grantId === input.grantId && key !== old && key.revokedAt === null && key.expiresAt > now);
      if (old.revokedAt > now - input.reuseGraceSeconds * 1000 && sibling) return { ok: true, rotated: false, reason: "superseded" };
      let ended = 0;
      for (const key of mocks.keys) if (key.grantId === input.grantId && key.revokedAt === null) { key.revokedAt = now; ended += 1; }
      return { ok: true, rotated: false, reason: "reuse", keysRevoked: ended };
    }
    if (!input.scopes.every((scope) => old.scopes.includes(scope))) return { ok: false, code: "AGENT_REFRESH_INVALID" };
    old.revokedAt = now;
    const key = newKey(input.grantId, input.scopes, input.ttlSeconds);
    return { ok: true, rotated: true, token: key.token, keyId: key.keyId, scopes: [...input.scopes], expiresAt: new Date(key.expiresAt).toISOString() };
  });
  // The key store, with the real function's audience rule and its expired/revoked answers.
  mocks.authenticate.mockImplementation(async (bearer: string) => {
    if (!bearer.startsWith("tvnl_agt_")) return { ok: false, code: "API_KEY_INVALID" };
    if (!insideAgentMcpDispatch()) return { ok: false, code: "API_KEY_AUDIENCE_INVALID" };
    const key = mocks.keys.find((entry) => entry.token === bearer);
    if (!key || key.revokedAt !== null) return { ok: false, code: "API_KEY_INVALID" };
    if (key.expiresAt <= Date.now()) return { ok: false, code: "API_KEY_EXPIRED" };
    const grant = mocks.grants.find((entry) => entry.grantId === key.grantId)!;
    return { ok: true, principal: { kind: "api-key", audience: "agent", keyId: key.keyId, workspaceKey: WS, userId: USER, scopes: [],
      agent: { grantId: key.grantId, scopes: key.scopes }, authorizationRevision: grant.revision } };
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function registeredClient(name = "ChatGPT") {
  const response = await register(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST",
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) }));
  expect(response.status).toBe(201);
  return (await response.json() as { client_id: string }).client_id;
}
const authRequest = (clientId: string, scope = "agent:read agent:propose") => ({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT,
  code_challenge: CHALLENGE, code_challenge_method: "S256", state: "s-1", resource: AGENT_RESOURCE, scope });
async function consent(decision: string, request: Record<string, string>, extra: Record<string, unknown> = {}) {
  const response = await authorizeRoute(new Request(`${ORIGIN}/api/mcp/oauth/authorize`, {
    method: "POST", headers: { authorization: "Bearer supabase-session" }, body: JSON.stringify({ decision, request, ...extra }) }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
const form = (fields: Record<string, string>) => token(new Request(`${ORIGIN}/api/mcp/oauth/token`, {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }));
type TokenAnswer = { access_token?: string; refresh_token?: string; scope?: string; expires_in?: number; error?: string; error_description?: string; code?: string };
async function connect(clientId: string, allowPropose = true): Promise<TokenAnswer> {
  const { body } = await consent("approve", authRequest(clientId), { allowPropose });
  const code = new URL(String(body.redirectTo)).searchParams.get("code")!;
  const response = await form({ grant_type: "authorization_code", code, client_id: clientId, code_verifier: VERIFIER, resource: AGENT_RESOURCE });
  expect(response.status).toBe(200);
  return await response.json() as TokenAnswer;
}
async function refresh(clientId: string, refreshToken: string, extra: Record<string, string> = {}) {
  const response = await form({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, ...extra });
  return { status: response.status, body: await response.json() as TokenAnswer };
}
const LIST = { jsonrpc: "2.0", id: 2, method: "tools/list" };
const callAgent = (bearer: string) => agentMcp(new Request(`${ORIGIN}/api/agent-mcp`, { method: "POST",
  headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(LIST) }));
const liveKeys = (grantId: string) => mocks.keys.filter((key) => key.grantId === grantId && key.revokedAt === null).length;

describe("WO-AGENT-OAUTH-2: refresh rotates inside the grant", () => {
  it("code exchange returns a refresh token; a refresh returns a new pair; the old access token is dead at once, the new one works", async () => {
    const client = await registeredClient();
    const first = await connect(client);
    expect(first).toMatchObject({ token_type: "Bearer", expires_in: 900, scope: "agent:propose agent:read" });
    expect(first.refresh_token).toMatch(/^tvagt_refresh_/);
    expect((await callAgent(first.access_token!)).status).toBe(200);
    const grantId = mocks.grants[0]!.grantId;

    const renewed = await refresh(client, first.refresh_token!);
    expect(renewed.status).toBe(200);
    expect(renewed.body).toMatchObject({ token_type: "Bearer", expires_in: 900, scope: "agent:propose agent:read" });
    expect(renewed.body.access_token).not.toBe(first.access_token);
    expect(renewed.body.refresh_token).not.toBe(first.refresh_token);
    // One grant still (proposals made under it stay its own), one live key.
    expect(mocks.grants).toHaveLength(1);
    expect(liveKeys(grantId)).toBe(1);
    expect(mocks.rotate).toHaveBeenCalledWith(expect.objectContaining({ grantId, reuseGraceSeconds: GRACE_S, ttlSeconds: 900, authorizationRevision: 4 }));
    expect((await callAgent(first.access_token!)).status).toBe(401);
    expect((await callAgent(renewed.body.access_token!)).status).toBe(200);
    // And again from the new refresh token: the chain continues.
    const third = await refresh(client, renewed.body.refresh_token!);
    expect(third.status).toBe(200);
    expect(liveKeys(grantId)).toBe(1);
  });

  it("a rotated-out refresh token presented after the grace window is reuse: the family ends, the grant row stays", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const client = await registeredClient();
    const first = await connect(client);
    const renewed = await refresh(client, first.refresh_token!);
    expect(renewed.status).toBe(200);
    vi.setSystemTime(Date.now() + (GRACE_S + 1) * 1000);
    const replay = await refresh(client, first.refresh_token!);
    expect(replay).toEqual({ status: 400, body: { error: "invalid_grant", error_description: "The refresh token was already used." } });
    const grantId = mocks.grants[0]!.grantId;
    expect(liveKeys(grantId)).toBe(0);
    expect(mocks.grants[0]!.revokedAt).toBeNull();
    expect((await callAgent(renewed.body.access_token!)).status).toBe(401);
    // The legitimate holder's next refresh is refused too: the family is over, the person connects again.
    expect((await refresh(client, renewed.body.refresh_token!)).body.error).toBe("invalid_grant");
    expect(console.info).toHaveBeenCalledWith(JSON.stringify({ event: "agent_oauth_refresh_refused", reason: "reuse", keysRevoked: 1 }));
  });

  it("concurrent refresh: two presentations of one refresh token; the second is refused and revokes nothing (no wrongful family revocation)", async () => {
    const client = await registeredClient();
    const first = await connect(client);
    const [a, b] = await Promise.all([refresh(client, first.refresh_token!), refresh(client, first.refresh_token!)]);
    const won = [a, b].filter((answer) => answer.status === 200);
    const lost = [a, b].filter((answer) => answer.status !== 200);
    expect(won).toHaveLength(1);
    expect(lost).toEqual([{ status: 400, body: { error: "invalid_grant", error_description: "The refresh token was already used." } }]);
    expect((await callAgent(won[0]!.body.access_token!)).status).toBe(200);
    expect((await refresh(client, won[0]!.body.refresh_token!)).status).toBe(200);
    expect(console.info).toHaveBeenCalledWith(JSON.stringify({ event: "agent_oauth_refresh_refused", reason: "superseded", keysRevoked: 0 }));
  });

  it("accepts offline_access on refresh and ignores it (P0, MCP E2E 2026-12-09)", async () => {
    const client = await registeredClient();
    const first = await connect(client);
    const narrowed = await refresh(client, first.refresh_token!, { scope: "agent:read offline_access" });
    expect(narrowed).toMatchObject({ status: 200, body: { scope: "agent:read" } });
    const alone = await refresh(client, narrowed.body.refresh_token!, { scope: "offline_access" });
    expect(alone).toMatchObject({ status: 200, body: { scope: "agent:read" } });
    // The scope it is not granted still cannot be reached through it.
    const widen = await refresh(client, alone.body.refresh_token!, { scope: "agent:read agent:propose offline_access" });
    expect(widen).toMatchObject({ status: 400, body: { error: "invalid_scope" } });
  });

  it("scope narrowing sticks: agent:read only, then a request to widen back is invalid_scope and mints nothing", async () => {
    const client = await registeredClient();
    const first = await connect(client);
    const narrow = await refresh(client, first.refresh_token!, { scope: "agent:read" });
    expect(narrow).toMatchObject({ status: 200, body: { scope: "agent:read" } });
    const widen = await refresh(client, narrow.body.refresh_token!, { scope: "agent:read agent:propose" });
    expect(widen).toEqual({ status: 400, body: { error: "invalid_scope", error_description: "The requested scope exceeds the granted scope." } });
    expect(await refresh(client, narrow.body.refresh_token!, { scope: "agent:propose" })).toMatchObject({ status: 400, body: { error: "invalid_scope" } });
    expect((await refresh(client, narrow.body.refresh_token!)).body.scope).toBe("agent:read");
    // A connection made without agent:propose can never refresh into it.
    const claude = await registeredClient("Claude");
    const readOnly = await connect(claude, false);
    expect(readOnly.scope).toBe("agent:read");
    expect((await refresh(claude, readOnly.refresh_token!, { scope: "agent:read agent:propose" })).body.error).toBe("invalid_scope");
  });
});

describe("OA10: every refresh re-checks the current authority", () => {
  const refused = { status: 400, body: { error: "invalid_grant", error_description: "The connection was disconnected or the workspace access changed. Connect again." } };

  it("a removed member cannot refresh", async () => {
    const client = await registeredClient();
    const first = await connect(client);
    mocks.member.state = "revoked";
    mocks.member.revision = 5;
    expect(await refresh(client, first.refresh_token!)).toEqual(refused);
    expect(mocks.keys.filter((key) => key.revokedAt === null)).toHaveLength(1);
  });

  it("a member demoted to member (the revision moves) cannot refresh, and cannot consent again", async () => {
    const client = await registeredClient();
    const first = await connect(client);
    Object.assign(mocks.member, { role: "member", revision: 5 });
    expect(await refresh(client, first.refresh_token!)).toEqual(refused);
    mocks.session.mockResolvedValueOnce({ ok: true, principal: { ...sessionPrincipal().principal, workspaceRole: "member", authorizationRevision: 5 } });
    expect((await consent("approve", authRequest(client), { allowPropose: true })).body.code).toBe("AGENT_MCP_MEMBER_UNAVAILABLE");
  });

  it("a grant disconnected under Agent access cannot refresh", async () => {
    const client = await registeredClient();
    const first = await connect(client);
    const grantId = mocks.grants[0]!.grantId;
    const revoked = await revokeGrant(new Request(`${ORIGIN}/api/agent-grants/${grantId}`, { method: "DELETE", headers: { authorization: "Bearer s" } }),
      { params: Promise.resolve({ id: grantId }) });
    expect(revoked.status).toBe(200);
    expect(await refresh(client, first.refresh_token!)).toEqual(refused);
  });

  it("a workspace taken out of the cohort gets invalid_target; the flag off makes the token unknown (read-only step)", async () => {
    const client = await registeredClient();
    const first = await connect(client);
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_COHORT", "pilot-other");
    expect(await refresh(client, first.refresh_token!)).toEqual({ status: 400, body: { error: "invalid_target",
      error_description: "The resource is not this server's agent MCP endpoint." } });
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_COHORT", WS);
    vi.stubEnv("TAVONEL_AGENT_OAUTH_REFRESH_ENABLED", "");
    expect(await refresh(client, first.refresh_token!)).toEqual({ status: 400, body: { error: "invalid_grant", error_description: "The refresh token is not valid." } });
    expect(mocks.rotate).not.toHaveBeenCalled();
  });

  it("a plan that lapsed to a free evaluation is 402 and mints nothing; a store outage is 503", async () => {
    const client = await registeredClient();
    const first = await connect(client);
    mocks.sessionProduct.mockResolvedValueOnce({ ok: true, access: { source: "trial", accessPlan: "studio_access", billingExempt: false, expiresAt: null } });
    expect((await refresh(client, first.refresh_token!)).status).toBe(402);
    mocks.rotate.mockResolvedValueOnce({ ok: false, code: "AGENT_GRANTS_BUSY_RETRY" });
    expect(await refresh(client, first.refresh_token!)).toEqual({ status: 503, body: { error: "temporarily_unavailable",
      error_description: "AGENT_GRANTS_BUSY_RETRY", code: "AGENT_GRANTS_BUSY_RETRY" } });
    expect(mocks.keys.filter((key) => key.revokedAt === null)).toHaveLength(1);
  });

  it("the token's own checks: another client, an unknown client, the wrong resource, idle expiry, the absolute end", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const client = await registeredClient();
    const other = await registeredClient("Other");
    const first = await connect(client);
    expect((await refresh(other, first.refresh_token!)).body).toEqual({ error: "invalid_grant", error_description: "The refresh token was issued to another client." });
    expect((await refresh("not-a-client", first.refresh_token!)).status).toBe(401);
    expect((await refresh(client, first.refresh_token!, { resource: `${ORIGIN}/api/mcp` })).body.error).toBe("invalid_target");
    // Flip one character in the middle, to a character that is never the one it replaces: appending a fixed tail ("xx") left the
    // token unchanged about once in a thousand runs, because the final base64url characters carry padding bits.
    const middle = Math.floor(first.refresh_token!.length / 2);
    const flipped = `${first.refresh_token!.slice(0, middle)}${first.refresh_token![middle] === "A" ? "B" : "A"}${first.refresh_token!.slice(middle + 1)}`;
    expect(flipped).not.toBe(first.refresh_token);
    expect((await refresh(client, flipped)).body.error).toBe("invalid_grant");
    // Seven days without a refresh: the connection lapsed.
    vi.setSystemTime(Date.now() + 7 * 86_400_000 + 1000);
    expect((await refresh(client, first.refresh_token!)).body).toEqual({ error: "invalid_grant", error_description: "The refresh token has expired." });
    // Refreshing every six days keeps it alive, but never past 30 days from consent.
    vi.setSystemTime(Date.now() - 7 * 86_400_000 - 1000);
    let current = first.refresh_token!;
    for (let day = 6; day < 30; day += 6) {
      vi.setSystemTime(Date.now() + 6 * 86_400_000);
      const renewed = await refresh(client, current);
      expect(renewed.status, `day ${day}`).toBe(200);
      current = renewed.body.refresh_token!;
    }
    vi.setSystemTime(Date.now() + 6 * 86_400_000);
    expect((await refresh(client, current)).body).toEqual({ error: "invalid_grant", error_description: "The refresh token has expired." });
  });
});

describe("OA06: discovery, registration, consent copy and the token step agree with the flag", () => {
  it("flags off (each of the three, and typos): no refresh token is issued and the consent describe answer is WO-AGENT-OAUTH-1's", async () => {
    for (const [name, value] of [["TAVONEL_AGENT_OAUTH_REFRESH_ENABLED", ""], ["TAVONEL_AGENT_OAUTH_REFRESH_ENABLED", "TRUE"],
      ["TAVONEL_AGENT_OAUTH_REFRESH_ENABLED", "true "], ["TAVONEL_AGENT_OAUTH_REFRESH_ENABLED", "1"], ["TAVONEL_REMOTE_MCP_REFRESH_ENABLED", ""]] as const) {
      vi.stubEnv("TAVONEL_REMOTE_MCP_REFRESH_ENABLED", "true");
      vi.stubEnv("TAVONEL_AGENT_OAUTH_REFRESH_ENABLED", "true");
      vi.stubEnv(name, value);
      expect(agentOAuthRefreshEnabled(), `${name}=${value}`).toBe(false);
      const client = await registeredClient();
      const described = await consent("describe", authRequest(client));
      expect(Object.keys(described.body).sort(), `${name}=${value}`).toEqual(["client", "code", "resource", "scopes"]);
      const answer = await connect(client);
      expect(Object.keys(answer).sort(), `${name}=${value}`).toEqual(["access_token", "expires_in", "scope", "token_type"]);
      expect(isAgentTokenRequest(new URLSearchParams({ grant_type: "refresh_token", refresh_token: "tvagt_refresh_x" }))).toBe(false);
    }
  });

  it("flag on: the issuer advertises refresh_token, registration grants it, and the consent line separates token life from connection life", async () => {
    const as = await (await authorizationServer(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))).json() as { grant_types_supported: string[] };
    expect(as.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    const registered = await (await register(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST",
      body: JSON.stringify({ client_name: "C", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) }))).json() as { grant_types: string[]; client_id: string };
    expect(registered.grant_types).toEqual(["authorization_code", "refresh_token"]);
    const described = await consent("describe", authRequest(registered.client_id));
    expect(described.body.lifetime).toBe(agentConsentLifetime());
    expect(described.body.lifetime).toBe("The connection is bound to this workspace. Each access token expires after 15 minutes and is renewed automatically "
      + "while the connection is in use; the connection ends after 7 days without use, and at the latest 30 days after you allow it. "
      + "Disconnect it at any time under Workspace › Developers › Agent access.");
    // P0 (MCP E2E 2026-12-09): refresh on, the agent resource document names offline_access too, as the read-only one does.
    const prm = await (await protectedResource(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/agent-mcp`),
      { params: Promise.resolve({ resource: ["api", "agent-mcp"] }) })).json() as { scopes_supported: string[] };
    expect(prm.scopes_supported).toEqual(["agent:read", "agent:propose", "offline_access"]);
  });

  it("the sweep leaves a refreshable grant alone: an ended access token within the idle window is not swept", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const client = await registeredClient();
    const first = await connect(client);
    vi.setSystemTime(Date.now() + 3 * 86_400_000);
    await connect(await registeredClient("Second"));
    expect(mocks.grants[0]!.revokedAt).toBeNull();
    expect((await refresh(client, first.refresh_token!)).status).toBe(200);
    // Refresh off: the same ended grant is swept by the next issuance, as WO-AGENT-OAUTH-1.
    vi.stubEnv("TAVONEL_AGENT_OAUTH_REFRESH_ENABLED", "");
    vi.setSystemTime(Date.now() + 3600_000);
    await connect(await registeredClient("Third"));
    expect(mocks.grants[0]!.revokedAt).not.toBeNull();
  });
});
