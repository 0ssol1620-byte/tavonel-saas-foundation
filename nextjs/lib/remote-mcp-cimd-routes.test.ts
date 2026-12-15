import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  WO-MCP-CIMD-ROUTES: the CIMD path through the two routes that carry it, authorize and token, with the CIMD flag on.

  Replaced: the document fetch (a function that answers a valid document for whatever URL it is asked; the real
  fetch is proved in remote-mcp-cimd-fetch.test.ts), the shared limiter store (a function that counts like
  public.consume_mcp_rate_limit does, as in remote-mcp-limits.test.ts), the developer store and the session. What is
  proved: which refusal the routes say for which limiter answer, what a cached client costs, and that a CIMD client
  gets a code and a token bound to its own client id. The SQL and a real host's consent page are not proved here.
*/

const ORIGIN = "https://tavonel.test";
const REDIRECT = "https://client.example/callback";
const CID = "https://client.example/oauth/client.json";
const OTHER = "https://other.example/oauth/client.json";
const MINE = "pilot-alpha";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const READ_SCOPES = ["ask:read", "collections:download", "collections:read", "documents:read", "worlds:read"];
const VERIFIER = "remote-mcp-pkce-verifier-0123456789-abcdefghij";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

const hoisted = vi.hoisted(() => ({
  store: { mode: "ok" as "ok" | "down", counts: new Map<string, number>(), requests: [] as Array<{ path: string; body: Record<string, unknown> }> },
  fetched: [] as string[],
  gate: null as Promise<void> | null,
}));
const mocks = vi.hoisted(() => ({ createKey: vi.fn(), listKeys: vi.fn(), session: vi.fn(), sessionProduct: vi.fn() }));

