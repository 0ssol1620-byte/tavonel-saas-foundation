import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  WO-AGENT-OAUTH-1: the OAuth dance for the agent proposal MCP, against the real route handlers (register,
  authorize, token, protected-resource and authorization-server metadata, /api/agent-mcp, /api/mcp, the grant
  revoke route), and its refusal matrix: cross-audience, scope, flag off, replay, expiry, revoke.

  Harness as lib/remote-mcp-auth-matrix.test.ts: every store is a mock. The grant store is an in-memory stand-in
  for lib/agent-grants.ts, and authenticateDeveloperApiKey a stand-in that keeps the real function's audience rule
  (a `tvnl_agt_` token authenticates only inside the agent dispatch). authorizeAgentRequest and
  authorizeFoundationRequest are the real ones. Nothing here proves the flow against a real deployment, real
  stores or a real ChatGPT/Claude connector.
*/

const WS = "pilot-alpha";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const ORIGIN = "https://tavonel.test";
const AGENT_RESOURCE = `${ORIGIN}/api/agent-mcp`;
const MCP_TOKEN = `tvnl_mcp_${"m".repeat(12)}_${"s".repeat(43)}`;

type Grant = { grantId: string; clientLabel: string; scopes: string[]; token: string; expiresAt: string; revokedAt: string | null };

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  revokeSession: vi.fn(),
  sessionProduct: vi.fn(),
  product: vi.fn(),
  membership: vi.fn(),
  pilot: vi.fn(),
  authenticate: vi.fn(),
  rate: vi.fn(),
  grants: [] as Array<{ grantId: string; clientLabel: string; scopes: string[]; token: string; expiresAt: string; revokedAt: string | null }>,
  createGrant: vi.fn(),
  expired: new Set<string>(),
  truncated: false,
  openProposals: vi.fn(),
  audit: vi.fn(),
  auditRows: [] as Array<Record<string, unknown>>,
  keyOutlivesGrant: new Set<string>(),
  createKey: vi.fn(),
  revokeKey: vi.fn(),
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
  createDeveloperApiKey: mocks.createKey,
  revokeDeveloperApiKey: mocks.revokeKey,
}));
vi.mock("@/lib/agent-grants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-grants")>()),
  createAgentGrant: mocks.createGrant,
  listAgentGrants: async () => ({ ok: true, grants: mocks.grants.map(({ token: _t, scopes: _s, ...grant }) => ({ ...grant, createdAt: "2026-11-27T00:00:00.000Z", lastUsedAt: null })), truncated: mocks.truncated }),
  readAgentGrant: async (_ws: string, grantId: string) => {
    const grant = mocks.grants.find((entry) => entry.grantId === grantId);
    return { ok: true, grant: grant ? { grantId, authorizationRevision: 4, createdAt: "2026-11-27T00:00:00.000Z", revokedAt: grant.revokedAt } : null };
  },
  revokeAgentGrant: async (_ws: string, _user: string, grantId: string) => {
    const grant = mocks.grants.find((entry) => entry.grantId === grantId && entry.revokedAt === null);
    if (!grant) return { ok: false, code: "AGENT_GRANT_NOT_FOUND" };
    grant.revokedAt = new Date().toISOString();
    return { ok: true, revokedAt: grant.revokedAt, keysRevoked: 1, proposalsWithdrawn: 0 };
  },
}));

vi.mock("@/lib/change-proposals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./change-proposals")>()),
  grantHasOpenProposals: mocks.openProposals,
}));

import { insideAgentMcpDispatch } from "./agent-mcp-dispatch";
import { authorizeFoundationRequest } from "./developer-auth";
import { POST as register } from "../app/api/mcp/oauth/register/route";
import { POST as authorizeRoute } from "../app/api/mcp/oauth/authorize/route";
import { POST as token } from "../app/api/mcp/oauth/token/route";
import { POST as readOnlyMcp } from "../app/api/mcp/route";
import { POST as agentMcp } from "../app/api/agent-mcp/route";
import { DELETE as revokeGrant } from "../app/api/agent-grants/[id]/route";
import { GET as protectedResource } from "../app/.well-known/oauth-protected-resource/[[...resource]]/route";
import { GET as authorizationServer } from "../app/.well-known/oauth-authorization-server/route";

const VERIFIER = "agent-oauth-pkce-verifier-0123456789-abcdefghij";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const REDIRECT = "https://client.example/oauth/callback";

const sessionPrincipal = (overrides: Record<string, unknown> = {}) => ({
  ok: true,
  principal: { kind: "session", workspaceKey: WS, userId: USER, scopes: [], accessSource: "paid", authorizationRevision: 4, workspaceRole: "owner", email: "owner@example.com", ...overrides },
});

async function registeredClient(name = "ChatGPT") {
  const response = await register(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST",
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) }));
  expect(response.status).toBe(201);
  return (await response.json() as { client_id: string }).client_id;
}
function authRequest(clientId: string, overrides: Record<string, string | undefined> = {}) {
  const base: Record<string, string | undefined> = {
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: CHALLENGE,
    code_challenge_method: "S256", state: "client-state-1", resource: AGENT_RESOURCE, ...overrides,
  };
  return Object.fromEntries(Object.entries(base).filter((entry): entry is [string, string] => entry[1] !== undefined));
}
type Answer = { code: string; error?: string; redirectTo?: string; scopes?: string[]; resource?: string; client?: unknown };
async function consent(decision: string, request: Record<string, string>, extra: Record<string, unknown> = {}, bearer?: string) {
  const response = await authorizeRoute(new Request(`${ORIGIN}/api/mcp/oauth/authorize`, {
    method: "POST", headers: bearer ? { authorization: `Bearer ${bearer}` } : {}, body: JSON.stringify({ decision, request, ...extra }),
  }));
  return { status: response.status, body: await response.json() as Answer };
}
async function approvedCode(clientId: string, extra: Record<string, unknown> = {}, overrides: Record<string, string | undefined> = {}) {
  mocks.session.mockResolvedValueOnce(sessionPrincipal());
  const { body } = await consent("approve", authRequest(clientId, overrides), extra, "supabase-session");
  expect(body.code).toBe("AUTHORIZATION_GRANTED");
  const url = new URL(body.redirectTo!);
  expect(url.searchParams.get("iss")).toBe(ORIGIN);
  expect(url.searchParams.get("state")).toBe("client-state-1");
  return url.searchParams.get("code")!;
}
const exchange = (fields: Record<string, string>) => token(new Request(`${ORIGIN}/api/mcp/oauth/token`, {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString(),
}));
const codeGrant = (clientId: string, code: string, extra: Record<string, string> = {}) =>
  ({ grant_type: "authorization_code", code, client_id: clientId, code_verifier: VERIFIER, resource: AGENT_RESOURCE, ...extra });
