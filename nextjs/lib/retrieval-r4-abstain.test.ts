import { afterEach, describe, expect, it, vi } from "vitest";

// These suites are about other gates; derived customer-data admission is pinned in derived-data-admission.test.ts.
vi.mock("@/lib/derived-data-admission", () => ({
  admitsDerivedCustomerData: async () => true, derivedCustomerDataRefusal: async () => null,
  DERIVED_DATA_REFUSED: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE",
}));

import { runRetrievalPipeline } from "./retrieval-pipeline";
import type { RerankerAdapter } from "./reranker-adapter";
import { baseInput, createHarness, unit, type StoredUnit } from "./__fixtures__/sota-wiring/pipeline-harness";

// Wave 2 R4 abstain forensics: targeted fixes driven through the REAL pipeline with only the
// PostgREST boundary stubbed (same honesty line as retrieval-sota-wiring.test.ts).

const harness = createHarness();
afterEach(() => harness.undo());

const ids = (result: Awaited<ReturnType<typeof runRetrievalPipeline>>) =>
  result.ok ? result.packet.items.map((item) => item.unitId) : [];
const lexicalOnly = () => ({ ...baseInput(), embedder: null, reranker: null });
const documentReads = () => harness.state.requests.filter((r) => decodeURIComponent(r.url).includes("document_id=eq."));

function world(units: StoredUnit[], lexicalIds: string[]) {
  harness.reset(units);
  harness.state.scenario.lexicalIds = lexicalIds;
  harness.state.scenario.denseIds = [];
}

describe("SOTA arm reader-context stub filtering (q-c03, locomo_c04_q015, locomo_c07_q000)", () => {
  const UNITS_WITH_STUBS = (): StoredUnit[] => [
    unit({ unit_id: "retrieval-unit-oi", unit_type: "entity", text: "OI" }),
    unit({ unit_id: "retrieval-unit-hey", unit_type: "section", text: "Hey John" }),
    unit({ unit_id: "retrieval-unit-activision", unit_type: "entity", text: "Activision Blizzard" }),
    unit({ unit_id: "retrieval-unit-a", text: "Total net revenues were 6,489 million in 2019." }),
    unit({ unit_id: "retrieval-unit-b", text: "Property and equipment, net was 259 million in 2019." }),
  ];
  const ORDER = ["retrieval-unit-oi", "retrieval-unit-hey", "retrieval-unit-activision", "retrieval-unit-a", "retrieval-unit-b"];

  it("label-only entity units and bare greeting fragments lose reader slots under the SOTA arm; the OFF arm is unchanged", async () => {
    world(UNITS_WITH_STUBS(), ORDER);
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "revenue 2019", contextLimit: 3 });
    expect(ids(off)).toEqual(["retrieval-unit-oi", "retrieval-unit-hey", "retrieval-unit-activision"]);

    world(UNITS_WITH_STUBS(), ORDER);
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "revenue 2019", contextLimit: 3, sota: { exact: true } });
    expect(ids(on)).toEqual(["retrieval-unit-a", "retrieval-unit-b"]);
  });

  it("keeps a descriptive entity unit (only label-shaped entity units are stubs)", async () => {
    world([
      unit({ unit_id: "retrieval-unit-label", unit_type: "entity", text: "OI" }),
      unit({ unit_id: "retrieval-unit-profile", unit_type: "entity", text: "Entity profile: Caroline Smith leads European procurement at Acme Corp." }),
      unit({ unit_id: "retrieval-unit-a", text: "Total net revenues were 6,489 million in 2019." }),
    ], ["retrieval-unit-label", "retrieval-unit-profile", "retrieval-unit-a"]);
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "revenue 2019", contextLimit: 3, sota: { exact: true } });
    expect(ids(on)).toHaveLength(2);
    expect(ids(on)).toContain("retrieval-unit-profile");
    expect(ids(on)).toContain("retrieval-unit-a");
    expect(ids(on)).not.toContain("retrieval-unit-label");
  });

  it("when every eligible candidate is a stub the unfiltered list stands instead of emptying the context", async () => {
    world([
      unit({ unit_id: "retrieval-unit-oi", unit_type: "entity", text: "OI" }),
      unit({ unit_id: "retrieval-unit-hey", unit_type: "section", text: "Hey John" }),
    ], ["retrieval-unit-oi", "retrieval-unit-hey"]);
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "revenue 2019", contextLimit: 10, sota: { exact: true } });
    expect(ids(on)).toEqual(["retrieval-unit-oi", "retrieval-unit-hey"]);
  });
});

