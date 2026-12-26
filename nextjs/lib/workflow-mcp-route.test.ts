/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped JSON-RPC bodies */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sealClaims } from "./sealed-claims";
import * as workflowRoute from "@/app/api/mcp-workflow/route";
import * as metadataRoute from "@/app/api/mcp-workflow/metadata/route";
import { POST as readMcpPost } from "@/app/api/mcp/route";
import { workflowAuthDeps } from "./workflow-mcp-runtime";
import type { WorkflowAuthDeps } from "./workflow-mcp-oauth";
import { DOC_A, KEY, ORIGIN, USER, WS, makeDeps, setWorkflowMcpRuntimeForTests } from "./workflow-mcp-testkit";

const { GET, POST } = workflowRoute;
const metadataGet = metadataRoute.GET;
const RESOURCE = `${ORIGIN}/api/mcp-workflow`;
const NOW = Date.parse("2026-11-30T00:00:00.000Z");
const ALL = ["compile:request", "job:cancel", "job:read", "knowledge:discover", "workflow:plan"];

let tools = makeDeps();
let revision = 7;
let role: "owner" | "admin" | "member" = "owner";
let authEnv: Record<string, string | undefined> = { TAVONEL_WORKFLOW_MCP_COHORT: WS };
const revoked = new Set<string>();

const authDeps = (): WorkflowAuthDeps => ({
  env: authEnv, now: () => NOW + 1_000,
  session: async () => ({ ok: false, code: "AUTH_REQUIRED", status: 401 }),
  product: async () => ({ ok: true, source: "owner" }),
  directory: { current: async () => ({ ok: true, active: true, role, authorizationRevision: revision }) },
  revocations: { revoke: async (id) => { revoked.add(id); }, isRevoked: async (id) => revoked.has(id) },
  codes: { consume: async () => true },
});
const bearer = (scopes: string[] = ALL, over: Record<string, unknown> = {}) => "tvwfl_at_" + sealClaims("workflow-access", {
  v: 1, aud: RESOURCE, iat: Math.floor(NOW / 1000), exp: Math.floor(NOW / 1000) + 900, jti: "jti-route", cj: "cj-route", u: USER, w: WS, a: 7, s: scopes, c: "c", ...over,
}, KEY);

const request = (body: unknown, headers: Record<string, string> = {}, token: string | null = bearer()) => new Request(RESOURCE, {
  method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
  headers: { "content-type": "application/json", host: "tavonel.test", "x-forwarded-proto": "https", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
});
const rpc = (method: string, params?: unknown, id: number | null = 1) => ({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, ...(params === undefined ? {} : { params }) });
const callTool = (name: string, args: unknown) => rpc("tools/call", { name, arguments: args });
const parse = async (response: Response) => (await response.json()) as Record<string, any>;

beforeEach(() => {
  vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "true");
  tools = makeDeps();
  revision = 7;
  role = "owner";
  authEnv = { TAVONEL_WORKFLOW_MCP_COHORT: WS };
  revoked.clear();
  setWorkflowMcpRuntimeForTests({ key: KEY, auth: authDeps(), tools: tools.deps });
});
afterEach(() => {
  vi.unstubAllEnvs();
  setWorkflowMcpRuntimeForTests(null);
  vi.restoreAllMocks();
});

