import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { buildArena, H } from "./arena-receipt-fixtures";
import { CANDIDATE_POLICIES } from "./router-candidate-policies";
import {
  decidePageRouterActivation,
  envSignals,
  evaluatePageRouterContract,
  evaluatePageRouterRollback,
  hashPageRouterContract,
  PAGE_ROUTER_ACTIVATION_SCHEMA,
  routePageThroughCanary,
  routePageThroughValidatedCanary,
  type PageRouterContractPayload,
  type PageRouterRollbackBound,
  type PageRouterWindowStats,
} from "./page-router-activation-gate";

/*
  WO-RTR-FND-2: the page-router activation gate. DEFAULT: it refuses. What it proves: no contract, no canary receipt, an
  expired or failed receipt, a receipt for another cohort or policy, a benchmark without an exact pin, a floating revision,
  a wrong ladder order, a tampered or unexpected digest, the kill switch (read on every call, anything but "0" kills), a
  rollback flag, an unreadable signal and a workspace outside the cohort each refuse; the canary path routes only the
  cohort, always falls back to the incumbent on a candidate error or timeout, and never calls the candidate when refused.
*/

const NOW = new Date("2026-11-30T12:00:00.000Z");
const COHORT = ["pilot-alpha", "pilot-beta"];
/** WO-RTR-17: FIXTURE Arena receipts (no real one exists before RTR-14). The contract below names this benchmark receipt and its two arms. */
const ARENA = buildArena();
const arenaFields = (built = ARENA) => ({
  arenaBenchmarkReceiptId: built.binding.benchmarkReceiptId, arenaBenchmarkReceiptDigest: built.binding.benchmarkReceiptDigest,
  arenaCandidateArmReceiptId: built.binding.candidateArmReceiptId, arenaIncumbentArmReceiptId: built.binding.incumbentArmReceiptId, arenaStratum: built.binding.stratum,
});
const BOUND: PageRouterRollbackBound = { windowMinutes: 60, minPages: 50, maxSemanticFailureIncrease: 0.01, maxCostRatio: 1.2 };

function payload(over: Partial<PageRouterContractPayload> = {}): PageRouterContractPayload {
  return {
    schemaVersion: PAGE_ROUTER_ACTIVATION_SCHEMA,
    activationId: "act-001",
    policyId: "pre_raster_all_v1",
    cohort: [...COHORT],
    benchmark: {
      receiptId: ARENA.binding.benchmarkReceiptId, arenaRunId: "bench-fixture-h2", artifactSha256: ARENA.binding.benchmarkReceiptDigest, sameCondition: true,
      completedAt: "2026-11-28T00:00:00.000Z",
      pin: { modelId: "vendor/model-x", modelRevision: "2026-11-01", inputMode: "page_image_png", promptSha256: H("2"),
        schemaSha256: H("3"), priceSnapshotSha256: H("4") },
    },
    ...arenaFields(),
    canary: {
      receiptId: "canary-receipt-001", artifactSha256: `sha256:${"5".repeat(64)}`, status: "passed", policyId: "pre_raster_all_v1",
      cohort: [...COHORT], completedAt: "2026-11-29T00:00:00.000Z", expiresAt: "2026-12-06T00:00:00.000Z",
    },
    rollback: { ...BOUND },
    ...over,
  };
}
const seal = (p: PageRouterContractPayload) => ({ ...p, contractSha256: hashPageRouterContract(p) });
/** A sealed contract and the digest the deployment expects for it. */
function sealed(over: Partial<PageRouterContractPayload> = {}) {
  const contract = seal(payload(over));
  return { contract, expected: contract.contractSha256 };
}
const alive = () => ({ killSwitch: false, rolledBack: false });
const decide = (contract: unknown, expected: string | undefined, over: Record<string, unknown> = {}) =>
  decidePageRouterActivation({ contract, expectedContractSha256: expected, workspaceKey: "pilot-alpha", now: NOW, readSignals: alive, arenaEvidence: ARENA.evidence, ...over });

