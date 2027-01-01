import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  GET /api/v1/discovery and the MCP tool discover_sources, driven through the real source list route (app/api/documents)
  with its stores mocked: every name, path, id and digest the listing holds is planted with a marker, and none may come out.
*/
const hoisted = vi.hoisted(() => ({
  role: "owner",
  scopes: ["ask:read", "collections:read", "documents:read", "worlds:read"] as string[],
  readable: null as null | string[],
  worlds: [] as Array<{ collectionId: string; manifestDigest: string; revision: number; updatedAt: string }>,
  groups: new Map<string, string[][] | null | "unavailable">(),
  nextCursor: null as string | null,
}));
const mocks = vi.hoisted(() => ({ authenticateKey: vi.fn() }));

vi.mock("@/lib/operations-alert-triggers", async (original) => ({ ...(await original<typeof import("./operations-alert-triggers")>()), recordMcpToolCall: vi.fn(async () => null) }));
vi.mock("@/lib/developer-store", async (original) => ({ ...(await original<typeof import("./developer-store")>()), authenticateDeveloperApiKey: mocks.authenticateKey }));
vi.mock("@/lib/developer-auth", async (original) => ({
  ...(await original<typeof import("./developer-auth")>()),
  authorizeFoundationRequest: async (request: Request, scope: string) => {
    if (!request.headers.get("authorization")) return { ok: false, code: "AUTH_REQUIRED", status: 401 };
    if (!hoisted.scopes.includes(scope)) return { ok: false, code: "API_SCOPE_REQUIRED", status: 403 };
    return { ok: true, principal: { workspaceKey: "pilot-alpha", userId: "user-secretowner", workspaceRole: hoisted.role, scopes: hoisted.scopes, authorizationRevision: 4 } };
  },
  revalidateFoundationAuthorization: async () => ({ ok: true }),
}));
vi.mock("@/lib/r2-synthetic-canary", async (original) => ({
  ...(await original<typeof import("./r2-synthetic-canary")>()),
  readR2SignerEnv: () => ({}),
  listFoundationQuarantineRejects: async () => ({ ok: true, documentIds: ["doc-SECRET-refused"], storedDocumentIds: ["doc-SECRET-stored"], truncated: false }),
  getFoundationQuarantineReject: async () => ({ ok: true, receipt: { reasonCode: "ENCRYPTED_SOURCE", observedBytes: 2_000_000, occurredAt: "2026-12-01T00:00:00Z" } }),
}));
vi.mock("@/lib/r2-objects", async (original) => {
  const object = (document: string, file: string, size: number) =>
    ({ key: `immutable/pilot-alpha/pilot-alpha/${document}/${"a".repeat(64)}/${file}`, size, lastModified: "2026-12-01T00:00:00Z" });
  return {
    ...(await original<typeof import("./r2-objects")>()),
    listImmutableWorkspaceObjects: async () => ({
      ok: true,
      objects: [
        object("doc-SECRET-one", "sanitized.pdf", 500), object("doc-SECRET-one", "ocr.json", 900),
        object("doc-SECRET-two", "sanitized.pdf", 20 * 1024 * 1024),
        object("doc-SECRET-three", "sanitized.pdf", 60 * 1024 * 1024),
      ],
    }),
    getWorkspaceOcrReviewJson: async () => ({ ok: false }),
  };
});
vi.mock("@/lib/customer-source-lifecycle", async (original) => ({
  ...(await original<typeof import("./customer-source-lifecycle")>()),
  readTombstonedUploadDocumentIds: async () => ({ ok: true, ids: new Set() }),
}));
vi.mock("@/lib/connector-source-access", async (original) => ({ ...(await original<typeof import("./connector-source-access")>()), checkConnectorSourceAccessForViewer: async () => ({ ok: true }) }));
vi.mock("@/lib/member-source-scope", async (original) => ({
  ...(await original<typeof import("./member-source-scope")>()),
  filterMemberReadableDocumentIds: async (_viewer: unknown, ids: readonly string[]) =>
    ({ ok: true, documentIds: new Set(ids.filter((id) => hoisted.readable === null || hoisted.readable.includes(id))) }),
  collectionSourceGroups: async (_workspace: string, collectionId: string) => hoisted.groups.get(collectionId) ?? null,
}));
vi.mock("@/lib/world-store", async (original) => ({
  ...(await original<typeof import("./world-store")>()),
  listFoundationActiveWorlds: async () => ({ ok: true, worlds: hoisted.worlds, nextCursor: hoisted.nextCursor }),
}));

