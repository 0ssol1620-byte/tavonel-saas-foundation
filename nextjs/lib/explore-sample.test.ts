import { createHash } from "node:crypto";
import { readFileSync as read } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SNAPSHOTS,
  SOURCE_DOCUMENTS,
  UNCOMPILED_FILES,
  extractRegions,
} from "../scripts/build-explore-sample.mjs";
import {
  EXPLORE_SAMPLE_BASELINE_DIGEST,
  EXPLORE_SAMPLE_DIGEST,
  EXPLORE_SAMPLE_QUESTIONS,
  EXPLORE_SAMPLE_W1_DIGEST,
  EXPLORE_SAMPLE_W2_DIGEST,
  EXPLORE_SAMPLE_W3_DIGEST,
  exploreSampleAnswers,
  exploreSampleArtifact,
  exploreSampleBaselineArtifact,
  exploreSampleBaselineInputs,
  exploreSampleBaselineWorld,
  exploreSampleDocuments,
  exploreSampleInputs,
  exploreSampleSnapshots,
  exploreSampleSources,
  exploreSampleWorld,
} from "./explore-sample";
import { validateCollectionOcrInput } from "./collection-compiler";
import { markedWindow } from "./ask-evidence-window";
import {
  EVIDENCE_EXCEEDS_ANSWER_LIMIT,
  FALLBACK_ANSWER_CHARACTER_LIMIT,
  answerGroundedQuestion,
  parseChunks,
} from "./grounded-ask";

/** The shape of a catalog entry this file reads. The generator is untyped JavaScript on purpose. */
type SourceDocument = {
  documentId: string;
  representationFilename: string;
  sourceFilename: string;
  representationKind: string;
  /** The declared page set, `null` when every page of the document is compiled. */
  declaredPages: number[] | null;
};

/*
  The Explore page's provenance, checked against the files it claims to come from.

  This is the test the previous sample could not have had. Its `SOURCE.digest` was
  `sha256:3e118d4e...bf1c` and its bbox was `[118, 214, 886, 374]`, for a PDF that was not in
  the repository -- there was nothing to compare them to, which is exactly what made them
  possible to write. Now there is: two official public Form 10-K PDFs, and every number on the
  page traceable back into their committed bytes and selected page geometry.

  The chain each test covers one link of:

     script  ->  committed PDF bytes  ->  extracted regions  ->  compiler  ->  read model  ->  page

  A break anywhere fails here rather than shipping a page that looks authoritative and is not.
*/

const sampleDirectory = fileURLToPath(new URL("../public/explore-sample/", import.meta.url));

