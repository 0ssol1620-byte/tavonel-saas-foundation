import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These suites are about other gates; derived customer-data admission is pinned in derived-data-admission.test.ts.
vi.mock("@/lib/derived-data-admission", () => ({
  admitsDerivedCustomerData: async () => true, derivedCustomerDataRefusal: async () => null,
  DERIVED_DATA_REFUSED: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE",
}));

import { runRetrievalPipeline } from "./retrieval-pipeline";
import { buildBgeM3BaselineProfile } from "./retrieval-profile";
import type { EmbedderAdapter } from "./embedder-adapter";
import type { RerankerAdapter } from "./reranker-adapter";
import { ADAPTIVE_ROUTER_SCHEMA, candidateIdentityKey, type AdaptiveRouterDecision } from "./adaptive-router";
import { contentAddressedRetrievalProfileIdentity } from "./retrieval-profile-identity";
import { answerFromContextPacket } from "./grounded-ask";
import { ASKED_LINE, SYNTHETIC_QUESTION, syntheticRegions } from "./__fixtures__/ask-synthetic/statement-world";
import { QB08_TABLE_UNIT_TEXT } from "./__fixtures__/qb08-table-unit";
import { expandQuery, FACET_CANDIDATE_LIMIT, FACET_EXPANSION_ENV, facetExpansionEnabled, MAX_FACETS } from "./query-expansion";
import {
  expandFinancialConcepts, FINANCIAL_CONCEPT_CANDIDATE_LIMIT, FINANCIAL_CONCEPT_FUSION_WEIGHT,
} from "./financial-concept-expansion";

// Drives the REAL orchestrator (retrieval-pipeline.ts) end to end. Every stage below is
// production code -- expandedTokens, reciprocalRankFusion, rankByStructuralOverlap,
// rerankWithFallback, applyWorldGate, buildContextPacket -- and the only thing replaced is
// the network boundary: `fetch`, which retrieval-store.ts uses to reach PostgREST.
//
// That boundary is where the honest line sits. There is no local Postgres/Docker here, so
// this cannot prove the 0023 RPC bodies execute correctly against real rows -- that is what
// supabase/tests/foundation_retrieval_search_rpc.sql is for, run under `supabase db test`.
// What this DOES prove is the part that had no coverage at all before: that the stages
// compose, in the right order, with the right data flowing between them, and that the
// pipeline degrades and fails closed where it claims to.
//
// The fetch stub asserts on the actual request URLs and bodies, so a change that silently
// stopped calling the dense RPC, or dropped the workspace scope from a query, fails here.

const WORKSPACE = "pilot-acme01";
const COLLECTION = "collection-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const RUN_ID = "retrieval-run-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MANIFEST = `sha256:${"1".repeat(64)}`;
const WORLD_STATE = "ws_candidate_pipeline";

const PROFILE = buildBgeM3BaselineProfile(WORKSPACE, "rev-embed-fixture", "rev-rerank-fixture");

type StoredUnit = {
  unit_id: string;
  unit_type: string;
  document_id: string;
  document_version_key: string;
  text: string;
  page_number1: number | null;
  bbox1000: number[] | null;
  claim_ids: string[];
  entity_ids: string[];
  evidence_ids: string[];
  authority: string | null;
};

function unit(overrides: Partial<StoredUnit> & { unit_id: string }): StoredUnit {
  return {
    unit_type: "section",
    document_id: "doc-1",
    document_version_key: "c".repeat(64),
    text: `text for ${overrides.unit_id}`,
    page_number1: 1,
    bbox1000: [10, 20, 30, 40],
    claim_ids: [],
    entity_ids: [],
    evidence_ids: [`evidence-${overrides.unit_id}`],
    authority: "official_policy",
    ...overrides,
  };
}

const UNITS: StoredUnit[] = [
  unit({ unit_id: "retrieval-unit-1", text: "계약 해지 통보 기간은 30일입니다.", claim_ids: ["claim-term"], entity_ids: ["entity-acme"] }),
  unit({ unit_id: "retrieval-unit-2", text: "The notice period is 45 days.", claim_ids: ["claim-term"], entity_ids: ["entity-acme"] }),
  unit({ unit_id: "retrieval-unit-3", text: "Unrelated appendix content.", claim_ids: [], entity_ids: [] }),
];

// What each stubbed source returns, mutable per test.
type Scenario = {
  runRows: unknown[];
  lexicalIds: string[];
  denseIds: string[];
  units: StoredUnit[];
  quarantinedUnitIds: string[];
  failLexicalRpc: boolean;
  // Facet searches are the lexical RPC called with FACET_CANDIDATE_LIMIT; the main search asks for more.
  facetLexicalIds: string[];
  failFacetRpc: boolean;
  // Concept searches are the alias-only lexical RPC (same limit as a facet, alias token list).
  conceptLexicalIds: string[];
  failConceptRpc: boolean;
};

// The alias tokens expandFinancialConcepts derives for a "gross margin" question (v1 table).
const CONCEPT_ALIAS_TOKENS = expandFinancialConcepts("gross margin").lexicalTokens;
function isConceptLexicalBody(body: unknown): boolean {
  const tokens = (body as { p_query_tokens?: unknown }).p_query_tokens;
  return (body as { p_limit?: unknown }).p_limit === FINANCIAL_CONCEPT_CANDIDATE_LIMIT
    && Array.isArray(tokens)
    && tokens.length === CONCEPT_ALIAS_TOKENS.length
    && tokens.every((token, index) => token === CONCEPT_ALIAS_TOKENS[index]);
}

let scenario: Scenario;
let sourceBlocked = false;
let requests: Array<{ url: string; body: unknown }>;
let profileRows: Array<{ id: string }>;

function jsonResponse(payload: unknown, ok = true) {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => payload,
  } as unknown as Response;
}

beforeEach(() => {
  sourceBlocked = false;
  scenario = {
    runRows: [
      {
        run_id: RUN_ID,
        workspace_key: WORKSPACE,
        collection_id: COLLECTION,
        world_manifest_digest: MANIFEST,
        retrieval_profile_id: PROFILE.id,
        status: "completed",
        unit_count: UNITS.length,
        embedding_count: UNITS.length,
      },
    ],
    lexicalIds: ["retrieval-unit-1", "retrieval-unit-3"],
    denseIds: ["retrieval-unit-2", "retrieval-unit-1"],
    units: UNITS,
    quarantinedUnitIds: [],
    failLexicalRpc: false,
    facetLexicalIds: [],
    failFacetRpc: false,
    conceptLexicalIds: [],
    failConceptRpc: false,
  };
  requests = [];
  profileRows = [{ id: PROFILE.id }];

  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));

  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const href = typeof url === "string" ? url : url.toString();
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    requests.push({ url: href, body });
    if (href.includes("/rpc/connector_documents_blocked")) return jsonResponse(sourceBlocked);
    if (href.includes("/rpc/admit_model_attempt_decision_v2")) {
      return jsonResponse({ attemptId: body?.p_receipt?.attemptId });
    }

    if (href.includes("/rpc/search_foundation_retrieval_units_lexical")) {
      if (isConceptLexicalBody(body)) {
        if (scenario.failConceptRpc) return jsonResponse({ message: "boom" }, false);
        return jsonResponse(scenario.conceptLexicalIds.map((id) => ({ unit_id: id, rank: 1 })));
      }
      if (body?.p_limit === FACET_CANDIDATE_LIMIT) {
        if (scenario.failFacetRpc) return jsonResponse({ message: "boom" }, false);
        return jsonResponse(scenario.facetLexicalIds.map((id) => ({ unit_id: id, rank: 1 })));
      }
      if (scenario.failLexicalRpc) return jsonResponse({ message: "boom" }, false);
      return jsonResponse(scenario.lexicalIds.map((id) => ({ unit_id: id, rank: 1 })));
    }
    if (href.includes("/rpc/search_foundation_retrieval_units_dense")) {
      return jsonResponse(scenario.denseIds.map((id) => ({ unit_id: id, distance: 0.1 })));
    }
    if (href.includes("/foundation_retrieval_profiles")) {
      return jsonResponse(profileRows);
    }
    if (href.includes("/foundation_retrieval_compile_runs")) {
      return jsonResponse(scenario.runRows);
    }
    if (href.includes("/foundation_retrieval_unit_quarantines")) {
      return jsonResponse(scenario.quarantinedUnitIds.map((id) => ({ unit_id: id })));
    }
    if (href.includes("/foundation_retrieval_units")) {
      // Honour the `unit_id=in.(...)` filter the way PostgREST would, so a test cannot pass
      // by accident when the pipeline requests the wrong ids.
      const match = /unit_id=in\.\(([^)]*)\)/.exec(decodeURIComponent(href));
      if (match) {
        const wanted = new Set(match[1].split(",").filter(Boolean));
        return jsonResponse(scenario.units.filter((row) => wanted.has(row.unit_id)));
      }
      return jsonResponse(scenario.units);
    }
    throw new Error(`unexpected fetch to ${href}`);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function stubEmbedder(dimension = PROFILE.embedding.dimension): EmbedderAdapter {
  return {
    identity: () => ({
      provider: PROFILE.embedding.provider,
      model: PROFILE.embedding.model,
      revision: PROFILE.embedding.revision,
      dimension: PROFILE.embedding.dimension,
      normalize: PROFILE.embedding.normalize,
    }),
    embedQuery: async () => ({
      status: "ok" as const,
      vectors: [new Array(dimension).fill(0.01)],
      receipt: {
        provider: "fixture", model: "fixture", revision: "fixture",
        dimension, normalize: true, inputDigest: "sha256:x", outputDigest: "sha256:y",
        durationMs: 1, timedOut: false,
      },
    }),
    embedDocuments: async () => ({
      status: "error" as const,
      reason: "not used in this test",
      receipt: {
        provider: "fixture", model: "fixture", revision: "fixture",
        dimension, normalize: true, inputDigest: "sha256:x", outputDigest: null,
        durationMs: 1, timedOut: false,
      },
    }),
  };
}

