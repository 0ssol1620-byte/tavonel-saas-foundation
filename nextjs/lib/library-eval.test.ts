import { describe, expect, it } from "vitest";
import {
  GOLD_SET_REQUIREMENTS, bootstrapInterval, bootstrapMetricCI, evaluateClassification, evaluatePairs, judgeAcceptance,
  type EvalDoc, type EvalPrediction,
} from "./library-eval";

/*
  Harness math against hand-computed fixtures. These documents are SYNTHETIC hand-made rows: nothing
  here is a measurement of any classifier, and none of it is a gold set.
*/

const doc = (id: number, language: string, domain: string, gold: string[]): EvalDoc => ({ id: `d${id}`, language, domain, gold });
const pred = (id: number, status: EvalPrediction["status"], labels: string[]): EvalPrediction => ({ id: `d${id}`, status, labels });

// 12 documents; see the arithmetic in the expectations below.
const DOCS: EvalDoc[] = [
  doc(1, "en", "legal", ["A"]), doc(2, "en", "legal", ["A"]), doc(3, "en", "legal", ["A"]),
  doc(4, "ko", "legal", ["B"]), doc(5, "ko", "finance", ["B"]), doc(6, "ko", "finance", ["B"]),
  doc(7, "ko", "finance", ["C"]), doc(8, "ko", "finance", ["C"]),
  doc(9, "en", "legal", ["A"]), doc(10, "en", "legal", ["A", "B"]),
  doc(11, "ko", "legal", ["A", "B"]), doc(12, "ko", "finance", ["A", "B"]),
];
const PREDS: EvalPrediction[] = [
  pred(1, "accepted", ["A"]), pred(2, "accepted", ["A"]), pred(3, "accepted", ["B"]),
  pred(4, "accepted", ["B"]), pred(5, "accepted", ["B"]), pred(6, "accepted", ["A"]),
  pred(7, "accepted", ["C"]), pred(8, "uncertain", []),
  pred(9, "unknown", []), pred(10, "held", []),
  pred(11, "accepted", ["A", "B"]), pred(12, "accepted", ["A"]),
];
const close = (value: number | null, expected: number) => expect(value).toBeCloseTo(expected, 10);

