import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  WO-MCP-3H (R15, R16): the per-tool limits, the limiter's two failure policies and the durable limiter on the two
  unauthenticated surfaces (client registration, the CIMD metadata fetch).

  The database is replaced by a function that counts like public.consume_mcp_rate_limit does (one fixed window, a hit
  counted whether or not it is allowed), so what is proved is this layer's contract: which bucket it names, what it
  sends, what it does when the store answers, refuses or is gone. The SQL itself is proved by
  supabase/tests/mcp_audit_and_limiter.sql in the hosted rehearsal, not here.
*/

const A = "pilot-alpha";
const B = "pilot-beta";
const ORIGIN = "https://tavonel.test";
const READ_SCOPES = ["ask:read", "collections:download", "collections:read", "documents:read", "worlds:read"];

const hoisted = vi.hoisted(() => ({
  store: { mode: "ok" as "ok" | "down" | "status" | "shape" | "slow", counts: new Map<string, number>(), requests: [] as Array<{ path: string; body: Record<string, unknown> }>, retryAfter: 42 },
  config: { url: "https://store.test", serviceRoleKey: "k".repeat(40) } as { url: string; serviceRoleKey: string } | null,
  route: { limited: null as null | { retryAfter: string }, reached: 0 },
}));
const mocks = vi.hoisted(() => ({ authenticateKey: vi.fn(), toolCall: vi.fn(async () => null), timing: vi.fn(async () => "not_recorded") }));

vi.mock("./supabase-admin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./supabase-admin")>()),
  readSupabaseAdminConfig: () => hoisted.config,
  supabaseAdminRequest: async (_config: unknown, path: string, init: RequestInit = {}) => {
    const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
    hoisted.store.requests.push({ path, body });
    if (hoisted.store.mode === "down") throw new Error("connect ECONNREFUSED");
    if (hoisted.store.mode === "slow") {
      // A store that never answers: only the caller's own timeout ends the wait, as fetch does with an AbortSignal.
      await new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }))));
    }
    if (hoisted.store.mode === "status") return new Response("{}", { status: 503 });
    if (hoisted.store.mode === "shape") return Response.json([{ nope: true }]);
    if (!path.endsWith("/consume_mcp_rate_limit")) return Response.json(null);
    const bucket = String(body.p_bucket);
    const hits = (hoisted.store.counts.get(bucket) ?? 0) + 1;
    hoisted.store.counts.set(bucket, hits);
    return Response.json([{ allowed: hits <= Number(body.p_limit), used: hits, retry_after_seconds: hoisted.store.retryAfter }]);
  },
}));
vi.mock("@/lib/operations-alert-triggers", async (importOriginal) => ({ ...(await importOriginal<typeof import("./operations-alert-triggers")>()), recordMcpToolCall: mocks.toolCall }));
vi.mock("@/lib/operations-e2e-timing", async (importOriginal) => ({ ...(await importOriginal<typeof import("./operations-e2e-timing")>()), recordFirstMcpAnswerTiming: mocks.timing }));
vi.mock("@/lib/developer-store", async (importOriginal) => ({ ...(await importOriginal<typeof import("./developer-store")>()), authenticateDeveloperApiKey: mocks.authenticateKey }));
vi.mock("../app/api/v1/collections/route", () => ({
  GET: async () => {
    hoisted.route.reached += 1;
    return hoisted.route.limited
      ? Response.json({ code: "API_RATE_LIMITED" }, { status: 429, headers: { "retry-after": hoisted.route.limited.retryAfter } })
      : Response.json({ code: "COLLECTIONS_LISTED", collections: [], page: {} });
  },
}));

import { POST as mcp } from "../app/api/mcp/route";
import { POST as register } from "../app/api/mcp/oauth/register/route";
import { prefetchCimdClient } from "./remote-mcp";
import { resetCimdCache } from "./remote-mcp-cimd";
import {
  REMOTE_MCP_LIMITER_BREAKER_MS, REMOTE_MCP_LIMITER_STORE_TIMEOUT_MS, REMOTE_MCP_PUBLIC_LIMITS, REMOTE_MCP_TOOL_LIMITS, REMOTE_MCP_TOOL_LIMIT_DEFAULT, REMOTE_MCP_WORKSPACE_LIMIT,
  checkAuthenticatedLimit, checkPublicSurfaceLimit, limiterBucket, limiterSource, remoteMcpDurableLimiterEnabled, remoteMcpToolLimitsEnabled, resetRemoteMcpLimits,
} from "./remote-mcp-limits";
import { REMOTE_MCP_STAGE2_TOOL_SCOPES, REMOTE_MCP_STAGE3_TOOL_SCOPES, REMOTE_MCP_TOOL_SCOPES, REMOTE_MCP_CANONICAL_TOOL_SCOPES } from "./remote-mcp";

