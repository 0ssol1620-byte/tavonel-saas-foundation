import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These suites are about other gates; derived customer-data admission is pinned in derived-data-admission.test.ts.
vi.mock("@/lib/derived-data-admission", () => ({
  admitsDerivedCustomerData: async () => true, derivedCustomerDataRefusal: async () => null,
  DERIVED_DATA_REFUSED: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE",
}));

/*
  The SOTA runtime gate at the two routes (sota-rollout.ts). The gate's own rules are
  sota-rollout.test.ts's subject; here the pipeline is stubbed and what is proved is the wiring:
  with the variables unset or not naming this collection, `sota` is NOT a property of the pipeline
  input at all (the pre-gate call, so retrieval-sota-flag-off.test.ts's golden still applies); with them
  set it is the named profile; a projected member's input carries the projection AND the profile (the
  pipeline filters the pool by the projection); and what is logged is integers, never text.
*/
const fx = vi.hoisted(() => ({
  authorize: vi.fn(), revalidate: vi.fn(), activeWorld: vi.fn(), freshness: vi.fn(), sourceIds: vi.fn(),
  viewerAccess: vi.fn(), pipeline: vi.fn(), indexState: vi.fn(), runtime: vi.fn(), wholeWorld: vi.fn(), decide: vi.fn(),
}));
vi.mock("@/lib/developer-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./developer-auth")>()),
  authorizeFoundationRequest: fx.authorize, revalidateFoundationAuthorization: fx.revalidate,
}));
vi.mock("@/lib/world-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./world-store")>()), getFoundationActiveWorld: fx.activeWorld, getWorldFreshness: fx.freshness,
}));
vi.mock("@/lib/active-world-source-access", () => ({ loadActiveWorldSourceIds: fx.sourceIds }));
vi.mock("@/lib/connector-source-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./connector-source-access")>()), checkConnectorSourceAccessForViewer: fx.viewerAccess,
}));
vi.mock("@/lib/member-source-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./member-source-scope")>()), memberCollectionScopeRefusal: fx.wholeWorld,
}));
vi.mock("@/lib/member-projection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./member-projection")>()), decideMemberProjection: fx.decide,
}));
vi.mock("@/lib/retrieval-pipeline", () => ({ runRetrievalPipeline: fx.pipeline }));
vi.mock("@/lib/retrieval-index-status", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./retrieval-index-status")>()), readRetrievalIndexState: fx.indexState,
}));
vi.mock("@/lib/retrieval-runtime-config", () => ({ resolveConfiguredProductionRetrievalRuntime: fx.runtime }));

import { POST as ask } from "../app/api/collections/[id]/ask/route";
import { POST as search } from "../app/api/collections/[id]/search/route";
import { resetLocalWorkspaceOperationsForTest } from "./workspace-operation-guard";
import { resetWorkspaceCostGuard } from "./workspace-cost-guard";
import type { ProjectionDecision } from "./member-projection";
import { SOTA_CONVERSATIONAL_ONLY_KEYS } from "./sota-rollout";

const WS = "pilot-sotagate";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const COLLECTION = `collection-${"a".repeat(32)}`;
const OTHER = `collection-${"b".repeat(32)}`;
const D1 = "00000001-d0c0-4d0c-8d0c-d0c0d0c0d0c0";
const WORLD = { manifestDigest: `sha256:${"d".repeat(64)}`, revision: 3, worldStateId: "world-state-1", candidateObjectKey: "c.json" };
const principal = (workspaceRole: "owner" | "member") => ({ kind: "session", workspaceKey: WS, userId: USER, accessSource: "paid",
  scopes: ["ask:read", "worlds:read"], authorizationRevision: 4, workspaceRole });
const PARTIAL: ProjectionDecision = { kind: "partial", key: "4:sha256:abc", allowedDocumentIds: new Set([D1]), sourceCount: 2, admittedSourceCount: 1 };
const DIAGNOSTICS = { compileRunId: "run-1", retrievalProfileId: "p", rerankerApplied: false, gateRejections: [], degradations: [],
  lexicalCandidateCount: 0, denseCandidateCount: 0, structureCandidateCount: 0, fusedCandidateCount: 0, contextCutoff: null };
