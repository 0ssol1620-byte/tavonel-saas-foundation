import { createHash } from "node:crypto";

import { evaluateArenaReceipt, strictInstant, type ArenaRefusal } from "./arena-receipt-gate";
import { CANDIDATE_POLICIES } from "./router-candidate-policies";

/*
  Activation gate for the PAGE router (ADR-012 section 5, ladder compatibility contract -> shadow -> benchmark -> canary ->
  rollout -> deprecate; WO-RTR-FND-2). DEFAULT: REFUSES. Authority today: zero; nothing imports this module (a test pins it),
  so the page decision stays the OCR worker's own rule until a caller is wired in, in a later ladder step.

  Not lib/router-activation-gate.ts: that one is an operator preflight for the retrieval-runtime rollout head and is
  deliberately off the request path. This one decides, per request, whether the candidate path may run for a workspace.

  A page may take the candidate path only when ALL of these hold at the time of the request:
    1. a sealed contract (digest the deployment expects) names a known candidate policy and a cohort of workspace keys;
    2. a recorded canary receipt: status passed, not expired, naming the same policy and the same cohort;
    3. a benchmark receipt from the Arena, same-condition, pinned by exact model id, revision, input mode, prompt, schema and
       price snapshot (a floating revision such as "latest" is not a pin) and completed before the canary; AND (WO-RTR-17) the
       arena-receipt.v1 receipt itself, named by id and digest in the contract and supplied beside it with the two arm receipts it
       binds: lib/arena-receipt-gate.ts validates it against the pinned schema, recomputes its digest, eligibility and rates from
       counts, and refuses a stratum it did not measure. Every known policy is a candidate (the incumbent is not a policy here), so
       none is exempt. The receipt's own decision.activation_eligible is a claim and is never read to allow anything;
    4. a stated auto-rollback bound (window, minimum sample, semantic-failure increase, cost ratio);
    5. the kill switch, read NOW (every call), says the router may run: TAVONEL_PAGE_ROUTER_KILL must be exactly "0" -- unset,
       "1", "true" or anything else is killed, so a forgotten or mistyped value fails closed;
    6. the rollback predicate has not tripped (the signal reader, also read now); a reader that throws or answers
       something else is a refusal, never a pass;
    7. the workspace is in the cohort.
  Anything else routes the incumbent. The candidate runs for the cohort only, and any error, timeout or throw of the
  candidate falls back to the incumbent. This runs no second reader to compare with a first (register entry
  tech_ibm_sequential_inference stays DESIGN_AROUND): it picks ONE path per page and the incumbent is the safe default.

  Never routes on a scalar blind quality score; the rollback predicate compares semantic-failure RATES and cost, each with its
  denominator, operational failures apart. INTERNAL ONLY: no public DTO, route or client bundle carries a reason, a cohort,
  a receipt, a bound or a policy id.
*/

export const PAGE_ROUTER_ACTIVATION_SCHEMA = "tavonel.page_router_activation.v1" as const;

type Env = Readonly<Record<string, string | undefined>>;

const COHORT_KEY = /^pilot-[A-Za-z0-9]{1,16}$/;
const ID = /^[A-Za-z0-9._:-]{1,200}$/;
/** A model id may be a path ("vendor/model"). */
const PIN_NAME = /^[A-Za-z0-9._:/@+-]{1,200}$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const FLOATING_PIN = /^(latest|main|master|head|default|stable)$/i;
const MAX_COHORT = 20;

export type PageRouterBenchmarkReceipt = {
  receiptId: string;
  /** The Arena run this receipt belongs to; same-condition means every candidate saw the same pages, prompt and schema. */
  arenaRunId: string;
  artifactSha256: string;
  sameCondition: true;
  completedAt: string;
  pin: { modelId: string; modelRevision: string; inputMode: string; promptSha256: string; schemaSha256: string; priceSnapshotSha256: string };
};

export type PageRouterCanaryReceipt = {
  receiptId: string;
  artifactSha256: string;
  status: "passed" | "failed";
  policyId: string;
  cohort: string[];
  completedAt: string;
  expiresAt: string;
};

/** Over `windowMinutes`, with at least `minPages` candidate pages: the candidate's semantic-failure rate may exceed the incumbent's by at most `maxSemanticFailureIncrease`, and its cost per page may be at most `maxCostRatio` times the incumbent's. */
export type PageRouterRollbackBound = {
  windowMinutes: number;
  minPages: number;
  maxSemanticFailureIncrease: number;
  maxCostRatio: number;
};

