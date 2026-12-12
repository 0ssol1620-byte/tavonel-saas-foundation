import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BGE_M3_REVISION,
  BGE_RERANKER_V2_M3_REVISION,
  buildProductionRetrievalProfile,
  createProductionEmbedderAdapter,
  createProductionRerankerAdapter,
  readRetrievalRuntimeEnv,
  retrievalRoutingRequestId,
  selectAdaptiveProductionRetrievalRuntime,
  selectProductionRetrievalRuntime,
} from "./retrieval-runtime-config";
import {
  HOSTED_RETRIEVAL_PROFILE_ID,
  CLOUDFLARE_BGE_M3_MODEL,
  CLOUDFLARE_BGE_RERANKER_BASE_MODEL,
  CLOUDFLARE_MODEL_REVISION,
} from "./retrieval-profile";
import {
  ADAPTIVE_ROUTER_SCHEMA,
  candidateIdentityKey,
  type AdaptiveRouteCandidate,
  type AdaptiveRouterPolicySnapshot,
} from "./adaptive-router";
import { contentAddressedRetrievalProfileIdentity } from "./retrieval-profile-identity";

const ENV_KEYS = [
  "TAVONEL_RETRIEVAL_EMBEDDER_URL",
  "TAVONEL_RETRIEVAL_RERANKER_URL",
  "TAVONEL_RUNPOD_API_KEY",
  "TAVONEL_RETRIEVAL_API_KEY",
  "TAVONEL_RETRIEVAL_ALLOWED_HOSTS",
] as const;

function clearEnv() {
  for (const key of ENV_KEYS) delete process.env[key];
}

afterEach(clearEnv);

describe("readRetrievalRuntimeEnv", () => {
  it("returns null when any of the three variables is missing", () => {
    clearEnv();
    expect(readRetrievalRuntimeEnv()).toBeNull();
    process.env.TAVONEL_RETRIEVAL_EMBEDDER_URL = "https://embed.api.runpod.ai";
    expect(readRetrievalRuntimeEnv()).toBeNull();
    process.env.TAVONEL_RETRIEVAL_RERANKER_URL = "https://rerank.api.runpod.ai";
    expect(readRetrievalRuntimeEnv()).toBeNull();
  });

  it("returns the trimmed config once all three are set, with the RunPod allowlist when none is named", () => {
    process.env.TAVONEL_RETRIEVAL_EMBEDDER_URL = " https://embed.api.runpod.ai ";
    process.env.TAVONEL_RETRIEVAL_RERANKER_URL = "https://rerank.api.runpod.ai";
    process.env.TAVONEL_RUNPOD_API_KEY = "test-key";
    expect(readRetrievalRuntimeEnv()).toEqual({
      embedderUrl: "https://embed.api.runpod.ai",
      rerankerUrl: "https://rerank.api.runpod.ai",
      apiKey: "test-key",
      allowedHosts: ["api.runpod.ai", ".api.runpod.ai"],
      providerGovernance: false,
    });
  });

  it("accepts the retrieval gateway once the deployment names its host", () => {
    process.env.TAVONEL_RETRIEVAL_EMBEDDER_URL = "https://tavonel-retrieval.example.workers.dev";
    process.env.TAVONEL_RETRIEVAL_RERANKER_URL = "https://tavonel-retrieval.example.workers.dev";
    process.env.TAVONEL_RETRIEVAL_API_KEY = "gateway-token";
    process.env.TAVONEL_RETRIEVAL_ALLOWED_HOSTS = ".workers.dev";
    expect(readRetrievalRuntimeEnv()).toEqual({
      embedderUrl: "https://tavonel-retrieval.example.workers.dev",
      rerankerUrl: "https://tavonel-retrieval.example.workers.dev",
      apiKey: "gateway-token",
      allowedHosts: [".workers.dev"],
      providerGovernance: false,
    });
  });

  it("rejects a non-URL value rather than passing it through", () => {
    process.env.TAVONEL_RETRIEVAL_EMBEDDER_URL = "not-a-url";
    process.env.TAVONEL_RETRIEVAL_RERANKER_URL = "https://rerank.api.runpod.ai";
    process.env.TAVONEL_RUNPOD_API_KEY = "test-key";
    expect(readRetrievalRuntimeEnv()).toBeNull();
  });

  it("rejects HTTPS endpoints outside the allowlist before taking a spend hold", () => {
    process.env.TAVONEL_RETRIEVAL_EMBEDDER_URL = "https://evil.example.com/embed";
    process.env.TAVONEL_RETRIEVAL_RERANKER_URL = "https://rerank.api.runpod.ai";
    process.env.TAVONEL_RUNPOD_API_KEY = "test-key";
    expect(readRetrievalRuntimeEnv()).toBeNull();

    // Naming one host does not admit another.
    process.env.TAVONEL_RETRIEVAL_ALLOWED_HOSTS = ".workers.dev";
    process.env.TAVONEL_RETRIEVAL_EMBEDDER_URL = "https://tavonel-retrieval.example.workers.dev";
    process.env.TAVONEL_RETRIEVAL_RERANKER_URL = "https://evil.example.com";
    process.env.TAVONEL_RETRIEVAL_API_KEY = "gateway-token";
    expect(readRetrievalRuntimeEnv()).toBeNull();
  });
});

