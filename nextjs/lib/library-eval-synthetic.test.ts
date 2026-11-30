import { describe, expect, it } from "vitest";
import { GOLD_SET_REQUIREMENTS, evaluateClassification, judgeAcceptance, predictionFromClassification } from "./library-eval";
import { SYNTHETIC_SEAL_KEY } from "./library-eval-manifest";
import { buildSyntheticCorpus, buildSyntheticManifest } from "./library-eval-synthetic";
import { aggregateCorpus, createLedger, runPartitioned } from "./library-partition";

/* SYNTHETIC pipeline smoke only: it proves the stages connect and that abstentions flow through, not that anything is accurate. */

describe("synthetic pipeline (not a gold set)", () => {
  const corpus = buildSyntheticCorpus(120);
  const texts = Object.fromEntries(corpus.map((d) => [d.id, d.text]));
  const run = async () => {
    const done = await runPartitioned(corpus.map((d) => createLedger(d.id, d.text, 200)), (key) => texts[key]!, { batchMaxChars: 1000 });
    return aggregateCorpus(done.ledgers);
  };

  it("is deterministic and labelled synthetic on every row", () => {
    expect(buildSyntheticCorpus(120)).toEqual(corpus);
    expect(corpus.every((d) => d.provenance === "synthetic")).toBe(true);
    expect(new Set(corpus.map((d) => d.kind)).size).toBe(4);
  });

  it("every document gets a prediction; no-signal, empty and mixed documents abstain explicitly instead of being dropped or forced", async () => {
    const classifications = await run();
    expect(classifications).toHaveLength(corpus.length);
    for (const [at, c] of classifications.entries()) {
      const kind = corpus[at]!.kind;
      if (kind === "empty") expect([c.status, c.reason]).toEqual(["unknown", "no_text"]);
      if (kind === "noise") expect([c.status, c.reason]).toEqual(["unknown", "no_rule_evidence"]);
      if (kind === "mixed") expect(c.status).not.toBe("held");
    }
    const report = evaluateClassification(corpus, classifications.map(predictionFromClassification));
    expect(report.total).toBe(corpus.length);
    expect(report.acceptedCount + report.abstained.uncertain + report.abstained.unknown + report.abstained.held + report.abstained.missing).toBe(corpus.length);
    expect(report.abstained.unknown).toBeGreaterThanOrEqual(corpus.filter((d) => d.kind === "noise" || d.kind === "empty").length);
  });

  it("whatever the synthetic numbers are, the gate says BLOCKED, and the manifest carries synthetic inside its seal", async () => {
    const classifications = await run();
    const docs = corpus.map(({ id, language, domain, gold }) => ({ id, language, domain, gold }));
    const manifest = buildSyntheticManifest(corpus);
    expect(manifest.provenance).toBe("synthetic");
    const verdict = judgeAcceptance({ docs, preds: classifications.map(predictionFromClassification), manifest, key: SYNTHETIC_SEAL_KEY });
    expect(verdict.verdict).toBe("BLOCKED");
    expect(verdict.reasons).toEqual(["synthetic_seal_key"]);
    expect(GOLD_SET_REQUIREMENTS.documents).toBe(500);
  });
});
