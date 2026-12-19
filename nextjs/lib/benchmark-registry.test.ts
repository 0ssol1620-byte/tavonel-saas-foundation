import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { metadata as benchmarksMetadata } from "@/app/benchmarks/page";
import {
  BENCHMARK_FAMILIES,
  NORTH_STAR,
  NOT_APPLICABLE,
  PERMITTED_SENTENCES_KO,
  RECEIPT_FIELDS,
  answerAxisVerdict,
  documentAxisVerdict,
  qualifiedBenchmarkRecords,
  readBenchmarkRecords,
  validateBenchmarkReceipt,
  type BenchmarkReceipt,
  type ComparisonVerdict,
} from "./benchmark-registry";

/**
 * The benchmark registry, and the page that publishes its protocol.
 *
 * `/benchmarks` is the one public surface on this site whose entire job is to describe how a
 * number would have to be produced before it may be shown. That makes two failure modes worth a
 * test each: the validator quietly accepting an incomplete record, and the page describing a
 * protocol the validator does not actually enforce.
 */

/*
  A complete record, in the shape a real one takes and with nothing measured.

  Every digest here is a run of one hex character. That is deliberate and load-bearing: this
  object exists to exercise the *shape* check, it is never rendered, and if it were ever pasted
  into benchmark-registry.records.json the digests would not resolve to any bytes anyone holds.
  The last test in this file asserts it is not in that file.
*/
const SHAPE_FIXTURE: BenchmarkReceipt = {
  datasetName: "FIXTURE-ONLY shape record",
  datasetVersion: "0",
  corpusDigest: `sha256:${"a".repeat(64)}`,
  denominator: { population: "fixture pages", count: 3 },
  armId: "FIXTURE-ONLY arm",
  systemUnderTest: "tavonel_live",
  vendorTermsSnapshotDigest: NOT_APPLICABLE,
  modelId: "fixture-model",
  modelRevision: "fixture-revision",
  inputMode: "page image",
  promptDigest: `sha256:${"b".repeat(64)}`,
  configDigest: `sha256:${"c".repeat(64)}`,
  compilerVersion: "fixture-compiler",
  hardware: "fixture host",
  gpu: "none",
  runtime: "fixture runtime",
  priceSnapshot: "fixture price list",
  rawResultDigest: `sha256:${"d".repeat(64)}`,
  worldDigest: `sha256:${"e".repeat(64)}`,
  runReceiptDigest: `sha256:${"f".repeat(64)}`,
  date: "2026-09-05",
  metrics: [
    { family: "evidence", name: "evidence coverage", value: 1, unit: "ratio", denominator: { population: "fixture claims", count: 2 } },
  ],
  comparisonBasis: "same_condition",
  publishedFailures: [{ label: "Fixture", detail: "This record measures nothing." }],
};

/*
  The same shape for a vendor arm (competitor protocol AT-4): the vendor accepted terms, so that
  digest is required, and it compiled no world with no TAVONEL build, so those two say so.
*/
const VENDOR_FIXTURE: BenchmarkReceipt = {
  ...SHAPE_FIXTURE,
  armId: "FIXTURE-ONLY vendor arm",
  systemUnderTest: "vendor",
  vendorTermsSnapshotDigest: `sha256:${"9".repeat(64)}`,
  compilerVersion: NOT_APPLICABLE,
  worldDigest: NOT_APPLICABLE,
  hardware: "vendor_hosted",
  gpu: "vendor_hosted",
};

/** The fixture minus one key, as plain data the validator has to reject. */
function without(key: string, base: BenchmarkReceipt = SHAPE_FIXTURE): unknown {
  const copy: Record<string, unknown> = { ...base };
  delete copy[key];
  return copy;
}

function withOverride(patch: Record<string, unknown>): unknown {
  return { ...SHAPE_FIXTURE, ...patch };
}

function problemsOf(candidate: unknown, presentation?: "result" | "quotation"): string[] {
  const result = validateBenchmarkReceipt(candidate, presentation);
  return result.ok ? [] : result.problems;
}

