/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped JSON bodies */
import { createHash, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { Crasher, FakeStore, applyUp, openDb, resetLedger, sqlRpc } from "./compile-job-ledger-sql-testkit";
import { auditRateRpc, applyAuditRateUp, storeBackedJobPort } from "./workflow-mcp-durable-testkit";
import { buildWorkflowMcpRuntime } from "./workflow-mcp-runtime";
import { KEY, ORIGIN, USER, WS, setWorkflowMcpRuntimeForTests, WORKSPACE_EPOCH, makeEpochSource } from "./workflow-mcp-testkit";
import { createMemoryAuditSink } from "./workflow-mcp-audit";
import { createMemoryRateLimiter } from "./workflow-mcp-ratelimit";
import { sealClaims } from "./sealed-claims";
import * as register from "@/app/api/mcp-workflow/oauth/register/route";
import * as authorize from "@/app/api/mcp-workflow/oauth/authorize/route";
import * as token from "@/app/api/mcp-workflow/oauth/token/route";
import * as revoke from "@/app/api/mcp-workflow/oauth/revoke/route";
import * as asMetadata from "@/app/.well-known/oauth-authorization-server/api/mcp-workflow/route";
import * as prMetadata from "@/app/.well-known/oauth-protected-resource/api/mcp-workflow/route";
import * as metadata from "@/app/api/mcp-workflow/metadata/route";
import * as mcp from "@/app/api/mcp-workflow/route";
import { POST as readMcpPost } from "@/app/api/mcp/route";

/*
  W35-03b R1/R2: a way to issue a REAL workflow-scoped token, through routes of the workflow resource itself
  (/api/mcp-workflow/oauth/*) so the read-only issuer (/api/mcp/oauth/*, /oauth/authorize) is not touched.
  The whole production graph runs here (buildWorkflowMcpRuntime): signed codes, a durable one-use ledger and revocation list, the
  rate limiter and the audit sink, over a real SQL database (PGlite).
*/
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const ISSUER = `${ORIGIN}/api/mcp-workflow`;
const REDIRECT = "https://client.example/cb";
const ALL = ["compile:request", "job:cancel", "job:read", "knowledge:discover", "workflow:plan"];
const WRITE = ["compile:request", "job:cancel"];

let db: PGlite;
let clock: number;
let role: "owner" | "admin" | "member";
let source: string;
let revision: number;
let signedIn: boolean;
let audit: ReturnType<typeof createMemoryAuditSink>;
let logged: string[];
let store: FakeStore;

beforeAll(async () => { db = await openDb(); await applyUp(db); await applyAuditRateUp(db); }, 60_000);
afterAll(async () => { await db.close(); });

beforeEach(async () => {
  await resetLedger(db);
  await db.exec("truncate public.foundation_workflow_audit, public.foundation_workflow_rate_windows restart identity");
  vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_WORKFLOW_MCP_COHORT", WS);
  clock = Date.parse("2026-11-30T00:00:00.000Z");
  role = "owner"; source = "paid"; revision = 7; signedIn = true;
  store = new FakeStore();
  audit = createMemoryAuditSink();
  logged = [];
  for (const channel of ["log", "info", "error", "warn"] as const) vi.spyOn(console, channel).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
  install({});
});
afterEach(() => { vi.unstubAllEnvs(); setWorkflowMcpRuntimeForTests(null); vi.restoreAllMocks(); });

function install(over: { audit?: any; limiter?: any; rpc?: any }) {
  setWorkflowMcpRuntimeForTests(buildWorkflowMcpRuntime({
    key: KEY, rpc: over.rpc ?? { ...sqlRpc(db), ...auditRateRpc(db) }, now: () => clock, env: { TAVONEL_WORKFLOW_MCP_COHORT: process.env.TAVONEL_WORKFLOW_MCP_COHORT },
    identity: {
      session: async (request: Request) => signedIn && request.headers.get("authorization")
        ? { ok: true, principal: { userId: USER, workspaceKey: WS, workspaceRole: role, authorizationRevision: revision, accessSource: source } }
        : { ok: false, code: "AUTH_REQUIRED", status: 401 },
      product: async () => ({ ok: true, source }),
      directory: { current: async () => ({ ok: true, active: true, role, authorizationRevision: revision }) },
    },
    jobs: storeBackedJobPort(store), store: store.port(new Crasher()), connectorViewerEnabled: () => false, policyEpoch: makeEpochSource({ [WS]: WORKSPACE_EPOCH }).reader,
    audit: over.audit ?? audit, limiter: over.limiter ?? createMemoryRateLimiter(() => clock),
  }));
}

const host = { host: "tavonel.test", "x-forwarded-proto": "https" };
const json = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(`${ORIGIN}${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...host, ...headers } });
const form = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) => new Request(`${ORIGIN}${path}`, { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "content-type": "application/x-www-form-urlencoded", ...host, ...headers } });
const pkce = () => { const verifier = randomBytes(48).toString("base64url"); return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") }; };

async function registered(redirects: string[] = [REDIRECT]) {
  const response = await register.POST(json("/api/mcp-workflow/oauth/register", { client_name: "Test host", redirect_uris: redirects, token_endpoint_auth_method: "none" }));
  expect(response.status).toBe(201);
  return (await response.json()) as { client_id: string };
}
const authParams = (clientId: string, challenge: string, over: Record<string, string> = {}) => ({
  response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "st-123", scope: ALL.join(" "), resource: ISSUER, ...over,
});
const decide = (decision: string, params: Record<string, string>, extra: Record<string, unknown> = {}, session = true) =>
  authorize.POST(json("/api/mcp-workflow/oauth/authorize", { decision, request: params, ...extra }, session ? { authorization: "Bearer supabase-session" } : {}));

async function grant(over: { scope?: string; allowRequest?: boolean; redirect?: string } = {}) {
  const client = await registered();
  const { verifier, challenge } = pkce();
  const params = authParams(client.client_id, challenge, { ...(over.scope ? { scope: over.scope } : {}) });
  const response = await decide("approve", params, { allowRequest: over.allowRequest ?? true });
  const body = await response.json() as any;
  const url = body.redirectTo ? new URL(body.redirectTo) : null;
  return { client, verifier, challenge, params, status: response.status, body, url, code: url?.searchParams.get("code") ?? null };
}
const exchange = (g: { client: { client_id: string }; verifier: string; code: string | null }, over: Record<string, string> = {}) =>
  token.POST(form("/api/mcp-workflow/oauth/token", {
    grant_type: "authorization_code", client_id: g.client.client_id, code: g.code!, redirect_uri: REDIRECT, code_verifier: g.verifier, resource: ISSUER, ...over,
  }));
async function issued(over: Parameters<typeof grant>[0] = {}) {
  const g = await grant(over);
  const response = await exchange(g);
  const body = await response.json() as any;
  return { ...g, tokenResponse: response, tokenBody: body, accessToken: body.access_token as string };
}
const rpc = (method: string, params?: unknown, id: number | string = 1) => ({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
const mcpCall = (accessToken: string, body: unknown, scheme = "Bearer") => mcp.POST(new Request(`${ORIGIN}/api/mcp-workflow`, {
  method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", accept: "application/json", ...host, authorization: `${scheme} ${accessToken}` },
}));

describe("discovery (RFC 9728 and RFC 8414, path-suffixed)", () => {
  it("serves the protected resource metadata at the path-suffixed well-known URL and at /metadata, naming its OWN issuer", async () => {
    const wellKnown = await prMetadata.GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/mcp-workflow`, { headers: host }));
    const direct = await metadata.GET(new Request(`${ORIGIN}/api/mcp-workflow/metadata`, { headers: host }));
    expect(wellKnown.status).toBe(200);
    expect(await wellKnown.json()).toEqual(await direct.json());
    const doc = await (await prMetadata.GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/mcp-workflow`, { headers: host }))).json() as any;
    expect(doc).toMatchObject({ resource: ISSUER, authorization_servers: [ISSUER], scopes_supported: ALL, bearer_methods_supported: ["header"] });
    expect(wellKnown.headers.get("cache-control")).toBe("no-store");
  });

  it("serves authorization server metadata for the workflow issuer: S256 only, no refresh grant, own endpoints", async () => {
    const response = await asMetadata.GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server/api/mcp-workflow`, { headers: host }));
    expect(response.status).toBe(200);
    const doc = await response.json() as any;
    expect(doc).toMatchObject({
      issuer: ISSUER, authorization_endpoint: `${ORIGIN}/approvals/connect`, token_endpoint: `${ISSUER}/oauth/token`, registration_endpoint: `${ISSUER}/oauth/register`,
      revocation_endpoint: `${ISSUER}/oauth/revoke`, response_types_supported: ["code"], grant_types_supported: ["authorization_code"], code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"], scopes_supported: ALL, authorization_response_iss_parameter_supported: true,
    });
    expect(JSON.stringify(doc)).not.toContain("refresh_token");
    // not one endpoint of the read-only issuer
    for (const url of Object.values(doc).filter((v) => typeof v === "string") as string[]) expect(url).not.toContain("/api/mcp/");
  });

  it("is 404 (bare) for every issuer endpoint and every method with the flag off or exactly not 'true'", async () => {
    for (const flag of [undefined, "", "1", "TRUE", "yes"]) {
      vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", flag);
      for (const route of [register, authorize, token, revoke, asMetadata, prMetadata] as Array<Record<string, any>>) {
        for (const method of ["GET", "POST", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
          const handler = route[method];
          expect(handler, `${method} exported`).toBeTypeOf("function");
          const response = await handler(new Request(`${ORIGIN}/x`, { method: method === "HEAD" ? "GET" : method, ...(method === "POST" ? { body: "{}" } : {}) }));
          expect(response.status, method).toBe(404);
          expect(response.headers.get("allow")).toBeNull();
          expect(await response.text()).toBe("");
        }
      }
    }
  });

  it("with the flag on, a wrong method and an OPTIONS preflight are 405 with Allow: never a 2xx, never a CORS header (D2)", async () => {
    for (const [route, allow] of [[register, "POST"], [authorize, "POST"], [token, "POST"], [revoke, "POST"], [asMetadata, "GET"], [prMetadata, "GET"]] as const) {
      const wrong = allow === "POST" ? "GET" : "POST";
      for (const method of [wrong, "OPTIONS"]) {
        const response = await (route as any)[method](new Request(`${ORIGIN}/x`, { method, headers: { origin: "https://evil.example", "access-control-request-method": "POST" } }));
        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow"), method).toBe(allow);
        expect(response.headers.get("access-control-allow-origin"), method).toBeNull();
        expect(response.headers.get("access-control-allow-methods"), method).toBeNull();
      }
    }
  });
});

