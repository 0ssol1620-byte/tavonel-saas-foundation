import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECT_CONSENT_TEXT_VERSION } from "./connect/consent";
import { makeFakeIngestStore, type FakeIngestStore } from "./ingest-plans-fake-store";
import { mintBridgeToken } from "./source-grants";

/*
  WO-CN-05 / WO-CN-06: the thirteen routes, from the request in to the answer out. The session door and the product check are replaced
  (they have their own suites); everything else -- flags, cohort, role, body shape, the credential, the store -- is the real code against
  an in-memory store. What each route must never do is asserted as often as what it does: answer with the flags off, accept a foreign
  credential, echo a secret into a log, or reveal another workspace's plan.
*/

const WS = "pilot-1234567890abcdef";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const GRANT = "29d42924-a3cc-4a09-b92d-9c86b58901a1";
const PLAN = "49999999-a3cc-4a09-b92d-9c86b58901a1";

const requireFoundationSession = vi.hoisted(() => vi.fn<(request: Request, plan?: string) => Promise<unknown>>());
const authorizeFoundationProduct = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<unknown>>());
const requireFoundationRevokeSession = vi.hoisted(() => vi.fn<(request: Request) => Promise<unknown>>());
vi.mock("@/lib/developer-auth", async () => ({ ...(await vi.importActual<object>("@/lib/developer-auth")), requireFoundationSession, requireFoundationRevokeSession }));
vi.mock("@/lib/billing-product-access", async () => ({ ...(await vi.importActual<object>("@/lib/billing-product-access")), authorizeFoundationProduct }));

const session = (over: Record<string, unknown> = {}) => ({
  ok: true, principal: { kind: "session", workspaceKey: WS, userId: USER, scopes: [], accessSource: "paid", authorizationRevision: 1, workspaceRole: "owner", ...over },
});
const live = (over: Record<string, unknown> = {}) => ({
  ok: true, credentialId: GRANT, grantId: GRANT, workspaceKey: WS, userId: USER, authorizationRevision: 1, deviceLabel: "Work laptop",
  actions: ["list_metadata", "upload_for_processing"], routePolicy: "cloud_allowed", shareWithAgent: "aggregates", autoApprovePlans: false,
  validUntil: "2026-12-20T12:00:00+00:00", maxFiles: 100, maxTotalBytes: 10 ** 9, maxCredits: 1000, maxCreditsPerPlan: 500, usedFiles: 0, usedTotalBytes: 0, usedCredits: 0, ...over,
});

let fake: FakeIngestStore;
let credentialAnswer: unknown;
let rpcAnswers: Record<string, unknown>;
let logged: string[];
const { token } = mintBridgeToken();

function jsonRequest(url: string, method: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://tavonel.test${url}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
}
const bridge = (url: string, method: string, body?: unknown) => jsonRequest(url, method, body, { authorization: `Bearer ${token}` });
const person = (url: string, method: string, body?: unknown) => jsonRequest(url, method, body, { authorization: "Bearer session-jwt" });

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://routes-test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = `sb_secret_${"x".repeat(40)}`;
  vi.stubEnv("TAVONEL_CONNECT_BRIDGE_ENABLED", "true");
  vi.stubEnv("TAVONEL_CONNECT_PLAN_ENABLED", "true");
  vi.stubEnv("TAVONEL_CONNECT_COHORT", WS);
  requireFoundationSession.mockReset().mockResolvedValue(session());
  requireFoundationRevokeSession.mockReset().mockResolvedValue(session());
  authorizeFoundationProduct.mockReset().mockResolvedValue({ ok: true });
  fake = makeFakeIngestStore({ workspaceKey: WS, grantId: GRANT, userId: USER });
  credentialAnswer = live();
  rpcAnswers = {};
  logged = [];
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const name = String(input).split("/rest/v1/rpc/")[1] ?? String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (name === "authenticate_foundation_bridge_credential") return Response.json(credentialAnswer);
    if (name in rpcAnswers) {
      const answer = rpcAnswers[name];
      return typeof answer === "string" ? Response.json({ code: "P0001", message: answer }, { status: 400 }) : Response.json(answer);
    }
    return fake.answer(name, body);
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

const plan = (over: Record<string, unknown> = {}) => ({
  clientKey: "client-key-0001", localEngineInstalled: true,
  items: [{ itemId: "a1", mime: "text/markdown", bytes: 100, claimedPages: null, claimedBasis: null, route: "local_native", skipReason: null, folderOrder: 0 }], ...over,
});