describe("evaluateClassification (hand-computed)", () => {
  const report = evaluateClassification(DOCS, PREDS);

  it("coverage counts every abstention in the denominator: 9 accepted of 12", () => {
    expect(report.total).toBe(12);
    expect(report.acceptedCount).toBe(9);
    close(report.coverage, 9 / 12);
    expect(report.abstained).toEqual({ uncertain: 1, unknown: 1, held: 1, missing: 0 });
  });

  it("per-class counts on accepted documents: A tp4 fp1 fn1, B tp3 fp1 fn2, C tp1", () => {
    expect(report.accepted.perClass.A).toMatchObject({ tp: 4, fp: 1, fn: 1 });
    expect(report.accepted.perClass.B).toMatchObject({ tp: 3, fp: 1, fn: 2 });
    expect(report.accepted.perClass.C).toMatchObject({ tp: 1, fp: 0, fn: 0 });
    close(report.accepted.perClass.A!.f1, 0.8);
    close(report.accepted.perClass.B!.f1, 6 / 9);
    close(report.accepted.perClass.C!.f1, 1);
    close(report.accepted.perClass.A!.precision, 4 / 5);
    close(report.accepted.perClass.B!.recall, 3 / 5);
  });

  it("macro F1 is the mean of class F1 (0.8222...), micro F1 pools the counts (16/21)", () => {
    close(report.accepted.macroF1, (0.8 + 6 / 9 + 1) / 3);
    close(report.accepted.microF1, 16 / 21);
  });

  it("end-to-end F1 counts every abstained document's gold labels as missed", () => {
    // A: tp4 fp1 fn3 -> 8/12; B: tp3 fp1 fn3 -> 6/10; C: tp1 fp0 fn1 -> 2/3; micro: tp8 fp2 fn7 -> 16/25
    close(report.endToEnd.macroF1, (8 / 12 + 0.6 + 2 / 3) / 3);
    close(report.endToEnd.microF1, 16 / 25);
  });

  it("critical wrong type: accepted with no overlap with the gold set (docs 3 and 6), not the partial miss of doc 12", () => {
    expect(report.criticalWrong).toEqual({ count: 2, documentIds: ["d3", "d6"] });
  });

  it("a caller-supplied critical predicate narrows what counts", () => {
    const narrowed = evaluateClassification(DOCS, PREDS, { isCritical: (gold, predicted) => gold.length === 1 && gold[0] === "B" && predicted.includes("A") });
    expect(narrowed.criticalWrong).toEqual({ count: 1, documentIds: ["d6"] });
  });

  it("worst language and domain strata", () => {
    const en = report.strata.language.en!;
    const ko = report.strata.language.ko!;
    expect([en.total, en.accepted]).toEqual([5, 3]);
    close(en.coverage, 3 / 5);
    close(en.microF1, 4 / 6);
    close(ko.coverage, 6 / 7);
    close(ko.microF1, 12 / 15);
    close(report.strata.domain.legal!.coverage, 5 / 7);
    close(report.strata.domain.legal!.microF1, 10 / 12);
    close(report.strata.domain.finance!.coverage, 4 / 5);
    close(report.strata.domain.finance!.microF1, 6 / 9);
    expect(report.worst.language.coverage).toMatchObject({ stratum: "en" });
    close(report.worst.language.coverage.value, 0.6);
    expect(report.worst.language.microF1).toMatchObject({ stratum: "en" });
    expect(report.worst.domain.coverage).toMatchObject({ stratum: "legal" });
    expect(report.worst.domain.microF1).toMatchObject({ stratum: "finance" });
    close(report.worst.domain.microF1.value, 6 / 9);
  });

  it("a stratum with fewer than minStratumDocs is flagged underpowered, not hidden", () => {
    expect(report.strata.language.en!.underpowered).toBe(true); // default minimum is 30
    expect(evaluateClassification(DOCS, PREDS, { minStratumDocs: 5 }).strata.language.en!.underpowered).toBe(false);
  });

  it("a gold document without a prediction counts as missing (held), never dropped", () => {
    const partial = evaluateClassification(DOCS, PREDS.slice(0, 11));
    expect(partial.total).toBe(12);
    expect(partial.abstained.missing).toBe(1);
    expect(partial.missingPredictionIds).toEqual(["d12"]);
    close(partial.coverage, 8 / 12);
  });

  it("a prediction for a document outside the gold list is reported, not scored", () => {
    const extra = evaluateClassification(DOCS, [...PREDS, pred(99, "accepted", ["A"])]);
    expect(extra.extraPredictionIds).toEqual(["d99"]);
    expect(extra.total).toBe(12);
    close(extra.accepted.microF1, 16 / 21);
  });

  it("a stratum with no accepted document has no F1, and the worst-F1 list says so instead of hiding it", () => {
    const r = evaluateClassification([doc(1, "en", "x", ["A"]), doc(2, "fr", "x", ["A"])], [pred(1, "accepted", ["A"]), pred(2, "unknown", [])], { minStratumDocs: 1 });
    expect(r.strata.language.fr).toMatchObject({ accepted: 0, coverage: 0, microF1: null });
    expect(r.worst.language.coverage).toMatchObject({ stratum: "fr", value: 0 });
    expect(r.worst.language.withoutAcceptedF1).toEqual(["fr"]);
  });

  it("an empty gold list yields nulls, not NaN", () => {
    const r = evaluateClassification([], []);
    expect(r).toMatchObject({ total: 0, coverage: null, accepted: { macroF1: null, microF1: null } });
  });

  it("does not mutate its inputs", () => {
    const docs = JSON.stringify(DOCS);
    const preds = JSON.stringify(PREDS);
    evaluateClassification(DOCS, PREDS);
    expect(JSON.stringify(DOCS)).toBe(docs);
    expect(JSON.stringify(PREDS)).toBe(preds);
  });
});

