import type { EmbedderAdapter } from "./embedder-adapter";
import {
  createHostedEmbedderAdapter,
  HOSTED_EMBEDDER_REQUEST_TIMEOUT_MS,
  looksLikeHostedRetrievalUrl,
  type HostedRetrievalConnection,
} from "./embedder-adapter-cloudflare";
import type { RerankerAdapter } from "./reranker-adapter";
import { createHostedRerankerAdapter, HOSTED_RERANKER_REQUEST_TIMEOUT_MS } from "./reranker-adapter-cloudflare";
import { governEmbedderAdapter, governRerankerAdapter } from "./retrieval-model-provider-governance";
import {
  buildHostedRetrievalProfile,
  CLOUDFLARE_GATEWAY_EMBED_MODEL,
  CLOUDFLARE_GATEWAY_RERANK_MODEL,
  type RetrievalProfile,
} from "./retrieval-profile";
import {
  readRetrievalModelRegistry,
  selectRegisteredRetrievalModel,
  type RetrievalModelRequest,
  type RetrievalModelSelection,
} from "./retrieval-model-registry";
import {
  candidateIdentityKey,
  selectAdaptiveRoute,
  type AdaptiveRouteCandidate,
  type AdaptiveRouterControl,
  type AdaptiveRouterDecision,
  type AdaptiveRouterPolicySnapshot,
} from "./adaptive-router";
import {
  contentAddressedRetrievalProfileIdentity,
  sameRetrievalProfileIdentity,
  type RetrievalProfileIdentity,
} from "./retrieval-profile-identity";
import { createHash } from "node:crypto";
import { loadAdaptiveRouterPlan } from "./adaptive-router-control-plane-store";

/** The paid provider both retrieval adapters dispatch through; also the circuit/ledger key. */
export const RETRIEVAL_MODEL_PROVIDER = "cloudflare";
/** Registry ids of the hosted deployment (the registry file the production env is given). */
export const HOSTED_EMBEDDER_REGISTRY_ID = "retrieval-cf-bge-m3";
export const HOSTED_RERANKER_REGISTRY_ID = "retrieval-cf-bge-reranker-base";
/**
 * The reranker that answers queries, named by the id the gateway is asked to serve. Deliberately not
 * part of the retrieval profile: reranking happens at query time, so changing it must not change
 * `profileDigest` and orphan the compiled indexes. Unset means the hosted default.
 */
export const SERVING_RERANKER_ENV = "TAVONEL_RETRIEVAL_SERVING_RERANKER";
// Whitespace can never appear in a registry id, so no registry row can admit this placeholder.
const UNREGISTERED_SERVING_RERANKER_ID = "unregistered serving reranker";
export type RetrievalRuntimeEnv = {
  embedderUrl: string;
  rerankerUrl: string;
  apiKey: string;
  /**
   * Hosts the deployment has named as retrieval destinations. A URL that is not on this list is
   * refused before a model is called, whether it arrived through an env var, a preview
   * deployment's own settings or a mistake in a dashboard.
   */
  allowedHosts: readonly string[];
  /**
   * Whether the hosted adapters run inside the paid-provider gate (`governEmbedderAdapter`, the
   * provider circuit and the `gpu_second` ledger). Off unless the deployment says
   * TAVONEL_RETRIEVAL_PROVIDER_GOVERNANCE=on.
   *
   * Why it is not simply on: that gate meters GPU SECONDS, and it
   * refuses a provider whose circuit row does not exist. Workers AI bills per token, so a
   * gpu_second reservation is not a bound on its spend, and the circuit row for a new provider is
   * created by a service-role-only RPC. Turning the gate on before that row exists would refuse
   * every hosted call with MODEL_PROVIDER_CIRCUIT_STATE_UNAVAILABLE -- the same silent degradation
   * this cutover removes. The gateway's own secret and Cloudflare's account allowance bound the
   * exposure until a per-token ledger lands; `foundation_model_attempt_receipts` still records
   * every retrieval attempt either way.
   */
  providerGovernance?: boolean;
  /** Gateway id of a non-default serving reranker (SERVING_RERANKER_ENV); absent means the default. */
  servingReranker?: string;
  /**
   * TAVONEL_RETRIEVAL_MAX_PASSAGE_RRF=on|true: the reranker reads long units window by window and its
   * rank is fused with the first-pass rank (RRF). Absent or anything else: off.
   */
  maxPassageRrf?: boolean;
  /**
   * TAVONEL_RETRIEVAL_TEMPORAL_PROBABILITY_SCORES=on|true: the temporal boost stops applying a
   * second sigmoid to reranker probabilities (temporal-rerank.ts). Absent or anything else: off.
   */
  temporalProbabilityScores?: boolean;
};