vi.mock("./supabase-admin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./supabase-admin")>()),
  readSupabaseAdminConfig: () => ({ url: "https://store.test", serviceRoleKey: "k".repeat(40) }),
  supabaseAdminRequest: async (_config: unknown, path: string, init: RequestInit = {}) => {
    const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
    hoisted.store.requests.push({ path, body });
    if (hoisted.store.mode === "down") throw new Error("connect ECONNREFUSED");
    if (!path.endsWith("/consume_mcp_rate_limit")) return Response.json(null);
    const bucket = String(body.p_bucket);
    const hits = (hoisted.store.counts.get(bucket) ?? 0) + 1;
    hoisted.store.counts.set(bucket, hits);
    return Response.json([{ allowed: hits <= Number(body.p_limit), used: hits, retry_after_seconds: 42 }]);
  },
}));
// The document fetch only: every other export of the module, its cache and its limits included, is the real one.
vi.mock("./remote-mcp-cimd", async (importOriginal) => {
  const real = await importOriginal<typeof import("./remote-mcp-cimd")>();
  const fetchDocument: import("./remote-mcp-cimd").CimdFetch = async (url) => {
    hoisted.fetched.push(url.href);
    if (hoisted.gate) await hoisted.gate;
    return { status: 200, contentType: "application/json", body: JSON.stringify({ client_id: url.href, client_name: "Example CLI", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) };
  };
  return { ...real, resolveCimdClient: (clientId: string, deps: Parameters<typeof real.resolveCimdClient>[1]) => real.resolveCimdClient(clientId, { ...deps, fetchDocument }) };
});
vi.mock("@/lib/developer-store", async (importOriginal) => ({ ...(await importOriginal<typeof import("./developer-store")>()), createDeveloperApiKey: mocks.createKey, listRecentRemoteMcpKeys: mocks.listKeys }));
vi.mock("@/lib/self-service-trial", async (importOriginal) => ({ ...(await importOriginal<typeof import("./self-service-trial")>()), authorizeFoundationSessionProduct: mocks.sessionProduct }));
vi.mock("@/lib/developer-auth", async (importOriginal) => ({ ...(await importOriginal<typeof import("./developer-auth")>()), requireFoundationSession: mocks.session }));

import { POST as authorizeRoute } from "../app/api/mcp/oauth/authorize/route";
import { POST as tokenRoute } from "../app/api/mcp/oauth/token/route";
import { resetCimdCache } from "./remote-mcp-cimd";
import { REMOTE_MCP_PUBLIC_LIMITS, resetRemoteMcpLimits } from "./remote-mcp-limits";

const principal = { kind: "session", workspaceKey: MINE, userId: USER, scopes: [], accessSource: "paid", authorizationRevision: 4, workspaceRole: "owner" };
const parameters = (clientId: string) => ({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: CHALLENGE, code_challenge_method: "S256", state: "s", resource: `${ORIGIN}/api/mcp` });
const authorize = async (clientId: string, decision = "describe", address = "203.0.113.9") => {
  const response = await authorizeRoute(new Request(`${ORIGIN}/api/mcp/oauth/authorize`, { method: "POST", headers: { authorization: "Bearer session", "x-forwarded-for": address }, body: JSON.stringify({ decision, request: parameters(clientId) }) }));
  return { status: response.status, retryAfter: response.headers.get("retry-after"), noStore: response.headers.get("cache-control"), body: await response.json() as Record<string, unknown> };
};
const token = async (fields: Record<string, string>, address = "203.0.113.9") => {
  const response = await tokenRoute(new Request(`${ORIGIN}/api/mcp/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": address }, body: new URLSearchParams(fields).toString() }));
  return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.json() as Record<string, string | number> };
};
const exchange = (clientId: string, code: string) => token({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: VERIFIER, redirect_uri: REDIRECT });
const consumes = () => hoisted.store.requests.filter((entry) => entry.path.endsWith("/consume_mcp_rate_limit"));
const cimdPerSource = REMOTE_MCP_PUBLIC_LIMITS.cimd.perSource;

let rows: Array<{ keyId: string; name: string; scopes: string[]; expiresAt: string; revokedAt: string | null }>;
beforeEach(() => {
  vi.clearAllMocks();
  hoisted.store = { mode: "ok", counts: new Map(), requests: [] };
  hoisted.fetched = [];
  hoisted.gate = null;
  rows = [];
  resetRemoteMcpLimits();
  resetCimdCache();
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_CIMD_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "remote-mcp-unit-test-sealing-secret-value");
  vi.stubEnv("TAVONEL_REMOTE_MCP_COHORT", MINE);
  mocks.session.mockResolvedValue({ ok: true, principal });
  mocks.sessionProduct.mockResolvedValue({ ok: true, access: { source: "paid", accessPlan: "studio_access", billingExempt: false, expiresAt: null } });
  mocks.createKey.mockImplementation(async (input: { name: string; scopes: string[]; expiresAt: string }) => {
    rows.push({ keyId: `key-${rows.length + 1}`, name: input.name, scopes: input.scopes, expiresAt: input.expiresAt, revokedAt: null });
    return { ok: true, key: { keyId: `key-${rows.length}` }, token: "tvnl_mcp_minted" };
  });
  mocks.listKeys.mockImplementation(async () => ({ ok: true, keys: [] }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("authorize POST says which way a CIMD lookup was refused", () => {
  it("answers 429 Retry-After 60 for CIMD_RATE_LIMITED and for CIMD_BUSY, and 503 Retry-After 30 for CIMD_LIMITER_UNAVAILABLE, with no document fetched", async () => {
    // Rate limited: the durable limiter's per-address bucket is spent by the address's own earlier lookups.
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    for (let n = 0; n < cimdPerSource; n += 1) expect((await authorize(`https://client.example/c${n}.json`)).status, String(n)).toBe(200);
    const fetchedBefore = hoisted.fetched.length;
    const limited = await authorize("https://client.example/one-more.json");
    expect(limited).toMatchObject({ status: 429, retryAfter: "60", noStore: "no-store", body: { code: "CIMD_RATE_LIMITED" } });
    expect(hoisted.fetched.length).toBe(fetchedBefore);
    // Another address has its own bucket.
    expect((await authorize("https://client.example/other-address.json", "describe", "203.0.113.77")).status).toBe(200);

    // Unavailable: the shared store cannot count, so an unauthenticated fetch is refused rather than made uncounted.
    resetRemoteMcpLimits();
    hoisted.store.mode = "down";
    const fetchedBeforeDown = hoisted.fetched.length;
    const down = await authorize("https://client.example/while-down.json", "describe", "203.0.113.50");
    expect(down).toMatchObject({ status: 503, retryAfter: "30", noStore: "no-store", body: { code: "CIMD_LIMITER_UNAVAILABLE" } });
    expect(hoisted.fetched.length).toBe(fetchedBeforeDown);

    // Busy: four lookups in flight on this instance (the durable limiter is off here, so only the instance's own bound speaks).
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "");
    hoisted.store.mode = "ok";
    resetRemoteMcpLimits();
    resetCimdCache();
    let release!: () => void;
    hoisted.gate = new Promise<void>((resolve) => { release = resolve; });
    const running = [1, 2, 3, 4].map((n) => authorize(`https://client.example/slow${n}.json`, "describe", `198.51.100.${n}`));
    await vi.waitFor(() => expect(hoisted.fetched.filter((url) => url.includes("/slow"))).toHaveLength(4));
    const busy = await authorize("https://client.example/fifth.json", "describe", "198.51.100.5");
    expect(busy).toMatchObject({ status: 429, retryAfter: "60", body: { code: "CIMD_BUSY" } });
    expect(hoisted.fetched.some((url) => url.includes("/fifth"))).toBe(false);
    release();
    expect((await Promise.all(running)).map((answer) => answer.status)).toEqual([200, 200, 200, 200]);
  });

  it("does not call a document refusal a limit: a client id that is not a usable CIMD URL is an invalid request, with no Retry-After", async () => {
    const answer = await authorize("https://127.0.0.1/c.json");
    expect(answer.status).toBe(400);
    expect(answer.retryAfter).toBeNull();
    expect(answer.body).not.toMatchObject({ code: expect.stringMatching(/CIMD_(RATE|BUSY|LIMITER)/) });
    expect(hoisted.fetched).toEqual([]);
  });
});

