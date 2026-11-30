/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped JSON-RPC bodies */
import { describe, expect, it, vi } from "vitest";
import { checkBearer, checkTokenRequest, registerClient, sha256 } from "./remote-mcp";
import { sealClaims } from "./sealed-claims";
import {
  WORKFLOW_TOKEN_TTL_SECONDS, answerWorkflowAuthorization, answerWorkflowToken, checkWorkflowAuthorizationRequest, isWorkflowTokenRequest,
  verifyWorkflowBearer, workflowBearerChallenge, workflowResourceMetadata, type WorkflowAuthDeps,
} from "./workflow-mcp-oauth";
import { WORKFLOW_SCOPES } from "./workflow-mcp";
import { KEY, ORIGIN, USER, WS } from "./workflow-mcp-testkit";

const RESOURCE = `${ORIGIN}/api/mcp-workflow`;
const REDIRECT = "https://client.example/callback";
const VERIFIER = "v".repeat(64);
const CHALLENGE = sha256(VERIFIER);
const NOW = Date.parse("2026-11-30T00:00:00.000Z");
const ENV = { TAVONEL_WORKFLOW_MCP_ENABLED: "true", TAVONEL_WORKFLOW_MCP_COHORT: WS };
const clientId = (registerClient({ redirect_uris: [REDIRECT], client_name: "Test host" }, KEY, NOW) as { ok: true; registration: { client_id: string } }).registration.client_id;

function harness(over: Partial<WorkflowAuthDeps> = {}) {
  const revoked = new Set<string>();
  const used = new Set<string>();
  let revision = 7;
  let role: "owner" | "admin" | "member" = "owner";
  let active = true;
  let directoryDown = false;
  const deps: WorkflowAuthDeps = {
    env: ENV,
    now: () => NOW,
    session: async () => ({ ok: true, principal: { userId: USER, workspaceKey: WS, workspaceRole: role, authorizationRevision: revision, accessSource: "owner" } }),
    product: async () => ({ ok: true, source: "owner" }),
    directory: { current: async () => (directoryDown ? { ok: false } : { ok: true, active, role, authorizationRevision: revision }) },
    revocations: { revoke: async (id) => { revoked.add(id); }, isRevoked: async (id) => revoked.has(id) },
    codes: { consume: async (id) => (used.has(id) ? false : (used.add(id), true)) },
    ...over,
  };
  return { deps, revoked, set: (patch: { revision?: number; role?: typeof role; active?: boolean; down?: boolean }) => {
    if (patch.revision !== undefined) revision = patch.revision;
    if (patch.role) role = patch.role;
    if (patch.active !== undefined) active = patch.active;
    if (patch.down !== undefined) directoryDown = patch.down;
  } };
}

const params = (over: Record<string, string | undefined> = {}) => ({
  response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: CHALLENGE, code_challenge_method: "S256",
  state: "st", resource: RESOURCE, scope: "workflow:plan job:read compile:request", ...over,
});
const post = () => new Request(`${ORIGIN}/api/mcp/oauth/authorize`, { method: "POST" });

async function code(deps: WorkflowAuthDeps, body: Record<string, unknown> = { decision: "approve", allowRequest: true }, over = {}): Promise<string> {
  const response = await answerWorkflowAuthorization(post(), body, params(over), KEY, ORIGIN, deps);
  const json = await response.json() as { redirectTo?: string };
  return new URL(json.redirectTo!).searchParams.get("code")!;
}
const form = (codeValue: string, over: Record<string, string> = {}) => new URLSearchParams({
  grant_type: "authorization_code", code: codeValue, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER, resource: RESOURCE, ...over,
});
async function token(deps: WorkflowAuthDeps, over: Record<string, string> = {}, now?: number) {
  const issued = await answerWorkflowToken(form(await code(deps), over), KEY, ORIGIN, { ...deps, now: () => now ?? deps.now() });
  return { response: issued, body: await issued.clone().json() as Record<string, any> };
}