export type PageRouterContractPayload = {
  schemaVersion: typeof PAGE_ROUTER_ACTIVATION_SCHEMA;
  activationId: string;
  policyId: string;
  cohort: string[];
  benchmark: PageRouterBenchmarkReceipt;
  /** WO-RTR-17: the arena-receipt.v1 benchmark receipt (id and digest), the candidate and incumbent arm receipts it binds, and the ONE stratum measured. */
  arenaBenchmarkReceiptId: string;
  arenaBenchmarkReceiptDigest: string;
  arenaCandidateArmReceiptId: string;
  arenaIncumbentArmReceiptId: string;
  arenaStratum: string;
  canary: PageRouterCanaryReceipt;
  rollback: PageRouterRollbackBound;
};
export type PageRouterContract = PageRouterContractPayload & { contractSha256: string };

export type PageRouterRefusal =
  | "CONTRACT_NOT_CONFIGURED"
  | "CONTRACT_MALFORMED"
  | "CONTRACT_DIGEST_MISMATCH"
  | "POLICY_UNKNOWN"
  | "COHORT_INVALID"
  | "CANARY_RECEIPT_MISSING"
  | "CANARY_RECEIPT_FAILED"
  | "CANARY_RECEIPT_EXPIRED"
  | "CANARY_COHORT_MISMATCH"
  | "BENCHMARK_RECEIPT_MISSING"
  | "BENCHMARK_PIN_INCOMPLETE"
  | "BENCHMARK_NOT_SAME_CONDITION"
  | "ARENA_BINDING_MISMATCH"
  | ArenaRefusal
  | "LADDER_ORDER_INVALID"
  | "ROLLBACK_BOUND_INVALID"
  | "KILL_SWITCH_ON"
  | "SIGNALS_UNAVAILABLE"
  | "ROLLED_BACK"
  | "WORKSPACE_NOT_IN_COHORT";

export type PageRouterDecision =
  | { active: true; reason: "ACTIVE"; activationId: string; policyId: string }
  | { active: false; reason: PageRouterRefusal; activationId: string | null; policyId: string | null };

/** The live switches, read at request time. `rolledBack` is set by whoever runs the rollback predicate (evaluatePageRouterRollback). */
export type PageRouterSignals = { killSwitch: boolean; rolledBack: boolean };
export type PageRouterSignalReader = () => Promise<PageRouterSignals> | PageRouterSignals;

/** Default reader: the kill switch is the env var read NOW. Only the exact value "0" lets the router run. */
export const envSignals = (env: Env = process.env): PageRouterSignalReader => () => ({
  killSwitch: env.TAVONEL_PAGE_ROUTER_KILL !== "0",
  rolledBack: env.TAVONEL_PAGE_ROUTER_ROLLED_BACK === "1",
});