describe("token POST says which way a CIMD lookup was refused, and never invalid_client for a limit", () => {
  it("answers 429 temporarily_unavailable with Retry-After 60 over the limit, 503 temporarily_unavailable with Retry-After 30 when the store is down", async () => {
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    const fields = (clientId: string) => ({ grant_type: "authorization_code", client_id: clientId, code: "tvmcp_code_x", code_verifier: VERIFIER });
    for (let n = 0; n < cimdPerSource; n += 1) await token(fields(`https://client.example/c${n}.json`));
    const limited = await token(fields("https://client.example/one-more.json"));
    expect(limited).toMatchObject({ status: 429, retryAfter: "60", body: { error: "temporarily_unavailable" } });
    expect(hoisted.fetched).not.toContain("https://client.example/one-more.json");

    resetRemoteMcpLimits();
    hoisted.store.mode = "down";
    const down = await token(fields("https://client.example/while-down.json"), "203.0.113.50");
    expect(down).toMatchObject({ status: 503, retryAfter: "30", body: { error: "temporarily_unavailable" } });
    expect(hoisted.fetched).not.toContain("https://client.example/while-down.json");
    for (const answer of [limited, down]) expect(JSON.stringify(answer.body)).not.toContain("invalid_client");
  });

  it("a client the document cannot vouch for is still 401 invalid_client, with no Retry-After", async () => {
    const answer = await token({ grant_type: "authorization_code", client_id: "https://127.0.0.1/c.json", code: "tvmcp_code_x", code_verifier: VERIFIER });
    expect(answer.status).toBe(401);
    expect(answer.retryAfter).toBeNull();
    expect(answer.body.error).toBe("invalid_client");
  });
});

describe("a CIMD client through the routes", () => {
  it("completes describe, approve and token, and its code is bound to sha256 of its own client id", async () => {
    const described = await authorize(CID, "describe");
    expect(described).toMatchObject({ status: 200, body: { code: "AUTHORIZATION_REQUEST_VALID", client: { name: "Example CLI", redirectOrigin: "https://client.example" } } });
    const approved = await authorize(CID, "approve");
    expect(approved).toMatchObject({ status: 200, body: { code: "AUTHORIZATION_GRANTED" } });
    const redirect = new URL(approved.body.redirectTo as string);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT);
    const code = redirect.searchParams.get("code")!;

    // Another CIMD client id (its own document) cannot redeem the code; the one it was issued to can.
    const stolen = await exchange(OTHER, code);
    expect(stolen).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect(mocks.createKey).not.toHaveBeenCalled();
    const redeemed = await exchange(CID, code);
    expect(redeemed).toMatchObject({ status: 200, body: { access_token: "tvnl_mcp_minted", token_type: "Bearer", scope: READ_SCOPES.join(" ") } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.name).toMatch(new RegExp(`^MCP: Example CLI ~${createHash("sha256").update(CID).digest("hex").slice(0, 12)} #`));
    expect(rows[0]!.scopes).toEqual(READ_SCOPES);
    // One document fetch for CID and one for OTHER, however many requests named them.
    expect(hoisted.fetched.sort()).toEqual([CID, OTHER]);
  });
});

describe("what a CIMD lookup costs the shared limiter", () => {
  it("a cached client costs no store request while the durable limiter is on", async () => {
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    expect((await authorize(CID, "describe")).status).toBe(200);
    const cold = consumes().length;
    expect(cold).toBe(2);
    for (const decision of ["describe", "precheck", "approve"]) expect((await authorize(CID, decision)).status, decision).toBe(200);
    const code = new URL((await authorize(CID, "approve")).body.redirectTo as string).searchParams.get("code")!;
    expect((await exchange(CID, code)).status).toBe(200);
    expect(consumes().length).toBe(cold);
    expect(hoisted.fetched).toEqual([CID]);
  });

  it("a cold instance spends one limiter hit per request, so an address gets CIMD_PER_SOURCE_PER_MINUTE of them a minute across describe, precheck, approve and token", async () => {
    vi.stubEnv("TAVONEL_MCP_DURABLE_LIMITER", "true");
    const coldRequests = [
      () => authorize(CID, "describe"),
      () => authorize(CID, "precheck"),
      () => authorize(CID, "approve"),
      () => token({ grant_type: "authorization_code", client_id: CID, code: "tvmcp_code_x", code_verifier: VERIFIER }),
      () => authorize(CID, "describe"),
      () => authorize(CID, "approve"),
    ];
    expect(coldRequests).toHaveLength(cimdPerSource);
    for (const [index, request] of coldRequests.entries()) {
      resetCimdCache(); // another instance, or this one after its cache expired
      const before = consumes().length;
      await request();
      // One hit is the two buckets it names (the address's, then everyone's): never a hit per step of the request.
      expect(consumes().length - before, String(index)).toBe(2);
    }
    resetCimdCache();
    expect(await authorize(CID, "describe")).toMatchObject({ status: 429, body: { code: "CIMD_RATE_LIMITED" } });
  });
});