function sha256(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function filenameOf(input: { sanitizedKey: string }) {
  return input.sanitizedKey.slice(input.sanitizedKey.lastIndexOf("/") + 1);
}

/*
  Every distinct input across both snapshots.

  Deduplicated by file: W0's one document is also W4's, byte for byte, and the file is what has a
  sha256 and geometry, so the file is what these tests iterate.
*/
const ALL_INPUTS = [...exploreSampleInputs, ...exploreSampleBaselineInputs].filter(
  (input, index, all) => all.findIndex((item) => item.sanitizedKey === input.sanitizedKey) === index,
);
const CATALOG = SOURCE_DOCUMENTS as SourceDocument[];

describe("the public sample is bound to committed filing bytes", () => {
  it("compiles the 2025 annual filing and the four 2026 filings that followed it", () => {
    expect(CATALOG.map((document) => document.documentId)).toEqual([
      "apple-form-10-k",
      "apple-2026-q1-10-q",
      "apple-2026-proxy-def14a",
      "apple-2026-q2-10-q",
      "apple-2026-q3-10-q",
    ]);
    expect(ALL_INPUTS).toHaveLength(CATALOG.length);
    // Five filings, five document identities: a 10-Q is not a version of the 10-K.
    expect(new Set(ALL_INPUTS.map((input) => input.documentId)).size).toBe(CATALOG.length);
    expect(new Set(ALL_INPUTS.map((input) => input.versionKey)).size).toBe(CATALOG.length);
  });

  it("keeps the 2024 filing committed without compiling it into a World", () => {
    /*
      Deleting an acquired source would break the proof chain, so the file stays. It is in no
      snapshot, and this is the assertion that notices if it quietly returns to one.
    */
    expect(UNCOMPILED_FILES).toContain("apple-2024-form-10-k.pdf");
    const compiled = new Set(CATALOG.map((document) => document.representationFilename));
    for (const filename of UNCOMPILED_FILES as string[]) {
      expect(read(`${sampleDirectory}${filename}`).length).toBeGreaterThan(0);
      expect(compiled.has(filename), filename).toBe(false);
    }
  });

  it("binds each input to the sha256 of the file the compiler actually read", () => {
    for (const input of ALL_INPUTS) {
      expect(input.inputSha256).toBe(`sha256:${sha256(read(`${sampleDirectory}${filenameOf(input)}`))}`);
      expect(input.versionKey).toBe(input.inputSha256.replace("sha256:", ""));
    }
  });

  it("keeps the acquired original and the reference render apart, with both digests", () => {
    /*
      §11.3. A 2026 filing's acquired source is an SEC EDGAR HTML primary document; the committed
      PDF beside it is a deterministic render of that document. The record has to carry both
      digests, each hashed here from the file it names, or the page cannot honestly say which of
      the two it is showing.
    */
    let rendered = 0;
    for (const source of exploreSampleSources) {
      expect(source.representationSha256, source.documentId).toBe(
        `sha256:${sha256(read(`${sampleDirectory}${source.representationFilename}`))}`,
      );
      expect(source.originalSha256, source.documentId).toBe(
        `sha256:${sha256(read(`${sampleDirectory}${source.sourceFilename}`))}`,
      );
      if (source.representationKind === "original") {
        expect(source.originalSha256).toBe(source.representationSha256);
        expect(source.renderProfile).toBeNull();
        continue;
      }
      rendered += 1;
      expect(source.representationKind).toBe("reference_render");
      expect(source.originalSha256).not.toBe(source.representationSha256);
      expect(source.sourceMediaType).toBe("text/html");
      expect(source.renderProfile).toBeTruthy();
    }
    expect(rendered).toBe(4);
  });

  it("publishes source provenance for every filing", () => {
    for (const document of exploreSampleDocuments) {
      expect(document.accession, document.documentId).toMatch(/^\d{10}-\d{2}-\d{6}$/);
      expect(document.form, document.documentId).toBeTruthy();
      expect(document.filingDate, document.documentId).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(document.authority, document.documentId).toBe("official");
      expect(document.secHref, document.documentId).toContain("sec.gov");
      // §57: how much of the filing is in the World, never asserted, always measured.
      expect(document.compiledPageCount, document.documentId).toBeGreaterThan(0);
      expect(document.compiledPageCount!, document.documentId).toBeLessThanOrEqual(document.pageCount);
    }
    expect(exploreSampleDocuments[0].sourceLabel).toContain("2025 Form 10-K");
    expect(exploreSampleDocuments[0].accession).toBe("0000320193-25-000079");
  });

  it("compiles all five filings whole, with no page slice declared anywhere", () => {
    /*
      Program §24 and §57. The whole 290-page corpus is compiled: no filing carries a declared
      page slice, and the two constants that used to force one were re-derived from a measurement
      of this corpus rather than raised to make a build pass. This is the test that would notice
      a slice creeping back in, so it asserts the absence rather than a particular slice's shape.
    */
    expect(exploreSampleSources.filter((source) => source.declaredPages !== null)).toEqual([]);
    expect(exploreSampleSources).toHaveLength(5);
    for (const source of exploreSampleSources) {
      expect(source.compiledPages.length, source.documentId).toBeGreaterThan(0);
      // Every compiled page is a page of the document, and no page is counted twice.
      expect(new Set(source.compiledPages).size, source.documentId).toBe(source.compiledPages.length);
      expect(Math.max(...source.compiledPages), source.documentId).toBeLessThanOrEqual(source.pageCount);
    }
    // 290 pages acquired; a page with no text layer produces no region and is not called compiled.
    expect(exploreSampleSources.reduce((total, source) => total + source.pageCount, 0)).toBe(290);
    expect(exploreSampleArtifact.lifecycle).toBe("candidate");
    expect(exploreSampleBaselineArtifact.lifecycle).toBe("candidate");
    // Nothing was dropped: the compiler emitted every candidate it considered.
    const counts = exploreSampleArtifact.validation.counts;
    expect(counts.candidatesConsidered).toBe(
      (counts.topics ?? 0) + (counts.entities ?? 0) + (counts.claims ?? 0),
    );
  });

  it("declares W0-W4 and compiles every one of them", () => {
    /* §25.2 and §24: an intermediate World that is not compiled cannot be shown as a step. */
    const snapshots = SNAPSHOTS as Array<{ id: string; file: string | null; label: string; documentIds: string[] }>;
    expect(snapshots.map((snapshot) => snapshot.id)).toEqual(["w0", "w1", "w2", "w3", "w4"]);
    expect(snapshots.filter((snapshot) => snapshot.file !== null).map((snapshot) => snapshot.id))
      .toEqual(["w0", "w1", "w2", "w3", "w4"]);
    expect(snapshots[0].documentIds).toEqual(["apple-form-10-k"]);
    expect(snapshots[4].documentIds).toEqual(CATALOG.map((document) => document.documentId));
    // Each intermediate World is the previous one plus exactly one arriving filing.
    for (let index = 1; index < snapshots.length; index += 1) {
      expect(snapshots[index].documentIds.slice(0, -1), snapshots[index].id)
        .toEqual(snapshots[index - 1].documentIds);
    }
    /*
      The compiled snapshots are the declared ones, in the declared order, under the labels the
      build script wrote. Two lists of five in two files is one drift away from a timeline whose
      steps are labelled with the wrong filing, so they are compared rather than trusted.
    */
    expect(exploreSampleSnapshots.map((snapshot) => snapshot.id))
      .toEqual(snapshots.map((snapshot) => snapshot.id));
    expect(exploreSampleSnapshots.map((snapshot) => snapshot.label))
      .toEqual(snapshots.map((snapshot) => snapshot.label));
    for (const [index, snapshot] of exploreSampleSnapshots.entries()) {
      expect([...snapshot.inputs.map((input) => input.documentId)].sort(), snapshot.id)
        .toEqual([...snapshots[index].documentIds].sort());
    }
  });

  it("freezes a distinct digest for every one of the five snapshots", () => {
    /*
      §25.4. Five snapshots are five frozen digests, and `build()` throws at import if any of
      them stops matching. Distinctness is asserted separately: two snapshots sharing a digest
      would mean an arriving filing changed nothing, which is a fact worth failing on rather than
      rendering as a step.
    */
    const digests = exploreSampleSnapshots.map((snapshot) => snapshot.world.world.manifestDigest);
    expect(digests).toEqual([
      EXPLORE_SAMPLE_BASELINE_DIGEST,
      EXPLORE_SAMPLE_W1_DIGEST,
      EXPLORE_SAMPLE_W2_DIGEST,
      EXPLORE_SAMPLE_W3_DIGEST,
      EXPLORE_SAMPLE_DIGEST,
    ]);
    expect(new Set(digests).size).toBe(5);
    // Every World is larger than the one it grew out of, because every step adds a filing.
    for (let index = 1; index < exploreSampleSnapshots.length; index += 1) {
      expect(
        exploreSampleSnapshots[index].world.objects.length,
        exploreSampleSnapshots[index].id,
      ).toBeGreaterThan(exploreSampleSnapshots[index - 1].world.objects.length);
    }
  });
});

describe("the geometry was read out of the documents, not written down", () => {
  it.each(ALL_INPUTS.map(filenameOf))("re-extracts %s to the same regions", async (filename) => {
    const input = ALL_INPUTS.find((item) => filenameOf(item) === filename)!;
    const source = CATALOG.find((document) => document.representationFilename === filename)!;
    const extracted = await extractRegions(read(`${sampleDirectory}${filename}`), input.documentId, source.declaredPages);
    const authority = input.regions![0].authority;
    expect(extracted.map((region: object) => ({ ...region, authority }))).toEqual(input.regions);
  }, 15_000);

  it("still satisfies the same input contract the compile API enforces", () => {
    for (const input of ALL_INPUTS) {
      expect(validateCollectionOcrInput(input), filenameOf(input)).not.toBeNull();
    }
  });
});

describe("the World is compiled output", () => {
  it("matches the frozen digest", () => {
    expect(exploreSampleArtifact.manifestDigest).toBe(EXPLORE_SAMPLE_DIGEST);
  });

  it("compiles the baseline snapshot to its own frozen digest", () => {
    /*
      Two frozen digests, because the Change Act compares two Worlds and a comparison is only
      reproducible while both sides are. W0 is not decoration: it is the other half of every
      count `lib/explore-change.ts` derives.
    */
    expect(exploreSampleBaselineArtifact.manifestDigest).toBe(EXPLORE_SAMPLE_BASELINE_DIGEST);
    expect(EXPLORE_SAMPLE_BASELINE_DIGEST).not.toBe(EXPLORE_SAMPLE_DIGEST);
    expect(exploreSampleBaselineWorld.contract.origin).toBe("deterministic_sample");
    expect(exploreSampleBaselineWorld.objects.length).toBeGreaterThan(5);
    // W4 is W0's corpus plus four filings, so it cannot be the smaller World.
    expect(exploreSampleWorld.objects.length).toBeGreaterThan(exploreSampleBaselineWorld.objects.length);
  });

  it("names the runtime that actually ran", () => {
    /*
      Production compiles come back from the Core service with the Core's receipt. This one is
      the TypeScript compiler in this repository, and says so. Labelling it
      `tavonel-foundation-core-deterministic-v1` would be a Core execution claim with no Core
      execution behind it.
    */
    expect(exploreSampleArtifact.coreExecution.runtime).toBe("tavonel-collection-compiler-ts-v1/explore-sample");
    expect(exploreSampleArtifact.coreExecution.runtime).not.toContain("foundation-core-deterministic");
    expect(exploreSampleArtifact.coreExecution.receipt.candidatePromotion).toBe(false);
  });

  it("declares itself a sample in the read model, not only in the chrome", () => {
    expect(exploreSampleWorld.contract.origin).toBe("deterministic_sample");
    expect(exploreSampleWorld.contract.deterministicSample).toBe(true);
    expect(exploreSampleWorld.world.status).toBe("candidate");
  });

  it("grounds every evidence row in a region of a real page", () => {
    expect(exploreSampleWorld.evidence.length).toBeGreaterThan(0);
    for (const evidence of exploreSampleWorld.evidence) {
      const document = exploreSampleDocuments.find((item) => item.documentId === evidence.sourceId);
      expect(document, evidence.id).toBeTruthy();
      expect(evidence.page).toBeGreaterThanOrEqual(1);
      expect(evidence.page).toBeLessThanOrEqual(document!.pageCount);
      const [left, top, right, bottom] = evidence.bbox!;
      expect(left).toBeLessThan(right);
      expect(top).toBeLessThan(bottom);
      expect(bottom).toBeLessThanOrEqual(1000);
      // The excerpt is a slice of the document the compiler was given, not a paraphrase.
      const input = exploreSampleInputs.find((item) => item.documentId === evidence.sourceId)!;
      expect(input.text).toContain(evidence.excerpt);
      expect(evidence.digest).toBe(input.inputSha256);
    }
  });

  it("puts every object it shows on the page behind evidence", () => {
    const shown = exploreSampleWorld.objects.filter((object) => object.type === "Claim" || object.type === "Document");
    expect(shown.length).toBeGreaterThan(5);
    for (const object of shown) {
      expect(object.evidenceRefs.length, object.label).toBeGreaterThan(0);
    }
  });
});

const COMPANY_QUESTION = "What products does Apple's Company Background say it designs and markets?";
const CHUNKS = parseChunks(exploreSampleArtifact);
type SampleCitation = (typeof exploreSampleAnswers)[number]["citations"][number];

/** The cited region's stored text, unnormalized: what its window is a verbatim substring of. */
function rawTextOf(citation: SampleCitation) {
  const matches = CHUNKS.filter(
    (chunk) =>
      chunk.sourceId === citation.sourceId &&
      chunk.pageNumber1 === citation.pageNumber1 &&
      chunk.bbox1000!.join(",") === citation.bbox1000!.join(","),
  );
  expect(matches, `${citation.sourceId} p${citation.pageNumber1}`).toHaveLength(1);
  return matches[0].text;
}

/** The cited region's whole text, whitespace-normalized, for measuring how long the evidence is. */
function fullTextOf(citation: SampleCitation) {
  return rawTextOf(citation).replace(/\s+/g, " ").trim();
}

describe("the Ask panel is answered by the retriever", () => {
  it("carries the retriever's own status, answer, reason and citations for every question", () => {
    expect(exploreSampleAnswers.map((answer) => answer.question)).toEqual([...EXPLORE_SAMPLE_QUESTIONS]);
    for (const answer of exploreSampleAnswers) {
      const direct = answerGroundedQuestion(exploreSampleArtifact, answer.question);
      expect(direct, answer.question).not.toBeNull();
      expect(answer, answer.question).toEqual({
        question: answer.question,
        status: direct!.status,
        answer: direct!.answer,
        reason: direct!.reason,
        citations: direct!.citations,
      });
      // Every prepared question, answered or not, leaves regions a reader can open.
      expect(answer.citations.length, answer.question).toBeGreaterThan(0);
    }
  });

  it("answers every sample question with verbatim windows of its cited regions, never a preview", () => {
    // WO-ASK-0: each excerpt is the stored text at its window; the answer joins them, cut edges marked "…".
    expect(exploreSampleAnswers).toHaveLength(EXPLORE_SAMPLE_QUESTIONS.length);
    for (const answer of exploreSampleAnswers) {
      expect(answer.status, answer.question).toBe("grounded");
      expect(answer.reason, answer.question).toBeNull();
      expect(answer.answer, answer.question).toBe(
        answer.citations.map((citation) => markedWindow(rawTextOf(citation), citation.window)).join("\n\n"),
      );
      expect(answer.answer.length, answer.question).toBeLessThanOrEqual(FALLBACK_ANSWER_CHARACTER_LIMIT);
      for (const citation of answer.citations) {
        const raw = rawTextOf(citation);
        expect(raw.slice(citation.window.start, citation.window.end), answer.question).toBe(citation.excerpt);
        expect(citation.window.regionLength, answer.question).toBe(raw.length);
        expect(citation.excerpt.length, answer.question).toBeLessThanOrEqual(420);
      }
    }
  });

  it("answers the Company Background question, whose evidence exceeds the envelope, with windows marked as such", () => {
    /*
      This question used to abstain with EVIDENCE_EXCEEDS_ANSWER_LIMIT and no text. Its selected
      evidence is still measured here to exceed the fallback answer limit; the answer is now one
      window per cited region, and a window shorter than its region says so through `window`.
    */
    const company = exploreSampleAnswers.find((answer) => answer.question === COMPANY_QUESTION);
    expect(company).toBeTruthy();
    expect(company!.status).toBe("grounded");
    expect(company!.reason).not.toBe(EVIDENCE_EXCEEDS_ANSWER_LIMIT);
    const full = company!.citations.map(fullTextOf);
    const length = full.reduce((total, text) => total + text.length, 0) + 2 * (full.length - 1);
    expect(length).toBeGreaterThan(FALLBACK_ANSWER_CHARACTER_LIMIT);
    expect(company!.citations.some((citation) => citation.window.end - citation.window.start < citation.window.regionLength)).toBe(true);
  });

  it("cites regions that exist in the World, at the same coordinates", () => {
    for (const answer of exploreSampleAnswers) {
      for (const citation of answer.citations) {
        const match = exploreSampleWorld.evidence.find(
          (item) => item.sourceId === citation.sourceId && item.bbox!.join(",") === citation.bbox1000!.join(","),
        );
        expect(match, `${answer.question} -> ${citation.sourceId}`).toBeTruthy();
        expect(match!.page).toBe(citation.pageNumber1);
      }
    }
  });

  it("pins the answer-bearing top region for every public sample question", () => {
    const expected = [
      { sourceId: "apple-2026-q1-10-q", page: 4, bbox: [64, 476, 932, 538], contains: "Research and development 10,887" },
      { sourceId: "apple-2026-q1-10-q", page: 4, bbox: [64, 249, 932, 352], contains: "Net sales: Products $ 113,743" },
      { sourceId: "apple-form-10-k", page: 4, bbox: [30, 291, 971, 380], contains: "designs, manufactures and markets smartphones" },
    ];
    expect(exploreSampleAnswers).toHaveLength(expected.length);
    for (const [index, answer] of exploreSampleAnswers.entries()) {
      const top = answer.citations[0];
      const proof = expected[index];
      expect(top.sourceId, answer.question).toBe(proof.sourceId);
      expect(top.pageNumber1, answer.question).toBe(proof.page);
      expect(top.bbox1000, answer.question).toEqual(proof.bbox);
      expect(top.excerpt, answer.question).toContain(proof.contains);
      expect(top.excerpt.trim(), answer.question).not.toMatch(/^(?:\(\d+\)|table of contents|[●•])/i);
    }
  });
});

/** Comments explain the values that were removed and must not count as the values. */
function strip(source: string) {
  return source
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^[ 	]*\/\/.*$/gm, " ");
}