describe("flag", () => {
  it.each([undefined, "", "1", "TRUE"])("is a bare 404 on every method and the metadata with the flag %j", async (flag) => {
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", flag);
    const responses = [await POST(request(rpc("initialize"))), GET(), await metadataGet(new Request(`${RESOURCE}/metadata`))];
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
    }
  });
  const OTHER_METHODS = ["HEAD", "PUT", "DELETE", "PATCH"] as const;
  it.each([undefined, "", "1", "TRUE"])("is a bare 404 for EVERY method on both routes with the flag %j (no 405, no Allow)", async (flag) => {
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", flag);
    for (const route of [workflowRoute, metadataRoute] as Array<Record<string, unknown>>) {
      for (const method of ["GET", "POST", ...OTHER_METHODS]) {
        const handler = route[method] as ((request: Request) => Response | Promise<Response>) | undefined;
        expect(handler, `${method} handler is exported so Next does not answer 204/405 itself`).toBeTypeOf("function");
        const response = await handler!(new Request(RESOURCE, { method: method === "HEAD" ? "GET" : method, ...(method === "POST" ? { body: "{}" } : {}) }));
        expect(response.status, method).toBe(404);
        expect(response.headers.get("allow"), method).toBeNull();
        expect(response.headers.get("access-control-allow-origin"), method).toBeNull();
        expect(await response.text(), method).toBe("");
      }
    }
  });
  it("D2 (W35-03b): OPTIONS is refused, never answered. Flag off: the same bare 404; flag on: 405 with Allow, no 2xx and no CORS header", async () => {
    for (const route of [workflowRoute, metadataRoute] as Array<Record<string, any>>) {
      expect(route.OPTIONS).toBeTypeOf("function");
      const preflight = () => new Request(RESOURCE, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
      const on = await route.OPTIONS(preflight());
      expect(on.status).toBe(405);
      expect(on.headers.get("access-control-allow-origin")).toBeNull();
      expect(on.headers.get("access-control-allow-methods")).toBeNull();
      vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "false");
      const off = await route.OPTIONS(preflight());
      expect(off.status).toBe(404);
      expect(off.headers.get("allow")).toBeNull();
      expect(await off.text()).toBe("");
      vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "true");
    }
  });
  it("with the flag on, the other methods are 405 with Allow and carry no CORS header", async () => {
    for (const method of OTHER_METHODS) {
      const response = await (workflowRoute as unknown as Record<string, (request: Request) => Response | Promise<Response>>)[method]!(new Request(RESOURCE, { method }));
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow"), method).toBe("POST");
      expect(response.headers.get("access-control-allow-origin"), method).toBeNull();
    }
    const metadata = await (metadataRoute as unknown as Record<string, (request: Request) => Response | Promise<Response>>).POST!(new Request(RESOURCE, { method: "POST" }));
    expect(metadata.status).toBe(405);
  });
  it("is off when the variable is not set at all", async () => {
    vi.unstubAllEnvs();
    expect((await POST(request(rpc("initialize")))).status).toBe(404);
  });
});

describe("transport", () => {
  it("answers GET with 405 and Allow: POST (no server-initiated stream)", () => {
    const response = GET();
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  });
  it("answers initialize with no-store JSON", async () => {
    const response = await POST(request(rpc("initialize", { protocolVersion: "2025-06-18" })));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await parse(response)).result.serverInfo.name).toBe("tavonel-workflow");
  });
  it("refuses a foreign Origin before reading the body, and allows none or its own", async () => {
    expect((await POST(request(rpc("ping"), { origin: "https://evil.example" }))).status).toBe(403);
    expect((await POST(request(rpc("ping"), { origin: ORIGIN }))).status).toBe(200);
    expect((await POST(request(rpc("ping")))).status).toBe(200);
  });
  it("refuses an unsupported protocol version and an Accept that is not JSON", async () => {
    expect((await POST(request(rpc("ping"), { "mcp-protocol-version": "1999-01-01" }))).status).toBe(400);
    expect((await POST(request(rpc("ping"), { accept: "text/event-stream" }))).status).toBe(406);
    expect((await POST(request(rpc("ping"), { accept: "application/json, text/event-stream" }))).status).toBe(200);
  });
  it("bounds the body, by declared length and by bytes read", async () => {
    expect((await POST(request(rpc("ping"), { "content-length": "999999" }))).status).toBe(413);
    expect((await POST(request("x".repeat(20_000)))).status).toBe(413);
  });
  it("answers malformed, batched and non-2.0 bodies with JSON-RPC errors", async () => {
    expect((await POST(request("{"))).status).toBe(400);
    expect((await POST(request([rpc("ping")]))).status).toBe(400);
    expect((await POST(request({ id: 1, method: "ping" }))).status).toBe(400);
    expect((await POST(request(Buffer.from([0xff, 0xfe, 0x7b, 0x7d]).toString("latin1")))).status).toBe(400);
  });
  it("accepts a notification with 202 and no body", async () => {
    const response = await POST(request(rpc("notifications/initialized", undefined, null)));
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
  });
});

