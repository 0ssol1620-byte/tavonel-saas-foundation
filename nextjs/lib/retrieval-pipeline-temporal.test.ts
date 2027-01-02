import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These suites are about other gates; derived customer-data admission is pinned in derived-data-admission.test.ts.
vi.mock("@/lib/derived-data-admission", () => ({
  admitsDerivedCustomerData: async () => true, derivedCustomerDataRefusal: async () => null,
  DERIVED_DATA_REFUSED: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE",
}));

import { runRetrievalPipeline } from "./retrieval-pipeline";
import { buildBgeM3BaselineProfile } from "./retrieval-profile";
import type { EmbedderAdapter } from "./embedder-adapter";
import type { RerankerAdapter, RerankerCandidate } from "./reranker-adapter";

// Drives the real retrieval-pipeline orchestrator with valid-time metadata present, stubbing
// only PostgREST (`fetch`) and the two model adapters. Proves Patch 2 end to end:
//   - reranker input gets the [Date: ...] / SUPERSEDED_AT prefix; stored/packet text does not
//   - the bounded multiplicative temporal boost reorders near-ties (knowledge update)
//   - a historical question time range lifts the superseded fact instead
//   - the reader receives selected units in chronological order, undated last, while the
//     diagnostics cut line still reports the last unit rank admitted

const WORKSPACE = "pilot-acme01";
const COLLECTION = "collection-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const RUN_ID = "retrieval-run-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MANIFEST = `sha256:${"1".repeat(64)}`;
const WORLD_STATE = "ws_candidate_pipeline";
const NOW = new Date("2026-12-19T00:00:00Z");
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
  valid_from: string | null;
  valid_to: string | null;
};

function unit(overrides: Partial<StoredUnit> & { unit_id: string }): StoredUnit {
  return {
    unit_type: "claim",
    document_id: "doc-1",
    document_version_key: "c".repeat(64),
    text: `text for ${overrides.unit_id}`,
    page_number1: 1,
    bbox1000: [10, 20, 30, 40],
    claim_ids: [],
    entity_ids: [],
    evidence_ids: [`evidence-${overrides.unit_id}`],
    authority: "official_policy",
    valid_from: null,
    valid_to: null,
    ...overrides,
  };
}

type Scenario = {
  units: StoredUnit[];
  lexicalIds: string[];
  denseIds: string[];
  scores: Record<string, number>;
};

let scenario: Scenario;
let rerankerInputs: RerankerCandidate[][];

function jsonResponse(payload: unknown, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => payload } as unknown as Response;
}

beforeEach(() => {
  rerankerInputs = [];
  scenario = {
    units: [],
    lexicalIds: [],
    denseIds: [],
    scores: {},
  };
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));

  vi.stubGlobal("fetch", async (url: string | URL, _init?: RequestInit) => {
    const href = typeof url === "string" ? url : url.toString();
    if (href.includes("/rpc/connector_documents_blocked")) return jsonResponse(false);
    if (href.includes("/rpc/search_foundation_retrieval_units_lexical")) {
      return jsonResponse(scenario.lexicalIds.map((id) => ({ unit_id: id, rank: 1 })));
    }
    if (href.includes("/rpc/search_foundation_retrieval_units_dense")) {
      return jsonResponse(scenario.denseIds.map((id) => ({ unit_id: id, distance: 0.1 })));
    }
    if (href.includes("/foundation_retrieval_profiles")) {
      return jsonResponse([{ id: PROFILE.id }]);
    }
    if (href.includes("/foundation_retrieval_compile_runs")) {
      return jsonResponse([{
        run_id: RUN_ID,
        workspace_key: WORKSPACE,
        collection_id: COLLECTION,
        world_manifest_digest: MANIFEST,
        retrieval_profile_id: PROFILE.id,
        status: "completed",
        unit_count: scenario.units.length,
        embedding_count: scenario.units.length,
      }]);
    }
    if (href.includes("/foundation_retrieval_unit_quarantines")) return jsonResponse([]);
    if (href.includes("/foundation_retrieval_units")) {
      const match = /unit_id=in\.\(([^)]*)\)/.exec(decodeURIComponent(href));
      if (match) {
        const wanted = new Set(match[1]!.split(",").filter(Boolean));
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

function stubEmbedder(): EmbedderAdapter {
  const receipt = {
    provider: PROFILE.embedding.provider,
    model: PROFILE.embedding.model,
    revision: PROFILE.embedding.revision,
    dimension: PROFILE.embedding.dimension,
    normalize: PROFILE.embedding.normalize,
    inputDigest: "sha256:x",
    outputDigest: "sha256:y",
    durationMs: 1,
    timedOut: false,
  };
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
      vectors: [new Array(PROFILE.embedding.dimension).fill(0.01)],
      receipt,
    }),
    embedDocuments: async () => ({ status: "error" as const, reason: "not used", receipt: { ...receipt, outputDigest: null } }),
  };
}