describe("benchmark receipt validation", () => {
  it("accepts a record that carries every field", () => {
    const result = validateBenchmarkReceipt(SHAPE_FIXTURE);
    expect(result.ok ? null : result.problems).toBeNull();
  });

  it("rejects a record missing any one of its six digests", () => {
    /*
      AT-4 added a seventh digest field, vendorTermsSnapshotDigest, which a TAVONEL arm answers
      with NOT_APPLICABLE. The six a TAVONEL arm must carry are unchanged and still listed by
      name; the vendor arm's six are checked in the AT-4 block below.
    */
    const digestFields = RECEIPT_FIELDS.filter((field) => field.kind === "digest" && field.notApplicableFor !== "tavonel")
      .map((field) => field.key);
    expect(digestFields).toEqual([
      "corpusDigest",
      "promptDigest",
      "configDigest",
      "rawResultDigest",
      "worldDigest",
      "runReceiptDigest",
    ]);
    for (const field of digestFields) {
      expect(problemsOf(without(field)), `${field} may not be optional`).toContain(`${field} is not a sha256 digest`);
    }
  });

  it("rejects a description written where a digest belongs", () => {
    expect(problemsOf(withOverride({ corpusDigest: "the same corpus as last time" })))
      .toContain("corpusDigest is not a sha256 digest");
    // Right length, wrong algorithm label, and an uppercase hex tail: all three are refused,
    // because "sha256:" is the form every other digest on this site is published in.
    expect(problemsOf(withOverride({ worldDigest: `md5:${"a".repeat(64)}` })))
      .toContain("worldDigest is not a sha256 digest");
    expect(problemsOf(withOverride({ worldDigest: `sha256:${"A".repeat(64)}` })))
      .toContain("worldDigest is not a sha256 digest");
  });

  it("rejects a rate with no population behind it", () => {
    expect(problemsOf(without("denominator"))).toContain("denominator is missing");
    expect(problemsOf(withOverride({ denominator: { population: "documents" } })))
      .toContain("denominator has no positive integer count");
    expect(problemsOf(withOverride({ denominator: { count: 1797 } })))
      .toContain("denominator does not name the population it was measured over");
    expect(problemsOf(withOverride({ denominator: { population: "documents", count: 0 } })))
      .toContain("denominator has no positive integer count");
  });

  it("rejects a metric that carries no denominator of its own", () => {
    const metrics = [{ family: "identity", name: "false merge", value: 0.01, unit: "rate" }];
    expect(problemsOf(withOverride({ metrics }))).toContain("metrics[0].denominator is missing");
  });

  it("rejects a metric whose family is not one of the eight", () => {
    const metrics = [{ ...SHAPE_FIXTURE.metrics[0], family: "vibes" }];
    expect(problemsOf(withOverride({ metrics })))
      .toContain('metrics[0] declares family "vibes", which is not one of the eight families');
  });

  it("rejects a record that reports nothing", () => {
    expect(problemsOf(withOverride({ metrics: [] }))).toContain("metrics is empty, so the record reports nothing");
    expect(problemsOf(without("metrics"))).toContain("metrics is missing");
  });

  it("refuses to present somebody else's published score as a result", () => {
    const quoted = withOverride({ comparisonBasis: "quoted", quotedSource: "Vendor leaderboard, 2026-01-01" });
    expect(problemsOf(quoted, "result"))
      .toContain("a quoted score is somebody else's measurement and cannot be presented as a result");
    // The same record is a legitimate quotation, so the refusal is about the role, not the record.
    expect(problemsOf(quoted, "quotation")).toEqual([]);
  });

  it("refuses a quotation that does not say whose number it is", () => {
    expect(problemsOf(withOverride({ comparisonBasis: "quoted" }), "quotation"))
      .toContain("a quoted score must name whose it is and where they published it");
  });

  it("refuses to dress a run of our own up as a quotation", () => {
    expect(problemsOf(SHAPE_FIXTURE, "quotation")).toContain("a run we executed is a result, not a quotation");
  });

  it("rejects a comparison basis it does not recognise", () => {
    expect(problemsOf(withOverride({ comparisonBasis: "roughly the same" })))
      .toContain("comparisonBasis is neither same_condition nor quoted");
  });

  it("requires the record to have considered what failed", () => {
    expect(problemsOf(without("publishedFailures"))).toContain("publishedFailures is missing");
    // An empty list is a legitimate answer to the question; never having asked is not.
    expect(problemsOf(withOverride({ publishedFailures: [] }))).toEqual([]);
  });

  it("requires an ISO calendar date, because a run without one cannot be placed beside another", () => {
    expect(problemsOf(withOverride({ date: "September 2026" }))).toContain("date is not an ISO calendar date");
  });

  it("reports every problem at once rather than the first", () => {
    const problems = problemsOf({ datasetName: "half a record" });
    expect(problems.length).toBeGreaterThan(10);
  });

  it("rejects things that are not records at all", () => {
    for (const candidate of [null, undefined, 7, "sha256", [SHAPE_FIXTURE]]) {
      expect(problemsOf(candidate)).toEqual(["the record is not an object"]);
    }
  });
});

