import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { evaluateClassification, judgeAcceptance, type EvalDoc, type EvalPrediction } from "./library-eval";
import {
  SYNTHETIC_SEAL_KEY, canonicalJson, sealGoldManifest, verifyGoldManifest, type GoldManifest, type GoldManifestBody,
} from "./library-eval-manifest";
import { buildSyntheticCorpus, buildSyntheticManifest } from "./library-eval-synthetic";

/*
  The acceptance gate trusts a SEALED manifest, not the caller's say-so. TEST_KEY below is a throwaway test key
  and the 500 "g-N" documents are fabricated structure, built only to exercise the gate's logic. They are not a gold set.
*/

const TEST_KEY = "test-only-key-not-a-secret";
const sha = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

const bodyOf = (n = 500, over: Partial<GoldManifestBody> = {}): GoldManifestBody => ({
  schema: "tavonel.gold_manifest.v1", provenance: "human_gold",
  labellerInstructions: { ref: "LABELLER_INSTRUCTIONS_V1", sha256: sha("instructions") },
  rights: { cleared: true, referenceId: "RIGHTS-CLEARANCE-0001" },
  strata: { definitionSha256: sha("strata"), minDocsPerStratum: 30, language: ["en", "ko"], domain: ["legal", "finance"] },
  documents: Array.from({ length: n }, (_, i) => ({ id: `g-${i}`, contentSha256: sha(`content-${i}`), language: i % 2 ? "en" : "ko", domain: i % 3 ? "legal" : "finance", gold: ["A"] })),
  agreement: { metric: "krippendorff_alpha", value: 0.82, annotators: 2, docsDoubleLabelled: 100 },
  ...over,
});
const evalDocs = (m: GoldManifestBody): EvalDoc[] => m.documents.map((d) => ({ id: d.id, language: d.language, domain: d.domain, gold: d.gold }));
const perfect = (docs: readonly EvalDoc[]): EvalPrediction[] => docs.map((d) => ({ id: d.id, status: "accepted", labels: d.gold }));
const judge = (manifest: GoldManifest, over: { key?: string; docs?: EvalDoc[]; preds?: EvalPrediction[] } = {}) => {
  const docs = over.docs ?? evalDocs(manifest);
  return judgeAcceptance({ docs, preds: over.preds ?? perfect(docs), manifest, key: over.key ?? TEST_KEY });
};
const sealed = (n = 500, over: Partial<GoldManifestBody> = {}) => sealGoldManifest(bodyOf(n, over), TEST_KEY);

describe("canonical form and seal", () => {
  it("the seal does not depend on key order and changes with any content change", () => {
    const body = bodyOf(40);
    const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(body).reverse())));
    expect(canonicalJson(body)).toBe(canonicalJson(reordered));
    expect(sealGoldManifest(reordered, TEST_KEY).seal).toBe(sealGoldManifest(body, TEST_KEY).seal);
    expect(sealGoldManifest(body, "another key").seal).not.toBe(sealGoldManifest(body, TEST_KEY).seal);
    expect(sealGoldManifest(bodyOf(41), TEST_KEY).seal).not.toBe(sealGoldManifest(body, TEST_KEY).seal);
  });
});