function stubReranker(): RerankerAdapter {
  return {
    identity: () => ({ provider: "fixture", model: "fixture", revision: "fixture" }),
    rerank: async (_query, candidates) => {
      rerankerInputs.push(candidates);
      return {
        status: "ok" as const,
        ranked: candidates.map((candidate) => ({ id: candidate.id, score: scenario.scores[candidate.id] ?? 0 })),
        receipt: {
          provider: "fixture", model: "fixture", revision: "fixture",
          candidateCount: candidates.length,
          inputDigest: "sha256:x", outputDigest: "sha256:y", durationMs: 1, timedOut: false,
        },
      };
    },
  };
}

function baseInput(question: string, contextLimit = 10) {
  return {
    workspaceKey: WORKSPACE,
    collectionId: COLLECTION,
    worldManifestDigest: MANIFEST,
    worldStateId: WORLD_STATE,
    question,
    profile: PROFILE,
    embedder: stubEmbedder(),
    reranker: stubReranker(),
    contextLimit,
    now: NOW,
  };
}

const FEE_UNITS: StoredUnit[] = [
  unit({
    unit_id: "retrieval-unit-1",
    text: "The fee is 10%.",
    claim_ids: ["claim-fee"],
    valid_from: "2026-06-01",
    valid_to: "2026-12-01",
  }),
  unit({
    unit_id: "retrieval-unit-2",
    text: "The fee is 12%.",
    claim_ids: ["claim-fee"],
    valid_from: "2026-12-01",
    valid_to: null,
  }),
  unit({
    unit_id: "retrieval-unit-3",
    text: "Appendix content with no date.",
    valid_from: null,
    valid_to: null,
  }),
];

