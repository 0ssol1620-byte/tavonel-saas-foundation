/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped JSON-RPC bodies and rows */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { Crasher, FakeStore, applyUp, openDb, resetLedger, sqlRpc, sqlSnapshot } from "./compile-job-ledger-sql-testkit";
import { applyAuditRateUp, auditRateRpc, storeBackedJobPort } from "./workflow-mcp-durable-testkit";
import { buildWorkflowMcpRuntime } from "./workflow-mcp-runtime";
import { KEY, ORIGIN, USER, WS, DOC_A, setWorkflowMcpRuntimeForTests, WORKSPACE_EPOCH, makeEpochSource } from "./workflow-mcp-testkit";
import { createMemoryAuditSink, createSqlAuditSink } from "./workflow-mcp-audit";
import { createMemoryRateLimiter, createSqlRateLimiter } from "./workflow-mcp-ratelimit";
import { sealClaims } from "./sealed-claims";
import * as mcp from "@/app/api/mcp-workflow/route";

/*
  W35-03b R7 at the route, and the JSON-RPC / naming items (R3 is in workflow-mcp-issuer.test.ts, R5/R6/R8 in
  workflow-mcp-durable.test.ts): the rate limit and the audit record run in the real route over the real database.
*/
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const RESOURCE = `${ORIGIN}/api/mcp-workflow`;
const ALL = ["compile:request", "job:cancel", "job:read", "knowledge:discover", "workflow:plan"];
const host = { host: "tavonel.test", "x-forwarded-proto": "https" };

let db: PGlite;
let clock: number;
let store: FakeStore;
let audit: ReturnType<typeof createMemoryAuditSink>;
beforeAll(async () => { db = await openDb(); await applyUp(db); await applyAuditRateUp(db); }, 60_000);
afterAll(async () => { await db.close(); });

function install(over: { audit?: any; limiter?: any } = {}) {
  setWorkflowMcpRuntimeForTests(buildWorkflowMcpRuntime({
    key: KEY, rpc: { ...sqlRpc(db), ...auditRateRpc(db) }, now: () => clock, env: { TAVONEL_WORKFLOW_MCP_COHORT: WS },
    identity: {
      session: async () => ({ ok: false, code: "AUTH_REQUIRED", status: 401 }),
      product: async () => ({ ok: true, source: "paid" }),
      directory: { current: async () => ({ ok: true, active: true, role: "owner", authorizationRevision: 7 }) },
    },
    jobs: storeBackedJobPort(store), store: store.port(new Crasher()), connectorViewerEnabled: () => false, policyEpoch: makeEpochSource({ [WS]: WORKSPACE_EPOCH }).reader,
    audit: "audit" in over ? over.audit : audit, limiter: over.limiter ?? createMemoryRateLimiter(() => clock),
  }));
}
beforeEach(async () => {
  await resetLedger(db);
  await db.exec("truncate public.foundation_workflow_audit, public.foundation_workflow_rate_windows restart identity");
  vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_WORKFLOW_MCP_COHORT", WS);
  clock = Date.parse("2026-11-30T00:00:00.000Z");
  store = new FakeStore();
  audit = createMemoryAuditSink();
  install();
});
afterEach(() => { vi.unstubAllEnvs(); setWorkflowMcpRuntimeForTests(null); vi.restoreAllMocks(); });