describe("dynamic client registration", () => {
  it("registers a public client with https or loopback redirect URIs and grants nothing by itself", async () => {
    const response = await register.POST(json("/api/mcp-workflow/oauth/register", { client_name: "Host", redirect_uris: [REDIRECT, "http://127.0.0.1:8123/cb"] }));
    expect(response.status).toBe(201);
    const body = await response.json() as any;
    expect(body).toMatchObject({ client_name: "Host", grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" });
    expect(body.client_id).toMatch(/^tvmcp_client_/);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  it.each([
    ["http non-loopback", { redirect_uris: ["http://client.example/cb"] }], ["javascript scheme", { redirect_uris: ["javascript:alert(1)"] }], ["fragment", { redirect_uris: [`${REDIRECT}#x`] }],
    ["userinfo", { redirect_uris: ["https://u:p@client.example/cb"] }], ["none", { redirect_uris: [] }], ["too many", { redirect_uris: Array.from({ length: 6 }, (_, i) => `https://c${i}.example/cb`) }],
    ["confidential client", { redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" }], ["implicit response type", { redirect_uris: [REDIRECT], response_types: ["token"] }],
  ])("refuses %s", async (_name, body) => {
    const response = await register.POST(json("/api/mcp-workflow/oauth/register", body));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/invalid_/) });
  });
  it("refuses a body that is not JSON or is larger than 8 KB", async () => {
    expect((await register.POST(new Request(`${ORIGIN}/x`, { method: "POST", body: "nope", headers: host }))).status).toBe(400);
    expect((await register.POST(json("/api/mcp-workflow/oauth/register", { redirect_uris: [REDIRECT], client_name: "x".repeat(9000) }))).status).toBe(400);
  });
  it("a client registered at the READ-ONLY issuer is not a client of this one (separate sealing key)", async () => {
    const { registerClient, remoteMcpSealingKey } = await import("./remote-mcp");
    const readKey = remoteMcpSealingKey({ TAVONEL_REMOTE_MCP_SIGNING_SECRET: "r".repeat(40) })!;
    const foreign = registerClient({ redirect_uris: [REDIRECT] }, readKey);
    if (!foreign.ok) throw new Error("fixture");
    const { challenge } = pkce();
    const response = await decide("describe", authParams(foreign.registration.client_id, challenge));
    expect(await response.json()).toMatchObject({ code: "AUTHORIZATION_REQUEST_INVALID", error: "invalid_client" });
  });
});

describe("authorization (consent) step", () => {
  it("describes a valid request without a session, naming the client, where the code goes, the scopes and the lifetime", async () => {
    const client = await registered();
    const response = await decide("describe", authParams(client.client_id, pkce().challenge), {}, false);
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body).toMatchObject({ code: "AUTHORIZATION_REQUEST_VALID", resource: "workflow-mcp", scopes: ALL, writeScopes: WRITE, client: { name: "Test host", redirectOrigin: "https://client.example" }, lifetimeSeconds: 900 });
  });

  it("approves only for a signed-in owner or admin, a paid plan and a workspace in the cohort", async () => {
    const client = await registered();
    const params = authParams(client.client_id, pkce().challenge);
    expect((await decide("approve", params, { allowRequest: true }, false)).status).toBe(401);
    role = "member";
    expect((await decide("approve", params, { allowRequest: true })).status).toBe(403);
    role = "owner"; source = "trial";
    expect((await decide("approve", params, { allowRequest: true })).status).toBe(402);
    source = "paid";
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_COHORT", "pilot-other");
    install({});
    expect((await decide("approve", params, { allowRequest: true })).status).toBe(404);
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_COHORT", WS);
    install({});
    expect((await decide("approve", params, { allowRequest: true })).status).toBe(200);
  });

  it("returns a signed, one-use, 120 s code to the registered redirect URI, with state and the WORKFLOW issuer as iss", async () => {
    const g = await grant();
    expect(g.status).toBe(200);
    expect(g.body.code).toBe("AUTHORIZATION_GRANTED");
    expect(g.url!.origin + g.url!.pathname).toBe(REDIRECT);
    expect(g.url!.searchParams.get("state")).toBe("st-123");
    expect(g.url!.searchParams.get("iss")).toBe(ISSUER);
    expect(g.code).toMatch(/^tvwfl_code_/);
  });

  it("grants the write scopes only when the person ticked them, and never more than was asked", async () => {
    const without = await grant({ allowRequest: false });
    expect(await (await exchange(without)).json()).toMatchObject({ scope: "job:read knowledge:discover workflow:plan" });
    const only = await grant({ scope: "job:read", allowRequest: true });
    expect(await (await exchange(only)).json()).toMatchObject({ scope: "job:read" });
    const writeOnly = await grant({ scope: "compile:request job:cancel", allowRequest: false });
    expect(writeOnly.body).toMatchObject({ code: "AUTHORIZATION_SCOPE_EMPTY" });
    for (const truthy of ["true", 1, "yes", {}, [true]]) {
      const attempt = await grant({ allowRequest: truthy as never });
      expect(await (await exchange(attempt)).json(), String(truthy)).toMatchObject({ scope: "job:read knowledge:discover workflow:plan" });
    }
  });

  it.each([
    ["trailing slash", REDIRECT + "/"], ["prefix", REDIRECT + "/x"], ["suffix host", "https://client.example.evil.com/cb"], ["upper-case host", "https://CLIENT.example/cb"],
    ["query added", REDIRECT + "?x=1"], ["scheme change", "http://client.example/cb"], ["empty", ""], ["other port", "https://client.example:8443/cb"],
  ])("never redirects to a redirect URI that is not EXACTLY the registered one (%s)", async (_name, redirect) => {
    const client = await registered();
    const response = await decide("approve", authParams(client.client_id, pkce().challenge, { redirect_uri: redirect }), { allowRequest: true });
    const body = await response.json() as any;
    expect(response.status).toBe(400);
    expect(body.redirectTo).toBeUndefined();
    expect(body.code).toBe("AUTHORIZATION_REQUEST_INVALID");
  });

  it("refuses everything but PKCE S256, a missing challenge, a wrong resource, a foreign scope and an unknown response type (and says so back to the client)", async () => {
    const client = await registered();
    const { challenge } = pkce();
    const cases: Array<[string, Record<string, string>, string]> = [
      ["plain", { code_challenge_method: "plain" }, "invalid_request"], ["no method", { code_challenge_method: "" }, "invalid_request"],
      ["short challenge", { code_challenge: "abc" }, "invalid_request"], ["read resource", { resource: `${ORIGIN}/api/mcp` }, "invalid_target"],
      ["agent resource", { resource: `${ORIGIN}/api/agent-mcp` }, "invalid_target"], ["other origin", { resource: "https://evil.example/api/mcp-workflow" }, "invalid_target"],
      ["read scope", { scope: "documents:read" }, "invalid_scope"], ["mixed scope", { scope: "job:read documents:read" }, "invalid_scope"], ["no scope", { scope: "" }, "invalid_scope"],
      ["token response", { response_type: "token" }, "unsupported_response_type"],
    ];
    for (const [name, over, error] of cases) {
      const response = await decide("approve", authParams(client.client_id, challenge, over), { allowRequest: true });
      const body = await response.json() as any;
      expect(body.error, name).toBe(error);
      expect(body.code, name).not.toBe("AUTHORIZATION_GRANTED");
      if (body.redirectTo) expect(new URL(body.redirectTo).searchParams.get("iss"), name).toBe(ISSUER);
    }
  });

  it("a missing resource is refused: the audience is always named (RFC 8707)", async () => {
    const client = await registered();
    const params = authParams(client.client_id, pkce().challenge);
    delete (params as any).resource;
    expect(await (await decide("approve", params, { allowRequest: true })).json()).toMatchObject({ error: "invalid_target" });
  });

  it("deny redirects access_denied with the state and issues nothing", async () => {
    const client = await registered();
    const response = await decide("deny", authParams(client.client_id, pkce().challenge), {}, false);
    const body = await response.json() as any;
    expect(body.code).toBe("AUTHORIZATION_DENIED");
    const url = new URL(body.redirectTo);
    expect(url.searchParams.get("error")).toBe("access_denied");
    expect(url.searchParams.get("code")).toBeNull();
    // D1: an anonymous deny writes nothing to the append-only table; a signed-in person's deny is a security record with a hashed actor.
    expect(audit.rows.map((r: any) => r.event)).not.toContain("oauth_consent_denied");
    const signed = await decide("deny", authParams(client.client_id, pkce().challenge), {}, true);
    expect((await signed.json() as any).code).toBe("AUTHORIZATION_DENIED");
    expect(audit.rows.filter((r: any) => r.event === "oauth_consent_denied")).toHaveLength(1);
    expect(JSON.stringify(audit.rows)).not.toContain(USER);
  });

  it.each(["", "approved", "APPROVE", null, 1])("an unknown decision %j is a 400", async (decision) => {
    const client = await registered();
    const response = await authorize.POST(json("/api/mcp-workflow/oauth/authorize", { decision, request: authParams(client.client_id, pkce().challenge) }, { authorization: "Bearer s" }));
    expect(response.status).toBe(400);
  });
});

describe("token step", () => {
  it("exchanges the code for a 900 s audience-bound token, no refresh token, never cached", async () => {
    const t = await issued();
    expect(t.tokenResponse.status).toBe(200);
    expect(t.tokenBody).toMatchObject({ token_type: "Bearer", expires_in: 900, scope: ALL.join(" ") });
    expect(t.tokenBody.refresh_token).toBeUndefined();
    expect(t.accessToken).toMatch(/^tvwfl_at_/);
    expect(t.tokenResponse.headers.get("cache-control")).toBe("no-store");
    expect(t.tokenResponse.headers.get("pragma")).toBe("no-cache");
  });

  it("the token works at the workflow endpoint (a real MCP handshake and tools/list) and carries exactly the granted scopes", async () => {
    const t = await issued({ allowRequest: false });
    const init = await (await mcpCall(t.accessToken, rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }))).json() as any;
    expect(init.result.serverInfo.name).toBe("tavonel-workflow");
    const list = await (await mcpCall(t.accessToken, rpc("tools/list"))).json() as any;
    expect(list.result.tools.map((x: any) => x.name).sort()).toEqual(["discover_capabilities", "get_job_status", "plan_knowledge_setup"]);
    const refused = await mcpCall(t.accessToken, rpc("tools/call", { name: "request_compile", arguments: {} }));
    expect(refused.status).toBe(403);
    expect(refused.headers.get("www-authenticate")).toContain("insufficient_scope");
  });

  it("a code is one-use: the second redemption fails AND revokes the token the first one issued (OAuth 2.1 4.1.3)", async () => {
    const g = await grant();
    const first = await (await exchange(g)).json() as any;
    expect((await mcpCall(first.access_token, rpc("ping"))).status).toBe(200);
    const second = await exchange(g);
    expect(second.status).toBe(400);
    expect(await second.json()).toMatchObject({ error: "invalid_grant" });
    expect((await mcpCall(first.access_token, rpc("ping"))).status).toBe(401);
    expect(audit.rows.map((r: any) => r.event)).toContain("oauth_code_replayed");
  });

  it("40 parallel redemptions of one code issue exactly one token", async () => {
    install({ limiter: createMemoryRateLimiter(() => clock) });
    const g = await grant();
    // the limiter would refuse 20 of them: give this test its own generous one
    install({ limiter: { consume: async () => ({ allowed: true, retryAfterSeconds: 0 }) } });
    const results = await Promise.all(Array.from({ length: 40 }, () => exchange(g)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 400)).toHaveLength(39);
  });

  it("a code lives 120 s", async () => {
    const g = await grant();
    clock += 120_000;
    expect(await (await exchange(g)).json()).toMatchObject({ error: "invalid_grant" });
    const fresh = await grant();
    clock += 119_000;
    expect((await exchange(fresh)).status).toBe(200);
  });

  it("refuses a verifier outside 43..128 characters even when it hashes to the challenge (RFC 7636 section 4.1)", async () => {
    const client = await registered();
    const tooShort = "short-but-honest";
    const challenge = createHash("sha256").update(tooShort).digest("base64url");
    const approved = await (await decide("approve", authParams(client.client_id, challenge), { allowRequest: true })).json() as any;
    const code = new URL(approved.redirectTo).searchParams.get("code");
    const response = await exchange({ client, verifier: tooShort, code });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("opens a code only under the workflow code purpose (the same claims sealed for another purpose are no code)", async () => {
    const g = await grant();
    const { unsealClaims } = await import("./sealed-claims");
    const claims = unsealClaims("workflow-code", g.code!.slice("tvwfl_code_".length), KEY);
    expect(claims).not.toBeNull();
    const elsewhere = `tvwfl_code_${sealClaims("client", claims as Record<string, unknown>, KEY)}`;
    const response = await exchange({ ...g, code: elsewhere });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_grant" });
    expect((await exchange(g)).status).toBe(200);
  });

  it("verifies PKCE S256 (wrong verifier, the challenge itself, a short one, none) and does not burn the code on a failed attempt", async () => {
    const g = await grant();
    for (const verifier of [pkce().verifier, g.challenge, "short", ""]) {
      const response = await exchange(g, { code_verifier: verifier });
      expect(response.status, verifier).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_grant" });
    }
    expect((await exchange(g)).status).toBe(200);
  });

  it("requires the exact redirect_uri of the authorization request (RFC 6749 4.1.3), and the registered client", async () => {
    const g = await grant();
    for (const redirect of [undefined, "", REDIRECT + "/", REDIRECT + "?a=b", "https://client.example/other"]) {
      const response = await token.POST(form("/api/mcp-workflow/oauth/token", {
        grant_type: "authorization_code", client_id: g.client.client_id, code: g.code!, code_verifier: g.verifier, ...(redirect === undefined ? {} : { redirect_uri: redirect }),
      }));
      expect(response.status, String(redirect)).toBe(400);
    }
    const other = await registered();
    expect(await (await exchange(g, { client_id: other.client_id })).json()).toMatchObject({ error: "invalid_grant" });
    expect((await exchange(g, { client_id: "tvnl_client_forged" })).status).toBe(401);
    expect((await exchange(g)).status).toBe(200);
  });

  it("binds the token to this resource (RFC 8707): another resource at the token step is invalid_target", async () => {
    const g = await grant();
    for (const resource of [`${ORIGIN}/api/mcp`, `${ORIGIN}/api/agent-mcp`, "https://evil.example/api/mcp-workflow"]) {
      expect(await (await exchange(g, { resource })).json(), resource).toMatchObject({ error: "invalid_target" });
    }
    expect((await exchange(g)).status).toBe(200);
  });

  it.each(["refresh_token", "password", "client_credentials", "urn:ietf:params:oauth:grant-type:device_code", ""])("does not support the %j grant (no refresh: a person reconnects)", async (grant_type) => {
    const response = await token.POST(form("/api/mcp-workflow/oauth/token", { grant_type, client_id: "x", refresh_token: "r", code: "c" }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "unsupported_grant_type" });
  });

  it("a token minted for another origin (audience) is refused here, and the same token works only at its own resource", async () => {
    const t = await issued();
    const elsewhere = new Request("https://other.example/api/mcp-workflow", { method: "POST", body: JSON.stringify(rpc("ping")), headers: { "content-type": "application/json", host: "other.example", "x-forwarded-proto": "https", authorization: `Bearer ${t.accessToken}` } });
    expect((await mcp.POST(elsewhere)).status).toBe(401);
  });

  it("refuses a form that is not urlencoded, a body over 16 KB and a missing grant_type", async () => {
    expect((await token.POST(new Request(`${ORIGIN}/x`, { method: "POST", body: "{}", headers: { "content-type": "application/json", ...host } }))).status).toBe(400);
    expect((await token.POST(new Request(`${ORIGIN}/x`, { method: "POST", body: "a=" + "b".repeat(17_000), headers: { "content-type": "application/x-www-form-urlencoded", ...host } }))).status).toBe(400);
    expect((await token.POST(form("/x", {}))).status).toBe(400);
  });

  it("a free evaluation never holds a workflow token, and a workspace removed from the cohort gets none", async () => {
    const g = await grant();
    source = "trial";
    install({});
    expect((await exchange(g)).status).toBe(402);
    source = "paid";
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_COHORT", "pilot-gone");
    install({});
    expect((await exchange(g)).status).toBe(400);
  });
});

describe("scope separation between the read-only MCP and the workflow MCP", () => {
  it("a workflow token is no credential at the read-only MCP and a read-style credential is none here", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
    vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "r".repeat(40));
    const t = await issued();
    const asRead = await readMcpPost(new Request(`${ORIGIN}/api/mcp`, { method: "POST", body: JSON.stringify(rpc("tools/list")), headers: { "content-type": "application/json", accept: "application/json", ...host, authorization: `Bearer ${t.accessToken}` } }));
    expect(asRead.status).toBe(401);
    for (const bearer of ["tvnl_mcp_" + "a".repeat(40), "tvnl_agt_" + "b".repeat(40), "tvnl_live_" + "c".repeat(40)]) expect((await mcpCall(bearer, rpc("ping"))).status, bearer).toBe(401);
  });
  it("read scopes can never be requested for the workflow resource, and workflow scopes never for the read-only one", async () => {
    const client = await registered();
    const response = await decide("approve", authParams(client.client_id, pkce().challenge, { scope: "documents:read worlds:read" }), { allowRequest: true });
    expect(await response.json()).toMatchObject({ error: "invalid_scope" });
  });
  it("a job:read token can never perform a workflow effect, and a compile token reads nothing it was not given", async () => {
    const readOnly = await issued({ scope: "job:read" });
    for (const name of ["request_compile", "request_cancel", "plan_knowledge_setup"]) {
      expect((await mcpCall(readOnly.accessToken, rpc("tools/call", { name, arguments: {} }))).status, name).toBe(403);
    }
    const planOnly = await issued({ scope: "workflow:plan" });
    expect((await mcpCall(planOnly.accessToken, rpc("tools/call", { name: "get_job_status", arguments: { job_id: `cjob-${"a".repeat(32)}` } }))).status).toBe(403);
  });
});