describe("with the flags off, every route is the answer a missing route gives", () => {
  const cases: Array<[string, string, string, () => Promise<Response>]> = [];
  const add = (label: string, file: string, call: (handler: Record<string, (request: Request, ctx?: unknown) => Promise<Response>>) => Promise<Response>) =>
    cases.push([label, file, "", async () => call(await import(/* @vite-ignore */ file))]);
  const ctx = { params: Promise.resolve({ id: PLAN }) };
  add("device start", "../app/api/v1/ingest/device/start/route", (h) => h.POST!(jsonRequest("/api/v1/ingest/device/start", "POST", { deviceLabel: "x" })));
  add("device poll", "../app/api/v1/ingest/device/poll/route", (h) => h.POST!(jsonRequest("/api/v1/ingest/device/poll", "POST", { deviceCode: "A".repeat(43) })));
  add("device approve", "../app/api/v1/ingest/device/approve/route", (h) => h.POST!(person("/api/v1/ingest/device/approve", "POST", {})));
  add("plans create", "../app/api/v1/ingest/plans/route", (h) => h.POST!(bridge("/api/v1/ingest/plans", "POST", plan())));
  add("plans read", "../app/api/v1/ingest/plans/[id]/route", (h) => h.GET!(bridge(`/api/v1/ingest/plans/${PLAN}`, "GET"), ctx));
  add("quote", "../app/api/v1/ingest/quote/route", (h) => h.POST!(bridge("/api/v1/ingest/quote", "POST", { planId: PLAN })));
  add("session list", "../app/api/ingest-plans/route", (h) => h.GET!(person("/api/ingest-plans", "GET")));
  add("session read", "../app/api/ingest-plans/[id]/route", (h) => h.GET!(person(`/api/ingest-plans/${PLAN}`, "GET"), ctx));
  add("session quote", "../app/api/ingest-plans/[id]/quote/route", (h) => h.POST!(person(`/api/ingest-plans/${PLAN}/quote`, "POST", {}), ctx));
  add("session approve", "../app/api/ingest-plans/[id]/approve/route", (h) => h.POST!(person(`/api/ingest-plans/${PLAN}/approve`, "POST", {}), ctx));

  for (const [label, , , run] of cases) {
    it(`${label}: bridge flag off is 404 and nothing is read`, async () => {
      vi.stubEnv("TAVONEL_CONNECT_BRIDGE_ENABLED", "");
      const response = await run();
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: "NOT_FOUND" });
      expect(fake.rpcs).toEqual([]);
      expect(requireFoundationSession).not.toHaveBeenCalled();
    });
  }
  for (const [label, , , run] of cases.filter(([l]) => !l.startsWith("device"))) {
    it(`${label}: plan flag off is 404 although the bridge flag is on`, async () => {
      vi.stubEnv("TAVONEL_CONNECT_PLAN_ENABLED", "");
      expect((await run()).status).toBe(404);
      expect(fake.rpcs).toEqual([]);
    });
  }
  it("the answer with the flags off is byte-identical to a path that does not exist", async () => {
    vi.stubEnv("TAVONEL_CONNECT_BRIDGE_ENABLED", "");
    const a = await (await cases[0]![3]()).text();
    const b = await (await cases[6]![3]()).text();
    expect(a).toBe(b);
  });
});

