import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  MCP Apps on /api/mcp, behind TAVONEL_REMOTE_MCP_UI (lib/remote-mcp-ui.ts). The /api/v1 routes are one
  in-memory World with two revisions, so what is proved is this layer: the views it serves, the tools it
  links, the card data it adds and that the answer a host without UI reads is what it was. How a real
  host draws the views is not proved here.
*/

const A = "pilot-alpha";
const ORIGIN = "https://tavonel.test";
const WORLD = `collection-${"a".repeat(32)}`;
const D1 = `sha256:${"1".repeat(64)}`;
const D2 = `sha256:${"2".repeat(64)}`;
const SOURCE_SHA = `sha256:${"9".repeat(64)}`;
const EV = `ev_${"b".repeat(32)}`;

type Json = Record<string, unknown>;
const hoisted = vi.hoisted(() => ({ models: new Map<string, Record<string, unknown>>(), active: "", lensStatus: 200, citations: [] as unknown[] }));
const mocks = vi.hoisted(() => ({ authenticateKey: vi.fn(), toolCall: vi.fn(async () => null), timing: vi.fn(async () => "not_recorded") }));

vi.mock("@/lib/operations-alert-triggers", async (importOriginal) => ({ ...(await importOriginal<typeof import("./operations-alert-triggers")>()), recordMcpToolCall: mocks.toolCall }));
vi.mock("@/lib/operations-e2e-timing", async (importOriginal) => ({ ...(await importOriginal<typeof import("./operations-e2e-timing")>()), recordFirstMcpAnswerTiming: mocks.timing }));
vi.mock("@/lib/developer-store", async (importOriginal) => ({ ...(await importOriginal<typeof import("./developer-store")>()), authenticateDeveloperApiKey: mocks.authenticateKey }));
vi.mock("../app/api/v1/world/[id]/route", () => ({
  GET: async (request: Request) => {
    const model = hoisted.models.get(new URL(request.url).searchParams.get("manifest") ?? hoisted.active);
    return model ? Response.json({ code: "OK", model }) : Response.json({ code: "WORLD_NOT_FOUND" }, { status: 404 });
  },
}));
vi.mock("../app/api/v1/world/[id]/[lens]/route", () => ({
  GET: async () => hoisted.lensStatus !== 200
    ? Response.json({ code: "API_RATE_LIMITED" }, { status: hoisted.lensStatus })
    : Response.json({ code: "OK", world: { manifestDigest: hoisted.active }, evidence: (hoisted.models.get(hoisted.active) as { evidence: unknown[] }).evidence }),
}));
vi.mock("../app/api/v1/collections/[id]/ask/route", () => ({
  POST: async () => Response.json({ code: "GROUNDED_ANSWER", answer: "Revenue was $1.2B.", citations: hoisted.citations, retrievalPath: "compiled-retrieval-v1", activeWorld: { manifestDigest: hoisted.active } }),
}));

import { POST as mcp } from "../app/api/mcp/route";
import { compareFigures, markDiff } from "./remote-mcp-ui-diff";
import { DIFF_CARD_HTML, EVIDENCE_CARD_HTML } from "./remote-mcp-ui-html";
import { UI_CARD_META_KEY, UI_MIME_TYPE, UI_TOOL_RESOURCES } from "./remote-mcp-ui";

const read = <T,>(value: T) => ({ state: "read" as const, value });
const region = (id: string, excerpt: string, extra: Json = {}) => ({
  id, sourceId: "src-1", sourceVersionId: "dv_1", page: 4, bbox: [100, 200, 900, 260], blockId: "b", excerpt, authority: "primary", digest: SOURCE_SHA, ...extra,
});
const model = (digest: string, evidence: unknown[]) => ({
  schemaVersion: "tavonel.world_read_model.v1",
  world: { id: WORLD, manifestDigest: digest, status: "active", revision: read(2) },
  freshness: {}, objects: [], relations: [], evidence, files: [],
  history: [{ version: "v2", manifestDigest: D2, status: "active", activatedAt: read("2026-07-01T00:00:00.000Z"), activationCount: read(1) }],
});