function parseAllowedHosts(value: string | undefined): string[] | null {
  const raw = (value ?? "").trim();
  if (raw.length === 0) return null;
  const hosts = raw.split(",").map((entry) => entry.trim().toLowerCase()).filter((entry) => entry.length > 0);
  return hosts.length > 0 ? hosts : null;
}

// Fail-closed, matching readProductCoreV2Env's pattern (core-runtime-v2.ts): a caller gets
// null and must refuse to proceed, never a partially-configured adapter that looks live
// but silently can't reach anything.
//
// 2026-12-12: production points at the TAVONEL retrieval gateway (a Worker with an AI binding
// over Cloudflare Workers AI). TAVONEL_RETRIEVAL_ALLOWED_HOSTS is the explicit list of hosts this
// deployment will talk to; without it no adapter is built.
export function readRetrievalRuntimeEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): RetrievalRuntimeEnv | null {
  const embedderUrl = env.TAVONEL_RETRIEVAL_EMBEDDER_URL?.trim() ?? "";
  const rerankerUrl = env.TAVONEL_RETRIEVAL_RERANKER_URL?.trim() ?? "";
  const apiKey = env.TAVONEL_RETRIEVAL_API_KEY?.trim() ?? "";
  const allowedHosts = parseAllowedHosts(env.TAVONEL_RETRIEVAL_ALLOWED_HOSTS);
  if (apiKey.length === 0 || !allowedHosts) return null;
  if (!looksLikeHostedRetrievalUrl(embedderUrl, allowedHosts)) return null;
  if (!looksLikeHostedRetrievalUrl(rerankerUrl, allowedHosts)) return null;
  const servingReranker = env[SERVING_RERANKER_ENV]?.trim();
  return {
    embedderUrl,
    rerankerUrl,
    apiKey,
    allowedHosts,
    ...(servingReranker && servingReranker !== CLOUDFLARE_GATEWAY_RERANK_MODEL ? { servingReranker } : {}),
    providerGovernance: (env.TAVONEL_RETRIEVAL_PROVIDER_GOVERNANCE ?? "").trim().toLowerCase() === "on",
    ...(["on", "true"].includes((env.TAVONEL_RETRIEVAL_MAX_PASSAGE_RRF ?? "").trim().toLowerCase())
      ? { maxPassageRrf: true }
      : {}),
    ...(["on", "true"].includes((env.TAVONEL_RETRIEVAL_TEMPORAL_PROBABILITY_SCORES ?? "").trim().toLowerCase())
      ? { temporalProbabilityScores: true }
      : {}),
  };
}

/**
 * The one recipe this runtime runs. It decides which compile run an index belongs to, so the
 * request path, the index-status read and the compile job all read it here.
 */
export function buildProductionRetrievalProfile(workspaceKey: string): RetrievalProfile {
  return buildHostedRetrievalProfile(workspaceKey);
}

export function createProductionEmbedderAdapter(env: RetrievalRuntimeEnv, workspaceKey: string): EmbedderAdapter {
  const profile = buildProductionRetrievalProfile(workspaceKey);
  const config: HostedRetrievalConnection = {
    url: env.embedderUrl,
    apiKey: env.apiKey,
    providerModelId: CLOUDFLARE_GATEWAY_EMBED_MODEL,
  };
  const adapter = createHostedEmbedderAdapter(
    {
      provider: profile.embedding.provider,
      model: profile.embedding.model,
      revision: profile.embedding.revision,
      dimension: profile.embedding.dimension,
      normalize: profile.embedding.normalize,
    },
    config,
    env.allowedHosts,
  );
  return env.providerGovernance
    ? governEmbedderAdapter(adapter, {
        tenantId: workspaceKey,
        provider: RETRIEVAL_MODEL_PROVIDER,
        model: profile.embedding.model,
        maximumUnits: Math.ceil(HOSTED_EMBEDDER_REQUEST_TIMEOUT_MS / 1_000) * 2 + 10,
        reservationSeconds: 60,
      })
    : adapter;
}

