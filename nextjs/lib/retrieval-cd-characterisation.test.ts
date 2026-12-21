import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { entityTerms, entityTier, questionTerms } from "./ask-evidence-window";
import { compileCollectionCandidate, type CollectionOcrInput, type CollectionOcrRegion } from "./collection-compiler";
import { RESERVED_FACET_RANK_LIMIT, selectContextUnits } from "./context-selection";
import { expandedTokens, tokens } from "./lexical-tokens";
import { reciprocalRankFusion, toRankedList } from "./rank-fusion";
import { queryShape } from "./query-expansion";
import { compileRetrievalUnits, compileTableViewUnits } from "./retrieval-units";

/*
  Characterisation of the offline-checkable parts of retrieval that bear on the 40Q run6 C/D
  failures (CD_FAILURE_ANALYSIS_20261216.md): native-text 10-K table pages that may not be
  assembled into one retrievable unit, and derived-metric questions whose two evidence pages
  may not co-occur in the top 10.

  Scope and honesty: lexical RANKING is Postgres ts_rank_cd (lexical-search.ts) and dense
  ranking is an embedding call; neither is reproducible here, and nothing in this file
  simulates them. What is pinned is the deterministic code around them -- the tokenizer that
  builds search_tokens and the query, unit assembly, RRF, the entity tier and reserved-slot
  selection. Every fixture is SYNTHETIC. These tests say what the CURRENT code does with those
  fixtures; they are not evidence about the real corpus. A test turning red means behaviour
  moved, not that it got worse.
*/

const CASH_FLOW_ROW = "Net cash provided by operating activities 1,577 1,432 1,205";

function ocrInput(documentId: string, versionKey: string, regions: CollectionOcrRegion[]): CollectionOcrInput {
  const sanitizedKey = `immutable/ws/ws/${documentId}/${versionKey}/sanitized.pdf`;
  return {
    documentId, versionKey, sanitizedKey,
    ocrJsonKey: `immutable/ws/ws/${documentId}/${versionKey}/ocr.json`,
    pageCount: Math.max(...regions.map((region) => region.pageNumber1)),
    text: regions.map((region) => region.text).join("\n"),
    inputSha256: `sha256:${versionKey}`,
    sourceImmutableKey: sanitizedKey,
    regions,
  };
}

function region(pageNumber1: number, order: number, text: string): CollectionOcrRegion {
  return {
    regionId: `native-p${String(pageNumber1).padStart(4, "0")}`,
    pageIndex0: pageNumber1 - 1, pageNumber1, order,
    blockType: "paragraph", text, bbox1000: [0, 0, 1000, 1000], confidence: 1, authority: "official",
  };
}

describe("tokenizer: what a financial-table row becomes in search_tokens and in the query", () => {
  it("keeps each comma-grouped figure whole beside its digit groups: '1,577' is searchable as '1577'", () => {
    expect(tokens(CASH_FLOW_ROW)).toEqual([
      "net", "cash", "provided", "by", "operating", "activities",
      "577", "1577", "432", "1432", "205", "1205",
    ]);
    // the digit groups stay, so units already compiled into search_tokens keep matching;
    // the figure itself is now a token, as the unformatted figure a question writes ("1577") is
    expect(tokens(CASH_FLOW_ROW)).toContain("1577");
    expect(tokens("what was operating cash flow of 1577")).toContain("1577");
    expect(tokens(CASH_FLOW_ROW)).not.toContain("1");
  });

  it("tells different figures apart: 1,577 and 2,577 share the group token but not the figure token", () => {
    expect(tokens("1,577")).toEqual(["577", "1577"]);
    expect(tokens("2,577")).toEqual(["577", "2577"]);
    expect(tokens("$1.2 billion")).toEqual(["billion"]);
  });

  it("treats a table row as a bag of distinct tokens: repeats and column structure are not kept", () => {
    const flat = "Revenue 100 200 Revenue 100 200 Revenue 100 200";
    // expandedTokens is what retrieval-store writes to search_tokens (a set, synonym-expanded)
    expect(expandedTokens(flat)).toEqual([
      "revenue", "sales", "매출", "수익", "売上", "收入", "100", "200",
    ]);
  });

  it("produces more than 5000 distinct tokens for a very table-dense unit, and the store keeps only 5000", () => {
    const dense = Array.from({ length: 6000 }, (_, index) => `Item${index} ${100000 + index}`).join("\n");
    expect(expandedTokens(dense).length).toBeGreaterThan(5000);
    // retrieval-store.ts needs a database to run; its truncation is pinned at the source line.
    const store = readFileSync(path.join(import.meta.dirname, "retrieval-store.ts"), "utf8");
    expect(store).toContain("search_tokens: expandedTokens(unit.text).slice(0, 5000),");
  });

  it("expands a derived-metric question into an OR of synonym tokens", () => {
    // 'in' and 'to' survive (the stop list does not cover them); 'what/was/the/from' do not
    expect(expandedTokens("What was the percentage increase in revenue from 2018 to 2019?")).toEqual([
      "percentage",
      "increase", "increased", "growth", "증가", "상승", "増加", "增长",
      "in",
      "revenue", "sales", "매출", "수익", "売上", "收入",
      "2018", "to", "2019",
    ]);
  });
});