describe("no-auth 401 and scope 403", () => {
  it("answers every request without a token with 401, the RFC 9728 challenge and no work done", async () => {
    for (const body of [rpc("initialize"), rpc("tools/list"), callTool("get_job_status", {}), rpc("notifications/initialized", undefined, null)]) {
      const response = await POST(request(body, {}, null));
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain(`resource_metadata="${ORIGIN}/api/mcp-workflow/metadata"`);
    }
    expect(Object.values(tools.fake.calls).flat()).toHaveLength(0);
  });
  it.each([
    ["a malformed bearer", "garbage"],
    ["a read-only MCP token", `tvnl_mcp_${"m".repeat(12)}_${"s".repeat(43)}`],
    ["an agent token", `tvnl_agt_${"a".repeat(12)}_${"s".repeat(43)}`],
    ["a token for another audience", bearer(ALL, { aud: `${ORIGIN}/api/mcp` })],
    ["an expired token", bearer(ALL, { exp: Math.floor(NOW / 1000) + 1 })],
    ["a token sealed for another purpose", "tvwfl_at_" + sealClaims("agent-code", { v: 1 }, KEY)],
  ])("answers %s with 401 invalid_token", async (_n, token) => {
    const response = await POST(request(rpc("tools/list"), {}, token));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect((await parse(response)).error.message).toBe("AUTH_INVALID");
  });
  it("answers a call whose scope is missing with 403 and a step-up challenge naming the scope", async () => {
    const response = await POST(request(callTool("request_cancel", { job_id: `cjob-${"a".repeat(32)}`, idempotency_key: "idem-key-0001" }), {}, bearer(["job:read"])));
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    expect(response.headers.get("www-authenticate")).toContain('scope="job:cancel"');
    expect(tools.fake.calls.cancel).toHaveLength(0);
  });
  it("lists only what the token's scopes allow", async () => {
    const body = await parse(await POST(request(rpc("tools/list"), {}, bearer(["job:read"]))));
    expect(body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["get_job_status"]);
  });
  it("refuses a token whose membership epoch moved, a member, and a revoked token", async () => {
    revision = 8;
    expect((await POST(request(rpc("ping")))).status).toBe(401);
    revision = 7;
    role = "member";
    expect((await POST(request(rpc("ping")))).status).toBe(403);
    role = "owner";
    revoked.add("jti-route");
    expect((await POST(request(rpc("ping")))).status).toBe(401);
  });
  it("answers 404 for a workspace outside the cohort, like a resource that is not there", async () => {
    authEnv = { TAVONEL_WORKFLOW_MCP_COHORT: "pilot-other" };
    setWorkflowMcpRuntimeForTests({ key: KEY, auth: authDeps(), tools: tools.deps });
    expect((await POST(request(rpc("ping")))).status).toBe(404);
  });
});

describe("fail closed", () => {
  it("hands the issuer hooks no auth deps while the runtime is unavailable, and the runtime's deps otherwise", () => {
    expect(workflowAuthDeps()).not.toBeNull();
    setWorkflowMcpRuntimeForTests({ unavailable: "WORKFLOW_STATE_STORE_NOT_CONFIGURED" });
    expect(workflowAuthDeps()).toBeNull();
  });
  it("is unavailable by default: no signing secret, no durable state", () => {
    setWorkflowMcpRuntimeForTests(null);
    vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "");
    expect(workflowAuthDeps()).toBeNull();
    vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "s".repeat(40));
    expect(workflowAuthDeps()).toBeNull();
  });
  it.each([["WORKFLOW_STATE_STORE_NOT_CONFIGURED"], ["WORKFLOW_SIGNING_KEY_NOT_CONFIGURED"]])("tells an unauthenticated caller nothing about %s: it answers as an unauthenticated server would", async (reason) => {
    setWorkflowMcpRuntimeForTests({ unavailable: reason });
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { errors.push(String(line)); });
    for (const token of [null, "garbage", bearer()]) {
      const response = await POST(request(rpc("ping"), {}, token));
      expect(response.status).toBe(401);
      const text = await response.text();
      expect(text).not.toMatch(/NOT_CONFIGURED|store|adapter|durable/i);
      expect(response.headers.get("www-authenticate") ?? "").not.toMatch(/NOT_CONFIGURED|store|adapter|durable/i);
    }
    // The operator, not the caller, learns why: one constant line.
    expect(errors.join("|")).toContain(reason);
  });
  it("answers 503 UNAVAILABLE, never the exception text, when something below throws", async () => {
    setWorkflowMcpRuntimeForTests({ key: KEY, auth: { ...authDeps(), directory: { current: async () => { throw new Error("postgres://user:pw@host/db"); } } }, tools: tools.deps });
    const response = await POST(request(rpc("ping")));
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).not.toContain("postgres://");
    expect(text).toContain("UNAVAILABLE");
  });
  it("prints no token, approval or document id in its telemetry", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "info").mockImplementation((line: unknown) => { lines.push(String(line)); });
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { lines.push(String(line)); });
    const token = bearer();
    await POST(request(callTool("plan_knowledge_setup", { purpose: "wiki", mode: "hosted", scope_handles: [DOC_A] }), {}, token));
    await POST(request(rpc("ping"), {}, "garbage-token"));
    const all = lines.join("\n");
    for (const secret of [token, "tvwfl_at_", "wfapr_", DOC_A, USER]) expect(all).not.toContain(secret);
  });
});