/**
 * The registry identity of the serving reranker. The default is the profile's own reranker under its
 * hosted registry row. Any other id takes its identity from the one reranker row whose `model` is that
 * id; with no such row (or more than one) the request matches nothing and is not admitted.
 */
function resolveServingReranker(
  env: RetrievalRuntimeEnv | null,
  profile: RetrievalProfile,
  registry: unknown,
): { servedModelId: string; request: RetrievalModelRequest & { role: "reranker" } } {
  const servedModelId = env?.servingReranker ?? CLOUDFLARE_GATEWAY_RERANK_MODEL;
  if (servedModelId === CLOUDFLARE_GATEWAY_RERANK_MODEL) {
    const { provider, model, revision } = profile.reranker!;
    return {
      servedModelId,
      request: { registryId: HOSTED_RERANKER_REGISTRY_ID, role: "reranker", provider, model, revision },
    };
  }
  const rows = (Array.isArray(registry) ? registry as Array<Record<string, unknown> | null> : [])
    .filter((row) => row?.role === "reranker" && row.model === servedModelId);
  const row = rows.length === 1 ? rows[0]! : null;
  return {
    servedModelId,
    request: {
      registryId: typeof row?.registryId === "string" ? row.registryId : UNREGISTERED_SERVING_RERANKER_ID,
      role: "reranker",
      provider: typeof row?.provider === "string" ? row.provider : RETRIEVAL_MODEL_PROVIDER,
      model: servedModelId,
      revision: typeof row?.revision === "string" ? row.revision : "unregistered",
    },
  };
}

export function createProductionRerankerAdapter(
  env: RetrievalRuntimeEnv,
  workspaceKey: string,
  registry: unknown = readRetrievalModelRegistry(),
): RerankerAdapter {
  const { servedModelId, request: reranker } =
    resolveServingReranker(env, buildProductionRetrievalProfile(workspaceKey), registry);
  // The default needs no lookup; another model has no identity to declare without its registry row.
  if (reranker.registryId === UNREGISTERED_SERVING_RERANKER_ID) {
    throw new Error("RETRIEVAL_SERVING_RERANKER_UNREGISTERED");
  }
  const config: HostedRetrievalConnection = {
    url: env.rerankerUrl,
    apiKey: env.apiKey,
    providerModelId: servedModelId,
  };
  const adapter = createHostedRerankerAdapter(
    { provider: reranker.provider, model: reranker.model, revision: reranker.revision },
    config,
    env.allowedHosts,
    fetch,
    { maxPassage: env.maxPassageRrf === true, temporalProbabilityScores: env.temporalProbabilityScores === true },
  );
  return env.providerGovernance
    ? governRerankerAdapter(adapter, {
        tenantId: workspaceKey,
        provider: RETRIEVAL_MODEL_PROVIDER,
        model: reranker.model,
        maximumUnits: Math.ceil(HOSTED_RERANKER_REQUEST_TIMEOUT_MS / 1_000) * 2 + 10,
        reservationSeconds: 60,
      })
    : adapter;
}

export type RetrievalRuntimeFallback = {
  component: "dense" | "reranker";
  mode: "lexical_structure" | "rrf_fused_order";
  reason: RetrievalModelSelection["reason"] | "RUNTIME_NOT_CONFIGURED";
};