const pipelineOk = (extra: object = {}) => ({
  ok: true,
  packet: { worldId: COLLECTION, worldVersion: "3", retrievalProfile: "p", question: "q", items: [], heldConflicts: [], abstentionReasons: [] },
  diagnostics: { ...DIAGNOSTICS, ...extra },
});

const params = (id = COLLECTION) => ({ params: Promise.resolve({ id }) });
const post = (path: string, body: Record<string, unknown>, id = COLLECTION) => new Request(`https://tavonel.test/api/collections/${id}/${path}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const routes = {
  ask: (id = COLLECTION) => ask(post("ask", { question: "What is the retention period?" }, id), params(id)),
  search: (id = COLLECTION) => search(post("search", { query: "retention period" }, id), params(id)),
};
const pipelineInput = () => fx.pipeline.mock.calls[0]![0] as Record<string, unknown>;
let infoLines: string[];
const sotaLines = () => infoLines.filter((line) => line.includes("sota_retrieval")).map((line) => JSON.parse(line) as Record<string, unknown>);

beforeEach(() => {
  vi.clearAllMocks();
  resetLocalWorkspaceOperationsForTest();
  resetWorkspaceCostGuard();
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => { throw new Error(`unexpected fetch ${String(input)}`); }));
  infoLines = [];
  vi.spyOn(console, "info").mockImplementation((line: unknown) => { infoLines.push(String(line)); });
  fx.authorize.mockResolvedValue({ ok: true, principal: principal("owner") });
  fx.revalidate.mockImplementation(async (_request, expected) => ({ ok: true, principal: expected }));
  fx.activeWorld.mockResolvedValue({ ok: true, world: WORLD });
  fx.freshness.mockResolvedValue({ observedAt: null });
  fx.sourceIds.mockResolvedValue({ ok: true, documentIds: [D1] });
  fx.indexState.mockResolvedValue({ status: "compiled", errorClass: null });
  fx.runtime.mockResolvedValue({ ok: true, runtime: { profile: { id: "p" }, embedder: undefined, reranker: undefined, routerDecision: undefined,
    decision: { evaluatedAt: "2026-11-27T00:00:00.000Z", registrySource: "unconfigured", components: {}, fallbacks: ["lexical", "structural"] } } });
  fx.wholeWorld.mockResolvedValue(null);
  fx.viewerAccess.mockResolvedValue({ ok: true });
  fx.decide.mockResolvedValue(null);
  fx.pipeline.mockResolvedValue(pipelineOk());
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetWorkspaceCostGuard();
});

describe.each(["ask", "search"] as const)("%s route", (endpoint) => {
  it("default ON (C1): unset env hands docs-v1 to the pipeline and logs an integer-only line", async () => {
    expect((await routes[endpoint]()).status).toBe(200);
    expect(pipelineInput().sota).toEqual({ bm25: true, exact: true, chunk: true, claim: true, entity: true, titleLink: true });
    expect(sotaLines()).toHaveLength(1);
  });

  it("off when switched off or misconfigured: the pipeline input has no `sota` property and nothing is logged", async () => {
    const cases: Array<[string | undefined, string | undefined]> = [
      ["off", undefined],
      ["docs-v1", undefined],
      ["off", "all"],
      ["docs-v1", "ALL"],
      ["docs-v1", `collections:${OTHER}`],
      ["memory-v1", "all"],
      ["bm25", "all"],
    ];
    for (const [profile, scope] of cases) {
      fx.pipeline.mockClear();
      if (profile !== undefined) vi.stubEnv("TAVONEL_SOTA_RETRIEVAL_PROFILE", profile);
      if (scope !== undefined) vi.stubEnv("TAVONEL_SOTA_RETRIEVAL_COLLECTIONS", scope);
      expect((await routes[endpoint]()).status, `${profile} ${scope}`).toBe(200);
      expect(pipelineInput(), `${profile} ${scope}`).not.toHaveProperty("sota");
      vi.unstubAllEnvs();
    }
    expect(sotaLines()).toEqual([]);
  });

  it("docs-v1 for a listed collection: the pipeline gets the document-corpus profile and an integer-only log line", async () => {
    vi.stubEnv("TAVONEL_SOTA_RETRIEVAL_PROFILE", "docs-v1");
    vi.stubEnv("TAVONEL_SOTA_RETRIEVAL_COLLECTIONS", `collections:${COLLECTION}`);
    fx.pipeline.mockResolvedValue(pipelineOk({ sota: { bm25Count: 5, exactCount: 1, chunkCount: 2, claimCount: 3, entityCount: 4, expandedPoolCount: 11, matchedDateExpressions: ["last spring"] } }));
    const response = await routes[endpoint]();
    expect(response.status).toBe(200);
    expect(pipelineInput().sota).toEqual({ bm25: true, exact: true, chunk: true, claim: true, entity: true, titleLink: true });
    for (const key of SOTA_CONVERSATIONAL_ONLY_KEYS) expect(pipelineInput().sota, key).not.toHaveProperty(key);
    expect(sotaLines()).toEqual([{
      event: "sota_retrieval", endpoint, collectionId: COLLECTION, profile: "docs-v1",
      bm25Count: 5, exactCount: 1, chunkCount: 2, claimCount: 3, entityCount: 4, expandedPoolCount: 11,
    }]);
    // Internal only: no profile name, count or date expression reaches the response.
    const wire = JSON.stringify(await response.json());
    for (const leaked of ["sota_retrieval", "docs-v1", "bm25Count", "expandedPoolCount", "last spring"]) expect(wire).not.toContain(leaked);
  });

  it("`all` serves docs-v1 to every collection, and another collection is off when only the first is listed", async () => {
    vi.stubEnv("TAVONEL_SOTA_RETRIEVAL_PROFILE", "docs-v1");
    vi.stubEnv("TAVONEL_SOTA_RETRIEVAL_COLLECTIONS", "all");
    expect((await routes[endpoint]()).status).toBe(200);
    expect(pipelineInput().sota).toMatchObject({ bm25: true });

    fx.pipeline.mockClear();
    vi.stubEnv("TAVONEL_SOTA_RETRIEVAL_COLLECTIONS", `collections:${COLLECTION}`);
    expect((await routes[endpoint](OTHER)).status).toBe(200);
    expect(pipelineInput()).not.toHaveProperty("sota");
  });

  it("memory-v1 reaches only an explicitly listed collection", async () => {
    vi.stubEnv("TAVONEL_SOTA_RETRIEVAL_PROFILE", "memory-v1");
    vi.stubEnv("TAVONEL_SOTA_RETRIEVAL_COLLECTIONS", `collections:${COLLECTION}`);
    expect((await routes[endpoint]()).status).toBe(200);
    expect(pipelineInput().sota).toMatchObject({ bm25: true, distinctSourceAnchors: true });

    fx.pipeline.mockClear();
    expect((await routes[endpoint](OTHER)).status).toBe(200);
    expect(pipelineInput()).not.toHaveProperty("sota");
  });

  it("a projected member's input carries the projection together with the profile", async () => {
    vi.stubEnv("TAVONEL_MEMBER_PROJECTION_ENABLED", "true");
    vi.stubEnv("TAVONEL_MEMBER_PROJECTION_ENFORCE", "true");
    vi.stubEnv("TAVONEL_SOTA_RETRIEVAL_PROFILE", "docs-v1");
    vi.stubEnv("TAVONEL_SOTA_RETRIEVAL_COLLECTIONS", "all");
    fx.authorize.mockResolvedValue({ ok: true, principal: principal("member") });
    fx.decide.mockResolvedValue(PARTIAL);
    expect((await routes[endpoint]()).status).toBe(200);
    expect(pipelineInput()).toMatchObject({ projection: { kind: "partial" }, sota: { bm25: true } });
  });

  it("the pipeline refuses: the refusal is the old one and nothing is logged", async () => {
    vi.stubEnv("TAVONEL_SOTA_RETRIEVAL_PROFILE", "docs-v1");
    vi.stubEnv("TAVONEL_SOTA_RETRIEVAL_COLLECTIONS", "all");
    fx.pipeline.mockResolvedValue({ ok: false, code: "RETRIEVAL_QUESTION_INVALID" });
    expect((await routes[endpoint]()).status).toBe(400);
    expect(sotaLines()).toEqual([]);
  });
});