describe("over HTTP: plan, approve out of band, request, poll, cancel", () => {
  it("runs the whole first wave through the route with server-held identity", async () => {
    const plan = (await parse(await POST(request(callTool("plan_knowledge_setup", { purpose: "wiki", mode: "hosted", scope_handles: [DOC_A] }))))).result.structuredContent;
    expect(plan.state).toBe("draft");
    // The full address is built from the origin the request arrived on.
    const asked = new URL(request(rpc("ping")).url);
    expect(plan.data.approval_url).toBe(`${asked.origin}/approvals/workflow#plan=${plan.data.plan_id}`);
    // The person approves in the trusted UI, not through this endpoint.
    const minted = await tools.fakeTrustedApprovalUi({ principal: { workspaceKey: WS, userId: USER, authorizationRevision: 7 }, planId: plan.data.plan_id, quoteId: "quote-1", costCapUnits: 10, ttlSeconds: 600 });
    if (!minted.ok) throw new Error("mint");
    const args = { plan_digest: plan.data.plan_digest, quote_id: "quote-1", approval_receipt_id: minted.approval_receipt_id, idempotency_key: "idem-http-0001" };
    const accepted = (await parse(await POST(request(callTool("request_compile", args))))).result.structuredContent;
    expect(accepted).toMatchObject({ state: "accepted", code: "COMPILE_ACCEPTED" });
    const again = (await parse(await POST(request(callTool("request_compile", args))))).result.structuredContent;
    expect(again).toEqual(accepted);
    expect(tools.fake.calls.enqueue).toHaveLength(1);
    const status = (await parse(await POST(request(callTool("get_job_status", { job_id: accepted.job_id }))))).result.structuredContent;
    expect(status).toMatchObject({ state: "ok", data: { job_state: "preflight", terminal: false } });
    const cancelled = (await parse(await POST(request(callTool("request_cancel", { job_id: accepted.job_id, idempotency_key: "idem-http-0002" }))))).result.structuredContent;
    expect(cancelled).toMatchObject({ state: "accepted", data: { job_state: "cancelled" } });
  });
  it("returns not_supported over HTTP as a tool result, not a protocol error", async () => {
    const response = await POST(request(callTool("scan_sources", { root_grant_id: "x", plan_id: "y", idempotency_key: "idem-http-0003" })));
    expect(response.status).toBe(200);
    expect((await parse(response)).result.structuredContent).toMatchObject({ state: "not_supported", code: "NOT_SUPPORTED" });
  });
});

describe("resource metadata route", () => {
  it("serves the RFC 9728 document, public and uncached", async () => {
    const response = await metadataGet(new Request(`${RESOURCE}/metadata`, { headers: { host: "tavonel.test", "x-forwarded-proto": "https" } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ resource: RESOURCE, authorization_servers: [RESOURCE], scopes_supported: ALL, bearer_methods_supported: ["header"] });
  });
});

describe("the read-only MCP stays write-free and refuses this server's token", () => {
  const readRequest = (body: unknown, token: string | null) => new Request(`${ORIGIN}/api/mcp`, {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", host: "tavonel.test", "x-forwarded-proto": "https", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  beforeEach(() => { vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true"); });

  it("answers a workflow access token with 401 at /api/mcp: audience, not scope", async () => {
    const response = await readMcpPost(readRequest(rpc("tools/list"), bearer()));
    expect(response.status).toBe(401);
    expect((await parse(response)).error.message).toBe("AUTH_INVALID");
  });
  it("lists no workflow tool and no write verb at /api/mcp", async () => {
    const body = await parse(await readMcpPost(readRequest(rpc("tools/list"), null)));
    const names = (body.result.tools as Array<{ name: string }>).map((tool) => tool.name);
    expect(names).toHaveLength(9);
    for (const name of names) expect(name).not.toMatch(/^(request|plan|cancel|scan|classify|propose|estimate|verify|export|import)_|knowledge_setup|job_status|capabilities/);
  });
  it("refuses a workflow tool name at /api/mcp even for a caller with no token", async () => {
    const response = await readMcpPost(readRequest(callTool("request_compile", {}), null));
    expect(response.status).toBe(401);
  });
});