describe("retrieval pipeline temporal reranking (Patch 2)", () => {
  it("date-prefixes reranker input only, boosts the newer claim, and packs the packet chronologically", async () => {
    scenario = {
      units: FEE_UNITS,
      lexicalIds: ["retrieval-unit-1", "retrieval-unit-2", "retrieval-unit-3"],
      denseIds: [],
      scores: { "retrieval-unit-1": 0, "retrieval-unit-2": 10, "retrieval-unit-3": 2 },
    };
    const result = await runRetrievalPipeline(baseInput("What is the fee?"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // The reranker saw the date header and the superseded marker; undated text untouched.
    const sent = new Map(rerankerInputs[0]!.map((candidate) => [candidate.id, candidate.text]));
    expect(sent.get("retrieval-unit-1"))
      .toBe("[Date: June 01, 2026 (2026-06-01) | SUPERSEDED_AT:2026-12-01] The fee is 10%.");
    expect(sent.get("retrieval-unit-2"))
      .toBe("[Date: December 01, 2026 (2026-12-01)] The fee is 12%.");
    expect(sent.get("retrieval-unit-3")).toBe("Appendix content with no date.");

    // Packet order is chronological (oldest dated -> newest dated -> undated), and stored text
    // never carries the reranker-only prefix.
    expect(result.packet.items.map((item) => item.unitId)).toEqual([
      "retrieval-unit-1", "retrieval-unit-2", "retrieval-unit-3",
    ]);
    expect(result.packet.items.find((item) => item.unitId === "retrieval-unit-2")?.text).toBe("The fee is 12%.");

    // The ranked cut line is the last unit rank admitted pre-pack (old, score 0 + boost).
    expect(result.diagnostics.contextCutoff?.unitId).toBe("retrieval-unit-1");

    // Structured valid-time diagnostics: superseded/temporal counts, boost and packing flags.
    expect(result.diagnostics.temporal).toEqual({
      temporalMetadataUnitCount: 2,
      supersededUnitCount: 1,
      invertedIntervalCount: 0,
      questionTimeRangePresent: false,
      boostApplied: true,
      boostedUnitCount: 3,
      chronologicalPackingApplied: true,
      chronologicalPackingReordered: true,
    });
  });

  it("breaks an equal-score knowledge update toward the newer claim, and flips it for a historical question", async () => {
    scenario = {
      units: [
        unit({
          unit_id: "retrieval-unit-1",
          text: "The fee is 10%.",
          claim_ids: ["claim-fee"],
          valid_from: "2025-06-01",
          valid_to: "2026-06-01",
        }),
        unit({
          unit_id: "retrieval-unit-2",
          text: "The fee is 12%.",
          claim_ids: ["claim-fee"],
          valid_from: "2026-06-01",
          valid_to: null,
        }),
      ],
      lexicalIds: ["retrieval-unit-1", "retrieval-unit-2"],
      denseIds: [],
      scores: { "retrieval-unit-1": 0, "retrieval-unit-2": 0 },
    };

    const current = await runRetrievalPipeline(baseInput("What is the current fee?", 1));
    expect(current.ok).toBe(true);
    if (!current.ok) return;
    expect(current.packet.items.map((item) => item.unitId)).toEqual(["retrieval-unit-2"]);

    const historical = await runRetrievalPipeline(baseInput("What was the fee on 2025-08-01?", 1));
    expect(historical.ok).toBe(true);
    if (!historical.ok) return;
    expect(historical.packet.items.map((item) => item.unitId)).toEqual(["retrieval-unit-1"]);
    expect(historical.diagnostics.temporal).toMatchObject({
      temporalMetadataUnitCount: 2,
      supersededUnitCount: 1,
      questionTimeRangePresent: true,
      boostApplied: true,
      boostedUnitCount: 2,
    });
  });

  it("does not double-sigmoid reranker probabilities when the adapter says so; the default is unchanged", async () => {
    scenario = {
      units: [
        unit({ unit_id: "retrieval-unit-1", text: "The fee is 10%.", claim_ids: ["claim-fee"], valid_from: "2024-01-01", valid_to: "2025-01-01" }),
        unit({ unit_id: "retrieval-unit-2", text: "The fee is 12%.", claim_ids: ["claim-fee"], valid_from: "2026-12-01", valid_to: null }),
      ],
      lexicalIds: ["retrieval-unit-1", "retrieval-unit-2"],
      denseIds: [],
      scores: { "retrieval-unit-1": 0.6, "retrieval-unit-2": 0.05 },
    };

    const top = async (reranker: RerankerAdapter) => {
      const result = await runRetrievalPipeline({ ...baseInput("What is the fee?", 1), reranker });
      expect(result.ok).toBe(true);
      return result.ok ? result.packet.items.map((item) => item.unitId) : [];
    };
    expect(await top(stubReranker())).toEqual(["retrieval-unit-2"]);
    expect(await top({ ...stubReranker(), temporalProbabilityScores: true })).toEqual(["retrieval-unit-1"]);
  });

  it("keeps the exact previous reranker input and order when no unit carries validity metadata", async () => {
    scenario = {
      units: [
        unit({ unit_id: "retrieval-unit-1", text: "The notice period is 30 days." }),
        unit({ unit_id: "retrieval-unit-2", text: "The notice period is 45 days." }),
      ],
      lexicalIds: ["retrieval-unit-1", "retrieval-unit-2"],
      denseIds: [],
      scores: { "retrieval-unit-1": 0, "retrieval-unit-2": 5 },
    };
    const result = await runRetrievalPipeline(baseInput("What is the notice period?"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const sent = new Map(rerankerInputs[0]!.map((candidate) => [candidate.id, candidate.text]));
    expect(sent.get("retrieval-unit-1")).toBe("The notice period is 30 days.");
    expect(sent.get("retrieval-unit-2")).toBe("The notice period is 45 days.");
    expect(result.packet.items.map((item) => item.unitId)).toEqual(["retrieval-unit-2", "retrieval-unit-1"]);
    expect(result.diagnostics).not.toHaveProperty("temporal");
  });

  it("counts inverted intervals dropped at hydration without activating the temporal path", async () => {
    scenario = {
      units: [
        unit({
          unit_id: "retrieval-unit-1",
          text: "The fee is 10%.",
          valid_from: "2026-12-01",
          valid_to: "2026-06-01",
        }),
        unit({ unit_id: "retrieval-unit-2", text: "The fee is 12%." }),
      ],
      lexicalIds: ["retrieval-unit-1", "retrieval-unit-2"],
      denseIds: [],
      scores: { "retrieval-unit-1": 0, "retrieval-unit-2": 5 },
    };
    const result = await runRetrievalPipeline(baseInput("What is the fee?"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.temporal).toEqual({
      temporalMetadataUnitCount: 0,
      supersededUnitCount: 0,
      invertedIntervalCount: 1,
      questionTimeRangePresent: false,
      boostApplied: false,
      boostedUnitCount: 0,
      chronologicalPackingApplied: false,
      chronologicalPackingReordered: false,
    });
  });
});