describe("comparison arms (competitor protocol AT-4)", () => {
  it("accepts a vendor arm that marks the world and the compiler as not applicable", () => {
    expect(problemsOf(VENDOR_FIXTURE)).toEqual([]);
  });

  it("accepts a research arm on the same terms as the product path", () => {
    expect(problemsOf(withOverride({ systemUnderTest: "tavonel_research" }))).toEqual([]);
  });

  it("rejects a vendor arm missing any one of its six digests", () => {
    const digestFields = RECEIPT_FIELDS.filter((field) => field.kind === "digest" && field.notApplicableFor !== "vendor")
      .map((field) => field.key);
    expect(digestFields).toEqual([
      "corpusDigest",
      "promptDigest",
      "configDigest",
      "vendorTermsSnapshotDigest",
      "rawResultDigest",
      "runReceiptDigest",
    ]);
    for (const field of digestFields) {
      expect(problemsOf(without(field, VENDOR_FIXTURE)), field).toContain(`${field} is not a sha256 digest`);
    }
  });

  it("refuses a vendor arm that claims a compiled world or a TAVONEL build", () => {
    expect(problemsOf({ ...VENDOR_FIXTURE, worldDigest: `sha256:${"e".repeat(64)}` }))
      .toContain('worldDigest must be "notApplicable" for a vendor arm');
    expect(problemsOf({ ...VENDOR_FIXTURE, compilerVersion: "fixture-compiler" }))
      .toContain('compilerVersion must be "notApplicable" for a vendor arm');
    // Left out is not the same as answered.
    expect(problemsOf(without("worldDigest", VENDOR_FIXTURE)))
      .toContain('worldDigest must be "notApplicable" for a vendor arm');
  });

  it("refuses a TAVONEL arm that skips its world or build, or carries a vendor's terms", () => {
    expect(problemsOf(withOverride({ worldDigest: NOT_APPLICABLE })))
      .toContain('worldDigest may not be "notApplicable" for this arm');
    expect(problemsOf(withOverride({ compilerVersion: NOT_APPLICABLE })))
      .toContain('compilerVersion may not be "notApplicable" for this arm');
    expect(problemsOf(withOverride({ vendorTermsSnapshotDigest: `sha256:${"9".repeat(64)}` })))
      .toContain('vendorTermsSnapshotDigest must be "notApplicable" for a tavonel_live arm');
  });

  it("accepts notApplicable nowhere else, so a model nobody pinned cannot pass as text", () => {
    for (const fixture of [SHAPE_FIXTURE, VENDOR_FIXTURE]) {
      expect(problemsOf({ ...fixture, modelId: NOT_APPLICABLE })).toContain('modelId may not be "notApplicable" for this arm');
      expect(problemsOf({ ...fixture, promptDigest: NOT_APPLICABLE })).toContain('promptDigest may not be "notApplicable" for this arm');
    }
  });

  it("requires a named arm and a known system under test", () => {
    expect(problemsOf(without("armId"))).toContain("armId is missing");
    const unknown = "systemUnderTest is not one of tavonel_live, tavonel_research, vendor";
    expect(problemsOf(without("systemUnderTest"))).toContain(unknown);
    expect(problemsOf(withOverride({ systemUnderTest: "tavonel" }))).toContain(unknown);
    expect(problemsOf(withOverride({ systemUnderTest: NOT_APPLICABLE })))
      .toContain('systemUnderTest may not be "notApplicable" for this arm');
  });
});

