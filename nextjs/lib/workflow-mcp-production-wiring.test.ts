import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planClaims, sealPlan } from "./workflow-mcp-store";
import { getWorkflowMcpRuntime } from "./workflow-mcp-runtime";
import { setWorkflowMcpRuntimeForTests, USER, WS, DOC_A, DOC_B } from "./workflow-mcp-testkit";

/*
  W35-08e: the PRODUCTION runtime (getWorkflowMcpRuntime, no injected test runtime) hands the approval screen the W35-08d policy-epoch reader built the way
  production builds it: the Supabase admin transport, the one reader function, NO cache, null on any failure. `fetch` is a stub that answers only the epoch
  function (every other URL is a 404), so nothing here can reach a network.
*/

const ORIGIN = "https://prod-wiring.supabase.test";
let epochCalls: Array<{ url: string; body: unknown }>;
let answer: () => Response;
beforeEach(() => {
  epochCalls = [];
  answer = () => Response.json(41);
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_WORKFLOW_MCP_COHORT", WS);
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "prod-wiring-test-root-0123456789abcdef-not-a-secret");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", ORIGIN);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "prod-wiring-fake-service-key-0123456789-not-a-secret");
  setWorkflowMcpRuntimeForTests(null);
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String((input as { url?: string }).url ?? input);
    if (url === `${ORIGIN}/rest/v1/rpc/read_foundation_workspace_policy_epoch`) { epochCalls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) }); return answer(); }
    // the production approval service also asks the SQL rate limiter first: let it through, it is not under test
    if (url === `${ORIGIN}/rest/v1/rpc/consume_foundation_workflow_rate`) return Response.json({ allowed: true, count: 1, retryAfterSeconds: 0 });
    return new Response("{}", { status: 404 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const describeFor = async (workspace = WS) => {
  const runtime = getWorkflowMcpRuntime();
  if ("unavailable" in runtime || !runtime.approvals) throw new Error("the production runtime is not built");
  const claims = planClaims({ workspaceKey: workspace, userId: USER, documentIds: [DOC_A, DOC_B], mode: "hosted", purpose: "support wiki", now: Date.now(), ttlSeconds: 3600 });
  return runtime.approvals.describe({ userId: USER, workspaceKey: workspace, role: "owner", authorizationRevision: 7, accessSource: "paid" }, sealPlan(claims, runtime.key));
};

describe("getWorkflowMcpRuntime hands the approval service the live workspace epoch reader", () => {
  it("reads the epoch through the Supabase admin transport for the session's workspace, once per page, with NO cache", async () => {
    await describeFor(); // the source catalog is not served by this stub: the page itself is 503, but the epoch was read first
    await describeFor();
    await describeFor();
    expect(epochCalls).toHaveLength(3); // a cache of any length would have served the 2nd and 3rd
    for (const call of epochCalls) expect(call.body).toEqual({ p_workspace_key: WS });
  });

  it("an epoch the database does not give is AUTHORITY_UNAVAILABLE (503), whatever the failure: HTTP error, no row, a malformed value", async () => {
    for (const make of [() => new Response("", { status: 503 }), () => Response.json(null), () => Response.json(0), () => Response.json("41"), () => Response.json({ epoch: 41 })]) {
      answer = make;
      expect(await describeFor()).toMatchObject({ ok: false, status: 503, code: "AUTHORITY_UNAVAILABLE" });
    }
  });

  it("with the epoch readable the failure is the NEXT step (the sources), never AUTHORITY_UNAVAILABLE: the reader is wired", async () => {
    expect(await describeFor()).toMatchObject({ ok: false, code: "SOURCE_DETAILS_UNAVAILABLE" });
  });
});

/* W35-55: scan_sources / classify_sources are wired in production only behind their own flag, and the classifier is not a parameter of the wiring. */
describe("getWorkflowMcpRuntime and the sources flag", () => {
  const built = () => {
    const runtime = getWorkflowMcpRuntime();
    if ("unavailable" in runtime) throw new Error("the production runtime is not built");
    return runtime;
  };

  it("builds no source adapters unless the flag is exactly true, so both tools stay not_supported", () => {
    expect(built().tools.sources).toBeUndefined();
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED", "1");
    expect(built().tools.sources).toBeUndefined();
  });

  it("builds them when it is, and rebuilds when it changes (the runtime cache is keyed on it)", () => {
    const off = built();
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED", "true");
    const on = built();
    expect(on).not.toBe(off);
    expect(Object.keys(on.tools.sources ?? {}).sort()).toEqual(["access", "catalog", "lister", "manifests", "policyEpoch", "readiness", "texts"]);
    expect(built()).toBe(on);
  });

  it("the trusted screen's grant_root step does not exist while it is off", async () => {
    const session = { userId: USER, workspaceKey: WS, role: "owner", authorizationRevision: 7, accessSource: "paid" };
    const runtime = built();
    if (!runtime.approvals) throw new Error("no approvals");
    const s = await runtime.approvals.session(session);
    if (!s.ok) throw new Error(s.code);
    expect(await runtime.approvals.grantRoot(session, { kind: "library", ttlSeconds: 3600, csrf: s.csrf })).toMatchObject({ ok: false, status: 404 });
  });
});