type TokenAnswer = { access_token?: string; token_type?: string; expires_in?: number; scope?: string; refresh_token?: string; error?: string; error_description?: string };
async function agentToken(clientId: string, extra: Record<string, unknown> = {}) {
  const response = await exchange(codeGrant(clientId, await approvedCode(clientId, extra)));
  expect(response.status).toBe(200);
  return await response.json() as TokenAnswer;
}

function agentRpc(body: unknown, bearer?: string, headers: Record<string, string> = {}) {
  return agentMcp(new Request(`${ORIGIN}/api/agent-mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers },
    body: JSON.stringify(body),
  }));
}
const INITIALIZE = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } } };
const LIST = { jsonrpc: "2.0", id: 2, method: "tools/list" };
const PROPOSE = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "propose_compile", arguments: { documentIds: [], idempotencyKey: "client-key-1" } } };

let minted = 0;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.grants.length = 0;
  mocks.expired.clear();
  mocks.truncated = false;
  mocks.keyOutlivesGrant.clear();
  mocks.openProposals.mockResolvedValue({ ok: true, open: false });
  mocks.auditRows.length = 0;
  mocks.audit.mockImplementation(async (event: Record<string, unknown>) => { mocks.auditRows.push(event); return { ok: true }; });
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "agent-oauth-unit-test-sealing-secret-value");
  vi.stubEnv("TAVONEL_REMOTE_MCP_COHORT", WS);
  vi.stubEnv("TAVONEL_AGENT_PROPOSALS_ENABLED", "true");
  vi.stubEnv("TAVONEL_AGENT_PROPOSALS_COHORT", WS);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  mocks.sessionProduct.mockResolvedValue({ ok: true, access: { source: "paid", accessPlan: "studio_access", billingExempt: false, expiresAt: null } });
  mocks.product.mockResolvedValue({ ok: true, source: "paid" });
  mocks.membership.mockResolvedValue({ ok: true, membership: { state: "active", authorizationRevision: 4, role: "owner" } });
  mocks.pilot.mockReturnValue({ membership: { workspaceId: WS }, entitlement: {} });
  mocks.rate.mockResolvedValue({ ok: true });
  mocks.createGrant.mockImplementation(async (input: { clientLabel: string; scopes: string[]; ttlSeconds: number }) => {
    minted += 1;
    const grant: Grant = {
      grantId: `00000000-0000-4000-8000-${String(minted).padStart(12, "0")}`,
      clientLabel: input.clientLabel, scopes: [...input.scopes],
      token: `tvnl_agt_${String(minted).padStart(12, "a")}_${"s".repeat(43)}`,
      expiresAt: new Date(Date.now() + input.ttlSeconds * 1000).toISOString(), revokedAt: null,
    };
    mocks.grants.push(grant);
    return { ok: true, token: grant.token, grant: { grantId: grant.grantId, clientLabel: grant.clientLabel, createdAt: new Date().toISOString(), expiresAt: grant.expiresAt, revokedAt: null, lastUsedAt: null } };
  });
  // The key store, with the real function's audience rule and its expired/revoked answers.
  mocks.authenticate.mockImplementation(async (bearer: string) => {
    if (bearer.startsWith("tvnl_agt_")) {
      if (!insideAgentMcpDispatch()) return { ok: false, code: "API_KEY_AUDIENCE_INVALID" };
      const grant = mocks.grants.find((entry) => entry.token === bearer);
      if (!grant || (grant.revokedAt && !mocks.keyOutlivesGrant.has(bearer))) return { ok: false, code: "API_KEY_INVALID" };
      if (mocks.expired.has(bearer)) return { ok: false, code: "API_KEY_EXPIRED" };
      return { ok: true, principal: { kind: "api-key", audience: "agent", keyId: `key-${grant.grantId}`, workspaceKey: WS, userId: USER,
        scopes: [], agent: { grantId: grant.grantId, scopes: grant.scopes }, authorizationRevision: 4 } };
    }
    if (bearer === MCP_TOKEN) {
      return { ok: true, principal: { kind: "api-key", audience: "mcp", keyId: "mcp-key", workspaceKey: WS, userId: USER, scopes: ["worlds:read"], agent: null, authorizationRevision: 4 } };
    }
    return { ok: false, code: "API_KEY_INVALID" };
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("WO-AGENT-OAUTH-1: the whole dance against the route handlers", () => {
  it("challenge -> metadata -> register -> consent -> token -> initialize, tools/list; read-only by default", async () => {
    // 1. An unauthenticated initialize is refused with the challenge naming the agent resource's metadata.
    const refused = await agentRpc(INITIALIZE);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/agent-mcp"`);
    // 2. The resource metadata names this resource, the shared issuer and the two agent scopes.
    const prm = await protectedResource(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/agent-mcp`), { params: Promise.resolve({ resource: ["api", "agent-mcp"] }) });
    expect(await prm.json()).toEqual({ resource: AGENT_RESOURCE, authorization_servers: [ORIGIN], scopes_supported: ["agent:read", "agent:propose"],
      bearer_methods_supported: ["header"], resource_name: expect.any(String) });
    // 3. The issuer's metadata is the read-only MCP's, unchanged (its scopes stay the read scopes).
    const as = await (await authorizationServer(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))).json() as Record<string, unknown>;
    expect(as).toMatchObject({ issuer: ORIGIN, token_endpoint: `${ORIGIN}/api/mcp/oauth/token`, registration_endpoint: `${ORIGIN}/api/mcp/oauth/register` });
    expect(as.scopes_supported).not.toContain("agent:read");
    // 4. Register, describe (the page learns it is the agent endpoint), approve without ticking propose.
    const clientId = await registeredClient();
    const described = await consent("describe", authRequest(clientId));
    expect(described.body).toMatchObject({ code: "AUTHORIZATION_REQUEST_VALID", resource: "agent-mcp", scopes: ["agent:propose", "agent:read"] });
    const tokenAnswer = await agentToken(clientId);
    expect(tokenAnswer).toEqual({ access_token: expect.stringMatching(/^tvnl_agt_/), token_type: "Bearer", expires_in: 900, scope: "agent:read" });
    expect(tokenAnswer.refresh_token).toBeUndefined();
    expect(mocks.createGrant).toHaveBeenCalledWith(expect.objectContaining({ workspaceKey: WS, userId: USER, authorizationRevision: 4,
      scopes: ["agent:read"], ttlSeconds: 900, grantorEmail: "owner@example.com", clientLabel: expect.stringMatching(/^ChatGPT #[A-Za-z0-9_-]{12}$/) }));
    // 5. The token works at the agent endpoint.
    const initialized = await agentRpc(INITIALIZE, tokenAnswer.access_token);
    expect(initialized.status).toBe(200);
    expect((await initialized.json()).result.serverInfo.name).toBe("tavonel-agent");
    const listed = await agentRpc(LIST, tokenAnswer.access_token);
    expect(listed.status).toBe(200);
    const tools = (await listed.json()).result.tools as Array<{ name: string; annotations: { readOnlyHint?: boolean } }>;
    expect(tools.map((tool) => tool.name)).toContain("propose_compile");
    // GPT Q1: a tool that saves a proposal is a write tool, never readOnlyHint:true.
    for (const tool of tools) expect(tool.annotations.readOnlyHint, tool.name).toBe(!tool.name.startsWith("propose_"));
    // 6. A read-only grant cannot propose: 403 with the insufficient_scope challenge, before any tool runs.
    const propose = await agentRpc(PROPOSE, tokenAnswer.access_token);
    expect(propose.status).toBe(403);
    expect((await propose.json()).error.message).toBe("API_SCOPE_REQUIRED");
    expect(propose.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    expect(propose.headers.get("www-authenticate")).toContain('scope="agent:read agent:propose"');
    // 7. Step-up with exactly the challenged scope is a valid request, and a ticked consent grants it.
    const stepUp = await consent("describe", authRequest(clientId, { scope: "agent:read agent:propose" }));
    expect(stepUp.body).toMatchObject({ code: "AUTHORIZATION_REQUEST_VALID", scopes: ["agent:propose", "agent:read"] });
    const upgraded = await exchange(codeGrant(clientId, await approvedCode(clientId, { allowPropose: true }, { scope: "agent:read agent:propose" })));
    expect((await upgraded.json() as TokenAnswer).scope).toBe("agent:propose agent:read");
  });

  it("agent:propose is granted only when the person ticked its own line", async () => {
    const clientId = await registeredClient();
    expect((await agentToken(clientId, { allowPropose: true })).scope).toBe("agent:propose agent:read");
    expect((await agentToken(clientId, { allowPropose: "yes" })).scope).toBe("agent:read");
    expect(mocks.createGrant.mock.calls.map((call) => (call[0] as { scopes: string[] }).scopes)).toEqual([["agent:propose", "agent:read"], ["agent:read"]]);
  });

  it("a grant revoked under Workspace > Developers stops its token at once", async () => {
    const clientId = await registeredClient();
    const { access_token: bearer } = await agentToken(clientId);
    expect((await agentRpc(LIST, bearer)).status).toBe(200);
    mocks.revokeSession.mockResolvedValueOnce(sessionPrincipal({ accessSource: undefined }));
    const grantId = mocks.grants[0]!.grantId;
    const revoked = await revokeGrant(new Request(`${ORIGIN}/api/agent-grants/${grantId}`, { method: "DELETE" }), { params: Promise.resolve({ id: grantId }) });
    expect((await revoked.json()).code).toBe("REVOKED");
    const after = await agentRpc(LIST, bearer);
    expect(after.status).toBe(401);
    expect(after.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("an expired access token is 401 invalid_token with the challenge; no refresh token exists to use", async () => {
    const clientId = await registeredClient();
    const { access_token: bearer } = await agentToken(clientId);
    mocks.expired.add(bearer!);
    const response = await agentRpc(LIST, bearer);
    expect(response.status).toBe(401);
    expect((await response.json()).error.message).toBe("API_KEY_EXPIRED");
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token", error_description="API_KEY_EXPIRED"');
  });
});

describe("WO-AGENT-OAUTH-1: cross-audience refusals", () => {
  it("a read-only MCP token is refused at the agent endpoint (401, challenge for the agent resource)", async () => {
    const response = await agentRpc(LIST, MCP_TOKEN);
    expect(response.status).toBe(401);
    expect((await response.json()).error.message).toBe("API_KEY_AUDIENCE_INVALID");
    expect(response.headers.get("www-authenticate")).toContain("oauth-protected-resource/api/agent-mcp");
  });

  it("an OAuth agent token is refused at the read-only MCP and by the REST authorization", async () => {
    const clientId = await registeredClient();
    const { access_token: bearer } = await agentToken(clientId, { allowPropose: true });
    const mcp = await readOnlyMcp(new Request(`${ORIGIN}/api/mcp`, { method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sources", arguments: {} } }) }));
    expect(mcp.status).toBe(401);
    expect((await mcp.json()).error.message).toBe("AUTH_INVALID");
    const rest = await authorizeFoundationRequest(new Request(`${ORIGIN}/api/v1/documents`, { headers: { authorization: `Bearer ${bearer}` } }), "documents:read");
    expect(rest).toEqual({ ok: false, code: "API_KEY_AUDIENCE_INVALID", status: 401 });
  });

  it("an agent code is refused when exchanged for the read-only resource, and a read-only code for the agent resource", async () => {
    const clientId = await registeredClient();
    const agentCode = await approvedCode(clientId);
    const asReadOnly = await exchange(codeGrant(clientId, agentCode, { resource: `${ORIGIN}/api/mcp` }));
    expect(asReadOnly.status).toBe(400);
    expect((await asReadOnly.json() as TokenAnswer).error).toBe("invalid_target");
    // A read-only consent (resource /api/mcp) never opens as an agent code.
    mocks.session.mockResolvedValueOnce(sessionPrincipal());
    const readOnly = await consent("approve", authRequest(clientId, { resource: `${ORIGIN}/api/mcp` }), {}, "supabase-session");
    expect(readOnly.body.code).toBe("AUTHORIZATION_GRANTED");
    const readOnlyCode = new URL(readOnly.body.redirectTo!).searchParams.get("code")!;
    expect(readOnlyCode.startsWith("tvagt_code_")).toBe(false);
    const asAgent = await exchange(codeGrant(clientId, readOnlyCode));
    expect(asAgent.status).toBe(400);
    expect((await asAgent.json() as TokenAnswer).error).toBe("invalid_target");
    // A forged agent prefix on a read-only code's body does not open either (sealing purpose differs).
    const forged = await exchange(codeGrant(clientId, `tvagt_code_${readOnlyCode.slice("tvmcp_code_".length)}`));
    expect((await forged.json() as TokenAnswer).error).toBe("invalid_grant");
    expect(mocks.createGrant).not.toHaveBeenCalled();
  });
});

describe("WO-AGENT-OAUTH-1: scope and consent refusals", () => {
  it.each([
    ["a read-only scope", "worlds:read agent:read"],
    ["agent:propose without agent:read", "agent:propose"],
  ])("%s is invalid_scope, sent back to the client", async (_name, scope) => {
    const clientId = await registeredClient();
    const { body } = await consent("describe", authRequest(clientId, { scope }));
    expect(body).toMatchObject({ code: "AUTHORIZATION_REQUEST_REJECTED", error: "invalid_scope" });
    expect(new URL(body.redirectTo!).searchParams.get("error")).toBe("invalid_scope");
  });

  it("the read-only MCP still refuses an agent scope for its own resource", async () => {
    const clientId = await registeredClient();
    const { body } = await consent("describe", authRequest(clientId, { resource: `${ORIGIN}/api/mcp`, scope: "agent:read" }));
    expect(body).toMatchObject({ code: "AUTHORIZATION_REQUEST_REJECTED", error: "invalid_scope" });
  });

  /*
    P0 (MCP E2E 2026-12-09): the issuer advertises refresh_token, so a standard client (Claude Code, ChatGPT) always
    asks for offline_access. It names no agent scope and is accepted and ignored, exactly as the read-only surface
    accepts it; refusing it kept every standard client off /api/agent-mcp.
  */
  it("accepts offline_access and grants no scope for it, as the read-only surface does", async () => {
    const clientId = await registeredClient();
    const withRead = await consent("describe", authRequest(clientId, { scope: "agent:read offline_access" }));
    expect(withRead.body).toMatchObject({ code: "AUTHORIZATION_REQUEST_VALID", resource: "agent-mcp", scopes: ["agent:read"] });
    const both = await consent("describe", authRequest(clientId, { scope: "agent:read agent:propose offline_access" }));
    expect(both.body).toMatchObject({ code: "AUTHORIZATION_REQUEST_VALID", scopes: ["agent:propose", "agent:read"] });
    // Asking for it alone asks for the default set, and it is never carried as a granted scope.
    const alone = await consent("describe", authRequest(clientId, { scope: "offline_access" }));
    expect(alone.body).toMatchObject({ code: "AUTHORIZATION_REQUEST_VALID", scopes: ["agent:propose", "agent:read"] });
    // It is not a way past the scope check: a scope this endpoint does not grant is still invalid_scope.
    const smuggled = await consent("describe", authRequest(clientId, { scope: "agent:read worlds:read offline_access" }));
    expect(smuggled.body).toMatchObject({ code: "AUTHORIZATION_REQUEST_REJECTED", error: "invalid_scope" });
  });

  it("a connection asked for with offline_access issues the same token, carrying only the agent scopes", async () => {
    const clientId = await registeredClient();
    const code = await approvedCode(clientId, {}, { scope: "agent:read offline_access" });
    const response = await exchange(codeGrant(clientId, code));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ access_token: expect.stringMatching(/^tvnl_agt_/), token_type: "Bearer", expires_in: 900, scope: "agent:read" });
    expect(mocks.createGrant).toHaveBeenLastCalledWith(expect.objectContaining({ scopes: ["agent:read"] }));
  });

  it.each([
    ["a member", sessionPrincipal({ workspaceRole: "member" }), 403, "AGENT_MCP_MEMBER_UNAVAILABLE"],
    ["a free evaluation", sessionPrincipal({ accessSource: "trial" }), 402, "TRIAL_FEATURE_NOT_INCLUDED"],
    ["a workspace outside the agent cohort", sessionPrincipal({ workspaceKey: "pilot-beta" }), 404, "NOT_FOUND"],
    ["no session", { ok: false, code: "AUTH_REQUIRED", status: 401 }, 401, "AUTH_REQUIRED"],
  ])("approve by %s issues no code", async (_name, principal, status, code) => {
    const clientId = await registeredClient();
    mocks.session.mockResolvedValueOnce(principal);
    const answer = await consent("approve", authRequest(clientId), { allowPropose: true }, "supabase-session");
    expect(answer.status).toBe(status);
    expect(answer.body).toEqual({ code });
  });

  it("deny goes back to the client as access_denied with its state", async () => {
    const clientId = await registeredClient();
    const { body } = await consent("deny", authRequest(clientId));
    const url = new URL(body.redirectTo!);
    expect([body.code, url.searchParams.get("error"), url.searchParams.get("state")]).toEqual(["AUTHORIZATION_DENIED", "access_denied", "client-state-1"]);
  });

  it("the readiness precheck is not offered for the agent resource", async () => {
    const clientId = await registeredClient();
    expect((await consent("precheck", authRequest(clientId), {}, "supabase-session")).body.code).toBe("AUTHORIZATION_DECISION_INVALID");
  });
});

describe("WO-AGENT-OAUTH-1: code replay, expiry, cohort at issue", () => {
  it("a second redemption is invalid_grant and revokes the grant the first one made", async () => {
    const clientId = await registeredClient();
    const code = await approvedCode(clientId);
    expect((await exchange(codeGrant(clientId, code))).status).toBe(200);
    const again = await exchange(codeGrant(clientId, code));
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ error: "invalid_grant", error_description: "The authorization code was already used." });
    expect(mocks.grants).toHaveLength(1);
    expect(mocks.grants[0]!.revokedAt).not.toBeNull();
  });

  it("an expired code, a wrong verifier and another client are invalid_grant", async () => {
    const clientId = await registeredClient();
    const other = await registeredClient("Other");
    const code = await approvedCode(clientId);
    expect((await (await exchange(codeGrant(clientId, code, { code_verifier: `${VERIFIER}x` }))).json() as TokenAnswer).error).toBe("invalid_grant");
    expect((await (await exchange(codeGrant(other, code))).json() as TokenAnswer).error).toBe("invalid_grant");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 121_000);
    const late = await exchange(codeGrant(clientId, code));
    expect(await late.json()).toMatchObject({ error: "invalid_grant", error_description: "The authorization code has expired." });
    expect(mocks.createGrant).not.toHaveBeenCalled();
  });

  it("a workspace removed from the cohort between consent and exchange gets nothing, told as a resource that does not exist", async () => {
    const clientId = await registeredClient();
    const code = await approvedCode(clientId);
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_COHORT", "pilot-beta");
    const response = await exchange(codeGrant(clientId, code));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_target", error_description: "The resource is not this server's agent MCP endpoint." });
    expect(mocks.createGrant).not.toHaveBeenCalled();
  });

  it("a plan that turned into a free evaluation at issue time gets nothing", async () => {
    const clientId = await registeredClient();
    const code = await approvedCode(clientId);
    mocks.sessionProduct.mockResolvedValueOnce({ ok: true, access: { source: "trial" } });
    const response = await exchange(codeGrant(clientId, code));
    expect(response.status).toBe(402);
    expect(mocks.createGrant).not.toHaveBeenCalled();
  });

  it("review N3: a grant list cut at its cap is unknown, so the exchange is refused (503) and nothing is minted", async () => {
    const clientId = await registeredClient();
    const code = await approvedCode(clientId);
    mocks.truncated = true;
    const response = await exchange(codeGrant(clientId, code));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "temporarily_unavailable", error_description: "AGENT_GRANT_LIST_TRUNCATED" });
    expect(mocks.createGrant).not.toHaveBeenCalled();
  });

  it("review N1: a membership revision that moved is 403 with an invalid_token challenge, so the connector signs in again", async () => {
    const clientId = await registeredClient();
    const { access_token: bearer } = await agentToken(clientId);
    mocks.membership.mockResolvedValue({ ok: true, membership: { state: "active", authorizationRevision: 5, role: "owner" } });
    const response = await agentRpc(LIST, bearer);
    expect(response.status).toBe(403);
    expect((await response.json()).error.message).toBe("API_KEY_AUTHORIZATION_REVOKED");
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token", error_description="API_KEY_AUTHORIZATION_REVOKED"');
  });
});

/*
  403 classification (FOUNDER-DECISIONS-20261127-GPT-CRITICAL-PATH Q3; receipts/WO-COMMON/ACCEPTANCE.md item 5): a dead credential
  is challenged so the connector signs in again; a policy denial is not, because a new consent cannot restore it.
*/
describe("WO-AGENT-OAUTH-1: which refusals invite a new sign-in", () => {
  it("a revoked grant whose key still reads back is 403 with an invalid_token challenge (the credential is dead)", async () => {
    const clientId = await registeredClient();
    const { access_token: bearer } = await agentToken(clientId);
    mocks.keyOutlivesGrant.add(bearer!);
    mocks.grants[0]!.revokedAt = new Date().toISOString();
    const response = await agentRpc(LIST, bearer);
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("a member whose role was reduced: the token is refused with no challenge, and re-consent is refused with no code", async () => {
    const clientId = await registeredClient();
    const { access_token: bearer } = await agentToken(clientId, { allowPropose: true });
    // The demotion moves the authorization revision (atomic world activation trigger) and the role.
    mocks.membership.mockResolvedValue({ ok: true, membership: { state: "active", authorizationRevision: 5, role: "member" } });
    const refused = await agentRpc(LIST, bearer);
    expect(refused.status).toBe(403);
    expect((await refused.json()).error.message).toBe("API_KEY_AUTHORIZATION_REVOKED");
    expect(refused.headers.get("www-authenticate")).toBeNull();
    // A new consent rechecks the CURRENT role and refuses: a denial, not a challenge, and no code is issued.
    mocks.session.mockResolvedValueOnce(sessionPrincipal({ workspaceRole: "member", authorizationRevision: 5 }));
    const again = await consent("approve", authRequest(clientId), { allowPropose: true }, "supabase-session");
    expect(again).toEqual({ status: 403, body: { code: "AGENT_MCP_MEMBER_UNAVAILABLE" } });
    expect(mocks.createGrant).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a membership that ended", { ok: true, membership: { state: "removed", authorizationRevision: 4, role: "owner" } }, 403, "WORKSPACE_MEMBERSHIP_REQUIRED"],
    ["a membership store that cannot answer", { ok: false, code: "WORKSPACE_MEMBERSHIP_STORE_NOT_CONFIGURED", status: 503 }, 503, "WORKSPACE_MEMBERSHIP_STORE_NOT_CONFIGURED"],
  ])("%s is a denial with no challenge", async (_name, membership, status, code) => {
    const clientId = await registeredClient();
    const { access_token: bearer } = await agentToken(clientId);
    mocks.membership.mockResolvedValue(membership);
    const response = await agentRpc(LIST, bearer);
    expect(response.status).toBe(status);
    expect((await response.json()).error.message).toBe(code);
    expect(response.headers.get("www-authenticate")).toBeNull();
  });

  it("a workspace taken out of the cohort: a bare 404, the same as no such endpoint, with no challenge", async () => {
    const clientId = await registeredClient();
    const { access_token: bearer } = await agentToken(clientId);
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_COHORT", "pilot-beta");
    const response = await agentRpc(LIST, bearer);
    expect([response.status, await response.text(), response.headers.get("www-authenticate")]).toEqual([404, "", null]);
  });
});

describe("WO-AGENT-OAUTH-1: a failed step-up never takes away the existing read connection", () => {
  it("deny, a refused exchange and a grant that cannot be made all leave the read-only grant working and untouched", async () => {
    const clientId = await registeredClient();
    const { access_token: readToken } = await agentToken(clientId);
    const stepUp = { scope: "agent:read agent:propose" };
    // 1. The person declines the step-up.
    expect((await consent("deny", authRequest(clientId, stepUp))).body.code).toBe("AUTHORIZATION_DENIED");
    // 2. The step-up code is exchanged with a wrong verifier.
    const code = await approvedCode(clientId, { allowPropose: true }, stepUp);
    expect((await exchange(codeGrant(clientId, code, { code_verifier: `${VERIFIER}x` }))).status).toBe(400);
    // 3. The step-up grant cannot be created (key cap).
    mocks.createGrant.mockResolvedValueOnce({ ok: false, code: "AGENT_GRANT_LIMIT_REACHED" });
    const capped = await exchange(codeGrant(clientId, await approvedCode(clientId, { allowPropose: true }, stepUp)));
    expect(capped.status).toBe(409);
    expect(await capped.json()).toEqual({ error: "access_denied", error_description: "AGENT_GRANT_LIMIT_REACHED", code: "AGENT_GRANT_LIMIT_REACHED" });
    expect(mocks.grants).toHaveLength(1);
    expect(mocks.grants[0]!.revokedAt).toBeNull();
    expect((await agentRpc(LIST, readToken)).status).toBe(200);
    // The read-only MCP's keys are never touched by the agent flow.
    expect(mocks.createKey).not.toHaveBeenCalled();
    expect(mocks.revokeKey).not.toHaveBeenCalled();
  });

  it("a successful step-up adds a grant and leaves the read-only one live (never widened, never revoked)", async () => {
    const clientId = await registeredClient();
    const { access_token: readToken } = await agentToken(clientId);
    const upgraded = await exchange(codeGrant(clientId, await approvedCode(clientId, { allowPropose: true }, { scope: "agent:read agent:propose" })));
    expect((await upgraded.json() as TokenAnswer).scope).toBe("agent:propose agent:read");
    expect(mocks.grants.map((grant) => [grant.scopes, grant.revokedAt])).toEqual([[["agent:read"], null], [["agent:propose", "agent:read"], null]]);
    expect((await agentRpc(LIST, readToken)).status).toBe(200);
  });
});

describe("WO-AGENT-OAUTH-1 review P1: ended OAuth grants do not pile up in the Agent access list", () => {
  const past = (ms: number) => new Date(Date.now() - ms).toISOString();
  const issuedLines = () => vi.mocked(console.info).mock.calls
    .map((call) => JSON.parse(String(call[0])) as Record<string, unknown>).filter((entry) => entry.event === "agent_oauth_token_issued");
  const seed = (clientLabel: string, expiresAt: string) => {
    const grant: Grant = { grantId: `10000000-0000-4000-8000-${String(mocks.grants.length + 1).padStart(12, "0")}`, clientLabel, scopes: ["agent:read"],
      token: `tvnl_agt_seed${String(mocks.grants.length).padStart(8, "0")}_${"s".repeat(43)}`, expiresAt, revokedAt: null };
    mocks.grants.push(grant);
    return grant;
  };

  it("a new token revokes the person's expired OAuth grants that have no open proposal, and nothing else", async () => {
    const ended = seed("ChatGPT #AAAAAAAAAAAA", past(10 * 60_000));
    const withOpen = seed("ChatGPT #BBBBBBBBBBBB", past(10 * 60_000));
    const inGrace = seed("ChatGPT #CCCCCCCCCCCC", past(30_000));
    const panelExpired = seed("Claude Desktop", past(10 * 60_000));
    const panelLive = seed("My agent", new Date(Date.now() + 86_400_000).toISOString());
    mocks.openProposals.mockImplementation(async (_ws: string, grantId: string) => ({ ok: true, open: grantId === withOpen.grantId }));
    const clientId = await registeredClient();
    await agentToken(clientId);
    expect([ended, withOpen, inGrace, panelExpired, panelLive].map((grant) => grant.revokedAt !== null)).toEqual([true, false, false, false, false]);
    expect(mocks.openProposals.mock.calls.map((call) => call[1])).toEqual([ended.grantId, withOpen.grantId]);
    // The log line keeps its identity: candidates = swept + keptOpen + unknown + deferred.
    expect(issuedLines()[0]?.sweep).toEqual({ candidates: 2, swept: 1, keptOpen: 1, unknown: 0, deferred: 0 });
    // The grant just issued is live and untouched.
    expect(mocks.grants.at(-1)!.revokedAt).toBeNull();
  });

  it("a proposal check that fails, or throws, leaves the grant alone and never fails the token", async () => {
    const ended = seed("ChatGPT #DDDDDDDDDDDD", past(10 * 60_000));
    mocks.openProposals.mockResolvedValueOnce({ ok: false, code: "PROPOSAL_STORE_RESPONSE_INVALID", status: 503 });
    const clientId = await registeredClient();
    expect((await agentToken(clientId)).token_type).toBe("Bearer");
    mocks.openProposals.mockRejectedValueOnce(new Error("boom"));
    expect((await agentToken(clientId)).token_type).toBe("Bearer");
    expect(ended.revokedAt).toBeNull();
    // Not measured is null, never 0: the failed check is "unknown", the throw is no count at all.
    expect(issuedLines().map((entry) => entry.sweep)).toEqual([{ candidates: 1, swept: 0, keptOpen: 0, unknown: 1, deferred: 0 }, null]);
  });

  it("past the per-issuance cap the rest is counted as deferred, not dropped", async () => {
    for (let i = 0; i < 12; i += 1) seed(`ChatGPT #${String(i).padStart(12, "E")}`, past(10 * 60_000));
    const clientId = await registeredClient();
    await agentToken(clientId);
    expect(mocks.openProposals).toHaveBeenCalledTimes(10);
    expect(issuedLines()[0]?.sweep).toEqual({ candidates: 12, swept: 10, keptOpen: 0, unknown: 0, deferred: 2 });
  });
});

