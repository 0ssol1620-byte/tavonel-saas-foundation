import { vi } from "vitest";
import type { EmbedderAdapter } from "../../embedder-adapter";
import type { RerankerAdapter } from "../../reranker-adapter";
import { expandedTokens, tokens } from "../../lexical-tokens";
import { FACET_CANDIDATE_LIMIT } from "../../query-expansion";
import {
  COLLECTION, MANIFEST, PROFILE, RUN_ID, WORKSPACE, WORLD_STATE, unit, type StoredUnit,
} from "./pipeline-harness";

/*
  Offline ablation harness for retrieval-sota-ablation-dry.test.ts.

  The REAL runRetrievalPipeline runs end to end; only the network boundary (PostgREST `fetch`) and the
  two model adapters are replaced. Unlike pipeline-harness.ts, lexical and dense search are routable per
  query-token pattern so a sub-question ("northwind" without "contoso") or an IRCoT bridge-hop query
  ("mira" + "chen") can return a different list from the original question in the same run.

  The dense adapter carries a numeric query id in vector slot 0 (the pipeline only checks the vector
  dimension), so concurrent dense searches for sub-questions cannot race a shared "last query" variable.
*/

export type SearchRule = {
  /** Every token must appear in p_query_tokens / the embedded query's expanded tokens. */
  all?: string[];
  /** None of these tokens may appear. */
  none?: string[];
  /** Best-first unit ids returned when the rule matches. */
  ids: string[];
};

export type AblationScenario = {
  units: StoredUnit[];
  lexicalIds: string[];
  denseIds: string[];
  lexicalRules: SearchRule[];
  denseRules: SearchRule[];
};

function ruleMatch(rules: readonly SearchRule[], queryTokens: readonly string[]): string[] | undefined {
  for (const rule of rules) {
    if ((rule.all ?? []).every((token) => queryTokens.includes(token))
      && !(rule.none ?? []).some((token) => queryTokens.includes(token))) {
      return rule.ids;
    }
  }
  return undefined;
}

export function createAblationHarness() {
  const state: {
    scenario: AblationScenario;
    requests: Array<{ url: string; body: unknown }>;
    queryTokensById: Map<number, string[]>;
    nextQueryId: number;
  } = {
    scenario: { units: [], lexicalIds: [], denseIds: [], lexicalRules: [], denseRules: [] },
    requests: [],
    queryTokensById: new Map(),
    nextQueryId: 1,
  };

  const json = (payload: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => payload }) as unknown as Response;

  function setScenario(scenario: AblationScenario) {
    state.scenario = scenario;
    state.requests = [];
    state.queryTokensById = new Map();
    state.nextQueryId = 1;
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const href = typeof url === "string" ? url : url.toString();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
      state.requests.push({ url: href, body });
      const scenario = state.scenario;
      if (href.includes("/rpc/connector_documents_blocked")) return json(false);
      if (href.includes("/rpc/admit_model_attempt_decision_v2")) return json({ attemptId: body?.p_receipt && (body.p_receipt as { attemptId?: unknown }).attemptId });
      if (href.includes("/rpc/search_foundation_retrieval_units_lexical")) {
        const limit = Number(body?.p_limit ?? 50);
        if (limit === FACET_CANDIDATE_LIMIT) return json([]);
        const queryTokens = Array.isArray(body?.p_query_tokens) ? body!.p_query_tokens.map(String) : [];
        const ids = ruleMatch(scenario.lexicalRules, queryTokens) ?? scenario.lexicalIds;
        return json(ids.slice(0, limit).map((unit_id, index) => ({ unit_id, rank: index + 1 })));
      }
      if (href.includes("/rpc/search_foundation_retrieval_units_dense")) {
        const limit = Number(body?.p_limit ?? 50);
        const embedding = Array.isArray(body?.p_query_embedding) ? body!.p_query_embedding as number[] : [];
        const queryId = Number(embedding[0] ?? 0);
        const queryTokens = state.queryTokensById.get(queryId) ?? [];
        const ids = ruleMatch(scenario.denseRules, queryTokens) ?? scenario.denseIds;
        return json(ids.slice(0, limit).map((unit_id, index) => ({ unit_id, distance: index / 100 })));
      }
      if (href.includes("/foundation_retrieval_profiles")) return json([{ id: PROFILE.id }]);
      if (href.includes("/foundation_retrieval_compile_runs")) return json([{
        run_id: RUN_ID, workspace_key: WORKSPACE, collection_id: COLLECTION, world_manifest_digest: MANIFEST,
        retrieval_profile_id: PROFILE.id, status: "completed", unit_count: scenario.units.length, embedding_count: scenario.units.length,
      }]);
      if (href.includes("/foundation_retrieval_unit_quarantines")) return json([]);
      if (href.includes("/foundation_retrieval_units")) {
        const match = /unit_id=in\.\(([^)]*)\)/.exec(decodeURIComponent(href));
        if (match) {
          const wanted = new Set(match[1]!.split(",").filter(Boolean));
          return json(scenario.units.filter((row) => wanted.has(row.unit_id)));
        }
        return json(scenario.units);
      }
      throw new Error(`unexpected fetch to ${href}`);
    });
  }

  const receiptBase = {
    provider: "fixture", model: "fixture", revision: "fixture", durationMs: 1, timedOut: false,
  };

  /** Deterministic adapter whose query vector carries the registered query id in slot 0. */
  const embedder: EmbedderAdapter = {
    identity: () => ({
      provider: PROFILE.embedding.provider, model: PROFILE.embedding.model, revision: PROFILE.embedding.revision,
      dimension: PROFILE.embedding.dimension, normalize: PROFILE.embedding.normalize,
    }),
    embedQuery: async (text) => {
      const id = state.nextQueryId;
      state.nextQueryId += 1;
      state.queryTokensById.set(id, expandedTokens(text));
      const vector = new Array<number>(PROFILE.embedding.dimension).fill(0);
      vector[0] = id;
      return {
        status: "ok" as const,
        vectors: [vector],
        receipt: {
          ...receiptBase, dimension: PROFILE.embedding.dimension, normalize: true,
          inputDigest: "sha256:x", outputDigest: "sha256:y",
        },
      };
    },
    embedDocuments: async () => ({
      status: "error" as const,
      reason: "not used in this test",
      receipt: {
        ...receiptBase, dimension: PROFILE.embedding.dimension, normalize: true,
        inputDigest: "sha256:x", outputDigest: null,
      },
    }),
  };

  /** Deterministic cross-encoder stand-in: counts occurrences of the question's tokens in the candidate. */
  const reranker: RerankerAdapter = {
    identity: () => ({ provider: "fixture", model: "token-overlap-stand-in", revision: "fixture" }),
    rerank: async (query, candidates) => {
      const asked = new Set(tokens(query));
      return {
        status: "ok" as const,
        ranked: candidates.map((candidate) => ({
          id: candidate.id,
          score: tokens(candidate.text).filter((word) => asked.has(word)).length,
        })),
        receipt: {
          ...receiptBase, provider: "fixture", model: "token-overlap-stand-in",
          candidateCount: candidates.length, inputDigest: "sha256:x", outputDigest: "sha256:y",
        },
      };
    },
  };

  return {
    state,
    setScenario,
    embedder,
    reranker,
    undo() { vi.unstubAllGlobals(); vi.unstubAllEnvs(); },
  };
}

export { unit, type StoredUnit };