describe("q-c03 fixed asset turnover concept expansion through the pipeline", () => {
  const QC03 =
    "What is the FY2019 fixed asset turnover ratio for Activision Blizzard? Fixed asset turnover ratio is defined as: FY2019 revenue / (average PP&E between FY2018 and FY2019). Round your answer to two decimal places. Base your judgments on the information provided primarily in the statement of income and the statement of financial position.";
  const STATEMENT = unit({
    unit_id: "retrieval-unit-statement",
    text: "ACTIVISION BLIZZARD, INC. AND SUBSIDIARIES CONSOLIDATED STATEMENTS OF OPERATIONS. Total net revenues $ 6,489 in 2019 and $ 7,500 in 2018. CONSOLIDATED BALANCE SHEETS. Property and equipment, net $ 259 in 2019 and $ 276 in 2018.",
    page_number1: 70,
  });
  const DISTRACTOR = unit({
    unit_id: "retrieval-unit-distractor",
    text: "Activision Blizzard, Inc. share performance table for the fiscal years 2019 and 2018.",
    page_number1: 29,
  });

  it("runs the alias-only lexical search and brings the statement unit into the packet", async () => {
    world([STATEMENT, DISTRACTOR], ["retrieval-unit-distractor"]);
    harness.state.scenario.facetLexicalIds = ["retrieval-unit-statement"];
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: QC03, sota: { exact: true, bm25: true } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.conceptMatchCount).toBe(1);
    expect(result.diagnostics.conceptLexicalCount).toBe(1);
    expect(ids(result)).toContain("retrieval-unit-statement");
    const conceptCall = harness.state.requests.find((request) =>
      request.url.includes("/rpc/search_foundation_retrieval_units_lexical")
      && Array.isArray((request.body as { p_query_tokens?: unknown }).p_query_tokens)
      && (request.body as { p_query_tokens: string[] }).p_query_tokens.includes("property"));
    expect(conceptCall).toBeDefined();
    expect((conceptCall!.body as { p_query_tokens: string[] }).p_query_tokens).toEqual([
      "total", "net", "revenues", "property", "equipment", "consolidated", "statements", "operations", "balance", "sheets",
    ]);
  });
});