describe("buildProductionRetrievalProfile", () => {
  it("is the hosted per-token recipe once the deployment names the gateway host", () => {
    process.env.TAVONEL_RETRIEVAL_ALLOWED_HOSTS = ".workers.dev";
    const profile = buildProductionRetrievalProfile("pilot-proof");
    delete process.env.TAVONEL_RETRIEVAL_ALLOWED_HOSTS;
    expect(profile.id).toBe(HOSTED_RETRIEVAL_PROFILE_ID);
    expect(profile.embedding.provider).toBe("cloudflare");
    expect(profile.embedding.model).toBe(CLOUDFLARE_BGE_M3_MODEL);
    expect(profile.embedding.revision).toBe(CLOUDFLARE_MODEL_REVISION);
    expect(profile.embedding.dimension).toBe(1024);
    expect(profile.embedding.normalize).toBe(true);
    expect(profile.reranker?.model).toBe(CLOUDFLARE_BGE_RERANKER_BASE_MODEL);
    expect(profile.reranker?.revision).toBe(CLOUDFLARE_MODEL_REVISION);
  });

  it("keeps the RunPod recipe for a deployment that names no hosted host", () => {
    const profile = buildProductionRetrievalProfile("pilot-proof");
    expect(profile.id).toBe("bge-m3-v1");
    expect(profile.embedding.provider).toBe("huggingface");
    expect(profile.embedding.revision).toBe(BGE_M3_REVISION);
    expect(profile.reranker?.revision).toBe(BGE_RERANKER_V2_M3_REVISION);
  });

  it("still names the RunPod line it replaced, for lineage", () => {
    expect(BGE_M3_REVISION).toBe("142964af7e05de16511657561de8e8750fc153a0");
    expect(BGE_RERANKER_V2_M3_REVISION).toBe("953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e");
  });
});

describe("createProductionEmbedderAdapter / createProductionRerankerAdapter", () => {
  const legacyEnv = { embedderUrl: "https://embed.api.runpod.ai", rerankerUrl: "https://rerank.api.runpod.ai", apiKey: "test-key" };
  const hostedEnv = {
    embedderUrl: "https://tavonel-retrieval.example.workers.dev",
    rerankerUrl: "https://tavonel-retrieval.example.workers.dev",
    apiKey: "gateway-token",
    allowedHosts: [".workers.dev"],
  };

  it("builds a hosted embedder adapter whose declared identity matches the production profile", () => {
    const adapter = createProductionEmbedderAdapter(hostedEnv, "pilot-proof");
    const profile = buildProductionRetrievalProfile(
      "pilot-proof",
      { TAVONEL_RETRIEVAL_ALLOWED_HOSTS: ".workers.dev" },
    );
    expect(adapter.identity()).toEqual({
      provider: profile.embedding.provider,
      model: profile.embedding.model,
      revision: profile.embedding.revision,
      dimension: profile.embedding.dimension,
      normalize: profile.embedding.normalize,
    });
  });

  it("builds a hosted reranker adapter whose declared identity matches the production profile", () => {
    const adapter = createProductionRerankerAdapter(hostedEnv, "pilot-proof");
    const profile = buildProductionRetrievalProfile(
      "pilot-proof",
      { TAVONEL_RETRIEVAL_ALLOWED_HOSTS: ".workers.dev" },
    );
    expect(adapter.identity()).toEqual({
      provider: profile.reranker?.provider,
      model: profile.reranker?.model,
      revision: profile.reranker?.revision,
    });
  });

  it("keeps the legacy TEI adapters reachable for a deployment that has not moved yet", () => {
    const embedder = createProductionEmbedderAdapter(legacyEnv, "pilot-proof");
    expect(embedder.identity()).toEqual({
      provider: "huggingface",
      model: "BAAI/bge-m3",
      revision: BGE_M3_REVISION,
      dimension: 1024,
      normalize: true,
    });
    const reranker = createProductionRerankerAdapter(legacyEnv, "pilot-proof");
    expect(reranker.identity()).toEqual({
      provider: "huggingface",
      model: "BAAI/bge-reranker-v2-m3",
      revision: BGE_RERANKER_V2_M3_REVISION,
    });
  });
});

