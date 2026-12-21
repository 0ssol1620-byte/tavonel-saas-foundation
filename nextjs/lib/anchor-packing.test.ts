import { describe, expect, it } from "vitest";
import {
  ANCHOR_PACKING_ANCHOR_K,
  ANCHOR_PACKING_COMPACT_MIN_TOKENS,
  ANCHOR_PACKING_DUP_COSINE_THRESHOLD,
  ANCHOR_PACKING_MIN_COMPACT_ROOM,
  ANCHOR_PACKING_MIN_KEEP,
  ANCHOR_PACKING_MIN_WINDOW_TOKENS,
  ANCHOR_PACKING_PER_UNIT_TOKEN_OVERHEAD,
  ANCHOR_PACKING_TAU_MIN,
  ANCHOR_PACKING_TOKEN_BUDGET,
  anchorPackingTokenCost,
  cosineSimilarity,
  estimateTokenCount,
  isFilingBoilerplate,
  rerankProbability,
  selectAnchorPacked,
  textCosineSimilarity,
  windowTextToTokens,
  type AnchorPackingCandidate,
} from "./anchor-packing";

const candidate = (
  id: string,
  text: string,
  rerankScore: number | null,
  embedding?: number[],
): AnchorPackingCandidate => ({
  id,
  text,
  rerankScore,
  ...(embedding ? { embedding } : {}),
});

describe("anchor packing constants (research Patch 5)", () => {
  it("pins Anchor-3 with tau_min 0.25, cosine 0.88 dedup and a 1,250-token budget", () => {
    expect(ANCHOR_PACKING_ANCHOR_K).toBe(3);
    expect(ANCHOR_PACKING_TAU_MIN).toBe(0.25);
    expect(ANCHOR_PACKING_DUP_COSINE_THRESHOLD).toBe(0.88);
    expect(ANCHOR_PACKING_TOKEN_BUDGET).toBe(1250);
    expect(ANCHOR_PACKING_PER_UNIT_TOKEN_OVERHEAD).toBe(16);
  });
});

describe("cosineSimilarity", () => {
  it("computes cosine similarity for finite vectors", () => {
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 10);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([1, 0], [1, 1])).toBeCloseTo(1 / Math.sqrt(2), 10);
    expect(cosineSimilarity([1, -1], [1, 1])).toBe(0);
  });

  it("is conservative (0) for empty, mismatched, zero or non-finite vectors", () => {
    expect(cosineSimilarity([], [])).toBe(0);
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
    expect(cosineSimilarity([Number.NaN, 1], [1, 0])).toBe(0);
    expect(cosineSimilarity(null, [1, 0])).toBe(0);
    expect(cosineSimilarity(undefined, undefined)).toBe(0);
  });
});