describe("evaluatePairs (duplicate pair precision/recall)", () => {
  it("is order-insensitive and de-duplicated: gold {ab,cd,ef} vs predicted {ab,dc,ef-wrong,hi}", () => {
    const out = evaluatePairs([["a", "b"], ["c", "d"], ["e", "f"]], [["a", "b"], ["d", "c"], ["c", "d"], ["e", "g"], ["h", "i"]]);
    expect(out).toMatchObject({ tp: 2, predicted: 4, gold: 3 });
    close(out.precision, 0.5);
    close(out.recall, 2 / 3);
    close(out.f1, 2 * 2 / (2 * 2 + 2 + 1));
  });

  it("zero denominators are null, not 1 and not NaN", () => {
    expect(evaluatePairs([], [])).toMatchObject({ precision: null, recall: null, f1: null });
    expect(evaluatePairs([["a", "b"]], [])).toMatchObject({ precision: null, recall: 0, f1: 0 });
    expect(evaluatePairs([], [["a", "b"]])).toMatchObject({ precision: 0, recall: null, f1: 0 });
  });

  it("a pair of a document with itself is not a pair", () => {
    expect(evaluatePairs([["a", "b"]], [["a", "a"], ["a", "b"]])).toMatchObject({ predicted: 1, tp: 1 });
  });
});

describe("bootstrap over documents", () => {
  it("a fixed random sequence gives a hand-computable interval: coverage of [yes, no, yes], 2 resamples", () => {
    const sequence = [0.0, 0.4, 0.9, 0.5, 0.5, 0.5]; // resample 1 picks docs 0,1,2 (2/3); resample 2 picks 1,1,1 (0)
    let at = 0;
    const interval = bootstrapInterval(3, (indices) => indices.filter((i) => i !== 1).length / indices.length,
      { iterations: 2, alpha: 0.5, rng: () => sequence[at++]! });
    expect(interval.low).toBeCloseTo(0, 12);
    expect(interval.high).toBeCloseTo(2 / 3, 12);
    expect(interval).toMatchObject({ iterations: 2, usable: 2 });
  });

  it("percentile indices: 1000 values 0..999, alpha .05 -> low = value[25], high = value[974]", () => {
    let at = 0;
    // statistic returns the running resample number, so the sorted values are exactly 0..999
    const interval = bootstrapInterval(1, () => at++, { iterations: 1000, alpha: 0.05, rng: () => 0 });
    expect([interval.low, interval.high]).toEqual([25, 974]);
  });

  it("resamples that cannot compute the statistic are counted, not silently dropped", () => {
    let at = 0;
    const interval = bootstrapInterval(1, () => (at++ % 2 === 0 ? null : 0.5), { iterations: 10, rng: () => 0 });
    expect(interval).toMatchObject({ iterations: 10, usable: 5, low: 0.5, high: 0.5 });
    expect(bootstrapInterval(1, () => null, { iterations: 4, rng: () => 0 })).toMatchObject({ usable: 0, low: null, high: null });
  });

  it("is deterministic for a seed and collapses to a point for identical documents", () => {
    const same = Array.from({ length: 20 }, (_, i) => doc(i, "en", "legal", ["A"]));
    const samePred = same.map((d, i) => pred(i, "accepted", ["A"]));
    const ci = bootstrapMetricCI(same, samePred, "acceptedMacroF1", { iterations: 200, seed: 7 });
    expect([ci.low, ci.high]).toEqual([1, 1]);
    const a = bootstrapMetricCI(DOCS, PREDS, "coverage", { iterations: 300, seed: 11 });
    const b = bootstrapMetricCI(DOCS, PREDS, "coverage", { iterations: 300, seed: 11 });
    expect(a).toEqual(b);
    expect(a.low!).toBeLessThanOrEqual(a.high!);
    expect(a.low!).toBeGreaterThanOrEqual(0);
    expect(a.high!).toBeLessThanOrEqual(1);
    expect(bootstrapMetricCI(DOCS, PREDS, "acceptedMicroF1", { iterations: 100, seed: 3 }).iterations).toBe(100);
  });

  it("resamples documents as (gold, prediction) pairs: a perfect classifier stays perfect in every resample", () => {
    const docs = [doc(1, "en", "x", ["A"]), doc(2, "en", "x", ["B"]), doc(3, "en", "x", ["C"])];
    const preds = [pred(1, "accepted", ["A"]), pred(2, "accepted", ["B"]), pred(3, "accepted", ["C"])];
    const ci = bootstrapMetricCI(docs, preds, "acceptedMicroF1", { iterations: 200, seed: 1 });
    expect([ci.low, ci.high]).toEqual([1, 1]);
  });
});