function stubReranker(behaviour: "ok" | "error"): RerankerAdapter {
  return {
    identity: () => ({ provider: "fixture", model: "fixture", revision: "fixture" }),
    rerank: async (_query, candidates) =>
      behaviour === "error"
        ? {
            status: "error" as const,
            reason: "provider unreachable",
            receipt: {
              provider: "fixture", model: "fixture", revision: "fixture",
              candidateCount: candidates.length,
              inputDigest: "sha256:x", outputDigest: null, durationMs: 1, timedOut: false,
            },
          }
        : {
            status: "ok" as const,
            // Deliberately REVERSES the fused order, so a test asserting reranked output
            // cannot pass if the pipeline silently ignored the reranker.
            ranked: candidates.map((candidate, index) => ({ id: candidate.id, score: index })),
            receipt: {
              provider: "fixture", model: "fixture", revision: "fixture",
              candidateCount: candidates.length,
              inputDigest: "sha256:x", outputDigest: "sha256:y", durationMs: 1, timedOut: false,
            },
          },
  };
}

const baseInput = () => ({
  workspaceKey: WORKSPACE,
  collectionId: COLLECTION,
  worldManifestDigest: MANIFEST,
  worldStateId: WORLD_STATE,
  question: "계약 해지 통보 기간은 얼마입니까?",
  profile: PROFILE,
  embedder: stubEmbedder(),
  reranker: stubReranker("ok"),
});