const bearer = (jti = "jti-1", scopes = ALL) => "tvwfl_at_" + sealClaims("workflow-access", {
  v: 1, iss: RESOURCE, aud: RESOURCE, iat: Math.floor(clock / 1000), exp: Math.floor(clock / 1000) + 900, jti, cj: `cj-${jti}`, u: USER, w: WS, a: 7, s: scopes, c: "c",
}, KEY);
const post = (body: unknown, token: string | null = bearer(), headers: Record<string, string> = {}) => mcp.POST(new Request(RESOURCE, {
  method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
  headers: { "content-type": "application/json", accept: "application/json", ...host, ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
}));
const tool = (name: string, args: unknown, id: number | string = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const compileArgs = (n: number) => ({ plan_digest: `sha256:${"a".repeat(64)}`, quote_id: "wfq_" + "a".repeat(24), approval_receipt_id: "wfapr_" + "A".repeat(43), idempotency_key: `idem-key-${String(n).padStart(4, "0")}` });
const json = async (r: Response) => await r.json() as any;

describe("rate limit (R7)", () => {
  it("a token holder hammering a spent limit leaves ONE audit row per window, not one per refusal (review D1); the next window records again", async () => {
    for (let i = 0; i < 10; i += 1) await post(tool("request_compile", compileArgs(i)));
    let refused = 0;
    for (let i = 0; i < 60; i += 1) if ((await post(tool("request_compile", compileArgs(100 + i)))).status === 429) refused += 1;
    expect(refused).toBe(60);
    expect(audit.rows.filter((r) => r.event === "rate_limited")).toHaveLength(1);
    clock += 60_000;
    for (let i = 0; i < 11; i += 1) await post(tool("request_compile", compileArgs(200 + i)));
    expect(audit.rows.filter((r) => r.event === "rate_limited")).toHaveLength(2);
  });

  it("effects are the strict class: the 11th request_compile of a token in a minute is a 429 with Retry-After, and a minute later it is open again", async () => {
    const statuses: number[] = [];
    let last: Response | null = null;
    for (let i = 0; i < 11; i += 1) { last = await post(tool("request_compile", compileArgs(i))); statuses.push(last.status); }
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(Number(last!.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(await json(last!)).toMatchObject({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "RATE_LIMITED" } });
    expect(audit.rows.filter((r) => r.event === "rate_limited")).toHaveLength(1);
    clock += 60_000;
    expect((await post(tool("request_compile", compileArgs(99)))).status).toBe(200);
  });

  it("reads are a looser class of their own: 60 a minute, and they never spend the effect budget", async () => {
    for (let i = 0; i < 60; i += 1) expect((await post({ jsonrpc: "2.0", id: i, method: "tools/list" })).status).toBe(200);
    expect((await post({ jsonrpc: "2.0", id: 61, method: "tools/list" })).status).toBe(429);
    expect((await post(tool("request_compile", compileArgs(1)))).status).toBe(200);
  });

  it("all effects of one workspace share a budget however many tokens it holds (30 a minute)", async () => {
    const statuses: number[] = [];
    for (let t = 0; t < 4; t += 1) for (let i = 0; i < 8; i += 1) statuses.push((await post(tool("request_compile", compileArgs(t * 10 + i)), bearer(`jti-${t}`))).status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(30);
    expect(statuses.filter((s) => s === 429)).toHaveLength(2);
  });

  it("is atomic in the database: 50 parallel effects through the SQL limiter admit exactly the limit", async () => {
    install({ limiter: createSqlRateLimiter(auditRateRpc(db)), audit: createSqlAuditSink(auditRateRpc(db)) });
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => post(tool("request_compile", compileArgs(i)), bearer(`jti-p${i % 5}`))));
    // 5 tokens x 10 = 50 admitted by tokens, 30 by the workspace
    expect(results.filter((r) => r.status === 200)).toHaveLength(30);
    expect(results.filter((r) => r.status === 429)).toHaveLength(20);
  });

  it("fails CLOSED when the limiter cannot answer: 503 and the tool does not run", async () => {
    install({ limiter: { consume: async () => { throw new Error("db down"); } } });
    const response = await post(tool("request_compile", compileArgs(1), "req-1"));
    expect(response.status).toBe(503);
    expect(await json(response)).toMatchObject({ id: "req-1", error: { code: -32603, message: "UNAVAILABLE" } });
    expect(audit.rows.filter((r) => r.event === "tool_call")).toEqual([]);
  });
});

describe("audit (R7)", () => {
  it("records an effect BEFORE it runs (attempt) and after (outcome), with a hashed actor and nothing the caller sent", async () => {
    await post(tool("request_compile", compileArgs(1)));
    const rows = audit.rows.filter((r) => r.event === "tool_call");
    expect(rows.map((r) => [r.phase, r.tool])).toEqual([["attempt", "request_compile"], ["outcome", "request_compile"]]);
    expect(rows[1]).toMatchObject({ workspaceKey: WS, state: "refused", code: "APPROVAL_INVALID" });
    const text = JSON.stringify(audit.rows);
    for (const secret of [USER, "idem-key-0001", "a".repeat(64), "wfapr_", "tvwfl_at_"]) expect(text).not.toContain(secret);
  });

  it("refuses an effect, and runs nothing, when the audit cannot be written; a read is answered anyway", async () => {
    install({ audit: { record: async () => { throw new Error("audit down"); } } });
    const effect = await post(tool("request_cancel", { job_id: `cjob-${"a".repeat(32)}`, idempotency_key: "idem-key-0001" }));
    expect(effect.status).toBe(503);
    expect(store.enqueueCalls).toBe(0);
    expect((await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })).status).toBe(200);
    install({ audit: null });
    expect((await post(tool("request_cancel", { job_id: `cjob-${"a".repeat(32)}`, idempotency_key: "idem-key-0001" }))).status).toBe(503);
  });

  it("is durable: through the production SQL sink the rows are in the table and refuse an update or a delete", async () => {
    install({ audit: createSqlAuditSink(auditRateRpc(db)) });
    await post(tool("request_compile", compileArgs(1)));
    const rows = (await db.query("select event, phase, workspace_key, tool, code from public.foundation_workflow_audit order by seq")).rows as any[];
    expect(rows.map((r) => `${r.event}:${r.phase}`)).toEqual(["tool_call:attempt", "tool_call:outcome"]);
    await expect(db.exec("update public.foundation_workflow_audit set code = 'X'")).rejects.toThrow();
    await expect(db.exec("delete from public.foundation_workflow_audit")).rejects.toThrow();
    expect((await sqlSnapshot(db)).entries).toEqual([]);
  });
});