describe("WO-AGENT-OAUTH-1: flag off changes nothing", () => {
  it("metadata 404, the agent resource is the read-only MCP's invalid_target, an agent code does not open, the endpoint 404s", async () => {
    const clientId = await registeredClient();
    const code = await approvedCode(clientId);
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_ENABLED", "");
    const prm = await protectedResource(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/agent-mcp`), { params: Promise.resolve({ resource: ["api", "agent-mcp"] }) });
    expect(prm.status).toBe(404);
    const { body } = await consent("describe", authRequest(clientId));
    expect(body).toMatchObject({ code: "AUTHORIZATION_REQUEST_REJECTED", error: "invalid_target" });
    const exchanged = await exchange(codeGrant(clientId, code, { resource: "" }));
    expect((await exchanged.json() as TokenAnswer).error).toBe("invalid_grant");
    expect((await agentRpc(LIST)).status).toBe(404);
    expect(mocks.createGrant).not.toHaveBeenCalled();
  });

  it("a cohort that admits nobody turns the agent resource off the same way", async () => {
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_COHORT", "");
    const prm = await protectedResource(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/agent-mcp`), { params: Promise.resolve({ resource: ["api", "agent-mcp"] }) });
    expect(prm.status).toBe(404);
  });

  it("issuer off (remote MCP flag unset): no challenge header on the agent endpoint, static credentials unaffected", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "");
    const response = await agentRpc(INITIALIZE);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBeNull();
  });
});

