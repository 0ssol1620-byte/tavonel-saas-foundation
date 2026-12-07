import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { arenaSchemaCheck, ARENA_SCHEMA_CANONICAL_SHA256, arenaReceiptDigest, evaluateArenaReceipt, type ArenaRefusal } from "./arena-receipt-gate";
import { buildArena, H, sealReceipt, type Doc } from "./arena-receipt-fixtures";

/*
  WO-RTR-17: the Arena receipt consumer. FIXTURE receipts only (arena-receipt-fixtures.ts): no real receipt exists before RTR-14.
  Every refusal below has a passing twin (the untouched fixture is accepted) so a test cannot pass by refusing everything.
  UNCALIBRATED: nothing here proves a margin; "not worse" is a zero-margin point-estimate comparison.
*/

const refusal = (built: ReturnType<typeof buildArena>, binding: Partial<ReturnType<typeof buildArena>["binding"]> = {}) =>
  evaluateArenaReceipt({ ...built.binding, ...binding }, built.evidence);
const code = (verdict: ReturnType<typeof evaluateArenaReceipt>) => (verdict.ok ? "OK" : verdict.code);
const expectRefusal = (built: ReturnType<typeof buildArena>, expected: ArenaRefusal, binding = {}) => expect(code(refusal(built, binding))).toBe(expected);

describe("a sound receipt", () => {
  it("is accepted, with every rate as counts over its denominator and the calibration labelled", () => {
    const verdict = refusal(buildArena());
    expect(verdict).toMatchObject({ ok: true, benchmarkId: "bench-fixture-h2", calibration: "UNCALIBRATED" });
    if (!verdict.ok) return;
    expect(verdict.candidate.semanticFailure).toEqual({ numerator: 20, denominator: 200, rate: 0.1 });
    expect(verdict.incumbent.semanticFailure).toEqual({ numerator: 30, denominator: 200, rate: 0.15 });
    expect(verdict.candidate.falseAccept).toEqual({ numerator: 10, denominator: 950, rate: 10 / 950 });
    // Operational failures are their own rate; they never enter the semantic one.
    expect(verdict.candidate.operationalFailure).toEqual({ numerator: 5, denominator: 200, rate: 0.025 });
    expect(verdict.candidatePin).toEqual({ modelId: "vendor/model-x", modelRevision: "2026-11-01", inputMode: "page_image_png",
      promptSha256: H("2"), schemaSha256: H("3"), priceSnapshotSha256: H("4") });
  });

  it("an equal rate is not worse (zero margin on point estimates), a higher one is", () => {
    const equal = buildArena({ candidate: (d) => { d.results.failures.semantic = { count: 30, reasons: { wrong_output: 30 } }; } });
    expect(code(refusal(equal))).toBe("OK");
    const worse = buildArena({ candidate: (d) => { d.results.failures.semantic = { count: 31, reasons: { wrong_output: 31 } }; } });
    expectRefusal(worse, "ARENA_CANDIDATE_WORSE");
    const falseAccept = buildArena({ candidate: (d) => { d.results.trusted = { ...d.results.trusted, accepted_exact: 920, false_accept: 30 }; } });
    expectRefusal(falseAccept, "ARENA_CANDIDATE_WORSE");
    // Compared on counts: 1 of 20 (5%) is worse than 20 of 950 (about 2.1%) even though 1 < 20.
    const smallDenominator = buildArena({ candidate: (d) => { d.results.trusted = { ...d.results.trusted, accepted_total: 20, accepted_exact: 19, false_accept: 1, held: 0 }; } });
    expectRefusal(smallDenominator, "ARENA_CANDIDATE_WORSE");
  });

  it("refuses a rate with no denominator instead of dividing by zero", () => {
    expectRefusal(buildArena({ incumbent: (d) => { d.results.trusted = { ...d.results.trusted, accepted_total: 0, accepted_exact: 0, false_accept: 0 }; } }), "ARENA_RATE_UNDEFINED");
    expectRefusal(buildArena({ candidate: (d) => { d.results = { ...d.results, pages_attempted: 0, pages_with_output: 0 }; } }), "ARENA_RATE_UNDEFINED");
  });
});