describe("JSON-RPC ids (spec, MCP 2025-06-18)", () => {
  it("echoes a string or number id, including 0 and the empty string", async () => {
    for (const id of [0, 1, -3, 1.5, "", "abc", "req-7"]) {
      const body = await json(await post({ jsonrpc: "2.0", id, method: "ping" }));
      expect(body.id, JSON.stringify(id)).toBe(id);
      expect(body.result).toEqual({});
    }
  });

  it("answers an id that is present but null, a structure or a boolean with Invalid Request and id null (MCP forbids a null id)", async () => {
    for (const id of [null, {}, [], [1], true, false, { a: 1 }]) {
      const response = await post({ jsonrpc: "2.0", id, method: "ping" });
      expect(response.status, JSON.stringify(id)).toBe(400);
      expect(await json(response)).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });
    }
    const huge = await post("{\"jsonrpc\":\"2.0\",\"id\":1e999,\"method\":\"ping\"}");
    expect(await json(huge)).toMatchObject({ id: null, error: { code: -32600 } });
  });

  it("treats a message with no id as a notification (202, no body), and a response object likewise", async () => {
    for (const body of [{ jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", method: "tools/call", params: { name: "ping" } }, { jsonrpc: "2.0", id: 4, result: {} }]) {
      const response = await post(body);
      expect(response.status, JSON.stringify(body)).toBe(202);
      expect(await response.text()).toBe("");
    }
  });

  it("answers errors with the request's id when it can be read, else null", async () => {
    expect(await json(await post({ jsonrpc: "2.0", id: "x", method: "nope" }))).toMatchObject({ id: "x", error: { code: -32601 } });
    expect(await json(await post({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "unknown_tool" } }))).toMatchObject({ id: 9, error: { code: -32602 } });
    expect(await json(await post({ jsonrpc: "1.0", id: 7, method: "ping" }))).toMatchObject({ id: 7, error: { code: -32600 } });
    expect(await json(await post({ jsonrpc: "1.0", id: {}, method: "ping" }))).toMatchObject({ id: null, error: { code: -32600 } });
    const parse = await post("{");
    expect(parse.status).toBe(400);
    expect(await json(parse)).toMatchObject({ id: null, error: { code: -32700 } });
    const batch = await post([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    expect(batch.status).toBe(400);
    expect(await json(batch)).toMatchObject({ id: null, error: { code: -32600 } });
    for (const body of ["7", "null", "\"x\""]) expect(await json(await post(body)), body).toMatchObject({ id: null, error: { code: -32600 } });
  });

  it("answers an unauthenticated request with its id (or null when the id is not a valid one) and the RFC 9728 challenge", async () => {
    const withId = await post({ jsonrpc: "2.0", id: 12, method: "ping" }, null);
    expect(withId.status).toBe(401);
    expect(withId.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect((await json(withId)).id).toBe(12);
    expect((await json(await post({ jsonrpc: "2.0", id: {}, method: "ping" }, null))).id).toBeNull();
    expect((await json(await post({ jsonrpc: "2.0", id: 5, method: "ping" }, "tvwfl_at_garbage"))).id).toBe(5);
  });

  it("returns a tool's result under the same id, as structured content", async () => {
    const body = await json(await post(tool("discover_capabilities", {}, "call-9")));
    expect(body.id).toBe("call-9");
    expect(body.result.structuredContent).toMatchObject({ state: "ok" });
  });
});

describe("naming and the tools nothing backs (R10, R11)", () => {
  it("keeps the contract's name request_cancel (not cancel_job), alongside request_compile and get_job_status", async () => {
    const list = await json(await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    const names: string[] = list.result.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["request_cancel", "request_compile", "get_job_status", "plan_knowledge_setup", "discover_capabilities"]));
    expect(names).not.toContain("cancel_job");
  });

  it("the tools that take a root_grant_id answer a machine-readable not_supported error and do nothing", async () => {
    for (const args of [{}, { root_grant_id: "rg_abc", idempotency_key: "idem-key-0001" }, { root_grant_id: "../../etc", cursor: "x", plan_id: "y" }]) {
      const out = (await json(await post(tool("scan_sources", args)))).result.structuredContent;
      expect(out).toMatchObject({ state: "not_supported", code: "NOT_SUPPORTED", missing_capability: "workflow.scan_sources", retryable: false });
      expect(out.safe_message).toMatch(/not supported/i);
    }
    expect(store.enqueueCalls).toBe(0);
    expect((await sqlSnapshot(db)).entries).toEqual([]);
  });

  it("D2: OPTIONS is refused with the flag on, and is the same bare 404 as a missing route with it off", async () => {
    const on = await (mcp as any).OPTIONS(new Request(RESOURCE, { method: "OPTIONS" }));
    expect(on.status).toBe(405);
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "false");
    const off = await (mcp as any).OPTIONS(new Request(RESOURCE, { method: "OPTIONS" }));
    expect(off.status).toBe(404);
    expect(await off.text()).toBe("");
    void DOC_A;
  });
});