describe("unit assembly: one section unit per OCR region, no table unit", () => {
  const page69 = "Net cash provided by operating activities was 1,577 in fiscal 2019 compared with 1,432 in fiscal 2018.";
  const page70 = [
    "Consolidated Statements of Cash Flows",
    CASH_FLOW_ROW,
    "Purchases of property and equipment (402) (388) (351)",
  ].join("\n");

  function candidate() {
    return compileCollectionCandidate([
      ocrInput("doc-acme-10k", "a".repeat(64), [region(69, 0, page69), region(70, 1, page70)]),
    ]);
  }

  it("keeps a table page as ONE section unit whose text is the flattened rows", () => {
    const { units } = compileRetrievalUnits(candidate(), ["section"]);
    expect(units.map((unit) => unit.pageNumber1)).toEqual([69, 70]);
    expect(units[1]!.text).toBe(page70);
    expect(units[1]!.text.split("\n")).toHaveLength(3);
  });

  it("has no table view: it is a stub that compiles nothing and is reported as skipped", () => {
    expect(compileTableViewUnits()).toEqual([]);
    const result = compileRetrievalUnits(candidate(), ["section", "table"]);
    expect(result.skippedViews).toEqual(["table"]);
    expect(result.units.every((unit) => unit.unitType === "section")).toBe(true);
  });

  it("splits a region longer than 20,000 characters at the LAST SPACE, not the last newline: a row can be cut in two", () => {
    // the cash-flow row starts 20 characters before the 20,000-character window ends
    const head = `Consolidated Statements of Cash Flows\n${"alpha ".repeat(3300)}`.slice(0, 19_979).trimEnd();
    const long = `${head.padEnd(19_979, "a")}\n${CASH_FLOW_ROW}\nPurchases of property and equipment (402) (388) (351)`;
    expect(long.indexOf(CASH_FLOW_ROW)).toBe(19_980);
    const { units } = compileRetrievalUnits(
      compileCollectionCandidate([ocrInput("doc-acme-10k", "a".repeat(64), [region(70, 0, long)])]),
      ["section"],
    );
    expect(units).toHaveLength(2);
    expect(units.every((unit) => unit.pageNumber1 === 70 && unit.text.length <= 20_000)).toBe(true);
    // lastIndexOf(" ") is larger than lastIndexOf("\n"), so Math.max picks the space inside the row
    expect(units[0]!.text.endsWith("Net cash provided")).toBe(true);
    expect(units[1]!.text.startsWith("by operating activities 1,577 1,432 1,205")).toBe(true);
    expect(units.some((unit) => unit.text.includes(CASH_FLOW_ROW))).toBe(false);
    // each half is indexed on its own: neither carries the whole phrase a question would use
    expect(tokens(units[0]!.text)).not.toContain("operating");
    expect(tokens(units[1]!.text)).not.toContain("cash");
  });
});