describe("device login", () => {
  it("start answers a device code and a user code once, no-store, 201", async () => {
    rpcAnswers.start_foundation_device_login = { loginId: GRANT, expiresAt: "2026-12-06T12:10:00+00:00" };
    const { POST } = await import("../app/api/v1/ingest/device/start/route");
    const response = await POST(jsonRequest("/api/v1/ingest/device/start", "POST", { deviceLabel: "Work laptop" }));
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ code: "DEVICE_LOGIN_STARTED", verificationPath: "/connect/device", intervalSeconds: 5 });
    expect(body.deviceCode).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(logged.join("\n")).not.toContain(body.deviceCode);
  });

  it("start refuses extra keys, a bad label and a store with too many waiting codes", async () => {
    const { POST } = await import("../app/api/v1/ingest/device/start/route");
    expect((await POST(jsonRequest("/api/v1/ingest/device/start", "POST", { deviceLabel: "x", extra: 1 }))).status).toBe(400);
    expect((await POST(jsonRequest("/api/v1/ingest/device/start", "POST", { deviceLabel: "" }))).status).toBe(400);
    expect((await POST(jsonRequest("/api/v1/ingest/device/start", "POST", []))).status).toBe(400);
    rpcAnswers.start_foundation_device_login = "device_login_busy";
    expect((await POST(jsonRequest("/api/v1/ingest/device/start", "POST", { deviceLabel: "x" }))).status).toBe(429);
  });

  it("poll: pending is 200, an approved login returns the credential once and never logs it", async () => {
    const { POST } = await import("../app/api/v1/ingest/device/poll/route");
    const code = "A".repeat(43);
    rpcAnswers.poll_foundation_device_login = { status: "pending" };
    const pending = await POST(jsonRequest("/api/v1/ingest/device/poll", "POST", { deviceCode: code }));
    expect(pending.status).toBe(200);
    expect(await pending.json()).toMatchObject({ code: "DEVICE_LOGIN_PENDING", status: "pending" });
    rpcAnswers.poll_foundation_device_login = {
      status: "approved", grantId: GRANT, credentialId: GRANT, expiresAt: "2026-12-06T13:00:00+00:00", validUntil: "2026-12-20T12:00:00+00:00", actions: ["list_metadata"],
      routePolicy: "local_only", shareWithAgent: "aggregates", maxFiles: 1, maxTotalBytes: 1, maxCredits: 0, maxCreditsPerPlan: 0,
    };
    const approved = await POST(jsonRequest("/api/v1/ingest/device/poll", "POST", { deviceCode: code }));
    expect(approved.status).toBe(200);
    expect(approved.headers.get("cache-control")).toContain("no-store");
    const body = await approved.json();
    expect(body.code).toBe("DEVICE_LOGIN_APPROVED");
    expect(body.token).toMatch(/^tvnl_brg_/);
    expect(logged.join("\n")).not.toContain(body.token);
    rpcAnswers.poll_foundation_device_login = "device_code_used";
    expect((await POST(jsonRequest("/api/v1/ingest/device/poll", "POST", { deviceCode: code }))).status).toBe(409);
    expect((await POST(jsonRequest("/api/v1/ingest/device/poll", "POST", { deviceCode: "short" }))).status).toBe(400);
    expect((await POST(jsonRequest("/api/v1/ingest/device/poll", "POST", { deviceCode: code, more: 1 }))).status).toBe(400);
  });

  it("approve: only a session, only an owner or administrator, only in the cohort", async () => {
    const { POST } = await import("../app/api/v1/ingest/device/approve/route");
    const body = { userCode: "BCDF-GHJK", decision: "deny" };
    rpcAnswers.approve_foundation_device_login = { status: "denied" };
    requireFoundationSession.mockResolvedValue({ ok: false, code: "AUTH_REQUIRED", status: 401 });
    expect((await POST(person("/api/v1/ingest/device/approve", "POST", body))).status).toBe(401);
    requireFoundationSession.mockResolvedValue(session({ kind: "api_key" }));
    expect((await POST(person("/api/v1/ingest/device/approve", "POST", body))).status).toBe(404);
    requireFoundationSession.mockResolvedValue(session({ workspaceRole: "member" }));
    expect((await POST(person("/api/v1/ingest/device/approve", "POST", body))).status).toBe(403);
    requireFoundationSession.mockResolvedValue(session({ workspaceKey: "pilot-other" }));
    expect((await POST(person("/api/v1/ingest/device/approve", "POST", body))).status).toBe(404);
    requireFoundationSession.mockResolvedValue(session());
    const denied = await POST(person("/api/v1/ingest/device/approve", "POST", body));
    expect(denied.status).toBe(200);
    expect(await denied.json()).toEqual({ code: "DEVICE_LOGIN_DENIED_BY_PERSON" });
  });

  it("approve: an unknown key, an unreadable envelope and a free evaluation that asks to send files are refused", async () => {
    const { POST } = await import("../app/api/v1/ingest/device/approve/route");
    expect((await POST(person("/api/v1/ingest/device/approve", "POST", { userCode: "BCDF-GHJK", decision: "allow", workspaceKey: "pilot-other" }))).status).toBe(400);
    expect((await POST(person("/api/v1/ingest/device/approve", "POST", { userCode: "BCDF-GHJK", decision: "allow" }))).status).toBe(400);
    requireFoundationSession.mockResolvedValue(session({ accessSource: "trial" }));
    const envelope = {
      userCode: "BCDF-GHJK", decision: "allow", actions: ["list_metadata", "upload_for_processing"], roots: ["r1"], excludeProfiles: [], maxFiles: 10, maxTotalBytes: 100,
      maxCredits: 10, maxCreditsPerPlan: 10, validUntil: new Date(Date.now() + 5 * 86_400_000).toISOString(), routePolicy: "cloud_allowed", shareWithAgent: "aggregates",
      autoApprovePlans: false, consentTextVersion: CONNECT_CONSENT_TEXT_VERSION,
    };
    const trial = await POST(person("/api/v1/ingest/device/approve", "POST", envelope));
    expect(trial.status).toBe(402);
    expect(await trial.json()).toMatchObject({ code: "TRIAL_LOCAL_ONLY" });
    expect(fake.rpcs.some((r) => r.name === "approve_foundation_device_login")).toBe(false);
  });

  it("approve: an allowed login is 201 with the grant id and no credential", async () => {
    const { POST } = await import("../app/api/v1/ingest/device/approve/route");
    rpcAnswers.approve_foundation_device_login = { status: "approved", grantId: GRANT, validUntil: "2026-12-11T12:00:00+00:00" };
    const envelope = {
      userCode: "BCDF-GHJK", decision: "allow", actions: ["list_metadata", "upload_for_processing"], roots: ["r1"], excludeProfiles: [], maxFiles: 10, maxTotalBytes: 100,
      maxCredits: 10, maxCreditsPerPlan: 10, validUntil: new Date(Date.now() + 5 * 86_400_000).toISOString(), routePolicy: "cloud_allowed", shareWithAgent: "aggregates",
      autoApprovePlans: false, consentTextVersion: CONNECT_CONSENT_TEXT_VERSION,
    };
    const response = await POST(person("/api/v1/ingest/device/approve", "POST", envelope));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ code: "DEVICE_LOGIN_ALLOWED", grantId: GRANT, validUntil: "2026-12-11T12:00:00+00:00" });
  });
});