describe("the gate refuses by default", () => {
  it("with no contract, and with the env defaults", async () => {
    for (const value of [undefined, null, ""]) expect(await decide(value, undefined)).toMatchObject({ active: false, reason: "CONTRACT_NOT_CONFIGURED" });
    const { contract, expected } = sealed();
    // The default signal reader is the env: unset kill switch is a killed router.
    expect(await decidePageRouterActivation({ contract, expectedContractSha256: expected, workspaceKey: "pilot-alpha", now: NOW,
      readSignals: envSignals({}), arenaEvidence: ARENA.evidence })).toMatchObject({ active: false, reason: "KILL_SWITCH_ON" });
  });

  it("activates only with a complete sealed contract, a live router and a cohort workspace", async () => {
    const { contract, expected } = sealed();
    expect(await decide(contract, expected)).toEqual({ active: true, reason: "ACTIVE", activationId: "act-001", policyId: "pre_raster_all_v1" });
  });

  it("refuses with no canary receipt, a failed one or an expired one", async () => {
    const noReceipt = seal({ ...payload(), canary: undefined } as unknown as PageRouterContractPayload);
    expect(await decide(noReceipt, noReceipt.contractSha256)).toMatchObject({ active: false, reason: "CANARY_RECEIPT_MISSING" });
    const failed = sealed({ canary: { ...payload().canary, status: "failed" } });
    expect(await decide(failed.contract, failed.expected)).toMatchObject({ reason: "CANARY_RECEIPT_FAILED" });
    const expired = sealed({ canary: { ...payload().canary, expiresAt: "2026-11-30T12:00:00.000Z" } });
    expect(await decide(expired.contract, expired.expected)).toMatchObject({ reason: "CANARY_RECEIPT_EXPIRED" });
  });

  it("refuses a canary receipt for another cohort or another policy", async () => {
    const otherCohort = sealed({ canary: { ...payload().canary, cohort: ["pilot-alpha"] } });
    expect(await decide(otherCohort.contract, otherCohort.expected)).toMatchObject({ reason: "CANARY_COHORT_MISMATCH" });
    const otherPolicy = sealed({ canary: { ...payload().canary, policyId: "pre_text_layer_gate_v1" } });
    expect(await decide(otherPolicy.contract, otherPolicy.expected)).toMatchObject({ reason: "CANARY_COHORT_MISMATCH" });
  });

  it("refuses a benchmark receipt that is missing, not same-condition, or not pinned exactly", async () => {
    const missing = seal({ ...payload(), benchmark: undefined } as unknown as PageRouterContractPayload);
    expect(await decide(missing, missing.contractSha256)).toMatchObject({ reason: "BENCHMARK_RECEIPT_MISSING" });
    const notSame = sealed({ benchmark: { ...payload().benchmark, sameCondition: false as unknown as true } });
    expect(await decide(notSame.contract, notSame.expected)).toMatchObject({ reason: "BENCHMARK_NOT_SAME_CONDITION" });
    for (const pin of [{ modelRevision: "latest" }, { modelRevision: "" }, { modelId: "Main" }, { promptSha256: "abc" }, { priceSnapshotSha256: undefined }, { inputMode: undefined }]) {
      const loose = sealed({ benchmark: { ...payload().benchmark, pin: { ...payload().benchmark.pin, ...pin } as never } });
      expect(await decide(loose.contract, loose.expected), JSON.stringify(pin)).toMatchObject({ reason: "BENCHMARK_PIN_INCOMPLETE" });
    }
  });

  it("refuses a benchmark that completed after the canary, and a canary from the future", async () => {
    const late = sealed({ benchmark: { ...payload().benchmark, completedAt: "2026-11-29T01:00:00.000Z" } });
    expect(await decide(late.contract, late.expected)).toMatchObject({ reason: "LADDER_ORDER_INVALID" });
    const future = sealed({ canary: { ...payload().canary, completedAt: "2026-11-30T13:00:00.000Z" } });
    expect(await decide(future.contract, future.expected)).toMatchObject({ reason: "LADDER_ORDER_INVALID" });
  });

  it("refuses a tampered contract, an unexpected digest, an unknown policy, a bad cohort and a bad bound", async () => {
    const { contract, expected } = sealed();
    expect(await decide({ ...contract, activationId: "act-002" }, expected)).toMatchObject({ reason: "CONTRACT_DIGEST_MISMATCH" });
    expect(await decide(contract, `sha256:${"9".repeat(64)}`)).toMatchObject({ reason: "CONTRACT_DIGEST_MISMATCH" });
    expect(await decide(contract, undefined)).toMatchObject({ reason: "CONTRACT_DIGEST_MISMATCH" });
    expect(await decide({ nope: 1 }, expected)).toMatchObject({ reason: "CONTRACT_MALFORMED" });
    const unknown = sealed({ policyId: "made_up_policy" });
    expect(await decide(unknown.contract, unknown.expected)).toMatchObject({ reason: "POLICY_UNKNOWN" });
    for (const cohort of [[], ["*"], ["pilot-alpha", "pilot-alpha"], ["someone"], Array.from({ length: 21 }, (_, i) => `pilot-w${i}`)]) {
      const bad = sealed({ cohort });
      expect(await decide(bad.contract, bad.expected), JSON.stringify(cohort)).toMatchObject({ reason: "COHORT_INVALID" });
    }
    for (const rollback of [{ ...BOUND, windowMinutes: 0 }, { ...BOUND, minPages: 0 }, { ...BOUND, maxCostRatio: 0.5 }, { ...BOUND, maxSemanticFailureIncrease: 2 },
      { ...BOUND, minPages: 1.5 }, {} as PageRouterRollbackBound]) {
      const bad = sealed({ rollback });
      expect(await decide(bad.contract, bad.expected), JSON.stringify(rollback)).toMatchObject({ reason: "ROLLBACK_BOUND_INVALID" });
    }
  });

  it("the kill switch is read on every call, and only the exact value 0 lets the router run", async () => {
    const { contract, expected } = sealed();
    const env: Record<string, string | undefined> = { TAVONEL_PAGE_ROUTER_KILL: "0" };
    const readSignals = envSignals(env);
    expect(await decide(contract, expected, { readSignals })).toMatchObject({ active: true });
    env.TAVONEL_PAGE_ROUTER_KILL = "1";
    expect(await decide(contract, expected, { readSignals })).toMatchObject({ active: false, reason: "KILL_SWITCH_ON" });
    for (const value of [undefined, "", "false", "no", "off", "true"]) {
      env.TAVONEL_PAGE_ROUTER_KILL = value;
      expect(await decide(contract, expected, { readSignals }), String(value)).toMatchObject({ reason: "KILL_SWITCH_ON" });
    }
    env.TAVONEL_PAGE_ROUTER_KILL = "0";
    env.TAVONEL_PAGE_ROUTER_ROLLED_BACK = "1";
    expect(await decide(contract, expected, { readSignals })).toMatchObject({ reason: "ROLLED_BACK" });
  });

  it("an unreadable or malformed signal is a refusal, never a pass", async () => {
    const { contract, expected } = sealed();
    expect(await decide(contract, expected, { readSignals: () => { throw new Error("db down"); } })).toMatchObject({ reason: "SIGNALS_UNAVAILABLE" });
    expect(await decide(contract, expected, { readSignals: async () => Promise.reject(new Error("x")) })).toMatchObject({ reason: "SIGNALS_UNAVAILABLE" });
    expect(await decide(contract, expected, { readSignals: () => ({ killSwitch: "no" }) })).toMatchObject({ reason: "SIGNALS_UNAVAILABLE" });
  });

  it("a workspace outside the cohort is refused, and the contract half is pure", async () => {
    const { contract, expected } = sealed();
    expect(await decide(contract, expected, { workspaceKey: "pilot-gamma" })).toMatchObject({ active: false, reason: "WORKSPACE_NOT_IN_COHORT" });
    expect(evaluatePageRouterContract(contract, { contractSha256: expected }, NOW, ARENA.evidence)).toMatchObject({ active: true });
  });
});

