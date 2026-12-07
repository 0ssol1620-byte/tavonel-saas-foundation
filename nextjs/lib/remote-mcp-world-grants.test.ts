import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkSql } from "./sql-static-gate";

/*
  WO-MCP-3G: the grant module on its own -- the World-limited dispatcher, the store calls, the consent texts, the public shape, and the
  migration read as text (the hosted DB rehearsal is what executes it). The /api/mcp, authorize and token routes that use it are proved
  in remote-mcp-world-grants-routes.test.ts.
*/

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), worlds: vi.fn() }));
vi.mock("./supabase-admin", () => ({
  readSupabaseAdminConfig: () => ({ url: "https://db.test", serviceRoleKey: "x" }),
  supabaseAdminRequest: async (_config: unknown, path: string, init?: { body?: string }) => mocks.rpc(path, init?.body ? JSON.parse(init.body) : null),
}));
vi.mock("./world-store", () => ({ listFoundationActiveWorlds: mocks.worlds }));

import {
  ABSENT_WORLD_ID, WORLD_GRANT_MAX_DAYS, WORLD_GRANT_NAME_MARK, WORLD_SCAN_PAGES,
  checkActiveWorlds, createWorldGrant, guardWorldDispatch, listWorldChoices, parseWorldIds, readWorldGrant, remoteMcpWorldGrantsEnabled,
  worldGrantGateScopes, worldGrantKeyName, worldGrantPurposes, worldGrantRetention, worldGrantScopes,
} from "./remote-mcp-world-grants";
import type { GrantedSources } from "./remote-mcp-world-grants";
import { insideWorldSourceListing } from "./remote-mcp-dispatch";

const id = (digit: string) => `collection-${digit.repeat(32)}`;
const A = id("a"), B = id("b"), C = id("c"), D = id("d");
const WS = "pilot-alpha";
const KEY = "11111111-2222-4333-8444-555555555555";
const USER = "66666666-7777-4888-8999-000000000000";
const ORIGIN = "https://tavonel.test";

afterEach(() => { vi.unstubAllEnvs(); });
beforeEach(() => { mocks.rpc.mockReset(); mocks.worlds.mockReset(); });

describe("the flag", () => {
  it("is on for the exact string true and nothing else", () => {
    expect(remoteMcpWorldGrantsEnabled({ TAVONEL_REMOTE_MCP_WORLD_GRANTS: "true" })).toBe(true);
    for (const value of [undefined, "", "TRUE", "True", "1", "yes", " true", "true ", "false", "on"]) {
      expect(remoteMcpWorldGrantsEnabled({ TAVONEL_REMOTE_MCP_WORLD_GRANTS: value })).toBe(false);
    }
    expect(remoteMcpWorldGrantsEnabled({})).toBe(false);
  });
});

describe("parseWorldIds", () => {
  it("accepts one to fifty distinct collection ids and returns them sorted", () => {
    expect(parseWorldIds([B, A])).toEqual([A, B]);
    expect(parseWorldIds([A])).toEqual([A]);
    expect(parseWorldIds(Array.from({ length: 50 }, (_, n) => `collection-${n.toString(16).padStart(32, "0")}`))).toHaveLength(50);
  });
  it("refuses anything else", () => {
    for (const bad of [undefined, null, "a", {}, [], [A, A], [A, "collection-xyz"], [A, 1], [`${A}\n`], [A.toUpperCase()], Array.from({ length: 51 }, (_, n) => `collection-${n.toString(16).padStart(32, "0")}`)]) {
      expect(parseWorldIds(bad)).toBeNull();
    }
  });
});

describe("consent texts and the key name", () => {
  it("drops documents:read from a grant that names Worlds, and derives the purposes from the scopes that remain", () => {
    expect(worldGrantScopes(["ask:read", "documents:read", "worlds:read"])).toEqual(["ask:read", "worlds:read"]);
    const { ids, sentences } = worldGrantPurposes(["ask:read", "worlds:read", "collections:read"]);
    expect(ids).toEqual(["search_and_ask", "read_evidence", "list_worlds"]);
    expect(sentences).toHaveLength(3);
    expect(worldGrantPurposes(["documents:read"]).ids).toEqual([]);
  });
  it("states retention from the one constant the grant is cut by, and promises no writing", () => {
    const text = worldGrantRetention().join(" ");
    expect(text).toContain(`${WORLD_GRANT_MAX_DAYS} days`);
    expect(text).toMatch(/never your question or any document text/);
    expect(text).toMatch(/cannot upload, compile, activate, roll back or change billing/);
  });
  it("names the key with the mark, inside the 80 characters the table allows, even for a long client name", () => {
    const tag = "0123456789ab";
    const code = "A".repeat(22);
    for (const client of ["Claude", "x".repeat(48), "한국어 클라이언트 이름".repeat(5).slice(0, 48)]) {
      const name = worldGrantKeyName(client, tag, code);
      expect(name.length).toBeLessThanOrEqual(80);
      expect(name.startsWith("MCP: ")).toBe(true);
      expect(name).toContain(`${WORLD_GRANT_NAME_MARK} ~${tag} #${code}`);
      // The family reads the client from the text before the last " #": the same slice the token route uses.
      expect(name.slice(0, name.lastIndexOf(" #") + 1).endsWith(` ~${tag} `)).toBe(true);
    }
  });
});