describe("selectAdaptiveProductionRetrievalRuntime", () => {
  const workspaceKey = "pilot-proof";
  const now = new Date("2026-09-20T12:00:00.000Z");

  it("derives the same stable assignment key from equivalent query whitespace", () => {
    expect(retrievalRoutingRequestId("collection-a", "  계약\t조건  ")).toBe(
      retrievalRoutingRequestId("collection-a", "계약 조건"),
    );
    expect(retrievalRoutingRequestId("collection-a", "계약 조건")).not.toBe(
      retrievalRoutingRequestId("collection-b", "계약 조건"),
    );
  });

  function fixture(indexStatus: AdaptiveRouteCandidate["index"]["status"] = "ready") {
    const baseRuntime = selectProductionRetrievalRuntime(workspaceKey, { env: null, registry: null, now });
    const embedder = {
      identity: () => ({ ...baseRuntime.profile.embedding }),
      endpointId: () => "control-endpoint",
      embedDocuments: vi.fn(), embedQuery: vi.fn(),
    };
    const reranker = {
      identity: () => ({ ...baseRuntime.profile.reranker! }),
      rerank: vi.fn(),
    };
    const controlRuntime = { ...baseRuntime, embedder, reranker };
    const profileIdentity = contentAddressedRetrievalProfileIdentity(controlRuntime.profile);
    const control: AdaptiveRouteCandidate = {
      identity: {
        provider: controlRuntime.profile.embedding.provider,
        model: controlRuntime.profile.embedding.model,
        revision: controlRuntime.profile.embedding.revision,
        endpointId: "control-endpoint",
      },
      capabilities: ["retrieval"], region: "us", retentionDays: 0,
      price: { observedAt: now.toISOString(), estimatedCostUsdMicros: 10 },
      estimatedLatencyMs: 100, circuit: "closed",
      index: { status: "ready", retrievalProfile: profileIdentity },
    };
    const challenger: AdaptiveRouteCandidate = {
      ...control,
      identity: { ...control.identity, endpointId: "challenger-endpoint" },
      index: { status: indexStatus, retrievalProfile: profileIdentity },
    };
    const challengerRuntime = {
      ...controlRuntime,
      embedder: { ...embedder, endpointId: () => "challenger-endpoint" },
      decision: { ...controlRuntime.decision, evaluatedAt: "challenger" },
    };
    return {
      controlRuntime,
      challengerRuntime,
      control,
      challenger,
      controlPlaneLineage: {
        policyId: "11111111-1111-4111-8111-111111111111",
        policyVersion: "revision-1",
        policyRevision: 1,
        rolloutRevision: 1,
        assignmentId: "22222222-2222-4222-8222-222222222222",
        policyDigest: `sha256:${"1".repeat(64)}`,
        evidenceDigest: `sha256:${"2".repeat(64)}`,
        scopeDigest: `sha256:${"3".repeat(64)}`,
        assignmentDigest: `sha256:${"4".repeat(64)}`,
        thresholdsDigest: `sha256:${"5".repeat(64)}`,
        indexStateDigest: `sha256:${"6".repeat(64)}`,
        controlId: candidateIdentityKey(control.identity),
      },
      controlSpec: {
        candidate: control.identity,
        requirements: {
          capabilities: ["retrieval"], allowedRegions: ["us"], maxRetentionDays: 0,
          maxPriceAgeMs: 60_000, budgetUsdMicros: 100, deadlineMs: 1_000,
          retrievalProfile: profileIdentity,
        },
      },
    };
  }

  function policy(mode: "adaptive" | "shadow", challenger: AdaptiveRouteCandidate): AdaptiveRouterPolicySnapshot {
    return { available: true, policy: {
      schemaVersion: ADAPTIVE_ROUTER_SCHEMA,
      policyId: "policy-1", version: "revision-1", mode,
      orderedCandidateKeys: [candidateIdentityKey(challenger.identity)],
      canaryPermille: 10_000,
    } };
  }

  it("records a shadow challenger while executing the fixed control", () => {
    const f = fixture();
    const selected = selectAdaptiveProductionRetrievalRuntime(workspaceKey, {
      requestId: "request-1", control: f.controlSpec,
      controlPlaneLineage: f.controlPlaneLineage,
      policy: policy("shadow", f.challenger),
      candidates: [
        { candidate: f.control, endpointId: f.control.identity.endpointId, runtime: f.controlRuntime },
        { candidate: f.challenger, endpointId: f.challenger.identity.endpointId, runtime: f.challengerRuntime },
      ],
    }, now);
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(selected.runtime.decision.evaluatedAt).toBe(f.controlRuntime.decision.evaluatedAt);
    expect(selected.runtime.routerDecision).toMatchObject({
      kind: "execute", reason: "shadow_control",
      execution: { identity: f.control.identity },
      shadowEvaluation: { candidate: { identity: f.challenger.identity }, dispatchAllowed: false },
    });
    expect(selected.runtime.decision.router).toEqual(selected.runtime.routerDecision);
  });

  it("keeps the fixed control when the challenger index is missing", () => {
    const f = fixture("missing");
    const selected = selectAdaptiveProductionRetrievalRuntime(workspaceKey, {
      requestId: "request-2", control: f.controlSpec,
      controlPlaneLineage: f.controlPlaneLineage,
      policy: policy("adaptive", f.challenger),
      candidates: [
        { candidate: f.control, endpointId: f.control.identity.endpointId, runtime: f.controlRuntime },
        { candidate: f.challenger, endpointId: f.challenger.identity.endpointId, runtime: f.challengerRuntime },
      ],
    }, now);
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(selected.runtime.routerDecision).toMatchObject({
      kind: "execute", reason: "fixed_control_no_eligible_challenger",
      execution: { identity: f.control.identity },
    });
  });

  it("executes an admitted canary deterministically", () => {
    const f = fixture();
    const input = {
      requestId: "stable-request", control: f.controlSpec,
      controlPlaneLineage: f.controlPlaneLineage,
      policy: policy("adaptive", f.challenger),
      candidates: [
        { candidate: f.control, endpointId: f.control.identity.endpointId, runtime: f.controlRuntime },
        { candidate: f.challenger, endpointId: f.challenger.identity.endpointId, runtime: f.challengerRuntime },
      ],
    } as const;
    const first = selectAdaptiveProductionRetrievalRuntime(workspaceKey, input, now);
    const second = selectAdaptiveProductionRetrievalRuntime(workspaceKey, input, now);
    expect(first).toEqual(second);
    expect(first.ok && first.runtime.decision.evaluatedAt).toBe("challenger");
    expect(first.ok && first.runtime.routerDecision).toMatchObject({ reason: "adaptive_canary" });
  });

  it("refuses a runtime whose exact profile digest differs from the routed index", () => {
    const f = fixture();
    const incompatible = buildProductionRetrievalProfile(workspaceKey);
    incompatible.embedding = { ...incompatible.embedding, revision: "other-revision" };
    incompatible.profileDigest = `sha256:${"0".repeat(64)}`;
    const selected = selectAdaptiveProductionRetrievalRuntime(workspaceKey, {
      requestId: "request-3", control: f.controlSpec,
      controlPlaneLineage: f.controlPlaneLineage,
      policy: policy("adaptive", f.challenger),
      candidates: [
        { candidate: f.control, endpointId: f.control.identity.endpointId, runtime: f.controlRuntime },
        { candidate: f.challenger, endpointId: f.challenger.identity.endpointId, runtime: { ...f.challengerRuntime, profile: incompatible } },
      ],
    }, now);
    expect(selected).toEqual({ ok: false, code: "CONTROL_INTEGRITY_MISMATCH" });
  });

  it("refuses a candidate label that does not match its actual adapter or endpoint binding", () => {
    const f = fixture();
    const selected = selectAdaptiveProductionRetrievalRuntime(workspaceKey, {
      requestId: "request-4", control: f.controlSpec,
      controlPlaneLineage: f.controlPlaneLineage,
      policy: policy("adaptive", f.challenger),
      candidates: [
        { candidate: f.control, endpointId: f.control.identity.endpointId, runtime: f.controlRuntime },
        { candidate: f.challenger, endpointId: f.challenger.identity.endpointId, runtime: f.controlRuntime },
      ],
    }, now);
    expect(selected).toEqual({ ok: false, code: "CONTROL_INTEGRITY_MISMATCH" });
  });
});
