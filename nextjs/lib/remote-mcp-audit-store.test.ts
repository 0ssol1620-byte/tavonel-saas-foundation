import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  WO-MCP-3H (R16): the durable audit row. The database is replaced by a recorder, so what is proved is this layer's
  contract: when a row is written, which nine fields it sends and no others, what it does with a call that has no
  verified workspace, and that a store that fails never fails the call it describes. The table's constraints and the
  function are proved by supabase/tests/mcp_audit_and_limiter.sql in the hosted rehearsal.
*/

const A = "pilot-alpha";
const ORIGIN = "https://tavonel.test";
const READ_SCOPES = ["ask:read", "collections:download", "collections:read", "documents:read", "worlds:read"];
const FIELDS = ["p_code", "p_method", "p_outcome", "p_request_id", "p_status", "p_tool", "p_upstream_status", "p_workspace_key", "p_workspace_ref"];

const hoisted = vi.hoisted(() => ({
  config: { url: "https://store.test", serviceRoleKey: "k".repeat(40) } as { url: string; serviceRoleKey: string } | null,
  mode: "ok" as "ok" | "down" | "status",
  requests: [] as Array<{ path: string; body: Record<string, unknown> }>,
}));
const mocks = vi.hoisted(() => ({ authenticateKey: vi.fn(), toolCall: vi.fn(async () => null), timing: vi.fn(async () => "not_recorded") }));

vi.mock("./supabase-admin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./supabase-admin")>()),
  readSupabaseAdminConfig: () => hoisted.config,
  supabaseAdminRequest: async (_config: unknown, path: string, init: RequestInit = {}) => {
    hoisted.requests.push({ path, body: JSON.parse(String(init.body ?? "{}")) as Record<string, unknown> });
    if (path.endsWith("/purge_mcp_operational_rows") && hoisted.mode === "ok") return Response.json({ audit: 3, rollup: 2, windows: 9 });
    if (path.endsWith("/summarize_mcp_audit") && hoisted.mode === "ok") return Response.json([{ outcome: "ok", tool: "search_world", calls: 2 }]);
    if (hoisted.mode === "down") throw new Error("connect ECONNREFUSED https://store.test");
    return hoisted.mode === "status" ? new Response("{}", { status: 500 }) : Response.json(null);
  },
}));
vi.mock("@/lib/operations-alert-triggers", async (importOriginal) => ({ ...(await importOriginal<typeof import("./operations-alert-triggers")>()), recordMcpToolCall: mocks.toolCall }));
vi.mock("@/lib/operations-e2e-timing", async (importOriginal) => ({ ...(await importOriginal<typeof import("./operations-e2e-timing")>()), recordFirstMcpAnswerTiming: mocks.timing }));
vi.mock("@/lib/developer-store", async (importOriginal) => ({ ...(await importOriginal<typeof import("./developer-store")>()), authenticateDeveloperApiKey: mocks.authenticateKey }));
vi.mock("../app/api/v1/collections/route", () => ({ GET: async () => Response.json({ code: "COLLECTIONS_LISTED", collections: [], page: {} }) }));

import { POST as mcp } from "../app/api/mcp/route";
import { GET as purgeGet, POST as purgePost } from "../app/api/internal/remote-mcp/purge/route";
import { REMOTE_MCP_AUDIT_RETENTION_DAYS, REMOTE_MCP_DRY_RUN_WEEKS, countExpiredRemoteMcpAuditCalls, persistRemoteMcpAudit, purgeRemoteMcpOperationalRows, remoteMcpAuditPurgeEnabled, remoteMcpAuditRetentionDays } from "./remote-mcp-audit-store";
import { REMOTE_MCP_AUDIT_SCHEMA, remoteMcpAuditTableEnabled, remoteMcpWorkspaceRef, type RemoteMcpAuditRecord } from "./remote-mcp";