describe("WO-AGENT-OAUTH-1: OFF is OFF (ACCEPTANCE item 4)", () => {
  it.each(["TRUE", "true ", "1", "yes"])("flag value %j is off: agent metadata 404, agent resource refused as the read-only MCP refuses it", async (value) => {
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_ENABLED", value);
    const prm = await protectedResource(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/agent-mcp`), { params: Promise.resolve({ resource: ["api", "agent-mcp"] }) });
    expect(prm.status).toBe(404);
    const clientId = await registeredClient();
    expect((await consent("describe", authRequest(clientId))).body).toMatchObject({ code: "AUTHORIZATION_REQUEST_REJECTED", error: "invalid_target" });
  });

  it("the issuer's metadata and the read-only resource metadata are byte-identical with the agent flag on and off", async () => {
    const snapshot = async () => [
      await (await authorizationServer(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))).text(),
      await (await protectedResource(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/mcp`), { params: Promise.resolve({ resource: ["api", "mcp"] }) })).text(),
      await (await protectedResource(new Request(`${ORIGIN}/.well-known/oauth-protected-resource`), { params: Promise.resolve({}) })).text(),
    ];
    const on = await snapshot();
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_ENABLED", "");
    expect(await snapshot()).toEqual(on);
    expect(on.join("")).not.toContain("agent");
  });
});