import { GET as discovery } from "../app/api/v1/discovery/route";
import { POST as mcp } from "../app/api/mcp/route";
import { summarizeSources } from "./discovery-summary";
import { DISCOVER_TOOL_DEFINITION, DISCOVERY_TTL_MS, createDiscoverFacade, issueDiscoveryId, verifyDiscoveryId } from "./remote-mcp-discover";
import { remoteMcpSealingKey, remoteMcpToolScope } from "./remote-mcp";
import { guardWorldDispatch } from "./remote-mcp-world-grants";
import type { PipelineDocument } from "./pipeline";

type Json = Record<string, unknown>;
const ORIGIN = "https://tavonel.test";
const WORLD_A = `collection-${"a".repeat(32)}`;
const WORLD_B = `collection-${"b".repeat(32)}`;
const DIGEST = "d".repeat(64);
const world = (collectionId: string) => ({ collectionId, manifestDigest: DIGEST, revision: 1, updatedAt: "2026-12-01T00:00:00Z" });
const LEAKS = /SECRET|secretowner|pilot-alpha|immutable\/|sanitized\.pdf|collection-|[a-f0-9]{32}|2026-12-01/i;

const get = async () => {
  const response = await discovery(new Request(`${ORIGIN}/api/v1/discovery`, { headers: { authorization: "Bearer session" } }));
  return { status: response.status, body: await response.json() as Json };
};
async function rpc(method: string, params?: Json) {
  const response = await mcp(new Request(`${ORIGIN}/api/mcp`, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer tvnl_live_a" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  }));
  return { status: response.status, body: await response.json() as { result?: Json; error?: { data?: { code?: string } } } };
}
const call = async (args: Json = {}) => (await rpc("tools/call", { name: "discover_sources", arguments: args })).body.result as { isError: boolean; content: Array<{ text: string }>; structuredContent?: Json };
const listed = async () => (await rpc("tools/list")).body.result!.tools as Array<{ name: string; annotations?: Json; outputSchema?: Json }>;

beforeEach(() => {
  hoisted.role = "owner";
  hoisted.scopes = ["ask:read", "collections:read", "documents:read", "worlds:read"];
  hoisted.readable = null;
  hoisted.worlds = [world(WORLD_A), world(WORLD_B)];
  hoisted.groups = new Map([[WORLD_A, [["doc-SECRET-one"]]], [WORLD_B, [["doc-SECRET-two"], ["doc-elsewhere"]]]]);
  hoisted.nextCursor = null;
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_DISCOVER", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "remote-mcp-unit-test-sealing-secret-value");
  vi.stubEnv("TAVONEL_REMOTE_MCP_COHORT", "pilot-alpha");
  mocks.authenticateKey.mockImplementation(async () =>
    ({ ok: true, principal: { kind: "api-key", keyId: "key-1", workspaceKey: "pilot-alpha", userId: "user-secretowner", scopes: hoisted.scopes, authorizationRevision: 4 } }));
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("GET /api/v1/discovery", () => {
  it("answers counts only: no file name, path, id, digest or workspace leaves", async () => {
    const { status, body } = await get();
    expect(status).toBe(200);
    expect(JSON.stringify(body)).not.toMatch(LEAKS);
    expect(Object.keys(body).sort()).toEqual(["code", "listing_complete", "schema_version", "sources", "worlds"]);
    expect(body.sources).toEqual({
      total: 5,
      status: { sanitized: 2, ocr_ready: 1, operator_review: 0, refused: 1, stored: 1 },
      size_buckets: { under_1_mb: 1, from_1_to_10_mb: 1, from_10_to_50_mb: 1, from_50_mb: 1, unknown: 1 },
      lifecycle: { current: 3, version_ambiguous: 0, awaiting_preparation: 1, refused: 1 },
      ocr: { with_ocr_output: 1, without_ocr_output: 2, held_for_review: 0, review_reasons: {} },
      refusal_reasons: { ENCRYPTED_SOURCE: 1 },
    });
    // World B has a source this caller does not list, so it is not counted at all.
    expect(body.worlds).toEqual({ readable_active_worlds: 1, sources_in_an_active_world: 1, sources_not_in_an_active_world: 4, scan_complete: true });
    expect(body.listing_complete).toBe(true);
  });

  it("counts only what a member's source scope lets them list", async () => {
    hoisted.role = "member";
    hoisted.readable = ["doc-SECRET-two"];
    const { body } = await get();
    expect((body.sources as Json).total).toBe(1);
    expect(body.worlds).toEqual({ readable_active_worlds: 0, sources_in_an_active_world: 0, sources_not_in_an_active_world: 1, scan_complete: true });
  });

  it("refuses without documents:read, in the source list's own words", async () => {
    hoisted.scopes = ["worlds:read"];
    expect(await get()).toEqual({ status: 403, body: { code: "API_SCOPE_REQUIRED" } });
  });

  it("says when the World scan is partial", async () => {
    hoisted.nextCursor = WORLD_B;
    expect(((await get()).body.worlds as Json).scan_complete).toBe(false);
    hoisted.nextCursor = null;
    hoisted.groups.set(WORLD_B, "unavailable");
    expect(((await get()).body.worlds as Json).scan_complete).toBe(false);
  });

  it("keeps a reason code only when it is constant-shaped", () => {
    const row = { processingState: "operator_review", ocrReviewReasonCode: "invoice_2025_final.pdf", sanitizedSize: 1, hasOcrJson: false } as PipelineDocument;
    expect(summarizeSources([row]).ocr.review_reasons).toEqual({ OTHER: 1 });
  });
});

describe("discover_sources", () => {
  it("is neither listed nor callable with its flag off", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_DISCOVER", "1");
    expect((await listed()).map((tool) => tool.name)).not.toContain("discover_sources");
    expect(remoteMcpToolScope("discover_sources", true, true, true)).toBeUndefined();
    const result = await call();
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });

  it("is listed as read-only with an output schema, under documents:read", async () => {
    const tool = (await listed()).find((entry) => entry.name === "discover_sources")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tool.outputSchema).toEqual(DISCOVER_TOOL_DEFINITION.outputSchema);
    expect(remoteMcpToolScope("discover_sources", false)).toBe("documents:read");
    hoisted.scopes = ["worlds:read"];
    expect((await rpc("tools/call", { name: "discover_sources", arguments: {} })).status).toBe(403);
    expect((await listed()).map((entry) => entry.name)).not.toContain("discover_sources");
  });

  it("returns the counts with a sealed id, and audits the issue without names", async () => {
    const result = await call();
    expect(result.isError).toBe(false);
    const out = result.structuredContent!;
    expect(Object.keys(out).sort()).toEqual([...DISCOVER_TOOL_DEFINITION.outputSchema.required].sort());
    const { discovery_id: id, expires_at, ...counts } = out as Json & { discovery_id: string };
    expect(JSON.stringify(counts)).not.toMatch(LEAKS);
    // The id carries no identifier either: only an expiry and a nonce, plus the signature.
    expect(Buffer.from(id.slice(4).split(".")[0]!, "base64url").toString()).not.toMatch(/SECRET|secretowner|pilot/i);
    expect(Date.parse(expires_at as string) - Date.now()).toBeLessThanOrEqual(DISCOVERY_TTL_MS);
    const binding = { workspaceKey: "pilot-alpha", userId: "user-secretowner", authorizationRevision: 4 };
    expect(verifyDiscoveryId(id, binding, remoteMcpSealingKey()!)).toBe(true);
    const lines = vi.mocked(console.info).mock.calls.map(([line]) => String(line));
    const issued = lines.find((line) => line.includes("remote_mcp_discovery_issued"))!;
    expect(issued).toContain('"sources":5');
    expect(issued).not.toContain(id);
    expect(issued).not.toMatch(LEAKS);
    expect(lines.some((line) => line.includes("tavonel.remote_mcp_audit.v1") && line.includes("discover_sources"))).toBe(true);
  });

  it("takes no argument, and issues nothing without a signing secret", async () => {
    expect((await call({ workspace_id: "pilot-beta" })).content[0]!.text).toMatch(/^INPUT_INVALID/);
    vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "");
    const result = await call();
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^REMOTE_MCP_NOT_CONFIGURED/);
  });
});