describe("public shape of the consent list", () => {
  it("lists only id, revision and date: no digest, workspace or source", async () => {
    mocks.worlds.mockResolvedValue({ ok: true, worlds: [{ collectionId: A, manifestDigest: `sha256:${"1".repeat(64)}`, revision: 3, updatedAt: "2026-12-01T00:00:00.000Z" }], nextCursor: C });
    const view = await listWorldChoices(WS);
    expect(view).toEqual({ worlds: [{ worldId: A, revision: 3, updatedAt: "2026-12-01T00:00:00.000Z" }], truncated: true });
    expect(Object.keys(view!.worlds[0]!).sort()).toEqual(["revision", "updatedAt", "worldId"]);
    expect(JSON.stringify(view)).not.toMatch(/sha256|manifest|pilot-/);
  });
  it("is null when the store cannot answer (the route says 503)", async () => {
    mocks.worlds.mockResolvedValue({ ok: false, code: "WORLD_STORE_READ_FAILED" });
    expect(await listWorldChoices(WS)).toBeNull();
    mocks.worlds.mockRejectedValue(new Error("down"));
    expect(await listWorldChoices(WS)).toBeNull();
  });
});

describe("checkActiveWorlds", () => {
  it("is ok only when every picked id is an active World, across pages", async () => {
    mocks.worlds
      .mockResolvedValueOnce({ ok: true, worlds: [{ collectionId: A }], nextCursor: A })
      .mockResolvedValueOnce({ ok: true, worlds: [{ collectionId: C }], nextCursor: null });
    expect(await checkActiveWorlds(WS, [A, C])).toBe("ok");
    mocks.worlds.mockResolvedValue({ ok: true, worlds: [{ collectionId: A }], nextCursor: null });
    expect(await checkActiveWorlds(WS, [A, B])).toBe("not_active");
  });
  it("says unavailable, not no, when the store fails or the scan ends before the list does", async () => {
    mocks.worlds.mockResolvedValue({ ok: false, code: "WORLD_STORE_READ_FAILED" });
    expect(await checkActiveWorlds(WS, [A])).toBe("unavailable");
    mocks.worlds.mockResolvedValue({ ok: true, worlds: [{ collectionId: D }], nextCursor: D });
    expect(await checkActiveWorlds(WS, [A])).toBe("unavailable");
    expect(mocks.worlds).toHaveBeenCalledTimes(1 + WORLD_SCAN_PAGES);
  });
});

