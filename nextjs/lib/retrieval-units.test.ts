import { describe, expect, it } from "vitest";
import { compileCollectionCandidate, type CollectionCandidateArtifact, type CollectionOcrInput, type CollectionOcrRegion } from "./collection-compiler";
import type { GroundedChunk } from "./grounded-ask";
import { compileRetrievalUnits, compileSectionViewUnits } from "./retrieval-units";

function baseInput(documentId: string, versionKey: string, text: string): CollectionOcrInput {
  const sanitizedKey = `immutable/pilot-proof/pilot-proof/${documentId}/${versionKey}/sanitized.pdf`;
  return {
    documentId, versionKey, sanitizedKey,
    ocrJsonKey: `immutable/pilot-proof/pilot-proof/${documentId}/${versionKey}/ocr.json`,
    pageCount: 1, text,
    inputSha256: `sha256:${versionKey}`,
    sourceImmutableKey: sanitizedKey,
  };
}

function buildCandidate() {
  const financeRegions: CollectionOcrRegion[] = [
    {
      regionId: "native-p0001", pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph",
      text: "Quarterly financial revenue increased significantly across the fiscal year.",
      bbox1000: [100, 100, 900, 300], confidence: 1, authority: "official",
    },
    {
      regionId: "native-p0002", pageIndex0: 1, pageNumber1: 2, order: 1, blockType: "paragraph",
      text: "The Board approved the governance compliance policy for the organization.",
      bbox1000: [100, 400, 900, 600], confidence: 1, authority: "informal",
    },
  ];
  const financeInput: CollectionOcrInput = {
    ...baseInput("doc-finance-regions", "d".repeat(64), financeRegions.map((r) => r.text).join("\n")),
    pageCount: 2,
    regions: financeRegions,
  };
  const securityInput = baseInput("doc-security-noregions", "e".repeat(64), "Security access control protects private research evidence.");
  return compileCollectionCandidate([financeInput, securityInput]);
}