describe("the canary execution path", () => {
  const base = () => {
    const { contract, expected } = sealed();
    return { contract, expectedContractSha256: expected, workspaceKey: "pilot-alpha", now: NOW, readSignals: alive, arenaEvidence: ARENA.evidence };
  };

  it("routes the candidate for an active cohort workspace", async () => {
    const incumbent = vi.fn(async () => "incumbent");
    const result = await routePageThroughCanary({ ...base(), incumbent, candidate: async () => "candidate" });
    expect(result).toEqual({ value: "candidate", event: { path: "candidate", reason: "ACTIVE" } });
    expect(incumbent).not.toHaveBeenCalled();
  });

  it("routes the incumbent, and never starts the candidate, whenever the gate refuses", async () => {
    for (const [name, over] of [
      ["outside cohort", { workspaceKey: "pilot-gamma" }],
      ["kill switch", { readSignals: () => ({ killSwitch: true, rolledBack: false }) }],
      ["no contract", { contract: undefined }],
      ["expired", { now: new Date("2026-12-07T00:00:00.000Z") }],
    ] as const) {
      const candidate = vi.fn(async () => "candidate");
      const result = await routePageThroughCanary({ ...base(), ...over, incumbent: async () => "incumbent", candidate });
      expect(result.value, name).toBe("incumbent");
      expect(result.event.path, name).toBe("incumbent");
      expect(candidate, name).not.toHaveBeenCalled();
    }
  });

  it("falls back to the incumbent on any candidate error, synchronous or not, and on timeout", async () => {
    const asyncError = await routePageThroughCanary({ ...base(), incumbent: async () => "incumbent", candidate: async () => { throw new Error("boom"); } });
    expect(asyncError).toEqual({ value: "incumbent", event: { path: "incumbent_after_candidate_error", reason: "CANDIDATE_ERROR" } });
    const syncError = await routePageThroughCanary({ ...base(), incumbent: async () => "incumbent", candidate: (() => { throw new Error("boom"); }) as () => Promise<string> });
    expect(syncError.value).toBe("incumbent");
    const timeout = await routePageThroughCanary({ ...base(), candidateTimeoutMs: 5, incumbent: async () => "incumbent",
      candidate: () => new Promise<string>(() => undefined) });
    expect(timeout).toEqual({ value: "incumbent", event: { path: "incumbent_after_candidate_error", reason: "CANDIDATE_TIMEOUT" } });
  });

  it("a failing telemetry hook never changes the route; the incumbent's own failure is the caller's", async () => {
    const result = await routePageThroughCanary({ ...base(), incumbent: async () => "incumbent", candidate: async () => "candidate",
      record: () => { throw new Error("log down"); } });
    expect(result.value).toBe("candidate");
    await expect(routePageThroughCanary({ ...base(), workspaceKey: "pilot-gamma", incumbent: async () => { throw new Error("incumbent failed"); },
      candidate: async () => "candidate" })).rejects.toThrow("incumbent failed");
  });
});