describe("verifyGoldManifest", () => {
  it("accepts a well-formed sealed manifest", () => {
    expect(verifyGoldManifest(sealed(), TEST_KEY)).toEqual({ ok: true, reasons: [] });
  });

  it("a tampered manifest is refused for its digest alone: label, provenance, rights, and the seal itself", () => {
    const manifest = sealed();
    const edits: ((m: GoldManifest) => GoldManifest)[] = [
      (m) => ({ ...m, documents: m.documents.map((d, i) => (i === 0 ? { ...d, gold: ["B"] } : d)) }),
      (m) => ({ ...m, provenance: "synthetic" }),
      (m) => ({ ...m, rights: { ...m.rights, referenceId: "x" } }),
      (m) => ({ ...m, seal: m.seal.slice(0, -1) + (m.seal.endsWith("0") ? "1" : "0") }),
      (m) => ({ ...m, seal: "" }),
      (m) => ({ ...m, extra: "field" } as GoldManifest),
    ];
    for (const edit of edits) expect(verifyGoldManifest(edit(manifest), TEST_KEY)).toEqual({ ok: false, reasons: ["manifest_digest_invalid"] });
    expect(verifyGoldManifest(manifest, "the wrong key")).toEqual({ ok: false, reasons: ["manifest_digest_invalid"] });
  });

  it("no key, or the synthetic key, never verifies", () => {
    expect(verifyGoldManifest(sealed(), "")).toEqual({ ok: false, reasons: ["manifest_key_missing"] });
    expect(verifyGoldManifest(sealGoldManifest(bodyOf(), SYNTHETIC_SEAL_KEY), SYNTHETIC_SEAL_KEY)).toEqual({ ok: false, reasons: ["synthetic_seal_key"] });
  });

  it("a manifest of another schema or with a non-object shape is invalid", () => {
    expect(verifyGoldManifest(sealGoldManifest({ ...bodyOf(), schema: "other" } as never, TEST_KEY), TEST_KEY).reasons).toEqual(["manifest_schema_invalid"]);
    expect(verifyGoldManifest(null as never, TEST_KEY).reasons).toEqual(["manifest_schema_invalid"]);
    expect(verifyGoldManifest("x" as never, TEST_KEY).reasons).toEqual(["manifest_schema_invalid"]);
  });

  it("each missing precondition has its own reason", () => {
    const reasons = (over: Partial<GoldManifestBody>, n = 500) => verifyGoldManifest(sealed(n, over), TEST_KEY).reasons;
    expect(reasons({ agreement: null })).toEqual(["agreement_missing"]);
    expect(reasons({ agreement: { metric: "", value: 0.8, annotators: 2, docsDoubleLabelled: 10 } })).toEqual(["agreement_missing"]);
    expect(reasons({ agreement: { metric: "kappa", value: Number.NaN, annotators: 2, docsDoubleLabelled: 10 } })).toEqual(["agreement_missing"]);
    expect(reasons({ agreement: { metric: "kappa", value: 0.8, annotators: 1, docsDoubleLabelled: 10 } })).toEqual(["agreement_missing"]);
    expect(reasons({ agreement: { metric: "kappa", value: 0.8, annotators: 2, docsDoubleLabelled: 0 } })).toEqual(["agreement_missing"]);
    expect(reasons({ rights: { cleared: false, referenceId: "R-1" } })).toEqual(["sources_not_rights_cleared"]);
    expect(reasons({ rights: { cleared: true, referenceId: "" } })).toEqual(["sources_not_rights_cleared"]);
    expect(reasons({ labellerInstructions: { ref: "I-1", sha256: "not-a-digest" } })).toEqual(["labeller_instructions_missing"]);
    expect(reasons({ labellerInstructions: { ref: "", sha256: sha("i") } })).toEqual(["labeller_instructions_missing"]);
    expect(reasons({ provenance: "synthetic" })).toEqual(["gold_not_human_labelled"]);
    expect(reasons({ strata: { definitionSha256: sha("s"), minDocsPerStratum: 30, language: [], domain: [] } })).toContain("u31_strata_undefined");
    expect(reasons({ strata: { definitionSha256: "x", minDocsPerStratum: 30, language: ["en", "ko"], domain: ["legal", "finance"] } })).toContain("u31_strata_undefined");
    expect(reasons({ strata: { definitionSha256: sha("s"), minDocsPerStratum: 5, language: ["en", "ko"], domain: ["legal", "finance"] } })).toEqual(["stratum_minimum_below_floor"]);
    expect(reasons({}, 499)).toEqual(["gold_set_below_500_distinct_documents"]);
    expect(reasons({}, 0)).toEqual(["gold_set_below_500_distinct_documents"]);
  });

  it("500 identical ids, or 500 rows over 10 distinct contents, are not 500 documents", () => {
    const same = bodyOf().documents.map((d) => ({ ...d, id: "g-0" }));
    expect(verifyGoldManifest(sealed(500, { documents: same }), TEST_KEY).reasons).toContain("gold_ids_not_unique");
    const few = bodyOf().documents.map((d, i) => ({ ...d, contentSha256: sha(`c-${i % 10}`) }));
    const reasons = verifyGoldManifest(sealed(500, { documents: few }), TEST_KEY).reasons;
    expect(reasons).toEqual(expect.arrayContaining(["gold_content_not_distinct", "gold_set_below_500_distinct_documents"]));
  });

  it("a stratum with fewer documents than the minimum blocks, and a document outside the declared strata blocks", () => {
    const docs = bodyOf().documents;
    const tiny = [...docs.slice(0, 499), { ...docs[499]!, language: "fr" }];
    const strata = { definitionSha256: sha("strata"), minDocsPerStratum: 30, language: ["en", "ko", "fr"], domain: ["legal", "finance"] };
    expect(verifyGoldManifest(sealed(500, { documents: tiny, strata }), TEST_KEY).reasons).toEqual(["stratum_below_minimum:language:fr"]);
    expect(verifyGoldManifest(sealed(500, { documents: tiny }), TEST_KEY).reasons).toEqual(["document_outside_strata"]);
  });

  it("a malformed document row is refused", () => {
    const docs = bodyOf().documents.map((d, i) => (i === 3 ? { ...d, contentSha256: "nope" } : i === 4 ? { ...d, gold: [] } : d));
    expect(verifyGoldManifest(sealed(500, { documents: docs }), TEST_KEY).reasons).toContain("manifest_document_invalid");
  });
});