describe("token handling", () => {
  it("accepts the Bearer scheme in any letter case (RFC 7235) and nothing else", async () => {
    const t = await issued();
    for (const scheme of ["Bearer", "bearer", "BEARER", "bEaReR"]) expect((await mcpCall(t.accessToken, rpc("ping"), scheme)).status, scheme).toBe(200);
    for (const scheme of ["Basic", "Token", "Bearer:", ""]) expect((await mcpCall(t.accessToken, rpc("ping"), scheme)).status, scheme).toBe(401);
  });

  it("caps exp at the issued lifetime: a validly sealed token that says it lasts for years is refused", async () => {
    const iat = Math.floor(clock / 1000);
    const forge = (exp: number, extra: Record<string, unknown> = {}) => "tvwfl_at_" + sealClaims("workflow-access", {
      v: 1, aud: ISSUER, iat, exp, jti: "jti-forged", cj: "cj-forged", u: USER, w: WS, a: 7, s: ALL, c: "c", ...extra,
    }, KEY);
    expect((await mcpCall(forge(iat + 900), rpc("ping"))).status).toBe(200);
    expect((await mcpCall(forge(iat + 901), rpc("ping"))).status).toBe(401);
    expect((await mcpCall(forge(iat + 10 * 365 * 86400), rpc("ping"))).status).toBe(401);
    expect((await mcpCall(forge(iat + 900, { iss: "https://evil.example" }), rpc("ping"))).status).toBe(401);
  });

  it("expires after 900 s and stops at once when the membership epoch moves or the person is demoted", async () => {
    const t = await issued();
    expect((await mcpCall(t.accessToken, rpc("ping"))).status).toBe(200);
    revision = 8;
    expect((await mcpCall(t.accessToken, rpc("ping"))).status).toBe(401);
    revision = 7; role = "member";
    expect((await mcpCall(t.accessToken, rpc("ping"))).status).toBe(403);
    role = "owner";
    expect((await mcpCall(t.accessToken, rpc("ping"))).status).toBe(200);
    clock += 900_000;
    expect((await mcpCall(t.accessToken, rpc("ping"))).status).toBe(401);
  });

  it("never writes a code, a token, a verifier or a session bearer to the log", async () => {
    const t = await issued();
    await mcpCall(t.accessToken, rpc("ping"));
    await exchange(t);
    const text = logged.join("\n");
    for (const secret of [t.accessToken, t.code!, t.verifier, "supabase-session", t.accessToken.slice(12, 40)]) expect(text).not.toContain(secret);
    expect(text).toContain("workflow_oauth_token_issued");
  });
});