describe("the validated canary path: a malformed candidate output is never served", () => {
  const base = () => {
    const { contract, expected } = sealed();
    return { contract, expectedContractSha256: expected, workspaceKey: "pilot-alpha", now: NOW, readSignals: alive, arenaEvidence: ARENA.evidence };
  };
  const isRegions = (value: { regions?: unknown }) => Array.isArray(value.regions);

  it("serves a candidate output that passes the validator", async () => {
    const result = await routePageThroughValidatedCanary({ ...base(), incumbent: async () => ({ regions: [], from: "incumbent" }),
      candidate: async () => ({ regions: [], from: "candidate" }), validate: isRegions });
    expect(result).toMatchObject({ value: { from: "candidate" }, event: { path: "candidate", reason: "ACTIVE" } });
  });

  it("returns the incumbent when the output is invalid, the validator throws or returns a non-true value", async () => {
    for (const validate of [isRegions, () => { throw new Error("schema crashed"); }, (() => "yes") as unknown as (v: unknown) => boolean]) {
      const result = await routePageThroughValidatedCanary<{ regions?: unknown; from: string }>({ ...base(), incumbent: async () => ({ regions: [], from: "incumbent" }),
        candidate: async () => ({ regions: "not a list", from: "candidate" }), validate: validate as (v: { regions?: unknown; from: string }) => boolean });
      expect(result.value.from).toBe("incumbent");
      expect(result.event).toEqual({ path: "incumbent_after_candidate_error", reason: "CANDIDATE_OUTPUT_INVALID" });
    }
  });

  it("never runs the candidate or the validator when the gate refuses, and still falls back on a candidate throw", async () => {
    const candidate = vi.fn(async () => ({ regions: [] }));
    const validate = vi.fn(() => true);
    const refused = await routePageThroughValidatedCanary({ ...base(), workspaceKey: "pilot-gamma", incumbent: async () => ({ regions: [] }), candidate, validate });
    expect(refused.event).toEqual({ path: "incumbent", reason: "WORKSPACE_NOT_IN_COHORT" });
    expect(candidate).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
    const thrown = await routePageThroughValidatedCanary({ ...base(), incumbent: async () => ({ regions: [], from: "incumbent" }),
      candidate: async () => { throw new Error("boom"); }, validate: isRegions });
    expect(thrown.event.reason).toBe("CANDIDATE_ERROR");
  });
});