describe("a token limited to Worlds", () => {
  it("is refused: the grant's dispatcher never reaches the summary route", async () => {
    const send = vi.fn(async () => new Response("{}"));
    const guarded = guardWorldDispatch([WORLD_A], send);
    const facade = createDiscoverFacade({
      handle: async () => null, key: Buffer.alloc(32, 7), principal: { workspaceKey: "pilot-alpha", userId: "u-1", authorizationRevision: 4 },
      call: async (request) => {
        const response = await guarded(`${ORIGIN}${request.path}`, { method: request.method });
        const body = await response.json() as { code?: string };
        throw new Error(`API_ERROR_${response.status}: ${body.code}`);
      },
    });
    const answered = await facade({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "discover_sources", arguments: {} } });
    expect(answered).toMatchObject({ result: { isError: true, content: [{ text: expect.stringMatching(/^ACCESS_DENIED: discover_sources/) }] } });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("discovery_id", () => {
  const key = Buffer.alloc(32, 7);
  const binding = { workspaceKey: "pilot-alpha", userId: "u-1", authorizationRevision: 4 };
  const now = Date.UTC(2026, 11, 1);

  it("verifies for its workspace, user and epoch until 15 minutes pass", () => {
    const { discovery_id: id } = issueDiscoveryId(binding, key, now);
    expect(verifyDiscoveryId(id, binding, key, now + DISCOVERY_TTL_MS - 1)).toBe(true);
    expect(verifyDiscoveryId(id, binding, key, now + DISCOVERY_TTL_MS)).toBe(false);
    for (const other of [{ ...binding, workspaceKey: "pilot-beta" }, { ...binding, userId: "u-2" }, { ...binding, authorizationRevision: 5 }]) {
      expect(verifyDiscoveryId(id, other, key, now)).toBe(false);
    }
    expect(verifyDiscoveryId(id, binding, Buffer.alloc(32, 8), now)).toBe(false);
  });

  it("refuses a changed payload or signature", () => {
    const { discovery_id: id } = issueDiscoveryId(binding, key, now);
    const [head, signature] = id.split(".") as [string, string];
    const forged = `dsc_${Buffer.from(JSON.stringify({ v: 1, exp: now * 2, n: "x" })).toString("base64url")}`;
    expect(verifyDiscoveryId(`${forged}.${signature}`, binding, key, now)).toBe(false);
    expect(verifyDiscoveryId(`${head}.${signature.slice(0, -1)}${signature.endsWith("A") ? "B" : "A"}`, binding, key, now)).toBe(false);
    expect(verifyDiscoveryId("dsc_garbage", binding, key, now)).toBe(false);
  });
});