describe("compileRetrievalUnits", () => {
  it("compiles one SectionView unit per OCR region and none for a region-less document", () => {
    const { units } = compileRetrievalUnits(buildCandidate(), ["section"]);
    expect(units).toHaveLength(2);
    expect(units.every((unit) => unit.unitType === "section")).toBe(true);
    expect(units.every((unit) => unit.documentId === "doc-finance-regions")).toBe(true);
    expect(units.map((unit) => unit.pageNumber1).sort()).toEqual([1, 2]);
    expect(units.every((unit) => unit.contentDigest.startsWith("sha256:"))).toBe(true);
  });

  it("compiles ClaimView units carrying the exact claim sentence, linked to co-occurring entities", () => {
    const { units } = compileRetrievalUnits(buildCandidate(), ["claim"]);
    expect(units).toHaveLength(2);
    const boardClaim = units.find((unit) => unit.text.startsWith("The Board approved"));
    expect(boardClaim).toBeDefined();
    expect(boardClaim!.pageNumber1).toBe(2);
    expect(boardClaim!.bbox1000).toEqual([100, 400, 900, 600]);
    expect(boardClaim!.entityIds).toHaveLength(1);

    const revenueClaim = units.find((unit) => unit.text.startsWith("Quarterly financial"));
    expect(revenueClaim).toBeDefined();
    expect(revenueClaim!.pageNumber1).toBe(1);
    expect(revenueClaim!.entityIds).toHaveLength(1);
    expect(boardClaim!.entityIds).not.toEqual(revenueClaim!.entityIds);
  });

  it("compiles EntityView units per mention, cross-linked back to claims mentioning that entity", () => {
    const { units } = compileRetrievalUnits(buildCandidate(), ["entity"]);
    expect(units).toHaveLength(2);
    expect(units.map((unit) => unit.text).sort()).toEqual(["Quarterly", "The Board"]);
    for (const unit of units) {
      expect(unit.claimIds).toHaveLength(1);
      expect(unit.evidenceIds).toHaveLength(1);
    }
  });

  it("reports table/event/graph_neighborhood/summary as skipped rather than silently empty", () => {
    const { units, skippedViews } = compileRetrievalUnits(buildCandidate(), ["section", "table", "event"]);
    expect(units.every((unit) => unit.unitType === "section")).toBe(true);
    expect(skippedViews.sort()).toEqual(["event", "table"]);
  });

  it("produces the same units on a repeat compile from the same candidate (deterministic rebuild)", () => {
    const candidate = buildCandidate();
    const first = compileRetrievalUnits(candidate, ["section", "claim", "entity"]);
    const second = compileRetrievalUnits(candidate, ["section", "claim", "entity"]);
    expect(first).toEqual(second);
  });

  it("degrades gracefully on Korean text: SectionView/ClaimView still ground, EntityView stays empty rather than mis-detecting", () => {
    // entitiesFor()'s capitalized-Latin-run regex cannot see Korean script at all — that
    // is a pre-existing collection-compiler.ts limitation (Wave 3's model-backed
    // extractor is the real fix), not something this compiler should paper over with a
    // fabricated entity match. What must not regress is section/claim grounding itself.
    const koreanRegions: CollectionOcrRegion[] = [
      {
        regionId: "native-p0001", pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph",
        text: "삼성전자는 이번 분기 매출이 크게 증가했다고 발표했다.",
        bbox1000: [100, 100, 900, 300], confidence: 1, authority: "official",
      },
    ];
    const koreanInput: CollectionOcrInput = {
      ...baseInput("doc-korean-regions", "f".repeat(64), koreanRegions.map((r) => r.text).join("\n")),
      pageCount: 1,
      regions: koreanRegions,
    };
    const other = baseInput("doc-korean-other", "0".repeat(64), "Unrelated filler document text for cardinality.");
    const candidate = compileCollectionCandidate([koreanInput, other]);

    const sections = compileRetrievalUnits(candidate, ["section"]);
    expect(sections.units).toHaveLength(1);
    expect(sections.units[0].text).toBe("삼성전자는 이번 분기 매출이 크게 증가했다고 발표했다.");
    expect(sections.units[0].pageNumber1).toBe(1);
    expect(sections.units[0].bbox1000).toEqual([100, 100, 900, 300]);

    const claims = compileRetrievalUnits(candidate, ["claim"]);
    expect(claims.units).toHaveLength(1);
    expect(claims.units[0].text).toBe("삼성전자는 이번 분기 매출이 크게 증가했다고 발표했다.");
    expect(claims.units[0].entityIds).toEqual([]);

    const entities = compileRetrievalUnits(candidate, ["entity"]);
    expect(entities.units).toEqual([]);
  });
});