describe("the auto-rollback predicate", () => {
  const stats = (over: { candidate?: Partial<PageRouterWindowStats["candidate"]>; incumbent?: Partial<PageRouterWindowStats["incumbent"]>; windowMinutes?: number } = {}): PageRouterWindowStats => ({
    windowMinutes: over.windowMinutes ?? 60,
    candidate: { pages: 100, semanticFailures: 2, operationalFailures: 0, costUsd: 1, ...over.candidate },
    incumbent: { pages: 100, semanticFailures: 2, operationalFailures: 0, costUsd: 1, ...over.incumbent },
  });

  it.each([
    ["within the bound", stats(), false, "WITHIN_BOUND"],
    ["a sample below minPages is not a verdict", stats({ candidate: { pages: 49, semanticFailures: 49 } }), false, "INSUFFICIENT_SAMPLE"],
    ["semantic failure rate above the incumbent's by more than the bound", stats({ candidate: { semanticFailures: 4 } }), true, "SEMANTIC_FAILURE_INCREASE"],
    ["exactly at the bound is within it", stats({ candidate: { semanticFailures: 3 } }), false, "WITHIN_BOUND"],
    ["cost per page above the ratio", stats({ candidate: { costUsd: 1.3 } }), true, "COST_REGRESSION"],
    ["cost not measured on the candidate", stats({ candidate: { costUsd: null } }), true, "COST_UNMEASURED"],
    ["cost not measured on the incumbent", stats({ incumbent: { costUsd: null } }), true, "COST_UNMEASURED"],
    ["a window that is not the stated one", stats({ windowMinutes: 30 }), true, "WINDOW_MISMATCH"],
    ["stats that do not add up", stats({ candidate: { semanticFailures: 101 } }), true, "STATS_INVALID"],
    ["no incumbent pages to compare", stats({ incumbent: { pages: 0, semanticFailures: 0 } }), true, "STATS_INVALID"],
  ] as const)("%s", (_name, input, rollback, reason) => {
    expect(evaluatePageRouterRollback(BOUND, input)).toEqual({ rollback, reason });
  });

  it("operational failures never enter the semantic rate (they fall back to the incumbent, counted apart)", () => {
    expect(evaluatePageRouterRollback(BOUND, stats({ candidate: { operationalFailures: 60 } }))).toEqual({ rollback: false, reason: "WITHIN_BOUND" });
  });

  it("a free incumbent admits only a free candidate", () => {
    expect(evaluatePageRouterRollback(BOUND, stats({ candidate: { costUsd: 0 }, incumbent: { costUsd: 0 } })).rollback).toBe(false);
    expect(evaluatePageRouterRollback(BOUND, stats({ candidate: { costUsd: 0.01 }, incumbent: { costUsd: 0 } })).rollback).toBe(true);
  });
});