describe("device approve: the person's choices are required and exact (review r1 f)", () => {
  const envelope = (over: Record<string, unknown> = {}) => ({
    userCode: "BCDF-GHJK", decision: "allow", actions: ["list_metadata", "upload_for_processing"], roots: ["r1"], excludeProfiles: [], maxFiles: 10, maxTotalBytes: 100,
    maxCredits: 10, maxCreditsPerPlan: 10, validUntil: new Date(Date.now() + 5 * 86_400_000).toISOString(), routePolicy: "cloud_allowed", shareWithAgent: "aggregates",
    autoApprovePlans: false, consentTextVersion: CONNECT_CONSENT_TEXT_VERSION, ...over,
  });
  const approveCalls = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input).includes("approve_foundation_device_login")).length;

  it("refuses a missing or unknown route policy, a missing share level and a consent text of another release, before the store is asked", async () => {
    const { POST } = await import("../app/api/v1/ingest/device/approve/route");
    rpcAnswers.approve_foundation_device_login = { status: "approved", grantId: GRANT, validUntil: "2026-12-11T12:00:00+00:00" };
    const refused: Array<[string, Record<string, unknown>]> = [
      ["no route policy", { routePolicy: undefined }], ["a null route policy", { routePolicy: null }], ["an unknown route policy", { routePolicy: "ask_each_time" }],
      ["no share level", { shareWithAgent: undefined }], ["an unknown share level", { shareWithAgent: "everything" }],
      ["no consent text", { consentTextVersion: undefined }], ["a consent text of another release", { consentTextVersion: `${CONNECT_CONSENT_TEXT_VERSION}-other` }],
      ["the first release's text", { consentTextVersion: "connect-consent-v1" }],
      ["a plan that approves itself", { autoApprovePlans: true }],
    ];
    for (const [name, over] of refused) {
      const response = await POST(person("/api/v1/ingest/device/approve", "POST", envelope(over)));
      expect(response.status, name).toBe(400);
      expect(await response.json(), name).toMatchObject({ code: "INPUT_INVALID" });
    }
    expect(approveCalls()).toBe(0);
    expect((await POST(person("/api/v1/ingest/device/approve", "POST", envelope()))).status).toBe(201);
    expect(approveCalls()).toBe(1);
  });
});

