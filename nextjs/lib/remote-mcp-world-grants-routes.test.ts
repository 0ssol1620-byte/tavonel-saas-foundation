import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  WO-MCP-3G: World-granular grants through the three routes that carry them -- the consent endpoint, the token endpoint and /api/mcp --
  behind TAVONEL_REMOTE_MCP_WORLD_GRANTS. The developer store, the grant store and the /api/v1 handlers are in-memory fakes; what is
  proved is this layer's contract: what it asks, what it writes, what it refuses and that off changes nothing. What a real host shows
  on the consent page, and the SQL itself (the hosted DB rehearsal), are not proved here.
*/

const MINE = "pilot-alpha";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const ORIGIN = "https://tavonel.test";
const REDIRECT = "https://client.example/oauth/callback";
const world = (digit: string) => `collection-${digit.repeat(32)}`;
const A = world("a"), B = world("b"), C = world("c");
const KEY_ID = "11111111-2222-4333-8444-555555555555";
const ALL = ["ask:read", "collections:download", "collections:read", "documents:read", "worlds:read"];

type Row = { keyId: string; name: string; prefix: string; scopes: string[]; createdAt: string; expiresAt: string | null; lastUsedAt: null; revokedAt: string | null; userId: string };

const mocks = vi.hoisted(() => ({
  createKey: vi.fn(), listKeys: vi.fn(), getKey: vi.fn(), revokeKey: vi.fn(), authenticate: vi.fn(),
  session: vi.fn(), sessionProduct: vi.fn(),
  readGrant: vi.fn(), createGrant: vi.fn(), worlds: vi.fn(), groups: vi.fn(),
  toolCall: vi.fn(async () => null), timing: vi.fn(async () => "not_recorded"),
  seen: [] as Array<{ kind: string; url: string }>,
  owned: [] as string[],
}));
vi.mock("@/lib/supabase-admin", () => ({
  readSupabaseAdminConfig: () => ({ url: "https://db.test", serviceRoleKey: "x" }),
  supabaseAdminRequest: async () => Response.json([]),
}));
vi.mock("@/lib/developer-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./developer-store")>()),
  createDeveloperApiKey: mocks.createKey, listRecentRemoteMcpKeys: mocks.listKeys, getRemoteMcpKey: mocks.getKey,
  revokeDeveloperApiKey: mocks.revokeKey, authenticateDeveloperApiKey: mocks.authenticate,
}));
vi.mock("@/lib/self-service-trial", async (importOriginal) => ({ ...(await importOriginal<typeof import("./self-service-trial")>()), authorizeFoundationSessionProduct: mocks.sessionProduct }));
vi.mock("@/lib/developer-auth", async (importOriginal) => ({ ...(await importOriginal<typeof import("./developer-auth")>()), requireFoundationSession: mocks.session }));
vi.mock("@/lib/world-store", () => ({ listFoundationActiveWorlds: mocks.worlds }));
vi.mock("@/lib/member-source-scope", async (importOriginal) => ({ ...(await importOriginal<typeof import("./member-source-scope")>()), collectionSourceGroups: mocks.groups }));
vi.mock("@/lib/remote-mcp-world-grants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./remote-mcp-world-grants")>()), readWorldGrant: mocks.readGrant, createWorldGrant: mocks.createGrant,
}));
vi.mock("@/lib/operations-alert-triggers", async (importOriginal) => ({ ...(await importOriginal<typeof import("./operations-alert-triggers")>()), recordMcpToolCall: mocks.toolCall }));
vi.mock("@/lib/operations-e2e-timing", async (importOriginal) => ({ ...(await importOriginal<typeof import("./operations-e2e-timing")>()), recordFirstMcpAnswerTiming: mocks.timing }));
// The /api/v1 handlers the tools reach: one workspace that owns `mocks.owned`; any other id is not found, whoever asks.
vi.mock("../app/api/v1/collections/route", () => ({
  GET: async (request: Request) => {
    mocks.seen.push({ kind: "list", url: request.url });
    const query = new URL(request.url).searchParams;
    const limit = Number(query.get("limit") ?? 25);
    const cursor = query.get("cursor");
    const after = [...mocks.owned].sort().filter((id) => cursor === null || id > cursor);
    const page = after.slice(0, limit);
    return Response.json({ code: "COLLECTIONS_LISTED", collections: page.map((collectionId) => ({ collectionId, manifestDigest: `sha256:${"1".repeat(64)}`, revision: 1, updatedAt: "2026-12-01T00:00:00.000Z" })), page: { limit, cursor, nextCursor: after.length > limit ? page[page.length - 1] : null } });
  },
}));
// WO-E2E-10: the source list route, as the workspace holds it: four sources, one of them in no World, and a `partial` that names two. It answers only
// inside the grant's source-list read (the one place developer-auth lets a World-limited key past documents:read), as the real route would.
// The route also names its storage keys; O-13: none of them, and no `workspaceId`, may reach the AI host.
const STORAGE_KEYS = ["sanitizedKey", "ocrJsonKey", "cdrReceiptKey", "ocrReviewKey"];
const SOURCE_ROWS = ["d1", "d2", "d3", "d4"].map((n) => ({ documentId: `0000000${n.slice(1)}-0000-4000-8000-00000000000${n.slice(1)}`, versionKey: `v-${n}`, processingState: "ready", ...Object.fromEntries(STORAGE_KEYS.map((key) => [key, `immutable/${MINE}/${MINE}/${n}/${key}`])) }));
vi.mock("../app/api/v1/documents/route", () => ({
  GET: async (request: Request) => {
    const { insideWorldSourceListing } = await import("./remote-mcp-dispatch");
    mocks.seen.push({ kind: insideWorldSourceListing() ? "sources-in-grant" : "sources", url: request.url });
    return Response.json({ code: "OK", workspaceId: MINE, documents: SOURCE_ROWS, total: SOURCE_ROWS.length, partial: { documentIds: [SOURCE_ROWS[2]!.documentId, SOURCE_ROWS[3]!.documentId], truncated: false } });
  },
}));
vi.mock("../app/api/v1/world/[id]/route", () => ({
  GET: async (request: Request, context: { params: Promise<{ id: string }> }) => {
    const { id } = await context.params;
    mocks.seen.push({ kind: "world", url: request.url });
    return mocks.owned.includes(id) ? Response.json({ code: "OK", model: { world: { id } } }) : Response.json({ code: "WORLD_NOT_FOUND" }, { status: 404 });
  },
}));
vi.mock("../app/api/v1/collections/[id]/search/route", () => ({
  POST: async (request: Request, context: { params: Promise<{ id: string }> }) => {
    const { id } = await context.params;
    mocks.seen.push({ kind: "search", url: request.url });
    return mocks.owned.includes(id)
      ? Response.json({ code: "SEARCH_EMPTY", retrievalPath: "compiled-retrieval-v1", degradations: [], activeWorld: { manifestDigest: `sha256:${"1".repeat(64)}`, revision: 1, worldStateId: "ws" }, contextPacket: { worldId: id, worldVersion: "v1", retrievalProfile: "p", question: "q", items: [], heldConflicts: [], abstentionReasons: [] } })
      : Response.json({ code: "WORLD_NOT_FOUND" }, { status: 404 });
  },
}));

