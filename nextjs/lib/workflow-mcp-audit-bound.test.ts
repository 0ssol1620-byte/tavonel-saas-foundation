/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped JSON bodies */
import { createHash, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { Crasher, FakeStore, applyUp, openDb, resetLedger, sqlRpc } from "./compile-job-ledger-sql-testkit";
import { auditRateRpc, applyAuditRateUp, storeBackedJobPort } from "./workflow-mcp-durable-testkit";
import { buildWorkflowMcpRuntime } from "./workflow-mcp-runtime";
import { KEY, ORIGIN, USER, WS, setWorkflowMcpRuntimeForTests, WORKSPACE_EPOCH, makeEpochSource } from "./workflow-mcp-testkit";
import { createSqlAuditSink } from "./workflow-mcp-audit";
import { createSqlRateLimiter } from "./workflow-mcp-ratelimit";
import * as register from "@/app/api/mcp-workflow/oauth/register/route";
import * as authorize from "@/app/api/mcp-workflow/oauth/authorize/route";
import * as token from "@/app/api/mcp-workflow/oauth/token/route";
import * as mcp from "@/app/api/mcp-workflow/route";

/*
  W35-03b review D1: the audit table is append-only, so a row written for an anonymous caller is a row nobody can take back.
  Anonymous traffic therefore writes NO audit row (it is counted in the rate windows, which are bounded and purgeable), a refusal is
  recorded at most once per window per subject (sampling), and every authenticated, security-relevant event keeps its durable row.
*/
vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const ISSUER = `${ORIGIN}/api/mcp-workflow`;
const REDIRECT = "https://client.example/cb";
let db: PGlite;
let signedIn: boolean;
let store: FakeStore;

beforeAll(async () => { db = await openDb(); await applyUp(db); await applyAuditRateUp(db); }, 60_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => {
  await resetLedger(db);
  await db.exec("truncate public.foundation_workflow_audit, public.foundation_workflow_rate_windows restart identity");
  vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_WORKFLOW_MCP_COHORT", WS);
  signedIn = true;
  store = new FakeStore();
  for (const channel of ["log", "info", "error", "warn"] as const) vi.spyOn(console, channel).mockImplementation(() => undefined);
  const rpc = { ...sqlRpc(db), ...auditRateRpc(db) };
  setWorkflowMcpRuntimeForTests(buildWorkflowMcpRuntime({
    key: KEY, rpc, now: () => Date.now(), env: { TAVONEL_WORKFLOW_MCP_COHORT: WS },
    identity: {
      session: async (request: Request) => signedIn && request.headers.get("authorization")
        ? { ok: true, principal: { userId: USER, workspaceKey: WS, workspaceRole: "owner", authorizationRevision: 7, accessSource: "paid" } }
        : { ok: false, code: "AUTH_REQUIRED", status: 401 },
      product: async () => ({ ok: true, source: "paid" }),
      directory: { current: async () => ({ ok: true, active: true, role: "owner", authorizationRevision: 7 }) },
    },
    jobs: storeBackedJobPort(store), store: store.port(new Crasher()), connectorViewerEnabled: () => false, policyEpoch: makeEpochSource({ [WS]: WORKSPACE_EPOCH }).reader,
    audit: createSqlAuditSink(auditRateRpc(db)), limiter: createSqlRateLimiter(auditRateRpc(db)),
  }));
});
afterEach(() => { vi.unstubAllEnvs(); setWorkflowMcpRuntimeForTests(null); vi.restoreAllMocks(); });

const host = { host: "tavonel.test", "x-forwarded-proto": "https" };
const json = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(`${ORIGIN}${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...host, ...headers } });
const form = (path: string, fields: Record<string, string>) => new Request(`${ORIGIN}${path}`, { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "content-type": "application/x-www-form-urlencoded", ...host } });
const pkce = () => { const verifier = randomBytes(48).toString("base64url"); return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") }; };
const registerBody = { client_name: "Flood host", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" };
const params = (clientId: string) => ({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: "S256", state: "s", scope: "job:read workflow:plan", resource: ISSUER });
const auditRows = async () => (await db.query("select event, count(*)::int as n from public.foundation_workflow_audit group by event order by event")).rows as Array<{ event: string; n: number }>;
const total = (rows: Array<{ n: number }>) => rows.reduce((sum, row) => sum + row.n, 0);
const rateRows = async () => ((await db.query("select count(*)::int as n from public.foundation_workflow_rate_windows")).rows[0] as { n: number }).n;

describe("D1: unauthenticated traffic cannot grow the append-only audit table", () => {
  it("5,000 anonymous calls (register, deny, describe, token, MCP, approval-less probes) write no audit row and few rate rows", async () => {
    const first = await register.POST(json("/api/mcp-workflow/oauth/register", registerBody));
    expect(first.status).toBe(201);
    const client = (await first.json() as any).client_id as string;
    const statuses = new Map<number, number>();
    const note = (response: Response) => statuses.set(response.status, (statuses.get(response.status) ?? 0) + 1);
    for (let i = 0; i < 5_000; i += 1) {
      switch (i % 5) {
        case 0: note(await register.POST(json("/api/mcp-workflow/oauth/register", registerBody))); break;
        case 1: note(await authorize.POST(json("/api/mcp-workflow/oauth/authorize", { decision: "deny", request: params(client) }))); break;
        case 2: note(await authorize.POST(json("/api/mcp-workflow/oauth/authorize", { decision: "describe", request: params(client) }))); break;
        case 3: note(await token.POST(form("/api/mcp-workflow/oauth/token", { grant_type: "authorization_code", client_id: client, code: "tvwfl_code_nope", code_verifier: "x".repeat(50), redirect_uri: REDIRECT, resource: ISSUER }))); break;
        default: note(await mcp.POST(json("/api/mcp-workflow", { jsonrpc: "2.0", id: 1, method: "tools/list" }))); break;
      }
    }
    expect(statuses.get(429) ?? 0).toBeGreaterThan(0); // the flood met a limit, it was not just absorbed
    const rows = await auditRows();
    expect(rows.filter((row) => row.event === "oauth_registered" || row.event === "oauth_consent_denied")).toEqual([]);
    expect(total(rows)).toBeLessThanOrEqual(4); // at most one sampled refusal per window and class
    expect(await rateRows()).toBeLessThanOrEqual(12);
  });

  it("registration has a global budget: past it, 429 with Retry-After and no new client", async () => {
    let created = 0, limited = 0, retry = "";
    for (let i = 0; i < 80; i += 1) {
      const response = await register.POST(json("/api/mcp-workflow/oauth/register", registerBody));
      if (response.status === 201) created += 1;
      if (response.status === 429) { limited += 1; retry = response.headers.get("retry-after") ?? ""; }
    }
    expect(created).toBeGreaterThan(0);
    expect(created).toBeLessThanOrEqual(30 + 30); // one window boundary may fall inside the loop
    expect(limited).toBeGreaterThan(0);
    expect(Number(retry)).toBeGreaterThanOrEqual(1);
    expect(total(await auditRows())).toBe(0);
  });

  it("a deny from a signed-in person IS recorded (security-relevant, authenticated); an anonymous one is not", async () => {
    const client = (await (await register.POST(json("/api/mcp-workflow/oauth/register", registerBody))).json() as any).client_id as string;
    await authorize.POST(json("/api/mcp-workflow/oauth/authorize", { decision: "deny", request: params(client) }));
    expect(total(await auditRows())).toBe(0);
    const signed = await authorize.POST(json("/api/mcp-workflow/oauth/authorize", { decision: "deny", request: params(client) }, { authorization: "Bearer supabase-session" }));
    expect(signed.status).toBe(200);
    expect(await auditRows()).toEqual([{ event: "oauth_consent_denied", n: 1 }]);
  });

  it("repeated rate-limit refusals of one person or token are recorded once per window, not once per refusal", async () => {
    const client = (await (await register.POST(json("/api/mcp-workflow/oauth/register", registerBody))).json() as any).client_id as string;
    let limited = 0;
    for (let i = 0; i < 40; i += 1) {
      const response = await authorize.POST(json("/api/mcp-workflow/oauth/authorize", { decision: "approve", allowRequest: false, request: params(client) }, { authorization: "Bearer supabase-session" }));
      if (response.status === 429) limited += 1;
    }
    expect(limited).toBeGreaterThanOrEqual(20);
    const rows = await auditRows();
    expect(rows.find((row) => row.event === "rate_limited")?.n ?? 0).toBeLessThanOrEqual(2);
  });

  it("no authenticated event is lost while the flood runs: every consent grant keeps its durable row", async () => {
    const client = (await (await register.POST(json("/api/mcp-workflow/oauth/register", registerBody))).json() as any).client_id as string;
    let granted = 0;
    for (let i = 0; i < 600; i += 1) {
      if (i % 100 === 0 && granted < 5) {
        const response = await authorize.POST(json("/api/mcp-workflow/oauth/authorize", { decision: "approve", allowRequest: false, request: params(client) }, { authorization: "Bearer supabase-session" }));
        expect(response.status).toBe(200);
        granted += 1;
      }
      await register.POST(json("/api/mcp-workflow/oauth/register", registerBody));
      await authorize.POST(json("/api/mcp-workflow/oauth/authorize", { decision: "deny", request: params(client) }));
    }
    expect(granted).toBe(5);
    expect((await auditRows()).find((row) => row.event === "oauth_consent_granted")?.n).toBe(5);
  });
});

describe("D4: the rate-window table purges its own expired rows", () => {
  it("a call removes expired windows of OTHER buckets (bounded work), so dead buckets do not accumulate", async () => {
    await db.exec(`insert into public.foundation_workflow_rate_windows (bucket, window_start, request_count)
      select md5(g::text) || md5((g + 1)::text), now() - interval '3 days', 1 from generate_series(1, 200) g`);
    expect(await rateRows()).toBe(200);
    for (let i = 0; i < 10; i += 1) await db.query("select public.consume_foundation_workflow_rate($1, 5, 60)", [createHash("sha256").update(`b${i}`).digest("hex")]);
    expect(await rateRows()).toBeLessThan(200 - 100);
  });
});