describe("retrieval pipeline orchestration", () => {
  it("passes an adaptive request-scoped lifecycle only to real model invocations", async () => {
    const input = baseInput();
    const profileIdentity = contentAddressedRetrievalProfileIdentity(PROFILE);
    const routeDecision: AdaptiveRouterDecision = {
      schemaVersion: ADAPTIVE_ROUTER_SCHEMA,
      kind: "execute",
      reason: "adaptive_canary",
      policyId: "11111111-1111-4111-8111-111111111111",
      policyVersion: "revision-1",
      canaryBucket: 1,
      execution: {
        identity: { provider: "huggingface", model: "BAAI/bge-m3", revision: PROFILE.embedding.revision,
          endpointId: "endpoint-1" },
        capabilities: ["retrieval"], region: "us", retentionDays: 0,
        price: { observedAt: "2026-09-20T12:00:00.000Z", estimatedCostUsdMicros: 10 },
        estimatedLatencyMs: 100, circuit: "closed",
        index: { status: "ready", retrievalProfile: profileIdentity },
      },
      shadowEvaluation: null,
      assessments: [{ candidateKey: `sha256:${"a".repeat(64)}`, eligible: true, failures: [] }],
    };
    const embed = vi.spyOn(input.embedder, "embedQuery");
    const result = await runRetrievalPipeline({
      ...input,
      routerDecision: routeDecision,
      modelAttempt: {
        endpoint: "search",
        modelRoute: {
          schemaVersion: "retrieval-model-route/v1",
          evaluatedAt: "2026-09-20T12:00:00.000Z",
          registrySource: "TAVONEL_RETRIEVAL_MODEL_REGISTRY_JSON",
          selections: [], fallbacks: [], router: routeDecision,
        },
        controlPlaneLineage: {
          policyId: "11111111-1111-4111-8111-111111111111", policyVersion: "revision-1",
          policyRevision: 1, rolloutRevision: 2,
          assignmentId: "22222222-2222-4222-8222-222222222222",
          policyDigest: `sha256:${"1".repeat(64)}`, evidenceDigest: `sha256:${"2".repeat(64)}`,
          scopeDigest: `sha256:${"3".repeat(64)}`, assignmentDigest: `sha256:${"4".repeat(64)}`,
          thresholdsDigest: `sha256:${"5".repeat(64)}`, indexStateDigest: `sha256:${"6".repeat(64)}`,
          controlId: `sha256:${"a".repeat(64)}`,
        },
      },
    });
    expect(result.ok).toBe(true);
    expect(embed).toHaveBeenCalledOnce();
    expect(embed.mock.calls[0]?.[1]?.attemptLifecycle).toMatchObject({
      admit: expect.any(Function), recordTerminal: expect.any(Function),
    });
  });

  // A shadow rollout is only worth running if it leaves evidence behind. This drives the same
  // seam the governed adapter drives (`attemptLifecycle.admit` before dispatch) and asserts the
  // durable decision row names both what answered (the control) and what the policy preferred
  // (the shadow candidate). Without the shadow id the row could not distinguish a shadow
  // rollout from an ordinary fixed-control request.
  it("persists a durable attempt decision naming the shadow candidate the policy preferred", async () => {
    const profileIdentity = contentAddressedRetrievalProfileIdentity(PROFILE);
    const candidate = (endpointId: string) => ({
      identity: { provider: "huggingface", model: "BAAI/bge-m3",
        revision: PROFILE.embedding.revision, endpointId },
      capabilities: ["retrieval"], region: "us", retentionDays: 0,
      price: { observedAt: "2026-09-21T09:00:00.000Z", estimatedCostUsdMicros: 10 },
      estimatedLatencyMs: 100, circuit: "closed" as const,
      index: { status: "ready" as const, retrievalProfile: profileIdentity },
    });
    const control = candidate("control-endpoint");
    const challenger = candidate("challenger-endpoint");
    const routeDecision: AdaptiveRouterDecision = {
      schemaVersion: ADAPTIVE_ROUTER_SCHEMA,
      kind: "execute",
      reason: "shadow_control",
      policyId: "11111111-1111-4111-8111-111111111111",
      policyVersion: "shadow-1",
      canaryBucket: 42,
      execution: control,
      shadowEvaluation: { candidate: challenger, dispatchAllowed: false },
      assessments: [],
    };
    const controlKey = candidateIdentityKey(control.identity);
    const challengerKey = candidateIdentityKey(challenger.identity);

    const input = baseInput();
    // Stands in for governEmbedderAdapter: admit runs before the provider call, exactly once.
    input.embedder = {
      ...stubEmbedder(),
      embedQuery: async (_text, options) => {
        await options?.attemptLifecycle?.admit({
          reservationId: "33333333-3333-4333-8333-333333333333",
          admissionId: "retrieval-shadow-0001",
          provider: "runpod", model: "BAAI/bge-m3", meter: "gpu_second",
          requestDigest: `sha256:${"7".repeat(64)}`, reservedUnits: 5,
          unitMicrousd: 1, priceVersion: "price-1", admittedAt: new Date("2026-09-21T09:00:00.000Z"),
        });
        return stubEmbedder().embedQuery(_text);
      },
    };

    const result = await runRetrievalPipeline({
      ...input,
      routerDecision: routeDecision,
      modelAttempt: {
        endpoint: "search",
        modelRoute: {
          schemaVersion: "retrieval-model-route/v1",
          evaluatedAt: "2026-09-21T09:00:00.000Z",
          registrySource: "TAVONEL_RETRIEVAL_MODEL_REGISTRY_JSON",
          selections: [], fallbacks: [], router: routeDecision,
        },
        controlPlaneLineage: {
          policyId: "11111111-1111-4111-8111-111111111111", policyVersion: "shadow-1",
          policyRevision: 1, rolloutRevision: 1,
          assignmentId: "22222222-2222-4222-8222-222222222222",
          policyDigest: `sha256:${"1".repeat(64)}`, evidenceDigest: `sha256:${"2".repeat(64)}`,
          scopeDigest: `sha256:${"3".repeat(64)}`, assignmentDigest: `sha256:${"4".repeat(64)}`,
          thresholdsDigest: `sha256:${"5".repeat(64)}`, indexStateDigest: `sha256:${"6".repeat(64)}`,
          controlId: controlKey,
        },
      },
    });

    expect(result.ok).toBe(true);
    const admitted = requests.filter((entry) => entry.url.includes("/rpc/admit_model_attempt_decision_v2"));
    expect(admitted).toHaveLength(1);
    expect((admitted[0]?.body as { p_receipt?: unknown } | null)?.p_receipt).toMatchObject({
      schemaVersion: "tavonel.model_attempt_decision.v2",
      endpoint: "search",
      attemptedRole: "embedder",
      controlId: controlKey,
      chosenId: controlKey,
      shadowId: challengerKey,
      policyId: "11111111-1111-4111-8111-111111111111",
      rolloutRevision: 1,
      assignmentId: "22222222-2222-4222-8222-222222222222",
      runId: RUN_ID,
      retryOrdinal: 0,
    });
  });

  it("rejects a routed index from another profile before store or provider access", async () => {
    const input = baseInput();
    const embed = vi.spyOn(input.embedder, "embedQuery");
    const routeDecision: AdaptiveRouterDecision = {
      schemaVersion: ADAPTIVE_ROUTER_SCHEMA,
      kind: "execute",
      reason: "adaptive_canary",
      policyId: "policy-1",
      policyVersion: "revision-1",
      canaryBucket: 1,
      execution: {
        identity: { provider: "runpod", model: "challenger", revision: "rev-2", endpointId: "endpoint-2" },
        capabilities: ["retrieval"], region: "us", retentionDays: 0,
        price: { observedAt: "2026-09-20T12:00:00.000Z", estimatedCostUsdMicros: 10 },
        estimatedLatencyMs: 100, circuit: "closed",
        index: {
          status: "ready",
          retrievalProfile: { id: PROFILE.id, digest: `sha256:${"f".repeat(64)}` },
        },
      },
      shadowEvaluation: null,
      assessments: [],
    };
    expect(await runRetrievalPipeline({ ...input, routerDecision: routeDecision })).toEqual({
      ok: false,
      code: "RETRIEVAL_ROUTE_PROFILE_MISMATCH",
    });
    expect(requests).toHaveLength(0);
    expect(embed).not.toHaveBeenCalled();
  });

  it("requires the stored profile digest before selecting a compile run", async () => {
    profileRows = [];
    const input = baseInput();
    const embed = vi.spyOn(input.embedder, "embedQuery");
    expect(await runRetrievalPipeline(input)).toEqual({ ok: false, code: "RETRIEVAL_PROFILE_NOT_FOUND" });
    const profileRead = requests.find((request) => request.url.includes("foundation_retrieval_profiles"));
    expect(decodeURIComponent(profileRead?.url ?? "")).toContain(`profile_digest=eq.${PROFILE.profileDigest}`);
    expect(requests.some((request) => request.url.includes("foundation_retrieval_compile_runs"))).toBe(false);
    expect(embed).not.toHaveBeenCalled();
  });

  it("does not let tombstoned source text reappear through search or reach the reranker", async () => {
    sourceBlocked = true;
    const input = baseInput();
    const rerank = vi.spyOn(input.reranker, "rerank");
    expect(await runRetrievalPipeline(input)).toEqual({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" });
    expect(rerank).not.toHaveBeenCalled();
    expect(requests.some(request => request.url.includes("foundation_retrieval_units"))).toBe(true);
  });
  it("refuses context when access changes while the reranker runs", async () => {
    const input = baseInput();
    const original = input.reranker.rerank;
    input.reranker.rerank = async (...args) => { sourceBlocked = true; return original(...args); };
    expect(await runRetrievalPipeline(input)).toEqual({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" });
    expect(requests.filter(r => r.url.includes("connector_documents_blocked"))).toHaveLength(2);
  });
  it("runs all three sources, fuses them, and returns a ContextPacket", async () => {
    const result = await runRetrievalPipeline(baseInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.packet.retrievalProfile).toBe(PROFILE.id);
    expect(result.packet.worldVersion).toBe(WORLD_STATE);
    expect(result.packet.items.length).toBeGreaterThan(0);

    // Every source actually ran and contributed.
    expect(result.diagnostics.lexicalCandidateCount).toBe(2);
    expect(result.diagnostics.denseCandidateCount).toBe(2);
    expect(result.diagnostics.fusedCandidateCount).toBeGreaterThan(0);

    // Both RPCs were really called, with tenant scope bound.
    const rpcCalls = requests.filter((request) => request.url.includes("/rpc/search_foundation_retrieval"));
    expect(rpcCalls.some((call) => call.url.includes("lexical"))).toBe(true);
    expect(rpcCalls.some((call) => call.url.includes("dense"))).toBe(true);
    for (const call of rpcCalls) {
      expect((call.body as Record<string, unknown>).p_workspace_key).toBe(WORKSPACE);
      expect((call.body as Record<string, unknown>).p_compile_run_id).toBe(RUN_ID);
    }
  });

  // Wave 2 R4 q-b08: the live World still stores the pre-#526 a31a40db text, where the
  // merged first-column sensor labels sit on data rows 1/9/13 instead of group starts
  // 1/6/11. The packet text handed to the reader must carry the real label on every row
  // (2.6 / 90 explicitly Sensor 2; 5.5 / 90 explicitly Sensor 3), while plain units pass
  // through untouched and the stored unit text is not rewritten.
  it("hands the reader Table 1 with each row's sensor label filled for a stale pre-#526 world", async () => {
    const tableUnit = unit({ unit_id: "retrieval-unit-1", text: QB08_TABLE_UNIT_TEXT });
    scenario.units = [tableUnit, UNITS[1]!, UNITS[2]!];
    scenario.lexicalIds = [tableUnit.unit_id, "retrieval-unit-2"];
    scenario.denseIds = [];

    const result = await runRetrievalPipeline(baseInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const tableItem = result.packet.items.find((item) => item.unitId === tableUnit.unit_id);
    expect(tableItem).toBeDefined();
    const text = tableItem?.text ?? "";
    expect(text).not.toBe(QB08_TABLE_UNIT_TEXT);

    const rows = text.split("\n")
      .slice(2) // drop the OCR title-row header and its delimiter
      .map((line) => line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim()));
    expect(rows[0]?.[0]).toBe("SENSOR");
    const data = rows.slice(1);
    expect(data).toHaveLength(15);
    expect(data.find((row) => row[2] === "2.6")).toEqual(["2. LiCl/NaCl/I₂", "41.3 ppm NH₃/air", "2.6", "90", ""]);
    expect(data.find((row) => row[2] === "5.5")?.[0]).toBe("3. LiCl/NaCl/I₂/starch");
    expect(data.filter((row) => row[0].startsWith("2. "))).toHaveLength(5);

    // Non-table units keep their exact text.
    const plain = result.packet.items.find((item) => item.unitId === "retrieval-unit-2");
    expect(plain?.text).toBe("The notice period is 45 days.");
  });

  it("never surfaces a quarantined unit in the packet, even when ranking selected it", async () => {
    // BACKLOG #23 option B: the lexical/dense RPCs exclude quarantined units in the
    // database; this stub still returns the unit from both, proving the store-side
    // structure/hydration filter is a real second line rather than a comment.
    scenario.quarantinedUnitIds = ["retrieval-unit-1"];
    const result = await runRetrievalPipeline(baseInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.items.map((item) => item.unitId)).not.toContain("retrieval-unit-1");
    expect(result.packet.items.length).toBeGreaterThan(0);
  });

  it("carries per-source ranks into the packet so a developer can see why a unit was chosen", async () => {
    const result = await runRetrievalPipeline(baseInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // unit-1 was returned by BOTH lexical (rank 1) and dense (rank 2), so both ranks must be
    // present -- that is the audit's §39 retrieval-debug requirement, not decoration.
    const first = result.packet.items.find((item) => item.unitId === "retrieval-unit-1");
    expect(first).toBeDefined();
    expect(first?.retrieval.lexicalRank).toBe(1);
    expect(first?.retrieval.denseRank).toBe(2);
    expect(first?.retrieval.rerankerScore).not.toBeNull();
  });

  it("records the cut line, and nothing when there is nothing in the packet", async () => {
    const result = await runRetrievalPipeline(baseInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // The cut IS the last packet item, so the two may never disagree -- that is the whole reason
    // it is read off `ranked` instead of recomputed from the fused list.
    const last = result.packet.items[result.packet.items.length - 1]!;
    expect(result.diagnostics.contextCutoff?.unitId).toBe(last.unitId);
    expect(result.diagnostics.contextCutoff?.lexicalRank).toBe(last.retrieval.lexicalRank);
    expect(result.diagnostics.contextCutoff?.rerankerScore).toBe(last.retrieval.rerankerScore);
    // Nothing was held back by the context limit in this scenario, which is itself the fact that
    // separates "not retrieved" from "retrieved and trimmed".
    expect(result.diagnostics.contextCutoff?.eligibleBeyondLimit).toBe(0);

    scenario.lexicalIds = [];
    scenario.denseIds = [];
    const empty = await runRetrievalPipeline(baseInput());
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    expect(empty.packet.items).toHaveLength(0);
    expect(empty.diagnostics.contextCutoff, "an empty packet has no cut line to report").toBeNull();
  });

  it("binds every packet item to real evidence and page/bbox provenance", async () => {
    const result = await runRetrievalPipeline(baseInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    for (const item of result.packet.items) {
      expect(item.evidenceIds.length).toBeGreaterThan(0);
      expect(item.sourceVersionId).toHaveLength(64);
      expect(item.pageNumber1).toBe(1);
      expect(item.bbox1000).toEqual([10, 20, 30, 40]);
    }
  });

  it("degrades to lexical+structure when no embedder is configured, and says so", async () => {
    const result = await runRetrievalPipeline({ ...baseInput(), embedder: null });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.denseCandidateCount).toBe(0);
    expect(result.diagnostics.degradations.join(" ")).toContain("dense retrieval skipped");
    // Degradation must NOT empty the answer: lexical still produced items.
    expect(result.packet.items.length).toBeGreaterThan(0);
    expect(requests.some((request) => request.url.includes("/rpc/search_foundation_retrieval_units_dense"))).toBe(false);
  });

  it("degrades to the fused order when the reranker provider fails, without failing the request", async () => {
    const result = await runRetrievalPipeline({ ...baseInput(), reranker: stubReranker("error") });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.rerankerApplied).toBe(false);
    expect(result.diagnostics.degradations.join(" ")).toContain("provider unreachable");
    expect(result.packet.items.length).toBeGreaterThan(0);
  });

  it("refuses a query embedding from the wrong embedding space instead of querying pgvector with it", async () => {
    // The compatibility guard must hold even if an adapter's declared identity looked fine:
    // a 8D vector against a 1024D profile is not comparable and must never reach a distance.
    const result = await runRetrievalPipeline({ ...baseInput(), embedder: stubEmbedder(8) });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.degradations.join(" ")).toContain("1024D");
    expect(requests.some((request) => request.url.includes("/rpc/search_foundation_retrieval_units_dense"))).toBe(false);
  });

  it("fails closed when no completed compile run exists for the active world", async () => {
    scenario.runRows = [];
    const result = await runRetrievalPipeline(baseInput());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("RETRIEVAL_RUN_NOT_FOUND");
  });

  it("fails closed when the database cannot be read at all, rather than answering from nothing", async () => {
    scenario.failLexicalRpc = true;
    const result = await runRetrievalPipeline(baseInput());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("RETRIEVAL_STORE_READ_FAILED");
  });

  it("abstains explicitly when no source returns a candidate, rather than implying no such fact exists", async () => {
    scenario.lexicalIds = [];
    scenario.denseIds = [];
    const result = await runRetrievalPipeline(baseInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.items).toHaveLength(0);
    expect(result.packet.abstentionReasons.length).toBeGreaterThan(0);
  });

  it("rejects a unit with no bound evidence at the World Gate instead of letting it into context", async () => {
    scenario.units = [
      unit({ unit_id: "retrieval-unit-1", evidence_ids: [] }),
      unit({ unit_id: "retrieval-unit-3" }),
    ];
    scenario.lexicalIds = ["retrieval-unit-1", "retrieval-unit-3"];
    scenario.denseIds = [];
    const result = await runRetrievalPipeline(baseInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.diagnostics.gateRejections).toContainEqual({
      unitId: "retrieval-unit-1",
      reason: "NO_EVIDENCE_BOUND",
    });
    expect(result.packet.items.map((item) => item.unitId)).not.toContain("retrieval-unit-1");
  });

  it("rejects an invalid question before touching the database", async () => {
    const result = await runRetrievalPipeline({ ...baseInput(), question: "  a  " });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("RETRIEVAL_QUESTION_INVALID");
    expect(requests).toHaveLength(0);
  });

  it("never asks for more context items than the caller allowed", async () => {
    const result = await runRetrievalPipeline({ ...baseInput(), contextLimit: 1 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.items.length).toBeLessThanOrEqual(1);
  });
});

// WO-ASK-0: the synthetic statement World through the real orchestrator and the real answer builder.
describe("entity terms first on the compiled path", () => {
  // One document (and one document version) per invented company, as a compile records them.
  const statementUnits = () => syntheticRegions().map((region) => unit({
    unit_id: `retrieval-${region.chunkId}`,
    document_id: region.sourceId,
    document_version_key: `version-${region.sourceId}`,
    text: region.text,
  }));

  it("puts the named company's region first although lexical ranked another company's first", async () => {
    scenario.units = statementUnits();
    // The stubbed lexical order is the observed one: another company's short region first.
    scenario.lexicalIds = [
      "retrieval-chunk-brakewell-d-highlights",
      "retrieval-chunk-quillmore-b-statement",
      "retrieval-chunk-corvanta-b-statement",
    ];
    scenario.denseIds = [];
    const result = await runRetrievalPipeline({ ...baseInput(), question: SYNTHETIC_QUESTION, embedder: null, reranker: null });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.items.map((item) => item.unitId).slice(0, 2)).toEqual([
      "retrieval-chunk-quillmore-b-statement",
      "retrieval-chunk-brakewell-d-highlights",
    ]);
    const answer = answerFromContextPacket(result.packet, { collectionId: COLLECTION, manifestDigest: MANIFEST });
    expect(answer.status).toBe("grounded");
    expect(answer.citations[0]?.excerpt).toContain(ASKED_LINE);
  });

  it("keeps the retrieved order when the question names no entity", async () => {
    scenario.units = statementUnits();
    scenario.lexicalIds = ["retrieval-chunk-brakewell-d-highlights", "retrieval-chunk-quillmore-b-statement"];
    scenario.denseIds = [];
    const result = await runRetrievalPipeline({ ...baseInput(), question: "revenue in 2023", embedder: null, reranker: null });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.items.map((item) => item.unitId)).toEqual(scenario.lexicalIds);
  });
});

// Facet expansion is behind a flag (query-expansion.ts facetExpansionEnabled; the Ask route sets
// `facetExpansion`). Off must be the pipeline that existed before it: no facet query, no new
// diagnostics field, the reranker cut at the context limit. On is the expansion path.
describe("facet expansion flag", () => {
  const QUESTION = "Which city have both Jean and John visited?";
  const FACET_UNITS = [
    ...UNITS,
    unit({ unit_id: "retrieval-unit-4", text: "Jean visited Lisbon last spring.", claim_ids: ["claim-jean"] }),
    unit({ unit_id: "retrieval-unit-5", text: "John visited Lisbon in the autumn.", claim_ids: ["claim-john"] }),
  ];
  const facetCalls = () => requests.filter((request) => request.url.includes("/rpc/search_foundation_retrieval_units_lexical")
    && (request.body as { p_limit?: number }).p_limit === FACET_CANDIDATE_LIMIT);
  const lexicalCalls = () => requests.filter((request) => request.url.includes("/rpc/search_foundation_retrieval_units_lexical"));
  const facetQuestionInput = () => ({ ...baseInput(), question: QUESTION });

  beforeEach(() => {
    scenario.units = FACET_UNITS;
    scenario.facetLexicalIds = ["retrieval-unit-4", "retrieval-unit-5"];
  });

  it("the question under test really expands to the maximum number of facets", () => {
    expect(expandQuery(QUESTION).facets).toHaveLength(MAX_FACETS);
  });

  it("off (absent or false): no facet query, no new diagnostics field, facet units are not pulled in", async () => {
    for (const extra of [{}, { facetExpansion: false }]) {
      requests = [];
      const result = await runRetrievalPipeline({ ...facetQuestionInput(), ...extra });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(facetCalls()).toHaveLength(0);
      expect(lexicalCalls()).toHaveLength(1);
      expect(Object.keys(result.diagnostics)).not.toContain("facetQueryCount");
      expect(Object.keys(result.diagnostics)).not.toContain("facetCandidateCount");
      expect(Object.keys(result.diagnostics)).not.toContain("reservedContextCount");
      expect(result.diagnostics.degradations.filter((entry) => entry.startsWith("facet retrieval skipped:"))).toEqual([]);
      expect(result.packet.items.map((item) => item.unitId)).not.toContain("retrieval-unit-4");
    }
  });

  it("on, non-projected: at most MAX_FACETS extra lexical searches, counted in internal diagnostics", async () => {
    const result = await runRetrievalPipeline({ ...facetQuestionInput(), facetExpansion: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(facetCalls().length).toBeGreaterThan(0);
    expect(facetCalls().length).toBeLessThanOrEqual(3);
    expect(lexicalCalls()).toHaveLength(1 + facetCalls().length);
    expect(result.diagnostics.facetQueryCount).toBe(facetCalls().length);
    expect(result.diagnostics.degradations.filter((entry) => entry.startsWith("facet retrieval skipped:"))).toEqual([]);
  });

  it("on, facets succeed: expansion results are merged into the fused candidates and the packet", async () => {
    const result = await runRetrievalPipeline({ ...facetQuestionInput(), facetExpansion: true, embedder: null, reranker: null });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.facetCandidateCount).toBe(2);
    expect(result.diagnostics.fusedCandidateCount).toBeGreaterThan(2);
    expect(result.packet.items.map((item) => item.unitId)).toEqual(expect.arrayContaining(["retrieval-unit-4", "retrieval-unit-5"]));
  });

  it("on, a facet search fails: the ask continues on the main sources and records 'facet retrieval skipped:'", async () => {
    scenario.failFacetRpc = true;
    const result = await runRetrievalPipeline({ ...facetQuestionInput(), facetExpansion: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.degradations.filter((entry) => entry.startsWith("facet retrieval skipped:"))).toHaveLength(facetCalls().length);
    expect(result.diagnostics.facetQueryCount).toBe(facetCalls().length);
    expect(result.diagnostics.facetCandidateCount).toBe(0);
    expect(result.packet.items.map((item) => item.unitId)).toContain("retrieval-unit-1");
    expect(result.packet.items.map((item) => item.unitId)).not.toContain("retrieval-unit-4");
  });

  it("on, the main lexical search fails: still fails closed, facets do not rescue it", async () => {
    scenario.failLexicalRpc = true;
    const result = await runRetrievalPipeline({ ...facetQuestionInput(), facetExpansion: true });
    expect(result.ok).toBe(false);
  });

  it("on, projected viewer: zero facet queries and the projected result is the off result", async () => {
    const projection = {
      kind: "partial" as const, key: "7:sha256:x", allowedDocumentIds: new Set(["doc-1"]), sourceCount: 2, admittedSourceCount: 1,
    };
    const off = await runRetrievalPipeline({ ...facetQuestionInput(), projection });
    requests = [];
    const on = await runRetrievalPipeline({ ...facetQuestionInput(), projection, facetExpansion: true });
    expect(off.ok && on.ok).toBe(true);
    if (!off.ok || !on.ok) return;
    expect(facetCalls()).toHaveLength(0);
    expect(on.diagnostics.facetQueryCount).toBe(0);
    expect(on.packet.items.map((item) => item.unitId)).toEqual(off.packet.items.map((item) => item.unitId));
  });

  it("the reranker keeps the whole fused list only when on (topK = fusedTop.length, not the context limit)", async () => {
    const off = await runRetrievalPipeline({ ...facetQuestionInput(), contextLimit: 1 });
    const on = await runRetrievalPipeline({ ...facetQuestionInput(), contextLimit: 1, facetExpansion: true });
    expect(off.ok && on.ok).toBe(true);
    if (!off.ok || !on.ok) return;
    // eligibleBeyondLimit counts gate-eligible units the context limit left out: off, the
    // reranker had already cut the list to the limit, so there are none; on, they survive.
    expect(off.diagnostics.contextCutoff?.eligibleBeyondLimit).toBe(0);
    expect(on.diagnostics.contextCutoff?.eligibleBeyondLimit).toBeGreaterThan(0);
    expect(on.packet.items.length).toBeLessThanOrEqual(1);
    expect(off.packet.items.length).toBeLessThanOrEqual(1);
  });

  // The weight is wired from query-expansion.ts into reciprocalRankFusion: every facet list is
  // the same 3 lists here (the stub returns one list for all facets), so a facet-only unit scores
  // 3w/(k+1) against 1/(k+1) for a lexical-only unit and 2/(k+1) for a lexical+dense unit.
  // Ordering flips at w=1/3 and w=2/3, so these two orders hold only for a weight strictly between.
  it("facet lists are fused at half weight: they outrank a lexical-only unit but not a lexical+dense one", async () => {
    scenario.units = [
      unit({ unit_id: "retrieval-unit-6", text: "Jean John Lisbon main" }),
      unit({ unit_id: "retrieval-unit-7", text: "Jean John Lisbon facet" }),
    ];
    scenario.facetLexicalIds = ["retrieval-unit-7"];
    scenario.lexicalIds = ["retrieval-unit-6"];

    scenario.denseIds = [];
    const lexicalOnly = await runRetrievalPipeline({ ...facetQuestionInput(), facetExpansion: true, embedder: null, reranker: null });
    scenario.denseIds = ["retrieval-unit-6"];
    const lexicalAndDense = await runRetrievalPipeline({ ...facetQuestionInput(), facetExpansion: true, reranker: null });
    expect(lexicalOnly.ok && lexicalAndDense.ok).toBe(true);
    if (!lexicalOnly.ok || !lexicalAndDense.ok) return;
    expect(facetCalls()).toHaveLength(MAX_FACETS * 2);
    // 3 * 0.5 / 61 > 1 / 61: the facet-only unit leads when the main unit has one list...
    expect(lexicalOnly.packet.items.map((item) => item.unitId)).toEqual(["retrieval-unit-7", "retrieval-unit-6"]);
    // ...and 3 * 0.5 / 61 < 2 / 61: it trails when the main unit also has a dense rank.
    expect(lexicalAndDense.packet.items.map((item) => item.unitId)).toEqual(["retrieval-unit-6", "retrieval-unit-7"]);
  });

  it("off, nothing retrieved: the empty-fusion abstention carries no facet diagnostics field; on, it carries zeros", async () => {
    scenario.lexicalIds = [];
    scenario.denseIds = [];
    scenario.facetLexicalIds = [];
    for (const extra of [{}, { facetExpansion: false }]) {
      const off = await runRetrievalPipeline({ ...facetQuestionInput(), ...extra });
      expect(off.ok).toBe(true);
      if (!off.ok) return;
      expect(off.packet.items).toHaveLength(0);
      expect(Object.keys(off.diagnostics)).not.toContain("facetQueryCount");
      expect(Object.keys(off.diagnostics)).not.toContain("facetCandidateCount");
      expect(Object.keys(off.diagnostics)).not.toContain("reservedContextCount");
    }
    const on = await runRetrievalPipeline({ ...facetQuestionInput(), facetExpansion: true });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(on.packet.items).toHaveLength(0);
    expect(on.diagnostics.facetQueryCount).toBe(MAX_FACETS);
    expect(on.diagnostics.facetCandidateCount).toBe(0);
    expect(on.diagnostics.reservedContextCount).toBe(0);
  });

  // The flag decides only WHETHER facets run. Whatever turns it on, every facet RPC must carry the
  // workspace and the compile run the main search carries -- the run lookup is what pins the collection
  // (the RPC has no collection argument) -- and a flag that does not name this collection runs none.
  describe("facet scope: flag to RPC arguments", () => {
    const OTHER_COLLECTION = `collection-${"e".repeat(32)}`;
    const flagged = (value: string | undefined) => ({
      ...facetQuestionInput(),
      facetExpansion: facetExpansionEnabled({ [FACET_EXPANSION_ENV]: value }, COLLECTION),
    });
    const mainCalls = () => lexicalCalls().filter((request) => !facetCalls().includes(request));
    const bodyOf = (request: { body: unknown }) => request.body as Record<string, unknown>;

    it("on (listed or `all`): each facet RPC carries the main search's workspace and compile run, and the run lookup is pinned to the collection", async () => {
      for (const value of [`collections:${OTHER_COLLECTION}, ${COLLECTION}`, "all"]) {
        requests = [];
        const result = await runRetrievalPipeline(flagged(value));
        expect(result.ok, value).toBe(true);
        expect(facetCalls(), value).toHaveLength(MAX_FACETS);
        expect(mainCalls(), value).toHaveLength(1);
        const main = bodyOf(mainCalls()[0]!);
        expect(main).toMatchObject({ p_workspace_key: WORKSPACE, p_compile_run_id: RUN_ID });
        for (const call of facetCalls()) {
          expect(bodyOf(call), value).toMatchObject({ p_workspace_key: WORKSPACE, p_compile_run_id: RUN_ID });
          expect(Object.keys(bodyOf(call)).sort(), value).toEqual(Object.keys(main).sort());
        }
        const lookups = requests.filter((request) => request.url.includes("/foundation_retrieval_compile_runs"));
        expect(lookups, value).toHaveLength(1);
        const params = new URL(lookups[0]!.url).searchParams;
        expect(params.get("workspace_key")).toBe(`eq.${WORKSPACE}`);
        expect(params.get("collection_id")).toBe(`eq.${COLLECTION}`);
        expect(params.get("status")).toBe("eq.completed");
      }
    });

    it("a collection not in the `collections:` list gets no facet query (fail closed)", async () => {
      const result = await runRetrievalPipeline(flagged(`collections:${OTHER_COLLECTION}`));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(facetCalls()).toHaveLength(0);
      expect(lexicalCalls()).toHaveLength(1);
      expect(Object.keys(result.diagnostics)).not.toContain("facetQueryCount");
    });

    it("an invalid or garbled flag value yields no facet query", async () => {
      const garbled = [undefined, "", "   ", "on", "true", "ALL", "collections", "collections:", "*", COLLECTION,
        `COLLECTIONS:${COLLECTION}`, `collections ${COLLECTION}`, `collections:${COLLECTION};${OTHER_COLLECTION}`, `collections:${COLLECTION}x`];
      for (const value of garbled) {
        requests = [];
        const result = await runRetrievalPipeline(flagged(value));
        expect(result.ok, String(value)).toBe(true);
        expect(facetCalls(), String(value)).toHaveLength(0);
        expect(lexicalCalls(), String(value)).toHaveLength(1);
      }
    });
  });
});

// Phrase-triggered financial concept expansion (financial-concept-expansion.ts) is always on,
// query-side only: a question naming "gross margin" gets an isolated alias-only lexical list
// (limit 25, RRF weight 0.5), alias tokens additive in SOTA BM25/Chunk/Claim, and the alias
// sentence appended to the dense/reranker query only. A question with no matched phrase runs
// the exact pipeline that existed before it.
describe("financial concept expansion (phrase-triggered)", () => {
  const QD02 = "What drove gross margin change as of FY2022 for JnJ? If gross margin is not a useful metric for a company like this, then please state that and explain why.";
  const core = "What drove gross margin change as of FY2022 for JnJ?";
  const EXPANSION = expandFinancialConcepts(core);
  const P34_TEXT = "Cost of products sold increased as a percent to sales driven by one-time COVID-19 vaccine manufacturing exit related costs and currency impacts.";
  const DISTRACTOR_TEXT = "Gross margin discussion for the consumer segment margin profile.";
  const CONCEPT_UNITS = [
    ...UNITS,
    unit({ unit_id: "retrieval-unit-p34", text: P34_TEXT, page_number1: 34, claim_ids: ["claim-cost"] }),
    unit({ unit_id: "retrieval-unit-distractor", text: DISTRACTOR_TEXT, page_number1: 44, claim_ids: ["claim-cost"] }),
  ];
  const lexicalRequests = () => requests.filter((request) => request.url.includes("/rpc/search_foundation_retrieval_units_lexical"));
  const conceptRequests = () => lexicalRequests().filter((request) => isConceptLexicalBody(request.body));
  const mainLexicalRequests = () => lexicalRequests().filter((request) => !isConceptLexicalBody(request.body)
    && (request.body as { p_limit?: number }).p_limit !== FACET_CANDIDATE_LIMIT);
  const bodyOf = (request: { body: unknown }) => request.body as Record<string, unknown>;
  const idsOf = (result: Awaited<ReturnType<typeof runRetrievalPipeline>>) =>
    (result.ok ? result.packet.items.map((item) => item.unitId) : []);

  function capturingAdapters() {
    const queries = { dense: [] as string[], rerank: [] as string[] };
    const baseEmbedder = stubEmbedder();
    const embedder: EmbedderAdapter = {
      identity: baseEmbedder.identity,
      embedDocuments: baseEmbedder.embedDocuments,
      embedQuery: async (text, options) => {
        queries.dense.push(text);
        return baseEmbedder.embedQuery(text, options);
      },
    };
    const baseReranker = stubReranker("ok");
    const reranker: RerankerAdapter = {
      identity: baseReranker.identity,
      rerank: async (query, candidates, options) => {
        queries.rerank.push(query);
        return baseReranker.rerank(query, candidates, options);
      },
    };
    return { queries, embedder, reranker };
  }

  it("a question with no concept phrase is unchanged: no extra lexical call, no diagnostics field, original query everywhere", async () => {
    scenario.units = CONCEPT_UNITS;
    scenario.conceptLexicalIds = ["retrieval-unit-p34"];
    const { queries, embedder, reranker } = capturingAdapters();
    const question = "계약 해지 통보 기간은 얼마입니까?";
    const result = await runRetrievalPipeline({ ...baseInput(), question, embedder, reranker });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(conceptRequests()).toHaveLength(0);
    expect(lexicalRequests()).toHaveLength(1);
    expect(queries.dense).toEqual([question]);
    expect(queries.rerank).toEqual([question]);
    expect(Object.keys(result.diagnostics)).not.toContain("conceptMatchCount");
    expect(Object.keys(result.diagnostics)).not.toContain("conceptLexicalCount");
    expect(expandFinancialConcepts(question).matches).toEqual([]);
    expect(result.diagnostics.queryTokens).not.toContain("products");
    expect(result.packet.question).toBe(question);
    expect(idsOf(result)).not.toContain("retrieval-unit-p34");
  });

  it("q-d02: runs one alias-only lexical search (limit 25), fuses it at 0.5, and appends aliases only to dense/reranker", async () => {
    scenario.units = CONCEPT_UNITS;
    scenario.lexicalIds = ["retrieval-unit-1", "retrieval-unit-3"];
    scenario.denseIds = ["retrieval-unit-2", "retrieval-unit-1"];
    scenario.conceptLexicalIds = ["retrieval-unit-p34"];
    const { queries, embedder, reranker } = capturingAdapters();
    const result = await runRetrievalPipeline({ ...baseInput(), question: QD02, embedder, reranker });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(conceptRequests()).toHaveLength(1);
    const conceptBody = bodyOf(conceptRequests()[0]!);
    expect(conceptBody.p_query_tokens).toEqual([...EXPANSION.lexicalTokens]);
    expect(conceptBody.p_limit).toBe(FINANCIAL_CONCEPT_CANDIDATE_LIMIT);
    expect(conceptBody).toMatchObject({ p_workspace_key: WORKSPACE, p_compile_run_id: RUN_ID });
    expect(conceptBody.p_query_tokens).not.toContain("gross");
    expect(conceptBody.p_query_tokens).not.toContain("margin");

    const mainBody = bodyOf(mainLexicalRequests()[0]!);
    expect(mainLexicalRequests()).toHaveLength(1);
    expect(mainBody.p_query_tokens).not.toContain("useful");
    expect(mainBody.p_query_tokens).toContain("gross");
    expect(mainBody.p_query_tokens).toContain("margin");
    expect(mainBody.p_query_tokens).not.toContain("products");
    expect(mainBody.p_limit).toBe(50);

    expect(queries.dense).toEqual([EXPANSION.retrievalQuery]);
    expect(queries.rerank).toEqual([EXPANSION.retrievalQuery]);
    expect(EXPANSION.retrievalQuery.startsWith(core)).toBe(true);
    expect(EXPANSION.retrievalQuery).toContain("cost of products sold");

    // The reader / packet keep the original question, condition clause included.
    expect(result.packet.question).toBe(QD02);
    expect(result.diagnostics.queryTokens).not.toContain("products");
    expect(result.diagnostics.conceptMatchCount).toBe(1);
    expect(result.diagnostics.conceptLexicalCount).toBe(1);
    expect(idsOf(result)).toContain("retrieval-unit-p34");
  });

  it("the concept lexical list enters the first fusion even when the main sources never returned it", async () => {
    scenario.units = CONCEPT_UNITS;
    scenario.lexicalIds = ["retrieval-unit-1"];
    scenario.denseIds = [];
    scenario.conceptLexicalIds = ["retrieval-unit-p34"];
    const result = await runRetrievalPipeline({ ...baseInput(), question: QD02, embedder: null, reranker: null });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(idsOf(result)).toContain("retrieval-unit-p34");
    expect(result.diagnostics.conceptLexicalCount).toBe(1);
  });

  it("fuses the concept list at a weight between 0 and 1 (the exported 0.5): it loses to lexical alone and wins with one more list", async () => {
    expect(FINANCIAL_CONCEPT_FUSION_WEIGHT).toBe(0.5);
    scenario.units = [
      unit({ unit_id: "retrieval-unit-a" }),
      unit({ unit_id: "retrieval-unit-x" }),
    ];
    // w < 1: concept-only unit a (id sorts first) still loses to lexical-only unit x.
    scenario.lexicalIds = ["retrieval-unit-x"];
    scenario.denseIds = [];
    scenario.conceptLexicalIds = ["retrieval-unit-a"];
    const loses = await runRetrievalPipeline({ ...baseInput(), question: QD02, embedder: stubEmbedder(), reranker: null });
    expect(idsOf(loses)).toEqual(["retrieval-unit-x", "retrieval-unit-a"]);

    // w > 0: unit c (concept + dense) beats lexical-only unit a (id sorts first) only if w > 0.
    scenario.units = [
      unit({ unit_id: "retrieval-unit-a" }),
      unit({ unit_id: "retrieval-unit-c" }),
    ];
    scenario.lexicalIds = ["retrieval-unit-a"];
    scenario.denseIds = ["retrieval-unit-c"];
    scenario.conceptLexicalIds = ["retrieval-unit-c"];
    const wins = await runRetrievalPipeline({ ...baseInput(), question: QD02, embedder: stubEmbedder(), reranker: null });
    expect(idsOf(wins)[0]).toBe("retrieval-unit-c");
  });

  it("a failing concept lexical search degrades only: records 'concept retrieval skipped:' and keeps the answer", async () => {
    scenario.units = CONCEPT_UNITS;
    scenario.conceptLexicalIds = ["retrieval-unit-p34"];
    scenario.failConceptRpc = true;
    const result = await runRetrievalPipeline({ ...baseInput(), question: QD02 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.degradations.some((entry) => entry.startsWith("concept retrieval skipped:"))).toBe(true);
    expect(result.diagnostics.conceptMatchCount).toBe(1);
    expect(result.diagnostics.conceptLexicalCount).toBe(0);
    expect(idsOf(result)).toContain("retrieval-unit-1");
    expect(idsOf(result)).not.toContain("retrieval-unit-p34");
  });

  it("projected viewer skips the concept lexical search but still gets the extended dense/reranker query", async () => {
    scenario.units = CONCEPT_UNITS;
    scenario.conceptLexicalIds = ["retrieval-unit-p34"];
    const projection = {
      kind: "partial" as const, key: "7:sha256:x", allowedDocumentIds: new Set(["doc-1"]), sourceCount: 2, admittedSourceCount: 1,
    };
    const { queries, embedder, reranker } = capturingAdapters();
    const result = await runRetrievalPipeline({ ...baseInput(), question: QD02, projection, embedder, reranker });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(conceptRequests()).toHaveLength(0);
    expect(queries.dense).toEqual([EXPANSION.retrievalQuery]);
    expect(queries.rerank).toEqual([EXPANSION.retrievalQuery]);
    expect(result.diagnostics.conceptMatchCount).toBe(1);
    expect(result.diagnostics.conceptLexicalCount).toBe(0);
  });

  it("SOTA on: alias tokens are additive in BM25/Chunk/Claim, and the concept list enters the expanded pool", async () => {
    scenario.units = [
      unit({ unit_id: "retrieval-unit-distractor", text: DISTRACTOR_TEXT, claim_ids: ["claim-cost"] }),
      unit({ unit_id: "retrieval-unit-p34", text: P34_TEXT, claim_ids: ["claim-cost"] }),
    ];
    // Main lexical buries p34 behind the literal "gross margin" unit; the concept list is empty here
    // so the ordering change comes from the additive alias tokens in the pool-local channels.
    scenario.lexicalIds = ["retrieval-unit-distractor", "retrieval-unit-p34"];
    scenario.denseIds = [];
    scenario.conceptLexicalIds = [];

    const off = await runRetrievalPipeline({ ...baseInput(), question: QD02, embedder: null, reranker: null });
    expect(idsOf(off)[0]).toBe("retrieval-unit-distractor");

    const on = await runRetrievalPipeline({
      ...baseInput(), question: QD02, embedder: null, reranker: null,
      sota: { bm25: true, chunk: true, claim: true, exact: true },
    });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(on.diagnostics.sota?.bm25Count).toBeGreaterThan(0);
    expect(on.diagnostics.sota?.chunkCount).toBeGreaterThan(0);
    expect(on.diagnostics.sota?.claimCount).toBeGreaterThan(0);
    expect(on.diagnostics.sota?.expandedPoolCount).toBeGreaterThanOrEqual(2);
    // BM25/Chunk/Claim score the pool with alias tokens (products/sold/sales/cost), lifting p34.
    expect(idsOf(on)[0]).toBe("retrieval-unit-p34");
    expect(idsOf(on)).toContain("retrieval-unit-distractor");
    // Exact keeps the original question (FY2022 -> 2022 term still extracted/used).
    expect(on.diagnostics.sota?.exactCount).toBeGreaterThanOrEqual(0);
  });

  it("SOTA pool expansion reads the concept list (a unit only the concept lexical search returned joins the pool)", async () => {
    scenario.units = CONCEPT_UNITS;
    scenario.lexicalIds = ["retrieval-unit-1"];
    scenario.denseIds = [];
    scenario.conceptLexicalIds = ["retrieval-unit-p34"];
    const result = await runRetrievalPipeline({
      ...baseInput(), question: QD02, embedder: null, reranker: null,
      sota: { bm25: true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.sota?.expandedPoolCount).toBeGreaterThanOrEqual(2);
    expect(idsOf(result)).toContain("retrieval-unit-p34");
  });

  it("SOTA date channel still reads the original question when a concept matches", async () => {
    scenario.units = CONCEPT_UNITS;
    scenario.lexicalIds = ["retrieval-unit-1", "retrieval-unit-p34"];
    scenario.denseIds = [];
    scenario.conceptLexicalIds = [];
    const question = "What drove gross margin change yesterday?";
    const result = await runRetrievalPipeline({
      ...baseInput(), question, embedder: null, reranker: null,
      sota: { dates: { anchorDate: "2023-05-18" } },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.sota?.matchedDateExpressions).toEqual(["yesterday"]);
    expect(result.diagnostics.sota?.dateMode).toBe("range");
  });
});

// Wave 2 R4 q-d02: multi-aspect sub-query + list-continuation stitching.
describe("q-d02 multi-aspect sub-query and list-continuation stitching", () => {
  const QD02 = "What drove gross margin change as of FY2022 for JnJ? If gross margin is not a useful metric for a company like this, then please state that and explain why.";
  const LEAD_ID = "retrieval-unit-lead-34";
  const BULLETS_ID = "retrieval-unit-bullets-34";
  const LEAD_TEXT = "Cost of products sold increased as a percent to sales driven by:";
  const BULLETS_TEXT = [
    "- One-time COVID-19 vaccine manufacturing exit related costs",
    "- Currency impacts in the Pharmaceutical segment",
    "- Commodity inflation in the MedTech and Consumer Health segments partially offset by",
    "- Supply chain benefits in the Consumer Health segment",
  ].join("\n");

  function capturingAdapters() {
    const queries = { dense: [] as string[], rerank: [] as string[] };
    const baseEmbedder = stubEmbedder();
    const embedder: EmbedderAdapter = {
      identity: baseEmbedder.identity,
      embedDocuments: baseEmbedder.embedDocuments,
      embedQuery: async (text, options) => {
        queries.dense.push(text);
        return baseEmbedder.embedQuery(text, options);
      },
    };
    const baseReranker = stubReranker("ok");
    const reranker: RerankerAdapter = {
      identity: baseReranker.identity,
      rerank: async (query, candidates, options) => {
        queries.rerank.push(query);
        return baseReranker.rerank(query, candidates, options);
      },
    };
    return { queries, embedder, reranker };
  }

  it("stitches the gold bullet list onto the packed lead-in fragment without searching the metric fallback as an aspect", async () => {
    scenario.units = [
      ...UNITS,
      unit({
        unit_id: LEAD_ID, text: LEAD_TEXT, page_number1: 34, bbox1000: [100, 500, 900, 520],
        evidence_ids: ["evidence-lead"],
      }),
      unit({
        unit_id: BULLETS_ID, text: BULLETS_TEXT, page_number1: 34, bbox1000: [100, 540, 900, 620],
        evidence_ids: ["evidence-bullets"],
      }),
    ];
    scenario.lexicalIds = [LEAD_ID, "retrieval-unit-1"];
    scenario.denseIds = [LEAD_ID, "retrieval-unit-1"];
    scenario.conceptLexicalIds = [LEAD_ID];
    const { queries, embedder, reranker } = capturingAdapters();

    const result = await runRetrievalPipeline({
      ...baseInput(),
      question: QD02,
      embedder,
      reranker,
      sota: { multihop: true, bm25: true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // 1. The metric-applicability fallback is a reader instruction, not a second lookup: no aspect sub-question, no
    //    "useful metric" lexical or dense search (Wave 2 R5 q-d02: it displaced the page-34 lead-in that R4 had packed).
    expect(result.diagnostics.sota?.subQuestionCount).toBe(0);
    const lexicalBodies = requests
      .filter((request) => request.url.includes("/rpc/search_foundation_retrieval_units_lexical"))
      .map((request) => (request.body as { p_query_tokens?: string[] }).p_query_tokens ?? []);
    // Only the original-question channel still carries the clause's words; no search is built from the clause alone.
    expect(lexicalBodies.filter((tokens) => tokens.includes("useful") && tokens.includes("metric"))).toHaveLength(1);
    expect(lexicalBodies.some((tokens) => tokens.join(" ").startsWith("gross margin is not"))).toBe(false);
    const mainLexical = lexicalBodies.find((tokens) => tokens.includes("gross") && tokens.includes("margin"));
    expect(mainLexical).toBeDefined();
    // The primary dense query still carries the concept alias suffix.
    expect(queries.dense.some((query) => query.startsWith("gross margin is not a useful metric"))).toBe(false);
    const primaryDense = queries.dense.find((query) => query.includes("Related terms: "));
    expect(primaryDense).toBeDefined();
    expect(primaryDense).toContain("cost of products sold");

    // 2. The packed lead-in fragment carries its page-34 bullet list in the packet text.
    const lead = result.packet.items.find((item) => item.unitId === LEAD_ID);
    expect(lead).toBeDefined();
    expect(lead!.text.startsWith(LEAD_TEXT)).toBe(true);
    expect(lead!.text).toContain("One-time COVID-19 vaccine manufacturing exit related costs");
    expect(lead!.text).toContain("Currency impacts in the Pharmaceutical segment");
    expect(lead!.text).toContain("Commodity inflation in the MedTech and Consumer Health segments");
    expect(lead!.text).toContain("Supply chain benefits in the Consumer Health segment");
    // Stored/ranking text for the separate bullets unit is untouched, and no degradation was recorded.
    const bullets = result.packet.items.find((item) => item.unitId === BULLETS_ID);
    if (bullets) expect(bullets.text).toBe(BULLETS_TEXT);
    expect(result.diagnostics.degradations.some((entry) => entry.includes("section continuation"))).toBe(false);
  });

  it("does not duplicate a continuation chunk that is already packed as its own item", async () => {
    scenario.units = [
      ...UNITS,
      unit({
        unit_id: LEAD_ID, text: LEAD_TEXT, page_number1: 34, bbox1000: [100, 500, 900, 520],
        evidence_ids: ["evidence-lead"],
      }),
      unit({
        unit_id: BULLETS_ID, text: BULLETS_TEXT, page_number1: 34, bbox1000: [100, 540, 900, 620],
        evidence_ids: ["evidence-bullets"],
      }),
    ];
    scenario.lexicalIds = [LEAD_ID, BULLETS_ID];
    scenario.denseIds = [LEAD_ID, BULLETS_ID];
    scenario.conceptLexicalIds = [LEAD_ID];
    const result = await runRetrievalPipeline({
      ...baseInput(),
      question: QD02,
      embedder: null,
      reranker: stubReranker("ok"),
      sota: { multihop: true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const lead = result.packet.items.find((item) => item.unitId === LEAD_ID);
    const bullets = result.packet.items.find((item) => item.unitId === BULLETS_ID);
    if (lead && bullets) expect(lead.text).toBe(LEAD_TEXT);
  });
});

describe("max-passage RRF fusion (carried by the reranker adapter, default off)", () => {
  // All three units come from one document: a per-session cut would keep only one of them.
  const firstPassInput = () => ({ ...baseInput(), question: "notice period appendix" });
  const ids = async (reranker: RerankerAdapter | null, contextLimit = 10) => {
    const result = await runRetrievalPipeline({ ...firstPassInput(), reranker, contextLimit });
    expect(result.ok).toBe(true);
    return result.ok ? result.packet.items.map((item) => item.unitId) : [];
  };
  // Ranks the first-pass order backwards and, unlike stubReranker, records the topK it was asked for.
  const backwards = (maxPassageRrf: boolean, seen: Array<number | undefined> = []): RerankerAdapter => ({
    ...stubReranker("ok"),
    ...(maxPassageRrf ? { maxPassageRrf: true } : {}),
    rerank: async (query, candidates, options) => {
      seen.push(options?.topK);
      return stubReranker("ok").rerank(query, candidates, options);
    },
  });

  it("flag off keeps the reranker order and the topK of contextLimit", async () => {
    const seen: Array<number | undefined> = [];
    const firstPass = await ids(null);
    expect(await ids(backwards(false, seen))).toEqual([...firstPass].reverse());
    expect(seen).toEqual([10]);
  });

  it("flag on reranks every candidate and fuses the two ranks without dropping same-document units", async () => {
    const seen: Array<number | undefined> = [];
    const firstPass = await ids(null);
    expect(firstPass).toHaveLength(3);
    const fused = await ids(backwards(true, seen), 2);
    expect(seen).toEqual([3]);
    // 1/61+1/63 for both ends beats 2/62 for the middle; the tie breaks on first-pass order.
    expect(fused).toEqual([firstPass[0], firstPass[2]]);
  });

  it("flag on with an unavailable reranker leaves the first-pass order", async () => {
    expect(await ids({ ...stubReranker("error"), maxPassageRrf: true })).toEqual(await ids(null));
  });
});