import { POST as register } from "../app/api/mcp/oauth/register/route";
import { POST as authorizeRoute } from "../app/api/mcp/oauth/authorize/route";
import { POST as token } from "../app/api/mcp/oauth/token/route";
import { POST as mcp } from "../app/api/mcp/route";
import { GET as authorizationServer } from "../app/.well-known/oauth-authorization-server/route";

const VERIFIER = "remote-mcp-pkce-verifier-0123456789-abcdefghij";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
let rows: Row[];
const sessionPrincipal = { kind: "session", workspaceKey: MINE, userId: USER, scopes: [], accessSource: "paid", authorizationRevision: 4, workspaceRole: "owner" };

const postAuthorize = async (body: unknown, signedIn = true) => {
  // Only the decisions that ask for a session queue one: a queued answer that is never read would leak into the next call.
  const asks = (body as { decision?: string }).decision !== "describe" && !(!remoteMcpFlag() && (body as { decision?: string }).decision === "worlds");
  if (asks) mocks.session.mockResolvedValueOnce(signedIn ? { ok: true, principal: sessionPrincipal } : { ok: false, code: "AUTH_REQUIRED", status: 401 });
  const response = await authorizeRoute(new Request(`${ORIGIN}/api/mcp/oauth/authorize`, { method: "POST", headers: { authorization: "Bearer session" }, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};
const postToken = async (fields: Record<string, string>) => {
  const response = await token(new Request(`${ORIGIN}/api/mcp/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }));
  return { status: response.status, body: await response.json() as Record<string, string | number> };
};
async function client(name = "Host agent") {
  const response = await register(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST", body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) }));
  return (await response.json() as { client_id: string }).client_id;
}
const request = (clientId: string, scope?: string) => ({
  response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: CHALLENGE, code_challenge_method: "S256", state: "s",
  resource: `${ORIGIN}/api/mcp`, ...(scope ? { scope } : {}),
});
const approve = (clientId: string, extra: Record<string, unknown> = {}, scope?: string) => postAuthorize({ decision: "approve", request: request(clientId, scope), ...extra });
const codeOf = (answer: { body: Record<string, unknown> }) => new URL(answer.body.redirectTo as string).searchParams.get("code")!;
const redeem = (clientId: string, code: string) => postToken({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: VERIFIER, redirect_uri: REDIRECT });
const refresh = (clientId: string, refreshToken: string) => postToken({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken });
const on = () => vi.stubEnv("TAVONEL_REMOTE_MCP_WORLD_GRANTS", "true");
const remoteMcpFlag = () => process.env.TAVONEL_REMOTE_MCP_WORLD_GRANTS === "true";

beforeEach(() => {
  vi.clearAllMocks();
  rows = [];
  mocks.seen = [];
  mocks.owned = [A, B, C];
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_REFRESH_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", randomBytes(24).toString("hex"));
  vi.stubEnv("TAVONEL_REMOTE_MCP_COHORT", MINE);
  mocks.sessionProduct.mockResolvedValue({ ok: true, access: { source: "paid", accessPlan: "studio_access", billingExempt: false, expiresAt: null } });
  mocks.worlds.mockImplementation(async (_workspace: string, options: { limit?: number; cursor?: string | null } = {}) => {
    const after = [...mocks.owned].sort().filter((id) => !options.cursor || id > options.cursor);
    const limit = options.limit ?? 25;
    const page = after.slice(0, limit);
    return { ok: true, worlds: page.map((collectionId) => ({ collectionId, manifestDigest: `sha256:${"1".repeat(64)}`, revision: 2, updatedAt: "2026-12-01T00:00:00.000Z" })), nextCursor: after.length > limit ? page[page.length - 1] : null };
  });
  mocks.createKey.mockImplementation(async (input: { name: string; scopes: string[]; expiresAt: string }) => {
    const row: Row = { keyId: `key-${rows.length + 1}`, name: input.name, prefix: "p", scopes: input.scopes, createdAt: new Date().toISOString(), expiresAt: input.expiresAt, lastUsedAt: null, revokedAt: null, userId: USER };
    rows.push(row);
    return { ok: true, key: { keyId: row.keyId }, token: `tvnl_mcp_${randomBytes(12).toString("hex")}` };
  });
  mocks.listKeys.mockImplementation(async () => ({ ok: true, keys: [...rows].reverse() }));
  mocks.getKey.mockImplementation(async (_w: string, _u: string, keyId: string) => ({ ok: true, key: rows.find((row) => row.keyId === keyId) ?? null }));
  mocks.revokeKey.mockImplementation(async (_w: string, _u: string, _a: number, keyId: string) => {
    const row = rows.find((entry) => entry.keyId === keyId);
    if (row) row.revokedAt = new Date().toISOString();
    return { ok: true };
  });
  mocks.createGrant.mockResolvedValue({ ok: true });
  mocks.readGrant.mockResolvedValue({ ok: true, state: "none" });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

/* ===================================================== flag off: nothing changes */

describe("with the flag unset, or set to anything but exactly true, the routes are what they were", () => {
  async function transcript() {
    mocks.createGrant.mockClear();
    const id = await client();
    const described = await postAuthorize({ decision: "describe", request: request(id) }, false);
    const worlds = await postAuthorize({ decision: "worlds", request: request(id) });
    // A request that names Worlds is today's request: the field is not read.
    const granted = await approve(id, { worldIds: [A] });
    const exchanged = await redeem(id, codeOf(granted));
    const refreshed = await refresh(id, exchanged.body.refresh_token as string);
    return { described, worlds, grantedStatus: granted.status, exchanged: { status: exchanged.status, scope: exchanged.body.scope, keys: Object.keys(exchanged.body).sort() }, refreshedStatus: refreshed.status, names: rows.map((row) => row.name.replace(/~[0-9a-f]{12} #.*/, "~tag #")), scopes: rows.map((row) => row.scopes) };
  }

  it("describes, refuses the worlds decision, mints a legacy key and writes no grant", async () => {
    const baseline = await transcript();
    expect(baseline.described.body).not.toHaveProperty("worldGrants");
    expect(baseline.worlds).toEqual({ status: 400, body: { code: "AUTHORIZATION_DECISION_INVALID" } });
    expect(baseline.grantedStatus).toBe(200);
    expect(baseline.exchanged.scope).toBe(ALL.join(" "));
    expect(baseline.names[0]).toBe("MCP: Host agent ~tag #");
    expect(baseline.names.join()).not.toContain("[Worlds]");
    expect(mocks.createGrant).not.toHaveBeenCalled();
    expect(mocks.readGrant).not.toHaveBeenCalled();
    expect(mocks.worlds).not.toHaveBeenCalled();
    expect(baseline.refreshedStatus).toBe(200);
  });

  it("is the same transcript for every spelling that is not exactly true", async () => {
    const baseline = await transcript();
    for (const value of ["", "TRUE", "True", "1", "yes", " true", "true ", "false"]) {
      rows = [];
      vi.stubEnv("TAVONEL_REMOTE_MCP_WORLD_GRANTS", value);
      expect(await transcript(), JSON.stringify(value)).toEqual(baseline);
      expect(mocks.readGrant).not.toHaveBeenCalled();
    }
  });

  it("serves /api/mcp without reading a grant, for a key with no mark or with one (rollback is documented, not silent)", async () => {
    mocks.authenticate.mockResolvedValue({ ok: true, principal: { kind: "api-key", keyId: KEY_ID, workspaceKey: MINE, userId: USER, scopes: ALL, authorizationRevision: 4 } });
    const response = await mcp(new Request(`${ORIGIN}/api/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer tvnl_mcp_x" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_worlds", arguments: {} } }) }));
    expect(response.status).toBe(200);
    expect(mocks.readGrant).not.toHaveBeenCalled();
    expect(JSON.stringify(await response.json())).toContain(C);
  });

  it("advertises nothing new in the authorization server metadata", async () => {
    const read = async () => await (await authorizationServer(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))).json();
    const off = await read();
    on();
    expect(await read()).toEqual(off);
  });
});