describe("resource metadata and challenge", () => {
  it("names the workflow resource, the shared issuer and only the grantable scopes", () => {
    expect(workflowResourceMetadata(ORIGIN)).toMatchObject({
      resource: RESOURCE, authorization_servers: [RESOURCE], bearer_methods_supported: ["header"],
      scopes_supported: [...WORKFLOW_SCOPES],
    });
  });
  it("points the challenge at the workflow resource's own metadata, never the read-only MCP's", () => {
    const header = workflowBearerChallenge(ORIGIN, { error: "insufficient_scope", description: "This tool needs job:cancel.", scope: "job:cancel" });
    expect(header).toContain(`resource_metadata="${ORIGIN}/api/mcp-workflow/metadata"`);
    expect(header).toContain('error="insufficient_scope"');
    expect(header).toContain('scope="job:cancel"');
    expect(header).not.toContain("/api/mcp\"");
  });
});

describe("authorization request (audience and scope)", () => {
  it("accepts the workflow resource with workflow scopes", () => {
    expect(checkWorkflowAuthorizationRequest(params(), KEY, ORIGIN)).toMatchObject({ ok: true, view: { resource: "workflow-mcp", scopes: ["compile:request", "job:read", "workflow:plan"] } });
  });
  it.each([
    ["the read-only MCP's resource", { resource: `${ORIGIN}/api/mcp` }],
    ["the agent MCP's resource", { resource: `${ORIGIN}/api/agent-mcp` }],
    ["another origin's workflow resource", { resource: "https://evil.example/api/mcp-workflow" }],
    ["no resource", { resource: undefined }],
  ])("refuses %s as invalid_target", (_n, over) => {
    expect(checkWorkflowAuthorizationRequest(params(over), KEY, ORIGIN)).toMatchObject({ ok: false, error: "invalid_target" });
  });
  it.each([
    ["a read-only MCP scope", "documents:read"], ["an agent scope", "agent:propose"], ["a future write scope no tool backs", "world:activate"],
    ["a mix", "job:read documents:read"], ["no scope at all", ""],
  ])("refuses %s as invalid_scope", (_n, scope) => {
    expect(checkWorkflowAuthorizationRequest(params({ scope }), KEY, ORIGIN)).toMatchObject({ ok: false, error: "invalid_scope" });
  });
  it("refuses an unregistered client and a redirect it did not register, without redirecting", () => {
    expect(checkWorkflowAuthorizationRequest(params({ client_id: "tvmcp_client_forged" }), KEY, ORIGIN)).toMatchObject({ ok: false, redirectTo: null, error: "invalid_client" });
    expect(checkWorkflowAuthorizationRequest(params({ redirect_uri: "https://evil.example/cb" }), KEY, ORIGIN)).toMatchObject({ ok: false, redirectTo: null });
  });
  it("requires PKCE S256", () => {
    expect(checkWorkflowAuthorizationRequest(params({ code_challenge_method: "plain" }), KEY, ORIGIN)).toMatchObject({ ok: false, error: "invalid_request" });
  });
});

describe("consent step", () => {
  it("describes without a session", async () => {
    const { deps } = harness({ session: async () => { throw new Error("no session may be read"); } });
    const response = await answerWorkflowAuthorization(post(), { decision: "describe" }, params(), KEY, ORIGIN, deps);
    expect(await response.json()).toMatchObject({ code: "AUTHORIZATION_REQUEST_VALID", resource: "workflow-mcp" });
  });
  it("grants write scopes only when the person ticked them", async () => {
    const { deps } = harness();
    const readOnly = await token(deps, {});
    const withWrite = await answerWorkflowToken(form(await code(deps, { decision: "approve", allowRequest: true })), KEY, ORIGIN, deps);
    const ticked = await withWrite.json() as { scope: string };
    expect(ticked.scope.split(" ").sort()).toEqual(["compile:request", "job:read", "workflow:plan"]);
    const unticked = await answerWorkflowToken(form(await code(deps, { decision: "approve" })), KEY, ORIGIN, deps);
    expect(((await unticked.json()) as { scope: string }).scope.split(" ").sort()).toEqual(["job:read", "workflow:plan"]);
    expect(readOnly.response.status).toBe(200);
  });
  it("refuses when approval would leave no scope", async () => {
    const { deps } = harness();
    const response = await answerWorkflowAuthorization(post(), { decision: "approve" }, params({ scope: "compile:request" }), KEY, ORIGIN, deps);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "AUTHORIZATION_SCOPE_EMPTY" });
  });
  it("answers a denial with access_denied to the client", async () => {
    const { deps } = harness();
    const response = await answerWorkflowAuthorization(post(), { decision: "deny" }, params(), KEY, ORIGIN, deps);
    const body = await response.json() as { code: string; redirectTo: string };
    expect(body.code).toBe("AUTHORIZATION_DENIED");
    expect(new URL(body.redirectTo).searchParams.get("error")).toBe("access_denied");
  });
  it("needs a signed-in session", async () => {
    const { deps } = harness({ session: async () => ({ ok: false, code: "AUTH_REQUIRED", status: 401 }) });
    const response = await answerWorkflowAuthorization(post(), { decision: "approve" }, params(), KEY, ORIGIN, deps);
    expect(response.status).toBe(401);
  });
  it("is for owners and admins only", async () => {
    const { deps, set } = harness();
    set({ role: "member" });
    const response = await answerWorkflowAuthorization(post(), { decision: "approve" }, params(), KEY, ORIGIN, deps);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "WORKFLOW_MCP_MEMBER_UNAVAILABLE" });
  });
  it("refuses a free evaluation and a workspace outside the cohort", async () => {
    const trial = harness({ session: async () => ({ ok: true, principal: { userId: USER, workspaceKey: WS, workspaceRole: "owner", authorizationRevision: 7, accessSource: "trial" } }) });
    expect((await answerWorkflowAuthorization(post(), { decision: "approve" }, params(), KEY, ORIGIN, trial.deps)).status).toBe(402);
    const outside = harness({ env: { TAVONEL_WORKFLOW_MCP_COHORT: "pilot-other" } });
    expect((await answerWorkflowAuthorization(post(), { decision: "approve" }, params(), KEY, ORIGIN, outside.deps)).status).toBe(404);
  });
});

