import { vi } from "vitest";
import type { EmbedderAdapter } from "../../embedder-adapter";
import type { RerankerAdapter } from "../../reranker-adapter";
import { buildBgeM3BaselineProfile } from "../../retrieval-profile";
import { FACET_CANDIDATE_LIMIT } from "../../query-expansion";

// Shared network-boundary stub for the SOTAWIRE tests. Same shape as retrieval-pipeline.test.ts: the REAL
// orchestrator runs end to end and only `fetch` (PostgREST) is replaced. Imports nothing that is new in the
// SOTAWIRE branch, so the flag-off golden test can run unchanged at the base commit.

export const WORKSPACE = "pilot-acme01";
export const COLLECTION = "collection-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
export const RUN_ID = "retrieval-run-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
export const MANIFEST = `sha256:${"1".repeat(64)}`;
export const WORLD_STATE = "ws_candidate_pipeline";
export const PROFILE = buildBgeM3BaselineProfile(WORKSPACE, "rev-embed-fixture", "rev-rerank-fixture");

export type StoredUnit = {
  unit_id: string; unit_type: string; document_id: string; document_version_key: string; text: string;
  page_number1: number | null; bbox1000: number[] | null; claim_ids: string[]; entity_ids: string[];
  evidence_ids: string[]; authority: string | null;
  valid_from?: string | null; valid_to?: string | null;
};

export function unit(overrides: Partial<StoredUnit> & { unit_id: string }): StoredUnit {
  return {
    unit_type: "section", document_id: "doc-1", document_version_key: "c".repeat(64),
    text: `text for ${overrides.unit_id}`, page_number1: 1, bbox1000: [10, 20, 30, 40], claim_ids: [], entity_ids: [],
    evidence_ids: [`evidence-${overrides.unit_id}`], authority: "official_policy", ...overrides,
  };
}

export const UNITS: StoredUnit[] = [
  unit({ unit_id: "retrieval-unit-1", text: "계약 해지 통보 기간은 30일입니다.", claim_ids: ["claim-term"], entity_ids: ["entity-acme"] }),
  unit({ unit_id: "retrieval-unit-2", text: "The notice period is 45 days.", claim_ids: ["claim-term"], entity_ids: ["entity-acme"] }),
  unit({ unit_id: "retrieval-unit-3", text: "Unrelated appendix content.", claim_ids: [], entity_ids: [] }),
];

export type Scenario = {
  runRows: unknown[];
  lexicalIds: string[];
  /** First rule whose token appears in the request's p_query_tokens wins; otherwise lexicalIds. */
  lexicalRules: Array<{ token: string; ids: string[] }>;
  denseIds: string[];
  units: StoredUnit[];
  facetLexicalIds: string[];
  sourceBlocked: boolean;
  /** Profile-scoped unit embeddings returned by foundation_retrieval_embeddings (keyed by unit id). */
  embeddings: Record<string, number[]>;
  /** Simulates a failed foundation_retrieval_embeddings read (HTTP 500). */
  embeddingsFail: boolean;
  /** Simulates a failed document-scoped section-chunk read (HTTP 500). */
  documentReadFail: boolean;
};