describe("WO-AGENT-OAUTH-1: transport", () => {
  it("an Origin that is not this origin is refused before authorization; the same origin passes", async () => {
    const refused = await agentRpc(LIST, undefined, { origin: "https://evil.example" });
    expect(refused.status).toBe(403);
    expect((await refused.json()).error.message).toBe("MCP_ORIGIN_REFUSED");
    expect(mocks.authenticate).not.toHaveBeenCalled();
    expect((await agentRpc(LIST, undefined, { origin: ORIGIN })).status).toBe(401);
  });
});

/*
  WO-AGENT-OAUTH-2 B2: the consent audit is a durable row (lib/agent-audit.ts -> foundation_developer_audit_events,
  migration 20261130010000). The store is the recorder in `mocks.audit`; lib/agent-audit.test.ts proves what the row looks like
  against the store's own answers.
*/
describe("WO-AGENT-OAUTH-2 B2: the consent audit is a durable row", () => {
  const past = (ms: number) => new Date(Date.now() - ms).toISOString();

  it("approve writes one agent_consent_approved row BEFORE the code exists: scopes, origin, client hash, and nothing secret", async () => {
    const clientId = await registeredClient();
    const code = await approvedCode(clientId, { allowPropose: true }, { scope: "agent:read agent:propose" });
    expect(mocks.auditRows).toHaveLength(1);
    const row = mocks.auditRows[0]! as { workspaceKey: string; action: string; targetId: string; actorUserId: string; details: Record<string, unknown> };
    expect([row.workspaceKey, row.action, row.actorUserId]).toEqual([WS, "agent_consent_approved", USER]);
    expect(row.details).toMatchObject({ requested: ["agent:propose", "agent:read"], granted: ["agent:propose", "agent:read"], redirectOrigin: new URL(REDIRECT).origin });
    expect(String(row.details.clientIdSha256)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const text = JSON.stringify(row);
    for (const secret of [code, clientId, "tvagt_", "tvnl_", "owner@example.com", VERIFIER]) expect(text).not.toContain(secret);
    // The row's target is the code's id: the grant's label carries it once the code is redeemed, so a consent row and its grant can be joined.
    expect((await exchange(codeGrant(clientId, code))).status).toBe(200);
    expect(mocks.grants[0]!.clientLabel.endsWith(` #${row.targetId.slice(0, 12)}`)).toBe(true);
  });

  it("a person who did not tick agent:propose is recorded as requested-and-granted differently", async () => {
    const clientId = await registeredClient();
    await approvedCode(clientId, { allowPropose: false }, { scope: "agent:read agent:propose" });
    expect(mocks.auditRows[0]!.details).toMatchObject({ requested: ["agent:propose", "agent:read"], granted: ["agent:read"] });
  });

  it("no row, no code: a ledger that cannot record the approval refuses it with 503 and issues nothing", async () => {
    const clientId = await registeredClient();
    mocks.audit.mockResolvedValueOnce({ ok: false, code: "AGENT_AUDIT_NOT_RECORDED" });
    mocks.session.mockResolvedValueOnce(sessionPrincipal());
    const answer = await consent("approve", authRequest(clientId), {}, "supabase-session");
    expect([answer.status, answer.body]).toEqual([503, { code: "AGENT_CONSENT_AUDIT_NOT_RECORDED" }]);
    expect(JSON.stringify(answer.body)).not.toContain("redirectTo");
    expect(mocks.grants).toHaveLength(0);
  });

  it("deny by a signed-in person writes agent_consent_denied; an anonymous deny writes nothing; a ledger that is down never blocks a deny", async () => {
    const clientId = await registeredClient();
    mocks.session.mockResolvedValueOnce(sessionPrincipal());
    expect((await consent("deny", authRequest(clientId), {}, "supabase-session")).body.code).toBe("AUTHORIZATION_DENIED");
    expect(mocks.auditRows.map((row) => [row.action, row.actorUserId])).toEqual([["agent_consent_denied", USER]]);
    mocks.auditRows.length = 0;
    mocks.session.mockResolvedValueOnce({ ok: false, code: "SESSION_REQUIRED", status: 401 });
    expect((await consent("deny", authRequest(clientId))).body.code).toBe("AUTHORIZATION_DENIED");
    expect(mocks.auditRows).toHaveLength(0);
    mocks.session.mockResolvedValueOnce(sessionPrincipal());
    mocks.audit.mockResolvedValueOnce({ ok: false, code: "AGENT_AUDIT_NOT_RECORDED" });
    expect((await consent("deny", authRequest(clientId), {}, "supabase-session")).body.code).toBe("AUTHORIZATION_DENIED");
  });

  it("N2: deny writes a row only for an owner or admin; a plain member's or observer's deny is still answered and writes nothing", async () => {
    const clientId = await registeredClient();
    for (const workspaceRole of ["member", "observer"]) {
      mocks.session.mockResolvedValueOnce(sessionPrincipal({ workspaceRole }));
      expect((await consent("deny", authRequest(clientId), {}, "supabase-session")).body.code, workspaceRole).toBe("AUTHORIZATION_DENIED");
    }
    expect(mocks.auditRows).toHaveLength(0);
  });

  it("the sweep and a replayed code each leave an agent_grant_disconnected row naming how", async () => {
    const seed = mocks.grants.push({ grantId: "10000000-0000-4000-8000-000000000001", clientLabel: "ChatGPT #AAAAAAAAAAAA", scopes: ["agent:read"],
      token: `tvnl_agt_seed00000000_${"s".repeat(43)}`, expiresAt: past(10 * 60_000), revokedAt: null });
    expect(seed).toBe(1);
    const clientId = await registeredClient();
    const code = await approvedCode(clientId);
    expect((await exchange(codeGrant(clientId, code))).status).toBe(200);
    expect((await exchange(codeGrant(clientId, code))).status).toBe(400);
    const rows = mocks.auditRows.filter((row) => row.action === "agent_grant_disconnected") as Array<{ targetId: string; details: Record<string, unknown> }>;
    expect(rows.map((row) => row.details.via).sort()).toEqual(["code_replay", "sweep"]);
    expect(rows.find((row) => row.details.via === "sweep")!.targetId).toBe("10000000-0000-4000-8000-000000000001");
    expect(rows.every((row) => row.details.keysRevoked === 1 && row.details.proposalsWithdrawn === 0)).toBe(true);
  });
});

/*
  WO-AGENT-OAUTH-2: the agent MCP surface as a whole -- off by default, switched off at request time without a redeploy,
  scoped, and unable to widen itself. Each case goes through the real route handlers; the stores are the mocks above.
*/
describe("WO-AGENT-OAUTH-2: kill switch, scope and tenant negatives", () => {
  it("the flag is read on every request: off answers 404 on the next call with the same bearer, on again answers 200, nothing cached or redeployed", async () => {
    const clientId = await registeredClient();
    const { access_token: bearer } = await agentToken(clientId);
    expect((await agentRpc(LIST, bearer)).status).toBe(200);
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_ENABLED", "");
    expect((await agentRpc(LIST, bearer)).status).toBe(404);
    expect((await agentRpc(INITIALIZE, bearer)).status).toBe(404);
    expect((await consent("describe", authRequest(clientId))).body).toMatchObject({ error: "invalid_target" });
    const prm = await protectedResource(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/agent-mcp`), { params: Promise.resolve({ resource: ["api", "agent-mcp"] }) });
    expect(prm.status).toBe(404);
    // A code approved before the switch cannot be redeemed after it: the token step no longer routes agent codes.
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_ENABLED", "true");
    const code = await approvedCode(clientId);
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_ENABLED", "");
    const grantsBefore = mocks.grants.length;
    expect((await (await exchange(codeGrant(clientId, code))).json() as TokenAnswer).error).toBe("invalid_grant");
    expect(mocks.grants).toHaveLength(grantsBefore);
    // Back on: the same bearer works again (the switch is reversible; the grant was never touched).
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_ENABLED", "true");
    expect((await agentRpc(LIST, bearer)).status).toBe(200);
  });

  it("a workspace taken out of the cohort stops answering at the next request, and cannot approve a new connection", async () => {
    const clientId = await registeredClient();
    const { access_token: bearer } = await agentToken(clientId);
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_COHORT", "pilot-someoneelse");
    expect((await agentRpc(LIST, bearer)).status).toBe(404);
    mocks.session.mockResolvedValueOnce(sessionPrincipal());
    mocks.auditRows.length = 0;
    const answer = await consent("approve", authRequest(clientId), {}, "supabase-session");
    expect([answer.status, answer.body.code]).toEqual([404, "NOT_FOUND"]);
    expect(mocks.auditRows).toHaveLength(0);
  });

  it("scope escalation: a request for a scope outside the two agent scopes is invalid_scope; ticking propose never exceeds what the request named", async () => {
    const clientId = await registeredClient();
    for (const scope of ["agent:read developer:read", "agent:read collections:compile", "agent:admin", "agent:read agent:propose agent:admin"]) {
      const described = await consent("describe", authRequest(clientId, { scope }));
      expect(described.body, scope).toMatchObject({ code: "AUTHORIZATION_REQUEST_REJECTED" });
      expect(new URL(described.body.redirectTo!).searchParams.get("error"), scope).toBe("invalid_scope");
    }
    // The request named agent:read only; allowPropose: true cannot add the other scope.
    const token = await agentToken(clientId, { allowPropose: true });
    expect(token.scope).toBe("agent:propose agent:read");
    mocks.createGrant.mockClear();
    const readOnlyRequest = await exchange(codeGrant(clientId, await approvedCode(clientId, { allowPropose: true }, { scope: "agent:read" })));
    expect((await readOnlyRequest.json() as TokenAnswer).scope).toBe("agent:read");
    const bearer = (mocks.grants.at(-1)!).token;
    const propose = await agentRpc(PROPOSE, bearer);
    expect([propose.status, (await propose.json()).error.message]).toEqual([403, "API_SCOPE_REQUIRED"]);
  });

  it("cross-tenant: a code is bound to the workspace and person that approved it; a tampered, foreign or truncated code is invalid_grant and mints nothing", async () => {
    const clientId = await registeredClient();
    mocks.session.mockResolvedValueOnce(sessionPrincipal({ workspaceKey: "pilot-a1a1a1a1a1a1" }));
    vi.stubEnv("TAVONEL_AGENT_PROPOSALS_COHORT", `${WS},pilot-a1a1a1a1a1a1`);
    const { body } = await consent("approve", authRequest(clientId), {}, "supabase-session");
    const code = new URL(body.redirectTo!).searchParams.get("code")!;
    // The token step has no session: the grant is made for the workspace the code names, whoever redeems it.
    mocks.session.mockResolvedValue(sessionPrincipal({ workspaceKey: WS }));
    expect((await exchange(codeGrant(clientId, code))).status).toBe(200);
    expect(mocks.createGrant).toHaveBeenCalledWith(expect.objectContaining({ workspaceKey: "pilot-a1a1a1a1a1a1", userId: USER }));
    const fresh = await approvedCode(clientId);
    const middle = Math.floor(fresh.length / 2);
    const flipped = `${fresh.slice(0, middle)}${fresh[middle] === "A" ? "B" : "A"}${fresh.slice(middle + 1)}`;
    for (const bad of [flipped, fresh.slice(0, 40), fresh.replace("tvagt_code_", "tvmcp_code_")]) {
      const before = mocks.createGrant.mock.calls.length;
      const answered = await exchange(codeGrant(clientId, bad));
      expect([answered.status, (await answered.json() as TokenAnswer).error]).toEqual([400, "invalid_grant"]);
      expect(mocks.createGrant.mock.calls.length).toBe(before);
    }
  });

  it("a person who approved as owner is refused as a plain member, and a free evaluation never holds an agent credential: no code, no audit row", async () => {
    const clientId = await registeredClient();
    mocks.auditRows.length = 0;
    mocks.session.mockResolvedValueOnce(sessionPrincipal({ workspaceRole: "member" }));
    expect((await consent("approve", authRequest(clientId), {}, "supabase-session")).body.code).toBe("AGENT_MCP_MEMBER_UNAVAILABLE");
    mocks.session.mockResolvedValueOnce(sessionPrincipal({ accessSource: "trial" }));
    expect((await consent("approve", authRequest(clientId), {}, "supabase-session")).body.code).toBe("TRIAL_FEATURE_NOT_INCLUDED");
    expect(mocks.auditRows).toHaveLength(0);
  });
});