describe("revocation (RFC 7009)", () => {
  it("revokes a token on the holder's word: the next call is 401, durably", async () => {
    const t = await issued();
    const response = await revoke.POST(form("/api/mcp-workflow/oauth/revoke", { token: t.accessToken, client_id: t.client.client_id }));
    expect(response.status).toBe(200);
    expect((await mcpCall(t.accessToken, rpc("ping"))).status).toBe(401);
    install({}); // a new "process": the mark is a row
    expect((await mcpCall(t.accessToken, rpc("ping"))).status).toBe(401);
    expect(audit.rows.map((r: any) => r.event)).toContain("oauth_token_revoked");
  });
  it("answers 200 and changes nothing for an unknown token or another client's token (no oracle), 400 for a missing one", async () => {
    const t = await issued();
    const other = await registered();
    for (const attempt of [{ token: "tvwfl_at_garbage", client_id: t.client.client_id }, { token: t.accessToken, client_id: other.client_id }, { token: t.accessToken }] as Array<Record<string, string>>) {
      expect((await revoke.POST(form("/api/mcp-workflow/oauth/revoke", attempt))).status).toBe(200);
    }
    expect((await mcpCall(t.accessToken, rpc("ping"))).status).toBe(200);
    expect((await revoke.POST(form("/api/mcp-workflow/oauth/revoke", { client_id: t.client.client_id }))).status).toBe(400);
  });
});

