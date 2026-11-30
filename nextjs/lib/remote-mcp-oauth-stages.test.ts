import dns from "node:dns";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  WO-MCP-STAGES P1-P3 and the CORS gap: offline_access, Client ID Metadata Documents, loopback
  redirects with any port, and the browser-client headers. Every flag is off unless a test turns it
  on, and the first block proves that off is byte-identical to the metadata served before.

  What this does not prove: a real CIMD host, a real DNS answer, a real browser's preflight. The
  document fetch is a fake except where the connection's own address check is the thing under test.
*/

const ORIGIN = "https://tavonel.test";
const CID = "https://client.example/oauth/client.json";
const REDIRECT = "https://client.example/callback";
const SECRET = "remote-mcp-unit-test-sealing-secret-value";
const VERIFIER = "remote-mcp-pkce-verifier-0123456789-abcdefghij";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

import {
  OFFLINE_ACCESS,
  REMOTE_MCP_SCOPES,
  authorizationServerMetadata,
  checkAuthorizationRequest,
  checkRefreshRequest,
  issueRefreshToken,
  prefetchCimdClient,
  redirectMatches,
  registerClient,
  remoteMcpCorsHeaders,
  remoteMcpSealingKey,
} from "./remote-mcp";
import {
  CIMD_MAX_BYTES,
  fetchCimdDocument,
  isPublicAddress,
  parseCimdClientId,
  resetCimdCache,
  resolveCimdClient,
  resolvePublic,
  type CimdFetch,
} from "./remote-mcp-cimd";
import { GET as asMetadata, OPTIONS as asOptions } from "../app/.well-known/oauth-authorization-server/route";
import { GET as prMetadata, OPTIONS as prOptions } from "../app/.well-known/oauth-protected-resource/[[...resource]]/route";
import { POST as register, OPTIONS as registerOptions } from "../app/api/mcp/oauth/register/route";
import { POST as token, OPTIONS as tokenOptions } from "../app/api/mcp/oauth/token/route";