describe("missing or unbound evidence", () => {
  it("refuses no evidence, a malformed evidence object and a malformed binding", () => {
    const built = buildArena();
    for (const evidence of [undefined, null, "x", {}, { benchmark: {}, arms: "no" }, { benchmark: null, arms: [] }]) {
      expect(code(evaluateArenaReceipt(built.binding, evidence))).toBe("ARENA_RECEIPT_MISSING");
    }
    for (const binding of [undefined, null, {}, { ...built.binding, stratum: "" }, { ...built.binding, benchmarkReceiptDigest: "abc" },
      { ...built.binding, incumbentArmReceiptId: built.binding.candidateArmReceiptId }, { ...built.binding, candidateArmReceiptId: 7 }]) {
      expect(code(evaluateArenaReceipt(binding, built.evidence)), JSON.stringify(binding)).toBe("ARENA_BINDING_INVALID");
    }
  });

  it("refuses a benchmark receipt other than the one the contract names", () => {
    const built = buildArena();
    expectRefusal(built, "ARENA_DIGEST_MISMATCH", { benchmarkReceiptId: "arena-bench-0000000000000099" });
    expectRefusal(built, "ARENA_DIGEST_MISMATCH", { benchmarkReceiptDigest: H("e") });
  });

  it("refuses an arm the benchmark does not name, and an arm that was not supplied", () => {
    const built = buildArena();
    expectRefusal(built, "ARENA_ARM_NOT_IN_BENCHMARK", { candidateArmReceiptId: "arena-arm-00000000000000ff" });
    expect(code(evaluateArenaReceipt(built.binding, { benchmark: built.evidence.benchmark, arms: [built.evidence.arms[0]] }))).toBe("ARENA_ARM_MISSING");
    const duplicated = buildArena({ benchmark: (d) => { d.arms = [d.arms[0], d.arms[0]]; } });
    expectRefusal(duplicated, "ARENA_ARM_MISSING");
  });
});