describe("the poll and start routes bound one address (review r1 b)", () => {
  const code = "A".repeat(43);
  const pollFrom = (address: string) => jsonRequest("/api/v1/ingest/device/poll", "POST", { deviceCode: code }, { "x-forwarded-for": address });

  it("poll: the 31st request of a minute from one address is 429 with a retry hint, and another address is unaffected", async () => {
    const { POST } = await import("../app/api/v1/ingest/device/poll/route");
    rpcAnswers.poll_foundation_device_login = { status: "pending" };
    for (let i = 0; i < 30; i += 1) expect((await POST(pollFrom("203.0.113.7"))).status, String(i)).toBe(200);
    const limited = await POST(pollFrom("203.0.113.7"));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("5");
    expect(await limited.json()).toMatchObject({ code: "RATE_LIMITED" });
    expect((await POST(pollFrom("203.0.113.8"))).status).toBe(200);
    // The refused request never reached the store: the bound sits in front of it.
    const polls = vi.mocked(fetch).mock.calls.filter(([input]) => String(input).includes("poll_foundation_device_login")).length;
    expect(polls).toBe(31); // the thirty allowed ones and the other address; the refused one is not among them
  });

  it("the limiter's key is a hash: no address is kept, and a request with no address shares one bucket", async () => {
    const { hashedClientKey, clientKey } = await import("@/lib/connect/connect-http");
    const key = hashedClientKey(pollFrom("203.0.113.9"));
    expect(key).toMatch(/^[a-f0-9]{32}$/);
    expect(key).not.toContain("203");
    expect(clientKey(jsonRequest("/x", "POST", {}))).toBe("unknown");
    expect(hashedClientKey(jsonRequest("/x", "POST", {}))).toBe(hashedClientKey(jsonRequest("/y", "POST", {})));
  });

  it("the limiter fails closed: a table full of live windows refuses a new key instead of being cleared, and expired windows make room", async () => {
    const { makeKeyLimiter } = await import("@/lib/connect/connect-http");
    const allow = makeKeyLimiter(2, 1_000, 3);
    const t = 10_000;
    expect([allow("a", t), allow("b", t), allow("c", t)]).toEqual([true, true, true]);
    expect(allow("d", t + 10)).toBe(false);
    expect(allow("a", t + 20)).toBe(true);
    expect(allow("a", t + 30)).toBe(false);
    expect(allow("d", t + 1_500)).toBe(true);
  });
});