export function createHarness() {
  const state: { scenario: Scenario; requests: Array<{ url: string; body: unknown }> } = {
    scenario: undefined as unknown as Scenario, requests: [],
  };
  const json = (payload: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => payload }) as unknown as Response;

  function reset(units: StoredUnit[] = UNITS) {
    state.scenario = {
      runRows: [{
        run_id: RUN_ID, workspace_key: WORKSPACE, collection_id: COLLECTION, world_manifest_digest: MANIFEST,
        retrieval_profile_id: PROFILE.id, status: "completed", unit_count: units.length, embedding_count: units.length,
      }],
      lexicalIds: ["retrieval-unit-1", "retrieval-unit-3"], lexicalRules: [], denseIds: ["retrieval-unit-2", "retrieval-unit-1"],
      units, facetLexicalIds: [], sourceBlocked: false, embeddings: {}, embeddingsFail: false, documentReadFail: false,
    };
    state.requests = [];
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const href = typeof url === "string" ? url : url.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      state.requests.push({ url: href, body });
      const scenario = state.scenario;
      if (href.includes("/rpc/connector_documents_blocked")) return json(scenario.sourceBlocked);
      if (href.includes("/rpc/admit_model_attempt_decision_v2")) return json({ attemptId: body?.p_receipt?.attemptId });
      if (href.includes("/rpc/search_foundation_retrieval_units_lexical")) {
        if (body?.p_limit === FACET_CANDIDATE_LIMIT) return json(scenario.facetLexicalIds.map((id) => ({ unit_id: id, rank: 1 })));
        const tokens: string[] = body?.p_query_tokens ?? [];
        const rule = scenario.lexicalRules.find((entry) => tokens.includes(entry.token));
        return json((rule ? rule.ids : scenario.lexicalIds).map((id) => ({ unit_id: id, rank: 1 })));
      }
      if (href.includes("/rpc/search_foundation_retrieval_units_dense")) return json(scenario.denseIds.map((id) => ({ unit_id: id, distance: 0.1 })));
      if (href.includes("/foundation_retrieval_profiles")) return json([{ id: PROFILE.id }]);
      if (href.includes("/foundation_retrieval_compile_runs")) return json(scenario.runRows);
      if (href.includes("/foundation_retrieval_unit_quarantines")) return json([]);
      if (href.includes("/foundation_retrieval_embeddings")) {
        if (scenario.embeddingsFail) return json(null, false);
        const match = /unit_id=in\.\(([^)]*)\)/.exec(decodeURIComponent(href));
        const wanted = match ? match[1].split(",").filter(Boolean) : Object.keys(scenario.embeddings);
        return json(wanted
          .filter((id) => id in scenario.embeddings)
          .map((id) => ({ unit_id: id, embedding: `[${scenario.embeddings[id]!.join(",")}]` })));
      }
      if (href.includes("/foundation_retrieval_units")) {
        const decoded = decodeURIComponent(href);
        const documentFilter = /[?&]document_id=eq\.([^&]+)/.exec(decoded);
        if (documentFilter) {
          if (scenario.documentReadFail) return json(null, false);
          const beforeMatch = /[?&]page_number1=lte\.(\d+)/.exec(decoded);
          const before = beforeMatch ? Number(beforeMatch[1]) : Number.MAX_SAFE_INTEGER;
          const limitMatch = /[?&]limit=(\d+)/.exec(decoded);
          const limit = limitMatch ? Number(limitMatch[1]) : Number.MAX_SAFE_INTEGER;
          const documentId = decodeURIComponent(documentFilter[1]!);
          return json(scenario.units
            .filter((row) => row.document_id === documentId && row.unit_type === "section"
              && row.page_number1 !== null && row.page_number1 <= before)
            .sort((left, right) => (right.page_number1 ?? 0) - (left.page_number1 ?? 0))
            .slice(0, limit));
        }
        const match = /unit_id=in\.\(([^)]*)\)/.exec(decoded);
        if (match) {
          const wanted = new Set(match[1].split(",").filter(Boolean));
          return json(scenario.units.filter((row) => wanted.has(row.unit_id)));
        }
        return json(scenario.units);
      }
      throw new Error(`unexpected fetch to ${href}`);
    });
  }
  return { state, reset, undo() { vi.unstubAllGlobals(); vi.unstubAllEnvs(); } };
}

export function stubEmbedder(): EmbedderAdapter {
  const receipt = {
    provider: "fixture", model: "fixture", revision: "fixture", dimension: PROFILE.embedding.dimension, normalize: true,
    inputDigest: "sha256:x", outputDigest: "sha256:y", durationMs: 1, timedOut: false,
  };
  return {
    identity: () => ({
      provider: PROFILE.embedding.provider, model: PROFILE.embedding.model, revision: PROFILE.embedding.revision,
      dimension: PROFILE.embedding.dimension, normalize: PROFILE.embedding.normalize,
    }),
    embedQuery: async () => ({ status: "ok" as const, vectors: [new Array(PROFILE.embedding.dimension).fill(0.01)], receipt }),
    embedDocuments: async () => ({ status: "error" as const, reason: "not used in this test", receipt: { ...receipt, outputDigest: null } }),
  };
}

/** Deterministic cross-encoder stand-in: scores by query-term overlap (no weights, no network). Used only by tests. */
export function overlapReranker(): RerankerAdapter {
  return {
    identity: () => ({ provider: "fixture", model: "overlap-stub", revision: "fixture" }),
    rerank: async (query, candidates) => {
      const asked = new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
      return {
        status: "ok" as const,
        ranked: candidates.map((candidate) => ({
          id: candidate.id,
          score: (candidate.text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => asked.has(word)).length,
        })),
        receipt: {
          provider: "fixture", model: "overlap-stub", revision: "fixture", candidateCount: candidates.length,
          inputDigest: "sha256:x", outputDigest: "sha256:y", durationMs: 1, timedOut: false,
        },
      };
    },
  };
}

export function reversingReranker(): RerankerAdapter {
  return {
    identity: () => ({ provider: "fixture", model: "fixture", revision: "fixture" }),
    rerank: async (_query, candidates) => ({
      status: "ok" as const,
      ranked: candidates.map((candidate, index) => ({ id: candidate.id, score: index })),
      receipt: {
        provider: "fixture", model: "fixture", revision: "fixture", candidateCount: candidates.length,
        inputDigest: "sha256:x", outputDigest: "sha256:y", durationMs: 1, timedOut: false,
      },
    }),
  };
}

export const baseInput = () => ({
  workspaceKey: WORKSPACE, collectionId: COLLECTION, worldManifestDigest: MANIFEST, worldStateId: WORLD_STATE,
  question: "계약 해지 통보 기간은 얼마입니까?", profile: PROFILE, embedder: stubEmbedder(), reranker: reversingReranker(),
});
