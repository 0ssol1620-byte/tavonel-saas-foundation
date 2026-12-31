import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  find_worlds, ask_across_worlds and list_compile_jobs through the real /api/mcp route, plus the member scope of
  GET /api/compile-jobs. The World list, ask and evidence routes are in-memory stand-ins (their own tenant, scope and
  plan checks are proved by their own tests); the compile-jobs list route is the real one over a stand-in store.
*/

const A = "pilot-alpha";
const B = "pilot-beta";
const ORIGIN = "https://tavonel.test";
const id = (c: string) => `collection-${c.repeat(32)}`;
const W1 = id("a");
const W2 = id("b");
const FOREIGN = id("f");
const DIGEST = `sha256:${"1".repeat(64)}`;
const V2 = ["find_worlds", "ask_across_worlds", "list_compile_jobs"];
const FLAGS = ["TAVONEL_WORLD_ROUTER", "TAVONEL_CROSS_WORLD_ASK", "TAVONEL_REMOTE_MCP_COMPILE_JOB_LIST"];
const DOC_1 = "11111111-1111-4111-8111-111111111111";
const DOC_2 = "22222222-2222-4222-8222-222222222222";

type Json = Record<string, unknown>;
const hoisted = vi.hoisted(() => ({
  worlds: new Map<string, Array<Record<string, unknown>>>(),
  answers: new Map<string, { status: number; body: Record<string, unknown> } | "hang">(),
  lens: new Map<string, Record<string, unknown>>(),
  jobs: new Map<string, Array<Record<string, unknown>>>(),
  readable: new Set<string>(),
  scopeFails: false,
  role: "owner",
  calls: [] as string[],
}));
const mocks = vi.hoisted(() => ({ authenticateKey: vi.fn() }));
const workspaceOf = vi.hoisted(() => (request: Request) => (request.headers.get("authorization") ?? "").includes("_b") ? "pilot-beta" : "pilot-alpha");

vi.mock("@/lib/operations-alert-triggers", async (original) => ({ ...(await original<typeof import("./operations-alert-triggers")>()), recordMcpToolCall: vi.fn(async () => null) }));
vi.mock("@/lib/operations-e2e-timing", async (original) => ({ ...(await original<typeof import("./operations-e2e-timing")>()), recordFirstMcpAnswerTiming: vi.fn(async () => "not_recorded") }));
vi.mock("@/lib/developer-store", async (original) => ({ ...(await original<typeof import("./developer-store")>()), authenticateDeveloperApiKey: mocks.authenticateKey }));
vi.mock("@/lib/developer-auth", async (original) => ({
  ...(await original<typeof import("./developer-auth")>()),
  authorizeFoundationRequest: async (request: Request) => ({ ok: true, principal: { workspaceKey: workspaceOf(request), userId: "u1", workspaceRole: hoisted.role } }),
}));
vi.mock("@/lib/compile-job-store", async (original) => ({
  ...(await original<typeof import("./compile-job-store")>()),
  listWorkspaceCompileJobs: async (workspaceKey: string, limit = 10) => ({ ok: true, value: (hoisted.jobs.get(workspaceKey) ?? []).slice(0, limit) }),
}));
vi.mock("@/lib/member-source-scope", async (original) => ({
  ...(await original<typeof import("./member-source-scope")>()),
  filterMemberReadableDocumentIds: async (_viewer: unknown, ids: string[]) => hoisted.scopeFails
    ? { ok: false, code: "MEMBER_SOURCE_SCOPE_UNAVAILABLE" }
    : { ok: true, documentIds: new Set(ids.filter((entry) => hoisted.readable.has(entry))) },
}));
vi.mock("../app/api/v1/collections/route", () => ({
  GET: async (request: Request) => {
    hoisted.calls.push("list");
    return Response.json({ code: "COLLECTIONS_LISTED", collections: hoisted.worlds.get(workspaceOf(request)) ?? [], page: { nextCursor: null } });
  },
}));
vi.mock("../app/api/v1/collections/[id]/ask/route", () => ({
  POST: async (_request: Request, context: { params: Promise<{ id: string }> }) => {
    const { id: world } = await context.params;
    hoisted.calls.push(`ask:${world}`);
    const answer = hoisted.answers.get(world);
    if (answer === "hang") return new Promise<Response>(() => undefined);
    return Response.json(answer?.body ?? { code: "ACTIVE_WORLD_NOT_FOUND" }, { status: answer?.status ?? 409 });
  },
}));
vi.mock("../app/api/v1/world/[id]/[lens]/route", () => ({
  GET: async (_request: Request, context: { params: Promise<{ id: string }> }) => {
    const { id: world } = await context.params;
    hoisted.calls.push(`lens:${world}`);
    return Response.json(hoisted.lens.get(world) ?? {}, { status: hoisted.lens.has(world) ? 200 : 404 });
  },
}));