/* ===================================================================== consent */

describe("the consent endpoint with the flag on", () => {
  beforeEach(on);

  it("tells the page it may offer Worlds, and nothing else changes in the describe answer", async () => {
    const id = await client();
    const described = await postAuthorize({ decision: "describe", request: request(id) }, false);
    expect(described.body).toMatchObject({ code: "AUTHORIZATION_REQUEST_VALID", worldGrants: true });
    vi.stubEnv("TAVONEL_REMOTE_MCP_WORLD_GRANTS", "");
    const plain = await postAuthorize({ decision: "describe", request: request(id) }, false);
    const { worldGrants: _removed, ...rest } = described.body;
    expect(plain.body).toEqual(rest);
  });

  it("lists the signed-in workspace's Worlds in the public shape, with the purposes and retention it will store", async () => {
    const id = await client();
    const answer = await postAuthorize({ decision: "worlds", request: request(id) });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ code: "AUTHORIZATION_WORLDS", truncated: false, maxDays: 90 });
    expect((answer.body.worlds as Array<Record<string, unknown>>).map((entry) => Object.keys(entry).sort())).toEqual([["revision", "updatedAt", "worldId"], ["revision", "updatedAt", "worldId"], ["revision", "updatedAt", "worldId"]]);
    expect(answer.body.scopes).toEqual(["ask:read", "collections:download", "collections:read", "worlds:read"]);
    expect((answer.body.purposes as string[]).length).toBe(4);
    expect(answer.body.retention).toEqual(expect.arrayContaining([expect.stringMatching(/never your question or any document text/), expect.stringMatching(/No writing/)]));
    expect(JSON.stringify(answer.body)).not.toMatch(/sha256|pilot-/i);
  });

  it("refuses the worlds decision to a person who is not signed in, and says 503 when the store cannot list", async () => {
    const id = await client();
    expect((await postAuthorize({ decision: "worlds", request: request(id) }, false)).status).toBe(401);
    mocks.worlds.mockResolvedValue({ ok: false, code: "WORLD_STORE_READ_FAILED" });
    const down = await postAuthorize({ decision: "worlds", request: request(id) });
    expect(down).toEqual({ status: 503, body: { code: "WORLD_GRANT_UNAVAILABLE" } });
  });

  it("refuses a selection that is malformed, empty, repeated, not this workspace's, or that the store cannot confirm", async () => {
    const id = await client();
    for (const worldIds of [[], [A, A], ["collection-xyz"], "a", [world("9")]]) {
      const refused = await approve(id, { worldIds });
      expect(refused.status, JSON.stringify(worldIds)).toBe(400);
      expect(refused.body).toEqual({ code: "WORLD_SELECTION_INVALID" });
    }
    mocks.worlds.mockResolvedValue({ ok: false, code: "WORLD_STORE_READ_FAILED" });
    expect(await approve(id, { worldIds: [A] })).toEqual({ status: 503, body: { code: "WORLD_GRANT_UNAVAILABLE" } });
    // documents:read alone cannot be limited to Worlds: nothing would be left to grant.
    mocks.worlds.mockClear();
    expect(await approve(id, { worldIds: [A] }, "documents:read")).toEqual({ status: 400, body: { code: "WORLD_GRANT_SCOPE_EMPTY" } });
  });

  it("issues a code that names the Worlds, with documents:read left out", async () => {
    const id = await client();
    const answer = await approve(id, { worldIds: [B, A] });
    expect(answer.status).toBe(200);
    const exchanged = await redeem(id, codeOf(answer));
    expect(exchanged.status).toBe(200);
    expect(String(exchanged.body.scope).split(" ").sort()).toEqual(["ask:read", "collections:download", "collections:read", "worlds:read"]);
    expect(mocks.createGrant).toHaveBeenCalledTimes(1);
    expect(mocks.createGrant.mock.calls[0]![0]).toMatchObject({
      workspaceKey: MINE, userId: USER, worldIds: [A, B], authorizationRevision: 4, entitlement: "paid", keyId: "key-1",
      scopes: ["ask:read", "collections:download", "collections:read", "worlds:read"],
    });
    const ends = Date.parse(mocks.createGrant.mock.calls[0]![0].expiresAt);
    expect(ends - Date.now()).toBeGreaterThan(89 * 86_400_000);
    expect(ends - Date.now()).toBeLessThanOrEqual(90 * 86_400_000);
    expect(rows[0]!.name).toMatch(/^MCP: Host agent \[Worlds\] ~[0-9a-f]{12} #/);
    expect(rows[0]!.name.length).toBeLessThanOrEqual(80);
  });

  it("issues today's grant when the request names no World, flag on", async () => {
    const id = await client();
    const exchanged = await redeem(id, codeOf(await approve(id)));
    expect(exchanged.status).toBe(200);
    expect(exchanged.body.scope).toBe(ALL.join(" "));
    expect(rows[0]!.name).toMatch(/^MCP: Host agent ~[0-9a-f]{12} #/);
    expect(mocks.createGrant).not.toHaveBeenCalled();
  });
});