describe("the Bridge's plan routes", () => {
  it("no bearer is 401, a live key is refused by name, a revoked credential is 401 at the very next call", async () => {
    const { POST } = await import("../app/api/v1/ingest/plans/route");
    expect((await POST(jsonRequest("/api/v1/ingest/plans", "POST", plan()))).status).toBe(401);
    const foreign = await POST(jsonRequest("/api/v1/ingest/plans", "POST", plan(), { authorization: `Bearer tvnl_live_abcdefghijkl_${"a".repeat(43)}` }));
    expect(foreign.status).toBe(401);
    expect(await foreign.json()).toMatchObject({ code: "API_KEY_AUDIENCE_INVALID" });
    credentialAnswer = { ok: false, reason: "revoked" };
    const revoked = await POST(bridge("/api/v1/ingest/plans", "POST", plan()));
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toMatchObject({ code: "GRANT_REVOKED" });
  });

  it("creates a plan, answers the same plan on a replay, and refuses a body that carries consent, a name or another workspace", async () => {
    const { POST } = await import("../app/api/v1/ingest/plans/route");
    const created = await POST(bridge("/api/v1/ingest/plans", "POST", plan()));
    expect(created.status).toBe(201);
    const first = await created.json();
    expect(first).toMatchObject({ code: "PLAN_CREATED", state: "draft" });
    const again = await POST(bridge("/api/v1/ingest/plans", "POST", plan()));
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ code: "PLAN_EXISTS", planId: first.planId });
    for (const extra of [{ consents: {} }, { workspaceKey: "pilot-other" }, { grantId: GRANT }, { name: "x" }]) {
      expect((await POST(bridge("/api/v1/ingest/plans", "POST", { ...plan(), ...extra }))).status, JSON.stringify(Object.keys(extra))).toBe(400);
    }
    expect(fake.rpcs.filter((r) => r.name === "create_foundation_ingest_plan").every((r) => r.body.p_workspace_key === WS && r.body.p_grant_id === GRANT)).toBe(true);
  });

  it("a plan with cloud items needs an active product; one with only local items does not", async () => {
    const { POST } = await import("../app/api/v1/ingest/plans/route");
    authorizeFoundationProduct.mockResolvedValue({ ok: false, code: "PRODUCT_ACCESS_REQUIRED", status: 402 });
    const cloud = plan({ items: [{ itemId: "c1", mime: "application/pdf", bytes: 10, claimedPages: 1, claimedBasis: "pdf_page_tree", route: "cloud_native", skipReason: null, folderOrder: 0 }] });
    expect((await POST(bridge("/api/v1/ingest/plans", "POST", cloud))).status).toBe(402);
    expect((await POST(bridge("/api/v1/ingest/plans", "POST", plan()))).status).toBe(201);
  });

  it("reads only its own grant's plan; another grant's and an absent id are the same 404", async () => {
    const created = await (await (await import("../app/api/v1/ingest/plans/route")).POST(bridge("/api/v1/ingest/plans", "POST", plan()))).json();
    const { GET } = await import("../app/api/v1/ingest/plans/[id]/route");
    const mine = await GET(bridge(`/api/v1/ingest/plans/${created.planId}`, "GET"), { params: Promise.resolve({ id: created.planId }) });
    expect(mine.status).toBe(200);
    expect(JSON.stringify(await mine.json())).not.toMatch(/"itemId"|manifestDigest/);
    const absent = await GET(bridge(`/api/v1/ingest/plans/${PLAN}`, "GET"), { params: Promise.resolve({ id: PLAN }) });
    credentialAnswer = live({ grantId: "39d42924-a3cc-4a09-b92d-9c86b58901a1" });
    const other = await GET(bridge(`/api/v1/ingest/plans/${created.planId}`, "GET"), { params: Promise.resolve({ id: created.planId }) });
    expect(absent.status).toBe(404);
    expect(other.status).toBe(404);
    expect(await other.text()).toBe(await absent.text());
  });

  it("a quote request is exact-keyed, and a plan that is not the grant's is 404", async () => {
    const { POST } = await import("../app/api/v1/ingest/quote/route");
    expect((await POST(bridge("/api/v1/ingest/quote", "POST", { planId: PLAN, consents: {} }))).status).toBe(400);
    expect((await POST(bridge("/api/v1/ingest/quote", "POST", {}))).status).toBe(400);
    expect((await POST(bridge("/api/v1/ingest/quote", "POST", { planId: PLAN, order: "random" }))).status).toBe(400);
    expect((await POST(bridge("/api/v1/ingest/quote", "POST", { planId: PLAN }))).status).toBe(404);
  });
});