import { GET as listCompileJobs } from "../app/api/compile-jobs/route";
import { POST as mcp } from "../app/api/mcp/route";
import { remoteMcpToolScope } from "./remote-mcp";
import { resetRemoteMcpLimits } from "./remote-mcp-limits";
import { V2_TOOL_DEFINITIONS, createV2ToolsFacade } from "./remote-mcp-v2-tools";

const SCOPES = ["ask:read", "collections:read", "documents:read", "worlds:read"];
const keys: Record<string, { workspaceKey: string; scopes: string[] }> = {
  tvnl_live_a: { workspaceKey: A, scopes: SCOPES },
  tvnl_live_b: { workspaceKey: B, scopes: SCOPES },
  tvnl_live_documents_only: { workspaceKey: A, scopes: ["documents:read"] },
};

const world = (collectionId: string, title: string, updatedAt = "2026-01-01T00:00:00Z") => ({ collectionId, title, source_names: [title], document_count: 1, updatedAt, manifestDigest: DIGEST });
const region = (n: string, text: string) => ({ id: `ev_${n}:c1`, sourceId: "s", sourceVersionId: `v_${n}`, page: 3, digest: `sha256:${n.repeat(64)}`, excerpt: text });
const grounded = (n: string, excerpt: string) => ({
  status: 200,
  body: {
    code: "GROUNDED_ANSWER", status: "grounded", retrievalPath: "compiled-retrieval-v1", activeWorld: { manifestDigest: DIGEST },
    retrieval: { compileRunId: "run-1", degradations: [] }, citations: [{ evidenceId: `ev_${n}`, pageNumber1: 3, excerpt }],
  },
});
const abstained = (degradations: string[] = []) => ({
  status: 200,
  body: { code: "ANSWER_ABSTAINED", status: "abstained", retrievalPath: "compiled-retrieval-v1", activeWorld: { manifestDigest: DIGEST }, retrieval: { compileRunId: "run-1", degradations }, citations: [] },
});
function answered(worldId: string, n: string, text: string) {
  hoisted.answers.set(worldId, grounded(n, text));
  hoisted.lens.set(worldId, { code: "OK", world: { manifestDigest: DIGEST }, evidence: [region(n, `Before. ${text} After.`)] });
}
const job = (n: number, documentIds: string[], state = "ready") => ({
  jobId: `cjob-${n}`, state, documentIds, documentsReady: 1, documentsTotal: documentIds.length, blocked: [], collectionId: null,
  workspaceKey: A, createdByUserId: "someone", createdAt: `2026-01-0${n}T00:00:00Z`, updatedAt: `2026-01-0${n}T00:00:00Z`,
});

