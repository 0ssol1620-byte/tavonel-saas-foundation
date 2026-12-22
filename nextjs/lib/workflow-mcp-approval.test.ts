/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped JSON bodies and rows */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { Crasher, FakeStore, applyUp, openDb, resetLedger, sqlRpc } from "./compile-job-ledger-sql-testkit";
import { applyAuditRateUp, auditRateRpc, everySource, makeDurableStack, storeBackedJobPort, type DurableStack } from "./workflow-mcp-durable-testkit";
import { buildWorkflowMcpRuntime } from "./workflow-mcp-runtime";
import { DOC_A, DOC_B, KEY, ORIGIN, OTHER_USER, USER, WS, call, principal, setWorkflowMcpRuntimeForTests, structured, WORKSPACE_EPOCH, makeEpochSource } from "./workflow-mcp-testkit";
import { handleWorkflowRpc } from "./workflow-mcp-tools";
import { createMemoryAuditSink } from "./workflow-mcp-audit";
import { createMemoryRateLimiter } from "./workflow-mcp-ratelimit";
import * as approvalRoute from "@/app/api/approvals/workflow/route";
import * as mcpRoute from "@/app/api/mcp-workflow/route";
import ApprovalsLayout, { metadata as layoutMetadata } from "@/app/approvals/layout";
import { sealClaims } from "./sealed-claims";

/*
  W35-03b R2: the trusted approval UI's server side, on the real SQL ledger. The approval is created ONLY here; nothing a model sends
  (a tool argument, a field in the request body) reaches the binding.
*/
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let db: PGlite;
let stack: DurableStack;
beforeAll(async () => { db = await openDb(); await applyUp(db); await applyAuditRateUp(db); }, 60_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => { await resetLedger(db); stack = await makeDurableStack(db, { noLimiter: true }); });

const approvalRows = async () => Object.values((await stack.audited()).state.approvals);