const isObj = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
// Strict (a real UTC calendar instant): Date.parse is lenient, and a NaN would make an ordering comparison silently false.
const instant = (value: unknown): value is string => strictInstant(value) !== null;
const idText = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObj(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

/** The digest the deployment expects, over the whole payload (the digest field itself excluded). */
export function hashPageRouterContract(payload: PageRouterContractPayload): string {
  return `sha256:${createHash("sha256").update(canonical(payload), "utf8").digest("hex")}`;
}

const refused = (reason: PageRouterRefusal, contract?: { activationId?: unknown; policyId?: unknown }): PageRouterDecision => ({
  active: false,
  reason,
  activationId: typeof contract?.activationId === "string" ? contract.activationId : null,
  policyId: typeof contract?.policyId === "string" ? contract.policyId : null,
});

function validCohort(value: unknown): value is string[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= MAX_COHORT && value.every((key) => typeof key === "string" && COHORT_KEY.test(key))
    && new Set(value).size === value.length;
}

function validBound(value: unknown): value is PageRouterRollbackBound {
  return isObj(value) && finite(value.windowMinutes) && value.windowMinutes >= 1 && value.windowMinutes <= 10_080
    && Number.isInteger(value.minPages) && (value.minPages as number) >= 1
    && finite(value.maxSemanticFailureIncrease) && value.maxSemanticFailureIncrease >= 0 && value.maxSemanticFailureIncrease <= 1
    && finite(value.maxCostRatio) && value.maxCostRatio >= 1;
}

function pinComplete(pin: unknown): boolean {
  if (!isObj(pin)) return false;
  const named = ["modelId", "modelRevision", "inputMode"].every((key) => typeof pin[key] === "string" && PIN_NAME.test(pin[key] as string) && !FLOATING_PIN.test(pin[key] as string));
  return named && ["promptSha256", "schemaSha256", "priceSnapshotSha256"].every((key) => typeof pin[key] === "string" && SHA256.test(pin[key] as string));
}

/**
 * The contract half: every check that does not depend on the request. Pure. Order is the ladder's: contract, canary
 * receipt, benchmark receipt, rollback bound. `expected` is what the deployment was configured to trust.
 */
export function evaluatePageRouterContract(value: unknown, expected: { contractSha256: string | undefined }, now: Date, arenaEvidence?: unknown): PageRouterDecision {
  if (value === null || value === undefined || value === "") return refused("CONTRACT_NOT_CONFIGURED");
  if (!isObj(value) || value.schemaVersion !== PAGE_ROUTER_ACTIVATION_SCHEMA || !idText(value.activationId) || !idText(value.policyId)
      || typeof value.contractSha256 !== "string" || !SHA256.test(value.contractSha256) || !Number.isFinite(now.getTime())) {
    return refused("CONTRACT_MALFORMED", isObj(value) ? value : undefined);
  }
  const { contractSha256, ...payload } = value;
  if (typeof expected.contractSha256 !== "string" || expected.contractSha256 !== contractSha256
      || hashPageRouterContract(payload as unknown as PageRouterContractPayload) !== contractSha256) {
    return refused("CONTRACT_DIGEST_MISMATCH", value);
  }
  if (!CANDIDATE_POLICIES.some((policy) => policy.id === value.policyId)) return refused("POLICY_UNKNOWN", value);
  if (!validCohort(value.cohort)) return refused("COHORT_INVALID", value);

  const canary = value.canary;
  if (!isObj(canary) || !idText(canary.receiptId) || typeof canary.artifactSha256 !== "string" || !SHA256.test(canary.artifactSha256)
      || !instant(canary.completedAt) || !instant(canary.expiresAt)) return refused("CANARY_RECEIPT_MISSING", value);
  if (canary.status !== "passed") return refused("CANARY_RECEIPT_FAILED", value);
  if (Date.parse(canary.expiresAt) <= now.getTime()) return refused("CANARY_RECEIPT_EXPIRED", value);
  if (canary.policyId !== value.policyId || !validCohort(canary.cohort)
      || canonical([...canary.cohort].sort()) !== canonical([...value.cohort].sort())) return refused("CANARY_COHORT_MISMATCH", value);

  const benchmark = value.benchmark;
  if (!isObj(benchmark) || !idText(benchmark.receiptId) || !idText(benchmark.arenaRunId)
      || typeof benchmark.artifactSha256 !== "string" || !SHA256.test(benchmark.artifactSha256) || !instant(benchmark.completedAt)) {
    return refused("BENCHMARK_RECEIPT_MISSING", value);
  }
  if (benchmark.sameCondition !== true) return refused("BENCHMARK_NOT_SAME_CONDITION", value);
  if (!pinComplete(benchmark.pin)) return refused("BENCHMARK_PIN_INCOMPLETE", value);
  // The ladder runs benchmark before canary, and neither receipt can come from the future.
  if (Date.parse(benchmark.completedAt) > Date.parse(canary.completedAt) || Date.parse(canary.completedAt) > now.getTime()) {
    return refused("LADDER_ORDER_INVALID", value);
  }
  if (!validBound(value.rollback)) return refused("ROLLBACK_BOUND_INVALID", value);

  // WO-RTR-17: the Arena receipt itself. Last, so every earlier refusal keeps its reason; absent evidence is a refusal, never a pass.
  const arena = evaluateArenaReceipt({
    benchmarkReceiptId: value.arenaBenchmarkReceiptId, benchmarkReceiptDigest: value.arenaBenchmarkReceiptDigest,
    candidateArmReceiptId: value.arenaCandidateArmReceiptId, incumbentArmReceiptId: value.arenaIncumbentArmReceiptId, stratum: value.arenaStratum,
  }, arenaEvidence);
  if (!arena.ok) return refused(arena.code, value);
  // The summary receipt above must be this receipt's summary, not another run's: same id, same digest, same run, same candidate pin.
  const pin = benchmark.pin as Record<string, unknown>;
  if (benchmark.receiptId !== value.arenaBenchmarkReceiptId || benchmark.artifactSha256 !== value.arenaBenchmarkReceiptDigest
      || benchmark.arenaRunId !== arena.benchmarkId || Object.entries(arena.candidatePin).some(([key, pinned]) => pin[key] !== pinned)) {
    return refused("ARENA_BINDING_MISMATCH", value);
  }
  // Written so that an unreadable instant fails (NaN <= x is false): the order must be PROVEN, not merely not contradicted.
  const arenaAt = strictInstant(arena.createdAt);
  const canaryAt = strictInstant(canary.completedAt);
  if (arenaAt === null || canaryAt === null || !(arenaAt <= canaryAt)) return refused("LADDER_ORDER_INVALID", value);
  return { active: true, reason: "ACTIVE", activationId: value.activationId, policyId: value.policyId };
}

/**
 * The per-request decision: the contract, then the live signals, then the cohort. Never throws; an unreadable signal is a
 * refusal. The signal reader is called on EVERY call, so a flipped kill switch takes effect on the next request.
 */
export async function decidePageRouterActivation(input: {
  contract: unknown;
  expectedContractSha256: string | undefined;
  workspaceKey: string;
  now: Date;
  readSignals?: PageRouterSignalReader;
  /** The arena-receipt.v1 benchmark receipt and its arm receipts, as stored (WO-RTR-17). Absent = refused. */
  arenaEvidence?: unknown;
}): Promise<PageRouterDecision> {
  try {
    const decision = evaluatePageRouterContract(input.contract, { contractSha256: input.expectedContractSha256 }, input.now, input.arenaEvidence);
    if (!decision.active) return decision;
    let signals: PageRouterSignals;
    try {
      signals = await (input.readSignals ?? envSignals())();
    } catch {
      return { ...refusedOf(decision), reason: "SIGNALS_UNAVAILABLE" };
    }
    if (!isObj(signals) || typeof signals.killSwitch !== "boolean" || typeof signals.rolledBack !== "boolean") {
      return { ...refusedOf(decision), reason: "SIGNALS_UNAVAILABLE" };
    }
    if (signals.killSwitch) return { ...refusedOf(decision), reason: "KILL_SWITCH_ON" };
    if (signals.rolledBack) return { ...refusedOf(decision), reason: "ROLLED_BACK" };
    const cohort = (input.contract as PageRouterContractPayload).cohort;
    if (!cohort.includes(input.workspaceKey)) return { ...refusedOf(decision), reason: "WORKSPACE_NOT_IN_COHORT" };
    return decision;
  } catch {
    return refused("CONTRACT_MALFORMED");
  }
}

const refusedOf = (decision: PageRouterDecision & { active: true }) => ({ active: false as const, activationId: decision.activationId, policyId: decision.policyId });

/** One side of the window. Operational failures (a worker or transport fault) are counted apart and never enter the semantic rate. */
export type PageRouterWindowSide = { pages: number; semanticFailures: number; operationalFailures: number; costUsd: number | null };
export type PageRouterWindowStats = { windowMinutes: number; candidate: PageRouterWindowSide; incumbent: PageRouterWindowSide };

export type PageRouterRollbackVerdict =
  | { rollback: true; reason: "SEMANTIC_FAILURE_INCREASE" | "COST_REGRESSION" | "COST_UNMEASURED" | "WINDOW_MISMATCH" | "STATS_INVALID" }
  | { rollback: false; reason: "INSUFFICIENT_SAMPLE" | "WITHIN_BOUND" };

const side = (value: PageRouterWindowSide) => isObj(value) && Number.isSafeInteger(value.pages) && value.pages >= 0
  && Number.isSafeInteger(value.semanticFailures) && value.semanticFailures >= 0 && value.semanticFailures <= value.pages
  && Number.isSafeInteger(value.operationalFailures) && value.operationalFailures >= 0 && value.operationalFailures <= value.pages
  && (value.costUsd === null || (finite(value.costUsd) && value.costUsd >= 0));

/**
 * The auto-rollback predicate. Pure. Run it over the stated window; on `rollback: true` the operator (or the job that runs it)
 * sets TAVONEL_PAGE_ROUTER_ROLLED_BACK or the kill switch, and the next request routes the incumbent. Fail closed: a window
 * that is not the stated one, stats that do not add up, and a cost that is not measured on both sides all roll back.
 * A sample below minPages is not a verdict: it neither rolls back nor licenses a wider cohort.
 */
export function evaluatePageRouterRollback(bound: PageRouterRollbackBound, stats: PageRouterWindowStats): PageRouterRollbackVerdict {
  if (!validBound(bound) || !isObj(stats) || !side(stats.candidate) || !side(stats.incumbent)) return { rollback: true, reason: "STATS_INVALID" };
  if (stats.windowMinutes !== bound.windowMinutes) return { rollback: true, reason: "WINDOW_MISMATCH" };
  const { candidate, incumbent } = stats;
  if (candidate.pages < bound.minPages) return { rollback: false, reason: "INSUFFICIENT_SAMPLE" };
  // The incumbent's own rate needs pages too; with none there is nothing to compare against.
  if (incumbent.pages === 0) return { rollback: true, reason: "STATS_INVALID" };
  if (candidate.semanticFailures / candidate.pages - incumbent.semanticFailures / incumbent.pages > bound.maxSemanticFailureIncrease) {
    return { rollback: true, reason: "SEMANTIC_FAILURE_INCREASE" };
  }
  if (candidate.costUsd === null || incumbent.costUsd === null) return { rollback: true, reason: "COST_UNMEASURED" };
  // Cost per page. A free incumbent (0) admits only a free candidate.
  const candidatePerPage = candidate.costUsd / candidate.pages;
  const incumbentPerPage = incumbent.costUsd / incumbent.pages;
  if (candidatePerPage > incumbentPerPage * bound.maxCostRatio) return { rollback: true, reason: "COST_REGRESSION" };
  return { rollback: false, reason: "WITHIN_BOUND" };
}

export type PageRoutePath = "incumbent" | "candidate" | "incumbent_after_candidate_error";
export type PageRouteEvent = { path: PageRoutePath; reason: PageRouterRefusal | "ACTIVE" | "CANDIDATE_ERROR" | "CANDIDATE_TIMEOUT" | "CANDIDATE_OUTPUT_INVALID" };

/**
 * The canary execution path for ONE page: the candidate only for a cohort workspace with an active decision, otherwise the
 * incumbent. Any error or timeout of the candidate falls back to the incumbent; the incumbent's own failure is the caller's
 * to handle as today. `record` is telemetry: its failure never changes the route.
 */
export async function routePageThroughCanary<T>(input: {
  contract: unknown;
  expectedContractSha256: string | undefined;
  workspaceKey: string;
  now: Date;
  readSignals?: PageRouterSignalReader;
  arenaEvidence?: unknown;
  incumbent: () => Promise<T>;
  candidate: () => Promise<T>;
  /** The candidate's bound. Past it the page is routed to the incumbent. */
  candidateTimeoutMs?: number;
  record?: (event: PageRouteEvent) => void;
}): Promise<{ value: T; event: PageRouteEvent }> {
  const emit = (event: PageRouteEvent) => {
    try {
      input.record?.(event);
    } catch { /* telemetry never changes a route */ }
    return event;
  };
  const decision = await decidePageRouterActivation(input);
  if (!decision.active) return { value: await input.incumbent(), event: emit({ path: "incumbent", reason: decision.reason }) };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutMs = input.candidateTimeoutMs ?? 30_000;
    const candidate = Promise.resolve().then(input.candidate);
    candidate.catch(() => undefined);
    const value = await Promise.race([candidate, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("CANDIDATE_TIMEOUT")), timeoutMs);
    })]);
    return { value, event: emit({ path: "candidate", reason: "ACTIVE" }) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const reason = message === "CANDIDATE_TIMEOUT" || message === "CANDIDATE_OUTPUT_INVALID" ? message : "CANDIDATE_ERROR";
    return { value: await input.incumbent(), event: emit({ path: "incumbent_after_candidate_error", reason }) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * The canary path with the candidate's OUTPUT checked before it is used: `validate` must return exactly true for the candidate's
 * result (a schema check, e.g. regions well-formed for the page). A validator that returns anything else, or throws, or a result
 * that is not valid, is treated as a candidate failure and the incumbent's answer is returned. A malformed candidate output is
 * therefore never served. Use this, not routePageThroughCanary, from any caller.
 */
export function routePageThroughValidatedCanary<T>(input: Parameters<typeof routePageThroughCanary<T>>[0] & {
  validate: (value: T) => boolean;
}): Promise<{ value: T; event: PageRouteEvent }> {
  const { validate, candidate, ...rest } = input;
  return routePageThroughCanary<T>({
    ...rest,
    candidate: async () => {
      const value = await candidate();
      let valid = false;
      try {
        valid = validate(value) === true;
      } catch { /* a throwing validator is an invalid output */ }
      if (!valid) throw new Error("CANDIDATE_OUTPUT_INVALID");
      return value;
    },
  });
}