const rpc = (body: unknown, headers: Record<string, string> = {}) => mcp(new Request(`${ORIGIN}/api/mcp`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));
const list = (token?: string) => rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, token ? { authorization: `Bearer ${token}` } : {});
const audits = () => hoisted.requests.filter((entry) => entry.path.endsWith("/record_mcp_audit_event"));
const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
const quiet = () => { for (const method of ["info", "warn", "error", "log"] as const) vi.spyOn(console, method).mockImplementation(() => undefined); };

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.config = { url: "https://store.test", serviceRoleKey: "k".repeat(40) };
  hoisted.mode = "ok";
  hoisted.requests = [];
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "remote-mcp-unit-test-sealing-secret-value");
  vi.stubEnv("TAVONEL_REMOTE_MCP_COHORT", A);
  mocks.authenticateKey.mockImplementation(async (token: string) => token === "tvnl_live_a"
    ? { ok: true, principal: { kind: "api-key", keyId: "key-a", workspaceKey: A, userId: "u-1", scopes: READ_SCOPES, authorizationRevision: 4 } }
    : token === "tvnl_live_expired" ? { ok: false, code: "API_KEY_EXPIRED" } : { ok: false, code: "API_KEY_INVALID" });
  quiet();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const record = (extra: Partial<RemoteMcpAuditRecord> = {}): RemoteMcpAuditRecord => ({
  audit: REMOTE_MCP_AUDIT_SCHEMA, requestId: "a0000000-0000-4000-8000-000000000001", method: "tools/call", tool: "get_world", status: 200,
  outcome: "ok", code: null, workspaceRef: remoteMcpWorkspaceRef(A), ...extra,
});

describe("the flag", () => {
  it("is on only when exactly \"true\"", () => {
    for (const value of ["TRUE", "1", "yes", " true", ""]) expect(remoteMcpAuditTableEnabled({ TAVONEL_REMOTE_MCP_AUDIT_TABLE: value })).toBe(false);
    expect(remoteMcpAuditTableEnabled({ TAVONEL_REMOTE_MCP_AUDIT_TABLE: "true" })).toBe(true);
  });

  it("writes no row, and calls no store, while it is off", async () => {
    await list("tvnl_live_a");
    await list();
    await flush();
    expect(hoisted.requests).toHaveLength(0);
  });
});