/* ======================================================================= token */

describe("the token endpoint with the flag on", () => {
  beforeEach(on);

  it("never leaves a key without its row: a failed write revokes the key and answers 503 with no token", async () => {
    const id = await client();
    const code = codeOf(await approve(id, { worldIds: [A] }));
    mocks.createGrant.mockResolvedValue({ ok: false, code: "WORLD_GRANT_UNAVAILABLE" });
    const failed = await redeem(id, code);
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ error: "temporarily_unavailable", error_description: "WORLD_GRANT_UNAVAILABLE" });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.revokedAt).not.toBeNull();
    expect(JSON.stringify(failed.body)).not.toContain("tvnl_mcp_");
  });

  it("redeems no code that names Worlds once the flag is off, so a rollback never turns a narrow consent into a broad key", async () => {
    const id = await client();
    const code = codeOf(await approve(id, { worldIds: [A] }));
    vi.stubEnv("TAVONEL_REMOTE_MCP_WORLD_GRANTS", "");
    const refused = await redeem(id, code);
    expect(refused).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect(rows).toHaveLength(0);
  });

  it("refreshes from the live row of the key it rotates: narrowed stays narrowed, the end is not extended", async () => {
    const id = await client();
    const first = await redeem(id, codeOf(await approve(id, { worldIds: [A, B] })));
    const refreshToken = first.body.refresh_token as string;
    // Meanwhile the row was narrowed to A, and ends in a week.
    const ends = new Date(Date.now() + 7 * 86_400_000).toISOString();
    mocks.readGrant.mockResolvedValue({ ok: true, state: "active", grant: { worldIds: [A], expiresAt: ends, grantRevision: 2 } });
    mocks.createGrant.mockClear();
    const second = await refresh(id, refreshToken);
    expect(second.status).toBe(200);
    expect(mocks.readGrant).toHaveBeenCalledWith(MINE, "key-1");
    expect(mocks.createGrant.mock.calls[0]![0]).toMatchObject({ keyId: "key-2", worldIds: [A], expiresAt: ends });
    expect(rows[1]!.name).toMatch(/\[Worlds\] ~/);
    expect(rows[0]!.revokedAt).not.toBeNull();
  });

  it("refuses a refresh whose row has ended, is gone, or cannot be read, and mints nothing", async () => {
    const id = await client();
    const refreshToken = (await redeem(id, codeOf(await approve(id, { worldIds: [A] })))).body.refresh_token as string;
    for (const answer of [{ ok: true, state: "expired" }, { ok: true, state: "none" }, { ok: true, state: "missing" }] as const) {
      mocks.readGrant.mockResolvedValue(answer);
      const refused = await refresh(id, refreshToken);
      expect(refused, answer.state).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    }
    mocks.readGrant.mockResolvedValue({ ok: false, code: "WORLD_GRANT_UNAVAILABLE" });
    expect(await refresh(id, refreshToken)).toMatchObject({ status: 503, body: { error: "temporarily_unavailable" } });
    expect(rows).toHaveLength(1);
  });

  it("refreshes a legacy token without touching the grant store", async () => {
    const id = await client();
    const first = await redeem(id, codeOf(await approve(id)));
    expect((await refresh(id, first.body.refresh_token as string)).status).toBe(200);
    expect(mocks.readGrant).not.toHaveBeenCalled();
    expect(mocks.createGrant).not.toHaveBeenCalled();
  });
});