async function rpc(method: string, params?: Json, token: string | null = "tvnl_live_a") {
  const response = await mcp(new Request(`${ORIGIN}/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  }));
  return await response.json() as { result?: Json; error?: { code: number; data?: { code: string } } };
}
type Result = { isError: boolean; content: Array<{ text: string }>; structuredContent?: Json; _meta?: Record<string, Json> };
const tool = async (name: string, args: Json) => (await rpc("tools/call", { name, arguments: args })).result as unknown as Result;
const card = (result: Result) => result._meta?.[UI_CARD_META_KEY] as Json & { items: Json[]; pairs: Array<Json & { kinds: string[]; before: Json & { url: string }; after: Json & { url: string } }> };
const tools = async () => (await rpc("tools/list")).result!.tools as Array<Json & { name: string; _meta?: { ui?: { resourceUri: string } } }>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "remote-mcp-unit-test-sealing-secret-value");
  vi.stubEnv("TAVONEL_REMOTE_MCP_COHORT", A);
  vi.stubEnv("TAVONEL_REMOTE_MCP_UI", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_STAGE2_TOOLS", "true");
  vi.spyOn(console, "info").mockImplementation(() => {});
  mocks.authenticateKey.mockResolvedValue({ ok: true, principal: { kind: "api-key", keyId: "key-a", workspaceKey: A, userId: "u-1", scopes: ["ask:read", "collections:download", "collections:read", "documents:read", "worlds:read"], authorizationRevision: 1 } });
  hoisted.lensStatus = 200;
  hoisted.active = D2;
  hoisted.citations = [{ evidenceId: EV, sourceVersionId: "dv_1", unitId: "u", pageNumber1: 4, bbox1000: [100, 200, 900, 260], excerpt: "Total revenue was $1.2B." }];
  hoisted.models = new Map([
    [D1, model(D1, [region("ev_old:c1", "Total revenue was $1,161M in fiscal 2025.")])],
    [D2, model(D2, [region(`${EV}:c1`, "Total revenue was $1.2B in fiscal 2025.")])],
  ]);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("flag off", () => {
  beforeEach(() => vi.stubEnv("TAVONEL_REMOTE_MCP_UI", "false"));
  it("links no tool, serves no view and adds nothing to a result", async () => {
    expect((await tools()).some((entry) => entry._meta !== undefined)).toBe(false);
    expect((await rpc("resources/read", { uri: "ui://tavonel/evidence" })).error?.data?.code).toBe("METHOD_NOT_FOUND");
    const result = await tool("get_evidence", { collectionId: WORLD });
    expect(result._meta).toBeUndefined();
    expect(result.structuredContent).toBeUndefined();
    expect(((await rpc("initialize", { protocolVersion: "2025-06-18" })).result!.capabilities as Json).resources).toBeUndefined();
  });
});

describe("the views", () => {
  it("serves both without a token, with the MCP Apps mime type", async () => {
    expect(((await rpc("initialize", { protocolVersion: "2025-06-18" }, null)).result!.capabilities as Json).resources).toEqual({});
    const list = (await rpc("resources/list", undefined, null)).result!.resources as Json[];
    expect(list.map((entry) => [entry.uri, entry.mimeType])).toEqual([["ui://tavonel/evidence", UI_MIME_TYPE], ["ui://tavonel/diff", UI_MIME_TYPE]]);
    for (const entry of list) {
      const contents = (await rpc("resources/read", { uri: entry.uri as string }, null)).result!.contents as Json[];
      expect(contents[0]).toMatchObject({ uri: entry.uri, mimeType: "text/html;profile=mcp-app", _meta: { ui: { prefersBorder: true } } });
    }
    expect((await rpc("resources/read", { uri: "ui://tavonel/nope" }, null)).error?.data?.code).toBe("NOT_FOUND");
  });

  it("lists them beside the tenant resources when those are on, which still need a token", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_RESOURCES", "true");
    expect((await rpc("resources/list", undefined, null)).error?.data?.code).toBe("AUTH_REQUIRED");
    expect((await rpc("resources/read", { uri: "ui://tavonel/diff" }, null)).result).toBeDefined();
  });

  it("links each card tool, and only those", async () => {
    const linked = Object.fromEntries((await tools()).flatMap((entry) => (entry._meta?.ui ? [[entry.name, entry._meta.ui.resourceUri]] : [])));
    // fetch and get_source_span are served only with their own flags on.
    const { fetch: _fetch, get_source_span: _span, ...expected } = UI_TOOL_RESOURCES;
    expect(linked).toEqual(expected);
  });

  it("is self-contained and never writes document text as markup", () => {
    for (const html of [EVIDENCE_CARD_HTML, DIFF_CARD_HTML]) {
      expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|<link|<script\s+src|@import|url\(/);
      expect(html).toContain("#6cf4c3");
      expect(html).toContain("ui/notifications/initialized");
      expect(() => new Function(html.slice(html.indexOf("<script>") + 8, html.indexOf("</script>")))).not.toThrow();
    }
  });
});

describe("card data", () => {
  it("adds an evidence card and structuredContent, leaving the text a plain host reads unchanged", async () => {
    const on = await tool("get_evidence", { collectionId: WORLD });
    vi.stubEnv("TAVONEL_REMOTE_MCP_UI", "false");
    const off = await tool("get_evidence", { collectionId: WORLD });
    expect(on.content).toEqual(off.content);
    expect(on.structuredContent).toEqual(JSON.parse(off.content[0]!.text));
    const [first] = card(on).items;
    expect(first).toMatchObject({ page: 4, bbox: [100, 200, 900, 260], sha256: SOURCE_SHA, evidenceId: `${EV}:c1` });
    const url = new URL(first!.url as string);
    expect(url.pathname).toBe("/workspace/world");
    expect(Object.fromEntries(url.searchParams)).toEqual({ collection: WORLD, manifest: D2, lens: "evidence", evidence: `${EV}:c1` });
  });

  it("gives ask_world citations their sha256 and page link from the evidence rows", async () => {
    const result = await tool("ask_world", { collectionId: WORLD, question: "What was revenue?" });
    expect(card(result).items[0]).toMatchObject({ page: 4, sha256: SOURCE_SHA, evidenceId: `${EV}:c1` });
    expect(result.structuredContent).toEqual(JSON.parse(result.content[0]!.text));
  });

  it("still draws the citation when the evidence rows cannot be read, without a sha256 or a link", async () => {
    hoisted.lensStatus = 429;
    const result = await tool("ask_world", { collectionId: WORLD, question: "What was revenue?" });
    expect(result.isError).toBe(false);
    expect(card(result).items[0]).toMatchObject({ page: 4, sha256: null, url: null, excerpt: "Total revenue was $1.2B." });
  });

  it("pairs a replaced passage and marks the rounded figure, keeping get_revision_diff's contract", async () => {
    const args = { world_id: WORLD, from: D1, to: D2 };
    const on = await tool("get_revision_diff", args);
    vi.stubEnv("TAVONEL_REMOTE_MCP_UI", "false");
    const off = await tool("get_revision_diff", args);
    expect(on.structuredContent).toEqual(off.structuredContent);
    expect(on.content).toEqual(off.content);
    expect(on.content[0]!.text).not.toContain("1,161");
    const [pair] = card(on).pairs;
    expect(pair!.kinds).toEqual(["rounded"]);
    expect(pair!.before.segments).toContainEqual({ t: "$1,161M", k: "rounded" });
    expect(pair!.after.segments).toContainEqual({ t: "$1.2B", k: "rounded" });
    expect(new URL(pair!.before.url).searchParams.get("manifest")).toBe(D1);
    expect(new URL(pair!.after.url).searchParams.get("manifest")).toBe(D2);
  });

  it("adds no card to a failed call", async () => {
    const result = await tool("get_revision_diff", { world_id: WORLD, from: D1, to: `sha256:${"7".repeat(64)}` });
    expect(result.isError).toBe(true);
    expect(result._meta?.[UI_CARD_META_KEY]).toBeUndefined();
  });
});

describe("figures", () => {
  it.each([
    ["$1,161M", "$1.2B", "rounded"],
    ["12.4%", "12%", "rounded"],
    ["$1,200M", "$1.2B", "reformatted"],
    ["$1,161M", "$1.3B", null],
    ["30", "31", null],
    ["1,161", "$1.2B", null],
    ["$5M", "€5M", null],
  ])("%s -> %s is %s", (before, after, expected) => expect(compareFigures(before, after)).toBe(expected));

  it("marks a changed value as changed", () => {
    expect(markDiff("Payment is due in 30 days.", "Payment is due in 45 days.").kinds).toEqual(["changed"]);
  });
});