export type ProductionRetrievalRuntime = {
  profile: RetrievalProfile;
  embedder: EmbedderAdapter | null;
  reranker: RerankerAdapter | null;
  decision: {
    schemaVersion: "retrieval-model-route/v1";
    evaluatedAt: string;
    registrySource: "TAVONEL_RETRIEVAL_MODEL_REGISTRY_JSON";
    selections: RetrievalModelSelection[];
    fallbacks: RetrievalRuntimeFallback[];
    /**
     * The reranker built for this request, persisted in receipts. `profile*` is what the index profile
     * names; the two differ when SERVING_RERANKER_ENV selects another model. Absent when no reranker
     * was built. Whether the call then succeeded is the receipt's `degradations`, not this field.
     */
    servingReranker?: {
      servedModelId: string;
      provider: string;
      model: string;
      revision: string;
      profileModel: string;
      profileRevision: string;
      matchesProfile: boolean;
    };
    /** Internal adaptive lineage. It is persisted in receipts, never returned in public DTOs. */
    router?: AdaptiveRouterDecision;
  };
  /** Internal only. Public Ask/Search DTOs continue to expose the bounded route projection. */
  routerDecision: AdaptiveRouterDecision | null;
  /** Exact immutable control-plane row identifiers used by pre-dispatch attempt receipts. */
  controlPlaneLineage: AdaptiveRouterControlPlaneLineage | null;
};

export type AdaptiveRouterControlPlaneLineage = Readonly<{
  policyId: string;
  policyVersion: string;
  policyRevision: number;
  rolloutRevision: number;
  assignmentId: string;
  policyDigest: string;
  evidenceDigest: string;
  scopeDigest: string;
  assignmentDigest: string;
  thresholdsDigest: string;
  indexStateDigest: string;
  controlId: string;
}>;

export type AdaptiveRetrievalRuntimeCandidate = {
  candidate: AdaptiveRouteCandidate;
  /** Trusted deployment binding for the adapter endpoint; never supplied by a request. */
  endpointId: string;
  runtime: ProductionRetrievalRuntime;
};

export type AdaptiveRetrievalRuntimeInput = {
  requestId: string;
  control: AdaptiveRouterControl;
  policy: AdaptiveRouterPolicySnapshot;
  candidates: readonly AdaptiveRetrievalRuntimeCandidate[];
  controlPlaneLineage: AdaptiveRouterControlPlaneLineage;
};

export type ProductionRetrievalRuntimeResolution =
  | { ok: true; runtime: ProductionRetrievalRuntime }
  | { ok: false; code: Extract<AdaptiveRouterDecision, { kind: "refuse" }>["code"]
      | "ADAPTIVE_ROUTER_CONTROL_PLANE_FAILED" | "ADAPTIVE_ROUTER_CONTROL_PLANE_INVALID" };

export const ADAPTIVE_RETRIEVAL_CONTROL_ENV = "TAVONEL_ADAPTIVE_RETRIEVAL_CONTROL_JSON";
/**
 * Declared shadow challengers, as a JSON array.
 *
 * A challenger is a *second deployment of the control's exact embedding space*: provider,
 * endpoint, region, retention, price, latency and circuit may differ, but model and revision are
 * inherited from the control and cannot be restated here. A different embedding family cannot be
 * a retrieval challenger while a single compiled index exists, because its vectors are not
 * comparable to the index the query is answered from; that needs a second compiled index in the
 * challenger's space, not a configuration entry.
 *
 * Shadow never dispatches a challenger (`shadowEvaluation.dispatchAllowed` is `false`), so these
 * entries carry the control's runtime. If a later rollout state ever selected one for execution,
 * `selectAdaptiveProductionRetrievalRuntime` refuses with CONTROL_INTEGRITY_MISMATCH because the
 * bound adapter's endpoint is not the chosen endpoint. Declaring a challenger cannot silently
 * route customer traffic to it.
 */
export const ADAPTIVE_RETRIEVAL_CHALLENGER_ENV = "TAVONEL_ADAPTIVE_RETRIEVAL_CHALLENGER_JSON";

type AdaptiveControlConfig = {
  capabilities: string[];
  region: string;
  retentionDays: number;
  price: { observedAt: string; estimatedCostUsdMicros: number };
  estimatedLatencyMs: number;
  circuit: "closed" | "open" | "unavailable";
  requirements: {
    allowedRegions: string[];
    maxRetentionDays: number;
    maxPriceAgeMs: number;
    budgetUsdMicros: number;
    deadlineMs: number;
  };
};

function nonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function readAdaptiveControlConfig(env: Readonly<Record<string, string | undefined>>): AdaptiveControlConfig | null {
  const encoded = env[ADAPTIVE_RETRIEVAL_CONTROL_ENV]?.trim();
  if (!encoded) return null;
  let value: unknown;
  try { value = JSON.parse(encoded); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const price = row.price as Record<string, unknown> | undefined;
  const requirements = row.requirements as Record<string, unknown> | undefined;
  if (row.schemaVersion !== "tavonel.adaptive_retrieval_control.v1"
    || !Array.isArray(row.capabilities) || row.capabilities.length === 0
    || !row.capabilities.every((item) => typeof item === "string")
    || typeof row.region !== "string" || row.region.length === 0
    || !nonNegativeInteger(row.retentionDays)
    || !price || typeof price.observedAt !== "string" || !Number.isFinite(Date.parse(price.observedAt))
    || !nonNegativeInteger(price.estimatedCostUsdMicros)
    || !nonNegativeInteger(row.estimatedLatencyMs)
    || !["closed", "open", "unavailable"].includes(String(row.circuit))
    || !requirements || !Array.isArray(requirements.allowedRegions)
    || requirements.allowedRegions.length === 0
    || !requirements.allowedRegions.every((item) => typeof item === "string")
    || !nonNegativeInteger(requirements.maxRetentionDays)
    || !nonNegativeInteger(requirements.maxPriceAgeMs)
    || !nonNegativeInteger(requirements.budgetUsdMicros)
    || !nonNegativeInteger(requirements.deadlineMs)) return null;
  return {
    capabilities: row.capabilities as string[], region: row.region,
    retentionDays: row.retentionDays, price: price as AdaptiveControlConfig["price"],
    estimatedLatencyMs: row.estimatedLatencyMs,
    circuit: row.circuit as AdaptiveControlConfig["circuit"],
    requirements: requirements as AdaptiveControlConfig["requirements"],
  };
}

type AdaptiveChallengerConfig = {
  provider: string;
  endpointId: string;
  region: string;
  retentionDays: number;
  price: { observedAt: string; estimatedCostUsdMicros: number };
  estimatedLatencyMs: number;
  circuit: "closed" | "open" | "unavailable";
  indexStatus: "ready" | "missing" | "stale" | "unavailable";
};

/** `[]` means none declared. `null` means declared but unreadable, and suspends adaptive routing. */
function readAdaptiveChallengerConfigs(
  env: Readonly<Record<string, string | undefined>>,
): AdaptiveChallengerConfig[] | null {
  const encoded = env[ADAPTIVE_RETRIEVAL_CHALLENGER_ENV]?.trim();
  if (!encoded) return [];
  let value: unknown;
  try { value = JSON.parse(encoded); } catch { return null; }
  if (!Array.isArray(value) || value.length === 0) return null;
  const rows: AdaptiveChallengerConfig[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return null;
    const row = entry as Record<string, unknown>;
    const price = row.price as Record<string, unknown> | undefined;
    if (row.schemaVersion !== "tavonel.adaptive_retrieval_challenger.v1"
      || typeof row.provider !== "string" || row.provider.length === 0
      || typeof row.endpointId !== "string" || row.endpointId.length === 0
      || typeof row.region !== "string" || row.region.length === 0
      || !nonNegativeInteger(row.retentionDays)
      || !price || typeof price.observedAt !== "string" || !Number.isFinite(Date.parse(price.observedAt))
      || !nonNegativeInteger(price.estimatedCostUsdMicros)
      || !nonNegativeInteger(row.estimatedLatencyMs)
      || !["closed", "open", "unavailable"].includes(String(row.circuit))
      || !["ready", "missing", "stale", "unavailable"].includes(String(row.indexStatus))) return null;
    rows.push({
      provider: row.provider, endpointId: row.endpointId, region: row.region,
      retentionDays: row.retentionDays, price: price as AdaptiveChallengerConfig["price"],
      estimatedLatencyMs: row.estimatedLatencyMs,
      circuit: row.circuit as AdaptiveChallengerConfig["circuit"],
      indexStatus: row.indexStatus as AdaptiveChallengerConfig["indexStatus"],
    });
  }
  return rows;
}

export type AdaptiveRouterCandidateSet = {
  control: AdaptiveRouterControl;
  candidates: readonly AdaptiveRetrievalRuntimeCandidate[];
};

/**
 * The single construction of the router's control and candidate set. The request path and the
 * control-plane seeding script both call this, so a seeded policy's candidate-set, index-state
 * and thresholds digests are the ones the runtime will recompute, or the policy is rejected.
 */
export function buildAdaptiveRouterCandidateSet(input: {
  fixed: ProductionRetrievalRuntime;
  profileIdentity: RetrievalProfileIdentity;
  embedderIdentity: { provider: string; model: string; revision: string };
  endpointId: string;
  env?: Readonly<Record<string, string | undefined>>;
}): AdaptiveRouterCandidateSet | null {
  const env = input.env ?? process.env;
  const config = readAdaptiveControlConfig(env);
  const challengers = readAdaptiveChallengerConfigs(env);
  if (!config || !challengers) return null;
  const index = { status: "ready" as const, retrievalProfile: input.profileIdentity };
  const candidate: AdaptiveRouteCandidate = {
    identity: { provider: input.embedderIdentity.provider, model: input.embedderIdentity.model,
      revision: input.embedderIdentity.revision, endpointId: input.endpointId },
    capabilities: config.capabilities,
    region: config.region,
    retentionDays: config.retentionDays,
    price: config.price,
    estimatedLatencyMs: config.estimatedLatencyMs,
    circuit: config.circuit,
    index,
  };
  const control: AdaptiveRouterControl = {
    candidate: candidate.identity,
    requirements: {
      capabilities: config.capabilities,
      allowedRegions: config.requirements.allowedRegions,
      maxRetentionDays: config.requirements.maxRetentionDays,
      maxPriceAgeMs: config.requirements.maxPriceAgeMs,
      budgetUsdMicros: config.requirements.budgetUsdMicros,
      deadlineMs: config.requirements.deadlineMs,
      retrievalProfile: input.profileIdentity,
    },
  };
  const candidates: AdaptiveRetrievalRuntimeCandidate[] = [
    { candidate, endpointId: input.endpointId, runtime: input.fixed },
  ];
  for (const challenger of challengers) {
    // Model and revision are the control's: a challenger declares a second endpoint for the
    // same embedding space, never a second model. Its runtime is the control's, so execution
    // of a challenger fails the endpoint-identity check rather than answering from it.
    if (challenger.endpointId === input.endpointId) return null;
    candidates.push({
      candidate: {
        identity: { provider: challenger.provider, model: input.embedderIdentity.model,
          revision: input.embedderIdentity.revision, endpointId: challenger.endpointId },
        capabilities: config.capabilities,
        region: challenger.region,
        retentionDays: challenger.retentionDays,
        price: challenger.price,
        estimatedLatencyMs: challenger.estimatedLatencyMs,
        circuit: challenger.circuit,
        index: { status: challenger.indexStatus, retrievalProfile: input.profileIdentity },
      },
      endpointId: challenger.endpointId,
      runtime: input.fixed,
    });
  }
  return { control, candidates };
}

export function retrievalRoutingRequestId(collectionId: string, query: string): string {
  const normalized = query.normalize("NFKC").replace(/\s+/g, " ").trim();
  return createHash("sha256").update(`${collectionId}\n${normalized}`, "utf8").digest("hex");
}

/** The sole production route selector: adapters are constructed only after registry admission. */
export function selectProductionRetrievalRuntime(
  workspaceKey: string,
  options: { env?: RetrievalRuntimeEnv | null; registry?: unknown; now?: Date } = {},
): ProductionRetrievalRuntime {
  const now = options.now ?? new Date();
  const env = options.env === undefined ? readRetrievalRuntimeEnv() : options.env;
  const registry = options.registry === undefined ? readRetrievalModelRegistry() : options.registry;
  const profile = buildProductionRetrievalProfile(workspaceKey);
  const serving = resolveServingReranker(env, profile, registry);
  const requests = [
    {
      registryId: HOSTED_EMBEDDER_REGISTRY_ID,
      role: "embedder" as const,
      provider: profile.embedding.provider,
      model: profile.embedding.model,
      revision: profile.embedding.revision,
    },
    serving.request,
  ];
  const selections = requests.map((request) => selectRegisteredRetrievalModel(registry, request, now));
  const [embedding, reranker] = selections;
  const fallbacks: RetrievalRuntimeFallback[] = [];
  if (!env || !embedding.selected) {
    fallbacks.push({
      component: "dense",
      mode: "lexical_structure",
      reason: env ? embedding.reason : "RUNTIME_NOT_CONFIGURED",
    });
  }
  if (!env || !reranker.selected) {
    fallbacks.push({
      component: "reranker",
      mode: "rrf_fused_order",
      reason: env ? reranker.reason : "RUNTIME_NOT_CONFIGURED",
    });
  }
  const rerankerAdapter = env && reranker.selected
    ? createProductionRerankerAdapter(env, workspaceKey, registry)
    : null;
  const { provider, model, revision } = serving.request;
  const profileReranker = profile.reranker!;
  return {
    profile,
    embedder: env && embedding.selected ? createProductionEmbedderAdapter(env, workspaceKey) : null,
    reranker: rerankerAdapter,
    decision: {
      schemaVersion: "retrieval-model-route/v1",
      evaluatedAt: now.toISOString(),
      registrySource: "TAVONEL_RETRIEVAL_MODEL_REGISTRY_JSON",
      selections,
      fallbacks,
      ...(rerankerAdapter ? {
        servingReranker: {
          servedModelId: serving.servedModelId,
          provider,
          model,
          revision,
          profileModel: profileReranker.model,
          profileRevision: profileReranker.revision,
          matchesProfile: provider === profileReranker.provider
            && model === profileReranker.model
            && revision === profileReranker.revision,
        },
      } : {}),
    },
    routerDecision: null,
    controlPlaneLineage: null,
  };
}

/**
 * Bind a pure adaptive-router decision to executable retrieval adapters.
 *
 * The decision and runtime are joined by both exact candidate identity and the content-addressed
 * retrieval profile. A display/profile name alone is never sufficient: selecting an adapter from
 * another embedding space would make pgvector scores meaningless. Shadow decisions are retained
 * on the runtime for receipts, while the router's `execution` candidate remains the fixed control.
 */
export function selectAdaptiveProductionRetrievalRuntime(
  workspaceKey: string,
  input: AdaptiveRetrievalRuntimeInput,
  now = new Date(),
): ProductionRetrievalRuntimeResolution {
  const decision = selectAdaptiveRoute({
    tenantId: workspaceKey,
    requestId: input.requestId,
    now,
    control: input.control,
    policy: input.policy,
    candidates: input.candidates.map(({ candidate }) => candidate),
  });
  if (decision.kind === "refuse") return { ok: false, code: decision.code };

  const executionKey = candidateIdentityKey(decision.execution.identity);
  const selected = input.candidates.find(({ candidate }) =>
    candidateIdentityKey(candidate.identity) === executionKey
  );
  if (!selected) return { ok: false, code: "CONTROL_CANDIDATE_NOT_FOUND" };

  const embedderIdentity = selected.runtime.embedder?.identity();
  const adapterEndpointId = selected.runtime.embedder?.endpointId?.();
  const rerankerIdentity = selected.runtime.reranker?.identity();
  // The adapter is checked against the model this runtime chose to serve, which may not be the profile's.
  const expectedReranker = selected.runtime.decision.servingReranker ?? selected.runtime.profile.reranker;
  if (
    selected.endpointId !== decision.execution.identity.endpointId ||
    adapterEndpointId !== decision.execution.identity.endpointId ||
    !embedderIdentity ||
    embedderIdentity.provider !== decision.execution.identity.provider ||
    embedderIdentity.model !== decision.execution.identity.model ||
    embedderIdentity.revision !== decision.execution.identity.revision ||
    embedderIdentity.dimension !== selected.runtime.profile.embedding.dimension ||
    embedderIdentity.normalize !== selected.runtime.profile.embedding.normalize ||
    (expectedReranker === null) !== (rerankerIdentity === undefined) ||
    (expectedReranker !== null && (
      !rerankerIdentity ||
      rerankerIdentity.provider !== expectedReranker.provider ||
      rerankerIdentity.model !== expectedReranker.model ||
      rerankerIdentity.revision !== expectedReranker.revision
    ))
  ) {
    return { ok: false, code: "CONTROL_INTEGRITY_MISMATCH" };
  }

  let runtimeProfile;
  try {
    runtimeProfile = contentAddressedRetrievalProfileIdentity(selected.runtime.profile);
  } catch {
    return { ok: false, code: "CONTROL_INTEGRITY_MISMATCH" };
  }
  if (!sameRetrievalProfileIdentity(runtimeProfile, decision.execution.index.retrievalProfile)) {
    return { ok: false, code: "CONTROL_INTEGRITY_MISMATCH" };
  }
  return {
    ok: true,
    runtime: {
      ...selected.runtime,
      decision: { ...selected.runtime.decision, router: decision },
      routerDecision: decision,
      controlPlaneLineage: input.controlPlaneLineage,
    },
  };
}

/** Request-facing seam. With no authenticated adaptive plan, fixed control remains exact. */
export function resolveProductionRetrievalRuntime(
  workspaceKey: string,
  options: {
    requestId: string;
    adaptive?: Omit<AdaptiveRetrievalRuntimeInput, "requestId">;
    env?: RetrievalRuntimeEnv | null;
    registry?: unknown;
    now?: Date;
  },
): ProductionRetrievalRuntimeResolution {
  if (!options.adaptive) {
    return {
      ok: true,
      runtime: selectProductionRetrievalRuntime(workspaceKey, options),
    };
  }
  return selectAdaptiveProductionRetrievalRuntime(workspaceKey, {
    requestId: options.requestId,
    ...options.adaptive,
  }, options.now);
}

/**
 * Resolve an authenticated per-request plan. Adaptive routing remains off unless deployment
 * supplies complete control metadata and the service-role control plane returns a digest-bound
 * current policy. A missing index skips adaptive admission and leaves legacy control behavior.
 */
export async function resolveConfiguredProductionRetrievalRuntime(input: {
  workspaceKey: string;
  collectionId: string;
  endpoint: "ask" | "search";
  query: string;
  indexStatus: "missing" | "compiled" | "failed";
  env?: Readonly<Record<string, string | undefined>>;
  registry?: unknown;
  now?: Date;
}): Promise<ProductionRetrievalRuntimeResolution> {
  const envSource = input.env ?? process.env;
  const now = input.now ?? new Date();
  const runtimeEnv = readRetrievalRuntimeEnv(envSource);
  const fixed = selectProductionRetrievalRuntime(input.workspaceKey, {
    env: runtimeEnv,
    registry: input.registry,
    now,
  });
  const requestId = retrievalRoutingRequestId(input.collectionId, input.query);
  const embedderIdentity = fixed.embedder?.identity();
  const endpointId = fixed.embedder?.endpointId?.();
  if (input.indexStatus !== "compiled" || !embedderIdentity || !endpointId) {
    return { ok: true, runtime: fixed };
  }

  let profileIdentity;
  try { profileIdentity = contentAddressedRetrievalProfileIdentity(fixed.profile); }
  catch { return { ok: false, code: "CONTROL_INTEGRITY_MISMATCH" }; }
  const candidateSet = buildAdaptiveRouterCandidateSet({
    fixed, profileIdentity, embedderIdentity, endpointId, env: envSource,
  });
  if (!candidateSet) return { ok: true, runtime: fixed };
  const { control, candidates } = candidateSet;
  const loaded = await loadAdaptiveRouterPlan({
    scope: { workspaceKey: input.workspaceKey, collectionId: input.collectionId,
      endpoint: input.endpoint, retrievalProfileDigest: profileIdentity.digest },
    requestId, control, candidates, now,
  }, envSource);
  if (!loaded.ok) return loaded;
  if (!loaded.adaptive) return { ok: true, runtime: fixed };
  return resolveProductionRetrievalRuntime(input.workspaceKey, {
    requestId, adaptive: loaded.adaptive, env: runtimeEnv, registry: input.registry, now,
  });
}