describe("oversize unit text (10-K storage ceiling)", () => {
  const candidate = {
    collectionId: "collection-10k",
    manifestDigest: `sha256:${"a".repeat(64)}`,
  } as unknown as CollectionCandidateArtifact;

  function chunk(text: string): GroundedChunk {
    return {
      chunkId: "chunk-10k",
      logicalId: "chunk-10k",
      text,
      sourceId: "doc-10k",
      sourceVersionId: "b".repeat(64),
      evidenceId: "evidence-10k",
      pageNumber1: 7,
      bbox1000: [10, 20, 990, 980],
      authority: "official",
      authorityTier: "official",
      authorityScore: 1,
      claimIds: [],
      entityIds: [],
      entityNames: [],
      languages: ["en"],
      temporalRefs: [],
      retrievalTerms: [],
    };
  }

  it("keeps a text at exactly the 20,000-character ceiling as one unit", () => {
    const text = "word ".repeat(4_000).trimEnd();
    expect(text.length).toBeLessThanOrEqual(20_000);
    const units = compileSectionViewUnits(candidate, [chunk("x".repeat(20_000))]);
    expect(units).toHaveLength(1);
    expect(units[0].text).toHaveLength(20_000);
  });

  it("splits a text one character past the ceiling instead of failing the write", () => {
    const units = compileSectionViewUnits(candidate, [chunk("x".repeat(20_001))]);
    expect(units).toHaveLength(2);
    expect(units.every((unit) => unit.text.length >= 1 && unit.text.length <= 20_000)).toBe(true);
    expect(new Set(units.map((unit) => unit.unitId)).size).toBe(2);
  });

  it("splits a 45,000-character 10-K region with provenance and content preserved", () => {
    const sentence = "Revenue increased across every reported segment during the fiscal year. ";
    const text = sentence.repeat(650).trimEnd();
    expect(text.length).toBeGreaterThan(45_000);
    const units = compileSectionViewUnits(candidate, [chunk(text)]);
    expect(units.length).toBeGreaterThanOrEqual(3);
    expect(units.every((unit) => unit.text.length >= 1 && unit.text.length <= 20_000)).toBe(true);
    expect(units.every((unit) =>
      unit.documentId === "doc-10k" && unit.pageNumber1 === 7 &&
      unit.evidenceIds.length === 1 && unit.evidenceIds[0] === "evidence-10k")).toBe(true);
    expect(units.map((unit) => unit.text).join(" ").split("Revenue").length - 1).toBe(650);
    expect(new Set(units.map((unit) => unit.unitId)).size).toBe(units.length);
  });

  it("emits no unit for whitespace-only text the storage check would refuse", () => {
    expect(compileSectionViewUnits(candidate, [chunk("   \n  ")])).toEqual([]);
  });
});

describe("compileRetrievalUnits compile-time temporal normalization", () => {
  function buildConversationCandidate() {
    const regions: CollectionOcrRegion[] = [
      {
        regionId: "turn-0", pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph",
        text: "## Session 1 - 1:56 pm on 8 May, 2023",
        bbox1000: [50, 50, 950, 120], confidence: 1, authority: "informal",
      },
      {
        regionId: "turn-1", pageIndex0: 0, pageNumber1: 1, order: 1, blockType: "paragraph",
        text: "D1:2 Melanie: I went to the clinic yesterday for my follow-up visit.",
        bbox1000: [50, 130, 950, 220], confidence: 1, authority: "informal",
      },
      {
        regionId: "turn-2", pageIndex0: 1, pageNumber1: 2, order: 2, blockType: "paragraph",
        text: "## Session 2 - 9:40 am on 15 May, 2023",
        bbox1000: [50, 50, 950, 120], confidence: 1, authority: "informal",
      },
      {
        regionId: "turn-3", pageIndex0: 1, pageNumber1: 2, order: 3, blockType: "paragraph",
        text: "D2:1 Caroline: I met up with friends last Tuesday at the park.",
        bbox1000: [50, 130, 950, 220], confidence: 1, authority: "informal",
      },
    ];
    const convInput: CollectionOcrInput = {
      ...baseInput("doc-conv-1", "a".repeat(64), regions.map((r) => r.text).join("\n")),
      pageCount: 2,
      regions,
    };
    const memoRegion: CollectionOcrRegion[] = [
      {
        regionId: "memo-0", pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph",
        text: "Board approved the budget yesterday and scheduled the review next week.",
        bbox1000: [50, 50, 950, 200], confidence: 1, authority: "official",
      },
    ];
    const memoInput: CollectionOcrInput = {
      ...baseInput("doc-memo-2", "b".repeat(64), memoRegion[0].text),
      pageCount: 1,
      regions: memoRegion,
    };
    return compileCollectionCandidate([convInput, memoInput]);
  }

  it("propagates session heading reference dates across chunks and annotates relative dates when opted in", () => {
    const candidate = buildConversationCandidate();
    const baseline = compileRetrievalUnits(candidate, ["section", "claim"]);
    expect(baseline.units.some((u) => u.text.includes("[2023-05-07]"))).toBe(false);

    const normalized = compileRetrievalUnits(candidate, ["section", "claim"], {
      temporalNormalization: {
        annotateText: true,
        documentReferenceDates: { "doc-memo-2": "2023-05-18" },
      },
    });
    const sectionTexts = normalized.units.filter((u) => u.unitType === "section").map((u) => u.text);
    expect(sectionTexts).toContain("D1:2 Melanie: I went to the clinic yesterday [2023-05-07] for my follow-up visit.");
    expect(sectionTexts).toContain("D2:1 Caroline: I met up with friends last Tuesday [2023-05-09] at the park.");
    expect(sectionTexts).toContain("Board approved the budget yesterday [2023-05-17] and scheduled the review next week [2023-05-22..2023-05-28].");

    const claimTexts = normalized.units.filter((u) => u.unitType === "claim").map((u) => u.text);
    expect(claimTexts.some((t) => t.includes("[2023-05-07]"))).toBe(true);
    expect(claimTexts.some((t) => t.includes("[2023-05-17]"))).toBe(true);

    // Deterministic rebuild with the same options produces identical units and digests
    const repeat = compileRetrievalUnits(candidate, ["section", "claim"], {
      temporalNormalization: {
        annotateText: true,
        documentReferenceDates: { "doc-memo-2": "2023-05-18" },
      },
    });
    expect(repeat).toEqual(normalized);
  });
});