describe("a tampered or malformed receipt", () => {
  it("refuses an arm or a benchmark edited after sealing (tampered digest)", () => {
    const built = buildArena();
    const arm = { ...built.evidence.arms[0], results: { ...built.evidence.arms[0]?.results, pages_with_output: 199 } };
    expect(code(evaluateArenaReceipt(built.binding, { benchmark: built.evidence.benchmark, arms: [arm, built.evidence.arms[1]] }))).toBe("ARENA_DIGEST_MISMATCH");
    const benchmark: Doc = { ...built.evidence.benchmark, decision: { activation_eligible: true, reasons: ["edited"], adr_required: false } };
    expect(code(evaluateArenaReceipt({ ...built.binding, benchmarkReceiptDigest: benchmark.receipt_digest }, { benchmark, arms: built.evidence.arms })))
      .toBe("ARENA_DIGEST_MISMATCH");
    // An arm resealed by someone else no longer matches the digest the benchmark recorded for it.
    const resealed = sealReceipt({ ...built.evidence.arms[0], results: { ...built.evidence.arms[0]?.results, pages_with_output: 199 } });
    expect(code(evaluateArenaReceipt(built.binding, { benchmark: built.evidence.benchmark, arms: [resealed, built.evidence.arms[1]] }))).toBe("ARENA_DIGEST_MISMATCH");
  });

  it("refuses a receipt the pinned schema rejects: missing field, unknown field, alias-shaped id, wrong kind", () => {
    for (const edit of [(d: Doc) => { delete d.corpus; }, (d: Doc) => { d.extra = 1; }, (d: Doc) => { d.receipt_id = "arm-1"; }, (d: Doc) => { d.run_status = "RAN"; }]) {
      expectRefusal(buildArena({ candidate: edit }), "ARENA_RECEIPT_SCHEMA_INVALID");
    }
    expectRefusal(buildArena({ benchmark: (d) => { d.kind = "arm_receipt"; } }), "ARENA_RECEIPT_SCHEMA_INVALID");
    expectRefusal(buildArena({ benchmark: (d) => { d.arms = [d.arms[0]]; } }), "ARENA_RECEIPT_SCHEMA_INVALID");
  });

  it("refuses a number whose Python and JS spellings differ (exponent form), so a digest cannot cross the runtimes unchecked", () => {
    expectRefusal(buildArena({ candidate: (d) => { d.results.latency.p50_s = 1e-8; } }), "ARENA_NUMBER_NOT_CANONICAL");
  });

  it("the schema pin is the digest of the schema this build imports, and the validator refuses a keyword it does not implement", () => {
    expect(ARENA_SCHEMA_CANONICAL_SHA256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(arenaReceiptDigest({ a: 1 })).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(arenaSchemaCheck({ x: 1 }, { type: "object" })).toEqual([]);
    expect(() => arenaSchemaCheck({ x: 1 }, { allOf: [] })).toThrow(/unsupported keyword/);
    expect(() => arenaSchemaCheck(1, { type: "decimal" })).toThrow(/unsupported type/);
  });
});

describe("one benchmark, one condition, frozen first", () => {
  it("refuses arms from different benchmarks", () => {
    expectRefusal(buildArena({ incumbent: (d) => { d.benchmark_id = "bench-other"; } }), "ARENA_CROSS_BENCHMARK");
  });

  it("refuses arms that did not see the same condition tuple (corpus, schema, normaliser, evaluator, render) and a key that is not theirs", () => {
    for (const edit of [(d: Doc) => { d.corpus.manifest_sha256 = H("e"); }, (d: Doc) => { d.conditions.schema.sha256 = H("e"); },
      (d: Doc) => { d.conditions.normaliser.sha256 = H("e"); }, (d: Doc) => { d.conditions.evaluator.sha256 = H("e"); },
      (d: Doc) => { d.conditions.render.spec_sha256 = H("e"); }]) {
      expectRefusal(buildArena({ incumbent: edit }), "ARENA_NOT_SAME_CONDITION");
    }
    expectRefusal(buildArena({ benchmark: (d) => { d.same_condition_key = H("e"); } }), "ARENA_NOT_SAME_CONDITION");
    // A different prompt, model or price per arm is the point of the comparison, not a different condition.
    expect(code(refusal(buildArena({ incumbent: (d) => { d.conditions.prompt.sha256 = H("e"); } })))).toBe("OK");
  });

  it("refuses a preregistration frozen at or after an arm ran, a replay arm and a subscription mixed with a metered one", () => {
    expectRefusal(buildArena({ benchmark: (d) => { d.preregistration.frozen_at = "2026-11-24T10:00:00Z"; } }), "ARENA_NOT_FROZEN_BEFORE_RUN");
    expectRefusal(buildArena({ benchmark: (d) => { d.preregistration.frozen_at = "2026-11-24T11:00:00Z"; } }), "ARENA_NOT_FROZEN_BEFORE_RUN");
    expectRefusal(buildArena({ candidate: (d) => { d.run_status = "REPLAY_OF_FROZEN"; d.legacy_unpinned = []; } }), "ARENA_REPLAY_ARM");
    expectRefusal(buildArena({ candidate: (d) => { d.candidate.provider_kind = "subscription"; d.conditions.price_snapshot.basis = "unpriced_subscription";
      d.results.cost.usd_per_trusted_page = null; } }), "ARENA_MIXED_TRANSPORT");
  });
});

describe("a timestamp must be a real calendar instant (an unparseable one is a refusal, never a skipped comparison)", () => {
  it("refuses a created_at, frozen_at or captured_at that passes the schema pattern but is not a date-time", () => {
    const bad = ["2026-99-99T99:99:99Z", "2026-02-30T10:00:00Z", "2026-11-26T24:00:00Z", "2026-11-26T00:60:00Z", "2026-13-01T00:00:00Z"];
    for (const value of bad) {
      expectRefusal(buildArena({ benchmark: (d) => { d.created_at = value; } }), "ARENA_TIMESTAMP_INVALID");
      expectRefusal(buildArena({ benchmark: (d) => { d.preregistration.frozen_at = value; } }), "ARENA_TIMESTAMP_INVALID");
      expectRefusal(buildArena({ candidate: (d) => { d.created_at = value; } }), "ARENA_TIMESTAMP_INVALID");
      expectRefusal(buildArena({ incumbent: (d) => { d.created_at = value; } }), "ARENA_TIMESTAMP_INVALID");
      expectRefusal(buildArena({ incumbent: (d) => { d.conditions.price_snapshot.captured_at = value; } }), "ARENA_TIMESTAMP_INVALID");
    }
    // Passing twins: a real instant, with and without a fraction, is accepted.
    expect(code(refusal(buildArena({ benchmark: (d) => { d.created_at = "2026-11-26T00:00:00.123Z"; } })))).toBe("OK");
    expect(code(refusal(buildArena({ benchmark: (d) => { d.created_at = "2024-02-29T23:59:59Z"; } })))).toBe("OK");
  });
});

describe("the two arms are compared over the SAME pages (equal denominators); operational and coverage are never merged into semantic", () => {
  it("refuses an arm that attempted fewer pages than the corpus has, whatever its (tiny) failure rate", () => {
    const tiny = (d: Doc) => { d.results.pages_attempted = 1; d.results.pages_with_output = 1;
      d.results.failures = { operational: { count: 0, reasons: {} }, semantic: { count: 0, reasons: {} } }; };
    expectRefusal(buildArena({ candidate: tiny }), "ARENA_DENOMINATOR_MISMATCH");
    expectRefusal(buildArena({ incumbent: (d) => { d.results.pages_attempted = 100; d.results.pages_with_output = 95;
      d.results.failures = { operational: { count: 2, reasons: { timeout: 2 } }, semantic: { count: 15, reasons: { wrong_output: 15 } } }; } }), "ARENA_DENOMINATOR_MISMATCH");
  });

  it("refuses arms that disagree on the size of the corpus they say they measured", () => {
    expectRefusal(buildArena({ candidate: (d) => { d.corpus.n_pages = 100; d.results.pages_attempted = 100; d.results.pages_with_output = 95;
      d.results.failures = { operational: { count: 2, reasons: { http_5xx: 2 } }, semantic: { count: 10, reasons: { refused: 10 } } }; } }), "ARENA_DENOMINATOR_MISMATCH");
    expectRefusal(buildArena({ candidate: (d) => { d.corpus.n_fields = 2000; d.results.trusted.fields_total = 2000; } }), "ARENA_DENOMINATOR_MISMATCH");
  });

  it("refuses a candidate whose operational failure rate is above the incumbent's, even with a better semantic rate", () => {
    expectRefusal(buildArena({ candidate: (d) => { d.results.failures.operational = { count: 190, reasons: { http_5xx: 190 } }; } }), "ARENA_OPERATIONAL_WORSE");
    expectRefusal(buildArena({ candidate: (d) => { d.results.failures.operational = { count: 6, reasons: { http_5xx: 6 } }; } }), "ARENA_OPERATIONAL_WORSE");
    expect(code(refusal(buildArena({ candidate: (d) => { d.results.failures.operational = { count: 4, reasons: { http_5xx: 4 } }; } })))).toBe("OK");
  });

  it("refuses a candidate that covers fewer fields exactly than the incumbent, even with fewer false accepts", () => {
    const narrow = (d: Doc) => { d.results.trusted = { ...d.results.trusted, accepted_total: 900, accepted_exact: 900, false_accept: 0, held: 50 }; };
    expectRefusal(buildArena({ candidate: narrow }), "ARENA_COVERAGE_WORSE");
    // Equal coverage (930 of 1000, as the incumbent) is not worse: zero margin on point estimates.
    const equal = (d: Doc) => { d.results.trusted = { ...d.results.trusted, accepted_total: 930, accepted_exact: 930, false_accept: 0, held: 70 }; };
    expect(code(refusal(buildArena({ candidate: equal })))).toBe("OK");
  });
});

describe("pins and arithmetic are recomputed, not read", () => {
  it("refuses a model id or revision that is an alias, and the pins Core demands per provider kind", () => {
    for (const edit of [(d: Doc) => { d.candidate.revision = "latest"; }, (d: Doc) => { d.candidate.model_id = "vendor/model-x-stable"; },
      (d: Doc) => { d.candidate.api_version = null; },
      (d: Doc) => { d.candidate.provider_kind = "self_hosted"; d.candidate.revision = "2026-11-01"; },
      (d: Doc) => { d.conditions.prompt.sha256 = `sha256:${"0".repeat(64)}`; }]) {
      expectRefusal(buildArena({ candidate: edit }), "ARENA_PIN_INVALID");
    }
  });

  it("refuses a page-image input with no render pin (both arms agree, so it is the pin, not the condition tuple, that fails)", () => {
    const noRender = (d: Doc) => { delete d.conditions.render; };
    expectRefusal(buildArena({ candidate: noRender, incumbent: noRender }), "ARENA_PIN_INVALID");
  });

  it("refuses counts that do not add up", () => {
    for (const edit of [
      (d: Doc) => { d.results.trusted.false_accept = 11; },
      (d: Doc) => { d.results.trusted.accepted_total = 1001; d.results.trusted.accepted_exact = 991; d.results.trusted.false_accept = 10; d.results.trusted.held = 0; },
      (d: Doc) => { d.results.trusted.held = 200; },
      (d: Doc) => { d.results.trusted.fields_total = 999; },
      (d: Doc) => { d.results.pages_with_output = 201; },
      (d: Doc) => { d.results.cost.usd_per_trusted_page = 0.07; },
      (d: Doc) => { d.results.cost.basis = "billed"; },
      (d: Doc) => { d.budget.ledger_sha256 = null; },
      (d: Doc) => { d.corpus.holdout_state = "not_applicable"; },
    ]) {
      expectRefusal(buildArena({ candidate: edit }), "ARENA_COUNTS_INCONSISTENT");
    }
  });

  it("never merges operational and semantic failures: each bucket's reasons must add up to ITS count", () => {
    // Semantic reasons filed under operational (a merged bucket).
    expectRefusal(buildArena({ candidate: (d) => { d.results.failures.operational = { count: 25, reasons: { http_5xx: 5 } }; } }), "ARENA_FAILURE_BUCKETS_MERGED");
    expectRefusal(buildArena({ candidate: (d) => { d.results.failures.semantic = { count: 20, reasons: { refused: 12 } }; } }), "ARENA_FAILURE_BUCKETS_MERGED");
    // A single merged bucket, or a total beside the two, is not the contract's shape.
    expectRefusal(buildArena({ candidate: (d) => { d.results.failures = { total: { count: 25, reasons: { all: 25 } } }; } }), "ARENA_RECEIPT_SCHEMA_INVALID");
    expectRefusal(buildArena({ candidate: (d) => { d.results.failures.total = { count: 25, reasons: { all: 25 } }; } }), "ARENA_RECEIPT_SCHEMA_INVALID");
  });
});

describe("strata are never pooled", () => {
  it("refuses a stratum the receipt did not measure, and an arm measured over several strata (no per-stratum rate exists)", () => {
    const built = buildArena();
    expectRefusal(built, "ARENA_WRONG_STRATUM", { stratum: "H" });
    expectRefusal(buildArena({ incumbent: (d) => { d.corpus.strata = ["H"]; } }), "ARENA_WRONG_STRATUM");
    expectRefusal(buildArena({ candidate: (d) => { d.corpus.strata = ["R", "H"]; } }), "ARENA_STRATUM_POOLED");
    expectRefusal(buildArena({ incumbent: (d) => { d.corpus.strata = ["R", "H"]; } }), "ARENA_STRATUM_POOLED");
  });
});

describe("eligibility is recomputed; activation_eligible is a claim", () => {
  it("refuses a claim of eligibility the arms do not support, whatever the claim says", () => {
    for (const edit of [(d: Doc) => { d.corpus.holdout_state = "spent"; }, (d: Doc) => { d.run_status = "DRY_RUN"; d.results.cost.usd_derived = 0;
      d.budget.usd_spent = 0; d.results.cost.usd_per_trusted_page = 0; }, (d: Doc) => { d.corpus.split = "dev"; d.corpus.holdout_state = "not_applicable"; },
      (d: Doc) => { d.legacy_unpinned = ["prompt"]; }, (d: Doc) => { d.candidate.licences.hosted.verdict = "review_required"; },
      (d: Doc) => { d.conditions.price_snapshot.basis = "unpriced_subscription"; d.results.cost.usd_per_trusted_page = null; }]) {
      expectRefusal(buildArena({ candidate: edit }), "ARENA_CLAIM_UNSUPPORTED");
      const honest = buildArena({ candidate: edit, benchmark: (d) => { d.decision.activation_eligible = false; } });
      expectRefusal(honest, "ARENA_NOT_ELIGIBLE");
    }
    // The incumbent's arm blocks too: eligibility is of the whole benchmark.
    expectRefusal(buildArena({ incumbent: (d) => { d.corpus.holdout_state = "spent"; } }), "ARENA_CLAIM_UNSUPPORTED");
  });

  it("never lets the claim open anything: eligible arms pass with the claim false, and the claim true proves nothing", () => {
    const claimFalse = buildArena({ benchmark: (d) => { d.decision.activation_eligible = false; } });
    expect(code(refusal(claimFalse))).toBe("OK");
    expect(code(refusal(buildArena()))).toBe("OK");
  });

  it("a native arm needs no licence axis; a hosted arm needs one cleared for evaluation", () => {
    expect(code(refusal(buildArena()))).toBe("OK");
    expectRefusal(buildArena({ benchmark: (d) => { d.decision.activation_eligible = false; }, candidate: (d) => {
      d.candidate.licences.hosted.verdict = "blocked"; } }), "ARENA_NOT_ELIGIBLE");
  });
});

describe("the schema pin", () => {
  it("refuses every receipt when the imported schema is not the pinned one (a different schema is a different contract)", async () => {
    const built = buildArena();
    vi.resetModules();
    vi.doMock("./contracts/arena-receipt.v1.schema.json", async (importOriginal) => {
      const original = (await importOriginal()) as { default: Record<string, unknown> };
      return { default: { ...original.default, title: "not the pinned schema" } };
    });
    try {
      const drifted = await import("./arena-receipt-gate");
      expect(drifted.evaluateArenaReceipt(built.binding, built.evidence)).toEqual({ ok: false, code: "ARENA_SCHEMA_PIN_MISMATCH" });
    } finally {
      vi.doUnmock("./contracts/arena-receipt.v1.schema.json");
      vi.resetModules();
    }
    // The untouched module still accepts the same evidence: the refusal above is the pin, not the fixture.
    expect(code(refusal(built))).toBe("OK");
  });
});

describe("authority: none, and nothing leaks", () => {
  it("a refusal is a code only: no receipt field, rate or id is echoed", () => {
    const verdict = refusal(buildArena({ candidate: (d) => { d.results.failures.semantic = { count: 31, reasons: { wrong_output: 31 } }; } }));
    expect(verdict).toEqual({ ok: false, code: "ARENA_CANDIDATE_WORSE" });
  });

  it("nothing but the page-router activation gate (and tests) imports this module", () => {
    const ROOT = resolve(import.meta.dirname, "..");
    let output = "";
    try {
      output = execFileSync("git", ["grep", "-l", "--untracked", "-F", "arena-receipt-gate", "--",
        "*.ts", "*.tsx", "*.mts", "*.js", "*.mjs", ":!*.test.*", ":!*.spec.*", ":!scripts/repair-scope.mjs"], { cwd: ROOT, encoding: "utf8" });
    } catch (error) {
      if ((error as { status?: number }).status !== 1) throw error;
    }
    expect(output.split(/\r?\n/).filter(Boolean).sort()).toEqual(["lib/page-router-activation-gate.ts"]);
  });

  it("no public surface (app routes, components) names the gate, a receipt field or a rate", () => {
    const ROOT = resolve(import.meta.dirname, "..");
    let output = "";
    try {
      output = execFileSync("git", ["grep", "-l", "--untracked", "-E", "arena-receipt|arenaBenchmark|activation_eligible|same_condition_key", "--", "app", "components"],
        { cwd: ROOT, encoding: "utf8" });
    } catch (error) {
      if ((error as { status?: number }).status !== 1) throw error;
    }
    expect(output.split(/\r?\n/).filter(Boolean)).toEqual([]);
  });
});
