import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRIDGE_REQUESTS_PER_MINUTE, authorizeBridgeRequest, requireBridgeAction, resetBridgeRateWindows } from "./bridge-auth";
import { CONNECT_COHORT_MAX, connectBridgeEnabled, connectCohortRefusal, connectPlansEnabled } from "./connect/connect-flags";
import { authorizeAgentRequest, authorizeFoundationRequest, requireFoundationSession } from "./developer-auth";
import { mintBridgeToken } from "./source-grants";

/*
  WO-CN-05: who a Bridge call is (lib/bridge-auth.ts), the two switches (lib/connect/connect-flags.ts), and the refusal every other
  door gives a Bridge credential (lib/developer-auth.ts). The store is faked at fetch; the audience rule is tested without it.
*/

const WS = "pilot-1234567890abcdef";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const GRANT = "29d42924-a3cc-4a09-b92d-9c86b58901a1";
const INGEST = "https://tavonel.test/api/v1/ingest/plans";
const { token } = mintBridgeToken();

const live = {
  ok: true, credentialId: GRANT, grantId: GRANT, workspaceKey: WS, userId: USER, authorizationRevision: 2, deviceLabel: "Work laptop",
  actions: ["list_metadata", "upload_for_processing"], routePolicy: "cloud_allowed", shareWithAgent: "aggregates", autoApprovePlans: false,
  validUntil: "2026-12-20T12:00:00+00:00", maxFiles: 10, maxTotalBytes: 100, maxCredits: 50, maxCreditsPerPlan: 20, usedFiles: 0, usedTotalBytes: 0, usedCredits: 0,
};
let fetches: number;
function store(body: unknown, status = 200) {
  fetches = 0;
  vi.stubGlobal("fetch", vi.fn(async () => { fetches += 1; return Response.json(body, { status }); }));
}
const req = (bearer: string | null, url = INGEST) => new Request(url, { method: "POST", headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` } });

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://bridge-auth-test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = `sb_secret_${"x".repeat(40)}`;
  vi.stubEnv("TAVONEL_CONNECT_BRIDGE_ENABLED", "true");
  vi.stubEnv("TAVONEL_CONNECT_COHORT", WS);
  resetBridgeRateWindows();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

describe("the switches", () => {
  it("only the exact string true turns a flag on; unset is off", () => {
    vi.unstubAllEnvs();
    expect(connectBridgeEnabled({})).toBe(false);
    for (const value of ["", "1", "TRUE", "True", "yes", " true", "true "]) {
      expect(connectBridgeEnabled({ TAVONEL_CONNECT_BRIDGE_ENABLED: value }), value).toBe(false);
      expect(connectPlansEnabled({ TAVONEL_CONNECT_BRIDGE_ENABLED: "true", TAVONEL_CONNECT_PLAN_ENABLED: value }), value).toBe(false);
    }
    expect(connectBridgeEnabled({ TAVONEL_CONNECT_BRIDGE_ENABLED: "true" })).toBe(true);
  });

  it("the plan flag does nothing without the bridge flag", () => {
    expect(connectPlansEnabled({ TAVONEL_CONNECT_PLAN_ENABLED: "true" })).toBe(false);
    expect(connectPlansEnabled({ TAVONEL_CONNECT_BRIDGE_ENABLED: "true", TAVONEL_CONNECT_PLAN_ENABLED: "true" })).toBe(true);
  });

  it("the cohort is exact keys: no wildcard, nothing when unset, malformed or too long", () => {
    expect(connectCohortRefusal(WS, { TAVONEL_CONNECT_COHORT: WS })).toBeNull();
    expect(connectCohortRefusal(WS, { TAVONEL_CONNECT_COHORT: `pilot-aaa, ${WS}` })).toBeNull();
    expect(connectCohortRefusal(WS, {})).toBe("CONNECT_COHORT_CONFIG_INVALID");
    expect(connectCohortRefusal(WS, { TAVONEL_CONNECT_COHORT: "*" })).toBe("CONNECT_COHORT_CONFIG_INVALID");
    expect(connectCohortRefusal(WS, { TAVONEL_CONNECT_COHORT: "all" })).toBeNull();
    expect(connectCohortRefusal("pilot-zz9", { TAVONEL_CONNECT_COHORT: "all" })).toBeNull();
    expect(connectCohortRefusal("not-a-workspace", { TAVONEL_CONNECT_COHORT: "all" })).toBe("CONNECT_COHORT_EXCLUDED");
    expect(connectCohortRefusal(WS, { TAVONEL_CONNECT_COHORT: `${WS},all` })).toBe("CONNECT_COHORT_CONFIG_INVALID");
    expect(connectCohortRefusal(WS, { TAVONEL_CONNECT_COHORT: `${WS},*` })).toBe("CONNECT_COHORT_CONFIG_INVALID");
    expect(connectCohortRefusal(WS, { TAVONEL_CONNECT_COHORT: "pilot-other" })).toBe("CONNECT_COHORT_EXCLUDED");
    const tooMany = Array.from({ length: CONNECT_COHORT_MAX + 1 }, (_, i) => `pilot-w${i}`).join(",");
    expect(connectCohortRefusal("pilot-w0", { TAVONEL_CONNECT_COHORT: tooMany })).toBe("CONNECT_COHORT_CONFIG_INVALID");
  });
});

describe("authorizeBridgeRequest", () => {
  it("flag off: 404 and the store is never asked, whatever the request carries", async () => {
    vi.stubEnv("TAVONEL_CONNECT_BRIDGE_ENABLED", "");
    store(live);
    expect(await authorizeBridgeRequest(req(token))).toEqual({ ok: false, code: "NOT_FOUND", status: 404 });
    expect(fetches).toBe(0);
  });

  it("no bearer is AUTH_REQUIRED; a malformed Bridge token is invalid without a store read", async () => {
    store(live);
    expect(await authorizeBridgeRequest(req(null))).toEqual({ ok: false, code: "AUTH_REQUIRED", status: 401 });
    expect(await authorizeBridgeRequest(req("tvnl_brg_nope"))).toMatchObject({ ok: false, status: 401 });
    expect(await authorizeBridgeRequest(req("a-session-jwt"))).toEqual({ ok: false, code: "API_KEY_INVALID", status: 401 });
  });

  it("every other token form is refused by name, and the store is never asked for it (T-6)", async () => {
    store(live);
    for (const form of ["live", "mcp", "agt"]) {
      expect(await authorizeBridgeRequest(req(`tvnl_${form}_abcdefghijkl_${"a".repeat(43)}`))).toEqual({ ok: false, code: "API_KEY_AUDIENCE_INVALID", status: 401 });
    }
    expect(fetches).toBe(0);
  });

  it("a Bridge credential is refused anywhere but the ingest routes, before the store is asked", async () => {
    store(live);
    for (const path of ["/api/v1/collections", "/api/compile-jobs", "/api/agent-mcp", "/api/mcp", "/api/v1/ingestx/plans", "/api/ingest-plans", "/v1/ingest/plans"]) {
      expect(await authorizeBridgeRequest(req(token, `https://tavonel.test${path}`)), path).toEqual({ ok: false, code: "API_KEY_AUDIENCE_INVALID", status: 401 });
    }
    expect(fetches).toBe(0);
  });

  it("a live credential becomes a principal whose workspace and person are the grant's, never the request's", async () => {
    store(live);
    const auth = await authorizeBridgeRequest(new Request(`${INGEST}?workspace=pilot-evil`, { method: "POST", headers: { authorization: `Bearer ${token}`, "x-workspace": "pilot-evil" } }));
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    expect(auth.principal).toMatchObject({ kind: "bridge", workspaceKey: WS, userId: USER, grantId: GRANT, routePolicy: "cloud_allowed" });
    expect(auth.principal.envelope).toEqual({ maxFiles: 10, maxTotalBytes: 100, maxCredits: 50, maxCreditsPerPlan: 20 });
  });

  it("revoked, past its end date and a moved membership are each refused at the next request", async () => {
    const table: Array<[string, string, number]> = [["revoked", "GRANT_REVOKED", 401], ["expired", "GRANT_EXPIRED", 401], ["authorization_changed", "API_KEY_AUTHORIZATION_REVOKED", 403]];
    for (const [reason, code, status] of table) {
      store({ ok: false, reason });
      expect(await authorizeBridgeRequest(req(token)), reason).toEqual({ ok: false, code, status });
    }
    store(null);
    expect(await authorizeBridgeRequest(req(token))).toEqual({ ok: false, code: "API_KEY_INVALID", status: 401 });
  });

  it("fails closed when the store fails or answers nonsense", async () => {
    store({ message: "boom" }, 500);
    expect(await authorizeBridgeRequest(req(token))).toEqual({ ok: false, code: "UNAVAILABLE", status: 503 });
    store({ ok: true, nonsense: true });
    expect(await authorizeBridgeRequest(req(token))).toEqual({ ok: false, code: "UNAVAILABLE", status: 503 });
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect(await authorizeBridgeRequest(req(token))).toEqual({ ok: false, code: "UNAVAILABLE", status: 503 });
  });

  it("outside the cohort reads exactly like a route that does not exist", async () => {
    store(live);
    vi.stubEnv("TAVONEL_CONNECT_COHORT", "pilot-someone-else");
    expect(await authorizeBridgeRequest(req(token))).toEqual({ ok: false, code: "NOT_FOUND", status: 404 });
    vi.stubEnv("TAVONEL_CONNECT_COHORT", "*");
    expect(await authorizeBridgeRequest(req(token))).toEqual({ ok: false, code: "NOT_FOUND", status: 404 });
  });

  it("bounds one credential per minute, and a new minute starts again", async () => {
    store(live);
    const t0 = Date.UTC(2026, 11, 6, 12, 0, 5);
    for (let i = 0; i < BRIDGE_REQUESTS_PER_MINUTE; i += 1) expect((await authorizeBridgeRequest(req(token), { now: t0 })).ok).toBe(true);
    expect(await authorizeBridgeRequest(req(token), { now: t0 + 1000 })).toEqual({ ok: false, code: "RATE_LIMITED", status: 429 });
    expect((await authorizeBridgeRequest(req(token), { now: t0 + 60_000 })).ok).toBe(true);
  });

  it("requireBridgeAction names the refusal a person can act on", async () => {
    store(live);
    const auth = await authorizeBridgeRequest(req(token));
    if (!auth.ok) throw new Error("setup");
    expect(requireBridgeAction(auth.principal, "list_metadata")).toBeNull();
    expect(requireBridgeAction(auth.principal, "watch")).toEqual({ ok: false, code: "READ_NOT_ALLOWED", status: 403 });
    expect(requireBridgeAction({ ...auth.principal, actions: ["list_metadata"] }, "upload_for_processing")).toEqual({ ok: false, code: "ROUTE_POLICY_LOCAL_ONLY", status: 403 });
  });
});

describe("every other door refuses a Bridge credential by name", () => {
  it("the developer and session door says API_KEY_AUDIENCE_INVALID before any store or session is read", async () => {
    store(live);
    const request = new Request("https://tavonel.test/api/v1/collections", { headers: { authorization: `Bearer ${token}` } });
    expect(await authorizeFoundationRequest(request, "collections:read")).toEqual({ ok: false, code: "API_KEY_AUDIENCE_INVALID", status: 401 });
    expect(fetches).toBe(0);
  });

  it("the agent door says the same, and a session-only route says it is not a session", async () => {
    store(live);
    const request = new Request("https://tavonel.test/api/agent-mcp", { headers: { authorization: `Bearer ${token}` } });
    expect(await authorizeAgentRequest(request, "agent:read")).toEqual({ ok: false, code: "API_KEY_AUDIENCE_INVALID", status: 401 });
    const session = await requireFoundationSession(new Request("https://tavonel.test/api/ingest-plans", { headers: { authorization: `Bearer ${token}` } }), "observer");
    expect(session).toMatchObject({ ok: false, status: 401 });
    expect(fetches).toBe(0);
  });
});