/* ====================================================================== /api/mcp */

describe("a key limited to Worlds is never read as unrestricted (fail closed on flag or store)", () => {
  const principal = (limited: boolean) => ({ ok: true, principal: { kind: "api-key", audience: "mcp", keyId: KEY_ID, workspaceKey: MINE, userId: USER, scopes: ALL, authorizationRevision: 4, ...(limited ? { worldLimited: true } : {}) } });
  const callList = async () => {
    const response = await mcp(new Request(`${ORIGIN}/api/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer tvnl_mcp_x" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_worlds", arguments: {} } }) }));
    return { status: response.status, body: JSON.stringify(await response.json()) };
  };
  it("refuses a limited key whenever the flag is not exactly true, and reads nothing", async () => {
    mocks.authenticate.mockResolvedValue(principal(true));
    for (const value of [undefined, "", "TRUE", "1", "false", "yes"]) {
      vi.stubEnv("TAVONEL_REMOTE_MCP_WORLD_GRANTS", value as string);
      const answer = await callList();
      expect(answer.status, String(value)).toBe(403);
      expect(answer.body).toContain("ACCESS_DENIED");
      for (const id of [A, B, C]) expect(answer.body).not.toContain(id);
    }
    expect(mocks.seen).toEqual([]);
  });
  it("leaves a key that was never limited exactly as it was, flag off", async () => {
    mocks.authenticate.mockResolvedValue(principal(false));
    const answer = await callList();
    expect(answer.status).toBe(200);
    for (const id of [A, B, C]) expect(answer.body).toContain(id);
    expect(mocks.readGrant).not.toHaveBeenCalled();
  });
  it("refuses a limited key when the store errors or has no row, flag on, never answering with the whole workspace", async () => {
    on();
    mocks.authenticate.mockResolvedValue(principal(true));
    mocks.readGrant.mockResolvedValue({ ok: false, code: "WORLD_GRANT_UNAVAILABLE" });
    expect((await callList()).status).toBe(503);
    mocks.readGrant.mockResolvedValue({ ok: true, state: "none" });
    expect((await callList()).status).toBe(403);
    mocks.readGrant.mockResolvedValue({ ok: true, state: "missing" });
    expect((await callList()).status).toBe(403);
    expect(mocks.seen).toEqual([]);
  });
  it("refuses the refresh of a limited grant when the flag is off or the store errors", async () => {
    on();
    const id = await client();
    const refreshToken = (await redeem(id, codeOf(await approve(id, { worldIds: [A] })))).body.refresh_token as string;
    vi.stubEnv("TAVONEL_REMOTE_MCP_WORLD_GRANTS", "");
    expect(await refresh(id, refreshToken)).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    on();
    mocks.readGrant.mockResolvedValue({ ok: false, code: "WORLD_GRANT_UNAVAILABLE" });
    expect((await refresh(id, refreshToken)).status).toBe(503);
    expect(rows).toHaveLength(1);
  });
  it("keeps the developer store's mark equal to the one the grant module writes into key names", async () => {
    const { WORLD_LIMITED_KEY_MARK } = await vi.importActual<typeof import("./developer-store")>("./developer-store");
    const { WORLD_GRANT_NAME_MARK, worldGrantKeyName } = await import("./remote-mcp-world-grants");
    expect(WORLD_LIMITED_KEY_MARK).toBe(`${WORLD_GRANT_NAME_MARK} ~`);
    expect(worldGrantKeyName("Claude", "0123456789ab", "A".repeat(22))).toContain(WORLD_LIMITED_KEY_MARK);
  });
});

describe("/api/mcp with a token limited to Worlds", () => {
  beforeEach(() => {
    on();
    mocks.authenticate.mockResolvedValue({ ok: true, principal: { kind: "api-key", keyId: KEY_ID, workspaceKey: MINE, userId: USER, scopes: ALL, authorizationRevision: 4 } });
  });
  const send = (method: string, params?: Record<string, unknown>) => mcp(new Request(`${ORIGIN}/api/mcp`, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer tvnl_mcp_x" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await send("tools/call", { name, arguments: args });
    return { status: response.status, body: await response.json() as { result?: { isError?: boolean; content: Array<{ text: string }> }; error?: { message: string; data?: { code: string } } } };
  };
  const text = (answer: Awaited<ReturnType<typeof call>>) => answer.body.result?.content[0]?.text ?? "";
  const active = (worldIds: string[], expiresAt = new Date(Date.now() + 86_400_000).toISOString()) => mocks.readGrant.mockResolvedValue({ ok: true, state: "active", grant: { worldIds, expiresAt, grantRevision: 1 } });

  it("a key with no grant and no mark reads the whole workspace, as before", async () => {
    const answer = await call("list_worlds");
    expect(answer.status).toBe(200);
    for (const id of [A, B, C]) expect(text(answer)).toContain(id);
    expect(mocks.readGrant).toHaveBeenCalledWith(MINE, KEY_ID);
  });

  it("lists only the granted Worlds and reads only those", async () => {
    active([B]);
    const listed = await call("list_worlds");
    expect(text(listed)).toContain(B);
    expect(text(listed)).not.toContain(A);
    expect(text(listed)).not.toContain(C);
    expect(text(await call("get_world", { collectionId: B }))).not.toMatch(/API_ERROR/);
    expect(text(await call("search_world", { collectionId: B, query: "payment terms" }))).not.toMatch(/API_ERROR/);
  });

  it("answers a World outside the grant exactly as it answers one that does not exist", async () => {
    active([B]);
    const outside = await call("get_world", { collectionId: A });
    const absent = await call("get_world", { collectionId: world("9") });
    expect(outside.body.result?.isError).toBe(true);
    expect(text(outside)).toBe(text(absent));
    expect(text(outside)).toMatch(/^API_ERROR_404: WORLD_NOT_FOUND/);
    const search = await call("search_world", { collectionId: C, query: "payment terms" });
    expect(text(search)).toMatch(/^API_ERROR_404: WORLD_NOT_FOUND/);
    // The route behind it was asked about a World that cannot exist, never about the one the caller named.
    expect(mocks.seen.some((entry) => entry.url.includes(A) || entry.url.includes(C))).toBe(false);
  });

  it("keeps the compile job read out of a grant (it belongs to no World), flag on", async () => {
    active([B]);
    const { guardWorldDispatch } = await import("./remote-mcp-world-grants");
    const refused = await guardWorldDispatch([B], async () => Response.json({}), { workspaceKey: MINE, groups: mocks.groups })(`${ORIGIN}/api/compile-jobs/job-1`, { method: "GET" });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ code: "ACCESS_DENIED" });
    expect(mocks.seen).toEqual([]);
  });

  it("answers get_compile_status to a World-limited token as ACCESS_DENIED, not as a missing job", async () => {
    active([B]);
    vi.stubEnv("TAVONEL_REMOTE_MCP_STAGE3_TOOLS", "true");
    const answer = await call("get_compile_status", { job_id: "cjob-" + "a".repeat(32) });
    expect(answer.status).toBe(200);
    expect(answer.body.result?.isError).toBe(true);
    expect(text(answer)).toMatch(/^ACCESS_DENIED/);
    expect(text(answer)).not.toContain("NOT_FOUND");
    // The compile-job route was never reached: the grant's dispatcher refused the path first.
    expect(mocks.seen.some((entry) => entry.url.includes("/compile-jobs/"))).toBe(false);
  });

  it("refuses a key that carries the mark and has no row, an ended grant, and a store that cannot answer, and says which only in codes", async () => {
    mocks.readGrant.mockResolvedValue({ ok: true, state: "missing" });
    const missing = await call("list_worlds");
    expect(missing.status).toBe(403);
    expect(missing.body.error?.data?.code).toBe("ACCESS_DENIED");
    mocks.readGrant.mockResolvedValue({ ok: true, state: "expired" });
    const expired = await send("tools/call", { name: "list_worlds", arguments: {} });
    expect(expired.status).toBe(401);
    expect(expired.headers.get("www-authenticate")).toMatch(/invalid_token/);
    mocks.readGrant.mockResolvedValue({ ok: false, code: "WORLD_GRANT_UNAVAILABLE" });
    const down = await call("list_worlds");
    expect(down.status).toBe(503);
    expect(down.body.error?.data?.code).toBe("WORLD_GRANT_UNAVAILABLE");
    expect(mocks.seen).toEqual([]);
  });

  it("reads the grant on every call and caches nothing: a revoke or an end binds the very next call", async () => {
    active([B]);
    expect((await call("get_world", { collectionId: B })).status).toBe(200);
    mocks.readGrant.mockResolvedValue({ ok: true, state: "expired" });
    expect((await send("tools/call", { name: "get_world", arguments: { collectionId: B } })).status).toBe(401);
    // A grant narrowed between two calls is narrower on the second.
    active([B, C]);
    expect(text(await call("get_world", { collectionId: C }))).not.toMatch(/API_ERROR/);
    active([B]);
    expect(text(await call("get_world", { collectionId: C }))).toMatch(/API_ERROR_404/);
    expect(mocks.readGrant).toHaveBeenCalledTimes(4);
  });

  it("keeps parallel calls apart: each reads its own grant", async () => {
    mocks.readGrant.mockImplementation(async (_workspace: string, keyId: string) => ({ ok: true, state: "active", grant: { worldIds: [keyId === KEY_ID ? A : B], expiresAt: new Date(Date.now() + 86_400_000).toISOString(), grantRevision: 1 } }));
    const results = await Promise.all(Array.from({ length: 20 }, (_, n) => call("get_world", { collectionId: n % 2 === 0 ? A : B })));
    results.forEach((answer, n) => expect(text(answer), String(n)).toMatch(n % 2 === 0 ? /^(?!API_ERROR)/ : /^API_ERROR_404/));
  });

  it("does not read a grant to answer initialize or tools/list", async () => {
    expect((await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } })).status).toBe(200);
    expect((await send("tools/list")).status).toBe(200);
    expect(mocks.readGrant).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ WO-E2E-10 */

describe("list_sources for a token limited to Worlds (the source list the grant's own Worlds hold)", () => {
  const [D1, D2, D3, D4] = SOURCE_ROWS.map((row) => row.documentId) as [string, string, string, string];
  const GRANT_SCOPES = ["ask:read", "collections:download", "collections:read", "worlds:read"];
  const key = (scopes: string[], limited = true) => ({ ok: true, principal: { kind: "api-key", audience: "mcp", keyId: KEY_ID, workspaceKey: MINE, userId: USER, scopes, authorizationRevision: 4, ...(limited ? { worldLimited: true } : {}) } });
  const send = (method: string, params?: Record<string, unknown>) => mcp(new Request(`${ORIGIN}/api/mcp`, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer tvnl_mcp_x" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  }));
  const sources = async () => {
    const response = await send("tools/call", { name: "list_sources", arguments: {} });
    const body = await response.json() as { result?: { isError?: boolean; content: Array<{ text: string }>; structuredContent?: { documents?: Array<{ documentId: string }>; partial?: { documentIds: string[]; truncated: boolean } } }; error?: { data?: { code: string } } };
    return { status: response.status, body, text: body.result?.content[0]?.text ?? "", ids: (JSON.parse(body.result?.content[0]?.text.startsWith("{") ? body.result.content[0].text : "{}") as { documents?: Array<{ documentId: string }> }).documents?.map((row) => row.documentId) };
  };
  const active = (worldIds: string[]) => mocks.readGrant.mockResolvedValue({ ok: true, state: "active", grant: { worldIds, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), grantRevision: 1 } });
  beforeEach(() => {
    on();
    mocks.authenticate.mockResolvedValue(key(GRANT_SCOPES));
    // World A holds source 1, World B source 2 and 3 (one carrier each), World C none; source 4 is in no World.
    const held: Record<string, string[][] | null> = { [A]: [[D1]], [B]: [[D2], [D3]], [C]: null };
    mocks.groups.mockImplementation(async (_workspace: string, worldId: string) => held[worldId] ?? null);
  });

  it("sends no storage key and no workspaceId, to a World-limited token or an unrestricted one (O-13)", async () => {
    const check = async (ids: string[]) => {
      const response = await send("tools/call", { name: "list_sources", arguments: {} });
      const raw = await response.text();
      // The whole reply: the text block and structuredContent alike.
      for (const hidden of [...STORAGE_KEYS, "workspaceId", "immutable/", MINE]) expect(raw).not.toContain(hidden);
      const { result } = JSON.parse(raw) as { result: { content: Array<{ text: string }> } };
      const rows = (JSON.parse(result.content[0]!.text) as { documents: unknown[] }).documents;
      expect(rows).toEqual(ids.map((documentId) => ({ documentId, versionKey: SOURCE_ROWS.find((row) => row.documentId === documentId)!.versionKey, processingState: "ready" })));
    };
    active([A]);
    await check([D1]);
    mocks.authenticate.mockResolvedValue(key(ALL, false));
    mocks.readGrant.mockResolvedValue({ ok: true, state: "none" });
    await check([D1, D2, D3, D4]);
  });

  it("answers from the granted Worlds' sources only, through a key that does not hold documents:read", async () => {
    active([A]);
    const answer = await sources();
    expect(answer.status).toBe(200);
    expect(answer.ids).toEqual([D1]);
    for (const other of [D2, D3, D4]) expect(answer.text).not.toContain(other);
    // The route was read once, inside the grant's own source-list read, and nowhere else.
    expect(mocks.seen).toEqual([{ kind: "sources-in-grant", url: expect.stringContaining("/api/v1/documents") }]);
    expect(mocks.groups).toHaveBeenCalledTimes(1);
    expect(mocks.groups).toHaveBeenCalledWith(MINE, A);
  });

  it("carries no total, no count and no id of another World: the partial keeps only the granted ids", async () => {
    active([B]);
    const answer = await sources();
    expect(answer.ids).toEqual([D2, D3]);
    expect(answer.text).not.toContain(D1);
    expect(answer.text).not.toContain(D4);
    expect(answer.text).not.toContain("total");
    expect(JSON.parse(answer.text).partial).toEqual({ documentIds: [D3], truncated: false });
  });

  it("answers a World with no readable package, and a source in no World, with nothing, as an id nobody has", async () => {
    active([C]);
    const none = await sources();
    expect(none.status).toBe(200);
    expect(none.ids).toEqual([]);
    expect(none.text).not.toContain(D4);
    expect(JSON.parse(none.text).partial).toBeUndefined();
  });

  it("reads the grant and the Worlds' sources on every call: a narrowed grant lists less on the very next call", async () => {
    active([A, B]);
    expect((await sources()).ids).toEqual([D1, D2, D3]);
    active([B]);
    expect((await sources()).ids).toEqual([D2, D3]);
    expect(mocks.groups).toHaveBeenCalledTimes(3);
  });

  it("refuses, never lists short, when the Worlds' sources cannot be read", async () => {
    active([A, B]);
    mocks.groups.mockImplementation(async (_workspace: string, worldId: string) => (worldId === B ? "unavailable" : [[D1]]));
    const answer = await sources();
    expect(answer.body.result?.isError).toBe(true);
    expect(answer.text).toMatch(/^API_ERROR_503: WORLD_GRANT_UNAVAILABLE/);
    expect(mocks.seen).toEqual([]);
  });

  it("fails closed on an ended grant, a missing row and a store that cannot answer, and never reaches the source list", async () => {
    mocks.readGrant.mockResolvedValue({ ok: true, state: "expired" });
    expect((await send("tools/call", { name: "list_sources", arguments: {} })).status).toBe(401);
    mocks.readGrant.mockResolvedValue({ ok: true, state: "missing" });
    expect((await send("tools/call", { name: "list_sources", arguments: {} })).status).toBe(403);
    mocks.readGrant.mockResolvedValue({ ok: true, state: "none" });
    expect((await send("tools/call", { name: "list_sources", arguments: {} })).status).toBe(403);
    mocks.readGrant.mockResolvedValue({ ok: false, code: "WORLD_GRANT_UNAVAILABLE" });
    expect((await send("tools/call", { name: "list_sources", arguments: {} })).status).toBe(503);
    expect(mocks.seen).toEqual([]);
    expect(mocks.groups).not.toHaveBeenCalled();
  });

  it("gives a key that holds no worlds:read nothing: API_SCOPE_REQUIRED, as before", async () => {
    active([A]);
    mocks.authenticate.mockResolvedValue(key(["ask:read", "collections:read"]));
    const answer = await send("tools/call", { name: "list_sources", arguments: {} });
    expect(answer.status).toBe(403);
    expect((await answer.json() as { error: { data: { code: string } } }).error.data.code).toBe("API_SCOPE_REQUIRED");
    expect(mocks.seen).toEqual([]);
  });

  it("flag off: a limited key is refused and the source list is not reached; the scope table is the one it was", async () => {
    for (const value of [undefined, "", "TRUE", "false"]) {
      vi.stubEnv("TAVONEL_REMOTE_MCP_WORLD_GRANTS", value as string);
      const answer = await send("tools/call", { name: "list_sources", arguments: {} });
      expect(answer.status, String(value)).toBe(403);
      // Today's answer, not the later ACCESS_DENIED of a limited key: the gate is the one it was.
      expect((await answer.json() as { error: { data: { code: string } } }).error.data.code, String(value)).toBe("API_SCOPE_REQUIRED");
      const listed = await (await send("tools/list")).json() as { result: { tools: Array<{ name: string }> } };
      expect(listed.result.tools.map((tool) => tool.name), String(value)).not.toContain("list_sources");
    }
    expect(mocks.seen).toEqual([]);
    expect(mocks.groups).not.toHaveBeenCalled();
  });

  it("offers list_sources in tools/list to a limited key that holds worlds:read, and to no one else who lacks documents:read", async () => {
    const names = async () => ((await (await send("tools/list")).json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((tool) => tool.name);
    expect(await names()).toContain("list_sources");
    mocks.authenticate.mockResolvedValue(key(GRANT_SCOPES, false));
    expect(await names()).not.toContain("list_sources");
    mocks.authenticate.mockResolvedValue(key(["ask:read", "collections:read"]));
    expect(await names()).not.toContain("list_sources");
  });

  it("leaves a token minted before the flag exactly as it was: no mark, no grant row, the whole workspace's list from the route", async () => {
    mocks.authenticate.mockResolvedValue(key(ALL, false));
    mocks.readGrant.mockResolvedValue({ ok: true, state: "none" });
    const answer = await sources();
    expect(answer.ids).toEqual([D1, D2, D3, D4]);
    expect(mocks.seen).toEqual([{ kind: "sources", url: expect.stringContaining("/api/v1/documents") }]);
    expect(mocks.groups).not.toHaveBeenCalled();
    // Without the scope it still has no source list.
    mocks.authenticate.mockResolvedValue(key(GRANT_SCOPES, false));
    expect((await send("tools/call", { name: "list_sources", arguments: {} })).status).toBe(403);
  });
});