/*
  The verdict functions, against the preregistration's own vectors.

  The two tables are copied verbatim from VENDOR-COMPARISON-PREREG.json (sha256
  d68e0027e8c43fbcbe5c7bdfb77a27ee6ebf6ba5292b8ef992cde0c6354916c9), statistics.d_axis_verdict
  .test_vectors and a_axis_verdict.test_vectors, which the preregistration says this function
  must follow. The rows after them are the boundaries the vectors do not reach.
*/
describe("comparison verdicts (competitor protocol §4.5)", () => {
  const D_AXIS: Array<[[number, number], number, ComparisonVerdict]> = [
    [[2.01, 5], 2, "AHEAD"],
    [[2, 5], 2, "INCONCLUSIVE"],
    [[-2, 2], 2, "WITHIN"],
    [[-0.5, 0], 2, "WITHIN"],
    [[-1.5, -0.2], 2, "BEHIND"],
    [[-5, -3], 2, "BEHIND"],
    [[-2.5, 1], 2, "INCONCLUSIVE"],
    [[0.5, 2.5], 2, "INCONCLUSIVE"],
    [[0.011, 0.03], 0.01, "AHEAD"],
  ];

  it.each(D_AXIS)("document axis: CI %j with delta %d is %s (preregistered vector)", ([lower, upper], delta, expected) => {
    expect(documentAxisVerdict({ lower, upper }, delta)).toBe(expected);
  });

  it.each<[[number, number], ComparisonVerdict]>([
    [[-2.0001, 2], "INCONCLUSIVE"], // one tick outside the margin on the low side
    [[-2, 2.0001], "INCONCLUSIVE"], // and on the high side
    [[-3, 0], "INCONCLUSIVE"], // an upper bound of exactly zero is not behind
    [[-3, -0.0001], "BEHIND"],
    [[2.0001, 2.0001], "AHEAD"],
  ])("document axis boundary: CI %j with delta 2 is %s", ([lower, upper], expected) => {
    expect(documentAxisVerdict({ lower, upper }, 2)).toBe(expected);
  });

  it("calls a metric with no interval inconclusive rather than reading its point estimate", () => {
    expect(documentAxisVerdict(null, 2)).toBe("INCONCLUSIVE");
  });

  it("refuses to judge a broken interval or a margin that is not positive", () => {
    expect(() => documentAxisVerdict({ lower: Number.NaN, upper: 1 }, 2)).toThrow(/not a finite number/);
    expect(() => documentAxisVerdict({ lower: 0, upper: Number.POSITIVE_INFINITY }, 2)).toThrow(/not a finite number/);
    expect(() => documentAxisVerdict({ lower: 3, upper: 1 }, 2)).toThrow(/lower bound is above its upper bound/);
    for (const delta of [0, -2, Number.NaN]) {
      expect(() => documentAxisVerdict({ lower: 3, upper: 5 }, delta)).toThrow(/delta must be a positive finite number/);
      expect(() => documentAxisVerdict(null, delta)).toThrow(/delta must be a positive finite number/);
    }
  });

  const A_AXIS: Array<[number, [number, number], number, ComparisonVerdict]> = [
    [6, [1, 11], 0.03, "AHEAD"],
    [6, [1, 11], 0.06, "INCONCLUSIVE"],
    [4, [0.5, 8], 0.01, "INCONCLUSIVE"],
    [-2, [-4, -0.5], 0.04, "BEHIND"],
    [1, [-3, 4.5], 0.5, "WITHIN"],
    [5, [0.2, 5], 0.04, "AHEAD"],
  ];
  const RULE = { marginPp: 5, alpha: 0.05 };

  it.each(A_AXIS)("answer axis: point %d, CI %j, p %d is %s (preregistered vector)", (point, [lower, upper], mcnemarP, expected) => {
    expect(answerAxisVerdict({ point, ci: { lower, upper }, mcnemarP }, RULE)).toBe(expected);
  });

  it.each<[number, [number, number], number, ComparisonVerdict]>([
    [6, [1, 11], 0.05, "INCONCLUSIVE"], // p equal to alpha is not significant
    [6, [0, 5], 0.01, "WITHIN"], // a lower bound of exactly zero does not exclude zero
    [4.9999, [1, 5], 0.01, "WITHIN"], // just under the margin is not ahead
    [3, [-1, 5.0001], 0.01, "INCONCLUSIVE"],
  ])("answer axis boundary: point %d, CI %j, p %d is %s", (point, [lower, upper], mcnemarP, expected) => {
    expect(answerAxisVerdict({ point, ci: { lower, upper }, mcnemarP }, RULE)).toBe(expected);
  });

  it("refuses to judge the answer axis on input that is not a measurement", () => {
    const fine = { point: 6, ci: { lower: 1, upper: 11 }, mcnemarP: 0.03 };
    expect(() => answerAxisVerdict({ ...fine, point: Number.NaN }, RULE)).toThrow(/point difference/);
    expect(() => answerAxisVerdict({ ...fine, mcnemarP: 1.2 }, RULE)).toThrow(/not a probability/);
    expect(() => answerAxisVerdict({ ...fine, mcnemarP: Number.NaN }, RULE)).toThrow(/not a probability/);
    expect(() => answerAxisVerdict({ ...fine, ci: { lower: 11, upper: 1 } }, RULE)).toThrow(/lower bound/);
    expect(() => answerAxisVerdict(fine, { marginPp: 0, alpha: 0.05 })).toThrow(/marginPp/);
    expect(() => answerAxisVerdict(fine, { marginPp: 5, alpha: 0 })).toThrow(/alpha/);
    expect(() => answerAxisVerdict(fine, { marginPp: 5, alpha: 1 })).toThrow(/alpha/);
  });
});