describe("the person's plan routes", () => {
  const ctx = { params: Promise.resolve({ id: PLAN }) };
  it("a Bridge credential cannot reach them: it is not a session", async () => {
    requireFoundationSession.mockResolvedValue({ ok: false, code: "AUTH_REQUIRED", status: 401 });
    const { GET } = await import("../app/api/ingest-plans/route");
    const response = await GET(bridge("/api/ingest-plans", "GET"));
    expect(response.status).toBe(401);
    const { POST } = await import("../app/api/ingest-plans/[id]/approve/route");
    expect((await POST(bridge(`/api/ingest-plans/${PLAN}/approve`, "POST", {}), ctx)).status).toBe(401);
  });

  it("owners and administrators only, and only inside the cohort", async () => {
    const { GET } = await import("../app/api/ingest-plans/route");
    requireFoundationSession.mockResolvedValue(session({ workspaceRole: "member" }));
    expect((await GET(person("/api/ingest-plans", "GET"))).status).toBe(403);
    requireFoundationSession.mockResolvedValue(session({ workspaceKey: "pilot-other" }));
    expect((await GET(person("/api/ingest-plans", "GET"))).status).toBe(404);
    requireFoundationSession.mockResolvedValue(session());
    const listed = await GET(person("/api/ingest-plans", "GET"));
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({ code: "OK", plans: [], truncated: false });
  });

  it("approve reads the plan id from the path and refuses one in the body, an unknown key, a bad digest and an empty subset", async () => {
    const { POST } = await import("../app/api/ingest-plans/[id]/approve/route");
    const consents = { textVersion: CONNECT_CONSENT_TEXT_VERSION, cloud_native: true, cloud_ocr: true, local_only_items: false };
    const digest = `sha256:${"a".repeat(64)}`;
    const good = { quoteDigest: digest, consents, approve: { mode: "all" } };
    for (const bad of [
      { ...good, planId: PLAN }, { ...good, extra: 1 }, { ...good, quoteDigest: "sha256:zz" }, { ...good, approve: { mode: "subset", itemIds: [] } },
      { ...good, approve: { mode: "all", itemIds: ["a1"] } }, { ...good, consents: { ...consents, textVersion: "old" } }, { quoteDigest: digest }, [], null,
    ]) {
      const response = await POST(person(`/api/ingest-plans/${PLAN}/approve`, "POST", bad), ctx);
      expect(response.status, JSON.stringify(bad)).toBe(400);
    }
    expect(fake.rpcs.some((r) => r.name === "consume_foundation_ingest_quote")).toBe(false);
    // A well-formed approval of a plan that is not the workspace's is the same 404 as an absent one.
    expect((await POST(person(`/api/ingest-plans/${PLAN}/approve`, "POST", good), ctx)).status).toBe(404);
  });

  it("quote accepts exactly consents and an order", async () => {
    const { POST } = await import("../app/api/ingest-plans/[id]/quote/route");
    const consents = { textVersion: CONNECT_CONSENT_TEXT_VERSION, cloud_native: true, cloud_ocr: false, local_only_items: false };
    for (const bad of [{}, { consents, extra: 1 }, { consents: { ...consents, extra: true } }, { consents, order: "random" }, []]) {
      expect((await POST(person(`/api/ingest-plans/${PLAN}/quote`, "POST", bad), ctx)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await POST(person(`/api/ingest-plans/${PLAN}/quote`, "POST", { consents }), ctx)).status).toBe(404);
  });
});

describe("source grants and the kill switch", () => {
  it("lists a person's grants even with the plan flag off, and revokes one", async () => {
    vi.stubEnv("TAVONEL_CONNECT_PLAN_ENABLED", "");
    rpcAnswers.list_foundation_source_grants = [];
    const { GET } = await import("../app/api/source-grants/route");
    const listed = await GET(person("/api/source-grants", "GET"));
    expect(listed.status).toBe(200);
    rpcAnswers.revoke_foundation_source_grant = { revokedAt: "2026-12-06T12:00:00+00:00", credentialsRevoked: 1 };
    const { DELETE } = await import("../app/api/source-grants/[id]/route");
    const revoked = await DELETE(person(`/api/source-grants/${GRANT}`, "DELETE"), { params: Promise.resolve({ id: GRANT }) });
    expect(revoked.status).toBe(200);
    rpcAnswers.revoke_foundation_source_grant = "source_grant_not_found";
    expect((await DELETE(person(`/api/source-grants/${GRANT}`, "DELETE"), { params: Promise.resolve({ id: GRANT }) })).status).toBe(404);
  });

  it("revoke-all needs the secret, is closed when none is set, and reports counts without any workspace", async () => {
    const { POST } = await import("../app/api/internal/source-grants/revoke-all/route");
    const secret = "s".repeat(40);
    rpcAnswers.revoke_all_foundation_source_grants = { grants: 2, credentials: 2, logins: 1 };
    expect((await POST(new Request("https://tavonel.test/api/internal/source-grants/revoke-all", { method: "POST" }))).status).toBe(401);
    expect((await POST(new Request("https://tavonel.test/api/internal/source-grants/revoke-all", { method: "POST", headers: { authorization: `Bearer ${secret}` } }))).status).toBe(401);
    vi.stubEnv("FOUNDATION_WORKER_SECRET", secret);
    expect((await POST(new Request("https://tavonel.test/api/internal/source-grants/revoke-all", { method: "POST", headers: { authorization: "Bearer wrong" } }))).status).toBe(401);
    const ok = await POST(new Request("https://tavonel.test/api/internal/source-grants/revoke-all", { method: "POST", headers: { authorization: `Bearer ${secret}` } }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ code: "REVOKED", grants: 2, credentials: 2, logins: 1, plansWithdrawn: true });
    expect(logged.join("\n")).not.toContain(secret);
  });
});