/*
  The page is now a stage in three acts, so "the component" is a directory.

  The regression these tests exist for did not move: a literal digest, box or page number typed
  into a renderer is a value nothing verified, and it is how `3e118d4e...bf1c` and `p.12` once
  reached a public page for a file that did not exist. Every file that draws the World is read,
  not just the one that used to.
*/
const RENDERERS = [
  "../components/explore/explore-stage.tsx",
  "../components/explore/world-act.tsx",
  "../components/explore/evidence-act.tsx",
  "../components/explore/change-act.tsx",
  "../components/explore/ask-overlay.tsx",
  "../components/explore/technical-details.tsx",
  "../components/world-visual/world-canvas.tsx",
  "../components/world-visual/source-sheet.tsx",
];

describe("the page renders the artifact rather than a copy of it", () => {
  const page = read(fileURLToPath(new URL("../app/explore/page.tsx", import.meta.url)), "utf8");

  it("takes the World as a prop", () => {
    expect(page).toContain("exploreSampleWorld");
    expect(page).toContain("exploreSampleAnswers");
    expect(page).toContain("toVisualWorldModel");
    const canvas = read(fileURLToPath(new URL("../components/world-visual/world-canvas.tsx", import.meta.url)), "utf8");
    expect(canvas).toContain("model.nodes");
  });

  it.each(RENDERERS)("hard-codes no digest, no bbox and no page number in %s", (renderer) => {
    const source = strip(read(fileURLToPath(new URL(renderer, import.meta.url)), "utf8"));
    expect(source).not.toMatch(/sha256:[0-9a-f]{8}/);
    expect(source).not.toMatch(/bbox:\s*"\[/i);
    expect(source).not.toMatch(/\bp\.\d+\b/);
    expect(source).not.toMatch(/\[\s*\d{2,},\s*\d{2,},\s*\d{2,},\s*\d{2,}\s*\]/);
  });
});