describe("the Arena receipt (WO-RTR-17): every candidate policy needs one, and the gate recomputes it", () => {
  const withArena = (built: ReturnType<typeof buildArena>, over: Partial<PageRouterContractPayload> = {}) => sealed({
    ...arenaFields(built),
    benchmark: { ...payload().benchmark, receiptId: built.binding.benchmarkReceiptId, artifactSha256: built.binding.benchmarkReceiptDigest },
    ...over,
  } as Partial<PageRouterContractPayload>);

  it("the fixture contract is active with its evidence, and refused without it (the default)", async () => {
    const { contract, expected } = sealed();
    expect(await decide(contract, expected)).toMatchObject({ active: true, reason: "ACTIVE" });
    for (const arenaEvidence of [undefined, null, {}, { benchmark: ARENA.evidence.benchmark }]) {
      expect(await decide(contract, expected, { arenaEvidence }), JSON.stringify(arenaEvidence)).toMatchObject({ active: false, reason: "ARENA_RECEIPT_MISSING" });
    }
  });

  it("every known candidate policy is refused without an Arena receipt (none is exempt)", async () => {
    expect(CANDIDATE_POLICIES.length).toBeGreaterThan(0);
    for (const policy of CANDIDATE_POLICIES) {
      const { contract, expected } = sealed({ policyId: policy.id, canary: { ...payload().canary, policyId: policy.id } });
      expect(await decide(contract, expected, { arenaEvidence: undefined }), policy.id).toMatchObject({ active: false, reason: "ARENA_RECEIPT_MISSING" });
      expect(await decide(contract, expected), policy.id).toMatchObject({ active: true });
    }
  });

  it("a contract that does not name the receipt, the two arms and the stratum is refused", async () => {
    for (const field of ["arenaBenchmarkReceiptId", "arenaBenchmarkReceiptDigest", "arenaCandidateArmReceiptId", "arenaIncumbentArmReceiptId", "arenaStratum"]) {
      const bare = seal({ ...payload(), [field]: undefined } as unknown as PageRouterContractPayload);
      expect(await decide(bare, bare.contractSha256), field).toMatchObject({ active: false, reason: "ARENA_BINDING_INVALID" });
    }
  });

  it("refuses evidence that is not the receipt the contract names: another digest, another stratum, a tampered arm", async () => {
    const wrongDigest = sealed({ arenaBenchmarkReceiptDigest: H("e") });
    expect(await decide(wrongDigest.contract, wrongDigest.expected)).toMatchObject({ reason: "ARENA_DIGEST_MISMATCH" });
    const wrongStratum = sealed({ arenaStratum: "H" });
    expect(await decide(wrongStratum.contract, wrongStratum.expected)).toMatchObject({ reason: "ARENA_WRONG_STRATUM" });
    const { contract, expected } = sealed();
    const arms = [{ ...ARENA.evidence.arms[0], results: { ...ARENA.evidence.arms[0]?.results, pages_with_output: 199 } }, ARENA.evidence.arms[1]];
    expect(await decide(contract, expected, { arenaEvidence: { benchmark: ARENA.evidence.benchmark, arms } })).toMatchObject({ reason: "ARENA_DIGEST_MISMATCH" });
  });

  it("the Arena refusal is the receipt's, not the summary's: a candidate worse than the incumbent, an unsupported eligibility claim", async () => {
    const worse = buildArena({ candidate: (d) => { d.results.failures.semantic = { count: 31, reasons: { wrong_output: 31 } }; } });
    const worseContract = withArena(worse);
    expect(await decide(worseContract.contract, worseContract.expected, { arenaEvidence: worse.evidence })).toMatchObject({ active: false, reason: "ARENA_CANDIDATE_WORSE" });
    // activation_eligible says true; the arms say the holdout is spent. The claim does not open the gate.
    const spent = buildArena({ candidate: (d) => { d.corpus.holdout_state = "spent"; } });
    expect(spent.evidence.benchmark.decision.activation_eligible).toBe(true);
    const spentContract = withArena(spent);
    expect(await decide(spentContract.contract, spentContract.expected, { arenaEvidence: spent.evidence })).toMatchObject({ reason: "ARENA_CLAIM_UNSUPPORTED" });
    // And the claim being false does not close it: eligibility is recomputed from the arms.
    const claimFalse = buildArena({ benchmark: (d) => { d.decision.activation_eligible = false; } });
    const falseContract = withArena(claimFalse);
    expect(await decide(falseContract.contract, falseContract.expected, { arenaEvidence: claimFalse.evidence })).toMatchObject({ active: true });
  });

  it("an Arena receipt whose created_at is not a real instant is refused by name, never waved through the ladder check", async () => {
    for (const created of ["2026-99-99T99:99:99Z", "2026-02-30T10:00:00Z"]) {
      const bad = buildArena({ benchmark: (d) => { d.created_at = created; } });
      const badContract = withArena(bad);
      expect(await decide(badContract.contract, badContract.expected, { arenaEvidence: bad.evidence }), created).toMatchObject({ active: false, reason: "ARENA_TIMESTAMP_INVALID" });
    }
  });

  it("the summary receipts' instants are strict too: a date-only or impossible date is a missing receipt, not a parsed one", async () => {
    for (const completedAt of ["2026-11-28", "2026-02-30T00:00:00.000Z", "Nov 28 2026"]) {
      const benchmark = sealed({ benchmark: { ...payload().benchmark, completedAt } });
      expect(await decide(benchmark.contract, benchmark.expected), completedAt).toMatchObject({ active: false, reason: "BENCHMARK_RECEIPT_MISSING" });
      const canary = sealed({ canary: { ...payload().canary, completedAt } });
      expect(await decide(canary.contract, canary.expected), completedAt).toMatchObject({ active: false, reason: "CANARY_RECEIPT_MISSING" });
    }
  });

  it("a candidate attempted on fewer pages than the incumbent is refused end to end", async () => {
    const tiny = buildArena({ candidate: (d) => { d.results.pages_attempted = 1; d.results.pages_with_output = 1;
      d.results.failures = { operational: { count: 0, reasons: {} }, semantic: { count: 0, reasons: {} } }; } });
    const tinyContract = withArena(tiny);
    expect(await decide(tinyContract.contract, tinyContract.expected, { arenaEvidence: tiny.evidence })).toMatchObject({ active: false, reason: "ARENA_DENOMINATOR_MISMATCH" });
  });

  it("the summary receipt must be this receipt's: id, digest, run id and every pin field", async () => {
    const bench = payload().benchmark;
    const cases: [string, Partial<typeof bench>][] = [
      ["receipt id", { receiptId: "arena-bench-00000000000000b2" }],
      ["digest", { artifactSha256: H("e") }],
      ["run id", { arenaRunId: "bench-other" }],
      ["model id", { pin: { ...bench.pin, modelId: "vendor/model-y" } }],
      ["revision", { pin: { ...bench.pin, modelRevision: "2026-10-01" } }],
      ["input mode", { pin: { ...bench.pin, inputMode: "text_layer" } }],
      ["prompt", { pin: { ...bench.pin, promptSha256: H("e") } }],
      ["schema", { pin: { ...bench.pin, schemaSha256: H("e") } }],
      ["price snapshot", { pin: { ...bench.pin, priceSnapshotSha256: H("e") } }],
    ];
    for (const [name, change] of cases) {
      const { contract, expected } = sealed({ benchmark: { ...bench, ...change } });
      expect(await decide(contract, expected), name).toMatchObject({ active: false, reason: "ARENA_BINDING_MISMATCH" });
    }
  });

  it("an Arena receipt created after the canary completed is a wrong ladder order", async () => {
    const late = buildArena({ benchmark: (d) => { d.created_at = "2026-11-29T01:00:00Z"; } });
    const { contract, expected } = withArena(late);
    expect(await decide(contract, expected, { arenaEvidence: late.evidence })).toMatchObject({ active: false, reason: "LADDER_ORDER_INVALID" });
    const onTime = buildArena({ benchmark: (d) => { d.created_at = "2026-11-29T00:00:00Z"; } });
    const ok = withArena(onTime);
    expect(await decide(ok.contract, ok.expected, { arenaEvidence: onTime.evidence })).toMatchObject({ active: true });
  });

  it("the canary path never starts the candidate when the Arena evidence is missing", async () => {
    const { contract, expected } = sealed();
    const candidate = vi.fn(async () => "candidate");
    const result = await routePageThroughCanary({ contract, expectedContractSha256: expected, workspaceKey: "pilot-alpha", now: NOW, readSignals: alive,
      incumbent: async () => "incumbent", candidate });
    expect(result).toEqual({ value: "incumbent", event: { path: "incumbent", reason: "ARENA_RECEIPT_MISSING" } });
    expect(candidate).not.toHaveBeenCalled();
  });

  it("a refusal names a code only: no receipt field, rate, cost or margin reaches the decision", async () => {
    const worse = buildArena({ candidate: (d) => { d.results.failures.semantic = { count: 31, reasons: { wrong_output: 31 } }; } });
    const { contract, expected } = withArena(worse);
    const decision = await decide(contract, expected, { arenaEvidence: worse.evidence });
    expect(Object.keys(decision).sort()).toEqual(["activationId", "active", "policyId", "reason"]);
    expect(JSON.stringify(decision)).not.toMatch(/rate|cost|margin|semantic|false_accept|numerator|usd/i);
  });
});

describe("authority: none", () => {
  it("nothing but this module's own test imports the gate (zero authority until the ladder wires a caller)", () => {
    const ROOT = resolve(import.meta.dirname, "..");
    // git grep exits 1 when nothing matches, which is the passing case.
    let output = "";
    try {
      output = execFileSync("git", ["grep", "-l", "--untracked", "-F", "page-router-activation-gate", "--",
        "*.ts", "*.tsx", "*.mts", "*.js", "*.mjs", ":!*.test.*", ":!*.spec.*", ":!scripts/repair-scope.mjs"], { cwd: ROOT, encoding: "utf8" });
    } catch (error) {
      if ((error as { status?: number }).status !== 1) throw error;
    }
    expect(output.split(/\r?\n/).filter(Boolean)).toEqual([]);
  });
});