describe("the §4.9 sentence map", () => {
  it("is the preregistration's sentence_templates_ko, byte for byte", () => {
    /*
      sha256 of JSON.stringify(publication.sentence_templates_ko) in VENDOR-COMPARISON-PREREG.json
      (file sha256 d68e0027…16c9). Editing a sentence here without a new preregistration fails.
    */
    const digest = createHash("sha256").update(JSON.stringify(PERMITTED_SENTENCES_KO), "utf8").digest("hex");
    expect(digest).toBe("5df763587d7a16a091236b84e4a80a20c3e9b522cc23f5cf2cf0d0f89bb85453");
    for (const verdict of ["AHEAD", "WITHIN", "BEHIND", "INCONCLUSIVE"] as const) {
      expect(PERMITTED_SENTENCES_KO[verdict].length, verdict).toBeGreaterThan(10);
    }
  });

  it("is rendered by no page or component until founder decision FD-7 allows a vendor comparison", () => {
    const root = new URL("../", import.meta.url);
    for (const directory of ["app", "components"]) {
      const files = readdirSync(new URL(directory, root), { recursive: true, encoding: "utf8" })
        .filter((path) => /\.(tsx?|mjs|js)$/.test(path));
      for (const file of files) {
        const source = readFileSync(new URL(`${directory}/${file.replaceAll("\\", "/")}`, root), "utf8");
        expect(source, `${directory}/${file} renders a comparison sentence FD-7 has not approved`)
          .not.toContain("PERMITTED_SENTENCES_KO");
      }
    }
  });
});