describe("token step: code expiry, replay, audience", () => {
  it("issues a short-lived workflow access token bound to the workflow audience", async () => {
    const { deps } = harness();
    const { response, body } = await token(deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: WORKFLOW_TOKEN_TTL_SECONDS });
    expect(body.access_token).toMatch(/^tvwfl_at_/);
    expect(WORKFLOW_TOKEN_TTL_SECONDS).toBeLessThanOrEqual(900);
    expect("refresh_token" in body).toBe(false);
  });
  it("recognises its own codes only", async () => {
    const { deps } = harness();
    expect(isWorkflowTokenRequest(form(await code(deps)), ENV)).toBe(true);
    expect(isWorkflowTokenRequest(form("tvmcp_code_abc"), ENV)).toBe(false);
    expect(isWorkflowTokenRequest(form("tvagt_code_abc"), ENV)).toBe(false);
    expect(isWorkflowTokenRequest(form(await code(deps)), {})).toBe(false);
    expect(isWorkflowTokenRequest(new URLSearchParams({ grant_type: "refresh_token", code: "tvwfl_code_x" }), ENV)).toBe(false);
  });
  it("never opens a workflow code at the read-only MCP's token step", async () => {
    const { deps } = harness();
    const checked = checkTokenRequest(form(await code(deps), { resource: `${ORIGIN}/api/mcp` }), KEY, ORIGIN, NOW);
    expect(checked).toMatchObject({ ok: false, error: "invalid_grant" });
  });
  it("refuses an expired code", async () => {
    const { deps } = harness();
    const fresh = await code(deps);
    const response = await answerWorkflowToken(form(fresh), KEY, ORIGIN, { ...deps, now: () => NOW + 121_000 });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_grant", error_description: expect.stringContaining("expired") });
  });
  it("still honours a code one second before it expires", async () => {
    const { deps } = harness();
    const response = await answerWorkflowToken(form(await code(deps)), KEY, ORIGIN, { ...deps, now: () => NOW + 119_000 });
    expect(response.status).toBe(200);
  });
  it("refuses a second redemption and revokes what the first issued (replay)", async () => {
    const { deps } = harness();
    const authorizationCode = await code(deps);
    const first = await answerWorkflowToken(form(authorizationCode), KEY, ORIGIN, deps);
    const access = ((await first.json()) as { access_token: string }).access_token;
    expect((await verifyWorkflowBearer(`Bearer ${access}`, ORIGIN, KEY, deps)).kind).toBe("principal");
    const second = await answerWorkflowToken(form(authorizationCode), KEY, ORIGIN, deps);
    expect(second.status).toBe(400);
    expect(await second.json()).toMatchObject({ error: "invalid_grant", error_description: expect.stringContaining("already used") });
    expect(await verifyWorkflowBearer(`Bearer ${access}`, ORIGIN, KEY, deps)).toMatchObject({ kind: "rejected", status: 401 });
  });
  it.each([
    ["a wrong PKCE verifier", { code_verifier: "w".repeat(64) }, "invalid_grant"],
    ["a malformed PKCE verifier", { code_verifier: "short" }, "invalid_grant"],
    ["another redirect uri", { redirect_uri: "https://evil.example/cb" }, "invalid_grant"],
    ["the read-only MCP as the resource", { resource: `${ORIGIN}/api/mcp` }, "invalid_target"],
    ["the agent MCP as the resource", { resource: `${ORIGIN}/api/agent-mcp` }, "invalid_target"],
    ["another grant type", { grant_type: "client_credentials" }, "unsupported_grant_type"],
  ])("refuses %s", async (_n, over, error) => {
    const { deps } = harness();
    const { response, body } = await token(deps, over);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(body.error).toBe(error);
  });
  it("requires redirect_uri at the token step, since it was bound at authorize (RFC 6749 4.1.3)", async () => {
    const { deps } = harness();
    const authorizationCode = await code(deps);
    const bare = new URLSearchParams(form(authorizationCode));
    bare.delete("redirect_uri");
    const response = await answerWorkflowToken(bare, KEY, ORIGIN, deps);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_grant", error_description: expect.stringContaining("redirect") });
    // A refusal that comes before the one-use ledger does not burn the code.
    expect((await answerWorkflowToken(form(authorizationCode), KEY, ORIGIN, deps)).status).toBe(200);
  });
  it("fails closed with a machine-readable 503 when the replay cannot be revoked", async () => {
    const h = harness();
    const authorizationCode = await code(h.deps);
    const first = await answerWorkflowToken(form(authorizationCode), KEY, ORIGIN, h.deps);
    const access = ((await first.json()) as { access_token: string }).access_token;
    const broken = { ...h.deps, revocations: { ...h.deps.revocations, revoke: async () => { throw new Error("revocation store down"); } } };
    const second = await answerWorkflowToken(form(authorizationCode), KEY, ORIGIN, broken);
    expect(second.status).toBe(503);
    expect(await second.json()).toMatchObject({ error: "temporarily_unavailable", code: "WORKFLOW_REVOCATION_UNAVAILABLE" });
    // The first token is still revocable by whoever repairs the store; while the store throws, every call fails closed.
    expect(await verifyWorkflowBearer(`Bearer ${access}`, ORIGIN, KEY, { ...broken, revocations: { revoke: broken.revocations.revoke, isRevoked: async () => { throw new Error("down"); } } })).toMatchObject({ kind: "rejected", status: 503 });
  });
  it("refuses a code issued to another client", async () => {
    const { deps } = harness();
    const other = (registerClient({ redirect_uris: [REDIRECT], client_name: "Other" }, KEY, NOW + 1) as { ok: true; registration: { client_id: string } }).registration.client_id;
    const response = await answerWorkflowToken(form(await code(deps), { client_id: other }), KEY, ORIGIN, deps);
    expect(response.status).toBe(400);
  });
  it("refuses a tampered or foreign-purpose code", async () => {
    const { deps } = harness();
    const good = await code(deps);
    const flipped = good.slice(0, -2) + (good.endsWith("AA") ? "BB" : "AA");
    expect((await answerWorkflowToken(form(flipped), KEY, ORIGIN, deps)).status).toBe(400);
    const foreign = "tvwfl_code_" + sealClaims("code", { v: 1, c: sha256(clientId), r: REDIRECT, ch: CHALLENGE, s: ["job:read"], u: USER, w: WS, a: 7, exp: Math.floor(NOW / 1000) + 60, j: "j".repeat(22) }, KEY);
    expect((await answerWorkflowToken(form(foreign), KEY, ORIGIN, deps)).status).toBe(400);
  });
  it("re-checks the cohort and the plan at the token step", async () => {
    const { deps } = harness();
    const authorizationCode = await code(deps);
    const outside = await answerWorkflowToken(form(authorizationCode), KEY, ORIGIN, { ...deps, env: { TAVONEL_WORKFLOW_MCP_COHORT: "pilot-other" } });
    expect(outside.status).toBe(400);
    expect(await outside.json()).toMatchObject({ error: "invalid_target" });
    const trial = await answerWorkflowToken(form(await code(deps)), KEY, ORIGIN, { ...deps, product: async () => ({ ok: true, source: "trial" }) });
    expect(trial.status).toBe(402);
  });
});