describe("judgeAcceptance: the gold-set gate", () => {
  const perfect = (n: number) => {
    const docs = Array.from({ length: n }, (_, i) => doc(i, i % 2 ? "en" : "ko", i % 3 ? "legal" : "finance", ["A"]));
    return evaluateClassification(docs, docs.map((d, i) => pred(i, "accepted", ["A"])), { minStratumDocs: 1 });
  };
  const HUMAN = { provenance: "human_gold" as const, rightsCleared: true, labellerInstructionsRef: "LABELLER_INSTRUCTIONS_V1",
    requiredStrata: { language: ["en", "ko"], domain: ["legal", "finance"] } };

  it("states the exact requirement that blocks the real metric", () => {
    expect(GOLD_SET_REQUIREMENTS).toMatchObject({ documents: 500, macroF1AcceptedMin: 0.9, coverageMin: 0.85, criticalWrongMax: 0 });
    expect(GOLD_SET_REQUIREMENTS.needs.join(" ")).toMatch(/human-labelled/);
    expect(GOLD_SET_REQUIREMENTS.needs.join(" ")).toMatch(/rights-cleared/);
    expect(GOLD_SET_REQUIREMENTS.needs.join(" ")).toMatch(/labeller instructions/);
    expect(GOLD_SET_REQUIREMENTS.needs.join(" ")).toMatch(/U31 strata/);
  });

  it("a synthetic corpus is BLOCKED however good its numbers, and says why", () => {
    const verdict = judgeAcceptance(perfect(500), { ...HUMAN, provenance: "synthetic" });
    expect(verdict.verdict).toBe("BLOCKED");
    expect(verdict.reasons).toContain("gold_not_human_labelled");
  });

  it("fewer than 500 documents, uncleared rights, missing instructions or missing strata each block", () => {
    expect(judgeAcceptance(perfect(499), HUMAN)).toMatchObject({ verdict: "BLOCKED", reasons: ["gold_set_below_500_documents"] });
    expect(judgeAcceptance(perfect(500), { ...HUMAN, rightsCleared: false })).toMatchObject({ verdict: "BLOCKED", reasons: ["sources_not_rights_cleared"] });
    expect(judgeAcceptance(perfect(500), { ...HUMAN, labellerInstructionsRef: null })).toMatchObject({ verdict: "BLOCKED", reasons: ["labeller_instructions_missing"] });
    expect(judgeAcceptance(perfect(500), { ...HUMAN, requiredStrata: { language: [], domain: [] } })).toMatchObject({ verdict: "BLOCKED", reasons: ["u31_strata_undefined"] });
    expect(judgeAcceptance(perfect(500), { ...HUMAN, requiredStrata: { language: ["en", "ja"], domain: ["legal"] } }))
      .toMatchObject({ verdict: "BLOCKED", reasons: ["required_stratum_empty:language:ja"] });
  });

  it("with every precondition met the thresholds decide: F1 >= .90, coverage >= .85, zero critical", () => {
    expect(judgeAcceptance(perfect(500), HUMAN)).toMatchObject({ verdict: "PASS", reasons: [] });
    const docs = Array.from({ length: 500 }, (_, i) => doc(i, i % 2 ? "en" : "ko", i % 3 ? "legal" : "finance", ["A"]));
    const run = (make: (i: number) => EvalPrediction) => judgeAcceptance(evaluateClassification(docs, docs.map((_, i) => make(i)), { minStratumDocs: 1 }), HUMAN);
    // 424/500 = .848 < .85
    expect(run((i) => (i < 424 ? pred(i, "accepted", ["A"]) : pred(i, "uncertain", [])))).toMatchObject({ verdict: "FAIL", reasons: ["coverage_below_target"] });
    // 425/500 = .85 exactly passes the inclusive bound
    expect(run((i) => (i < 425 ? pred(i, "accepted", ["A"]) : pred(i, "uncertain", []))).verdict).toBe("PASS");
    // one critical wrong accepted label fails even though F1 stays high
    expect(run((i) => (i === 0 ? pred(i, "accepted", ["B"]) : pred(i, "accepted", ["A"]))).reasons).toContain("critical_wrong_type_present");
    // F1 below .90: 150 accepted documents carry an extra label B (partial overlap, so not critical): class B has F1 0
    const lowF1 = run((i) => (i < 150 ? pred(i, "accepted", ["A", "B"]) : pred(i, "accepted", ["A"])));
    expect(lowF1.reasons).toContain("macro_f1_below_target");
  });
});