async function rpc(method: string, params: Json | undefined, token = "tvnl_live_a") {
  const response = await mcp(new Request(`${ORIGIN}/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  }));
  return { status: response.status, body: await response.json() as { result?: Json; error?: { data?: { code?: string } } } };
}
type ToolResult = { isError: boolean; content: Array<{ text: string }>; structuredContent?: Json };
const tool = async (name: string, args: Json, token?: string) => (await rpc("tools/call", { name, arguments: args }, token)).body.result as unknown as ToolResult;
const names = async (token?: string) => ((await rpc("tools/list", undefined, token)).body.result!.tools as Array<{ name: string }>).map((entry) => entry.name);
const errorText = (result: ToolResult) => (result.isError ? result.content[0]!.text : "");
/** The call succeeded and carries exactly the top-level keys the tool's outputSchema requires. */
function ok(definition: { outputSchema: { required: readonly string[] } }, result: ToolResult): Json {
  expect(errorText(result)).toBe("");
  expect(Object.keys(result.structuredContent!).sort()).toEqual([...definition.outputSchema.required].sort());
  return result.structuredContent!;
}
const on = () => { for (const flag of FLAGS) vi.stubEnv(flag, "true"); };

beforeEach(() => {
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "remote-mcp-unit-test-sealing-secret-value");
  vi.stubEnv("TAVONEL_REMOTE_MCP_COHORT", `${A},${B}`);
  for (const flag of FLAGS) vi.stubEnv(flag, "");
  resetRemoteMcpLimits();
  hoisted.worlds = new Map([[A, [world(W1, "Apple Inc. — Form 10-K FY2025"), world(W2, "NVIDIA Corporation — Form 10-K FY2025", "2026-02-01T00:00:00Z")]], [B, [world(FOREIGN, "Secret Apple plan")]]]);
  hoisted.answers = new Map();
  hoisted.lens = new Map();
  hoisted.jobs = new Map([[A, [job(3, [DOC_1, DOC_2]), job(2, [DOC_2], "failed"), job(1, [DOC_1])]], [B, []]]);
  hoisted.readable = new Set([DOC_1]);
  hoisted.scopeFails = false;
  hoisted.role = "owner";
  hoisted.calls = [];
  mocks.authenticateKey.mockImplementation(async (token: string) => {
    const key = keys[token];
    return key ? { ok: true, principal: { ...key, keyId: "k", userId: "u1", authorizationRevision: 1, expiresAt: null, worldLimited: false } } : { ok: false, code: "API_KEY_INVALID" };
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("flags off", () => {
  it("lists none of the v2 tools, calls none and reads nothing", async () => {
    const listed = await names();
    for (const name of V2) expect(listed).not.toContain(name);
    for (const name of V2) {
      expect(errorText(await tool(name, {}))).toMatch(/^TOOL_NOT_FOUND/);
      expect(remoteMcpToolScope(name, true, true, true, {})).toBeUndefined();
    }
    expect(hoisted.calls).toEqual([]);
  });

  it("is on only for exactly \"true\", one tool per flag", async () => {
    for (const flag of FLAGS) vi.stubEnv(flag, "TRUE");
    expect((await names()).filter((name) => V2.includes(name))).toEqual([]);
    for (const [index, flag] of FLAGS.entries()) {
      for (const other of FLAGS) vi.stubEnv(other, other === flag ? "true" : "");
      expect((await names()).filter((name) => V2.includes(name))).toEqual([V2[index]]);
    }
  });
});

describe("scope", () => {
  it("lists and allows nothing to a key without the tool's scope", async () => {
    on();
    expect((await names("tvnl_live_documents_only")).filter((name) => V2.includes(name))).toEqual([]);
    for (const name of V2) {
      const outcome = await rpc("tools/call", { name, arguments: {} }, "tvnl_live_documents_only");
      expect([outcome.status, outcome.body.error?.data?.code]).toEqual([403, "API_SCOPE_REQUIRED"]);
    }
    expect(hoisted.calls).toEqual([]);
  });
});

describe("find_worlds", () => {
  beforeEach(on);

  it("ranks only the caller's Worlds", async () => {
    const out = ok(V2_TOOL_DEFINITIONS.findWorlds, await tool("find_worlds", { entity: "Apple" }));
    expect((out.worlds as Json[]).map((entry) => entry.world_id)).toEqual([W1]);
    expect(out.scan_complete).toBe(true);
    const other = ok(V2_TOOL_DEFINITIONS.findWorlds, await tool("find_worlds", { entity: "Apple" }, "tvnl_live_b"));
    expect((other.worlds as Json[]).map((entry) => entry.world_id)).toEqual([FOREIGN]);
  });

  it("finds a topic its name does not say, among the caller's Worlds only", async () => {
    hoisted.worlds.set(A, [{ ...world(W1, "FHFA"), keywords: ["new", "home", "sales", "rose"] }, world(W2, "FEDERAL RESERVE press release")]);
    hoisted.worlds.set(B, [{ ...world(FOREIGN, "Census"), keywords: ["new", "home", "sales"] }]);
    const out = ok(V2_TOOL_DEFINITIONS.findWorlds, await tool("find_worlds", { query: "new home sales" }));
    expect((out.worlds as Json[]).map((entry) => entry.world_id)).toEqual([W1]);
    expect(JSON.stringify(out)).not.toContain("rose");
  });

  it("refuses arguments it does not take, a workspace among them", async () => {
    expect(errorText(await tool("find_worlds", { workspace: B }))).toMatch(/^INPUT_INVALID/);
  });
});

describe("ask_across_worlds", () => {
  beforeEach(on);
  const ask = (world_ids: string[], token?: string) => tool("ask_across_worlds", { question: "What was revenue?", world_ids }, token);

  it("sets two Worlds' regions side by side and never says they agree", async () => {
    answered(W1, "a", "Revenue was 36.");
    answered(W2, "b", "Revenue was 36.00.");
    const out = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await ask([W1, W2]));
    expect([out.verdict, out.label, out.coverage]).toEqual(["juxtaposed", "cross-world", "complete"]);
    expect(out.codes).toEqual(["PERIOD_UNKNOWN"]);
    expect((out.claims as Json[]).map((claim) => claim.relation)).toEqual(["single_source", "single_source"]);
    expect((out.evidence as Json[]).map((entry) => [entry.world_id, entry.document_sha256, entry.excerpt])).toEqual([
      [W1, `sha256:${"a".repeat(64)}`, "Revenue was 36."], [W2, `sha256:${"b".repeat(64)}`, "Revenue was 36.00."],
    ]);
  });

  // Live 2026-12-30: each World's Ask grounded unrelated questions, and the tool set them side by side.
  it.each([
    "What was the ECB interest rate decision?",
    "Who won the 2022 World Cup?",
    "who won the 2022 world cup",
  ])("abstains on an off-topic question although every World cited something: %s", async (question) => {
    for (const [worldId, n] of [[W1, "a"], [W2, "b"]] as const) {
      answered(worldId, n, "The Federal Reserve held the interest rate after its policy decision for the world economy.");
      // A reranker score high enough for one World's own floor does not admit it here.
      const citations = hoisted.answers.get(worldId) as unknown as { body: { citations: Json[] } };
      citations.body.citations[0]!.retrieval = { rerankerScore: 0.2 };
    }
    const out = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await tool("ask_across_worlds", { question, world_ids: [W1, W2] }));
    expect([out.verdict, out.evidence, out.claims]).toEqual(["abstained", [], []]);
    expect(out.codes).toEqual(["EVIDENCE_OFF_TOPIC", "missing_evidence"]);
    expect((out.worlds as Json[]).map((entry) => entry.status)).toEqual(["not_found", "not_found"]);
  });

  it("sets side by side the Worlds that each answer one part of the question", async () => {
    answered(W1, "a", "The CPI and PCE price index rose, and the FOMC held the interest rate.");
    answered(W2, "b", "New home sales rose last month.");
    const question = "How do PCE, CPI and the FOMC rate decision compare with new home sales?";
    const out = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await tool("ask_across_worlds", { question, world_ids: [W1, W2] }));
    expect([out.verdict, out.label]).toEqual(["juxtaposed", "cross-world"]);
    expect((out.evidence as Json[]).map((entry) => entry.world_id)).toEqual([W1, W2]);
  });

  it.each(["What was the ECB rate decision?", "Who won the 2022 World Cup?"])(
    "abstains although one World's words come close: %s", async (question) => {
      answered(W1, "a", "These estimates can be revised. Hotel prices rose during the World Cup.");
      answered(W2, "b", "The interest rate decision moved new home sales.");
      const out = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await tool("ask_across_worlds", { question, world_ids: [W1, W2] }));
      expect([out.verdict, out.evidence]).toEqual(["abstained", []]);
    });

  it("abstains when only uncited packet text names the ECB", async () => {
    answered(W1, "a", "The Committee decided to raise the target range for the federal funds rate.");
    const answer = hoisted.answers.get(W1) as unknown as { body: Json };
    answer.body.contextPacket = { items: [{ text: "The ECB also met." }] };
    const out = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await tool("ask_across_worlds", { question: "What was the ECB rate decision?", world_ids: [W1] }));
    expect([out.verdict, out.evidence]).toEqual(["abstained", []]);
  });

  it("abstains on a share no cited sentence states, keeping the neighbouring regions as context", async () => {
    answered(W1, "a", "Our ten largest customers accounted for 76% of our net revenue from TSMC wafers.");
    answered(W2, "b", "NVIDIA revenue rose.");
    const out = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await tool("ask_across_worlds", { question: "TSMC 순매출 중 NVIDIA 비중은?", world_ids: [W1, W2] }));
    expect([out.verdict, out.label, out.claims, out.evidence]).toEqual(["abstained", null, [], []]);
    expect(out.codes).toEqual(expect.arrayContaining(["METRIC_UNCONFIRMED", "missing_evidence"]));
    expect((out.context_evidence as Json[]).map((entry) => entry.world_id)).toEqual([W1, W2]);
  });

  it("keeps the World that bears on the question and leaves the other out", async () => {
    answered(W1, "a", "Apple revenue was 36.");
    answered(W2, "b", "Deliveries of wafers rose.");
    const out = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await ask([W1, W2]));
    expect([out.verdict, out.label]).toEqual(["answered", "single-world"]);
    expect((out.evidence as Json[]).map((entry) => entry.world_id)).toEqual([W1]);
    expect(out.codes).toContain("EVIDENCE_OFF_TOPIC");
  });

  // The codes below were unreachable while every Evidence carried null metadata.
  describe("structured metadata from the cited text", () => {
    const twoApple = () => hoisted.worlds.set(A, [world(W1, "Apple Inc. — Form 10-K"), world(W2, "Apple Inc. — Press release")]);
    const judge = async (first: string, second: string, question = "What was Apple revenue?") => {
      answered(W1, "a", first);
      answered(W2, "b", second);
      return ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await tool("ask_across_worlds", { question, world_ids: [W1, W2] }));
    };
    const relations = (out: Json) => (out.claims as Json[]).map((claim) => claim.relation);

    it("reports a conflict between two documents of one company and period", async () => {
      twoApple();
      const out = await judge("Apple revenue for fiscal 2025 was $416 billion.", "Apple revenue for fiscal 2025 was $391 billion.");
      expect([out.verdict, out.codes, relations(out)]).toEqual(["conflict", [], ["conflict"]]);
    });

    it("corroborates the same figure written two ways", async () => {
      twoApple();
      const out = await judge("Apple revenue for fiscal 2025 was $1.5 billion.", "Apple net sales for fiscal 2025 were $1,500 million.");
      expect([out.verdict, relations(out)]).toEqual(["answered", ["corroborated"]]);
    });

    it("does not call a rounded figure a conflict", async () => {
      twoApple();
      const out = await judge("Apple revenue for fiscal 2025 was $416.2 billion.", "Apple revenue for fiscal 2025 was $416,161 million.");
      expect([out.verdict, out.codes]).toEqual(["juxtaposed", ["VALUE_NOT_COMPARABLE"]]);
    });

    it.each([
      ["PERIOD_DIFFERS", "Apple revenue for fiscal 2025 was $5.", "Apple revenue for fiscal 2024 was $4."],
      ["UNIT_DIFFERS", "Apple revenue for fiscal 2025 was $5.", "Apple revenue for fiscal 2025 was €4."],
      ["DENOMINATOR_DIFFERS", "Apple revenue from services represented 26% of total revenue.", "Apple revenue from services represented 40% of product revenue."],
    ])("sets side by side with %s", async (code, first, second) => {
      twoApple();
      const out = await judge(first, second);
      expect(out.verdict).toBe("juxtaposed");
      expect(out.codes).toContain(code);
      expect(relations(out)).not.toContain("conflict");
    });

    it("names what stops two companies being read like for like", async () => {
      const out = await judge("Revenue for fiscal 2025 was $5.", "Revenue for fiscal 2025 was NT$4.", "Compare Apple and NVIDIA revenue");
      // Each company's fiscal 2025 is its own range of days.
      expect([out.verdict, out.codes]).toEqual(["juxtaposed", ["PERIOD_DIFFERS", "UNIT_DIFFERS"]]);
    });

    it("reports SIDE_MISSING when one compared company has no evidence", async () => {
      answered(W1, "a", "Apple revenue was $5.");
      hoisted.answers.set(W2, abstained());
      const out = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await tool("ask_across_worlds", { question: "Compare Apple and NVIDIA revenue", world_ids: [W1, W2] }));
      expect(out.verdict).toBe("partial");
      expect(out.codes).toEqual(["SIDE_MISSING", "missing_evidence"]);
    });
  });

  it("answers from one World as single-world", async () => {
    answered(W1, "a", "Revenue was 36.");
    const out = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await ask([W1]));
    expect([out.verdict, out.label]).toEqual(["answered", "single-world"]);
  });

  it("is partial when a World could not be searched, and never reads it as empty", async () => {
    answered(W1, "a", "Revenue was 36.");
    const out = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await ask([W1, W2]));
    expect([out.verdict, out.coverage]).toEqual(["partial", "incomplete_coverage"]);
    expect(out.worlds).toContainEqual({ world_id: W2, status: "error" });
    expect(out.codes).not.toContain("NO_EVIDENCE");
  });

  it("says NO_EVIDENCE only when every World was searched in full", async () => {
    hoisted.answers.set(W1, abstained());
    expect(ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await ask([W1])).codes).toContain("NO_EVIDENCE");
    hoisted.answers.set(W1, abstained(["dense retrieval skipped"]));
    const degraded = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await ask([W1]));
    expect(degraded.codes).not.toContain("NO_EVIDENCE");
    expect(degraded.worlds).toEqual([{ world_id: W1, status: "index_incomplete" }]);
  });

  it.each([
    ["the fallback path", () => hoisted.answers.set(W1, { status: 200, body: { status: "grounded", retrievalPath: "excerpt-concatenation-fallback", citations: [] } }), "index_incomplete"],
    ["a source refusal", () => hoisted.answers.set(W1, { status: 403, body: { code: "CONNECTOR_SOURCE_ACCESS_DENIED" } }), "forbidden"],
    ["a World that moved between ask and evidence", () => { answered(W1, "a", "x"); hoisted.lens.set(W1, { world: { manifestDigest: `sha256:${"2".repeat(64)}` }, evidence: [] }); }, "stale"],
  ])("abstains on %s", async (_label, arrange, status) => {
    arrange();
    const out = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await ask([W1]));
    expect([out.verdict, out.evidence]).toEqual(["abstained", []]);
    expect(out.worlds).toEqual([{ world_id: W1, status }]);
  });

  it("sets aside a citation whose region cannot be found", async () => {
    answered(W1, "a", "Revenue was 36.");
    hoisted.lens.set(W1, { world: { manifestDigest: DIGEST }, evidence: [] });
    const out = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, await ask([W1]));
    expect([out.verdict, out.evidence]).toEqual(["abstained", []]);
    expect(out.codes).toContain("CITATION_INVALID");
  });

  it("refuses another workspace's World exactly as one that does not exist, and searches nothing", async () => {
    const foreign = errorText(await ask([W1, FOREIGN]));
    expect(foreign).toMatch(/^NOT_FOUND/);
    expect(errorText(await ask([W1, id("9")]))).toBe(foreign);
    expect(hoisted.calls.filter((call) => call.startsWith("ask:"))).toEqual([]);
  });

  it("refuses more than eight Worlds rather than cutting the list", async () => {
    expect(errorText(await ask(["1", "2", "3", "4", "5", "6", "7", "8", "9"].map(id)))).toMatch(/^INPUT_INVALID/);
    expect(hoisted.calls).toEqual([]);
  });

  it("reports a World still running at the deadline as timeout and one never started as not_searched", async () => {
    const ids = ["1", "2", "3", "4"].map(id);
    const handle = createV2ToolsFacade({
      handle: async () => null, principal: { workspaceKey: A, authorizationRevision: 1 }, deadlineMs: 20,
      flags: { findWorlds: false, askAcrossWorlds: true, listCompileJobs: false },
      call: async ({ path }) => path.startsWith("/api/v1/collections?") ? { collections: ids.map((collectionId) => ({ collectionId })), page: {} } : new Promise(() => undefined),
    });
    const reply = await handle({ id: 1, method: "tools/call", params: { name: "ask_across_worlds", arguments: { question: "What was revenue?", world_ids: ids } } }) as { result: ToolResult };
    const out = ok(V2_TOOL_DEFINITIONS.askAcrossWorlds, reply.result);
    expect((out.worlds as Json[]).map((entry) => entry.status)).toEqual(["timeout", "timeout", "timeout", "not_searched"]);
  });
});

describe("list_compile_jobs", () => {
  beforeEach(on);
  const ids = (out: Json) => (out.jobs as Json[]).map((entry) => entry.job_id);

  it("lists newest first with no document, member or workspace field", async () => {
    const out = ok(V2_TOOL_DEFINITIONS.listCompileJobs, await tool("list_compile_jobs", {}));
    expect(ids(out)).toEqual(["cjob-3", "cjob-2", "cjob-1"]);
    expect(JSON.stringify(out)).not.toMatch(/documentIds|workspaceKey|createdByUserId|pilot-|11111111/);
  });

  it("filters by state and says when the limit cut the list", async () => {
    expect(ids(ok(V2_TOOL_DEFINITIONS.listCompileJobs, await tool("list_compile_jobs", { state: "failed" })))).toEqual(["cjob-2"]);
    const cut = ok(V2_TOOL_DEFINITIONS.listCompileJobs, await tool("list_compile_jobs", { limit: 1 }));
    expect([ids(cut), cut.truncated]).toEqual([["cjob-3"], true]);
    expect(errorText(await tool("list_compile_jobs", { state: "done" }))).toMatch(/^INPUT_INVALID/);
  });

  it("shows a member only jobs whose every source is in their scope", async () => {
    hoisted.role = "member";
    expect(ids(ok(V2_TOOL_DEFINITIONS.listCompileJobs, await tool("list_compile_jobs", {})))).toEqual(["cjob-1"]);
  });

  it("shows another workspace none of them", async () => {
    expect(ids(ok(V2_TOOL_DEFINITIONS.listCompileJobs, await tool("list_compile_jobs", {}, "tvnl_live_b")))).toEqual([]);
  });
});

describe("GET /api/compile-jobs member scope", () => {
  const get = async () => {
    const response = await listCompileJobs(new Request(`${ORIGIN}/api/compile-jobs`));
    return { status: response.status, body: await response.json() as { code: string; jobs?: Array<{ jobId: string }> } };
  };

  it("returns an owner the page as it was", async () => {
    expect((await get()).body.jobs!.map((entry) => entry.jobId)).toEqual(["cjob-3", "cjob-2", "cjob-1"]);
  });

  it("drops a member's job with any source out of scope, and one that names none", async () => {
    hoisted.role = "member";
    hoisted.jobs.get(A)!.push(job(4, []));
    const { body } = await get();
    expect(body.jobs!.map((entry) => entry.jobId)).toEqual(["cjob-1"]);
    expect(JSON.stringify(body)).not.toContain(DOC_2);
  });

  it("refuses rather than list when the scope cannot be read", async () => {
    hoisted.role = "member";
    hoisted.scopeFails = true;
    expect(await get()).toEqual({ status: 503, body: { code: "MEMBER_SOURCE_SCOPE_UNAVAILABLE" } });
  });
});

describe("tool limits", () => {
  it("holds ask_across_worlds to its own per-minute limit", async () => {
    on();
    vi.stubEnv("TAVONEL_REMOTE_MCP_TOOL_LIMITS", "true");
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await rpc("tools/call", { name: "ask_across_worlds", arguments: {} })).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
  });
});