describe("bearer verification (audience, expiry, revocation, epoch)", () => {
  const issue = async (h = harness()) => ({ h, access: (await token(h.deps)).body.access_token as string });
  const verify = (access: string, h: ReturnType<typeof harness>, now = NOW + 1_000, origin = ORIGIN) =>
    verifyWorkflowBearer(`Bearer ${access}`, origin, KEY, { ...h.deps, now: () => now });

  it("is anonymous with no header and rejects non-bearer text", async () => {
    const { deps } = harness();
    expect(await verifyWorkflowBearer(null, ORIGIN, KEY, deps)).toEqual({ kind: "anonymous" });
    expect(await verifyWorkflowBearer("", ORIGIN, KEY, deps)).toEqual({ kind: "anonymous" });
    expect(await verifyWorkflowBearer("Basic abc", ORIGIN, KEY, deps)).toMatchObject({ kind: "rejected", status: 401 });
  });
  it("resolves a principal from the token, scopes and epoch from the claims, role from the directory", async () => {
    const { h, access } = await issue();
    const verified = await verify(access, h);
    expect(verified).toMatchObject({ kind: "principal", principal: { workspaceKey: WS, userId: USER, authorizationRevision: 7, role: "owner", scopes: ["compile:request", "job:read", "workflow:plan"] } });
  });
  it.each([
    ["a read-only MCP token", `tvnl_mcp_${"m".repeat(12)}_${"s".repeat(43)}`],
    ["an agent token", `tvnl_agt_${"a".repeat(12)}_${"s".repeat(43)}`],
    ["a developer key", `tvnl_live_${"k".repeat(12)}_${"s".repeat(43)}`],
    ["garbage with the workflow prefix", "tvwfl_at_" + "x".repeat(60)],
  ])("rejects %s", async (_n, bearer) => {
    const { deps } = harness();
    expect(await verifyWorkflowBearer(`Bearer ${bearer}`, ORIGIN, KEY, deps)).toMatchObject({ kind: "rejected", status: 401 });
  });
  it("is not accepted by the read-only MCP's bearer check", async () => {
    const { access } = await issue();
    expect(await checkBearer(`Bearer ${access}`)).toMatchObject({ kind: "rejected" });
  });
  it("rejects an expired token", async () => {
    const { h, access } = await issue();
    const result = await verify(access, h, NOW + WORKFLOW_TOKEN_TTL_SECONDS * 1000 + 1_000);
    expect(result).toMatchObject({ kind: "rejected", status: 401, description: expect.stringContaining("expired") });
  });
  it("accepts a token up to its last second and not at exp", async () => {
    const { h, access } = await issue();
    expect((await verify(access, h, NOW + WORKFLOW_TOKEN_TTL_SECONDS * 1000 - 1_000)).kind).toBe("principal");
    expect((await verify(access, h, NOW + WORKFLOW_TOKEN_TTL_SECONDS * 1000)).kind).toBe("rejected");
  });
  it("rejects a token issued in the future beyond clock skew", async () => {
    const { h, access } = await issue();
    expect((await verify(access, h, NOW - 120_000)).kind).toBe("rejected");
  });
  it("rejects the same token at another origin (audience)", async () => {
    const { h, access } = await issue();
    expect(await verify(access, h, NOW + 1_000, "https://other.example")).toMatchObject({ kind: "rejected", status: 401 });
  });
  const forge = (claims: Record<string, unknown>, purpose = "workflow-access") => "tvwfl_at_" + sealClaims(purpose, {
    v: 1, aud: RESOURCE, iat: Math.floor(NOW / 1000), exp: Math.floor(NOW / 1000) + 600, jti: "jti-1", cj: "cj-1", u: USER, w: WS, a: 7, s: ["job:read"], c: "c", ...claims,
  }, KEY);
  it("accepts a well-formed forged-with-the-key control, so the negatives below are about the one changed field", async () => {
    const { deps } = harness();
    expect((await verifyWorkflowBearer(`Bearer ${forge({})}`, ORIGIN, KEY, { ...deps, now: () => NOW + 1_000 })).kind).toBe("principal");
  });
  it.each([
    ["another audience (the read-only MCP)", { aud: `${ORIGIN}/api/mcp` }],
    ["another audience (the agent MCP)", { aud: `${ORIGIN}/api/agent-mcp` }],
    ["a missing audience", { aud: undefined }],
    ["a scope outside the workflow set", { s: ["job:read", "documents:read"] }],
    ["a scope no tool backs", { s: ["world:activate"] }],
    ["an empty scope list", { s: [] }],
    ["a non-array scope", { s: "job:read" }],
    ["a missing jti", { jti: undefined }],
    ["a bad version", { v: 2 }],
  ])("rejects a token with %s", async (_n, claims) => {
    const { deps } = harness();
    expect(await verifyWorkflowBearer(`Bearer ${forge(claims)}`, ORIGIN, KEY, { ...deps, now: () => NOW + 1_000 })).toMatchObject({ kind: "rejected", status: 401 });
  });
  it("rejects a token sealed under another purpose, even with valid claims", async () => {
    const { deps } = harness();
    for (const purpose of ["agent-code", "code", "client", "workflow-code", "workflow-plan"]) {
      expect((await verifyWorkflowBearer(`Bearer ${forge({}, purpose)}`, ORIGIN, KEY, { ...deps, now: () => NOW + 1_000 })).kind, purpose).toBe("rejected");
    }
  });
  it("rejects a token sealed with another key", async () => {
    const { deps } = harness();
    const other = Buffer.alloc(32, 9);
    const bearer = "tvwfl_at_" + sealClaims("workflow-access", { v: 1, aud: RESOURCE, iat: Math.floor(NOW / 1000), exp: Math.floor(NOW / 1000) + 600, jti: "j", cj: "c", u: USER, w: WS, a: 7, s: ["job:read"], c: "c" }, other);
    expect((await verifyWorkflowBearer(`Bearer ${bearer}`, ORIGIN, KEY, { ...deps, now: () => NOW + 1_000 })).kind).toBe("rejected");
  });
  it("rejects a revoked token, and every token of a replayed code", async () => {
    const h = harness();
    h.revoked.add("jti-1");
    expect((await verifyWorkflowBearer(`Bearer ${forge({})}`, ORIGIN, KEY, { ...h.deps, now: () => NOW + 1_000 })).kind).toBe("rejected");
    h.revoked.clear();
    h.revoked.add("code:cj-1");
    expect((await verifyWorkflowBearer(`Bearer ${forge({})}`, ORIGIN, KEY, { ...h.deps, now: () => NOW + 1_000 })).kind).toBe("rejected");
  });
  it("rejects once the membership epoch moved (the person's authority changed)", async () => {
    const { h, access } = await issue();
    h.set({ revision: 8 });
    expect(await verify(access, h)).toMatchObject({ kind: "rejected", status: 401, description: expect.stringContaining("changed") });
  });
  it("refuses a member and an inactive membership with 403", async () => {
    const { h, access } = await issue();
    h.set({ role: "member" });
    expect(await verify(access, h)).toMatchObject({ kind: "rejected", status: 403 });
    h.set({ role: "owner", active: false });
    expect(await verify(access, h)).toMatchObject({ kind: "rejected", status: 403 });
  });
  it("fails closed with 503 when the directory cannot answer", async () => {
    const { h, access } = await issue();
    h.set({ down: true });
    expect(await verify(access, h)).toMatchObject({ kind: "rejected", status: 503 });
  });
  it("fails closed with 503 when the revocation list cannot answer", async () => {
    const { h, access } = await issue();
    const broken = { ...h.deps, revocations: { revoke: vi.fn(), isRevoked: async () => { throw new Error("down"); } }, now: () => NOW + 1_000 };
    expect(await verifyWorkflowBearer(`Bearer ${access}`, ORIGIN, KEY, broken)).toMatchObject({ kind: "rejected", status: 503 });
  });
  it("re-reads the cohort on every call", async () => {
    const { h, access } = await issue();
    expect(await verifyWorkflowBearer(`Bearer ${access}`, ORIGIN, KEY, { ...h.deps, env: { TAVONEL_WORKFLOW_MCP_COHORT: "pilot-other" }, now: () => NOW + 1_000 })).toMatchObject({ kind: "rejected", status: 404 });
  });
});
