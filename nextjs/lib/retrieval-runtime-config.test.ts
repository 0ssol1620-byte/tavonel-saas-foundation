import { afterEach, describe, expect, it, vi } from "vitest";
import {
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
  "TAVONEL_RETRIEVAL_API_KEY",
  "TAVONEL_RETRIEVAL_ALLOWED_HOSTS",
] as const;

function clearEnv() {
  for (const key of ENV_KEYS) delete process.env[key];
  delete process.env.TAVONEL_RETRIEVAL_MAX_PASSAGE_RRF;
}

afterEach(clearEnv);

describe("readRetrievalRuntimeEnv", () => {
  function setGateway() {
    process.env.TAVONEL_RETRIEVAL_EMBEDDER_URL = " https://tavonel-retrieval.example.workers.dev ";
    process.env.TAVONEL_RETRIEVAL_RERANKER_URL = "https://tavonel-retrieval.example.workers.dev";
    process.env.TAVONEL_RETRIEVAL_API_KEY = "gateway-token";
    process.env.TAVONEL_RETRIEVAL_ALLOWED_HOSTS = ".workers.dev";
  }

  it("returns the trimmed config once the gateway is named", () => {
    setGateway();
    expect(readRetrievalRuntimeEnv()).toEqual({
      embedderUrl: "https://tavonel-retrieval.example.workers.dev",
      rerankerUrl: "https://tavonel-retrieval.example.workers.dev",
      apiKey: "gateway-token",
      allowedHosts: [".workers.dev"],
      providerGovernance: false,
    });
  });

  it.each(ENV_KEYS)("returns null when %s is missing", (key) => {
    setGateway();
    delete process.env[key];
    expect(readRetrievalRuntimeEnv()).toBeNull();
  });

  it("turns max-passage RRF on only when asked, and the reranker adapter carries it", () => {
    setGateway();
    for (const value of [undefined, "", "off", "false", "0", "yes"]) {
      if (value !== undefined) process.env.TAVONEL_RETRIEVAL_MAX_PASSAGE_RRF = value;
      const env = readRetrievalRuntimeEnv()!;
      expect("maxPassageRrf" in env).toBe(false);
      expect(createProductionRerankerAdapter(env, "pilot-proof").maxPassageRrf).toBeUndefined();
    }
    for (const value of ["on", " TRUE "]) {
      process.env.TAVONEL_RETRIEVAL_MAX_PASSAGE_RRF = value;
      const env = readRetrievalRuntimeEnv()!;
      expect(createProductionRerankerAdapter(env, "pilot-proof").maxPassageRrf).toBe(true);
      expect(createProductionRerankerAdapter({ ...env, providerGovernance: true }, "pilot-proof").maxPassageRrf).toBe(true);
    }
  });

  it("rejects a non-URL value and a host outside the allowlist", () => {
    setGateway();
    process.env.TAVONEL_RETRIEVAL_EMBEDDER_URL = "not-a-url";
    expect(readRetrievalRuntimeEnv()).toBeNull();

    setGateway();
    process.env.TAVONEL_RETRIEVAL_RERANKER_URL = "https://evil.example.com";
    expect(readRetrievalRuntimeEnv()).toBeNull();
  });
});

describe("buildProductionRetrievalProfile", () => {
  it("is the hosted per-token recipe", () => {
    const profile = buildProductionRetrievalProfile("pilot-proof");
    expect(profile.id).toBe(HOSTED_RETRIEVAL_PROFILE_ID);
    expect(profile.embedding.provider).toBe("cloudflare");
    expect(profile.embedding.model).toBe(CLOUDFLARE_BGE_M3_MODEL);
    expect(profile.embedding.revision).toBe(CLOUDFLARE_MODEL_REVISION);
    expect(profile.embedding.dimension).toBe(1024);
    expect(profile.embedding.normalize).toBe(true);
    expect(profile.reranker?.model).toBe(CLOUDFLARE_BGE_RERANKER_BASE_MODEL);
    expect(profile.reranker?.revision).toBe(CLOUDFLARE_MODEL_REVISION);
  });
});

describe("createProductionEmbedderAdapter / createProductionRerankerAdapter", () => {
  const hostedEnv = {
    embedderUrl: "https://tavonel-retrieval.example.workers.dev",
    rerankerUrl: "https://tavonel-retrieval.example.workers.dev",
    apiKey: "gateway-token",
    allowedHosts: [".workers.dev"],
  };

  it("builds a hosted embedder adapter whose declared identity matches the production profile", () => {
    const adapter = createProductionEmbedderAdapter(hostedEnv, "pilot-proof");
    const profile = buildProductionRetrievalProfile("pilot-proof");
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
    const profile = buildProductionRetrievalProfile("pilot-proof");
    expect(adapter.identity()).toEqual({
      provider: profile.reranker?.provider,
      model: profile.reranker?.model,
      revision: profile.reranker?.revision,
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