describe("judgeAcceptance trusts the sealed manifest, never the caller", () => {
  it("a valid manifest with perfect predictions passes (gate logic only: fabricated structure and a test key)", () => {
    expect(judge(sealed())).toMatchObject({ verdict: "PASS", reasons: [] });
  });

  it("nothing the repo can build is accepted: the synthetic corpus and its manifest are BLOCKED under every key", () => {
    for (const n of [500, 5000]) {
      const corpus = buildSyntheticCorpus(n);
      const manifest = buildSyntheticManifest(corpus);
      expect(manifest.provenance).toBe("synthetic");
      const docs = corpus.map(({ id, language, domain, gold }) => ({ id, language, domain, gold }));
      const preds = perfect(docs);
      for (const key of [SYNTHETIC_SEAL_KEY, TEST_KEY, "", "any other key"]) {
        expect(judgeAcceptance({ docs, preds, manifest, key }).verdict).toBe("BLOCKED");
      }
      expect(judgeAcceptance({ docs, preds, manifest, key: SYNTHETIC_SEAL_KEY }).reasons).toEqual(["synthetic_seal_key"]);
    }
  });

  it("relabelling a synthetic manifest to human_gold breaks the seal, and re-sealing with the repo-known key is refused", () => {
    const corpus = buildSyntheticCorpus(500);
    const synthetic = buildSyntheticManifest(corpus);
    const relabelled: GoldManifest = { ...synthetic, provenance: "human_gold", rights: { cleared: true, referenceId: "R" },
      labellerInstructions: { ref: "doc://v1", sha256: sha("x") }, agreement: { metric: "kappa", value: 0.9, annotators: 2, docsDoubleLabelled: 50 } };
    const docs = corpus.map(({ id, language, domain, gold }) => ({ id, language, domain, gold }));
    expect(judgeAcceptance({ docs, preds: perfect(docs), manifest: relabelled, key: TEST_KEY })).toMatchObject({ verdict: "BLOCKED", reasons: ["manifest_digest_invalid"] });
    const { seal: _seal, ...body } = relabelled;
    const resealed = sealGoldManifest(body, SYNTHETIC_SEAL_KEY);
    expect(judgeAcceptance({ docs, preds: perfect(docs), manifest: resealed, key: SYNTHETIC_SEAL_KEY }).reasons).toEqual(["synthetic_seal_key"]);
  });

  it("the evaluated documents must be exactly the manifest's: extra, missing or relabelled rows block", () => {
    const manifest = sealed();
    const docs = evalDocs(manifest);
    expect(judge(manifest, { docs: docs.slice(1) }).reasons).toEqual(["eval_docs_differ_from_manifest"]);
    expect(judge(manifest, { docs: [...docs, { ...docs[0]!, id: "extra" }] }).reasons).toEqual(["eval_docs_differ_from_manifest"]);
    expect(judge(manifest, { docs: docs.map((d, i) => (i === 7 ? { ...d, gold: ["B"] } : d)) }).reasons).toEqual(["eval_docs_differ_from_manifest"]);
    expect(judge(manifest, { docs: docs.map((d, i) => (i === 7 ? { ...d, language: "ko-KR" } : d)) }).reasons).toEqual(["eval_docs_differ_from_manifest"]);
  });

  it("duplicate or extra predictions block; missing predictions are abstentions that fail coverage, not a blocker", () => {
    const manifest = sealed();
    const preds = perfect(evalDocs(manifest));
    expect(judge(manifest, { preds: [...preds, preds[0]!] }).reasons).toEqual(["duplicate_or_extra_predictions"]);
    expect(judge(manifest, { preds: [...preds, { id: "ghost", status: "accepted", labels: ["A"] }] }).reasons).toEqual(["duplicate_or_extra_predictions"]);
    expect(judge(manifest, { preds: preds.slice(0, 400) })).toMatchObject({ verdict: "FAIL", reasons: ["coverage_below_target"] });
  });

  it("with every precondition met the thresholds decide: F1 >= .90, coverage >= .85 (inclusive), zero critical", () => {
    const manifest = sealed();
    const docs = evalDocs(manifest);
    const run = (make: (i: number) => Pick<EvalPrediction, "status" | "labels">) => judge(manifest, { preds: docs.map((d, i) => ({ id: d.id, ...make(i) })) });
    const acc = (labels: string[]) => ({ status: "accepted" as const, labels });
    const unc = { status: "uncertain" as const, labels: [] };
    expect(run((i) => (i < 424 ? acc(["A"]) : unc))).toMatchObject({ verdict: "FAIL", reasons: ["coverage_below_target"] });
    expect(run((i) => (i < 425 ? acc(["A"]) : unc)).verdict).toBe("PASS");
    expect(run((i) => (i === 0 ? acc(["B"]) : acc(["A"]))).reasons).toContain("critical_wrong_type_present");
    expect(run((i) => (i < 150 ? acc(["A", "B"]) : acc(["A"]))).reasons).toContain("macro_f1_below_target");
  });

  it("returns the report it judged so the numbers can be read next to the verdict", () => {
    const manifest = sealed();
    const out = judge(manifest);
    expect(out.report).toEqual(evaluateClassification(evalDocs(manifest), perfect(evalDocs(manifest)), { minStratumDocs: 30 }));
  });

  it("an unsealed or missing manifest is BLOCKED, not a crash", () => {
    const docs = evalDocs(bodyOf(10));
    expect(judgeAcceptance({ docs, preds: perfect(docs), manifest: undefined as never, key: TEST_KEY }).verdict).toBe("BLOCKED");
    expect(judgeAcceptance({ docs, preds: perfect(docs), manifest: bodyOf(10) as never, key: TEST_KEY }).verdict).toBe("BLOCKED");
  });
});
