import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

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
const BOUND: PageRouterRollbackBound = { windowMinutes: 60, minPages: 50, maxSemanticFailureIncrease: 0.01, maxCostRatio: 1.2 };

function payload(over: Partial<PageRouterContractPayload> = {}): PageRouterContractPayload {
  return {
    schemaVersion: PAGE_ROUTER_ACTIVATION_SCHEMA,
    activationId: "act-001",
    policyId: "pre_raster_all_v1",
    cohort: [...COHORT],
    benchmark: {
      receiptId: "arena-receipt-001", arenaRunId: "arena-run-001", artifactSha256: `sha256:${"1".repeat(64)}`, sameCondition: true,
      completedAt: "2026-11-28T00:00:00.000Z",
      pin: { modelId: "vendor/model-x", modelRevision: "rev-0123abcd", inputMode: "image", promptSha256: `sha256:${"2".repeat(64)}`,
        schemaSha256: `sha256:${"3".repeat(64)}`, priceSnapshotSha256: `sha256:${"4".repeat(64)}` },
    },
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
  decidePageRouterActivation({ contract, expectedContractSha256: expected, workspaceKey: "pilot-alpha", now: NOW, readSignals: alive, ...over });

describe("the gate refuses by default", () => {
  it("with no contract, and with the env defaults", async () => {
    for (const value of [undefined, null, ""]) expect(await decide(value, undefined)).toMatchObject({ active: false, reason: "CONTRACT_NOT_CONFIGURED" });
    const { contract, expected } = sealed();
    // The default signal reader is the env: unset kill switch is a killed router.
    expect(await decidePageRouterActivation({ contract, expectedContractSha256: expected, workspaceKey: "pilot-alpha", now: NOW,
      readSignals: envSignals({}) })).toMatchObject({ active: false, reason: "KILL_SWITCH_ON" });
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
    expect(evaluatePageRouterContract(contract, { contractSha256: expected }, NOW)).toMatchObject({ active: true });
  });
});

describe("the canary execution path", () => {
  const base = () => {
    const { contract, expected } = sealed();
    return { contract, expectedContractSha256: expected, workspaceKey: "pilot-alpha", now: NOW, readSignals: alive };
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
    return { contract, expectedContractSha256: expected, workspaceKey: "pilot-alpha", now: NOW, readSignals: alive };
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