describe("two-page evidence for a derived metric: co-occurrence in the top 10 is a fusion outcome", () => {
  const distractors = (count: number, prefix = "distractor") => Array.from({ length: count }, (_, index) => `${prefix}-${index + 1}`);

  it("with lexical alone, RRF only preserves the lexical order: page 70 at lexical rank 14 is outside the top 10", () => {
    const lexical = [...distractors(2), "page-69", ...distractors(10, "late"), "page-70"];
    const fused = reciprocalRankFusion({ lexical: toRankedList(lexical) }, 60);
    expect(fused.map((item) => item.id)).toEqual(lexical);
    const top10 = fused.slice(0, 10).map((item) => item.id);
    expect(top10).toContain("page-69");
    expect(top10).not.toContain("page-70");
    expect(fused.find((item) => item.id === "page-70")!.fusedRank).toBe(14);
  });

  it("a second source that ranks page 70 near its top pulls both pages into the top 10", () => {
    const lexical = [...distractors(2), "page-69", ...distractors(10, "late"), "page-70"];
    const dense = ["page-70", "page-69", ...distractors(5, "dense")];
    const top10 = reciprocalRankFusion({ lexical: toRankedList(lexical), dense: toRankedList(dense) }, 60)
      .slice(0, 10).map((item) => item.id);
    expect(top10).toContain("page-69");
    expect(top10).toContain("page-70");
  });

  it("a unit in two sources at middling ranks beats a unit in one source at a better rank", () => {
    const lexical = ["only-lexical-1", "both-7"];
    const dense = [...distractors(6, "d"), "both-7"];
    const fused = reciprocalRankFusion({ lexical: toRankedList(lexical), dense: toRankedList(dense) }, 60);
    expect(fused.findIndex((item) => item.id === "both-7")).toBeLessThan(fused.findIndex((item) => item.id === "only-lexical-1"));
  });

  const eligible = [...distractors(3), "page-69", ...distractors(9, "late"), "page-70"].map((unitId) => ({
    unitId, text: `${unitId} text`, facetRank: null as number | null, entityMentions: [] as string[],
  }));
  const shape = queryShape("What is the ratio of capital expenditure to net cash provided by operating activities for Acme?");

  it("a derived-metric question has no list, both or count shape", () => {
    expect(shape).toEqual({ listLike: false, bothLike: false, countLike: false });
  });

  it("the reserved slot admits page 70 only when a facet search ranked it within its top 5", () => {
    // the limit itself is pinned: the behaviour below is stated relative to it, so a changed limit must show here
    expect(RESERVED_FACET_RANK_LIMIT).toBe(5);
    const withFacet = (rank: number | null) => eligible.map((unit) => (unit.unitId === "page-70" ? { ...unit, facetRank: rank } : unit));
    const admitted = selectContextUnits(withFacet(RESERVED_FACET_RANK_LIMIT), 10, shape, ["acme"]);
    expect(admitted.unitIds).toContain("page-70");
    expect(admitted.reservedUnitIds).toEqual(["page-70"]);
    expect(admitted.unitIds).toHaveLength(10);
    expect(admitted.unitIds).toContain("page-69");
    // the cost is the lowest-ranked base pick (eligible rank 10)
    expect(admitted.unitIds).not.toContain("late-6");

    expect(selectContextUnits(withFacet(RESERVED_FACET_RANK_LIMIT + 1), 10, shape, ["acme"]).unitIds).not.toContain("page-70");
    expect(selectContextUnits(withFacet(null), 10, shape, ["acme"]).unitIds).not.toContain("page-70");
  });
});

describe("entity tier: a continuation table page that never names the company sorts behind every unit that does", () => {
  const question = "What is the FY2019 net cash provided by operating activities for Acme?";
  const units = [
    { id: "acme-page-12-narrative", source: "doc-acme", text: "Acme Corporation discusses liquidity and capital resources in fiscal 2019." },
    { id: "acme-page-69-mdna", source: "doc-acme", text: "Acme net cash provided by operating activities was 1,577 for fiscal 2019." },
    { id: "acme-page-70-table", source: "doc-acme", text: `Consolidated Statements of Cash Flows\n${CASH_FLOW_ROW}` },
    { id: "beta-page-40", source: "doc-beta", text: "Net cash provided by operating activities was 900 for fiscal 2019 at Beta Holdings." },
    { id: "gamma-page-3", source: "doc-gamma", text: "Gamma reported net cash provided by operating activities of 12 in 2019." },
  ];
  const tokenSets = new Map(units.map((unit) => [unit.id, new Set(tokens(unit.text))]));
  const entities = entityTerms(
    questionTerms(question),
    units.map((unit) => ({ source: unit.source, tokens: tokenSets.get(unit.id)! })),
  );
  const tierOf = (id: string) => entityTier(entities, tokenSets.get(id)!);

  it("picks the words found in some documents but not all as the question's entity terms", () => {
    expect(entities.map((entity) => entity.term).sort()).toEqual(["acme"]);
  });

  it("gives the table page tier 0 while the narrative and MD&A pages of the same document get tier 1", () => {
    expect(["acme-page-12-narrative", "acme-page-69-mdna", "acme-page-70-table", "beta-page-40"].map(tierOf)).toEqual([1, 1, 0, 0]);
  });

  it("applies as a stable sort over the fused order: tier-0 evidence moves behind tier-1 distractors", () => {
    // the pipeline sorts gated.eligible by tier descending (Array.prototype.sort is stable)
    const fusedOrder = ["acme-page-70-table", "acme-page-69-mdna", "beta-page-40", "acme-page-12-narrative", "gamma-page-3"];
    const sorted = [...fusedOrder].sort((left, right) => tierOf(right) - tierOf(left));
    expect(sorted).toEqual(["acme-page-69-mdna", "acme-page-12-narrative", "acme-page-70-table", "beta-page-40", "gamma-page-3"]);
  });
});
