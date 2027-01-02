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
import { readRetrievalIndexState } from "./retrieval-index-status";
import { persistRetrievalModelAttempt } from "./model-attempt-receipt";
import { findLatestRun } from "./retrieval-store";
import registryFile from "../docs/runbooks/retrieval-registry-2026-12-12.json";

vi.mock("./retrieval-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("./retrieval-store")>(),
  findLatestRun: vi.fn(),
}));

const ENV_KEYS = [
  "TAVONEL_RETRIEVAL_EMBEDDER_URL",
  "TAVONEL_RETRIEVAL_RERANKER_URL",
  "TAVONEL_RETRIEVAL_API_KEY",
  "TAVONEL_RETRIEVAL_ALLOWED_HOSTS",
] as const;

function clearEnv() {
  for (const key of ENV_KEYS) delete process.env[key];
  delete process.env.TAVONEL_RETRIEVAL_MAX_PASSAGE_RRF;
  delete process.env.TAVONEL_RETRIEVAL_TEMPORAL_PROBABILITY_SCORES;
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

  it("turns probability-space temporal scores on only when asked, and the reranker adapter carries it", () => {
    setGateway();
    for (const value of [undefined, "", "off", "false", "0", "yes"]) {
      if (value !== undefined) process.env.TAVONEL_RETRIEVAL_TEMPORAL_PROBABILITY_SCORES = value;
      const env = readRetrievalRuntimeEnv()!;
      expect("temporalProbabilityScores" in env).toBe(false);
      expect(createProductionRerankerAdapter(env, "pilot-proof").temporalProbabilityScores).toBeUndefined();
    }
    for (const value of ["on", " TRUE "]) {
      process.env.TAVONEL_RETRIEVAL_TEMPORAL_PROBABILITY_SCORES = value;
      const env = readRetrievalRuntimeEnv()!;
      expect(createProductionRerankerAdapter(env, "pilot-proof").temporalProbabilityScores).toBe(true);
      expect(createProductionRerankerAdapter({ ...env, providerGovernance: true }, "pilot-proof").temporalProbabilityScores).toBe(true);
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

describe("TAVONEL_RETRIEVAL_SERVING_RERANKER", () => {
  const workspaceKey = "pilot-proof";
  const now = new Date("2027-01-02T00:00:00.000Z");
  const challenger = "Qwen/Qwen3-Reranker-4B";
  const registry = [...registryFile, {
    ...registryFile[1]!,
    registryId: "retrieval-test-challenger-reranker",
    model: challenger,
    revision: "test-revision",
  }];
  const gatewayEnv = {
    TAVONEL_RETRIEVAL_EMBEDDER_URL: "https://tavonel-retrieval.example.workers.dev",
    TAVONEL_RETRIEVAL_RERANKER_URL: "https://tavonel-retrieval.example.workers.dev",
    TAVONEL_RETRIEVAL_API_KEY: "gateway-token",
    TAVONEL_RETRIEVAL_ALLOWED_HOSTS: ".workers.dev",
  };
  const select = (servingReranker?: string, rows: unknown = registry) => selectProductionRetrievalRuntime(workspaceKey, {
    env: readRetrievalRuntimeEnv({ ...gatewayEnv, TAVONEL_RETRIEVAL_SERVING_RERANKER: servingReranker }),
    registry: rows,
    now,
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("serves the profile\u0027s reranker when unset or naming the default", () => {
    for (const value of [undefined, "", "@cf/baai/bge-reranker-base"]) {
      const runtime = select(value);
      expect(runtime.reranker?.identity().model).toBe(CLOUDFLARE_BGE_RERANKER_BASE_MODEL);
      expect(runtime.decision.servingReranker).toMatchObject({
        servedModelId: "@cf/baai/bge-reranker-base", matchesProfile: true,
      });
    }
  });

  it("changes the serving model without changing the profile the index was compiled under", () => {
    const before = select();
    const after = select(challenger);
    expect(after.profile).toEqual(before.profile);
    expect(after.reranker?.identity()).toEqual({ provider: "cloudflare", model: challenger, revision: "test-revision" });
    expect(after.decision.servingReranker).toEqual({
      servedModelId: challenger, provider: "cloudflare", model: challenger, revision: "test-revision",
      profileModel: CLOUDFLARE_BGE_RERANKER_BASE_MODEL, profileRevision: CLOUDFLARE_MODEL_REVISION,
      matchesProfile: false,
    });
  });

  it("keeps an existing world\u0027s index compiled", async () => {
    const compiledDigest = buildProductionRetrievalProfile(workspaceKey).profileDigest;
    vi.mocked(findLatestRun).mockImplementation(async (scope) => (scope.retrievalProfileDigest === compiledDigest
      ? { ok: true, value: { runId: "retrieval-run-existing", status: "completed" } }
      : { ok: false, code: "RETRIEVAL_RUN_NOT_FOUND" }) as Awaited<ReturnType<typeof findLatestRun>>);
    vi.stubEnv("TAVONEL_RETRIEVAL_SERVING_RERANKER", challenger);
    await expect(readRetrievalIndexState({
      workspaceKey, collectionId: "collection-a", worldManifestDigest: `sha256:${"a".repeat(64)}`,
    })).resolves.toMatchObject({ status: "compiled", runId: "retrieval-run-existing" });
  });

  it("asks the gateway for the configured model and persists it in the receipt", async () => {
    const sent: Array<{ p_receipt: { modelRoute: { servingReranker?: unknown } } }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ receiptId: "33333333-3333-4333-8333-333333333333" }), { status: 200 });
    }));
    const runtime = select(challenger);
    const persisted = await persistRetrievalModelAttempt({
      endpoint: "search", workspaceKey, collectionId: "collection-a",
      worldManifestDigest: `sha256:${"a".repeat(64)}`, query: "q",
      modelRoute: runtime.decision, attemptedRoles: ["reranker"], degradations: [],
      env: { NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k".repeat(32) },
    });
    expect(persisted).toMatchObject({ ok: true });
    expect(sent[0]!.p_receipt.modelRoute.servingReranker).toMatchObject({
      model: challenger, profileModel: CLOUDFLARE_BGE_RERANKER_BASE_MODEL, matchesProfile: false,
    });
  });

  it("refuses a gateway that served a different model than the configured one", async () => {
    const adapter = select(challenger).reranker!;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: "tavonel.retrieval_gateway.rerank.v1", provider: "cloudflare",
      model: "@cf/baai/bge-reranker-base", scores: [{ index: 0, score: 1 }],
    }), { status: 200 })));
    const result = await adapter.rerank("q", [{ id: "a", text: "t" }], undefined);
    expect(result).toMatchObject({ status: "error", receipt: { model: challenger } });
  });

  it("builds no reranker for a model without exactly one registry row", () => {
    for (const rows of [registryFile, [...registry, { ...registry[2]!, registryId: "second-row" }], null]) {
      const runtime = select(challenger, rows);
      expect(runtime.reranker).toBeNull();
      expect(runtime.decision.servingReranker).toBeUndefined();
      expect(runtime.decision.fallbacks).toContainEqual(expect.objectContaining({ component: "reranker" }));
    }
  });

  it("passes the adaptive router integrity check with a non-default serving model", () => {
    const fixed = select(challenger);
    const identity = fixed.embedder!.identity();
    const control = {
      provider: identity.provider, model: identity.model, revision: identity.revision,
      endpointId: fixed.embedder!.endpointId!(),
    };
    const retrievalProfile = contentAddressedRetrievalProfileIdentity(fixed.profile);
    const candidate: AdaptiveRouteCandidate = {
      identity: control, capabilities: ["retrieval"], region: "us", retentionDays: 0,
      price: { observedAt: now.toISOString(), estimatedCostUsdMicros: 10 },
      estimatedLatencyMs: 100, circuit: "closed", index: { status: "ready", retrievalProfile },
    };
    const selected = selectAdaptiveProductionRetrievalRuntime(workspaceKey, {
      requestId: "request-serving",
      control: { candidate: control, requirements: {
        capabilities: ["retrieval"], allowedRegions: ["us"], maxRetentionDays: 0,
        maxPriceAgeMs: 60_000, budgetUsdMicros: 100, deadlineMs: 1_000, retrievalProfile,
      } },
      controlPlaneLineage: {} as never,
      policy: { available: false } as AdaptiveRouterPolicySnapshot,
      candidates: [{ candidate, endpointId: control.endpointId, runtime: fixed }],
    }, now);
    expect(selected).toMatchObject({ ok: true });
  });
});