describe("rate limit and audit (R7)", () => {
  it("rate-limits the token endpoint per client: the 21st exchange in a minute is a 429 with Retry-After", async () => {
    const g = await grant();
    const statuses: number[] = [];
    let last: Response | null = null;
    for (let i = 0; i < 22; i += 1) { last = await exchange(g, { code_verifier: "wrong-verifier-wrong-verifier-wrong-verifier-0000" }); statuses.push(last.status); }
    expect(statuses.slice(0, 20).every((s) => s === 400)).toBe(true);
    expect(statuses.slice(20)).toEqual([429, 429]);
    expect(Number(last?.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(audit.rows.filter((r) => r.event === "rate_limited").length).toBeGreaterThan(0);
  });
  it("rate-limits consent decisions per signed-in person", async () => {
    const client = await registered();
    const params = authParams(client.client_id, pkce().challenge);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) statuses.push((await decide("approve", params, { allowRequest: true })).status);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(2);
  });
  it("fails CLOSED when the limiter cannot answer: no code, no token", async () => {
    const client = await registered();
    install({ limiter: { consume: async () => { throw new Error("db down"); } } });
    expect((await register.POST(json("/api/mcp-workflow/oauth/register", { client_name: "x", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }))).status).toBe(503);
    const response = await decide("approve", authParams(client.client_id, pkce().challenge), { allowRequest: true });
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain("code=");
  });
  it("records consent, token issue and revocation durably, with a hashed actor and no token", async () => {
    const t = await issued();
    await revoke.POST(form("/api/mcp-workflow/oauth/revoke", { token: t.accessToken, client_id: t.client.client_id }));
    expect(audit.rows.map((r: any) => r.event)).toEqual(expect.arrayContaining(["oauth_consent_granted", "oauth_token_issued", "oauth_token_revoked"]));
    expect(JSON.stringify(audit.rows)).not.toContain(USER);
    expect(JSON.stringify(audit.rows)).not.toContain(t.accessToken);
  });
  it("writes the audit row BEFORE the token exists, and issues nothing when it cannot", async () => {
    const g = await grant();
    install({ audit: { record: async () => { throw new Error("audit down"); } } });
    const response = await exchange(g);
    expect(response.status).toBe(503);
    const body = await response.json() as any;
    expect(body.access_token).toBeUndefined();
    install({});
    expect((await exchange(g)).status).toBe(200); // the code was not burnt by the failed attempt
  });
  it("persists the audit trail to the database through the production sink", async () => {
    const { createSqlAuditSink } = await import("./workflow-mcp-audit");
    install({ audit: createSqlAuditSink(auditRateRpc(db)) });
    const t = await issued();
    const rows = (await db.query("select event, phase, workspace_key, actor_ref from public.foundation_workflow_audit order by 1")).rows as any[];
    expect(rows.map((r) => r.event)).toEqual(expect.arrayContaining(["oauth_consent_granted", "oauth_token_issued"]));
    expect(JSON.stringify(rows)).not.toContain(USER);
    expect(JSON.stringify(rows)).not.toContain(t.accessToken);
  });
});