describe("compileSectionViewUnits OCR table label normalization", () => {
  const header = ["SENSOR", "TEST GAS", "BASELINE (ppm NH₃ equiv)", "NH₃ RESPONSE (nA ppm⁻¹)", "Cross Sensitivity (%)"];
  const rows: string[][] = [
    ["1. LiCl/NaCl", "41.3 ppm NH₃/air", "7.6", "63", ""],
    ["", "191 ppm CO/air", "", "", "-0.2"],
    ["", "5% CO₂/air", "", "", "zero"],
    ["", "183 ppm H₂/air", "", "", "zero."],
    ["", "194 ppm SO₂/N₂", "", "", "196"],
    ["", "41.3 ppm NH₃/air", "2.6", "90", ""],
    ["", "191 ppm CO/air", "", "", "0.1"],
    ["", "5% CO₂/air", "", "", "zero"],
    ["2. LiCl/NaCl/I₂", "207 ppm H₂/air", "", "", "-0.1"],
    ["", "194 ppm SO₂/air", "", "", "105"],
    ["", "48.9 ppm NH₃/air", "5.5", "90", ""],
    ["", "195 ppm CO/air", "", "", "Zero"],
    ["3. LiCl/NaCl/I₂/starch", "5% CO₂/air", "", "", "zero"],
    ["", "188 ppm H₂/air", "", "", "Zero"],
    ["", "194 ppm SO₂/air", "", "", "105"],
  ];
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const table = [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
  const regionText = `TABLE 1.\n\n${table}\n\nProse after the table.`;

  function sectionText(text: string): string | undefined {
    const regions: CollectionOcrRegion[] = [{
      regionId: "mistral-p8-b0", pageIndex0: 0, pageNumber1: 8, order: 0, blockType: "paragraph",
      text, bbox1000: [100, 100, 900, 900], confidence: 1, authority: "official",
    }];
    const input: CollectionOcrInput = {
      ...baseInput("doc-qb08", "9".repeat(64), text),
      pageCount: 1,
      regions,
    };
    const units = compileRetrievalUnits(compileCollectionCandidate([input]), ["section"]).units;
    expect(units).toHaveLength(1);
    return units[0]!.text;
  }

  it("re-aligns merged first-column labels when an OCR region becomes a section unit", () => {
    const text = sectionText(regionText)!;
    const dataRows = text.split("\n").filter((row) => row.startsWith("| ") && !row.includes("---"));
    // header + 15 data rows; the label rows are now the group starts (0, 5, 10 of the body).
    expect(dataRows).toHaveLength(16);
    expect(dataRows[1]!.startsWith("| 1. LiCl/NaCl ")).toBe(true);
    expect(dataRows[6]!.startsWith("| 2. LiCl/NaCl/I₂ ")).toBe(true);
    expect(dataRows[11]!.startsWith("| 3. LiCl/NaCl/I₂/starch ")).toBe(true);
    // The two misplaced label rows are emptied, and no other line changed.
    expect(dataRows[9]!.startsWith("|   | 207 ppm H₂/air")).toBe(true);
    expect(dataRows[13]!.startsWith("|   | 5% CO₂/air")).toBe(true);
    // Prose and table header/separator remain byte-for-byte.
    expect(text.startsWith("TABLE 1.\n\n| SENSOR | TEST GAS")).toBe(true);
    expect(text.endsWith("\n\nProse after the table.")).toBe(true);
  });

  it("passes an ordinary markdown table through a section unit byte-for-byte", () => {
    const ordinary = [line(["Name", "Role"]), line(["---", "---"]), line(["Ada", "Lead"]), line(["Grace", "Compiler"])].join("\n");
    expect(sectionText(ordinary)).toBe(ordinary);
  });
});

describe("duplicate unit ids (case-differing entity names in one region)", () => {
  const text = "Part one of the filing reports revenue. PART two of the filing reports revenue. Revenue grew strongly this fiscal year. Revenue grew strongly this fiscal year.";
  const compile = () => compileCollectionCandidate([{
    ...baseInput("doc-case-dupes", "f".repeat(64), text),
    regions: [{
      regionId: "native-p0001", pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph",
      text, bbox1000: [100, 100, 900, 300], confidence: 1, authority: "official",
    }],
  }]);
  const chunkRows = (candidate: CollectionCandidateArtifact) =>
    candidate.package.files.find((file) => file.path === "rag/chunks.jsonl")!.content
      .trim().split("\n").map((line) => JSON.parse(line) as GroundedChunk);
  const expectUniqueIds = (ids: string[]) => expect(new Set(ids).size).toBe(ids.length);

  it("a region naming `Part` and `PART` compiles to one entity unit per id", () => {
    const candidate = compile();
    const [chunk] = chunkRows(candidate);
    // The package itself still repeats the id (its bytes are pinned by frozen digests); the units must not.
    expect(new Set(chunk.entityIds).size).toBeLessThan(chunk.entityIds.length);
    const units = compileRetrievalUnits(candidate, ["section", "claim", "entity"]).units;
    expectUniqueIds(units.map((unit) => unit.unitId));
    expect(units.filter((unit) => unit.unitType === "entity")).toHaveLength(new Set(chunk.entityIds).size);
  });

  it("a package that already repeats ids compiles to unique unit ids, first occurrence kept", () => {
    const candidate = compile();
    const clean = compileRetrievalUnits(candidate, ["section", "claim", "entity"]).units;
    const legacy: CollectionCandidateArtifact = {
      ...candidate,
      package: {
        ...candidate.package,
        files: candidate.package.files.map((file) => file.path !== "rag/chunks.jsonl" ? file : {
          ...file,
          content: chunkRows(candidate).map((row) => JSON.stringify({
            ...row,
            entityIds: [...row.entityIds, ...row.entityIds],
            claimIds: [...row.claimIds, ...row.claimIds],
          })).join("\n") + "\n",
        }),
      },
    };
    const units = compileRetrievalUnits(legacy, ["section", "claim", "entity"]).units;
    expect(units.filter((unit) => unit.unitType === "entity").length).toBeGreaterThan(0);
    expectUniqueIds(units.map((unit) => unit.unitId));
    expect(units.map((unit) => unit.unitId)).toEqual(clean.map((unit) => unit.unitId));
    expect(compileRetrievalUnits(legacy, ["section", "claim", "entity"]).units).toEqual(units);
  });
});