describe("the receipt contract and the family taxonomy", () => {
  it("describes every field of a receipt, so the page cannot promise less than the validator checks", () => {
    const described = RECEIPT_FIELDS.map((field) => field.key).sort();
    // `quotedSource` is conditional on comparisonBasis and is checked separately.
    const actual = Object.keys(SHAPE_FIXTURE).sort();
    expect(described).toEqual(actual);
  });

  it("gives every field a label and a reason it is pinned", () => {
    for (const field of RECEIPT_FIELDS) {
      expect(field.label.length, field.key).toBeGreaterThan(2);
      expect(field.pins.length, field.key).toBeGreaterThan(20);
    }
  });

  it("carries the eight families of the taxonomy, each with a definition and its metrics", () => {
    expect(BENCHMARK_FAMILIES).toHaveLength(8);
    expect(BENCHMARK_FAMILIES.map((family) => family.id)).toEqual([
      "document_reading",
      "evidence",
      "identity",
      "knowledge",
      "temporal",
      "recompilation",
      "ask",
      "operations",
    ]);
    for (const family of BENCHMARK_FAMILIES) {
      expect(family.definition.length, family.id).toBeGreaterThan(60);
      expect(family.metrics.length, family.id).toBeGreaterThan(2);
    }
  });

  it("states the north star as a definition and attaches no value to it", () => {
    expect(NORTH_STAR.name).toBe("Verified Fresh Knowledge Coverage");
    expect(NORTH_STAR.definition).toContain("passes validation");
    expect(NORTH_STAR.supporting.length).toBeGreaterThan(5);
    expect(JSON.stringify(NORTH_STAR)).not.toMatch(/\d+(\.\d+)?\s*%/);
  });
});

describe("the committed registry", () => {
  it("publishes no records on this deployment", () => {
    expect(qualifiedBenchmarkRecords()).toEqual([]);
  });

  it("fails the build rather than silently dropping a record it cannot publish", () => {
    expect(() => readBenchmarkRecords([without("corpusDigest")]))
      .toThrow(/benchmark-registry\.records\.json\[0\] cannot be published/);
    expect(() => readBenchmarkRecords([SHAPE_FIXTURE, withOverride({ comparisonBasis: "quoted", quotedSource: "x" })]))
      .toThrow(/\[1\] cannot be published/);
  });

  it("keeps the shape fixture out of the file that gets published", () => {
    const file = readFileSync(new URL("./benchmark-registry.records.json", import.meta.url), "utf8");
    expect(file).not.toContain("FIXTURE-ONLY");
    expect(JSON.parse(file).records).toEqual([]);
  });
});

/*
  The copy gate has to reach the words, not only the file that arranges them.

  A visitor at /benchmarks reads two files. `app/benchmarks/page.tsx` holds the headings and the
  prose around each block; this file's `BENCHMARK_FAMILIES`, `RECEIPT_FIELDS` and `NORTH_STAR`
  hold the eight family labels and definitions, the twenty-four field labels and their `pins`
  sentences, and the North Star definition -- the larger half of the page by word count.

  Neither existing gate crosses that boundary on its own. `brand-copy.test.ts` reads each
  COPY_SURFACES entry's own bytes (`read(surface)` is a bare readFileSync) and follows no
  imports; `public-copy-purge.test.ts` follows only `from "@/components/..."`, so the page's
  single `@/lib/benchmark-registry` import is invisible to it too. Listing the page alone would
  leave a barred phrase or a readiness overclaim written into a family definition free to ship
  to an indexed public page with both gates green.

  Both files are on COPY_SURFACES now. The rules themselves are still written once, in
  brand-copy.test.ts -- a second copy of a brand rule drifts from the first. What is asserted
  here instead is that the list still names them: if either row is dropped, this goes red and
  says which file lost its check, rather than the copy shipping unread.
*/
describe("the copy gate", () => {
  const brandCopy = readFileSync(new URL("./brand-copy.test.ts", import.meta.url), "utf8");

  it.each(["app/benchmarks/page.tsx", "lib/benchmark-registry.ts"])(
    "keeps %s on the COPY_SURFACES list",
    (surface) => {
      expect(
        brandCopy,
        `${surface} carries copy a visitor reads at /benchmarks; COPY_SURFACES must name it`,
      ).toContain(`"${surface}",`);
    },
  );
});