describe("LoCoMo chunk provenance recovery (locomo_c04_q015, locomo_c07_q000)", () => {
  const dates = { dates: { anchorDate: "2024-01-12" } } as const;
  const C04_DOC = "doc-locomo-conv04";
  const C04_PREVIOUS = unit({
    unit_id: "retrieval-unit-d4-8",
    document_id: C04_DOC,
    page_number1: 4,
    bbox1000: [100, 100, 900, 160],
    text: "D4:7 John: That sounds fun!\nD4:8 John: Oh yeah, I remember you telling me about Harry Potter! I've got a funny",
  });
  const C04_SESSION4 = unit({
    unit_id: "retrieval-unit-session4-heading",
    document_id: C04_DOC,
    page_number1: 4,
    bbox1000: [100, 60, 900, 90],
    text: "Session 4 — 4:17 pm on 2 August, 2023",
  });
  const C04_FRAGMENT_TEXT =
    "story. Anthony and I went to this charity thing and ended up in this intense Harry Potter trivia contest. We did alright, but there was this one super-nerd there that took home this as a prize.\nD4:9 Tim: That looks great! The signature is sweet! Have you been reading anything?\nD4:10 John: I've been reading this inspiring book, it reminds me to keep dreaming.\nD4:11 Tim: Books can really inspire and";
  const C04_FRAGMENT = unit({
    unit_id: "retrieval-unit-d4-8-fragment",
    document_id: C04_DOC,
    page_number1: 4,
    bbox1000: [100, 200, 900, 320],
    text: C04_FRAGMENT_TEXT,
  });

  it("c04_q015: prepends the recovered Session 4 heading and the D4:8 John speaker to the headless fragment", async () => {
    world([C04_PREVIOUS, C04_SESSION4, C04_FRAGMENT], ["retrieval-unit-d4-8-fragment"]);
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: "Who is Anthony?", contextLimit: 1, sota: dates });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.items[0]?.text).toBe(
      `[Session 4 — 2023-08-02]\n[D4:8 John — continued]\n${C04_FRAGMENT_TEXT}`,
    );
    expect(documentReads()).toHaveLength(1);
  });

  it("c04_q015: OFF arm and SOTA arm without the dates switch leave the fragment byte-identical with no document read", async () => {
    world([C04_PREVIOUS, C04_SESSION4, C04_FRAGMENT], ["retrieval-unit-d4-8-fragment"]);
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "Who is Anthony?", contextLimit: 1 });
    expect(off.ok && off.packet.items[0]?.text).toBe(C04_FRAGMENT_TEXT);

    world([C04_PREVIOUS, C04_SESSION4, C04_FRAGMENT], ["retrieval-unit-d4-8-fragment"]);
    const bm25 = await runRetrievalPipeline({ ...lexicalOnly(), question: "Who is Anthony?", contextLimit: 1, sota: { bm25: true } });
    expect(bm25.ok && bm25.packet.items[0]?.text).toBe(C04_FRAGMENT_TEXT);
    expect(documentReads()).toHaveLength(0);
  });

  const C07_DOC = "doc-locomo-conv07";
  const C07_SESSION3 = unit({
    unit_id: "retrieval-unit-session3-heading",
    document_id: C07_DOC,
    page_number1: 2,
    bbox1000: [100, 80, 900, 110],
    text: "D2:17 Jolene: Take care!\nSession 3 — 4:21 pm on 16 July, 2023",
  });
  const C07_D3_1_TEXT =
    "D3:1 Jolene: Hi Deb! How're you? I've been busy. My engineering professor gave us a huge robotics project. It's tough but fun, it's making me get creative and problem-solve.";
  const C07_D3_1 = unit({
    unit_id: "retrieval-unit-d3-1",
    document_id: C07_DOC,
    page_number1: 2,
    bbox1000: [100, 200, 900, 300],
    text: C07_D3_1_TEXT,
  });
  const C07_COMPILED_TEXT = "D1:2 Jolene: I finished an electrical engineering project last week [2023-01-16..2023-01-22] - took a lot of work.";
  const C07_COMPILED = unit({
    unit_id: "retrieval-unit-d1-2",
    document_id: C07_DOC,
    page_number1: 1,
    text: C07_COMPILED_TEXT,
  });
  const C07_OWN_HEADING_TEXT = "Session 1 — 4:06 pm on 23 January, 2023\nD1:1 Deborah: Hey Jolene, nice to meet you!";
  const C07_OWN_HEADING = unit({
    unit_id: "retrieval-unit-d1-1",
    document_id: C07_DOC,
    page_number1: 1,
    text: C07_OWN_HEADING_TEXT,
  });

  it("c07_q000: prefixes the recovered Session 3 (2023-07-16) heading on the undated robotics-project chunk; self-dated and own-heading chunks are untouched", async () => {
    world(
      [C07_SESSION3, C07_D3_1, C07_COMPILED, C07_OWN_HEADING],
      ["retrieval-unit-d3-1", "retrieval-unit-d1-2", "retrieval-unit-d1-1"],
    );
    const result = await runRetrievalPipeline({
      ...lexicalOnly(),
      question: "What kind of project was Jolene working on in the beginning of January 2023?",
      contextLimit: 3,
      sota: dates,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const textOf = (unitId: string) => result.packet.items.find((item) => item.unitId === unitId)?.text;
    expect(textOf("retrieval-unit-d3-1")).toBe(`[Session 3 — 2023-07-16]\n${C07_D3_1_TEXT}`);
    expect(textOf("retrieval-unit-d1-2")).toBe(C07_COMPILED_TEXT);
    expect(textOf("retrieval-unit-d1-1")).toBe(C07_OWN_HEADING_TEXT);
  });

  it("c07_q000: a chunk whose session heading is missing everywhere stays unchanged (fail closed)", async () => {
    world([C07_D3_1], ["retrieval-unit-d3-1"]);
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: "What kind of project was Jolene working on?", contextLimit: 1, sota: dates });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.items[0]?.text).toBe(C07_D3_1_TEXT);
  });
});