const key = () => remoteMcpSealingKey({ TAVONEL_REMOTE_MCP_SIGNING_SECRET: SECRET })!;
const acceptable = (uri: unknown) => typeof uri === "string" && /^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(uri);
const clean = (name: unknown) => (typeof name === "string" ? name.slice(0, 48) : "Unnamed MCP client");
const doc = (extra: Record<string, unknown> = {}) => JSON.stringify({ client_id: CID, client_name: "Example CLI", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", ...extra });
const fetcher = (body: string, status = 200, contentType: string | null = "application/json"): CimdFetch & { calls: URL[] } => {
  const calls: URL[] = [];
  const fn = (async (url: URL) => { calls.push(url); return { status, contentType, body }; }) as CimdFetch & { calls: URL[] };
  fn.calls = calls;
  return fn;
};
const resolveWith = (id: string, fetchDocument: CimdFetch, extra: { timeoutMs?: number; now?: () => number } = {}) =>
  resolveCimdClient(id, { acceptable, clean, fetchDocument, ...extra });

beforeEach(() => {
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", SECRET);
  resetCimdCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("flags off: the authorization-server metadata is what it was", () => {
  it("lists no offline_access and no CIMD support, and adds no CORS header", async () => {
    const meta = authorizationServerMetadata(ORIGIN, {});
    expect(meta.scopes_supported).toEqual([...REMOTE_MCP_SCOPES]);
    expect(meta.grant_types_supported).toEqual(["authorization_code"]);
    expect(Object.keys(meta)).not.toContain("client_id_metadata_document_supported");
    const served = await asMetadata(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`));
    expect([...served.headers.keys()].filter((name) => name.startsWith("access-control"))).toEqual([]);
    expect(remoteMcpCorsHeaders("metadata", {})).toEqual({});
    expect(remoteMcpCorsHeaders("oauth", { TAVONEL_REMOTE_MCP_CORS: "TRUE" })).toEqual({});
  });
});

describe("P1: offline_access", () => {
  it("is listed only while the refresh flag is on, and never added to the granted read scopes", () => {
    const on = authorizationServerMetadata(ORIGIN, { TAVONEL_REMOTE_MCP_REFRESH_ENABLED: "true" });
    expect(on.scopes_supported).toEqual([...REMOTE_MCP_SCOPES, OFFLINE_ACCESS]);
    expect(REMOTE_MCP_SCOPES).not.toContain(OFFLINE_ACCESS);
  });

  it("is accepted on authorize and ignored: alone it asks for the default set, beside a scope it changes nothing", () => {
    const base = { response_type: "code", client_id: "", redirect_uri: REDIRECT, code_challenge: CHALLENGE, code_challenge_method: "S256", resource: `${ORIGIN}/api/mcp` };
    const registered = registerClient({ redirect_uris: [REDIRECT], client_name: "c" }, key());
    if (!registered.ok) throw new Error("registration");
    const params = { ...base, client_id: registered.registration.client_id };
    const plain = checkAuthorizationRequest({ ...params, scope: "worlds:read" }, key(), ORIGIN);
    const withOffline = checkAuthorizationRequest({ ...params, scope: "worlds:read offline_access" }, key(), ORIGIN);
    const alone = checkAuthorizationRequest({ ...params, scope: "offline_access" }, key(), ORIGIN);
    const none = checkAuthorizationRequest(params, key(), ORIGIN);
    if (!plain.ok || !withOffline.ok || !alone.ok || !none.ok) throw new Error("expected ok");
    expect(withOffline.request.scopes).toEqual(plain.request.scopes);
    expect(alone.request.scopes).toEqual(none.request.scopes);
    expect(plain.request.scopes).toEqual(["worlds:read"]);
    // A scope this server does not grant is still refused, with or without offline_access.
    const bad = checkAuthorizationRequest({ ...params, scope: "collections:write offline_access" }, key(), ORIGIN);
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.error).toBe("invalid_scope");
  });

  it("on a refresh request, offline_access alone keeps the sealed scopes, and never widens them", () => {
    const registered = registerClient({ redirect_uris: [REDIRECT] }, key());
    if (!registered.ok) throw new Error("registration");
    const clientId = registered.registration.client_id;
    const refresh = issueRefreshToken({ userId: "u", workspaceKey: "pilot-alpha", authorizationRevision: 1, scopes: ["worlds:read", "ask:read"], clientName: "c", clientId, codeId: "j" }, "key-1", key());
    const asked = (scope: string) => checkRefreshRequest(new URLSearchParams({ client_id: clientId, refresh_token: refresh, scope }), key());
    const scopesOf = (scope: string) => { const out = asked(scope); return out.ok ? out.grant.scopes : out.error; };
    expect(scopesOf("offline_access")).toEqual(["worlds:read", "ask:read"]);
    expect(scopesOf("worlds:read offline_access")).toEqual(["worlds:read"]);
    expect(scopesOf("collections:download offline_access")).toBe("invalid_scope");
    expect(scopesOf("")).toBe("invalid_scope");
  });
});

describe("P3: loopback redirects, any port", () => {
  it("matches a loopback redirect on another port with the same host, path and query, and nothing else", () => {
    const registered = ["http://127.0.0.1/callback", "https://client.example/callback"];
    expect(redirectMatches(registered, "http://127.0.0.1:53211/callback")).toBe(true);
    expect(redirectMatches(["http://127.0.0.1:8000/callback"], "http://127.0.0.1:9/callback")).toBe(true);
    expect(redirectMatches(registered, "http://127.0.0.1/callback")).toBe(true);
    // Wrong path, query, host, scheme: refused.
    expect(redirectMatches(registered, "http://127.0.0.1:53211/other")).toBe(false);
    expect(redirectMatches(registered, "http://127.0.0.1:53211/callback?x=1")).toBe(false);
    expect(redirectMatches(registered, "http://localhost:53211/callback")).toBe(false);
    expect(redirectMatches(registered, "https://127.0.0.1:53211/callback")).toBe(false);
    // https is exact: a port, a subdomain or a path does not match.
    expect(redirectMatches(registered, "https://client.example:8443/callback")).toBe(false);
    expect(redirectMatches(registered, "https://evil.example/callback")).toBe(false);
    // The requested URI must itself be acceptable: no fragment, no userinfo.
    expect(redirectMatches(registered, "http://127.0.0.1:53211/callback#x")).toBe(false);
    expect(redirectMatches(registered, "http://user:pw@127.0.0.1:53211/callback")).toBe(false);
    // A non-loopback http redirect is never matched loosely.
    expect(redirectMatches(["http://example.com/callback"], "http://example.com:81/callback")).toBe(false);
  });

  it("admits the loopback port on authorize, and a registered https client gains no loose match", () => {
    const registered = registerClient({ redirect_uris: ["http://127.0.0.1/cb", REDIRECT] }, key());
    if (!registered.ok) throw new Error("registration");
    const request = (redirect: string) => checkAuthorizationRequest({
      response_type: "code", client_id: registered.registration.client_id, redirect_uri: redirect, code_challenge: CHALLENGE, code_challenge_method: "S256",
    }, key(), ORIGIN);
    const ok = request("http://127.0.0.1:61000/cb");
    expect(ok.ok && ok.request.redirectUri).toBe("http://127.0.0.1:61000/cb");
    const refused = request("https://client.example:444/callback");
    expect(!refused.ok && refused.redirectTo).toBeNull();
  });
});

describe("P2: CIMD client ids", () => {
  it("accepts only a canonical https URL with a path on a named host", () => {
    expect(parseCimdClientId(CID)?.hostname).toBe("client.example");
    for (const bad of [
      "http://client.example/c.json", "https://client.example", "https://client.example/", "https://client.example:8443/c.json",
      "https://user:pw@client.example/c.json", "https://client.example/c.json#x", "https://client.example/a/../c.json", "https://client.example/./c.json",
      "https://127.0.0.1/c.json", "https://[::1]/c.json", "https://localhost/c.json", "https://CLIENT.example/c.json", "https://client.example/%2e%2e/c.json",
      `https://client.example/${"a".repeat(600)}`, "tvmcp_client_abc", "", 42, null,
    ]) expect(parseCimdClientId(bad), String(bad)).toBeNull();
  });

  it("reads the client from its document, fetches once, and serves the second call from cache", async () => {
    const fake = fetcher(doc());
    const first = await resolveWith(CID, fake);
    const second = await resolveWith(CID, fake);
    expect(first).toEqual({ ok: true, client: { name: "Example CLI", redirectUris: [REDIRECT] } });
    expect(second).toEqual(first);
    expect(fake.calls.map(String)).toEqual([CID]);
  });

  it("refuses a document that is not for this client id, names a secret or key auth, or has a bad redirect URI", async () => {
    const cases: Array<[string, string]> = [
      ["another client_id", doc({ client_id: "https://client.example/other.json" })],
      ["a client_secret", doc({ client_secret: "s" })],
      ["a jwks_uri", doc({ jwks_uri: "https://client.example/jwks" })],
      ["private_key_jwt", doc({ token_endpoint_auth_method: "private_key_jwt" })],
      ["no redirect_uris", doc({ redirect_uris: undefined })],
      ["a javascript: redirect", doc({ redirect_uris: ["javascript:alert(1)"] })],
      ["six redirects", doc({ redirect_uris: Array.from({ length: 6 }, (_, i) => `https://client.example/${i}`) })],
      ["not JSON", "<html>"],
      ["an array", "[]"],
    ];
    for (const [label, body] of cases) {
      resetCimdCache();
      expect(await resolveWith(CID, fetcher(body)), label).toEqual({ ok: false, code: "CIMD_DOCUMENT_INVALID" });
    }
  });

  it("refuses a redirect, a non-200, a wrong content type and an oversize document, and fetches nothing for a bad client id", async () => {
    expect(await resolveWith(CID, fetcher("", 302))).toEqual({ ok: false, code: "CIMD_REDIRECT_REFUSED" });
    resetCimdCache();
    expect(await resolveWith(CID, fetcher("{}", 404))).toEqual({ ok: false, code: "CIMD_FETCH_FAILED" });
    resetCimdCache();
    expect(await resolveWith(CID, fetcher(doc(), 200, "text/html"))).toEqual({ ok: false, code: "CIMD_FETCH_FAILED" });
    resetCimdCache();
    expect(await resolveWith(CID, fetcher(doc({ pad: "x".repeat(CIMD_MAX_BYTES) })))).toEqual({ ok: false, code: "CIMD_TOO_LARGE" });
    const never = fetcher(doc());
    expect(await resolveWith("https://127.0.0.1/c.json", never)).toEqual({ ok: false, code: "CIMD_CLIENT_ID_INVALID" });
    expect(never.calls).toEqual([]);
  });

  it("times out a document that does not answer, and the fetcher's own refusal codes pass through", async () => {
    const hang: CimdFetch = () => new Promise(() => {});
    expect(await resolveWith(CID, hang, { timeoutMs: 20 })).toEqual({ ok: false, code: "CIMD_TIMEOUT" });
    resetCimdCache();
    const refused: CimdFetch = async () => { throw new Error("CIMD_TARGET_NOT_PUBLIC"); };
    expect(await resolveWith(CID, refused)).toEqual({ ok: false, code: "CIMD_TARGET_NOT_PUBLIC" });
    resetCimdCache();
    const noisy: CimdFetch = async () => { throw new Error("connect ECONNREFUSED 10.1.2.3:443 for client.example"); };
    expect(await resolveWith(CID, noisy)).toEqual({ ok: false, code: "CIMD_FETCH_FAILED" });
  });

  it("caches a failure for 30 s only, and a success for 5 minutes", async () => {
    let at = 1_000_000;
    const failing = fetcher("{}", 500);
    await resolveWith(CID, failing, { now: () => at });
    await resolveWith(CID, failing, { now: () => at + 29_000 });
    expect(failing.calls).toHaveLength(1);
    const good = fetcher(doc());
    at += 31_000;
    expect((await resolveWith(CID, good, { now: () => at })).ok).toBe(true);
    await resolveWith(CID, good, { now: () => at + 299_000 });
    expect(good.calls).toHaveLength(1);
    await resolveWith(CID, good, { now: () => at + 301_000 });
    expect(good.calls).toHaveLength(2);
  });

  it("is a client only while the flag is on and the document's redirect_uris contain the requested one (loopback port aside)", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_CIMD_ENABLED", "true");
    await resolveWith(CID, fetcher(doc({ redirect_uris: [REDIRECT, "http://127.0.0.1/cb"] })));
    const params = { response_type: "code", client_id: CID, code_challenge: CHALLENGE, code_challenge_method: "S256" };
    const good = checkAuthorizationRequest({ ...params, redirect_uri: REDIRECT }, key(), ORIGIN);
    expect(good.ok && good.view.client.name).toBe("Example CLI");
    const loopback = checkAuthorizationRequest({ ...params, redirect_uri: "http://127.0.0.1:50505/cb" }, key(), ORIGIN);
    expect(loopback.ok).toBe(true);
    const wrong = checkAuthorizationRequest({ ...params, redirect_uri: "https://client.example/elsewhere" }, key(), ORIGIN);
    expect(!wrong.ok && [wrong.redirectTo, wrong.error]).toEqual([null, "invalid_request"]);
    vi.stubEnv("TAVONEL_REMOTE_MCP_CIMD_ENABLED", "false");
    const off = checkAuthorizationRequest({ ...params, redirect_uri: REDIRECT }, key(), ORIGIN);
    expect(!off.ok && off.error).toBe("invalid_client");
  });

  it("an unfetched client id is invalid_client, and prefetch is a no-op with the flag off or for a sealed client id", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_CIMD_ENABLED", "true");
    const params = { response_type: "code", client_id: CID, redirect_uri: REDIRECT, code_challenge: CHALLENGE, code_challenge_method: "S256" };
    const unfetched = checkAuthorizationRequest(params, key(), ORIGIN);
    expect(!unfetched.ok && unfetched.error).toBe("invalid_client");
    expect(await prefetchCimdClient("tvmcp_client_abc", { TAVONEL_REMOTE_MCP_CIMD_ENABLED: "true" })).toBeNull();
    expect(await prefetchCimdClient(CID, {})).toBeNull();
  });

  it("advertises client_id_metadata_document_supported only with the flag, beside dynamic registration", () => {
    const meta = authorizationServerMetadata(ORIGIN, { TAVONEL_REMOTE_MCP_CIMD_ENABLED: "true" });
    expect(meta.client_id_metadata_document_supported).toBe(true);
    expect(meta.registration_endpoint).toBe(`${ORIGIN}/api/mcp/oauth/register`);
    expect(authorizationServerMetadata(ORIGIN, { TAVONEL_REMOTE_MCP_CIMD_ENABLED: "1" }).client_id_metadata_document_supported).toBeUndefined();
  });

  it("the token endpoint is 401 invalid_client for a client id whose document cannot be fetched", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_CIMD_ENABLED", "true");
    // The connection's own lookup answers a private address: nothing is dialled, and the response says nothing of why.
    vi.spyOn(dns, "lookup").mockImplementation(((_host: string, _options: unknown, callback: (error: null, found: Array<{ address: string; family: number }>) => void) => callback(null, [{ address: "10.0.0.7", family: 4 }])) as never);
    const response = await token(new Request(`${ORIGIN}/api/mcp/oauth/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: CID, code: "tvmcp_code_x", code_verifier: VERIFIER }).toString(),
    }));
    const body = await response.json() as { error: string; error_description: string };
    expect([response.status, body.error]).toEqual([401, "invalid_client"]);
    expect(JSON.stringify(body)).not.toMatch(/10\.0\.0\.7|client\.example|CIMD/);
  });
});

describe("P2: the fetch is SSRF-safe", () => {
  it("judges addresses: public ones pass; loopback, private, link-local, CGNAT, documentation, multicast, mapped and unique-local do not", () => {
    for (const address of ["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) expect(isPublicAddress(address), address).toBe(true);
    for (const address of [
      "127.0.0.1", "10.0.0.1", "172.16.5.5", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "192.0.2.1", "198.51.100.1",
      "203.0.113.9", "224.0.0.1", "240.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "2001:db8::1",
      "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "not an address", "",
    ]) expect(isPublicAddress(address), address).toBe(false);
  });

  it("refuses a name that resolves to any non-public address, even beside a public one, and to nothing", async () => {
    const answering = (found: Array<{ address: string; family: number }>) => ((_host: string, _options: unknown, callback: (error: null, all: typeof found) => void) => callback(null, found)) as never;
    await expect(resolvePublic("client.example", answering([{ address: "93.184.216.34", family: 4 }]))).resolves.toHaveLength(1);
    await expect(resolvePublic("client.example", answering([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.2", family: 4 }]))).rejects.toThrow("CIMD_TARGET_NOT_PUBLIC");
    await expect(resolvePublic("client.example", answering([{ address: "169.254.169.254", family: 4 }]))).rejects.toThrow("CIMD_TARGET_NOT_PUBLIC");
    await expect(resolvePublic("client.example", answering([]))).rejects.toThrow("CIMD_TARGET_NOT_PUBLIC");
  });

  it("the production fetch dials nothing when the connection's lookup says the target is private", async () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "::1"]) {
      vi.spyOn(dns, "lookup").mockImplementation(((_host: string, _options: unknown, callback: (error: null, found: Array<{ address: string; family: number }>) => void) =>
        callback(null, [{ address, family: address.includes(":") ? 6 : 4 }])) as never);
      await expect(fetchCimdDocument(new URL("https://rebind.example/client.json")), address).rejects.toThrow(/CIMD_TARGET_NOT_PUBLIC/);
      vi.restoreAllMocks();
    }
  });
});

describe("CORS for browser-based MCP clients", () => {
  it("with the flag on: metadata is readable from any origin, token and registration take a credential-less cross-origin POST, and no route allows credentials", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_CORS", "true");
    const responses = [
      await asMetadata(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`)),
      await prMetadata(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/mcp`), { params: Promise.resolve({ resource: ["api", "mcp"] }) }),
      await register(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [REDIRECT] }) })),
      await token(new Request(`${ORIGIN}/api/mcp/oauth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })),
      await asOptions(), await prOptions(), registerOptions(), tokenOptions(),
    ];
    for (const response of responses) {
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(response.headers.get("access-control-allow-credentials")).toBeNull();
    }
    expect(responses.slice(0, 2).map((response) => response.status)).toEqual([200, 200]);
    // The token error response carries the header too, so a browser client can read invalid_request.
    expect(responses[3]!.status).toBe(400);
    expect(responses.slice(4).map((response) => response.status)).toEqual([204, 204, 204, 204]);
    expect(responses[4]!.headers.get("access-control-allow-methods")).toBe("GET, OPTIONS");
    expect(responses[6]!.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
    expect(responses[6]!.headers.get("access-control-allow-headers")).toBe("content-type");
  });

  it("with the flag off: no Access-Control header anywhere, and the preflight is a plain 204 with Allow", async () => {
    const responses = [
      await asMetadata(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`)),
      await register(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST", body: "{}" })),
      await token(new Request(`${ORIGIN}/api/mcp/oauth/token`, { method: "POST", body: "" })),
      await asOptions(), registerOptions(), tokenOptions(),
    ];
    for (const response of responses) expect([...response.headers.keys()].filter((name) => name.startsWith("access-control"))).toEqual([]);
    expect(responses.slice(3).map((response) => response.status)).toEqual([204, 204, 204]);
  });

  it("with the switch off, nothing answers (404), flag or no flag", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "");
    vi.stubEnv("TAVONEL_REMOTE_MCP_CORS", "true");
    const responses = [await asOptions(), await prOptions(), registerOptions(), tokenOptions(), await asMetadata(new Request(`${ORIGIN}/x`))];
    expect(responses.map((response) => response.status)).toEqual([404, 404, 404, 404, 404]);
    for (const response of responses) expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });
});