describe("with TAVONEL_REMOTE_MCP_AUDIT_TABLE on", () => {
  beforeEach(() => vi.stubEnv("TAVONEL_REMOTE_MCP_AUDIT_TABLE", "true"));

  it("writes one row per authenticated call, with exactly the nine fields and the same record as the log line", async () => {
    expect((await list("tvnl_live_a")).status).toBe(200);
    await flush();
    expect(audits()).toHaveLength(1);
    const { body } = audits()[0]!;
    expect(Object.keys(body).sort()).toEqual(FIELDS);
    expect(body).toMatchObject({ p_workspace_key: A, p_workspace_ref: remoteMcpWorkspaceRef(A), p_method: "tools/list", p_tool: null, p_status: 200, p_outcome: "ok", p_code: null, p_upstream_status: null });
    expect(String(body.p_request_id)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("holds no token, argument, query, document or result in anything it sends", async () => {
    await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_world", arguments: { collectionId: "collection-" + "a".repeat(32), query: "the secret merger with Contoso" } } }, { authorization: "Bearer tvnl_live_a" });
    await flush();
    const sent = JSON.stringify(audits().map((entry) => entry.body));
    for (const forbidden of ["tvnl_live_a", "Contoso", "merger", "collection-aaaa", "Bearer", "k".repeat(40)]) expect(sent).not.toContain(forbidden);
    expect(audits()[0]!.body.p_tool).toBe("search_world");
  });

  it("counts a call that has no verified workspace instead of storing it: no key, no ref", async () => {
    await list();
    await list("tvnl_live_expired");
    await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { origin: "https://evil.example" });
    await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_world", arguments: {} } });
    await flush();
    const sent = audits();
    expect(sent).toHaveLength(4);
    for (const entry of sent) expect(entry.body).toMatchObject({ p_workspace_key: null, p_workspace_ref: null });
    expect(sent.map((entry) => entry.body.p_outcome)).toEqual(["ok", "token_expired", "origin_refused", "unauthenticated"]);
    expect(sent.map((entry) => entry.body.p_code)).toEqual([null, "AUTH_INVALID", "MCP_ORIGIN_REFUSED", "AUTH_REQUIRED"]);
  });

  it("writes a row for every outcome of a call it refused, including a bad request", async () => {
    await rpc({ jsonrpc: "1.0" }, { authorization: "Bearer tvnl_live_a" });
    await mcp(new Request(`${ORIGIN}/api/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" }));
    await flush();
    expect(audits().map((entry) => entry.body.p_outcome)).toEqual(["invalid_request", "invalid_request"]);
  });

  it("never fails the call it describes when the store is down, answers an error, or is not configured, and says so once", async () => {
    for (const setup of [() => { hoisted.mode = "down"; }, () => { hoisted.mode = "status"; }, () => { hoisted.mode = "ok"; hoisted.config = null; }]) {
      setup();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      warn.mockClear();
      const response = await list("tvnl_live_a");
      await flush();
      expect(response.status).toBe(200);
      const lines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("remote_mcp_audit_store_failed"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain("store.test");
      expect(lines[0]).not.toContain("tvnl_");
    }
  });
});

describe("persistRemoteMcpAudit", () => {
  it("is exact about what is a durable row", async () => {
    expect(await persistRemoteMcpAudit({ record: record(), workspaceKey: A, upstreamStatus: 200 })).toEqual({ ok: true, stored: "event" });
    expect(await persistRemoteMcpAudit({ record: record({ workspaceRef: null }), workspaceKey: null })).toEqual({ ok: true, stored: "rollup" });
    expect(audits()[0]!.body.p_upstream_status).toBe(200);
  });

  it("refuses a record that is not this schema, has a bad request id, or names a workspace without a ref", async () => {
    expect(await persistRemoteMcpAudit({ record: record({ requestId: "not-a-uuid" }), workspaceKey: A })).toMatchObject({ ok: false, code: "AUDIT_STORE_INVALID_RECORD" });
    expect(await persistRemoteMcpAudit({ record: record({ workspaceRef: null }), workspaceKey: A })).toMatchObject({ ok: false, code: "AUDIT_STORE_INVALID_RECORD" });
    expect(await persistRemoteMcpAudit({ record: { ...record(), audit: "other" as never }, workspaceKey: A })).toMatchObject({ ok: false, code: "AUDIT_STORE_INVALID_RECORD" });
    expect(hoisted.requests).toHaveLength(0);
  });

  it("counts a workspace key that is not a pilot key as no workspace rather than storing it", async () => {
    expect(await persistRemoteMcpAudit({ record: record({ workspaceRef: null }), workspaceKey: "tenant-x; drop table" })).toEqual({ ok: true, stored: "rollup" });
    expect(audits()[0]!.body).toMatchObject({ p_workspace_key: null, p_workspace_ref: null });
  });

  it("drops an upstream status that is not an HTTP status", async () => {
    await persistRemoteMcpAudit({ record: record(), workspaceKey: A, upstreamStatus: 99_999 });
    await persistRemoteMcpAudit({ record: record({ requestId: "a0000000-0000-4000-8000-000000000002" }), workspaceKey: A, upstreamStatus: 1.5 });
    expect(audits().map((entry) => entry.body.p_upstream_status)).toEqual([null, null]);
  });
});

describe("the purge route", () => {
  const SECRET = "cron-secret-of-at-least-thirty-two-chars";
  const call = (method: "GET" | "POST", auth: string | null = `Bearer ${SECRET}`) => (method === "GET" ? purgeGet : purgePost)(
    new Request(`${ORIGIN}/api/internal/remote-mcp/purge`, { method, headers: auth ? { authorization: auth } : {} }));
  const purges = () => hoisted.requests.filter((entry) => entry.path.endsWith("/purge_mcp_operational_rows"));
  beforeEach(() => vi.stubEnv("CRON_SECRET", SECRET));

  it("reads its flag as on only when exactly \"true\"", () => {
    for (const value of ["TRUE", "1", "yes", " true", ""]) expect(remoteMcpAuditPurgeEnabled({ TAVONEL_MCP_AUDIT_PURGE_ENABLED: value })).toBe(false);
    expect(remoteMcpAuditPurgeEnabled({ TAVONEL_MCP_AUDIT_PURGE_ENABLED: "true" })).toBe(true);
  });

  it("refuses without the secret, with a wrong one, and while no secret is configured", async () => {
    vi.stubEnv("TAVONEL_MCP_AUDIT_PURGE_ENABLED", "true");
    expect((await call("GET", null)).status).toBe(401);
    expect((await call("POST", "Bearer wrong-secret-wrong-secret-wrong-secret")).status).toBe(401);
    vi.stubEnv("CRON_SECRET", "");
    vi.stubEnv("FOUNDATION_WORKER_SECRET", "");
    expect((await call("GET")).status).toBe(401);
    expect(purges()).toHaveLength(0);
  });

  it("is an authenticated dry run, and says so, unless the flag is exactly true", async () => {
    for (const method of ["GET", "POST"] as const) {
      const response = await call(method);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ code: "REMOTE_MCP_PURGE_NOT_ENABLED", purged: false, dryRun: true, retentionDays: 90 });
    }
    vi.stubEnv("TAVONEL_MCP_AUDIT_PURGE_ENABLED", "TRUE");
    expect(await (await call("GET")).json()).toMatchObject({ purged: false });
    expect(purges()).toHaveLength(0);
  });

  it("counts what is past the cutoff in a dry run, also on request while enabled, and never calls the delete", async () => {
    vi.stubEnv("TAVONEL_MCP_AUDIT_PURGE_ENABLED", "true");
    const response = await purgeGet(new Request(`${ORIGIN}/api/internal/remote-mcp/purge?dryRun=1`, { headers: { authorization: `Bearer ${SECRET}` } }));
    const body = await response.json() as { cutoff: string; countedSince: string };
    expect(body).toMatchObject({ code: "OK", purged: false, dryRun: true, expiredCalls: 2 * REMOTE_MCP_DRY_RUN_WEEKS });
    expect(hoisted.requests.filter((entry) => entry.path.endsWith("/summarize_mcp_audit"))).toHaveLength(REMOTE_MCP_DRY_RUN_WEEKS);
    expect((Date.parse(body.cutoff) - Date.parse(body.countedSince)) / 86_400_000).toBeCloseTo(REMOTE_MCP_DRY_RUN_WEEKS * 7, 2);
    expect(purges()).toHaveLength(0);
    hoisted.mode = "down";
    expect(await countExpiredRemoteMcpAuditCalls(90)).toBeNull();
  });

  it("takes a retention window from the environment, and deletes nothing on a value it cannot read", async () => {
    expect(remoteMcpAuditRetentionDays({})).toBe(90);
    expect(remoteMcpAuditRetentionDays({ TAVONEL_MCP_AUDIT_RETENTION_DAYS: "180" })).toBe(180);
    for (const value of ["29", "0", "-90", "90d", "9e3", "3651"]) expect(remoteMcpAuditRetentionDays({ TAVONEL_MCP_AUDIT_RETENTION_DAYS: value })).toBeNull();
    vi.stubEnv("TAVONEL_MCP_AUDIT_PURGE_ENABLED", "true");
    vi.stubEnv("TAVONEL_MCP_AUDIT_RETENTION_DAYS", "365d");
    const response = await call("GET");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: "REMOTE_MCP_PURGE_RETENTION_INVALID", purged: false });
    expect(purges()).toHaveLength(0);
    vi.stubEnv("TAVONEL_MCP_AUDIT_RETENTION_DAYS", "180");
    expect(await (await call("GET")).json()).toMatchObject({ purged: true, retentionDays: 180 });
    const { p_audit_before } = purges()[0]!.body as { p_audit_before: string };
    expect((Date.now() - Date.parse(p_audit_before)) / 86_400_000).toBeCloseTo(180, 2);
  });

  it("is driven daily by vercel.json", () => {
    const vercel = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as { crons: Array<{ path: string; schedule: string }> };
    expect(vercel.crons).toContainEqual({ path: "/api/internal/remote-mcp/purge", schedule: "17 3 * * *" });
  });

  it("deletes through the database function with the documented cutoff and replies with counts only", async () => {
    vi.stubEnv("TAVONEL_MCP_AUDIT_PURGE_ENABLED", "true");
    const before = Date.now();
    const response = await call("GET");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ code: "OK", purged: true, retentionDays: REMOTE_MCP_AUDIT_RETENTION_DAYS, audit: 3, rollup: 2, windows: 9 });
    expect(purges()).toHaveLength(1);
    const { p_audit_before, p_rollup_before } = purges()[0]!.body as { p_audit_before: string; p_rollup_before: string };
    expect(p_audit_before).toBe(p_rollup_before);
    const age = (before - Date.parse(p_audit_before)) / 86_400_000;
    expect(age).toBeGreaterThan(REMOTE_MCP_AUDIT_RETENTION_DAYS - 0.01);
    expect(age).toBeLessThan(REMOTE_MCP_AUDIT_RETENTION_DAYS + 0.01);
    expect(REMOTE_MCP_AUDIT_RETENTION_DAYS).toBeGreaterThanOrEqual(30);
  });

  it("answers 503 and deletes nothing it cannot confirm when the store fails, answers wrongly or is not configured", async () => {
    vi.stubEnv("TAVONEL_MCP_AUDIT_PURGE_ENABLED", "true");
    for (const setup of [() => { hoisted.mode = "down"; }, () => { hoisted.mode = "status"; }, () => { hoisted.mode = "ok"; hoisted.config = null; }]) {
      setup();
      const response = await call("POST");
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ purged: false });
    }
    expect(await purgeRemoteMcpOperationalRows()).toEqual({ ok: false, code: "AUDIT_PURGE_NOT_CONFIGURED" });
  });
});