describe("Wave 2 R5 abstain forensics: formula aspects reserve a slot, budget pressure shortens instead of dropping", () => {
  const QC03 =
    "What is the FY2019 fixed asset turnover ratio for Activision Blizzard? Fixed asset turnover ratio is defined as: FY2019 revenue / (average PP&E between FY2018 and FY2019). Round your answer to two decimal places. Base your judgments on the information provided primarily in the statement of income and the statement of financial position.";
  const fixedScores = (scores: Record<string, number>): RerankerAdapter => ({
    identity: () => ({ provider: "fixture", model: "fixed-score", revision: "fixture" }),
    rerank: async (_query, candidates) => ({
      status: "ok" as const,
      ranked: candidates.map((candidate) => ({ id: candidate.id, score: scores[candidate.id] ?? 0 })),
      receipt: {
        provider: "fixture", model: "fixed-score", revision: "fixture", candidateCount: candidates.length,
        inputDigest: "sha256:x", outputDigest: "sha256:y", durationMs: 1, timedOut: false,
      },
    }),
  });
  // Three revenue/segment tables that rank first and spend almost the whole packing budget (R5: 1228 of 1250 tokens).
  const revenueTable = (name: string, words: string) =>
    unit({
      unit_id: `retrieval-unit-${name}`,
      text: `Net revenues by ${words}\n| Item | 2019 | 2018 |\n| --- | --- | --- |\n${Array.from({ length: 9 }, (_, i) => `| ${name}${i} ${words} net revenues | ${100 + i} | ${90 + i} |`).join("\n")}`,
    });
  const BALANCE_SHEET = unit({
    unit_id: "retrieval-unit-balance-sheet",
    text: [
      "CONSOLIDATED BALANCE SHEETS (Amounts in millions)",
      "|   | At December 31, 2019 | At December 31, 2018 |",
      "| --- | --- | --- |",
      ...Array.from({ length: 14 }, (_, i) => `|  Ledger line ${i} cash receivable inventory | ${500 + i} | ${400 + i} |`),
      "|  Property and equipment, net | 282 | 253 |",
      ...Array.from({ length: 6 }, (_, i) => `|  Other line ${i} goodwill payable | ${900 + i} | ${800 + i} |`),
      "|  Total assets | 17,835 | 17,890 |",
    ].join("\n"),
  });
  const JUNK = unit({ unit_id: "retrieval-unit-audit", text: "We have audited the accompanying consolidated balance sheets of the Company as of December 31, 2019." });
  const UNITS = (): StoredUnit[] => [
    revenueTable("platform", "console pc mobile"),
    revenueTable("segment", "activision blizzard king"),
    revenueTable("geography", "americas europe asia"),
    BALANCE_SHEET,
    JUNK,
  ];
  const ORDER = ["retrieval-unit-platform", "retrieval-unit-segment", "retrieval-unit-geography", "retrieval-unit-balance-sheet", "retrieval-unit-audit"];
  const SCORES = {
    "retrieval-unit-platform": 0.95, "retrieval-unit-segment": 0.9, "retrieval-unit-geography": 0.85,
    "retrieval-unit-balance-sheet": 0.3, "retrieval-unit-audit": 0.6,
  };
  const run = (sota: NonNullable<Parameters<typeof runRetrievalPipeline>[0]["sota"]>, question = QC03) => {
    world(UNITS(), ORDER);
    harness.state.scenario.denseIds = [];
    return runRetrievalPipeline({ ...baseInput(), embedder: null, reranker: fixedScores(SCORES), question, contextLimit: 10, sota });
  };
  const PACKING = { packing: { tokenBudget: 480, tauMin: 0.25, duplicateCosineThreshold: 0.88, anchorCount: 3 } } as const;

  it("searches each formula operand with its abbreviation intact (PP&E used to reach the index as 'PP' and 'E')", async () => {
    const result = await run({ multihop: { decompose: true } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.sota).toMatchObject({ subQuestionCount: 2 });
    const lexicalTokenLists = harness.state.requests
      .filter((request) => request.url.includes("/rpc/search_foundation_retrieval_units_lexical"))
      .map((request) => (request.body as { p_query_tokens: string[] }).p_query_tokens);
    expect(lexicalTokenLists.length).toBeGreaterThanOrEqual(3);
    for (const tokenList of lexicalTokenLists) expect(tokenList).not.toContain("pp");
    expect(lexicalTokenLists.filter((tokenList) => tokenList.includes("property") && tokenList.includes("equipment")).length).toBeGreaterThanOrEqual(2);
  });

  it("keeps the balance sheet (shortened to the PP&E row) when three revenue tables would spend the whole budget", async () => {
    const result = await run({ multihop: { decompose: true }, ...PACKING });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const byId = new Map(result.packet.items.map((item) => [item.unitId, item]));
    expect([...byId.keys()].slice(0, 3)).toEqual(["retrieval-unit-platform", "retrieval-unit-segment", "retrieval-unit-geography"]);
    const balance = byId.get("retrieval-unit-balance-sheet");
    expect(balance).toBeDefined();
    expect(balance!.text).toContain("Property and equipment, net | 282 | 253");
    expect(balance!.text).toContain("CONSOLIDATED BALANCE SHEETS");
    expect(balance!.text).toContain("[… omitted …]");
    expect(balance!.text.length).toBeLessThan(BALANCE_SHEET.text.length);
    expect(result.diagnostics.sota!.packingUsedTokens).toBeLessThanOrEqual(480);
  });

  it("is a no-op without decomposition: the same budget drops the balance sheet (the R5 shape)", async () => {
    const result = await run({ ...PACKING });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ids(result)).not.toContain("retrieval-unit-balance-sheet");
    expect(result.diagnostics.sota!.packingDroppedByBudget).toBeGreaterThan(0);
  });

  it("leaves packet text untouched when nothing is under budget pressure", async () => {
    const result = await run({ multihop: { decompose: true }, packing: { tokenBudget: 4000, tauMin: 0.25, duplicateCosineThreshold: 0.88, anchorCount: 3 } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const balance = result.packet.items.find((item) => item.unitId === "retrieval-unit-balance-sheet");
    expect(balance).toBeDefined();
    expect(balance!.text).not.toContain("[… omitted …]");
  });
});