/*
  The page, checked as source.

  What is left below is what only this page can be asked: that it draws its content from the
  registry, that it shows no table until a record qualifies, and that it hand-types no digit
  anyone could mistake for a result.
*/
describe("the /benchmarks page", () => {
  const page = readFileSync(new URL("../app/benchmarks/page.tsx", import.meta.url), "utf8");

  it("draws the families and the receipt from the registry rather than retyping them", () => {
    expect(page).toContain("BENCHMARK_FAMILIES.map");
    expect(page).toContain("RECEIPT_FIELDS.map");
    expect(page).toContain("qualifiedBenchmarkRecords()");
  });

  it("shows a results table only when a record qualifies", () => {
    expect(page).toContain("records.length > 0 ?");
    const tableAt = page.indexOf("<table");
    const guardAt = page.indexOf("records.length > 0 ?");
    expect(tableAt, "the page must render a table somewhere").toBeGreaterThan(0);
    expect(guardAt, "every table on this page sits behind the record guard").toBeLessThan(tableAt);
  });

  it("hand-types no digest, no metric value and no competitor", () => {
    expect(page).not.toContain("sha256:");
    // A percentage literal in this file would be a number nobody can trace to a receipt.
    expect(page).not.toMatch(/\d+(\.\d+)?\s*%/);
    /*
      Comments are stripped first. The header comment explains which names may not be hand-typed
      here, and a check that fails on its own rationale is a check nobody keeps.

      2026-09-22: "arena" left this list, and the reason is worth the paragraph.

      It was here when the page published nothing, where it stood for "no figure from the Model
      Arena campaign appears on a protocol page". The page now opens on that campaign's completed
      run, so the ban would forbid the page from naming the run it publishes.

      What the rule was protecting is unchanged and is still checked below: every figure and
      every model name comes out of `content/benchmarks/model-arena-20260903.json`, which is
      bound to the campaign's own reports by sha256 and validated before it renders. The vendor
      names stay banned as literals -- a model name typed into this file is a name nobody can
      trace to a receipt, whether we ran that model or not.
    */
    const shipped = page.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
    for (const name of ["OmniDocBench", "Mistral", "Gemini", "GPT-", "Claude", "Qwen"]) {
      expect(shipped, `${name} is a name nobody can trace to a receipt when it is typed here`).not.toContain(name);
    }
  });

  it("does not render the internal model-selection board, and types no figure of its own", () => {
    // 2026-11-10 public-copy cleanup (founder direction): intended re-pin. The document-reader board was an internal experiment and left the page.
    expect(page).not.toContain('from "@/lib/model-arena-page-data"');
    expect(page).not.toContain('from "@/components/benchmarks/arena-charts"');
    // The repository is public, so the board, its data and its builder do not ship at all.
    for (const file of [
      "content/benchmarks/model-arena-20260903.json", "lib/model-arena-page-data.ts", "components/benchmarks/arena-charts.tsx",
      "components/benchmarks/arena-charts.module.css", "scripts/benchmarks/build-model-arena-artifact.mjs", "app/arena/page.tsx", "app/arena/opengraph-image.tsx",
    ]) {
      expect(existsSync(new URL(`../${file}`, import.meta.url)), `${file} does not exist`).toBe(false);
    }
    /*
      No decimal literal in this file. Every Edit distance, TEDS score and median on the page is
      a field of the artifact, formatted where it is rendered; a float typed here would be a
      figure with nothing behind it.
    */
    const shipped = page.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
    expect(shipped).not.toMatch(/\b\d+\.\d+\b/);
  });

  it("declares its own address and asks to be indexed", () => {
    expect(benchmarksMetadata.alternates?.canonical).toBe("/benchmarks");
    expect(benchmarksMetadata.openGraph?.url).toBe("/benchmarks");
    expect(benchmarksMetadata.robots).toEqual({ index: true, follow: true });
  });
});