describe("the runtime wiring (D10)", () => {
  it("exports no way to replace the runtime: the test injector lives in the testkit", async () => {
    const mod = await import("./workflow-mcp-runtime");
    expect(Object.keys(mod).filter((name) => /ForTests|override|inject|configure/i.test(name))).toEqual([]);
  });

  it("ignores an injected runtime when NODE_ENV is production (and is unavailable without the secret and the database)", async () => {
    const { getWorkflowMcpRuntime } = await import("./workflow-mcp-runtime");
    expect("unavailable" in getWorkflowMcpRuntime()).toBe(false); // injected by the beforeEach, honoured under test
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "");
    expect(getWorkflowMcpRuntime()).toEqual({ unavailable: "WORKFLOW_SIGNING_KEY_NOT_CONFIGURED" });
    vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "s".repeat(40));
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    expect(getWorkflowMcpRuntime()).toEqual({ unavailable: "WORKFLOW_STATE_STORE_NOT_CONFIGURED" });
  });

  it("derives its sealing key from the read-only secret: deterministic, 32 bytes, and not the secret's own key", async () => {
    const { workflowSealingKey } = await import("./workflow-mcp-runtime");
    const { remoteMcpSealingKey } = await import("./remote-mcp");
    const root = remoteMcpSealingKey({ TAVONEL_REMOTE_MCP_SIGNING_SECRET: "k".repeat(40) })!;
    const derived = workflowSealingKey(root);
    expect(derived).toHaveLength(32);
    expect(derived.equals(root)).toBe(false);
    expect(workflowSealingKey(root).equals(derived)).toBe(true);
    expect(workflowSealingKey(remoteMcpSealingKey({ TAVONEL_REMOTE_MCP_SIGNING_SECRET: "j".repeat(40) })!).equals(derived)).toBe(false);
    // so a client the read-only issuer registered is no client here
    const { registerClient, openClient } = await import("./remote-mcp");
    const foreign = registerClient({ redirect_uris: ["https://client.example/cb"] }, root);
    if (!foreign.ok) throw new Error("fixture");
    expect(openClient(foreign.registration.client_id, root)).not.toBeNull();
    expect(openClient(foreign.registration.client_id, derived)).toBeNull();
  });
});