describe("the store", () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  it("reads each of the four states, and parses the active one strictly", async () => {
    for (const state of ["none", "expired", "missing"]) {
      mocks.rpc.mockResolvedValueOnce(ok({ state }));
      expect(await readWorldGrant(WS, KEY)).toEqual({ ok: true, state });
    }
    mocks.rpc.mockResolvedValueOnce(ok({ state: "active", worldIds: [A, B], expiresAt: "2026-12-30T00:00:00+00:00", grantRevision: 1 }));
    expect(await readWorldGrant(WS, KEY)).toEqual({ ok: true, state: "active", grant: { worldIds: [A, B], expiresAt: "2026-12-30T00:00:00+00:00", grantRevision: 1 } });
    expect(mocks.rpc).toHaveBeenLastCalledWith("/rest/v1/rpc/read_foundation_mcp_world_grant", { p_workspace_key: WS, p_key_id: KEY });
  });
  it("treats every answer it cannot read as unavailable: a doubt is a refusal", async () => {
    const unavailable = { ok: false, code: "WORLD_GRANT_UNAVAILABLE" };
    for (const body of [{ state: "active" }, { state: "active", worldIds: [], expiresAt: "2026-12-30T00:00:00Z", grantRevision: 1 }, { state: "active", worldIds: [A], expiresAt: "soon", grantRevision: 1 }, { state: "active", worldIds: ["x"], expiresAt: "2026-12-30T00:00:00Z", grantRevision: 1 }, { state: "weird" }, null, [], "none"]) {
      mocks.rpc.mockResolvedValueOnce(ok(body));
      expect(await readWorldGrant(WS, KEY)).toEqual(unavailable);
    }
    mocks.rpc.mockResolvedValueOnce(new Response(JSON.stringify({ message: "boom" }), { status: 500 }));
    expect(await readWorldGrant(WS, KEY)).toEqual(unavailable);
    mocks.rpc.mockRejectedValueOnce(new Error("network"));
    expect(await readWorldGrant(WS, KEY)).toEqual(unavailable);
    mocks.rpc.mockResolvedValueOnce(new Response("not json", { status: 200 }));
    expect(await readWorldGrant(WS, KEY)).toEqual(unavailable);
    // A malformed argument never reaches the store.
    mocks.rpc.mockClear();
    expect(await readWorldGrant("not-a-workspace", KEY)).toEqual(unavailable);
    expect(await readWorldGrant(WS, "not-a-uuid")).toEqual(unavailable);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  const input = { workspaceKey: WS, keyId: KEY, userId: USER, clientTag: "0123456789ab", clientName: "Claude", worldIds: [A, B], scopes: ["ask:read", "worlds:read"] as const, authorizationRevision: 4, entitlement: "paid", expiresAt: "2027-01-01T00:00:00.000Z" };
  it("writes the grant with the purposes the scopes imply, and maps the store's refusals", async () => {
    mocks.rpc.mockResolvedValueOnce(new Response("", { status: 200 }));
    expect(await createWorldGrant({ ...input, scopes: [...input.scopes] })).toEqual({ ok: true });
    const [path, body] = mocks.rpc.mock.calls[0]!;
    expect(path).toBe("/rest/v1/rpc/create_foundation_mcp_world_grant");
    expect(body).toMatchObject({ p_key_id: KEY, p_world_ids: [A, B], p_purposes: ["search_and_ask", "read_evidence"], p_consent_text_version: "mcp-world-consent-v1", p_authorization_revision: 4 });
    mocks.rpc.mockResolvedValueOnce(new Response(JSON.stringify({ message: "mcp_world_grant_key_invalid" }), { status: 400 }));
    expect(await createWorldGrant({ ...input, scopes: [...input.scopes] })).toEqual({ ok: false, code: "WORLD_GRANT_INVALID" });
    mocks.rpc.mockResolvedValueOnce(new Response(JSON.stringify({ message: "duplicate key" }), { status: 409 }));
    expect(await createWorldGrant({ ...input, scopes: [...input.scopes] })).toEqual({ ok: false, code: "WORLD_GRANT_UNAVAILABLE" });
    mocks.rpc.mockRejectedValueOnce(new Error("network"));
    expect(await createWorldGrant({ ...input, scopes: [...input.scopes] })).toEqual({ ok: false, code: "WORLD_GRANT_UNAVAILABLE" });
  });
  it("refuses a malformed grant before asking the store", async () => {
    for (const bad of [{ worldIds: [] }, { worldIds: [A, A] }, { userId: "x" }, { keyId: "x" }, { workspaceKey: "x" }, { scopes: ["documents:read" as const] }]) {
      expect(await createWorldGrant({ ...input, scopes: [...input.scopes], ...bad })).toEqual({ ok: false, code: "WORLD_GRANT_INVALID" });
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});

/* ----------------------------------------------------------- the dispatcher */

type Seen = { method: string; path: string; search: string };
/** A stand-in for the route table of app/api/mcp/route.ts: the workspace has Worlds A, B, C, D; any other id is not found. */
function routes(owned = [A, B, C, D]) {
  const seen: Seen[] = [];
  const send = vi.fn(async (url: string, init: RequestInit) => {
    const target = new URL(url);
    seen.push({ method: (init.method ?? "GET").toUpperCase(), path: target.pathname, search: target.search });
    if (target.pathname === "/api/v1/collections") {
      const limit = Number(target.searchParams.get("limit") ?? 25);
      const cursor = target.searchParams.get("cursor");
      const after = owned.filter((worldId) => cursor === null || worldId > cursor);
      const page = after.slice(0, limit);
      return Response.json({ code: "COLLECTIONS_LISTED", collections: page.map((collectionId) => ({ collectionId, revision: 1 })), page: { limit, cursor, nextCursor: after.length > limit ? page[page.length - 1] : null } });
    }
    const worldId = /(collection-[a-f0-9]{32})/.exec(target.pathname)?.[1];
    if (worldId && !owned.includes(worldId)) return Response.json({ code: "WORLD_NOT_FOUND" }, { status: 404 });
    return Response.json({ code: "OK", world: worldId ?? null });
  });
  return { send, seen };
}
const get = (path: string) => [`${ORIGIN}${path}`, { method: "GET" }] as const;

describe("the dispatcher of a token limited to Worlds", () => {
  it("passes a granted World through untouched, on every World path", async () => {
    const { send, seen } = routes();
    const guard = guardWorldDispatch([A, B], send);
    for (const path of [`/api/v1/world/${A}`, `/api/v1/world/${A}/evidence`, `/api/v1/world/${B}/objects`, `/api/v1/world/${B}/relations`, `/api/v1/collections/${A}/search`, `/api/v1/collections/${B}/ask`, `/api/v1/collections/${A}/download`]) {
      const method = /search|ask/.test(path) ? "POST" : "GET";
      const response = await guard(`${ORIGIN}${path}`, { method });
      expect(response.status).toBe(200);
    }
    expect(seen.map((entry) => entry.path)).toEqual([`/api/v1/world/${A}`, `/api/v1/world/${A}/evidence`, `/api/v1/world/${B}/objects`, `/api/v1/world/${B}/relations`, `/api/v1/collections/${A}/search`, `/api/v1/collections/${B}/ask`, `/api/v1/collections/${A}/download`]);
  });

  it("answers a World outside the grant exactly as the route answers a World that does not exist", async () => {
    const { send, seen } = routes();
    const guard = guardWorldDispatch([A], send);
    const absent = await send(`${ORIGIN}/api/v1/world/${id("9")}`, { method: "GET" });
    for (const path of [`/api/v1/world/${C}`, `/api/v1/world/${C}/evidence`, `/api/v1/collections/${C}/search`, `/api/v1/collections/${C}/ask`, `/api/v1/collections/${C}/download`]) {
      seen.length = 0;
      const refused = await guard(`${ORIGIN}${path}`, { method: /search|ask/.test(path) ? "POST" : "GET" });
      expect(refused.status).toBe(absent.status);
      expect(await refused.text()).toBe(await absent.clone().text());
      // The id that exists in the workspace is never sent to the route: the sentinel is.
      expect(seen).toHaveLength(1);
      expect(seen[0]!.path).toContain(ABSENT_WORLD_ID);
      expect(seen[0]!.path).not.toContain(C);
    }
  });

  it("lets a malformed id reach the route, which refuses it in its own words, and refuses every path it does not know", async () => {
    const { send } = routes();
    const guard = guardWorldDispatch([A], send);
    await guard(`${ORIGIN}/api/v1/world/not-a-collection`, { method: "GET" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(`${ORIGIN}/api/v1/world/not-a-collection`, { method: "GET" });
    for (const path of ["/api/v1/documents", "/api/compile-jobs/job-1", "/api/v1/world/", "/api/v1/anything", `/api/v1/world/${A}/other`, `/api/v1/collections/${A}`]) {
      send.mockClear();
      const refused = await guard(`${ORIGIN}${path}`, { method: "GET" });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ code: "ACCESS_DENIED" });
      expect(send).not.toHaveBeenCalled();
    }
  });

  it("lists only the granted Worlds, paged by the caller's own limit and cursor, with a cursor that is always a granted id", async () => {
    const { send } = routes([A, B, C, D]);
    const guard = guardWorldDispatch([B, D], send);
    const first = await (await guard(...get("/api/v1/collections?limit=1"))).json() as { collections: Array<{ collectionId: string }>; page: { limit: number; cursor: string | null; nextCursor: string | null } };
    expect(first.collections.map((entry) => entry.collectionId)).toEqual([B]);
    expect(first.page).toEqual({ limit: 1, cursor: null, nextCursor: B });
    const second = await (await guard(...get(`/api/v1/collections?limit=1&cursor=${B}`))).json() as typeof first;
    expect(second.collections.map((entry) => entry.collectionId)).toEqual([D]);
    expect(second.page.nextCursor).toBeNull();
    // A cursor that names a World outside the grant just continues after it: the answer never says it exists.
    const third = await (await guard(...get(`/api/v1/collections?cursor=${A}`))).json() as typeof first;
    expect(third.collections.map((entry) => entry.collectionId)).toEqual([B, D]);
    // (The page echoes the caller's own cursor; what must never appear is a World the grant does not name, in the rows.)
    expect(JSON.stringify([first, second, third].map((answer) => answer.collections))).not.toMatch(new RegExp(`${A}|${C}`));
  });

  it("hands the route's own refusals through, and refuses a scan it cannot finish instead of answering short", async () => {
    const refusing = guardWorldDispatch([A], vi.fn(async () => Response.json({ code: "API_RATE_LIMITED" }, { status: 429, headers: { "retry-after": "7" } })));
    const limited = await refusing(...get("/api/v1/collections"));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("7");
    // The route's own limit validation is the route's: a bad limit is passed on unchanged.
    const bad = vi.fn(async () => Response.json({ code: "WORLD_PAGE_LIMIT_INVALID" }, { status: 400 }));
    expect((await guardWorldDispatch([A], bad)(...get("/api/v1/collections?limit=0"))).status).toBe(400);
    expect(bad).toHaveBeenCalledTimes(1);
    // A workspace with more Worlds than the scan covers, none of them granted.
    let page = 0;
    const endless = vi.fn(async () => Response.json({ code: "COLLECTIONS_LISTED", collections: [{ collectionId: `collection-${(page++).toString(16).padStart(32, "0")}` }], page: { nextCursor: `collection-${page.toString(16).padStart(32, "0")}` } }));
    const stuck = await guardWorldDispatch([A], endless)(...get("/api/v1/collections"));
    expect(stuck.status).toBe(503);
    expect(await stuck.json()).toEqual({ code: "WORLD_GRANT_UNAVAILABLE" });
    expect(endless).toHaveBeenCalledTimes(WORLD_SCAN_PAGES);
    // An answer that is not a World list at all is not passed on as one.
    const odd = await guardWorldDispatch([A], vi.fn(async () => Response.json({ code: "COLLECTIONS_LISTED" })))(...get("/api/v1/collections"));
    expect(odd.status).toBe(503);
  });

  it("never lets an id outside the grant reach a route: 1,000 random requests", async () => {
    const { send, seen } = routes();
    const granted = [A, C];
    const guard = guardWorldDispatch(granted, send);
    let seed = 20261206;
    const next = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    const worlds = [A, B, C, D, id("0"), id("f"), "collection-short", "not-a-collection", ""];
    const shapes = [
      (w: string) => ["GET", `/api/v1/world/${w}`], (w: string) => ["GET", `/api/v1/world/${w}/evidence`], (w: string) => ["GET", `/api/v1/world/${w}/objects`],
      (w: string) => ["GET", `/api/v1/world/${w}/relations`], (w: string) => ["POST", `/api/v1/collections/${w}/search`], (w: string) => ["POST", `/api/v1/collections/${w}/ask`],
      (w: string) => ["GET", `/api/v1/collections/${w}/download`], () => ["GET", "/api/v1/collections"], () => ["GET", "/api/v1/documents"], (w: string) => ["GET", `/api/compile-jobs/${w}`],
    ];
    for (let n = 0; n < 1000; n++) {
      const [method, path] = shapes[Math.floor(next() * shapes.length)]!(worlds[Math.floor(next() * worlds.length)]!) as [string, string];
      const query = path === "/api/v1/collections" ? `?limit=${1 + Math.floor(next() * 50)}${next() < 0.5 ? `&cursor=${worlds[Math.floor(next() * 4)]}` : ""}` : "";
      const response = await guard(`${ORIGIN}${path}${query}`, { method });
      if (path === "/api/v1/collections" && response.ok) {
        const body = await response.json() as { collections: Array<{ collectionId: string }> };
        for (const entry of body.collections) expect(granted).toContain(entry.collectionId);
      }
    }
    for (const entry of seen) {
      const named = /(collection-[a-f0-9]{32})/.exec(entry.path)?.[1];
      if (named !== undefined) expect([A, C, ABSENT_WORLD_ID]).toContain(named);
    }
    expect(seen.some((entry) => entry.path.includes(ABSENT_WORLD_ID))).toBe(true);
  });
});

/* ----------------------------------------------- WO-E2E-10: the source list */

// Hex letters in the id, so that an upper-case spelling is a different string.
const doc = (n: number) => `abcdef0${n}-0000-4000-8000-00000000000${n}`;
const [D1, D2, D3, D4, D5] = [1, 2, 3, 4, 5].map(doc) as [string, string, string, string, string];
const row = (documentId: string) => ({ documentId, versionKey: `v-${documentId.slice(7, 8)}`, processingState: "ready" });
/** World A holds D1, B holds D2 and D3 (two carriers), C holds D4; D5 is in no World. Case differs on purpose in C. */
const HELD: Record<string, string[][] | null> = { [A]: [[D1]], [B]: [[D2], [D3]], [C]: [[D4.toUpperCase()]], [D]: null };
const groups = vi.fn<GrantedSources["groups"]>(async (_workspace, worldId) => HELD[worldId] ?? null);

/** The source list route as the workspace has it: five sources, a partial naming three, and a field the allowlist must not carry over. */
function sourceRoute(extra: Record<string, unknown> = {}) {
  const inside: boolean[] = [];
  const send = vi.fn(async (_url: string, _init: RequestInit) => {
    inside.push(insideWorldSourceListing());
    return Response.json({ code: "OK", workspaceId: WS, documents: [D1, D2, D3, D4, D5].map(row), total: 5, partial: { documentIds: [D1, D4, D5], truncated: false }, ...extra });
  });
  return { send, inside };
}
const listWith = (granted: string[], send: (url: string, init: RequestInit) => Promise<Response>, resolver: GrantedSources["groups"] = groups) =>
  guardWorldDispatch(granted, send, { workspaceKey: WS, groups: resolver })(...get("/api/v1/documents"));

describe("the source list of a token limited to Worlds", () => {
  beforeEach(() => groups.mockClear());

  it("is the route's own list cut to the sources of the granted Worlds, read inside the grant's source-list context only", async () => {
    const { send, inside } = sourceRoute();
    const answer = await listWith([B], send);
    expect(answer.status).toBe(200);
    const body = await answer.json() as { code: string; workspaceId: string; documents: Array<{ documentId: string }>; partial?: unknown };
    expect(body.documents.map((entry) => entry.documentId)).toEqual([D2, D3]);
    expect(body.code).toBe("OK");
    expect(body.workspaceId).toBe(WS);
    expect(send).toHaveBeenCalledTimes(1);
    expect(inside).toEqual([true]);
    // The context ends with the call.
    expect(insideWorldSourceListing()).toBe(false);
  });

  it("answers a source of another World as it answers an id nobody has: absent, with no count, total or foreign id anywhere", async () => {
    const { send } = sourceRoute();
    const text = await (await listWith([A], send)).text();
    for (const foreign of [D2, D3, D4, D5, D4.toUpperCase()]) expect(text).not.toContain(foreign);
    expect(text).not.toContain("total");
    expect(text).not.toContain("\"5\"");
    // A route that never had D4 and D5 gives the same bytes: the answer does not say they exist.
    const lean = vi.fn(async () => Response.json({ code: "OK", workspaceId: WS, documents: [row(D1)], partial: { documentIds: [D1], truncated: false } }));
    expect(await (await listWith([A], lean)).text()).toBe(await (await listWith([A], send)).text());
  });

  it("matches ids case-insensitively, and unions every granted World's carriers", async () => {
    const { send } = sourceRoute();
    const body = await (await listWith([A, C, B], send)).json() as { documents: Array<{ documentId: string }> };
    expect(body.documents.map((entry) => entry.documentId)).toEqual([D1, D2, D3, D4]);
  });

  it("keeps only granted ids in partial, drops it when none remain, and keeps the truncation flag so a short list is not passed off as whole", async () => {
    const { send } = sourceRoute();
    expect((await (await listWith([A], send)).json() as { partial: unknown }).partial).toEqual({ documentIds: [D1], truncated: false });
    expect((await (await listWith([B], send)).json() as { partial?: unknown }).partial).toBeUndefined();
    const truncated = sourceRoute({ partial: { documentIds: [D5], truncated: true } });
    expect((await (await listWith([B], truncated.send)).json() as { partial: unknown }).partial).toEqual({ documentIds: [], truncated: true });
  });

  it("lists nothing for a World with no readable package, and nothing for a grant whose Worlds hold no source", async () => {
    const { send } = sourceRoute();
    const body = await (await listWith([D], send)).json() as { documents: unknown[] };
    expect(body.documents).toEqual([]);
  });

  it("refuses, and never reaches the route, when a World's sources cannot be read (store down, or a throw)", async () => {
    const { send } = sourceRoute();
    for (const resolver of [async () => "unavailable" as const, async (): Promise<never> => { throw new Error("boom"); }]) {
      const refused = await listWith([A, B], send, resolver);
      expect(refused.status).toBe(503);
      expect(await refused.json()).toEqual({ code: "WORLD_GRANT_UNAVAILABLE" });
    }
    // One World unreadable among readable ones is still a refusal: never a short list.
    const mixed = await listWith([A, B], send, async (_w, worldId) => (worldId === B ? "unavailable" as const : HELD[worldId] ?? null));
    expect(mixed.status).toBe(503);
    expect(send).not.toHaveBeenCalled();
  });

  it("hands the route's own refusals through, and refuses an answer that is not a source list", async () => {
    const down = vi.fn(async () => Response.json({ code: "SIGNER_NOT_CONFIGURED" }, { status: 503 }));
    const refused = await listWith([A], down);
    expect([refused.status, await refused.json()]).toEqual([503, { code: "SIGNER_NOT_CONFIGURED" }]);
    for (const odd of [Response.json({ code: "OK" }), Response.json({ code: "OK", documents: "x" }), Response.json({ documents: [] }), new Response("not json")]) {
      const answer = await listWith([A], vi.fn(async () => odd.clone()));
      expect(answer.status).toBe(503);
      expect(await answer.json()).toEqual({ code: "WORLD_GRANT_UNAVAILABLE" });
    }
  });

  it("reads the Worlds' sources on every call and caches nothing", async () => {
    const { send } = sourceRoute();
    await listWith([A], send);
    await listWith([A], send);
    expect(groups).toHaveBeenCalledTimes(2);
    expect(groups).toHaveBeenCalledWith(WS, A);
  });

  it("is today's refusal when no source reader is given: the guard alone never lists sources", async () => {
    const { send } = sourceRoute();
    const refused = await guardWorldDispatch([A], send)(...get("/api/v1/documents"));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ code: "ACCESS_DENIED" });
    expect(send).not.toHaveBeenCalled();
  });

  it("still sends every other path as before, source reader or not", async () => {
    const { send, seen } = routes();
    const guard = guardWorldDispatch([A], send, { workspaceKey: WS, groups });
    await guard(...get(`/api/v1/world/${C}`));
    expect(seen[0]!.path).toContain(ABSENT_WORLD_ID);
    const job = await guard(...get("/api/compile-jobs/job-1"));
    expect(job.status).toBe(403);
    // A write method on the source path is not a list.
    const post = await guard(`${ORIGIN}/api/v1/documents`, { method: "POST" });
    expect(post.status).toBe(403);
    expect(groups).not.toHaveBeenCalled();
  });

  it("never lists a source outside the granted Worlds: 500 random grants against the same workspace", async () => {
    const { send } = sourceRoute();
    let seed = 20261207;
    const next = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    for (let n = 0; n < 500; n++) {
      const granted = [A, B, C, D].filter(() => next() < 0.5);
      if (granted.length === 0) continue;
      const allowed = new Set(granted.flatMap((worldId) => (HELD[worldId] ?? []).flat().map((documentId) => documentId.toLowerCase())));
      const body = await (await listWith(granted, send)).json() as { documents: Array<{ documentId: string }>; partial?: { documentIds: string[] } };
      for (const entry of body.documents) expect(allowed.has(entry.documentId.toLowerCase())).toBe(true);
      for (const documentId of body.partial?.documentIds ?? []) expect(allowed.has(documentId.toLowerCase())).toBe(true);
      expect(body.documents.length).toBe([D1, D2, D3, D4, D5].filter((documentId) => allowed.has(documentId)).length);
    }
  });
});

describe("the gate scopes of a key limited to Worlds", () => {
  it("adds documents:read to what the tool gate reads only for a key that holds worlds:read and not documents:read, and changes nothing else", () => {
    const scopes = ["ask:read", "worlds:read"] as const;
    expect(worldGrantGateScopes(scopes)).toEqual(["ask:read", "worlds:read", "documents:read"]);
    expect(scopes).toEqual(["ask:read", "worlds:read"]);
    expect(worldGrantGateScopes(["ask:read", "collections:read"])).toEqual(["ask:read", "collections:read"]);
    expect(worldGrantGateScopes([])).toEqual([]);
    const both = ["documents:read", "worlds:read"] as const;
    expect(worldGrantGateScopes(both)).toBe(both);
  });
});

/* ------------------------------------------------------------- the migration */

const root = resolve(import.meta.dirname, "../..");
const VERSION = "20261206085000";
const PRODUCTION_LATEST = "20261206083140";
const migrations = readdirSync(resolve(root, "supabase/migrations")).filter((name) => name.endsWith(".sql")).sort();
const migration = readFileSync(resolve(root, `supabase/migrations/${VERSION}_mcp_world_grants.sql`), "utf8");
const rollback = readFileSync(resolve(root, `supabase/drafts/rollback-${VERSION}-mcp-world-grants.sql`), "utf8");
const pgtap = readFileSync(resolve(root, "supabase/tests/mcp_world_grants.sql"), "utf8");
const FUNCTIONS = ["create_foundation_mcp_world_grant", "read_foundation_mcp_world_grant"];

describe("the migration", () => {
  it("has a unique version above production's latest, and sorts after the migration before it", () => {
    const versions = migrations.map((name) => name.split("_")[0]!);
    expect(new Set(versions).size).toBe(versions.length);
    expect(VERSION > PRODUCTION_LATEST).toBe(true);
    const index = migrations.indexOf(`${VERSION}_mcp_world_grants.sql`);
    expect(index).toBeGreaterThan(0);
    expect(VERSION > versions[index - 1]!).toBe(true);
  });

  it("passes the static SQL gate (balanced dollar quotes, one begin and commit, a plan equal to its assertions)", () => {
    expect(checkSql(migration, "migration")).toEqual([]);
    expect(checkSql(rollback, "draft")).toEqual([]);
    expect(checkSql(pgtap, "pgtap")).toEqual([]);
  });

  it("is expand-only and redefines no function, so it needs no predecessor header", () => {
    expect(migration).not.toMatch(/\bdrop\s+(table|function|column|constraint|index)\b/i);
    expect(migration).not.toMatch(/\balter\s+table\s+(?!public\.foundation_mcp_world_grants\s+enable row level security)/i);
    expect(migration).not.toMatch(/\btruncate\b|\bdelete\s+from\b|\bupdate\s+public\./i);
    expect(migration).toContain("create table if not exists public.foundation_mcp_world_grants");
    expect((migration.match(/create (?:unique )?index/g) ?? []).length).toBe((migration.match(/create (?:unique )?index if not exists/g) ?? []).length);
    // Both functions are new here: nothing earlier in the chain defines them.
    for (const name of FUNCTIONS) {
      const definers = migrations.filter((file) => file !== `${VERSION}_mcp_world_grants.sql` && readFileSync(resolve(root, "supabase/migrations", file), "utf8").includes(`function public.${name}(`));
      expect(definers, name).toEqual([]);
    }
    expect(migration).not.toMatch(/^-- predecessor/im);
  });

  it("turns row level security on, adds no policy, and grants no API role anything on the table", () => {
    expect(migration).toContain("alter table public.foundation_mcp_world_grants enable row level security;");
    expect(migration).toContain("revoke all on public.foundation_mcp_world_grants from public, anon, authenticated, service_role;");
    expect(migration).not.toMatch(/create policy/i);
    expect(migration).not.toMatch(/grant\s+[a-z, ]+\s+on\s+(table\s+)?public\.foundation_mcp_world_grants/i);
  });

  it("makes both functions security definer with an empty search_path, executable by service_role alone, every catalog call qualified", () => {
    for (const name of FUNCTIONS) {
      const body = new RegExp(`create or replace function public\\.${name}\\([\\s\\S]*?\\$\\$;`).exec(migration)?.[0] ?? "";
      expect(body, name).toContain("security definer");
      expect(body, name).toContain("set search_path = ''");
      expect(migration).toMatch(new RegExp(`revoke all on function public\\.${name}\\([^)]*\\) from public, anon, authenticated;`));
      expect(migration).toMatch(new RegExp(`grant execute on function public\\.${name}\\([^)]*\\) to service_role;`));
      expect(body, name).not.toMatch(/(?<![.\w])(now|char_length|cardinality|array_to_string|unnest|count|array_agg|strpos|to_jsonb|jsonb_build_object|clock_timestamp)\s*\(/);
    }
    expect(migration).not.toMatch(/\bgrant\b[^;]*\bto (anon|authenticated|public)\b/i);
  });

  it("holds no token, query, document or free text, and bounds every list and string", () => {
    const table = /create table if not exists public\.foundation_mcp_world_grants \([\s\S]*?\n\);/.exec(migration)![0];
    expect(table).not.toMatch(/\bjsonb?\b|\bbytea\b|\btoken\b|\bquery\b|\bprompt\b|\bcontent\b/i);
    for (const column of ["workspace_key", "client_tag", "client_name", "world_ids", "scopes", "purposes", "entitlement", "consent_text_version"]) {
      expect(table).toMatch(new RegExp(`${column} \\S+ not null check`));
    }
    expect(table).toContain("references public.foundation_api_keys(key_id) on delete cascade");
  });

  it("agrees with the application on the mark, the bounds and the purposes", async () => {
    expect(migration.match(/' \[Worlds\] ~'/g)!.length).toBeGreaterThanOrEqual(2);
    expect(WORLD_GRANT_NAME_MARK).toBe(" [Worlds]");
    expect(migration).toContain("interval '120 days'");
    expect(WORLD_GRANT_MAX_DAYS).toBeLessThan(120);
    const stored = /purposes <@ array\[([^\]]*)\]/.exec(migration)![1]!.match(/'([a-z_]+)'/g)!.map((value) => value.slice(1, -1)).sort();
    const produced = [...new Set(worldGrantPurposes(["ask:read", "worlds:read", "collections:read", "collections:download"]).ids)].sort();
    expect(stored).toEqual(produced);
    const { WORLD_GRANT_CONSENT_VERSION } = await import("./remote-mcp-world-grants");
    expect(WORLD_GRANT_CONSENT_VERSION).toMatch(/^[a-z0-9-]{3,48}$/);
  });
});

describe("the rollback draft", () => {
  it("refuses while any grant exists, then drops the two functions and the table, with no if-exists", () => {
    expect(rollback).toContain("rollback_refused_mcp_world_grants_exist");
    expect(rollback.indexOf("rollback_refused")).toBeLessThan(rollback.indexOf("drop function"));
    for (const name of FUNCTIONS) expect(rollback).toContain(`drop function public.${name}(`);
    expect(rollback).toContain("drop table public.foundation_mcp_world_grants;");
    expect(rollback).not.toMatch(/\bdrop\s+\w+\s+if exists/i);
    expect(rollback).toContain("\\set ON_ERROR_STOP on");
    expect(rollback).toMatch(/begin;[\s\S]*commit;/);
    expect(rollback).toMatch(/recorded backup/);
    expect(rollback).toMatch(/revoke-all/);
  });
  it("drops each function with the argument types the migration created it with", () => {
    for (const name of FUNCTIONS) {
      const created = new RegExp(`create or replace function public\\.${name}\\(([\\s\\S]*?)\\)\\s*(?:returns|\\n)`).exec(migration)![1]!;
      const types = created.split(",").map((part) => part.trim().split(/\s+/).slice(1).join(" ")).filter(Boolean);
      const dropped = new RegExp(`drop function public\\.${name}\\(([^)]*)\\);`).exec(rollback)![1]!.split(",").map((part) => part.trim()).filter(Boolean);
      expect(dropped, name).toEqual(types);
    }
  });
});