describe("rerankProbability", () => {
  it("treats [0, 1] scores as normalized probabilities and maps raw logits through sigmoid", () => {
    expect(rerankProbability(0.25)).toBe(0.25);
    expect(rerankProbability(0)).toBe(0);
    expect(rerankProbability(1)).toBe(1);
    expect(rerankProbability(2)).toBeCloseTo(1 / (1 + Math.exp(-2)), 10);
    expect(rerankProbability(-2)).toBeCloseTo(1 / (1 + Math.exp(2)), 10);
    expect(rerankProbability(1000)).toBe(1);
    expect(rerankProbability(-1000)).toBe(0);
  });

  it("returns 0 for missing or non-finite scores so they never pass the tau floor", () => {
    expect(rerankProbability(null)).toBe(0);
    expect(rerankProbability(undefined)).toBe(0);
    expect(rerankProbability(Number.NaN)).toBe(0);
    expect(rerankProbability(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("token estimation", () => {
  it("counts CJK characters per character and ASCII text at four characters per token", () => {
    expect(estimateTokenCount("")).toBe(0);
    expect(estimateTokenCount("abcdefgh")).toBe(2);
    expect(estimateTokenCount("계약 해지")).toBe(4);
    expect(estimateTokenCount("hello world")).toBe(3);
    expect(estimateTokenCount("  hello world  ")).toBe(3);
    const text = "notice period is thirty days";
    expect(anchorPackingTokenCost(text)).toBe(
      estimateTokenCount(text) + ANCHOR_PACKING_PER_UNIT_TOKEN_OVERHEAD,
    );
  });

  it("charges Markdown table syntax at text density instead of one token per symbol", () => {
    const table = "|  ($ million) | Three Months Ended June 30, 2023 |\n| --- | --- |\n| **Net sales** | 14,694 |";
    expect(estimateTokenCount(table)).toBe(Math.ceil(table.length / 4));
  });

  it("textCosineSimilarity recognises near-identical token sets and separates distinct text", () => {
    expect(textCosineSimilarity("notice period is thirty days", "notice period is thirty days!")).toBeCloseTo(1, 10);
    expect(textCosineSimilarity("notice period is thirty days", "unrelated appendix content")).toBe(0);
  });
});

describe("selectAnchorPacked", () => {
  const ORTHOGONAL = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
    [1, 1, 0, 0],
    [0, 1, 1, 0],
  ];
  const make = (ids: string[], scores: number[]) =>
    ids.map((id, index) => candidate(
      id,
      `candidate ${id} evidence text about contract clause number ${id}`,
      scores[index]!,
      ORTHOGONAL[index % ORTHOGONAL.length],
    ));

  it("pins the requested anchors first (in anchor order) and defers non-anchors below tau_min", () => {
    const candidates = make(["a1", "a2", "a3", "low", "ok"], [0.9, 0.8, 0.7, 0.2, 0.6]);
    const result = selectAnchorPacked(candidates, { anchorIds: ["a2", "a1", "a3"] });
    expect(result.selectedIds.slice(0, 3)).toEqual(["a2", "a1", "a3"]);
    expect(result.anchorsSelected).toEqual(["a2", "a1", "a3"]);
    expect(result.selectedIds).toEqual(["a2", "a1", "a3", "ok", "low"]);
    expect(result.droppedByTauMinIds).toEqual([]);
  });

  it("anchors bypass tau_min but are still subject to duplicate and budget checks", () => {
    const candidates = [
      candidate("anchor", "anchor text that would otherwise fail the tau floor", 0.1, [1, 0, 0]),
      candidate("low-non-anchor", "low scored non anchor text that must be dropped", 0.1, [0, 1, 0]),
    ];
    const result = selectAnchorPacked(candidates, { anchorIds: ["anchor"], limit: 1 });
    expect(result.selectedIds).toEqual(["anchor"]);
    expect(selectAnchorPacked(candidates, { anchorIds: ["anchor"] }).selectedIds).toEqual(["anchor", "low-non-anchor"]);
  });

  it("treats a non-anchor exactly at tau_min as above the floor and defers one just below it", () => {
    const candidates = [
      candidate("below-floor", "just below the relevance floor text", 0.2499, [0, 1, 0]),
      candidate("at-floor", "exactly at the relevance floor text", 0.25, [1, 0, 0]),
    ];
    const result = selectAnchorPacked(candidates, { tauMin: 0.25 });
    expect(result.selectedIds).toEqual(["at-floor", "below-floor"]);
    const capped = selectAnchorPacked(candidates, { tauMin: 0.25, limit: 1 });
    expect(capped.selectedIds).toEqual(["at-floor"]);
  });

  it("drops cosine near-duplicates at or above the threshold (0.88 default) and keeps distinct units", () => {
    const candidates = [
      candidate("a1", "quarterly revenue was 420 million dollars", 0.95, [1, 0, 0]),
      candidate("duplicate", "quarterly revenue was 420 million dollars again", 0.9, [0.95, 0.3122499, 0]),
      candidate("distinct", "operating margin expanded to 24 percent", 0.7, [0.8, 0.6, 0]),
    ];
    const result = selectAnchorPacked(candidates);
    expect(result.selectedIds).toEqual(["a1", "distinct"]);
    expect(result.droppedByDuplicateIds).toEqual(["duplicate"]);
  });

  it("honours a custom duplicateCosineThreshold boundary (>= means duplicate)", () => {
    const candidates = [
      candidate("a", "alpha text", 0.9, [1, 0]),
      candidate("b", "beta text", 0.8, [0.8, 0.6]), // cosine to a is exactly 0.8
    ];
    expect(selectAnchorPacked(candidates, { duplicateCosineThreshold: 0.8 }).selectedIds).toEqual(["a"]);
    expect(selectAnchorPacked(candidates, { duplicateCosineThreshold: 0.8001 }).selectedIds).toEqual(["a", "b"]);
  });

  it("collapses a near-duplicate pinned anchor to the first anchor", () => {
    const candidates = [
      candidate("a1", "first anchor text for the question", 0.9, [1, 0, 0]),
      candidate("a2", "second anchor near duplicate text", 0.8, [0.95, 0.31, 0]),
      candidate("other", "distinct supporting text", 0.7, [0, 1, 0]),
    ];
    const result = selectAnchorPacked(candidates, { anchorIds: ["a1", "a2"] });
    expect(result.selectedIds).toEqual(["a1", "other"]);
    expect(result.anchorsSelected).toEqual(["a1"]);
    expect(result.droppedByDuplicateIds).toEqual(["a2"]);
  });

  it("packs greedily within the token budget, skipping an oversized unit to fit a later smaller one", () => {
    const anchor = candidate("anchor", "anchor text", 0.9, [1, 0, 0]);
    const big = candidate("big", "very long candidate text ".repeat(40), 0.8, [0, 1, 0]);
    const small = candidate("small", "small text", 0.7, [0, 0, 1]);
    const budget = anchorPackingTokenCost(anchor.text) + anchorPackingTokenCost(small.text);
    const result = selectAnchorPacked([anchor, big, small], { anchorIds: ["anchor"], tokenBudget: budget });
    expect(result.selectedIds).toEqual(["anchor", "small"]);
    expect(result.droppedByBudgetIds).toEqual(["big"]);
    expect(result.usedTokens).toBe(budget);
  });

  it("caps the selection at limit without marking unvisited candidates as budget drops", () => {
    const candidates = make(["a1", "a2", "a3", "a4"], [0.9, 0.8, 0.7, 0.6]);
    const result = selectAnchorPacked(candidates, { anchorIds: ["a1"], limit: 2 });
    expect(result.selectedIds).toEqual(["a1", "a2"]);
    expect(result.droppedByBudgetIds).toEqual([]);
    expect(selectAnchorPacked(candidates, { limit: 0 }).selectedIds).toEqual([]);
  });

  it("falls back to token-frequency cosine when embeddings are unavailable and still drops near-duplicates", () => {
    const candidates = [
      candidate("a1", "notice period is thirty days for termination", 0.95),
      candidate("dup", "notice period is thirty days for termination", 0.9),
      candidate("distinct", "unrelated appendix content about fees", 0.7),
    ];
    const result = selectAnchorPacked(candidates);
    expect(result.selectedIds).toEqual(["a1", "distinct"]);
    expect(result.droppedByDuplicateIds).toEqual(["dup"]);
  });

  it("ignores unknown anchor ids and duplicate candidate ids", () => {
    const candidates = [
      candidate("a", "first text", 0.9, [1, 0]),
      candidate("a", "duplicate id text", 0.1, [0, 1]),
      candidate("b", "second text", 0.8, [0, 1]),
    ];
    const result = selectAnchorPacked(candidates, { anchorIds: ["missing", "b"] });
    expect(result.selectedIds).toEqual(["b", "a"]);
    expect(result.anchorsSelected).toEqual(["b"]);
  });

  it("validates tokenBudget, tauMin, duplicateCosineThreshold and limit bounds", () => {
    const one = [candidate("a", "text", 0.9)];
    expect(() => selectAnchorPacked(one, { tokenBudget: 0 })).toThrow(/tokenBudget/);
    expect(() => selectAnchorPacked(one, { tokenBudget: 12.5 })).toThrow(/tokenBudget/);
    expect(() => selectAnchorPacked(one, { tauMin: 0 })).toThrow(/tauMin/);
    expect(() => selectAnchorPacked(one, { tauMin: 1.1 })).toThrow(/tauMin/);
    expect(() => selectAnchorPacked(one, { duplicateCosineThreshold: 0 })).toThrow(/duplicateCosineThreshold/);
    expect(() => selectAnchorPacked(one, { duplicateCosineThreshold: 1.2 })).toThrow(/duplicateCosineThreshold/);
    expect(() => selectAnchorPacked(one, { limit: -1 })).toThrow(/limit/);
  });
});

// Shape of the Wave 2 canary regression: 9 of 20 questions packed the three anchors
// (cover page, signatures, exhibit list) and nothing else, because every non-anchor
// scored under 0.25 on bge-reranker-base. Scores and texts here are synthetic.
describe("selectAnchorPacked below-floor backfill (9/20 canary regression)", () => {
  const anchorIds = ["cover", "signatures", "exhibits"];
  const pool = (lowCount: number): AnchorPackingCandidate[] => [
    candidate("cover", "form 8-k cover page", 0.9),
    candidate("signatures", "signed by the authorized officer", 0.8),
    candidate("exhibits", "third reranked anchor passage", 0.7),
    ...Array.from({ length: lowCount }, (_, i) => candidate(`low${i}`, `unrelated${i} passage${i} body${i}`, 0.2 - i * 0.001)),
  ];

  it("fills the top-10 floor instead of returning only the anchors", () => {
    const result = selectAnchorPacked(pool(129), { anchorIds, limit: 10 });
    expect(result.selectedIds).toEqual([...anchorIds, "low0", "low1", "low2", "low3", "low4", "low5", "low6"]);
    expect(result.anchorsSelected).toEqual(anchorIds);
    expect(result.droppedByTauMinIds).toHaveLength(122);
  });

  it("backfills in the supplied MMR order, then rank order", () => {
    const result = selectAnchorPacked(pool(8), { anchorIds, limit: 6, backfillIds: ["cover", "low5", "low2"] });
    expect(result.selectedIds).toEqual([...anchorIds, "low5", "low2", "low0"]);
  });

  it("fills two surviving slots back up when anchors collapse as duplicates", () => {
    const candidates = [
      candidate("a1", "wheel drive assembly", 0.9),
      candidate("a2", "wheel drive assembly", 0.8),
      candidate("a3", "wheel drive assembly", 0.7),
      ...pool(20).slice(3),
    ];
    const result = selectAnchorPacked(candidates, { anchorIds: ["a1", "a2", "a3"], limit: 10 });
    expect(result.selectedIds).toHaveLength(10);
    expect(result.droppedByDuplicateIds).toEqual(["a2", "a3"]);
  });

  it("fills non-preferred candidates at or above the floor before non-preferred ones below it", () => {
    const candidates = [...pool(2), candidate("strong", "directly answering passage", 0.6)];
    const result = selectAnchorPacked(candidates, { anchorIds, limit: 5 });
    expect(result.selectedIds).toEqual([...anchorIds, "strong", "low0"]);
  });

  it("packs caller-preferred ids ahead of the tau floor", () => {
    const candidates = [...pool(2), candidate("strong", "directly answering passage", 0.6)];
    const result = selectAnchorPacked(candidates, { anchorIds, limit: 5, backfillIds: ["low1"] });
    expect(result.selectedIds).toEqual([...anchorIds, "low1", "strong"]);
    expect(result.droppedByTauMinIds).toEqual(["low0"]);
  });

  it("keeps duplicate and budget gates on backfill, without double-counting drops", () => {
    const candidates = [
      ...pool(0),
      candidate("copy", "third reranked anchor passage", 0.1),
      candidate("big", "very long low scored text ".repeat(80), 0.1),
      candidate("fits", "short distinct note", 0.1),
    ];
    const result = selectAnchorPacked(candidates, { anchorIds, limit: 10, tokenBudget: 100 });
    expect(result.selectedIds).toEqual([...anchorIds, "fits"]);
    expect(result.droppedByDuplicateIds).toEqual(["copy"]);
    expect(result.droppedByBudgetIds).toEqual(["big"]);
    expect(result.droppedByTauMinIds).toEqual([]);
    expect(result.usedTokens).toBeLessThanOrEqual(100);
  });

  it("backfills up to the minimum keep when no limit is set", () => {
    expect(selectAnchorPacked(pool(30), { anchorIds }).selectedIds).toHaveLength(ANCHOR_PACKING_MIN_KEEP);
  });
});

/*
  Wave 2 R1 canary, q-d06 (Amcor 8-K): the three reranker anchors were the cover page, the signature
  block and the Item 9.01 exhibit list, every other candidate fell under tau_min, and the reader never
  saw Item 8.01. Unit openings follow the canary record; the rest is synthetic.
*/
const COVER = "# UNITED STATES\nSECURITIES AND EXCHANGE COMMISSION\nWashington, D.C. 20549\n# FORM 8-K\nCURRENT REPORT\nPursuant to Section 13 or 15(d) of the Securities Exchange Act of 1934\nDate of Report: July 1, 2022\nAMCOR PLC";
const SIGNATURES = "# SIGNATURES\nPursuant to the requirements of the Securities Exchange Act of 1934, the registrant has duly caused this report to be signed on its behalf by the undersigned hereunto duly authorized.";
const EXHIBITS = "Item 9.01\nFinancial Statements and Exhibits.\n|  Exhibit No. | Description  |\n| --- | --- |\n|  4.1 | Indenture, dated as of April 28, 2016 |\n|  4.7 | First Supplemental Indenture, dated as of June 30, 2022 |";
const ITEM_801 = "Item 8.01\nOther Events.\nOn June 30, 2022, Amcor Finance (USA), Inc. (the \"Former Issuer\") and Amcor Flexibles North America, Inc. (the \"Substitute Issuer\") entered into supplemental indentures to substitute the Substitute Issuer for the Former Issuer.";
const CHECKBOX_SHORT = "Check the appropriate box below if the Form 8-K filing is intended to simultaneously satisfy the filing obligation of the registrant under any of the following provisions:";
const CHECKBOX = `${CHECKBOX_SHORT}
Written communications pursuant to Rule 425 under the Securities Act (17 CFR 230.425)
□ Soliciting material pursuant to Rule 14a-12 under the Exchange Act (17 CFR 240.14a-12)
Pre-commencement communications pursuant to Rule 14d-2(b) under the Exchange Act (17 CFR 240.14d-2(b))
Pre-commencement communications pursuant to Rule 13e-4(c) under the Exchange Act (17 CFR 240.13e-4(c))
Securities registered pursuant to Section 12(b) of the Act:`;
const DATE_LINE = "Date of Report (Date of earliest event reported): July 1, 2022 (June 30, 2022)";

const amcor = [
  candidate("cover", COVER, 0.21),
  candidate("signatures", SIGNATURES, 0.18),
  candidate("exhibits", EXHIBITS, 0.16),
  candidate("item-801", ITEM_801, 0.12),
];
const anchorIds = ["cover", "signatures", "exhibits"];

describe("anchor packing on boilerplate-heavy filings", () => {
  it("packs the substantive Item text when every anchor is filing boilerplate", () => {
    const result = selectAnchorPacked(amcor, { anchorIds, limit: 3 });
    expect(result.selectedIds[0]).toBe("item-801");
  });

  it("deprioritizes boilerplate without discarding it when slots and budget remain", () => {
    const result = selectAnchorPacked(amcor, { anchorIds, limit: 10 });
    expect(result.selectedIds).toEqual(["item-801", "cover", "signatures", "exhibits"]);
  });

  it("promotes one substitute per boilerplate anchor, best reranker score first", () => {
    const result = selectAnchorPacked(
      [
        ...amcor.slice(0, 3),
        candidate("weak", "The notes are unsecured obligations ranking equally with other debt.", 0.01),
        candidate("item-801", ITEM_801, 0.12),
        candidate("stub", "Amcor Pty Ltd", 0.2),
      ],
      { anchorIds: ["cover"], limit: 2 },
    );
    expect(result.selectedIds).toEqual(["item-801", "cover"]);
  });

  it("leaves the order alone when there is no substantive candidate", () => {
    const result = selectAnchorPacked(amcor.slice(0, 3), { anchorIds });
    expect(result.selectedIds).toEqual(anchorIds);
  });

  it("packs demoted boilerplate after preferred substantive units so it cannot preempt their budget", () => {
    const bigCover = candidate(
      "cover",
      `# UNITED STATES\nSECURITIES AND EXCHANGE COMMISSION\n${"cover page registrant information ".repeat(60)}`,
      0.95,
    );
    const item = candidate("item-801", ITEM_801, 0.4);
    const coverCost = anchorPackingTokenCost(bigCover.text);
    const itemCost = anchorPackingTokenCost(item.text);
    // Fits either unit alone, but not both together: with the old ordering the
    // demoted anchor went first, took the budget and dropped Item 8.01.
    const tokenBudget = Math.max(coverCost, itemCost) + Math.floor(Math.min(coverCost, itemCost) / 2);
    const result = selectAnchorPacked([bigCover, item], {
      anchorIds: ["cover"],
      backfillIds: ["item-801"],
      tokenBudget,
      limit: 10,
    });
    expect(result.selectedIds).toEqual(["item-801"]);
    expect(result.droppedByBudgetIds).toEqual(["cover"]);
    expect(result.usedTokens).toBe(itemCost);
  });
});

describe("isFilingBoilerplate", () => {
  it("recognizes cover pages, signature blocks, exhibit lists, checkbox framing and Date of Report lines", () => {
    for (const text of [COVER, SIGNATURES, EXHIBITS, CHECKBOX, CHECKBOX_SHORT, DATE_LINE]) {
      expect(isFilingBoilerplate(text)).toBe(true);
    }
    expect(isFilingBoilerplate(`# ${CHECKBOX_SHORT}`)).toBe(true);
  });

  it("keeps substantive text, including units that merely open like boilerplate", () => {
    expect(isFilingBoilerplate(ITEM_801)).toBe(false);
    expect(isFilingBoilerplate(`${COVER}\n${ITEM_801}`)).toBe(false);
    expect(isFilingBoilerplate(`${EXHIBITS}\n${ITEM_801}`)).toBe(false);
    expect(isFilingBoilerplate(`${CHECKBOX_SHORT}\n${ITEM_801}`)).toBe(false);
    expect(isFilingBoilerplate(`${DATE_LINE}\n${ITEM_801}`)).toBe(false);
    expect(isFilingBoilerplate(`${DATE_LINE}\nOn June 30, 2022, the Company completed the offering.`)).toBe(false);
    expect(isFilingBoilerplate("The Date of Report was filed on July 1, 2022.")).toBe(false);
    expect(isFilingBoilerplate(`Item 9.01\nFinancial Statements and Exhibits.\n${"The acquired business reported revenue growth. ".repeat(8)}`)).toBe(false);
    expect(isFilingBoilerplate("Signatures of the parties were exchanged at closing.")).toBe(false);
  });
});

/*
  Wave 2 R2 q-d06 (Amcor 8-K) cost shape: the top reranked units were cover
  (631 chars), signatures (295), Item 9.01 exhibit list (1,945), 8-K checkbox
  framing (612, 171) and the Date of Report line (78), while the gold-exact
  Item 8.01 unit is 2,084 chars. Openings follow the recorded units; padding is
  synthetic and sized so the #504 token costs match the recorded run
  (174, 90, 503, 169, 59, 36, 537, 192, 151).
*/
describe("q-d06 filing framing vs Item 8.01 (Wave 2 R2 shape)", () => {
  const fit = (prefix: string, filler: string, length: number): string => {
    const text = prefix + filler.repeat(Math.ceil(length / filler.length) + 1);
    return text.slice(0, length).replace(/\s$/, "x");
  };
  const exhibitTable = (length: number): string => {
    let text = "Item 9.01\nFinancial Statements and Exhibits.\n| Exhibit No. | Description |\n| --- | --- |\n";
    let index = 1;
    while (text.length < length) {
      text += `| 4.${index} | Supplemental Indenture Exhibit ${index}, dated as of June 30, 2022. |\n`;
      index += 1;
    }
    return text.slice(0, length).replace(/\s$/, "x");
  };

  const cover = candidate("1539adcf", fit(COVER, "registrant cover page information ", 631), 0.95);
  const signatures = candidate("f0e33f34", fit(SIGNATURES, "authorized officer signature block ", 295), 0.94);
  const exhibits = candidate("e1305f3f", exhibitTable(1945), 0.93);
  const checkbox = candidate("2fc96490", fit(CHECKBOX, "securities registered pursuant to the act ", 612), 0.92);
  const dateLine = candidate("1e5c53ef", DATE_LINE, 0.91);
  const checkboxShort = candidate("ad810a5a", CHECKBOX_SHORT, 0.90);
  const item801 = candidate("e2c1ffae", fit(ITEM_801, "The Substitute Issuer assumes the covenants of the Former Issuer. ", 2084), 0.55);
  const indenture = candidate("d7bb21d7", fit("The First Supplemental Indenture supplements the base indenture governing the notes. ", "guarantee trustee principal interest terms ", 702), 0.60);
  const exhibit47 = candidate("19717c1a", fit("Exhibit 4.7 First Supplemental Indenture dated as of June 30, 2022. ", "schedule supplemental indenture execution page ", 537), 0.50);

  const costs: Record<string, number> = {
    "1539adcf": 174,
    "f0e33f34": 90,
    "e1305f3f": 503,
    "2fc96490": 169,
    "1e5c53ef": 36,
    "ad810a5a": 59,
    "e2c1ffae": 537,
    "d7bb21d7": 192,
    "19717c1a": 151,
  };
  const candidates = [cover, signatures, exhibits, checkbox, dateLine, checkboxShort, item801, indenture, exhibit47];

  it("matches the recorded #504 unit costs and classifies all six framing units as boilerplate", () => {
    for (const entry of candidates) expect(anchorPackingTokenCost(entry.text)).toBe(costs[entry.id]);
    for (const framing of [cover, signatures, exhibits, checkbox, dateLine, checkboxShort]) {
      expect(isFilingBoilerplate(framing.text)).toBe(true);
    }
    for (const substantive of [item801, indenture, exhibit47]) {
      expect(isFilingBoilerplate(substantive.text)).toBe(false);
    }
  });

  it("packs the gold-exact Item 8.01 unit ahead of demoted boilerplate within the 1,250-token budget", () => {
    const result = selectAnchorPacked(candidates, {
      anchorIds: ["1539adcf", "f0e33f34", "e1305f3f"],
      backfillIds: ["e2c1ffae", "d7bb21d7", "19717c1a"],
      tokenBudget: ANCHOR_PACKING_TOKEN_BUDGET,
      tauMin: ANCHOR_PACKING_TAU_MIN,
      limit: 10,
    });
    expect(result.usedTokens).toBeLessThanOrEqual(ANCHOR_PACKING_TOKEN_BUDGET);
    expect(result.selectedIds).toContain("e2c1ffae");
    // The three substantive substitutes are promoted instead of checkbox/date framing.
    expect(result.anchorsSelected.slice(0, 3)).toEqual(["d7bb21d7", "e2c1ffae", "19717c1a"]);
    // The large demoted exhibit list no longer enters the anchor set ahead of preferred.
    expect(result.droppedByBudgetIds).toContain("e1305f3f");
    expect(result.selectedIds.indexOf("e2c1ffae")).toBeLessThan(
      Math.max(
        result.selectedIds.indexOf("f0e33f34"),
        result.selectedIds.indexOf("1539adcf"),
      ),
    );
  });
});

/*
  q-a10 (Wave 2 R1): "In FIG. 1, what numerals label the brake pedal, master cylinder and
  wheels R and F?" The run packed 9 units (1 anchor, 135 dropped by tau_min, 6 by cosine,
  0 by budget) and lost the passage naming wheels 14 and 15. The sentences below are written
  after the saved 120-character prefixes; scores and vectors are synthetic, because the run
  recorded neither per unit.
*/
describe("figure/callout unit retention (q-a10 shape)", () => {
  const stubA = candidate("stub-a", "This condition is shown in FIG.", 0.9, [1, 0, 0, 0]);
  const stubB = candidate("stub-b", "This situation is shown in FIG.", 0.8, [0.99, 0.14, 0, 0]);
  const released = candidate(
    "released",
    "When the brake pedal 1 is released, the pressure in the master cylinder 2 drops.",
    0.6,
    [0, 1, 0, 0],
  );
  const wheels = candidate(
    "wheels-14-15",
    "When the first and second wheels 14 and 15 are braking without slipping, the system is as shown.",
    0.04,
    [0, 0, 1, 0],
  );

  it("backfills a below-tau callout passage into unused slots", () => {
    const result = selectAnchorPacked([stubA, released, wheels], { anchorIds: ["stub-a"], limit: 10 });
    expect(result.selectedIds).toEqual(["stub-a", "released", "wheels-14-15"]);
    expect(result.droppedByTauMinIds).toEqual([]);
  });

  it("ranks every above-tau candidate ahead of backfill, even one listed earlier", () => {
    const result = selectAnchorPacked([stubA, wheels, released], { anchorIds: ["stub-a"], limit: 2 });
    expect(result.selectedIds).toEqual(["stub-a", "released"]);
    expect(result.droppedByTauMinIds).toEqual(["wheels-14-15"]);
  });

  it("still applies cosine dedup and the token budget to backfilled candidates", () => {
    const duplicate = candidate("low-dup", "This case is shown in FIG.", 0.05, [1, 0, 0, 0]);
    const tokenBudget = anchorPackingTokenCost(stubA.text);
    const result = selectAnchorPacked([stubA, duplicate, wheels], { anchorIds: ["stub-a"], tokenBudget });
    expect(result.selectedIds).toEqual(["stub-a"]);
    expect(result.droppedByDuplicateIds).toEqual(["low-dup"]);
    expect(result.droppedByBudgetIds).toEqual(["wheels-14-15"]);
    expect(result.droppedByTauMinIds).toEqual([]);
  });

  it("keeps a near-duplicate callout passage that carries reference numerals the stub lacks", () => {
    const callout = candidate(
      "wheels-callout",
      "When the first and second wheels 14 and 15 are braking without slipping, the system is as shown.",
      0.6,
      [0.99, 0.14, 0, 0],
    );
    const result = selectAnchorPacked([stubA, released, callout], { anchorIds: ["stub-a"], limit: 10 });
    expect(result.selectedIds).toEqual(["stub-a", "released", "wheels-callout"]);
    expect(result.droppedByDuplicateIds).toEqual([]);
  });

  it("still collapses figure stubs that add no numeral", () => {
    const result = selectAnchorPacked([stubA, stubB], { anchorIds: ["stub-a", "stub-b"] });
    expect(result.selectedIds).toEqual(["stub-a"]);
    expect(result.droppedByDuplicateIds).toEqual(["stub-b"]);
  });

  it("keeps a near-duplicate that introduces reference numerals, anchor or not", () => {
    const generic = candidate("generic", "The wheels 14 are braking normally.", 0.9, [0, 0, 1, 0]);
    const other = candidate("other-wheel", "The wheels 15 are braking normally.", 0.8, [0, 0, 1, 0]);
    for (const anchorIds of [["generic"], ["generic", "other-wheel"]]) {
      const result = selectAnchorPacked([generic, other], { anchorIds });
      expect(result.selectedIds).toEqual(["generic", "other-wheel"]);
    }
  });

  it("treats FIG. 2a and FIG. 2b as different references, and a numeral subset as a duplicate", () => {
    const a = candidate("fig-2a", "Refer to FIG. 2a for brake 12.", 0.9, [1, 0]);
    const b = candidate("fig-2b", "Refer to FIG. 2b for brake 12.", 0.8, [1, 0]);
    const subset = candidate("subset", "Refer to the figure for brake 12.", 0.7, [1, 0]);
    expect(selectAnchorPacked([a, b, subset]).selectedIds).toEqual(["fig-2a", "fig-2b"]);
  });
});

/*
  Wave 2 R2 q-a10: PR #487 backfilled below-tau candidates only into slots left
  after every above-tau candidate had been packed. Eight non-anchor passages
  (several content-free "FIG." stubs) cleared tau_min = 0.25 and took eight of
  ten slots (1 anchor + 8 above tau + 1 MMR backfill = 10, 134 dropped by tau,
  6 by cosine, 0 by budget), so the single backfill slot went to the first
  deferred MMR pick and the wheel 14/15 passages (below tau, next in MMR order)
  never reached the reader.
*/
describe("preferred order vs tau floor (Wave 2 R2 q-a10 regression)", () => {
  const basis = (index: number): number[] => Array.from({ length: 16 }, (_, slot) => (slot === index ? 1 : 0));
  const filler = (id: string, index: number, score: number) =>
    candidate(id, `above-floor FIG. passage ${id} without reference numerals`, score, basis(index));
  const fillers = Array.from({ length: 8 }, (_, index) => filler(`filler-${index + 1}`, index, 0.4));
  const anchor = candidate("anchor", "This condition is shown in FIG.", 0.9, basis(8));
  const bridge = candidate(
    "bridge",
    "The system is now in position to operate normally during a subsequent braking operation.",
    0.2,
    basis(9),
  );
  const wheels = [
    candidate("wheels-77c28e95", "When the brake pedal 1 is released, the pressure in the master cylinder 2 drops.", 0.04, basis(10)),
    candidate("wheels-7ae5a274", "With both wheel brakes 12 and 13 being in the anti-lock mode.", 0.04, basis(11)),
    candidate("wheels-eb8db5b4", "When the first and second wheels 14 and 15 are in the normal braking operation without any slipping.", 0.04, basis(12)),
  ];
  // The MMR top-10 order: anchor, two above-tau picks, one deferred bridge, the
  // three below-tau wheel passages, then three more above-tau picks.
  const preferredIds = [
    "anchor",
    "filler-1",
    "filler-2",
    "bridge",
    "wheels-77c28e95",
    "wheels-7ae5a274",
    "wheels-eb8db5b4",
    "filler-3",
    "filler-4",
    "filler-5",
  ];
  const candidates = [anchor, ...fillers, bridge, ...wheels];

  it("packs caller-preferred below-tau drawing units ahead of non-preferred above-tau fillers", () => {
    const result = selectAnchorPacked(candidates, {
      anchorIds: ["anchor"],
      backfillIds: preferredIds,
      limit: 10,
    });
    expect(result.selectedIds).toEqual(preferredIds);
    expect(result.selectedIds).toEqual(expect.arrayContaining(wheels.map((wheel) => wheel.id)));
    expect(result.anchorsSelected).toEqual(["anchor"]);
    expect(result.droppedByTauMinIds).toEqual([]);
  });

  it("still drops non-preferred above-tau fillers once the preferred order fills the limit", () => {
    const result = selectAnchorPacked(candidates, {
      anchorIds: ["anchor"],
      backfillIds: preferredIds,
      limit: 10,
    });
    expect(result.selectedIds).not.toContain("filler-6");
    expect(result.selectedIds).not.toContain("filler-7");
    expect(result.selectedIds).not.toContain("filler-8");
  });

  it("applies duplicate and budget gates to caller-preferred ids", () => {
    const duplicate = candidate(
      "preferred-dup",
      "This condition is shown in FIG.",
      0.5,
      basis(8),
    );
    const oversized = candidate(
      "preferred-big",
      `wheels 14 and 15 ${"very long drawing description ".repeat(80)}`,
      0.5,
      basis(13),
    );
    const result = selectAnchorPacked(
      [anchor, duplicate, oversized, wheels[0]!],
      {
        anchorIds: ["anchor"],
        backfillIds: ["preferred-dup", "preferred-big", "wheels-77c28e95"],
        limit: 10,
        tokenBudget: anchorPackingTokenCost(anchor.text) + anchorPackingTokenCost(wheels[0]!.text),
      },
    );
    expect(result.selectedIds).toEqual(["anchor", "wheels-77c28e95"]);
    expect(result.droppedByDuplicateIds).toEqual(["preferred-dup"]);
    expect(result.droppedByBudgetIds).toEqual(["preferred-big"]);
  });

  it("keeps non-preferred backfill in rank order and ignores unknown or repeated preferred ids", () => {
    const first = candidate("first", "first deferred passage with distinct wording", 0.1, basis(14));
    const second = candidate("second", "second deferred passage with other wording", 0.1, basis(15));
    const result = selectAnchorPacked([anchor, first, second], {
      anchorIds: ["anchor"],
      backfillIds: ["missing", "anchor", "second", "second"],
      limit: 3,
    });
    expect(result.selectedIds).toEqual(["anchor", "second", "first"]);
  });
});

/*
  Wave 2 R2 q-d05 (Amcor FY2023 results): the rank-3 anchor was a 2,672-character
  Markdown financial statement table. The old per-symbol estimator charged it
  1,104 tokens, so with two prose anchors (447 tokens) it was dropped
  (1,551 > 1,250) and shorter prose filled the budget to 1,241 tokens; five
  financial table units were lost. Opening lengths and Markdown density follow
  the recorded units; text, vectors and scores are synthetic.
*/
describe("table unit retention under the packing budget (q-d05 shape)", () => {
  const prose = (seed: string, length: number): string => {
    let text = "";
    while (text.length < length) text += `${seed} revenue commentary for the fiscal year ended June 30 2023. `;
    return text.slice(0, length).trimEnd();
  };
  const table = (label: string, rows: number): string => [
    `|  ($ million) | ${label} |   |   |   |`,
    "| --- | --- | --- | --- | --- |",
    ...Array.from({ length: rows }, (_, index) =>
      `|  **Line item ${label} ${index}** | **${100 + index}** | ${200 + index} | **${(index * 1.25).toFixed(1)}** | ${index % 2 === 0 ? "—" : "(5)"} |`),
  ].join("\n");

  const about = candidate("about", prose("Amcor packaging overview", 727), 0.9, [1, 0, 0, 0, 0]);
  const quarter = candidate("quarter", prose("June quarter net sales", 664), 0.85, [0, 1, 0, 0, 0]);
  const tableAnchor = candidate("table", table("quarterly", 41), 0.8, [0, 0, 1, 0, 0]);
  const proseAfter = candidate("prose", prose("comparable constant currency", 620), 0.7, [0, 0, 0, 1, 0]);
  const laterTable = candidate("later-table", table("annual", 27), 0.6, [0, 0, 0, 0, 1]);

  it("keeps the rank-3 table anchor inside the default budget", () => {
    const candidates = [about, quarter, tableAnchor, proseAfter, laterTable];
    const costs = new Map(candidates.map((entry) => [entry.id, anchorPackingTokenCost(entry.text)]));
    expect(costs.get("about")! + costs.get("quarter")! + costs.get("table")!).toBeLessThanOrEqual(
      ANCHOR_PACKING_TOKEN_BUDGET,
    );
    expect(costs.get("table")!).toBeLessThan(1000);

    const result = selectAnchorPacked(candidates, {
      anchorIds: ["about", "quarter", "table"],
      limit: 10,
    });
    expect(result.selectedIds).toEqual(["about", "quarter", "table", "prose"]);
    expect(result.anchorsSelected).toEqual(["about", "quarter", "table"]);
    expect(result.droppedByBudgetIds).toEqual(["later-table"]);
    expect(result.usedTokens).toBeLessThanOrEqual(ANCHOR_PACKING_TOKEN_BUDGET);
  });

  it("still rejects a table unit that cannot fit the remaining budget", () => {
    const exactBudget = anchorPackingTokenCost(about.text)
      + anchorPackingTokenCost(quarter.text)
      + anchorPackingTokenCost(tableAnchor.text);
    const result = selectAnchorPacked([about, quarter, tableAnchor, laterTable], {
      anchorIds: ["about", "quarter", "table"],
      tokenBudget: exactBudget,
      limit: 10,
    });
    expect(result.selectedIds).toEqual(["about", "quarter", "table"]);
    expect(result.droppedByBudgetIds).toEqual(["later-table"]);
  });
});

/*
  Wave 2 R2 q-a10: PR #487 backfilled below-tau candidates only into slots left
  after every above-tau candidate had been packed. Eight non-anchor passages
  (several content-free "FIG." stubs) cleared tau_min = 0.25 and took eight of
  ten slots (1 anchor + 8 above tau + 1 MMR backfill = 10, 134 dropped by tau,
  6 by cosine, 0 by budget), so the single backfill slot went to the first
  deferred MMR pick and the wheel 14/15 passages (below tau, next in MMR order)
  never reached the reader.
*/
describe("preferred order vs tau floor (Wave 2 R2 q-a10 regression)", () => {
  const basis = (index: number): number[] => Array.from({ length: 16 }, (_, slot) => (slot === index ? 1 : 0));
  const filler = (id: string, index: number, score: number) =>
    candidate(id, `above-floor FIG. passage ${id} without reference numerals`, score, basis(index));
  const fillers = Array.from({ length: 8 }, (_, index) => filler(`filler-${index + 1}`, index, 0.4));
  const anchor = candidate("anchor", "This condition is shown in FIG.", 0.9, basis(8));
  const bridge = candidate(
    "bridge",
    "The system is now in position to operate normally during a subsequent braking operation.",
    0.2,
    basis(9),
  );
  const wheels = [
    candidate("wheels-77c28e95", "When the brake pedal 1 is released, the pressure in the master cylinder 2 drops.", 0.04, basis(10)),
    candidate("wheels-7ae5a274", "With both wheel brakes 12 and 13 being in the anti-lock mode.", 0.04, basis(11)),
    candidate("wheels-eb8db5b4", "When the first and second wheels 14 and 15 are in the normal braking operation without any slipping.", 0.04, basis(12)),
  ];
  // The MMR top-10 order: anchor, two above-tau picks, one deferred bridge, the
  // three below-tau wheel passages, then three more above-tau picks.
  const preferredIds = [
    "anchor",
    "filler-1",
    "filler-2",
    "bridge",
    "wheels-77c28e95",
    "wheels-7ae5a274",
    "wheels-eb8db5b4",
    "filler-3",
    "filler-4",
    "filler-5",
  ];
  const candidates = [anchor, ...fillers, bridge, ...wheels];

  it("packs caller-preferred below-tau drawing units ahead of non-preferred above-tau fillers", () => {
    const result = selectAnchorPacked(candidates, {
      anchorIds: ["anchor"],
      backfillIds: preferredIds,
      limit: 10,
    });
    expect(result.selectedIds).toEqual(preferredIds);
    expect(result.selectedIds).toEqual(expect.arrayContaining(wheels.map((wheel) => wheel.id)));
    expect(result.anchorsSelected).toEqual(["anchor"]);
    expect(result.droppedByTauMinIds).toEqual([]);
  });

  it("still drops non-preferred above-tau fillers once the preferred order fills the limit", () => {
    const result = selectAnchorPacked(candidates, {
      anchorIds: ["anchor"],
      backfillIds: preferredIds,
      limit: 10,
    });
    expect(result.selectedIds).not.toContain("filler-6");
    expect(result.selectedIds).not.toContain("filler-7");
    expect(result.selectedIds).not.toContain("filler-8");
  });

  it("applies duplicate and budget gates to caller-preferred ids", () => {
    const duplicate = candidate(
      "preferred-dup",
      "This condition is shown in FIG.",
      0.5,
      basis(8),
    );
    const oversized = candidate(
      "preferred-big",
      `wheels 14 and 15 ${"very long drawing description ".repeat(80)}`,
      0.5,
      basis(13),
    );
    const result = selectAnchorPacked(
      [anchor, duplicate, oversized, wheels[0]!],
      {
        anchorIds: ["anchor"],
        backfillIds: ["preferred-dup", "preferred-big", "wheels-77c28e95"],
        limit: 10,
        tokenBudget: anchorPackingTokenCost(anchor.text) + anchorPackingTokenCost(wheels[0]!.text),
      },
    );
    expect(result.selectedIds).toEqual(["anchor", "wheels-77c28e95"]);
    expect(result.droppedByDuplicateIds).toEqual(["preferred-dup"]);
    expect(result.droppedByBudgetIds).toEqual(["preferred-big"]);
  });

  it("keeps non-preferred backfill in rank order and ignores unknown or repeated preferred ids", () => {
    const first = candidate("first", "first deferred passage with distinct wording", 0.1, basis(14));
    const second = candidate("second", "second deferred passage with other wording", 0.1, basis(15));
    const result = selectAnchorPacked([anchor, first, second], {
      anchorIds: ["anchor"],
      backfillIds: ["missing", "anchor", "second", "second"],
      limit: 3,
    });
    expect(result.selectedIds).toEqual(["anchor", "second", "first"]);
  });
});

describe("list-item novelty keeps distinct aspect lists through cosine dedup (q-d02)", () => {
  const sameVector = [1, 0, 0, 0];
  const listA = candidate(
    "page-36-list",
    "- One-time COVID-19 vaccine manufacturing exit related costs of $1.5 billion in 2022\n- Currency impacts in Cost of Products Sold\npartially offset by lower litigation expense",
    0.9,
    sameVector,
  );
  const listB = candidate(
    "page-34-list",
    "- One-time COVID-19 vaccine manufacturing exit related costs\n- Currency impacts in the Pharmaceutical segment\n- Commodity inflation in the MedTech and Consumer Health segments partially offset by\n- Supply chain benefits in the Consumer Health segment",
    0.8,
    sameVector,
  );

  it("keeps a near-duplicate chunk when it introduces bullet items the picked chunk lacks", () => {
    const result = selectAnchorPacked([listA, listB], { anchorIds: ["page-36-list"], limit: 10 });
    expect(result.selectedIds).toEqual(["page-36-list", "page-34-list"]);
    expect(result.droppedByDuplicateIds).toEqual([]);
  });

  it("still drops a near-duplicate whose list items are all present in the picked chunk", () => {
    const repeated = candidate(
      "page-34-list-repeat",
      "Summary: - One-time COVID-19 vaccine manufacturing exit related costs of $1.5 billion in 2022 - Currency impacts in Cost of Products Sold partially offset by lower litigation expense",
      0.7,
      sameVector,
    );
    const result = selectAnchorPacked([listA, repeated], { anchorIds: ["page-36-list"], limit: 10 });
    expect(result.selectedIds).toEqual(["page-36-list"]);
    expect(result.droppedByDuplicateIds).toEqual(["page-34-list-repeat"]);
  });
});

describe("aspect winners and budget compaction (Wave 2 R5 q-c03)", () => {
  // Rows carry label-unique tokens so two tables never read as near-duplicates of each other.
  const table = (label: string, rows: number) =>
    `${label} table\n| Item | 2019 |\n| --- | --- |\n${Array.from({ length: rows }, (_, i) => `| ${label}${i} | ${1000 + i} |`).join("\n")}`;
  const SHORT_WINNER = "winner table\n| Item | 2019 |\n| --- | --- |\n| winner7 | 1007 |";
  const SHORT_HOG = "hog table\n| Item | 2019 |\n| --- | --- |\n| hog3 | 1003 |";

  it("packs an aspect winner right after the anchors, ahead of the caller's preferred order", () => {
    const candidates = [
      candidate("anchor-1", table("alpha", 3), 0.9),
      candidate("pref-1", table("bravo", 3), 0.8),
      candidate("pref-2", table("charlie", 3), 0.7),
      candidate("balance-sheet", "CONSOLIDATED BALANCE SHEETS Property and equipment, net 282 253", 0.3),
    ];
    const result = selectAnchorPacked(candidates, {
      anchorIds: ["anchor-1"], backfillIds: ["pref-1", "pref-2"], aspectIds: ["balance-sheet"], limit: 10,
    });
    expect(result.selectedIds).toEqual(["anchor-1", "balance-sheet", "pref-1", "pref-2"]);
  });

  it("exempts an aspect winner from tau_min and ignores unknown, repeated and anchor ids", () => {
    const candidates = [candidate("a", table("alpha", 3), 0.9), candidate("low", "a low-scored passage that is the aspect winner here", 0.01)];
    const result = selectAnchorPacked(candidates, { anchorIds: ["a"], aspectIds: ["missing", "low", "low", "a"], limit: 5 });
    expect(result.selectedIds).toEqual(["a", "low"]);
  });

  describe("under budget pressure", () => {
    const hog = candidate("hog", table("hog", 60), 0.9);
    const winner = candidate("winner", table("winner", 60), 0.2);
    const hogCost = anchorPackingTokenCost(hog.text);
    // Room for the anchor plus 80 tokens: the winner (hundreds of tokens) cannot fit whole.
    const tokenBudget = hogCost + 80;
    const base = { anchorIds: ["hog"], aspectIds: ["winner"], tokenBudget, limit: 10 } as const;

    it("preconditions: the winner does not fit whole, a short form does", () => {
      expect(anchorPackingTokenCost(winner.text)).toBeGreaterThan(80);
      expect(anchorPackingTokenCost(SHORT_WINNER)).toBeLessThanOrEqual(80);
      expect(hogCost).toBeGreaterThan(ANCHOR_PACKING_COMPACT_MIN_TOKENS);
    });

    it("without a compaction hook the winner is dropped by budget exactly as before", () => {
      const result = selectAnchorPacked([hog, winner], base);
      expect(result.selectedIds).toEqual(["hog"]);
      expect(result.droppedByBudgetIds).toEqual(["winner"]);
      expect(result.compactedTextById).toEqual({});
    });

    it("compacts the winner into the remaining budget instead of dropping it", () => {
      const result = selectAnchorPacked([hog, winner], {
        ...base,
        compact: (id, fits) => (id === "winner" && fits(SHORT_WINNER) ? SHORT_WINNER : null),
      });
      expect(result.selectedIds).toEqual(["hog", "winner"]);
      expect(result.compactedTextById).toEqual({ winner: SHORT_WINNER });
      expect(result.droppedByBudgetIds).toEqual([]);
      expect(result.usedTokens).toBeLessThanOrEqual(tokenBudget);
    });

    it("makes room by compacting a large packed unit when the winner cannot fit even compacted", () => {
      const smallWinner = candidate("winner", table("winner", 6), 0.2);
      const result = selectAnchorPacked([hog, smallWinner], {
        anchorIds: ["hog"], aspectIds: ["winner"], tokenBudget: hogCost + 10, limit: 10,
        compact: (id, fits) => (id === "hog" && fits(SHORT_HOG) ? SHORT_HOG : null),
      });
      expect(result.selectedIds).toEqual(["hog", "winner"]);
      expect(result.compactedTextById).toEqual({ hog: SHORT_HOG });
      expect(result.usedTokens).toBeLessThanOrEqual(hogCost + 10);
      expect(result.usedTokens).toBe(anchorPackingTokenCost(SHORT_HOG) + anchorPackingTokenCost(smallWinner.text));
    });

    it("rejects a compacted text that does not fit, and one that is not shorter", () => {
      const notFitting = selectAnchorPacked([hog, winner], { ...base, compact: (id) => (id === "winner" ? table("winner", 40) : null) });
      expect(notFitting.selectedIds).toEqual(["hog"]);
      expect(notFitting.droppedByBudgetIds).toEqual(["winner"]);
      const notShorter = selectAnchorPacked([hog, winner], { ...base, compact: (id) => (id === "winner" ? winner.text : null) });
      expect(notShorter.selectedIds).toEqual(["hog"]);
    });

    it("only anchors and aspect winners are compacted; a plain candidate that does not fit is dropped", () => {
      const plain = candidate("plain", table("plain", 60), 0.8);
      const calls: string[] = [];
      const result = selectAnchorPacked([hog, plain], {
        anchorIds: ["hog"], backfillIds: ["plain"], tokenBudget, limit: 10,
        compact: (id) => { calls.push(id); return "x"; },
      });
      expect(result.selectedIds).toEqual(["hog"]);
      expect(result.droppedByBudgetIds).toEqual(["plain"]);
      expect(calls).toEqual([]);
    });
  });

  describe("several aspect winners share what is left (Wave 2 R5 q-c03: revenue statement + PP&E balance sheet)", () => {
    const table = (label: string, rows: number) =>
      `${label} table\n| Item | 2019 |\n| --- | --- |\n${Array.from({ length: rows }, (_, i) => `| ${label}${i} | ${1000 + i} |`).join("\n")}`;
    // A hook that, like the pipeline's, fills whatever room it is offered: the best text for a room is its first rows.
    const fillingHook = (texts: Record<string, string>) => (id: string, fits: (text: string) => boolean): string | null => {
      const lines = (texts[id] ?? "").split("\n");
      for (let keep = lines.length - 1; keep >= 4; keep -= 1) {
        const shorter = lines.slice(0, keep).join("\n");
        if (fits(shorter)) return shorter;
      }
      return null;
    };

    it("does not let the first aspect winner take all the remaining room", () => {
      const hog = candidate("hog", table("hog", 20), 0.9);
      const first = candidate("first", table("first", 40), 0.3);
      const second = candidate("second", table("second", 40), 0.3);
      const hogCost = anchorPackingTokenCost(hog.text);
      const room = 2 * ANCHOR_PACKING_MIN_COMPACT_ROOM + 20;
      const result = selectAnchorPacked([hog, first, second], {
        anchorIds: ["hog"], aspectIds: ["first", "second"], tokenBudget: hogCost + room, limit: 10,
        compact: fillingHook({ first: first.text, second: second.text }),
      });
      expect(result.selectedIds).toEqual(["hog", "first", "second"]);
      // The second winner keeps at least the minimum useful room instead of being left a header-only remainder.
      expect(anchorPackingTokenCost(result.compactedTextById.second!)).toBeGreaterThanOrEqual(ANCHOR_PACKING_MIN_COMPACT_ROOM - 20);
      expect(anchorPackingTokenCost(result.compactedTextById.first!)).toBeLessThan(room - ANCHOR_PACKING_MIN_COMPACT_ROOM + 40);
      expect(result.usedTokens).toBeLessThanOrEqual(hogCost + room);
    });

    it("makes room when the remainder is below the useful minimum, even if a header-only text would still fit", () => {
      const hog = candidate("hog", table("hog", 60), 0.9);
      const winner = candidate("winner", table("winner", 60), 0.3);
      const hogCost = anchorPackingTokenCost(hog.text);
      const tiny = "winner table\n| Item | 2019 |\n| --- | --- |";
      const calls: Array<{ id: string; room: number }> = [];
      const result = selectAnchorPacked([hog, winner], {
        anchorIds: ["hog"], aspectIds: ["winner"], tokenBudget: hogCost + anchorPackingTokenCost(tiny) + 4, limit: 10,
        compact: (id, fits) => {
          // Report the largest room (in tokens) the hook was offered, to see which call is made.
          let room = 0;
          while (fits("x ".repeat(room + 1))) room += 1;
          calls.push({ id, room });
          if (id === "hog") return fits(table("hog", 20)) ? table("hog", 20) : null;
          return fits(table("winner", 4)) ? table("winner", 4) : fits(tiny) ? tiny : null;
        },
      });
      expect(result.compactedTextById.hog).toBeDefined();
      expect(result.selectedIds).toEqual(["hog", "winner"]);
      expect(anchorPackingTokenCost(result.compactedTextById.winner!)).toBeGreaterThan(anchorPackingTokenCost(tiny));
    });
  });

  it("never calls the hook when everything fits: a pack with no budget pressure is unchanged", () => {
    const candidates = [candidate("a", table("alpha", 3), 0.9), candidate("b", table("bravo", 3), 0.4), candidate("c", table("charlie", 3), 0.4)];
    let called = false;
    const withHook = selectAnchorPacked(candidates, {
      anchorIds: ["a"], aspectIds: ["b"], limit: 10, compact: () => { called = true; return "x"; },
    });
    const plain = selectAnchorPacked(candidates, { anchorIds: ["a"], aspectIds: ["b"], limit: 10 });
    expect(called).toBe(false);
    expect(withHook).toEqual(plain);
    expect(withHook.compactedTextById).toEqual({});
  });
});

/*
  Budget sharing (windowToBudget), Wave 3 40Q offline diagnostics: Anchor-3 plus the MMR top-K
  are admitted whole, in rank order, and a unit that no longer fits is a budget drop. With
  page-sized units two long top-ranked units spend all 1,250 tokens, so the unit that holds
  the answer -- ranked 4th to 8th, because the pool ranks by lexical overlap -- is dropped by
  budget even though it was in the pool and in the MMR selection (7 of 40 questions lost
  evidence this way; the same pool read as a plain top-10 kept it).
*/
describe("windowToBudget: share the budget instead of filling it greedily", () => {
  // a 60-line statement page: line N says "Line item N amount ..."; the figure lines are what a question asks for
  const statementPage = (label: string, hotLine: number, hot: string) =>
    Array.from({ length: 60 }, (_, index) =>
      index === hotLine ? hot : `${label} line item ${index} amount ${1000 + index} ${1100 + index} ${1200 + index}`).join("\n");
  const HOT = "Purchases of property, plant and equipment (1,577) (1,432) (1,205)";
  const QUESTION = "What were purchases of property plant and equipment in fiscal 2019?";

  const pageA = statementPage("alpha", 7, "alpha filler row with nothing asked");
  const pageB = statementPage("beta", 7, "beta filler row with nothing asked");
  const pageC = statementPage("gamma", 41, HOT);
  const pool = [
    candidate("a", pageA, 0.9),
    candidate("b", pageB, 0.8),
    candidate("c", pageC, 0.7),
    candidate("d", "Short note about leases and rent expense for the year under review.", 0.6),
  ];
  const base = { anchorIds: ["a", "b"], backfillIds: ["a", "b", "c", "d"], tokenBudget: ANCHOR_PACKING_TOKEN_BUDGET, limit: 10 };

  it("is the old behaviour by default: the long evidence unit is a budget drop", () => {
    const result = selectAnchorPacked(pool, base);
    // the two long top-ranked units spend the budget; the unit holding the answer and the note are dropped
    expect(result.selectedIds).toEqual(["a", "b"]);
    expect(result.droppedByBudgetIds).toEqual(expect.arrayContaining(["c", "d"]));
    expect(result.excerptsById).toEqual({});
  });

  it("keeps the unit that holds the answer, as a window around the question's words", () => {
    const result = selectAnchorPacked(pool, { ...base, windowToBudget: true, query: QUESTION });
    expect(result.selectedIds).toEqual(["a", "b", "c", "d"]);
    expect(result.droppedByBudgetIds).toEqual([]);
    expect(result.usedTokens).toBeLessThanOrEqual(ANCHOR_PACKING_TOKEN_BUDGET);
    expect(result.excerptsById.c).toContain(HOT);
    // the windows are verbatim slices of their unit, marked where text was cut
    for (const id of ["a", "b", "c"] as const) {
      const excerpt = result.excerptsById[id]!;
      const unit = pool.find((entry) => entry.id === id)!.text;
      expect(excerpt.startsWith("… ") || unit.startsWith(excerpt.replace(/ …$/, ""))).toBe(true);
      expect(unit).toContain(excerpt.replace(/^… /, "").replace(/ …$/, ""));
    }
    // a unit that fits is not windowed
    expect(result.excerptsById.d).toBeUndefined();
  });

  it("charges the excerpt, not the unit: the budget is respected exactly", () => {
    const result = selectAnchorPacked(pool, { ...base, windowToBudget: true, query: QUESTION });
    const charged = result.selectedIds.reduce(
      (total, id) => total + anchorPackingTokenCost(result.excerptsById[id] ?? pool.find((entry) => entry.id === id)!.text),
      0,
    );
    expect(result.usedTokens).toBe(charged);
    expect(charged).toBeLessThanOrEqual(ANCHOR_PACKING_TOKEN_BUDGET);
  });

  it("is identical to the greedy pack when everything already fits the budget", () => {
    const small = [candidate("x", "Alpha figure 12 million.", 0.9), candidate("y", "Beta figure 34 million.", 0.8)];
    const options = { anchorIds: ["x"], backfillIds: ["x", "y"], limit: 10 };
    const greedy = selectAnchorPacked(small, options);
    const shared = selectAnchorPacked(small, { ...options, windowToBudget: true, query: "figure" });
    expect(shared).toEqual(greedy);
  });

  it("windows a lone oversized top unit instead of returning nothing", () => {
    const result = selectAnchorPacked([candidate("only", pageC, 0.9)], {
      anchorIds: ["only"], tokenBudget: 600, windowToBudget: true, query: QUESTION,
    });
    expect(result.selectedIds).toEqual(["only"]);
    expect(result.excerptsById.only).toContain(HOT);
    expect(result.usedTokens).toBeLessThanOrEqual(600);
    expect(selectAnchorPacked([candidate("only", pageC, 0.9)], { anchorIds: ["only"], tokenBudget: 600 }).selectedIds).toEqual([]);
  });

  it("drops the lowest-priority units rather than cut any below the minimum window", () => {
    // one orthogonal embedding per unit, so none is a near-duplicate of another
    const many = Array.from({ length: 8 }, (_, index) => candidate(
      `u${index}`, statementPage(`u${index}`, 3, HOT), 0.9 - index * 0.01, Array.from({ length: 8 }, (_unused, axis) => (axis === index ? 1 : 0)),
    ));
    const ids = many.map((entry) => entry.id);
    const result = selectAnchorPacked(many, {
      anchorIds: ids.slice(0, 3), backfillIds: ids, tokenBudget: 1000, limit: 10, windowToBudget: true, query: QUESTION,
    });
    // 1,000 tokens / 200 minimum = 5 units; the three lowest-ranked are budget drops, in rank order kept first
    expect(result.selectedIds).toEqual(ids.slice(0, 5));
    expect(result.droppedByBudgetIds).toEqual(ids.slice(5));
    expect(result.droppedByDuplicateIds).toEqual([]);
    for (const id of result.selectedIds) {
      expect(anchorPackingTokenCost(result.excerptsById[id]!)).toBeGreaterThanOrEqual(ANCHOR_PACKING_MIN_WINDOW_TOKENS - 20);
      expect(result.excerptsById[id]).toContain(HOT);
    }
    expect(result.usedTokens).toBeLessThanOrEqual(1000);
  });

  it("only lists anchors that are still selected", () => {
    const result = selectAnchorPacked(pool, { ...base, windowToBudget: true, query: QUESTION, tokenBudget: 380 });
    expect(result.anchorsSelected.every((id) => result.selectedIds.includes(id))).toBe(true);
    expect(result.usedTokens).toBeLessThanOrEqual(380);
  });

  it("opens a window at the unit's start when the question has no word in it, and is deterministic", () => {
    const first = selectAnchorPacked(pool, { ...base, windowToBudget: true, query: "zebra quokka" });
    const again = selectAnchorPacked(pool, { ...base, windowToBudget: true, query: "zebra quokka" });
    expect(first).toEqual(again);
    expect(first.excerptsById.a!.startsWith("alpha line item 0 amount")).toBe(true);
  });
});

describe("windowTextToTokens", () => {
  const lines = Array.from({ length: 40 }, (_, index) => `row ${index} value ${5000 + index}`);
  const text = lines.join("\n");

  it("centres on the line that holds the query words and fits the allowance", () => {
    const window = windowTextToTokens(text, "what is the value of row 33", 200)!;
    expect(window.text).toContain("row 33 value 5033");
    expect(window.cost).toBeLessThanOrEqual(200);
    expect(window.cost).toBe(anchorPackingTokenCost(window.text));
  });

  it("finds a figure written without commas inside a comma-grouped table cell", () => {
    const table = [...lines.slice(0, 20), "Net cash from operations 1,577 1,432", ...lines.slice(20)].join("\n");
    expect(windowTextToTokens(table, "net cash from operations 1577", 200)!.text).toContain("1,577");
  });

  it("returns null below the minimum window and whole-looking text when nothing is cut", () => {
    expect(windowTextToTokens(text, "row 3", ANCHOR_PACKING_MIN_WINDOW_TOKENS - 1)).toBeNull();
    const short = "one short line";
    expect(windowTextToTokens(short, "line", 400)!.text).toBe(short);
  });

  it("cuts a very long single line at whitespace instead of mid-word", () => {
    const longLine = Array.from({ length: 400 }, (_, index) => `word${index}`).join(" ");
    const window = windowTextToTokens(longLine, "word300", 200)!;
    expect(window.text).toContain("word300");
    expect(window.text.replace(/^… /, "").replace(/ …$/, "").split(" ").every((word) => /^word\d+$/.test(word))).toBe(true);
  });

  it("windows CJK text by its one-token-per-character cost", () => {
    const korean = Array.from({ length: 30 }, (_, index) => `${index}번째 항목은 매출이 ${index * 10}억 원입니다.`).join("\n");
    const window = windowTextToTokens(korean, "17번째 항목 매출", 200)!;
    expect(window.cost).toBeLessThanOrEqual(200);
    expect(window.text).toContain("17번째");
  });
});