describe("the approval service: what the person is shown", () => {
  it("shows the exact plan, the one scope, the quote and its digest, the cap range and the epoch", async () => {
    const planned = structured(await handleWorkflowRpc(stack.deps, principal(), call("plan_knowledge_setup", { purpose: "Support wiki for the help desk", mode: "hosted", scope_handles: [DOC_B, DOC_A] })));
    const out = await stack.approvals.describe(stack.session(), planned.data.plan_id);
    if (!out.ok) throw new Error(out.code);
    const { view } = out;
    expect(view).toMatchObject({
      planDigest: planned.data.plan_digest, mode: "hosted", purpose: "Support wiki for the help desk", sourceCount: 2, workspaceKey: WS, scopes: ["compile:request"], policyEpoch: WORKSPACE_EPOCH,
      documentIds: [DOC_A, DOC_B].sort(), costCap: { min: 20, max: 100, suggested: 20 }, ttlSecondsOptions: [300, 900, 3600],
    });
    expect(view.quote).toMatchObject({ units: 20, perDocument: 10 });
    expect(view.quote.id).toMatch(/^wfq_[0-9a-f]{24}$/);
    expect(view.quote.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(view.csrf).toMatch(/^wfcsrf_/);
    expect(await approvalRows()).toHaveLength(0); // looking approves nothing
  });

  it("is the person's own plan only: another person's, another workspace's, an expired and a garbage plan are refused alike", async () => {
    const planned = structured(await handleWorkflowRpc(stack.deps, principal(), call("plan_knowledge_setup", { purpose: "Own purpose", mode: "hosted", scope_handles: [DOC_A] })));
    const planId = planned.data.plan_id as string;
    expect(await stack.approvals.describe(stack.session({ userId: OTHER_USER }), planId)).toMatchObject({ ok: false, status: 400, code: "PLAN_INVALID" });
    expect(await stack.approvals.describe(stack.session({ workspaceKey: "pilot-beta" }), planId)).toMatchObject({ ok: false, code: expect.stringMatching(/PLAN_INVALID|NOT_FOUND/) });
    for (const garbage of ["", "x".repeat(40), "tvwfl_plan_" + "A".repeat(80), 7, null, { a: 1 }, "x".repeat(5000)]) {
      expect(await stack.approvals.describe(stack.session(), garbage), String(garbage).slice(0, 20)).toMatchObject({ ok: false, status: 400 });
    }
    stack.advance(3600 * 1000 * 3);
    expect(await stack.approvals.describe(stack.session(), planId)).toMatchObject({ ok: false, status: 410, code: "PLAN_EXPIRED" });
  });

  it("a plan drafted in one workspace is no plan in another, even for the same person who belongs to both (review N10)", async () => {
    const { createApprovalService } = await import("./workflow-mcp-approval");
    const both = createApprovalService({ key: KEY, now: stack.now, policyEpoch: stack.policyEpoch, ledger: stack.durable.ledger, tombstones: stack.durable.tombstones, sources: everySource, audit: createMemoryAuditSink(), limiter: null, env: { TAVONEL_WORKFLOW_MCP_COHORT: `${WS},pilot-beta` } });
    const planned = structured(await handleWorkflowRpc(stack.deps, principal(), call("plan_knowledge_setup", { purpose: "Drafted in alpha", mode: "hosted", scope_handles: [DOC_A] })));
    expect(await both.describe(stack.session(), planned.data.plan_id)).toMatchObject({ ok: true });
    for (const answer of [await both.describe(stack.session({ workspaceKey: "pilot-beta" }), planned.data.plan_id)]) expect(answer).toMatchObject({ ok: false, status: 400, code: "PLAN_INVALID" });
    expect(await approvalRows()).toHaveLength(0);
  });

  it("only an owner or admin on a paid plan inside the cohort may even look", async () => {
    const planned = structured(await handleWorkflowRpc(stack.deps, principal(), call("plan_knowledge_setup", { purpose: "Own purpose", mode: "hosted", scope_handles: [DOC_A] })));
    const id = planned.data.plan_id;
    expect(await stack.approvals.describe(stack.session({ role: "member" }), id)).toMatchObject({ ok: false, status: 403 });
    expect(await stack.approvals.describe(stack.session({ role: "admin" }), id)).toMatchObject({ ok: true });
    expect(await stack.approvals.describe(stack.session({ accessSource: "trial" }), id)).toMatchObject({ ok: false, status: 402 });
    expect(await stack.approvals.describe(stack.session({ workspaceKey: "pilot-other" }), id)).toMatchObject({ ok: false, status: 404 });
  });
});

describe("the approval service: approving", () => {
  const plan = async (docs = [DOC_A, DOC_B]) => {
    const planned = structured(await handleWorkflowRpc(stack.deps, principal(), call("plan_knowledge_setup", { purpose: "Support wiki for the help desk", mode: "hosted", scope_handles: docs })));
    const described = await stack.approvals.describe(stack.session(), planned.data.plan_id);
    if (!described.ok) throw new Error(described.code);
    return { planId: planned.data.plan_id as string, view: described.view };
  };

  it("needs a CSRF token that is for this person, this workspace, this epoch and THIS plan", async () => {
    const a = await plan([DOC_A]);
    const b = await plan([DOC_B]);
    const session = await stack.approvals.session(stack.session());
    if (!session.ok) throw new Error("session");
    const tries: Array<[string, unknown, string?]> = [
      ["missing", undefined], ["empty", ""], ["garbage", "wfcsrf_" + "A".repeat(60)], ["another plan's", b.view.csrf], ["a session token", session.csrf], ["a number", 7],
      ["wrong prefix", a.view.csrf.replace("wfcsrf_", "wfapr_")], ["tampered", a.view.csrf.slice(0, -2) + (a.view.csrf.endsWith("AA") ? "BB" : "AA")],
    ];
    for (const [name, csrf] of tries) {
      expect(await stack.approvals.approve(stack.session(), { planId: a.planId, costCapUnits: 10, ttlSeconds: 900, csrf }), name).toMatchObject({ ok: false, status: 403, code: "CSRF_INVALID" });
    }
    expect(await stack.approvals.approve(stack.session({ userId: OTHER_USER }), { planId: a.planId, costCapUnits: 10, ttlSeconds: 900, csrf: a.view.csrf })).toMatchObject({ ok: false });
    expect(await stack.approvals.approve(stack.session({ authorizationRevision: 8 }), { planId: a.planId, costCapUnits: 10, ttlSeconds: 900, csrf: a.view.csrf })).toMatchObject({ ok: false, code: "CSRF_INVALID" });
    expect(await approvalRows()).toHaveLength(0);
    stack.advance(601_000);
    expect(await stack.approvals.approve(stack.session(), { planId: a.planId, costCapUnits: 10, ttlSeconds: 900, csrf: a.view.csrf })).toMatchObject({ ok: false, code: "CSRF_INVALID" });
    expect(await approvalRows()).toHaveLength(0);
  });

  it("bounds the cost cap to [quote, 5 x quote] integers and the lifetime to the three offered", async () => {
    const p = await plan();
    const base = { planId: p.planId, ttlSeconds: 900, csrf: p.view.csrf };
    const quote = p.view.quote.units;
    for (const cap of [quote - 1, 0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "40", null, undefined, quote * 5 + 1, 2 ** 60]) {
      const out = await stack.approvals.approve(stack.session(), { ...base, costCapUnits: cap });
      expect(out.ok, String(cap)).toBe(false);
      if (!out.ok) expect(["COST_CAP_BELOW_QUOTE", "COST_CAP_ABOVE_LIMIT"]).toContain(out.code);
    }
    for (const ttl of [0, 1, 299, 301, 7200, "900", null, Number.NaN, 86_400_000]) {
      expect(await stack.approvals.approve(stack.session(), { ...base, costCapUnits: quote, ttlSeconds: ttl }), String(ttl)).toMatchObject({ ok: false, code: "APPROVAL_TTL_INVALID" });
    }
    expect(await approvalRows()).toHaveLength(0);
    const edge = await stack.approvals.approve(stack.session(), { ...base, costCapUnits: quote * 5 });
    expect(edge).toMatchObject({ ok: true, costCapUnits: 100 });
  });

  it("binds actor, workspace, scope, cost and epoch from the session and the server's plan, never from anything the request carries (modelInput)", async () => {
    const p = await plan();
    const out = await stack.approvals.approve(stack.session(), {
      planId: p.planId, costCapUnits: 40, ttlSeconds: 900, csrf: p.view.csrf,
      modelInput: { actor: OTHER_USER, actorUserId: OTHER_USER, workspaceKey: "pilot-beta", costCapUnits: 1, policyEpoch: 99, documentIds: ["x"], quotedUnits: 1, granted: false, ttlMs: 1 },
    });
    expect(out).toMatchObject({ ok: true, costCapUnits: 40 });
    const [row] = await approvalRows();
    expect(row!.binding).toMatchObject({ actor: USER, workspaceKey: WS, costCapUnits: 40, quotedUnits: 20, policyEpoch: WORKSPACE_EPOCH, documentIds: [DOC_A, DOC_B].sort() });
    expect(JSON.stringify(row)).not.toContain(OTHER_USER);
  });

  it("writes the audit record BEFORE the approval exists, and issues nothing when it cannot", async () => {
    const p = await plan();
    const { createApprovalService } = await import("./workflow-mcp-approval");
    const failing = createApprovalService({ key: KEY, now: stack.now, policyEpoch: stack.policyEpoch, ledger: stack.durable.ledger, tombstones: stack.durable.tombstones, sources: everySource, env: { TAVONEL_WORKFLOW_MCP_COHORT: WS }, audit: { record: async () => { throw new Error("audit down"); } } });
    expect(await failing.approve(stack.session(), { planId: p.planId, costCapUnits: 20, ttlSeconds: 900, csrf: p.view.csrf })).toMatchObject({ ok: false, status: 503, code: "WORKFLOW_AUDIT_UNAVAILABLE" });
    const none = createApprovalService({ key: KEY, now: stack.now, policyEpoch: stack.policyEpoch, ledger: stack.durable.ledger, tombstones: stack.durable.tombstones, sources: everySource, env: { TAVONEL_WORKFLOW_MCP_COHORT: WS }, audit: null });
    expect(await none.approve(stack.session(), { planId: p.planId, costCapUnits: 20, ttlSeconds: 900, csrf: p.view.csrf })).toMatchObject({ ok: false, status: 503 });
    expect(await approvalRows()).toHaveLength(0);
    const events = stack.audit.rows.map((r) => r.event);
    expect(events).not.toContain("approval_issued");
  });

  it("records the approval in the audit trail, hashed and without the receipt", async () => {
    const p = await plan();
    const out = await stack.approvals.approve(stack.session(), { planId: p.planId, costCapUnits: 20, ttlSeconds: 900, csrf: p.view.csrf });
    if (!out.ok) throw new Error(out.code);
    expect(stack.audit.rows.filter((r) => r.event === "approval_issued").map((r) => r.phase)).toEqual(["attempt", "outcome"]);
    const text = JSON.stringify(stack.audit.rows);
    expect(text).not.toContain(out.approvalReceiptId);
    expect(text).not.toContain(out.approvalReceiptId.slice(6));
    expect(text).not.toContain(USER);
  });

  it("approving creates no job and spends nothing: it only makes a one-use permission", async () => {
    const p = await plan();
    await stack.approvals.approve(stack.session(), { planId: p.planId, costCapUnits: 20, ttlSeconds: 900, csrf: p.view.csrf });
    expect(stack.store.jobs.size).toBe(0);
    expect(stack.store.enqueueCalls).toBe(0);
    const { state } = await stack.audited();
    expect(state.entries).toEqual([]);
    expect(Object.values(state.approvals)[0]).toMatchObject({ state: "issued" });
  });

  it("deny stores no approval, audits the denial, and needs the same CSRF proof", async () => {
    const p = await plan();
    expect(await stack.approvals.deny(stack.session(), { planId: p.planId, csrf: "wfcsrf_x" })).toMatchObject({ ok: false, status: 403 });
    expect(await stack.approvals.deny(stack.session(), { planId: p.planId, csrf: p.view.csrf })).toEqual({ ok: true });
    expect(await approvalRows()).toHaveLength(0);
    expect(stack.audit.rows.map((r) => r.event)).toContain("approval_denied");
  });

  it("revoke: needs the session CSRF, only the approver's own receipt, and a malformed receipt reads as unknown", async () => {
    const p = await plan();
    const out = await stack.approvals.approve(stack.session(), { planId: p.planId, costCapUnits: 20, ttlSeconds: 900, csrf: p.view.csrf });
    if (!out.ok) throw new Error(out.code);
    const s = await stack.approvals.session(stack.session());
    if (!s.ok) throw new Error("session");
    expect(await stack.approvals.revoke(stack.session(), { receiptId: out.approvalReceiptId, csrf: p.view.csrf })).toMatchObject({ ok: false, code: "CSRF_INVALID" }); // a plan token is not a session token
    expect(await stack.approvals.revoke(stack.session(), { receiptId: out.approvalReceiptId, csrf: "" })).toMatchObject({ ok: false, code: "CSRF_INVALID" });
    for (const receipt of ["", "wfapr_short", "apv_" + "A".repeat(43), 5, null, "wfapr_" + "!".repeat(43), "wfapr_" + "A".repeat(43)]) {
      expect(await stack.approvals.revoke(stack.session(), { receiptId: receipt, csrf: s.csrf }), String(receipt)).toMatchObject({ ok: false, code: "APPROVAL_INVALID" });
    }
    const otherSession = await stack.approvals.session(stack.session({ userId: OTHER_USER }));
    if (!otherSession.ok) throw new Error("session");
    expect(await stack.approvals.revoke(stack.session({ userId: OTHER_USER }), { receiptId: out.approvalReceiptId, csrf: otherSession.csrf })).toMatchObject({ ok: false, code: "APPROVAL_INVALID" });
    // one person's session token is no token for another person, even in the same workspace and epoch
    expect(await stack.approvals.revoke(stack.session({ userId: OTHER_USER }), { receiptId: out.approvalReceiptId, csrf: s.csrf })).toMatchObject({ ok: false, code: "CSRF_INVALID" });
    expect(await stack.approvals.revoke(stack.session(), { receiptId: out.approvalReceiptId, csrf: s.csrf })).toEqual({ ok: true, alreadyUsed: false });
  });
});

describe("the approval service: rate limit and fail-closed", () => {
  it("the 21st action of a person in a minute is a 429 with Retry-After; a limiter that cannot answer is a 503", async () => {
    const limiter = createMemoryRateLimiter(stack.now);
    const { createApprovalService } = await import("./workflow-mcp-approval");
    const service = createApprovalService({ key: KEY, now: stack.now, policyEpoch: stack.policyEpoch, ledger: stack.durable.ledger, tombstones: stack.durable.tombstones, sources: everySource, audit: createMemoryAuditSink(), limiter, env: { TAVONEL_WORKFLOW_MCP_COHORT: WS } });
    const statuses: Array<number | true> = [];
    for (let i = 0; i < 22; i += 1) { const out = await service.session(stack.session()); statuses.push(out.ok ? true : out.status); }
    expect(statuses.slice(0, 20).every((s) => s === true)).toBe(true);
    expect(statuses.slice(20)).toEqual([429, 429]);
    const last = await service.session(stack.session());
    expect(last).toMatchObject({ ok: false, status: 429, retryAfterSeconds: expect.any(Number) });
    const broken = createApprovalService({ key: KEY, now: stack.now, policyEpoch: stack.policyEpoch, ledger: stack.durable.ledger, tombstones: stack.durable.tombstones, sources: everySource, audit: createMemoryAuditSink(), limiter: { consume: async () => { throw new Error("down"); } }, env: { TAVONEL_WORKFLOW_MCP_COHORT: WS } });
    expect(await broken.session(stack.session())).toMatchObject({ ok: false, status: 503 });
  });
});

describe("nothing a model sends can approve", () => {
  it("the MCP offers no tool that approves, and request_compile with a made-up receipt, extra fields or an authority field spends and creates nothing", async () => {
    const tools = (await handleWorkflowRpc(stack.deps, principal(), { jsonrpc: "2.0", id: 1, method: "tools/list" })).body as any;
    const names: string[] = tools.result.tools.map((t: any) => t.name);
    expect(names.some((n) => /approv|grant|consent|bind/i.test(n))).toBe(false);
    const planned = structured(await handleWorkflowRpc(stack.deps, principal(), call("plan_knowledge_setup", { purpose: "Own purpose", mode: "hosted", scope_handles: [DOC_A] })));
    const base = { plan_digest: planned.data.plan_digest, quote_id: "wfq_" + "a".repeat(24), approval_receipt_id: "wfapr_" + "A".repeat(43), idempotency_key: "idem-key-0001" };
    const attempts: Array<Record<string, unknown>> = [
      base, { ...base, approved: true }, { ...base, cost_cap_units: 9999 }, { ...base, approval: { granted: true } }, { ...base, workspace_key: "pilot-beta", user_id: OTHER_USER },
      { ...base, policy_epoch: 7 }, { ...base, actor: OTHER_USER },
    ];
    for (const attempt of attempts) {
      const out = structured(await handleWorkflowRpc(stack.deps, principal(), call("request_compile", attempt)));
      expect(["refused", "unavailable", "conflict"], JSON.stringify(Object.keys(attempt))).toContain(out.state);
      expect(out.state).not.toBe("accepted");
    }
    expect(stack.store.enqueueCalls).toBe(0);
    expect(await approvalRows()).toHaveLength(0);
    expect((await stack.audited()).state.entries).toEqual([]);
  });
});

/* ------------------------------------------------------------------ the HTTP route */

describe("POST /api/approvals/workflow", () => {
  let store: FakeStore;
  let clock: number;
  let role: "owner" | "admin" | "member";
  let source: string;
  let audit: ReturnType<typeof createMemoryAuditSink>;
  let logged: string[];

  const install = (over: { audit?: any } = {}) => {
    setWorkflowMcpRuntimeForTests(buildWorkflowMcpRuntime({
      key: KEY, rpc: { ...sqlRpc(db), ...auditRateRpc(db) }, now: () => clock, env: { TAVONEL_WORKFLOW_MCP_COHORT: process.env.TAVONEL_WORKFLOW_MCP_COHORT },
      identity: {
        session: async (request: Request) => request.headers.get("authorization")
          ? { ok: true, principal: { userId: USER, workspaceKey: WS, workspaceRole: role, authorizationRevision: 7, accessSource: source } }
          : { ok: false, code: "AUTH_REQUIRED", status: 401 },
        product: async () => ({ ok: true, source }),
        directory: { current: async () => ({ ok: true, active: true, role, authorizationRevision: 7 }) },
      },
      jobs: storeBackedJobPort(store), store: store.port(new Crasher()), connectorViewerEnabled: () => false, policyEpoch: makeEpochSource({ [WS]: WORKSPACE_EPOCH }).reader,
      audit: over.audit ?? audit, limiter: createMemoryRateLimiter(() => clock), sources: everySource,
    }));
  };
  beforeEach(() => {
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "true");
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_COHORT", WS);
    store = new FakeStore(); clock = Date.parse("2026-11-30T00:00:00.000Z"); role = "owner"; source = "paid"; audit = createMemoryAuditSink(); logged = [];
    for (const channel of ["log", "info", "error", "warn"] as const) vi.spyOn(console, channel).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
    install();
  });
  afterEach(() => { vi.unstubAllEnvs(); setWorkflowMcpRuntimeForTests(null); vi.restoreAllMocks(); });

  const host = { host: "tavonel.test", "x-forwarded-proto": "https" };
  const send = (body: unknown, headers: Record<string, string | null> = {}) => approvalRoute.POST(new Request(`${ORIGIN}/api/approvals/workflow`, {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: Object.fromEntries(Object.entries({ "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin", authorization: "Bearer supabase-session", ...host, ...headers }).filter(([, v]) => v !== null)) as Record<string, string>,
  }));
  const planViaMcp = async () => {
    const runtime = (globalThis as any)[Symbol.for("tavonel.workflow-mcp.test-runtime")];
    const out = structured(await handleWorkflowRpc(runtime.tools, principal(), call("plan_knowledge_setup", { purpose: "Support wiki for the help desk", mode: "hosted", scope_handles: [DOC_A, DOC_B] })));
    return { planId: out.data.plan_id as string, planDigest: out.data.plan_digest as string };
  };

  it("is a bare 404 for every method with the flag off, and 405 for everything but POST with it on (a GET approves and shows nothing)", async () => {
    const { planId } = await planViaMcp();
    for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const handler = (approvalRoute as any)[method];
      const on = await handler(new Request(`${ORIGIN}/api/approvals/workflow?action=approve&planId=${planId}&costCapUnits=20`, { method: method === "HEAD" ? "GET" : method }));
      expect(on.status, method).toBe(405);
      expect(on.headers.get("allow"), method).toBe("POST");
      expect(on.headers.get("access-control-allow-origin"), method).toBeNull();
    }
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "1");
    for (const method of ["GET", "POST", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const response = await (approvalRoute as any)[method](new Request(`${ORIGIN}/x`, { method: method === "HEAD" ? "GET" : method, ...(method === "POST" ? { body: "{}" } : {}) }));
      expect(response.status, method).toBe(404);
      expect(await response.text()).toBe("");
    }
  });

  it("describe -> approve -> the receipt works at the MCP; every response is no-store, framing-denied and carries no referrer", async () => {
    const { planId, planDigest } = await planViaMcp();
    const described = await send({ action: "describe", planId });
    expect(described.status).toBe(200);
    expect(described.headers.get("cache-control")).toBe("no-store");
    expect(described.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    expect(described.headers.get("x-frame-options")).toBe("DENY");
    expect(described.headers.get("referrer-policy")).toBe("no-referrer");
    const { view } = await described.json() as any;
    expect(view.quote.units).toBe(20);
    const approved = await send({ action: "approve", planId, costCapUnits: 30, ttlSeconds: 900, csrf: view.csrf });
    expect(approved.status).toBe(200);
    const issued = await approved.json() as any;
    expect(issued).toMatchObject({ code: "APPROVAL_ISSUED", costCapUnits: 30, planDigest });
    expect(issued.approvalReceiptId).toMatch(/^wfapr_/);
    // The receipt now opens exactly one request_compile at the MCP, through the real route and a real workflow token.
    const bearer = "tvwfl_at_" + sealClaims("workflow-access", {
      v: 1, aud: `${ORIGIN}/api/mcp-workflow`, iat: Math.floor(clock / 1000), exp: Math.floor(clock / 1000) + 900, jti: "jti-http", cj: "cj-http", u: USER, w: WS, a: 7, s: ["compile:request", "job:read", "workflow:plan"], c: "c",
    }, KEY);
    const compile = await mcpRoute.POST(new Request(`${ORIGIN}/api/mcp-workflow`, {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${bearer}`, ...host },
      body: JSON.stringify(call("request_compile", { plan_digest: planDigest, quote_id: issued.quoteId, approval_receipt_id: issued.approvalReceiptId, idempotency_key: "idem-key-http-1" })),
    }));
    const body = await compile.json() as any;
    expect(body.result.structuredContent).toMatchObject({ state: "accepted", code: "COMPILE_ACCEPTED" });
    expect(store.jobs.size).toBe(1);
    const text = logged.join("\n");
    for (const secret of [issued.approvalReceiptId, issued.approvalReceiptId.slice(6), planId, view.csrf, "supabase-session", bearer]) expect(text).not.toContain(secret);
  });

  it("refuses a request that did not come from this origin's own page: no Origin, a foreign Origin, a cross-site or same-site Sec-Fetch-Site", async () => {
    const { planId } = await planViaMcp();
    for (const headers of [{ origin: null }, { origin: "https://evil.example" }, { origin: "null" }, { origin: ORIGIN + ".evil.example" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "none" }]) {
      const response = await send({ action: "describe", planId }, headers as any);
      expect(response.status, JSON.stringify(headers)).toBe(403);
      expect(await response.json()).toMatchObject({ code: "APPROVAL_ORIGIN_REFUSED" });
    }
    expect((await send({ action: "describe", planId }, { "sec-fetch-site": null })).status).toBe(200); // a client that sends no fetch metadata but the right Origin
  });

  it("is JSON only and bounded: a form post, text, a big body, a non-object and broken JSON never reach the service", async () => {
    expect((await send("action=approve", { "content-type": "application/x-www-form-urlencoded" })).status).toBe(415);
    expect((await send("{}", { "content-type": "text/plain" })).status).toBe(415);
    expect((await send("{}", { "content-type": null })).status).toBe(415);
    expect((await send({ action: "describe", pad: "x".repeat(9000) })).status).toBe(413);
    for (const body of ["[]", "7", "null", "{", "\"x\""]) expect((await send(body)).status, body).toBe(400);
    expect((await send({ action: "launch" })).status).toBe(400);
    expect((await send({})).status).toBe(400);
  });

  it("needs a session, an owner or admin, a paid plan, and the CSRF token", async () => {
    const { planId } = await planViaMcp();
    expect((await send({ action: "describe", planId }, { authorization: null })).status).toBe(401);
    role = "member";
    expect((await send({ action: "describe", planId })).status).toBe(403);
    role = "admin"; source = "trial";
    expect((await send({ action: "describe", planId })).status).toBe(402);
    source = "paid"; role = "owner";
    const noCsrf = await send({ action: "approve", planId, costCapUnits: 20, ttlSeconds: 900 });
    expect(noCsrf.status).toBe(403);
    expect(await noCsrf.json()).toEqual({ code: "CSRF_INVALID" });
    expect(Object.values((await (async () => { const s = await sqlSnap(); return s.approvals; })())).length).toBe(0);
  });

  it("ignores every field it does not name: a body that tries to set the actor, workspace, scope, cost or epoch changes nothing", async () => {
    const { planId } = await planViaMcp();
    const { view } = await (await send({ action: "describe", planId })).json() as any;
    const out = await send({
      action: "approve", planId, costCapUnits: 40, ttlSeconds: 900, csrf: view.csrf,
      actor: OTHER_USER, userId: OTHER_USER, workspaceKey: "pilot-beta", scopes: ["job:cancel"], policyEpoch: 99, quotedUnits: 1, modelInput: { costCapUnits: 1, actor: OTHER_USER }, documentIds: ["x"],
    });
    expect(out.status).toBe(200);
    const [row] = Object.values((await sqlSnap()).approvals) as any[];
    expect(row.binding).toMatchObject({ actor: USER, workspaceKey: WS, costCapUnits: 40, quotedUnits: 20, policyEpoch: WORKSPACE_EPOCH });
  });

  it("fails closed: the audit sink down means no approval; no runtime means 503", async () => {
    const { planId } = await planViaMcp();
    const { view } = await (await send({ action: "describe", planId })).json() as any;
    install({ audit: { record: async () => { throw new Error("down"); } } });
    const refused = await send({ action: "approve", planId, costCapUnits: 20, ttlSeconds: 900, csrf: view.csrf });
    expect(refused.status).toBe(503);
    expect(Object.values((await sqlSnap()).approvals)).toHaveLength(0);
    setWorkflowMcpRuntimeForTests({ unavailable: "WORKFLOW_STATE_STORE_NOT_CONFIGURED" });
    expect((await send({ action: "describe", planId })).status).toBe(503);
  });

  async function sqlSnap() { return (await import("./compile-job-ledger-sql-testkit")).sqlSnapshot(db); }
});

/* ------------------------------------------------------------------ the pages */

const read = (path: string) => readFileSync(resolve(import.meta.dirname, "..", path), "utf8");

describe("the approval and connection pages", () => {
  const pages = ["app/approvals/workflow/page.tsx", "app/approvals/connect/page.tsx"];

  it.each(pages)("%s keeps nothing in storage or cookies, never puts a secret in a URL, and talks to the server by POST only", (path) => {
    const source = read(path);
    for (const forbidden of [/localStorage/, /sessionStorage/, /document\.cookie/, /indexedDB/, /console\./, /method:\s*["']GET["']/, /\.searchParams\.set\(\s*["'](?:token|code|receipt|plan|access_token)/, /\?(?:token|code|receipt|plan)=/, /href=\{`[^`]*(?:token|receipt|csrf)/]) {
      expect(source, String(forbidden)).not.toMatch(forbidden);
    }
    expect(source).toMatch(/method:\s*"POST"/);
    expect(source).toMatch(/credentials:\s*"omit"/);
    expect(source).toMatch(/cache:\s*"no-store"/);
    expect(source).toMatch(/referrerPolicy:\s*"no-referrer"/);
  });

  it("the approval page reads the plan from the fragment only, removes it from the address bar, and has no action that fires on load", () => {
    const source = read("app/approvals/workflow/page.tsx");
    expect(source).toMatch(/window\.location\.hash/);
    expect(source).not.toMatch(/location\.search/);
    expect(source).toMatch(/history\.replaceState/);
    // approve and deny are reached only from a click
    expect(source.match(/decide\("approve"/g)?.length).toBe(1);
    expect(source).toMatch(/onClick=\{\(\) => void decide\("approve"/);
    expect(source).not.toMatch(/useEffect\([^)]*decide\(/s);
  });

  it("the connection page navigates only to a redirect the server returned, only after a click, and never approves by itself", () => {
    const source = read("app/approvals/connect/page.tsx");
    expect(source).toContain("fetch(WORKFLOW_AUTHORIZE_PATH,");
    expect(read("lib/workflow-mcp-paths.ts")).toContain("/api/mcp-workflow/oauth/authorize");
    expect(source).toMatch(/window\.location\.replace\(redirectTo\)/);
    expect(source).toMatch(/onClick=\{\(\) => void submit\("allow"/);
    expect(source).not.toMatch(/useEffect\([^)]*submit\(/s);
    expect(source).toMatch(/useState\(false\)/); // the effect scopes are unticked by default
  });

  it("the layout is a 404 unless the flag is exactly true, and the pages are noindex, no-referrer", () => {
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "1");
    expect(() => ApprovalsLayout({ children: null })).toThrow();
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "true");
    expect(ApprovalsLayout({ children: "child" })).toBe("child");
    vi.unstubAllEnvs();
    expect(layoutMetadata.robots).toEqual({ index: false, follow: false });
    expect(layoutMetadata.referrer).toBe("no-referrer");
  });

  it("frame-ancestors 'none' and X-Frame-Options DENY apply to every path, /approvals included (the global header rule)", () => {
    const config = read("next.config.mjs");
    expect(config).toContain(`"frame-ancestors 'none'"`);
    expect(config).toContain(`{ key: "X-Frame-Options", value: "DENY" }`);
    expect(config).toMatch(/\{\s*source:\s*"\/\(\.\*\)",\s*headers:\s*securityHeaders\s*\}/);
  });
});