const logs = () => {
  const lines: string[] = [];
  for (const method of ["info", "warn", "error", "log"] as const) vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => { lines.push(parts.map(String).join(" ")); });
  return lines;
};
const rpc = (body: unknown, token?: string) => mcp(new Request(`${ORIGIN}/api/mcp`, {
  method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
}));
const call = (name: string, token = "tvnl_live_a") => rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }, token);
const registration = (headers: Record<string, string> = {}) => register(new Request(`${ORIGIN}/api/mcp/oauth/register`, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ redirect_uris: ["https://client.example/cb"], client_name: "x" }),
}));
const resource = (method: "resources/list" | "resources/read" | "resources/templates/list", token = "tvnl_live_a") =>
  rpc({ jsonrpc: "2.0", id: 1, method, params: method === "resources/read" ? { uri: "tavonel://nowhere" } : {} }, token);
const stage3AndResources = () => {
  vi.stubEnv("TAVONEL_REMOTE_MCP_STAGE3_TOOLS", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_RESOURCES", "true");
};
// The numbers the runbook publishes and the paced benchmark launcher relies on (ask_world 20 a minute -> one call per 3.5 s stays under it).
const RUNBOOK = resolve(import.meta.dirname, "../../docs/runbooks/REMOTE_MCP_OPERATIONS.md");
const PINNED_TOOL_LIMITS = {
  list_sources: 60, list_worlds: 60, get_world: 60, get_object: 120, get_relation: 120, get_evidence: 120,
  search_world: 60, ask_world: 20, download_package: 6, search: 60, fetch: 120,
  get_world_context: 60, get_revision_diff: 20, compare_vintages: 20, explore_graph: 60, query_facts: 60,
  get_changes: 20, trace_relationship: 30, get_source_span: 120, get_compile_status: 60, list_recent_changes: 20,
  get_knowledge_freshness: 60, explain_answer: 60, discover_sources: 30, propose_worlds: 20, "resources/read": 60, "resources/list": 30, "resources/templates/list": 30,
};
// A frozen clock one second into an epoch-aligned minute: a run of calls can never straddle a window boundary.
const freezeInsideAMinute = () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Math.floor(Date.UTC(2026, 11, 16, 12, 0, 0) / 60_000) * 60_000 + 1_000);
};
const consumes = () => hoisted.store.requests.filter((entry) => entry.path.endsWith("/consume_mcp_rate_limit"));

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.store = { mode: "ok", counts: new Map(), requests: [], retryAfter: 42 };
  hoisted.config = { url: "https://store.test", serviceRoleKey: "k".repeat(40) };
  hoisted.route = { limited: null, reached: 0 };
  resetRemoteMcpLimits();
  resetCimdCache();
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "remote-mcp-unit-test-sealing-secret-value");
  vi.stubEnv("TAVONEL_REMOTE_MCP_COHORT", `${A},${B}`);
  mocks.authenticateKey.mockImplementation(async (token: string) => {
    const workspaceKey = token === "tvnl_live_b" ? B : A;
    return token.startsWith("tvnl_live_") ? { ok: true, principal: { kind: "api-key", keyId: `key-${workspaceKey}`, workspaceKey, userId: "u-1", scopes: READ_SCOPES, authorizationRevision: 4 } } : { ok: false, code: "API_KEY_INVALID" };
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the documented limits", () => {
  it("name every tool the endpoint can serve, with a positive whole number", () => {
    const served = [...Object.keys(REMOTE_MCP_TOOL_SCOPES), ...Object.keys(REMOTE_MCP_CANONICAL_TOOL_SCOPES), ...Object.keys(REMOTE_MCP_STAGE2_TOOL_SCOPES), ...Object.keys(REMOTE_MCP_STAGE3_TOOL_SCOPES)];
    for (const name of served) expect(Number.isInteger(REMOTE_MCP_TOOL_LIMITS[name])).toBe(true);
    for (const value of [...Object.values(REMOTE_MCP_TOOL_LIMITS), REMOTE_MCP_TOOL_LIMIT_DEFAULT, REMOTE_MCP_WORKSPACE_LIMIT, ...Object.values(REMOTE_MCP_PUBLIC_LIMITS).flatMap((entry) => [entry.perSource, entry.global])]) {
      expect(Number.isInteger(value) && value > 0).toBe(true);
    }
    expect(Object.isFrozen(REMOTE_MCP_TOOL_LIMITS)).toBe(true);
    expect(REMOTE_MCP_PUBLIC_LIMITS.cimd.perSource).toBeLessThan(REMOTE_MCP_PUBLIC_LIMITS.cimd.global);
  });

  it("pin the numbers: the table is the literal one, and the runbook table says the same, so a change to either fails here", () => {
    expect({ ...REMOTE_MCP_TOOL_LIMITS }).toEqual(PINNED_TOOL_LIMITS);
    expect(REMOTE_MCP_TOOL_LIMIT_DEFAULT).toBe(30);
    expect(REMOTE_MCP_WORKSPACE_LIMIT).toBe(300);
    expect(REMOTE_MCP_PUBLIC_LIMITS.register).toMatchObject({ perSource: 20, global: 600 });
    expect(REMOTE_MCP_PUBLIC_LIMITS.cimd).toMatchObject({ perSource: 6, global: 60 });
    const runbook = readFileSync(RUNBOOK, "utf8");
    const rows = [...runbook.matchAll(/^\| `([^`]+)` \| (\d+) \|$/gm)].map((match) => [match[1], Number(match[2])]);
    expect(Object.fromEntries(rows)).toEqual(PINNED_TOOL_LIMITS);
    expect(runbook).toContain("300 calls of all tools together");
    expect(runbook).toContain("one shared bucket of 30 a minute");
  });

  it("read each flag as on only when it is exactly \"true\"", () => {
    for (const value of ["TRUE", "1", "yes", " true", "true ", ""]) {
      expect(remoteMcpToolLimitsEnabled({ TAVONEL_REMOTE_MCP_TOOL_LIMITS: value })).toBe(false);
      expect(remoteMcpDurableLimiterEnabled({ TAVONEL_MCP_DURABLE_LIMITER: value })).toBe(false);
    }
    expect(remoteMcpToolLimitsEnabled({ TAVONEL_REMOTE_MCP_TOOL_LIMITS: "true" })).toBe(true);
    expect(remoteMcpDurableLimiterEnabled({ TAVONEL_MCP_DURABLE_LIMITER: "true" })).toBe(true);
  });
});

describe("the bucket", () => {
  it("is 32 hex of a hash that names neither the workspace nor the address, and differs by surface and identity", () => {
    const bucket = limiterBucket("tool:get_world", A);
    expect(bucket).toMatch(/^[0-9a-f]{32}$/);
    expect(bucket).not.toContain("alpha");
    expect(limiterBucket("tool:get_world", B)).not.toBe(bucket);
    expect(limiterBucket("tool:fetch", A)).not.toBe(bucket);
    expect(limiterBucket("public:register", "203.0.113.9")).toMatch(/^[0-9a-f]{32}$/);
  });

  it("is keyed by the signing secret: not the unsalted hash, different under another secret, and absent without one", () => {
    const identity = "203.0.113.9";
    const unsalted = createHash("sha256").update(`mcp-limit\0public:register\0${identity}`).digest("hex").slice(0, 32);
    const mine = limiterBucket("public:register", identity);
    expect(mine).not.toBe(unsalted);
    expect(limiterBucket("public:register", identity)).toBe(mine);
    expect(limiterBucket("public:register", identity, { TAVONEL_REMOTE_MCP_SIGNING_SECRET: "another-signing-secret-of-32-chars-or-more" })).not.toBe(mine);
    // Anyone who can read the table can rebuild every address's unsalted hash; they cannot rebuild a keyed one.
    expect(() => limiterBucket("public:register", identity, { TAVONEL_REMOTE_MCP_SIGNING_SECRET: "x".repeat(31) })).toThrow();
    expect(() => limiterBucket("public:register", identity, {})).toThrow();
  });

  it("takes the first forwarded address, and one shared word when the edge sent none", () => {
    expect(limiterSource(new Request(ORIGIN, { headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" } }))).toBe("203.0.113.9");
    expect(limiterSource(new Request(ORIGIN))).toBe("unknown");
    expect(limiterSource(new Request(ORIGIN, { headers: { "x-forwarded-for": "  " } }))).toBe("unknown");
  });
});

describe("authenticated limits", () => {
  it("do nothing while TAVONEL_REMOTE_MCP_TOOL_LIMITS is off, in either store", async () => {
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    for (let index = 0; index < 400; index += 1) expect((await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package" })).allowed).toBe(true);
    expect(hoisted.store.requests).toHaveLength(0);
  });

  it("count in process by default: the seventh download in a minute is refused with a wait, another tool and another workspace are not", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    const at = 1_000_000_000_000;
    for (let index = 0; index < REMOTE_MCP_TOOL_LIMITS.download_package!; index += 1) expect((await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package", now: at })).allowed).toBe(true);
    const refused = await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package", now: at + 1_500 });
    expect(refused).toMatchObject({ allowed: false, reason: "limited" });
    expect((refused as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect((refused as { retryAfterSeconds: number }).retryAfterSeconds).toBeLessThanOrEqual(60);
    expect((await checkAuthenticatedLimit({ workspaceKey: A, tool: "get_world", now: at })).allowed).toBe(true);
    expect((await checkAuthenticatedLimit({ workspaceKey: B, tool: "download_package", now: at })).allowed).toBe(true);
    // The next window is a new count.
    expect((await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package", now: at + 61_000 })).allowed).toBe(true);
    expect(hoisted.store.requests).toHaveLength(0);
  });

  it("tell a refused caller the whole seconds left in the epoch-aligned window, and open a new count on the boundary", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    const start = Math.floor(4_000_000_000_000 / 60_000) * 60_000;
    const limit = REMOTE_MCP_TOOL_LIMITS.download_package!;
    for (let index = 0; index < limit; index += 1) await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package", now: start });
    // 58.4 s left rounds up to 59 (Math.round would say 58), 1 ms left is still 1 (never 0).
    expect(await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package", now: start + 1_600 })).toEqual({ allowed: false, retryAfterSeconds: 59, reason: "limited" });
    expect(await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package", now: start + 59_999 })).toEqual({ allowed: false, retryAfterSeconds: 1, reason: "limited" });
    expect(await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package", now: start + 60_000 })).toEqual({ allowed: true });
    // Exactly `limit` calls fit a window: the next one is the first refusal.
    for (let index = 0; index < limit; index += 1) expect((await checkAuthenticatedLimit({ workspaceKey: B, tool: "download_package", now: start + 10 })).allowed).toBe(true);
    expect(await checkAuthenticatedLimit({ workspaceKey: B, tool: "download_package", now: start + 10 })).toMatchObject({ allowed: false, retryAfterSeconds: 60 });
  });

  it("give every named tool its own bucket and its own limit in the shared store, and every workspace its own", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    const names = Object.keys(REMOTE_MCP_TOOL_LIMITS);
    for (const name of names) {
      hoisted.store.requests = [];
      await checkAuthenticatedLimit({ workspaceKey: A, tool: name });
      const [tool, workspace] = consumes();
      expect(tool!.body, name).toMatchObject({ p_bucket: limiterBucket(`tool:${name}`, A), p_limit: REMOTE_MCP_TOOL_LIMITS[name] });
      expect(workspace!.body, name).toMatchObject({ p_bucket: limiterBucket("workspace", A), p_limit: REMOTE_MCP_WORKSPACE_LIMIT });
    }
    expect(new Set(names.map((name) => limiterBucket(`tool:${name}`, A))).size).toBe(names.length);
    // Another workspace never shares a counter with A: exhausting A's tool leaves B's untouched.
    for (let index = 0; index <= REMOTE_MCP_TOOL_LIMITS.download_package!; index += 1) await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package" });
    expect((await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package" })).allowed).toBe(false);
    expect(await checkAuthenticatedLimit({ workspaceKey: B, tool: "download_package" })).toEqual({ allowed: true });
  });

  it("count a caller-supplied table by its own numbers, and a name it does not list against the default under one bucket", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    const limits = { connect_a: 2 };
    const at = 5_000_000_000_000;
    expect((await checkAuthenticatedLimit({ workspaceKey: A, tool: "connect_a", now: at, limits })).allowed).toBe(true);
    expect((await checkAuthenticatedLimit({ workspaceKey: A, tool: "connect_a", now: at, limits })).allowed).toBe(true);
    expect((await checkAuthenticatedLimit({ workspaceKey: A, tool: "connect_a", now: at, limits })).allowed).toBe(false);
    // The remote MCP's own names are not in this table: they share "unknown" and the default, not their own entry.
    for (let index = 0; index < REMOTE_MCP_TOOL_LIMIT_DEFAULT; index += 1) expect((await checkAuthenticatedLimit({ workspaceKey: A, tool: `other_${index}`, now: at, limits })).allowed).toBe(true);
    expect((await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package", now: at, limits })).allowed).toBe(false);
  });

  it("refuse a workspace past its all-tools limit even when no one tool is over its own", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    const at = 2_000_000_000_000;
    const names = Object.keys(REMOTE_MCP_TOOL_LIMITS).filter((name) => !name.includes("/"));
    let allowed = 0, refused = false;
    for (let index = 0; index < REMOTE_MCP_WORKSPACE_LIMIT + 20 && !refused; index += 1) {
      const verdict = await checkAuthenticatedLimit({ workspaceKey: B, tool: names[index % names.length]!, now: at });
      if (verdict.allowed) allowed += 1; else refused = true;
    }
    expect(refused).toBe(true);
    expect(allowed).toBeLessThanOrEqual(REMOTE_MCP_WORKSPACE_LIMIT);
  });

  it("count a name outside the closed tables under one bucket, so a client cannot mint buckets", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    await checkAuthenticatedLimit({ workspaceKey: A, tool: "made_up_1" });
    await checkAuthenticatedLimit({ workspaceKey: A, tool: "made_up_2" });
    await checkAuthenticatedLimit({ workspaceKey: A, tool: "__proto__" });
    const toolBuckets = new Set(consumes().filter((entry) => entry.body.p_limit === REMOTE_MCP_TOOL_LIMIT_DEFAULT).map((entry) => entry.body.p_bucket));
    expect(toolBuckets.size).toBe(1);
  });

  it("use the shared store when the durable flag is on, naming only a hash, and count across calls", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    for (let index = 0; index < 7; index += 1) await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package" });
    const sent = consumes();
    expect(sent.length).toBeGreaterThan(0);
    for (const entry of sent) {
      expect(String(entry.body.p_bucket)).toMatch(/^[0-9a-f]{32}$/);
      expect(Object.keys(entry.body).sort()).toEqual(["p_bucket", "p_limit", "p_window_seconds"]);
      expect(JSON.stringify(entry.body)).not.toContain("alpha");
    }
    expect((await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package" })).allowed).toBe(false);
  });

  it.each(["down", "status", "shape"] as const)("fall back to the per-instance limiter with an alarm when the store is %s: the call is allowed and one degraded line is written", async (mode) => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    hoisted.store.mode = mode;
    const lines = logs();
    expect(await checkAuthenticatedLimit({ workspaceKey: A, tool: "get_world" })).toEqual({ allowed: true, degraded: true });
    const degraded = lines.filter((line) => line.includes("remote_mcp_limiter_degraded"));
    expect(degraded).toHaveLength(1);
    expect(degraded[0]).not.toContain("alpha");
    expect(degraded[0]).not.toContain("k".repeat(40));
  });

  it.each([0, -5])("treat a store that answers retry_after_seconds %i as a broken answer (the store promises at least 1): fall back with the alarm, never hand a client a zero wait", async (retryAfter) => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    hoisted.store.retryAfter = retryAfter;
    const lines = logs();
    expect(await checkAuthenticatedLimit({ workspaceKey: A, tool: "get_world" })).toEqual({ allowed: true, degraded: true });
    const degraded = lines.filter((line) => line.includes("remote_mcp_limiter_degraded"));
    expect(degraded).toHaveLength(1);
    expect(degraded[0]).toContain("shape");
  });

  it("keep the limits per instance while the store is down: the seventh download is refused, not waved through", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    hoisted.store.mode = "down";
    logs();
    const at = 3_000_000_000_000;
    for (let index = 0; index < REMOTE_MCP_TOOL_LIMITS.download_package!; index += 1) expect(await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package", now: at })).toEqual({ allowed: true, degraded: true });
    expect(await checkAuthenticatedLimit({ workspaceKey: A, tool: "download_package", now: at })).toMatchObject({ allowed: false, reason: "limited" });
    expect(await checkAuthenticatedLimit({ workspaceKey: B, tool: "download_package", now: at })).toEqual({ allowed: true, degraded: true });
  });

  it("bound a slow store: the store is asked with a 400 ms timeout, that timeout (not a wall clock) ends the wait, and the next ones do not ask at all", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    hoisted.store.mode = "slow";
    const lines = logs();
    // The timeout the limiter asks for is recorded and fired by hand, so no assertion depends on how long a run takes.
    const asked: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      asked.push(ms);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 0);
      return controller.signal;
    });
    expect(REMOTE_MCP_LIMITER_STORE_TIMEOUT_MS).toBeLessThanOrEqual(500);
    expect(await checkAuthenticatedLimit({ workspaceKey: A, tool: "get_world" })).toEqual({ allowed: true, degraded: true });
    expect(asked).toEqual([REMOTE_MCP_LIMITER_STORE_TIMEOUT_MS]);
    expect(consumes()).toHaveLength(1);
    // The breaker is open: no further store call, no further timeout asked for, no further alarm line.
    for (let index = 0; index < 5; index += 1) expect((await checkAuthenticatedLimit({ workspaceKey: A, tool: "get_world" })).allowed).toBe(true);
    expect(asked).toHaveLength(1);
    expect(consumes()).toHaveLength(1);
    expect(lines.filter((line) => line.includes("remote_mcp_limiter_degraded"))).toHaveLength(1);
    expect(lines.find((line) => line.includes("remote_mcp_limiter_degraded"))).toContain("timeout");
    // After the breaker window the store is asked again; a store that has recovered is used again.
    hoisted.store.mode = "ok";
    const later = Date.now() + REMOTE_MCP_LIMITER_BREAKER_MS + 1;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect(await checkAuthenticatedLimit({ workspaceKey: A, tool: "get_world", now: later })).toEqual({ allowed: true });
    expect(consumes().length).toBeGreaterThan(1);
  });

  it("fall back to the per-instance limiter when the store is not configured at all", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    hoisted.config = null;
    logs();
    expect(await checkAuthenticatedLimit({ workspaceKey: A, tool: "get_world" })).toEqual({ allowed: true, degraded: true });
  });
});

describe("the endpoint under per-tool limits", () => {
  beforeEach(freezeInsideAMinute);

  it("answers 429 RATE_LIMIT with Retry-After once a tool is over its minute, and spares every other workspace", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    const limit = REMOTE_MCP_TOOL_LIMITS.list_worlds!;
    for (let index = 0; index < limit; index += 1) expect((await call("list_worlds")).status).toBe(200);
    const response = await call("list_worlds");
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    const body = await response.json() as { error: { code: number; message: string; data: { code: string } } };
    expect(body.error).toMatchObject({ message: "RATE_LIMIT", data: { code: "RATE_LIMIT" } });
    expect((await call("list_worlds", "tvnl_live_b")).status).toBe(200);
    expect((await call("get_world")).status).toBe(200);
  });

  it("writes the refusal to the audit line as rate_limited with no tool argument in it", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    const lines = logs();
    for (let index = 0; index <= REMOTE_MCP_TOOL_LIMITS.list_worlds!; index += 1) await call("list_worlds");
    const audit = lines.filter((line) => line.includes("tavonel.remote_mcp_audit.v1")).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(audit.at(-1)).toMatchObject({ outcome: "rate_limited", code: "RATE_LIMIT", status: 429, tool: "list_worlds" });
  });

  it("changes nothing while the flag is off", async () => {
    for (let index = 0; index < REMOTE_MCP_TOOL_LIMITS.list_worlds! + 5; index += 1) expect((await call("list_worlds")).status).toBe(200);
  });

  it("lets a verified caller through, with an alarm, when the durable store is down", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    hoisted.store.mode = "down";
    const lines = logs();
    expect((await call("list_worlds")).status).toBe(200);
    expect(lines.some((line) => line.includes("remote_mcp_limiter_degraded"))).toBe(true);
  });

  it("does not limit an anonymous tools/list, and refuses an anonymous call before counting anything", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_worlds", arguments: {} } })).status).toBe(401);
    expect(hoisted.store.requests).toHaveLength(0);
  });
});

describe("stage-3 tools and resources under limits", () => {
  beforeEach(() => {
    freezeInsideAMinute();
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    stage3AndResources();
  });

  it("answers 429 RATE_LIMIT with Retry-After for a stage-3 tool past its minute, and still serves another stage-3 tool", async () => {
    const limit = REMOTE_MCP_TOOL_LIMITS.get_changes!;
    for (let index = 0; index < limit; index += 1) expect((await call("get_changes")).status).toBe(200);
    const response = await call("get_changes");
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await response.json() as { error: { data: { code: string } } }).error.data.code).toBe("RATE_LIMIT");
    expect((await call("trace_relationship")).status).toBe(200);
  });

  it.each([["resources/list"], ["resources/templates/list"], ["resources/read"]] as const)("answers 429 for %s past its own minute, and counts nothing while TAVONEL_REMOTE_MCP_RESOURCES is off", async (method) => {
    const limit = REMOTE_MCP_TOOL_LIMITS[method]!;
    for (let index = 0; index < limit; index += 1) expect((await resource(method)).status).not.toBe(429);
    const refused = await resource(method);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await refused.json() as { error: { data: { code: string } } }).error.data.code).toBe("RATE_LIMIT");
    // The same method is a different count from the next, and from every tool.
    expect((await call("list_worlds")).status).toBe(200);

    vi.stubEnv("TAVONEL_REMOTE_MCP_RESOURCES", "");
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    for (let index = 0; index < limit + 5; index += 1) expect((await resource(method)).status).not.toBe(429);
    expect(hoisted.store.requests).toHaveLength(0);
  });

  it("keeps serving resources while the durable store is down, with one alarm line, and still refuses past the per-instance limit", async () => {
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    hoisted.store.mode = "down";
    const lines = logs();
    const limit = REMOTE_MCP_TOOL_LIMITS["resources/list"]!;
    for (let index = 0; index < limit; index += 1) expect((await resource("resources/list")).status).toBe(200);
    expect(lines.filter((line) => line.includes("remote_mcp_limiter_degraded"))).toHaveLength(1);
    expect((await resource("resources/list")).status).toBe(429);
    expect((await resource("resources/read")).status).not.toBe(429);
    expect((await resource("resources/list", "tvnl_live_b")).status).toBe(200);
  });

  it("tells the limiter's 429 from a route's own 429: the first is an HTTP refusal that never reaches the route, the second is a tool result with the route's wait", async () => {
    hoisted.route.limited = { retryAfter: "7" };
    const lines = logs();
    const routeAnswer = await call("list_worlds");
    expect(routeAnswer.status).toBe(200);
    expect(routeAnswer.headers.get("retry-after")).toBe("7");
    const result = (await routeAnswer.json() as { result: { isError: boolean; _meta: unknown }; error?: unknown });
    expect(result.error).toBeUndefined();
    expect(result.result.isError).toBe(true);
    expect(result.result._meta).toEqual({ "tavonel/error": { code: "RATE_LIMIT", retryable: true, retry_after_seconds: 7 } });
    expect(hoisted.route.reached).toBe(1);

    for (let index = 1; index < REMOTE_MCP_TOOL_LIMITS.list_worlds!; index += 1) await call("list_worlds");
    const reachedBefore = hoisted.route.reached;
    const limiterAnswer = await call("list_worlds");
    expect(limiterAnswer.status).toBe(429);
    expect(limiterAnswer.headers.get("retry-after")).not.toBe("7");
    const body = await limiterAnswer.json() as { result?: unknown; error: { data: { code: string } } };
    expect(body.result).toBeUndefined();
    expect(body.error.data.code).toBe("RATE_LIMIT");
    expect(hoisted.route.reached).toBe(reachedBefore);
    const audit = lines.filter((line) => line.includes("tavonel.remote_mcp_audit.v1")).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(audit[0]).toMatchObject({ status: 200 });
    expect(audit.at(-1)).toMatchObject({ outcome: "rate_limited", status: 429 });
  });

  it("spends only the caller's own workspace bucket on a stage-3 tool and on a resource, and the store sees only hashes", async () => {
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    for (let index = 0; index < REMOTE_MCP_TOOL_LIMITS.get_changes!; index += 1) await call("get_changes");
    for (let index = 0; index < REMOTE_MCP_TOOL_LIMITS["resources/read"]!; index += 1) await resource("resources/read");
    expect((await call("get_changes")).status).toBe(429);
    expect((await resource("resources/read")).status).toBe(429);
    expect((await call("get_changes", "tvnl_live_b")).status).toBe(200);
    expect((await resource("resources/read", "tvnl_live_b")).status).toBe(200);
    const sent = consumes();
    expect(sent.length).toBeGreaterThan(0);
    expect(new Set(sent.map((entry) => entry.body.p_bucket)).size).toBeGreaterThan(4);
    for (const entry of sent) expect(String(entry.body.p_bucket)).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(sent)).not.toMatch(/pilot-/);
  });

  it("refuses an anonymous stage-3 call and anonymous resources with 401 before any counting, and leaves the workspace's budget whole", async () => {
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    for (let index = 0; index < 70; index += 1) {
      expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_changes", arguments: {} } })).status).toBe(401);
      for (const method of ["resources/list", "resources/read", "resources/templates/list"] as const) expect((await resource(method, "")).status).toBe(401);
    }
    expect(hoisted.store.requests).toHaveLength(0);
    for (let index = 0; index < REMOTE_MCP_TOOL_LIMITS.get_changes!; index += 1) expect((await call("get_changes")).status).toBe(200);
    expect((await call("get_changes")).status).toBe(429);
  });

  it("answers a token without the scope 403 before it counts anything, however often it asks", async () => {
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    mocks.authenticateKey.mockImplementation(async () => ({ ok: true, principal: { kind: "api-key", keyId: "key-narrow", workspaceKey: A, userId: "u-1", scopes: ["collections:read"], authorizationRevision: 4 } }));
    for (let index = 0; index < 70; index += 1) {
      expect((await call("get_changes")).status).toBe(403);
      expect((await resource("resources/read")).status).toBe(403);
    }
    expect(hoisted.store.requests).toHaveLength(0);
    // What the token may read is still counted: the refusals above spent nothing of it.
    expect((await resource("resources/list")).status).toBe(200);
    expect(consumes().length).toBeGreaterThan(0);
  });
});

describe("unauthenticated surfaces (fail closed)", () => {
  it("are not limited while the durable flag is off, as before", async () => {
    for (let index = 0; index < 100; index += 1) expect((await registration({ "x-forwarded-for": "203.0.113.9" })).status).toBe(201);
    expect(hoisted.store.requests).toHaveLength(0);
    expect(await checkPublicSurfaceLimit({ surface: "cimd", source: "x" })).toEqual({ allowed: true });
  });

  it("count registration per address and for all callers, naming only hashes", async () => {
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    const perSource = REMOTE_MCP_PUBLIC_LIMITS.register.perSource;
    for (let index = 0; index < perSource; index += 1) expect((await registration({ "x-forwarded-for": "203.0.113.9" })).status).toBe(201);
    const refused = await registration({ "x-forwarded-for": "203.0.113.9" });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("42");
    expect(await refused.json()).toMatchObject({ error: "temporarily_unavailable" });
    expect((await registration({ "x-forwarded-for": "203.0.113.10" })).status).toBe(201);
    for (const entry of consumes()) {
      expect(String(entry.body.p_bucket)).toMatch(/^[0-9a-f]{32}$/);
      expect(JSON.stringify(entry.body)).not.toContain("203.0.113");
    }
  });

  it("count all callers together: a swarm of addresses is bounded by the global bucket", async () => {
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    const { global } = REMOTE_MCP_PUBLIC_LIMITS.cimd;
    let refused = 0;
    for (let index = 0; index < global + 10; index += 1) {
      if (!(await checkPublicSurfaceLimit({ surface: "cimd", source: `address-${index}` })).allowed) refused += 1;
    }
    expect(refused).toBe(10);
  });

  it.each(["down", "status", "shape", "slow"] as const)("keep registration available, per instance, with an alarm when the store is %s", async (mode) => {
    // The per-instance fallback counts in the real minute window: 21 calls must not straddle a boundary (the slow store waits 400 ms on the first only).
    freezeInsideAMinute();
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    hoisted.store.mode = mode;
    const lines = logs();
    const perSource = REMOTE_MCP_PUBLIC_LIMITS.register.perSource;
    for (let index = 0; index < perSource; index += 1) expect((await registration({ "x-forwarded-for": "203.0.113.9" })).status).toBe(201);
    // Still bounded: the per-instance count refuses the next one, with a wait.
    const refused = await registration({ "x-forwarded-for": "203.0.113.9" });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await registration({ "x-forwarded-for": "203.0.113.10" })).status).toBe(201);
    expect(lines.filter((line) => line.includes("remote_mcp_limiter_degraded")).length).toBeGreaterThanOrEqual(1);
    expect(lines.some((line) => line.includes("remote_mcp_limiter_unavailable"))).toBe(false);
  }, 15_000);

  it("keep registration available when the store is not configured", async () => {
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    hoisted.config = null;
    logs();
    expect((await registration()).status).toBe(201);
  });

  it("count per instance, and never in the shared store, when there is no signing secret to key a bucket with", async () => {
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "");
    logs();
    expect(await checkPublicSurfaceLimit({ surface: "register", source: "203.0.113.9" })).toEqual({ allowed: true, degraded: true });
    expect(hoisted.store.requests).toHaveLength(0);
    // The CIMD fetch has no per-instance fallback by policy: it is refused.
    expect(await checkPublicSurfaceLimit({ surface: "cimd", source: "203.0.113.9" })).toMatchObject({ allowed: false, reason: "unavailable" });
  });

  it("refuse a CIMD fetch before any network is touched: limited is rate limited, a store that cannot count is unavailable", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_CIMD_ENABLED", "true");
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    const client = "https://client.example/metadata.json";
    const perSource = REMOTE_MCP_PUBLIC_LIMITS.cimd.perSource;
    // Pre-fill this source's bucket so the next hit is over, without ever resolving a name.
    for (let index = 0; index < perSource; index += 1) await checkPublicSurfaceLimit({ surface: "cimd", source: "src1" });
    expect(await prefetchCimdClient(client, process.env, "src1")).toBe("CIMD_RATE_LIMITED");
    hoisted.store.mode = "down";
    const lines = logs();
    expect(await prefetchCimdClient(client, process.env, "src2")).toBe("CIMD_LIMITER_UNAVAILABLE");
    expect(lines.filter((line) => line.includes("remote_mcp_limiter_unavailable"))).toHaveLength(1);
    // The breaker is open: the next caller is refused at once and without another store call or another line.
    const before = consumes().length;
    expect(await prefetchCimdClient(client, process.env, "src3")).toBe("CIMD_LIMITER_UNAVAILABLE");
    expect(consumes().length).toBe(before);
    // Not configured is refused the same way.
    resetRemoteMcpLimits();
    hoisted.store.mode = "ok";
    hoisted.config = null;
    expect(await prefetchCimdClient(client, process.env, "src4")).toBe("CIMD_LIMITER_UNAVAILABLE");
  });

  it("leave the CIMD path exactly as it was while the durable flag is off", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_CIMD_ENABLED", "true");
    expect(await prefetchCimdClient("https://127.0.0.1/x", process.env, "src")).toBeNull();
    expect(await prefetchCimdClient("not a url", process.env, "src")).toBeNull();
    expect(hoisted.store.requests).toHaveLength(0);
  });
});
