import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expandedTokens } from "./lexical-tokens";

// These suites are about other gates; derived customer-data admission is pinned in derived-data-admission.test.ts.
vi.mock("@/lib/derived-data-admission", () => ({
  admitsDerivedCustomerData: async () => true, derivedCustomerDataRefusal: async () => null,
  DERIVED_DATA_REFUSED: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE",
}));

import { runRetrievalPipeline } from "./retrieval-pipeline";
import type { RerankerAdapter } from "./reranker-adapter";
import {
  baseInput, createHarness, overlapReranker, PROFILE, unit, UNITS, WORKSPACE, type StoredUnit,
} from "./__fixtures__/sota-wiring/pipeline-harness";

// The SOTA arms ON, through the REAL pipeline with only the network boundary stubbed (same honesty line as
// retrieval-pipeline.test.ts: this proves the stages compose and fail closed, not that the SQL RPCs rank
// correctly on real rows, and it says nothing about benchmark accuracy). The flag-off identity with the base
// commit lives in retrieval-sota-flag-off.test.ts.

const harness = createHarness();
afterEach(() => harness.undo());

const ids = (result: Awaited<ReturnType<typeof runRetrievalPipeline>>) => (result.ok ? result.packet.items.map((item) => item.unitId) : []);
const lexicalCalls = () => harness.state.requests.filter((r) => r.url.includes("/rpc/search_foundation_retrieval_units_lexical"));
const unitReads = () => harness.state.requests.filter((r) => r.url.includes("/foundation_retrieval_units?") && decodeURIComponent(r.url).includes("unit_id=in."));

// No reranker and no embedder: the packet order IS the fused order, so a list's effect is visible directly.
const lexicalOnly = () => ({ ...baseInput(), embedder: null, reranker: null });

function world(units: StoredUnit[], lexicalIds: string[]) {
  harness.reset(units);
  harness.state.scenario.lexicalIds = lexicalIds;
  harness.state.scenario.denseIds = [];
}

describe("pool-local lists (bm25, exact, dates)", () => {
  const POOL = [
    unit({ unit_id: "retrieval-unit-a", text: "Meeting notes covering budget and several other agenda items in a long document about planning." }),
    unit({ unit_id: "retrieval-unit-b", text: "budget budget approved." }),
    unit({ unit_id: "retrieval-unit-c", text: "Caroline Smith met 3 vendors on 2023-05-17." }),
  ];
  beforeEach(() => world(POOL, ["retrieval-unit-a", "retrieval-unit-b", "retrieval-unit-c"]));

  it("off: the lexical order stands", async () => {
    expect(ids(await runRetrievalPipeline({ ...lexicalOnly(), question: "budget notes" }))).toEqual(["retrieval-unit-a", "retrieval-unit-b", "retrieval-unit-c"]);
  });

  it("bm25 on: a unit lexical ranked last but short and term-dense passes the unit that has no match, and diagnostics say so", async () => {
    harness.state.scenario.lexicalIds = ["retrieval-unit-a", "retrieval-unit-c", "retrieval-unit-b"];
    expect(ids(await runRetrievalPipeline({ ...lexicalOnly(), question: "budget" }))).toEqual(["retrieval-unit-a", "retrieval-unit-c", "retrieval-unit-b"]);
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: "budget", sota: { bm25: true } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ids(result)).toEqual(["retrieval-unit-a", "retrieval-unit-b", "retrieval-unit-c"]);
    expect(result.diagnostics.sota).toMatchObject({ bm25Count: 2, exactCount: 0, dateCount: 0, bridgeRounds: 0 });
  });

  it("exact on: a 1-digit number and a multi-word name lift the unit that holds them", async () => {
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "Which vendors did Caroline Smith meet in 3 sessions?" });
    expect(ids(off)).toEqual(["retrieval-unit-a", "retrieval-unit-b", "retrieval-unit-c"]);
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "Which vendors did Caroline Smith meet in 3 sessions?", sota: { exact: true } });
    expect(ids(on)[0]).toBe("retrieval-unit-c");
    expect(on.ok && on.diagnostics.sota?.exactCount).toBe(1);
  });

  it("dates on: 'yesterday' resolved against the anchor lifts the unit that mentions that day; diagnostics name the expression", async () => {
    const question = "What did Caroline do yesterday?";
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question });
    expect(ids(off)[0]).toBe("retrieval-unit-a");
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: { dates: { anchorDate: "2023-05-18" } } });
    expect(ids(on)[0]).toBe("retrieval-unit-c");
    expect(on.ok && on.diagnostics.sota?.matchedDateExpressions).toEqual(["yesterday"]);
    expect(on.ok && on.diagnostics.sota?.dateMode).toBe("range");
  });

  it("dates on (Mem0-style additive temporal intent): 'When did...' nudges a dated unit above a close undated unit without hard-filtering out strong semantic matches", async () => {
    const question = "When did Caroline meet vendors?";
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question });
    expect(ids(off)[0]).toBe("retrieval-unit-a");

    // In lexical-only mode, unit-c is dated and unit-a/unit-b are undated: additive temporal intent nudges dated unit-c up.
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: { dates: { anchorDate: "2023-05-18" } } });
    expect(ids(on)[0]).toBe("retrieval-unit-c");
    expect(on.ok && on.diagnostics.sota?.dateMode).toBe("intent");
    expect(on.ok && on.diagnostics.sota?.dateCount).toBe(1);
    // Undated units are NEVER hard-filtered out
    expect(ids(on)).toEqual(expect.arrayContaining(["retrieval-unit-a", "retrieval-unit-b", "retrieval-unit-c"]));

    // Non-hard-filtering guarantee: when an undated unit has strong semantic+lexical rank (rank 1 in both)
    // and a dated distractor is weak (rank 3 lexical, absent from dense), the strong undated semantic match STILL wins!
    harness.state.scenario.denseIds = ["retrieval-unit-a", "retrieval-unit-b"];
    const semanticWins = await runRetrievalPipeline({
      ...baseInput(),
      reranker: null,
      question,
      sota: { dates: { anchorDate: "2023-05-18" } },
    });
    expect(ids(semanticWins)[0]).toBe("retrieval-unit-a");
    expect(ids(semanticWins)).toContain("retrieval-unit-c");
  });

  it("dates on: matches a unit with a compile-time annotated date or inline session reference date", async () => {
    world(
      [
        unit({ unit_id: "retrieval-unit-undated", text: "Melanie went to the clinic for a routine checkup." }),
        unit({ unit_id: "retrieval-unit-annotated", text: "D1:2 Melanie: I went to the clinic yesterday [2023-05-07]." }),
      ],
      ["retrieval-unit-undated", "retrieval-unit-annotated"],
    );
    const on = await runRetrievalPipeline({
      ...lexicalOnly(),
      question: "What did Melanie do yesterday?",
      sota: { dates: { anchorDate: "2023-05-08" } },
    });
    expect(ids(on)[0]).toBe("retrieval-unit-annotated");
    expect(on.ok && on.diagnostics.sota?.dateMode).toBe("range");
  });

  it("dates on but the question has no date expression: identical order to off, nothing added to the fusion", async () => {
    const question = "What did Caroline do?";
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question });
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: { dates: { anchorDate: "2023-05-18" } } });
    expect(ids(on)).toEqual(ids(off));
    expect(on.ok && on.diagnostics.sota?.dateCount).toBe(0);
    expect(on.ok && on.diagnostics.sota?.dateMode).toBe("none");
  });

  it("a pool pass hydrates the pool once more than off, and nothing else about the request pattern changes", async () => {
    await runRetrievalPipeline({ ...lexicalOnly(), question: "budget notes" });
    const off = unitReads().length;
    harness.state.requests = [];
    await runRetrievalPipeline({ ...lexicalOnly(), question: "budget notes", sota: { bm25: true } });
    expect(unitReads().length).toBe(off + 1);
    expect(lexicalCalls()).toHaveLength(1);
  });

  it("fails closed on a blocked source BEFORE the pool text is read for ranking, with the same code as off", async () => {
    harness.state.scenario.sourceBlocked = true;
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "budget notes" });
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "budget notes", sota: { bm25: true } });
    expect(off.ok).toBe(false);
    expect(on).toEqual(off);
  });

  it("projected viewer: a hidden document's unit never reaches the packet or the pool lists", async () => {
    harness.state.scenario.units = [...POOL, unit({ unit_id: "retrieval-unit-h", document_id: "doc-hidden", text: "budget budget budget budget secret." })];
    harness.state.scenario.lexicalIds = ["retrieval-unit-h", "retrieval-unit-a", "retrieval-unit-b"];
    const projection = { kind: "partial" as const, key: "7:sha256:x", allowedDocumentIds: new Set(["doc-1"]), sourceCount: 2, admittedSourceCount: 1 };
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: "budget notes", projection, sota: { bm25: true, exact: true } });
    expect(result.ok).toBe(true);
    expect(ids(result)).not.toContain("retrieval-unit-h");
  });

  it("a malformed measurement config rejects loudly instead of measuring the wrong arm", async () => {
    await expect(runRetrievalPipeline({ ...lexicalOnly(), sota: { bm25: "yes" } as never })).rejects.toThrow(/bm25/);
    await expect(runRetrievalPipeline({ ...lexicalOnly(), sota: { dates: { anchorDate: "2023-02-30" } } })).rejects.toThrow();
  });
});

describe("query-time relative-date backfill from a session heading chunk (locomo_c06_q010)", () => {
  const CONV06 = "doc-locomo-conv06";
  const OLD_HEADING = unit({
    unit_id: "retrieval-unit-session1-heading",
    document_id: CONV06,
    page_number1: 1,
    text: "Session 1 — 3:47 pm on 17 March, 2022\nD1:1 James: Hey John! How's it going?",
  });
  // Indexed LoCoMo chunks are OCR regions: the Session 5 heading block and the D5:1 turn block are
  // separate chunks on the same page, ordered only by their bounding boxes.
  const SESSION5_HEADING = unit({
    unit_id: "retrieval-unit-session5-heading",
    document_id: CONV06,
    page_number1: 4,
    bbox1000: [100, 100, 900, 140],
    text: "D4:25 John: Let me know how it goes. Stay safe. Talk to you soon. Bye!\nSession 5 — 9:52 am on 12 April, 2022",
  });
  const SESSION6_HEADING = unit({
    unit_id: "retrieval-unit-session6-heading",
    document_id: CONV06,
    page_number1: 4,
    bbox1000: [100, 500, 900, 540],
    text: "Session 6 — 9:32 pm on 20 April, 2022",
  });
  const D5_1_TEXT =
    "D5:1 James: Hey John! Long time no chat - I adopted a pup from a shelter in Stamford last week and my days have been so much happier with him in the fam. I named it";
  const D5_1 = unit({
    unit_id: "retrieval-unit-d5-1",
    document_id: CONV06,
    page_number1: 4,
    bbox1000: [100, 300, 900, 340],
    text: D5_1_TEXT,
  });
  const OTHER_DOC_HEADING = unit({
    unit_id: "retrieval-unit-other-doc-heading",
    document_id: "doc-other",
    page_number1: 3,
    text: "Session 5 — 9:52 am on 12 April, 2022",
  });
  const question = "When did James adopt Ned?";
  const dates = { dates: { anchorDate: "2022-11-07" } } as const;
  const documentReads = () => harness.state.requests.filter((r) => decodeURIComponent(r.url).includes("document_id=eq."));

  it("annotates the selected D5:1 chunk with the Session 5 range recovered from the separate heading chunk", async () => {
    world([OLD_HEADING, SESSION5_HEADING, SESSION6_HEADING, D5_1, OTHER_DOC_HEADING], ["retrieval-unit-d5-1"]);
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: dates });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const item = result.packet.items.find((entry) => entry.unitId === "retrieval-unit-d5-1");
    expect(item?.text).toBe(
      "D5:1 James: Hey John! Long time no chat - I adopted a pup from a shelter in Stamford last week [2022-04-04..2022-04-10] and my days have been so much happier with him in the fam. I named it",
    );
    expect(item?.pageNumber1).toBe(4);
    expect(item?.text).not.toContain("2022-03-");
    const reads = documentReads();
    expect(reads).toHaveLength(1);
    const url = decodeURIComponent(reads[0]!.url);
    expect(url).toContain(`workspace_key=eq.${WORKSPACE}`);
    expect(url).toContain("compile_run_id=eq.");
    expect(url).toContain(`document_id=eq.${CONV06}`);
    expect(url).toContain("unit_type=eq.section");
    expect(url).toContain("page_number1=lte.4");
    expect(url).toContain("order=page_number1.desc");
  });

  it("uses a Session N heading on an earlier page even when the target chunk has no bbox", async () => {
    const heading = unit({
      unit_id: "retrieval-unit-session5-earlier-page",
      document_id: CONV06,
      page_number1: 3,
      text: "Session 5 — 9:52 am on 12 April, 2022",
    });
    const target = unit({
      unit_id: "retrieval-unit-d5-1-no-bbox",
      document_id: CONV06,
      page_number1: 4,
      bbox1000: null,
      text: D5_1_TEXT,
    });
    world([heading, target], ["retrieval-unit-d5-1-no-bbox"]);
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: dates });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.items[0]?.text).toContain("last week [2022-04-04..2022-04-10]");
  });

  it("still resolves D5:1 when a far-later chunk of the same document is packed beside it (Wave 2 R5 regression)", async () => {
    // R5 packed D5:1 (page 4) together with D31 turns on pages 25-26. One shared look-back up to
    // page 26 is newest-first and bounded at 64 rows, so it returned only pages near 26 and the
    // Session 5 heading on page 4 fell out of the window: "last week" stayed unresolved.
    const fillers = Array.from({ length: 80 }, (_, index) => unit({
      unit_id: `retrieval-unit-filler-${String(index).padStart(3, "0")}`,
      document_id: CONV06,
      page_number1: 6 + (index % 20),
      bbox1000: [100, 100 + index, 900, 130 + index],
      text: `Unrelated filler passage number ${index} about nothing in particular.`,
    }));
    const lateTurn = unit({
      unit_id: "retrieval-unit-d31-13",
      document_id: CONV06,
      page_number1: 26,
      bbox1000: [100, 300, 900, 340],
      text: "D31:13 James: Those rescue dogs were so cute, I wanted to take them all home.",
    });
    world(
      [OLD_HEADING, SESSION5_HEADING, SESSION6_HEADING, D5_1, ...fillers, lateTurn],
      ["retrieval-unit-d5-1", "retrieval-unit-d31-13"],
    );
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: dates });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const item = result.packet.items.find((entry) => entry.unitId === "retrieval-unit-d5-1");
    expect(item?.text).toContain("last week [2022-04-04..2022-04-10]");
    // One bounded look-back per distinct page, each starting at that unit's own page.
    const pages = documentReads()
      .map((read) => /page_number1=lte\.(\d+)/.exec(decodeURIComponent(read.url))?.[1])
      .sort();
    expect(pages).toEqual(["26", "4"]);
    expect(result.diagnostics.degradations ?? []).not.toContain("sota session heading lookup skipped: RETRIEVAL_STORE_READ_FAILED");
  });

  it("shares one look-back between selected chunks of the same document and page", async () => {
    const sibling = unit({
      unit_id: "retrieval-unit-d5-3",
      document_id: CONV06,
      page_number1: 4,
      bbox1000: [100, 400, 900, 440],
      text: "D5:3 James: Thanks, John! I got him last week and we are bonding.",
    });
    world([OLD_HEADING, SESSION5_HEADING, SESSION6_HEADING, D5_1, sibling], ["retrieval-unit-d5-1", "retrieval-unit-d5-3"]);
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: dates });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.items.map((entry) => entry.text).join("\n")).toContain("last week [2022-04-04..2022-04-10]");
    expect(documentReads()).toHaveLength(1);
  });

  it("never borrows another session's heading when the turn's own session heading is absent", async () => {
    world([OLD_HEADING, SESSION6_HEADING, D5_1], ["retrieval-unit-d5-1"]);
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: dates });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.items[0]?.text).toBe(D5_1_TEXT);
    expect(documentReads()).toHaveLength(1);
  });

  it("for a chunk without turn ids, uses the nearest preceding heading in page and bbox order, carrying it past heading-less chunks", async () => {
    const doc = "doc-generic";
    const heading = unit({
      unit_id: "retrieval-unit-generic-heading",
      document_id: doc,
      page_number1: 1,
      bbox1000: [100, 80, 900, 120],
      text: "Session 5 — 9:52 am on 12 April, 2022",
    });
    const headingless = unit({
      unit_id: "retrieval-unit-generic-middle",
      document_id: doc,
      page_number1: 2,
      bbox1000: [100, 80, 900, 120],
      text: "D5:2 John: Congrats on getting a pup!",
    });
    const laterHeading = unit({
      unit_id: "retrieval-unit-generic-later-heading",
      document_id: doc,
      page_number1: 2,
      bbox1000: [100, 600, 900, 640],
      text: "Session 6 — 9:32 pm on 20 April, 2022",
    });
    const target = unit({
      unit_id: "retrieval-unit-generic-target",
      document_id: doc,
      page_number1: 2,
      bbox1000: [100, 300, 900, 340],
      text: "He adopted a pup from a shelter last week.",
    });
    world([heading, headingless, laterHeading, target], ["retrieval-unit-generic-target"]);
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: "When did he adopt the pup?", sota: dates });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.items[0]?.text).toBe("He adopted a pup from a shelter last week [2022-04-04..2022-04-10].");
  });

  it("annotates a chunk that carries its own session heading without reading earlier chunks (locomo_c08_q013 shape)", async () => {
    const inlineHeading = unit({
      unit_id: "retrieval-unit-d3-1",
      document_id: "doc-locomo-conv08",
      page_number1: 2,
      text: "D2:17 Melanie: okay\nSession 3 — 3:55 pm on 6 June, 2023\nD3:1 Evan: I had a health scare last week – a sudden heart palpitation incident that really shook me up.",
    });
    world([inlineHeading], ["retrieval-unit-d3-1"]);
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: "When did Evan have his heart palpitation incident?", sota: dates });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.items[0]?.text).toContain("last week [2023-05-29..2023-06-04]");
    expect(documentReads()).toHaveLength(0);
  });

  it("resolves an inline Session 3 heading and D3:1 turn against Session 3, never the Session 2 fallback (locomo_c04_q015 shape)", async () => {
    const session2Heading = unit({
      unit_id: "retrieval-unit-session2-heading",
      document_id: "doc-locomo-conv04",
      page_number1: 1,
      text: "Session 2 — 9:40 am on 15 May, 2023",
    });
    const inlineChunk = unit({
      unit_id: "retrieval-unit-inline-d3-1",
      document_id: "doc-locomo-conv04",
      page_number1: 2,
      text: "D2:17 Melanie: I saw the doctor yesterday Session 3 — 3:55 pm on 6 June, 2023 D3:1 Evan: I had a health scare last week – a sudden heart palpitation incident that really shook me up.",
    });
    world([session2Heading, inlineChunk], ["retrieval-unit-inline-d3-1"]);
    const result = await runRetrievalPipeline({
      ...lexicalOnly(),
      question: "When did Evan have his heart palpitation incident?",
      sota: dates,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const text = result.packet.items[0]?.text ?? "";
    expect(text).toContain("last week [2023-05-29..2023-06-04]");
    expect(text).not.toContain("2023-05-08..2023-05-14");
  });

  it("skips text compiled with #496 annotations and leaves off-arm runs untouched, with no document read", async () => {
    const compiled = unit({
      unit_id: "retrieval-unit-d5-1-compiled",
      document_id: CONV06,
      page_number1: 4,
      text: "D5:1 James: I adopted a pup from a shelter in Stamford last week [2022-04-04..2022-04-10].",
    });
    world([SESSION5_HEADING, compiled], ["retrieval-unit-d5-1-compiled"]);
    const annotated = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: dates });
    expect(annotated.ok && annotated.packet.items[0]?.text).toBe(compiled.text);
    expect(documentReads()).toHaveLength(0);

    world([SESSION5_HEADING, D5_1], ["retrieval-unit-d5-1"]);
    const base = await runRetrievalPipeline({ ...lexicalOnly(), question });
    expect(base.ok && base.packet.items[0]?.text).toBe(D5_1_TEXT);
    expect(documentReads()).toHaveLength(0);

    harness.state.requests = [];
    const bm25Only = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: { bm25: true } });
    expect(bm25Only.ok && bm25Only.packet.items[0]?.text).toBe(D5_1_TEXT);
    expect(documentReads()).toHaveLength(0);
  });

  it("fails closed to the original text with a named degradation when the document read fails", async () => {
    world([OLD_HEADING, SESSION5_HEADING, D5_1], ["retrieval-unit-d5-1"]);
    harness.state.scenario.documentReadFail = true;
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: dates });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.items[0]?.text).toBe(D5_1_TEXT);
    expect(result.diagnostics.degradations).toContain("sota session heading lookup skipped: RETRIEVAL_STORE_READ_FAILED");
  });
});

describe("SOTA3 multihop composition points", () => {
  const SUB_WORLD = [
    unit({ unit_id: "retrieval-unit-apple", text: "Apple reported revenue growth." }),
    unit({ unit_id: "retrieval-unit-ms", text: "Microsoft reported revenue growth too." }),
  ];

  it("decompose: one extra lexical search and one extra embed per sub-question, and a list only a sub-question can fill reaches the packet", async () => {
    world(SUB_WORLD, ["retrieval-unit-apple"]);
    harness.state.scenario.lexicalRules = [{ token: "apple", ids: ["retrieval-unit-apple"] }, { token: "microsoft", ids: ["retrieval-unit-ms"] }];
    const question = "Compare Apple and Microsoft revenue";
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question });
    expect(ids(off)).toEqual(["retrieval-unit-apple"]);
    expect(lexicalCalls()).toHaveLength(1);

    harness.state.requests = [];
    const embedder = baseInput().embedder;
    const embed = vi.spyOn(embedder, "embedQuery");
    const on = await runRetrievalPipeline({ ...baseInput(), embedder, reranker: null, question, sota: { multihop: { decompose: true } } });
    expect(ids(on)).toContain("retrieval-unit-ms");
    expect(lexicalCalls()).toHaveLength(3); // the original is always searched, plus one per sub-question
    expect(embed.mock.calls.map((call) => call[0])).toEqual(expect.arrayContaining([question, "Compare Apple revenue", "Compare Microsoft revenue"]));
    expect(on.ok && on.diagnostics.sota?.subQuestionCount).toBe(2);
  });

  it("decompose on a question that does not decompose adds no call", async () => {
    world(SUB_WORLD, ["retrieval-unit-apple"]);
    await runRetrievalPipeline({ ...lexicalOnly(), question: "How is revenue growing overall?", sota: { multihop: { decompose: true } } });
    expect(lexicalCalls()).toHaveLength(1);
  });

  it("decompose and bridgeHop are skipped for a projected viewer, and the result says so", async () => {
    world(SUB_WORLD, ["retrieval-unit-apple"]);
    harness.state.scenario.lexicalRules = [{ token: "microsoft", ids: ["retrieval-unit-ms"] }];
    const projection = { kind: "partial" as const, key: "7:sha256:x", allowedDocumentIds: new Set(["doc-1"]), sourceCount: 2, admittedSourceCount: 1 };
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: "Compare Apple and Microsoft revenue", projection, sota: { multihop: { decompose: true, bridgeHop: true } } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(lexicalCalls()).toHaveLength(1);
    expect(result.diagnostics.degradations).toContain("sota multihop retrieval skipped: projected viewer");
  });

  it("bridgeHop: a term found only in first-hop evidence drives a second search that surfaces the second-hop unit; the loop stops with a reason", async () => {
    const hop1 = unit({ unit_id: "retrieval-unit-h1", text: "Widget is made by Acme Corporation in Ohio." });
    const hop2 = unit({ unit_id: "retrieval-unit-h2", text: "Acme Corporation was founded by Jane Roe in 1950." });
    world([hop1, hop2], ["retrieval-unit-h1"]);
    harness.state.scenario.lexicalRules = [{ token: "acme", ids: ["retrieval-unit-h2"] }];
    const question = "Who founded the company that makes Widget?";
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question });
    expect(ids(off)).toEqual(["retrieval-unit-h1"]);

    harness.state.requests = [];
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: { multihop: { bridgeHop: true } } });
    expect(ids(on)).toEqual(expect.arrayContaining(["retrieval-unit-h1", "retrieval-unit-h2"]));
    expect(on.ok && on.diagnostics.sota!.bridgeRounds).toBeGreaterThanOrEqual(1);
    expect(on.ok && on.diagnostics.sota!.bridgeStop).toEqual(expect.any(String));
    const hopQuery = (lexicalCalls()[1]?.body as { p_query_tokens: string[] }).p_query_tokens;
    expect(hopQuery).toContain("acme");
    expect(hopQuery).toContain("widget"); // the question's own terms stay, so the hop cannot drift off the question
  });

  it("bridgeHop with maxExtraRounds 0 never runs a round", async () => {
    world([unit({ unit_id: "retrieval-unit-h1", text: "Widget is made by Acme Corporation in Ohio." })], ["retrieval-unit-h1"]);
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "Who founded the company that makes Widget?", sota: { multihop: { bridgeHop: true, maxExtraRounds: 0 } } });
    expect(on.ok && on.diagnostics.sota).toMatchObject({ bridgeRounds: 0, bridgeStop: "budget_exhausted" });
    expect(lexicalCalls()).toHaveLength(1);
  });

  it("graphDepth2: a unit reachable only through a depth-1 neighbour's entity enters via structure2, with no extra store read", async () => {
    const seed = unit({ unit_id: "retrieval-unit-s", text: "seed passage about topic", claim_ids: ["c1"], entity_ids: [] });
    const near = unit({ unit_id: "retrieval-unit-n", text: "neighbour passage", claim_ids: ["c1"], entity_ids: ["e2"] });
    const far = unit({ unit_id: "retrieval-unit-f", text: "far passage", claim_ids: [], entity_ids: ["e2"] });
    world([seed, near, far], ["retrieval-unit-s"]);
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "tell me about the topic" });
    expect(ids(off)).not.toContain("retrieval-unit-f");
    const offReads = harness.state.requests.length;

    harness.state.requests = [];
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "tell me about the topic", sota: { multihop: { graphDepth2: true } } });
    expect(ids(on)).toContain("retrieval-unit-f");
    expect(on.ok && on.diagnostics.sota?.structure2Count).toBe(2);
    expect(harness.state.requests.length).toBe(offReads);
  });

  it("graphDepth2: still fires via 2-hop PPR even when initial lexical search returns every unit in the collection", async () => {
    const seed = unit({ unit_id: "retrieval-unit-s", text: "seed passage about topic", claim_ids: ["c1"], entity_ids: [] });
    const near = unit({ unit_id: "retrieval-unit-n", text: "neighbour passage", claim_ids: ["c1"], entity_ids: ["e2"] });
    const far = unit({ unit_id: "retrieval-unit-f", text: "far passage", claim_ids: [], entity_ids: ["e2"] });
    world([seed, near, far], ["retrieval-unit-s", "retrieval-unit-n", "retrieval-unit-f"]);

    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "tell me about the topic", sota: { multihop: { graphDepth2: true } } });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(on.diagnostics.sota?.structure2Count).toBe(2);
  });

  it("graphDepth2 + bridgeHop: falls back to 2-hop text-entity PPR when claim_ids and entity_ids are empty", async () => {
    const u1 = unit({ unit_id: "retrieval-unit-t1", text: "Widget is manufactured by Acme Corp.", claim_ids: [], entity_ids: [] });
    const u2 = unit({ unit_id: "retrieval-unit-t2", text: "Acme Corp partnered with Jane Roe.", claim_ids: [], entity_ids: [] });
    const u3 = unit({ unit_id: "retrieval-unit-t3", text: "Jane Roe lives in Oslo.", claim_ids: [], entity_ids: [] });
    world([u1, u2, u3], ["retrieval-unit-t1", "retrieval-unit-t2", "retrieval-unit-t3"]);
    harness.state.scenario.lexicalRules = [{ token: "acme", ids: ["retrieval-unit-t2", "retrieval-unit-t3"] }];

    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "Where does the partner of Widget maker live?", sota: { multihop: true } });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(on.diagnostics.sota?.bridgeRounds).toBeGreaterThanOrEqual(1);
    expect(on.diagnostics.sota?.structure2Count).toBeGreaterThan(0);
  });

  it("bridgeHop: lifts a hop-2 target already in the initial pool beyond contextLimit and falls back past contextLimit when top hits lack bridges", async () => {
    const filler = unit({ unit_id: "retrieval-unit-fill", text: "general overview with no names here." });
    const hop1 = unit({ unit_id: "retrieval-unit-h1", text: "Widget is made by Acme Corporation." });
    const hop2 = unit({ unit_id: "retrieval-unit-h2", text: "Acme Corporation was founded by Jane Roe." });
    world([filler, hop1, hop2], ["retrieval-unit-fill", "retrieval-unit-h1", "retrieval-unit-h2"]);
    harness.state.scenario.lexicalRules = [{ token: "acme", ids: ["retrieval-unit-h2", "retrieval-unit-h1"] }];

    const on = await runRetrievalPipeline({
      ...lexicalOnly(),
      question: "Who founded the company that makes Widget?",
      contextLimit: 2,
      sota: { multihop: { bridgeHop: true } },
    });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(on.diagnostics.sota?.bridgeRounds).toBe(1);
    // hop2 was already in poolIds (rank 3); bridgeHop (weight 0.5) still keeps it inside the packet.
    // At weight 1 it overtook hop1 for a single slot; the 0.5 cap (anchor-patch B) intentionally stops that.
    expect(ids(on)).toContain("retrieval-unit-h2");
  });

  it("multihop: true shorthand activates decompose, bridgeHop, and graphDepth2 together", async () => {
    const u1 = unit({ unit_id: "retrieval-unit-a", text: "Apple worked with Acme Corp.", claim_ids: ["c1"], entity_ids: [] });
    const u2 = unit({ unit_id: "retrieval-unit-m", text: "Microsoft worked with Beta Labs.", claim_ids: ["c1"], entity_ids: ["e2"] });
    const u3 = unit({ unit_id: "retrieval-unit-f", text: "Beta Labs is based in Zurich.", claim_ids: [], entity_ids: ["e2"] });
    world([u1, u2, u3], ["retrieval-unit-a"]);
    harness.state.scenario.lexicalRules = [
      { token: "apple", ids: ["retrieval-unit-a"] },
      { token: "microsoft", ids: ["retrieval-unit-m"] },
      { token: "acme", ids: ["retrieval-unit-f"] },
    ];
    const on = await runRetrievalPipeline({
      ...lexicalOnly(),
      question: "Compare Apple and Microsoft partners",
      sota: { multihop: true },
    });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(on.diagnostics.sota?.subQuestionCount).toBe(2);
    expect(on.diagnostics.sota?.bridgeRounds).toBeGreaterThanOrEqual(1);
    expect(on.diagnostics.sota?.structure2Count).toBeGreaterThan(0);
  });
});

describe("Patch 3: HippoRAG 2 local PPR + 1-CTE link expansion channels", () => {
  const MULTI_HOP_WORLD = () => [
    unit({ unit_id: "retrieval-unit-a-seed", text: "Widget is made by Acme.", claim_ids: [], entity_ids: ["entity-e1"] }),
    unit({ unit_id: "retrieval-unit-b-middle", text: "The maker partnered with Jane Roe.", claim_ids: [], entity_ids: ["entity-e1", "entity-e2"] }),
    unit({ unit_id: "retrieval-unit-c-target", text: "Jane Roe lives in Oslo.", claim_ids: [], entity_ids: ["entity-e2"] }),
    unit({ unit_id: "retrieval-unit-d-far", text: "Unrelated appendix content.", claim_ids: [], entity_ids: ["entity-e9"] }),
  ];

  it("ppr: a 2-hop terminal unit reachable only through the entity graph enters the packet via the ppr channel", async () => {
    world(MULTI_HOP_WORLD(), ["retrieval-unit-a-seed"]);
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "Where does Jane Roe live?" });
    expect(ids(off)).not.toContain("retrieval-unit-c-target");

    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "Where does Jane Roe live?", sota: { ppr: true } });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(ids(on)).toContain("retrieval-unit-a-seed");
    expect(ids(on)).toContain("retrieval-unit-c-target");
    expect(ids(on)).not.toContain("retrieval-unit-d-far");
    expect(on.diagnostics.sota?.pprCount).toBeGreaterThan(0);
    const sota = on.diagnostics.sota!;
    expect(sota.pprEdgeCount).toBeGreaterThan(0);
    expect(sota.pprMentionEdgeCount).toBeGreaterThan(0);
    expect(sota.pprSynonymyEdgeCount).toBe(0);
    expect(sota.pprEdgeCount).toBe(sota.pprMentionEdgeCount + sota.pprSynonymyEdgeCount);
    expect(sota.pprMatchedEntityCount).toBeGreaterThan(0);
    expect(sota.pprEntitySeedCount).toBeGreaterThan(0);
    expect(sota.pprEntitySeedCount).toBeLessThanOrEqual(5);
    expect(sota.pprDenseFallback).toBe(false);
  });

  it("ppr: falls back safely to the dense ranking when no entity seeds match (no graph noise added)", async () => {
    const plain = [
      unit({ unit_id: "retrieval-unit-p1", text: "plain notes about budgets and planning.", claim_ids: [], entity_ids: [] }),
      unit({ unit_id: "retrieval-unit-p2", text: "plain notes about schedules.", claim_ids: [], entity_ids: [] }),
    ];
    world(plain, ["retrieval-unit-p1", "retrieval-unit-p2"]);
    harness.state.scenario.denseIds = [];
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "budget planning notes" });
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "budget planning notes", sota: { ppr: true } });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(ids(on)).toEqual(ids(off));
    expect(on.diagnostics.sota?.pprCount).toBe(0);
    expect(on.diagnostics.sota?.pprDenseFallback).toBe(true);
    expect(on.diagnostics.sota?.pprMatchedEntityCount).toBe(0);
    expect(on.diagnostics.sota?.pprEntitySeedCount).toBe(0);
    expect(on.diagnostics.sota?.pprEdgeCount).toBe(0);
  });

  it("linkExpansion: a co-occurrence link expands from the top seeds and surfaces an unretrieved 2-hop unit", async () => {
    world(MULTI_HOP_WORLD(), ["retrieval-unit-a-seed"]);
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "Where does Jane Roe live?" });
    expect(ids(off)).not.toContain("retrieval-unit-c-target");

    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "Where does Jane Roe live?", sota: { linkExpansion: true } });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(ids(on)).toContain("retrieval-unit-c-target");
    expect(on.diagnostics.sota?.linkExpansionCount).toBeGreaterThan(0);
    const sota = on.diagnostics.sota!;
    expect(sota.linkExpansionLinkCount).toBeGreaterThan(0);
    expect(sota.linkExpansionFactCount).toBeGreaterThan(0);
    expect(sota.linkExpansionCooccurrenceCount).toBeGreaterThan(0);
    expect(sota.linkExpansionCooccurrenceCount + sota.linkExpansionSemanticCount
      + sota.linkExpansionTemporalCount + sota.linkExpansionCausalCount).toBe(sota.linkExpansionLinkCount);
  });

  it("linkExpansion: a world with no shared entities yields no links and leaves the ranking unchanged", async () => {
    const isolated = [
      unit({ unit_id: "retrieval-unit-i1", text: "first isolated note about budget.", claim_ids: [], entity_ids: ["entity-alpha"] }),
      unit({ unit_id: "retrieval-unit-i2", text: "second isolated note about budget.", claim_ids: [], entity_ids: ["entity-beta"] }),
    ];
    world(isolated, ["retrieval-unit-i1", "retrieval-unit-i2"]);
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "budget notes" });
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "budget notes", sota: { linkExpansion: true } });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(ids(on)).toEqual(ids(off));
    expect(on.diagnostics.sota?.linkExpansionCount).toBe(0);
    expect(on.diagnostics.sota?.linkExpansionLinkCount).toBe(0);
    expect(on.diagnostics.sota?.linkExpansionCooccurrenceCount).toBe(0);
    expect(on.diagnostics.sota?.linkExpansionSemanticCount).toBe(0);
    expect(on.diagnostics.sota?.linkExpansionTemporalCount).toBe(0);
    expect(on.diagnostics.sota?.linkExpansionCausalCount).toBe(0);
  });

  it("ppr + linkExpansion with object configs compose and projected viewers never see hidden docs", async () => {
    const units = [
      unit({ unit_id: "retrieval-unit-seed", document_id: "doc-1", text: "Widget is made by Acme.", claim_ids: [], entity_ids: ["entity-e1"] }),
      unit({ unit_id: "retrieval-unit-hidden-mid", document_id: "doc-hidden", text: "Acme partnered with Jane Roe.", claim_ids: [], entity_ids: ["entity-e1", "entity-e2"] }),
      unit({ unit_id: "retrieval-unit-hidden-target", document_id: "doc-hidden", text: "Jane Roe lives in Oslo.", claim_ids: [], entity_ids: ["entity-e2"] }),
    ];
    harness.reset(units);
    harness.state.scenario.lexicalIds = ["retrieval-unit-seed"];
    harness.state.scenario.denseIds = [];
    const projection = { kind: "partial" as const, key: "7:sha256:x", allowedDocumentIds: new Set(["doc-1"]), sourceCount: 2, admittedSourceCount: 1 };
    const result = await runRetrievalPipeline({
      ...lexicalOnly(),
      question: "Where does Jane Roe live?",
      projection,
      sota: {
        ppr: { damping: 0.5, passageWeight: 0.05, topK: 20, maxEntitySeeds: 5 },
        linkExpansion: { maxHops: 2, hopDecay: 0.5, semanticTopK: 5, temporalSigmaHours: 24, maxLinksPerNode: 20 },
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ids(result)).not.toContain("retrieval-unit-hidden-mid");
    expect(ids(result)).not.toContain("retrieval-unit-hidden-target");
  });

  it("malformed ppr/linkExpansion configs reject loudly", async () => {
    world(MULTI_HOP_WORLD(), ["retrieval-unit-a-seed"]);
    await expect(runRetrievalPipeline({ ...lexicalOnly(), question: "Where does Jane Roe live?", sota: { ppr: { damping: 2 } } })).rejects.toThrow(/ppr\.damping/);
    await expect(runRetrievalPipeline({ ...lexicalOnly(), question: "Where does Jane Roe live?", sota: { linkExpansion: { maxHops: 0 } } })).rejects.toThrow(/maxHops/);
  });
});

describe("(b) cross-encoder stays where it was", () => {
  it("every ON arm still hands the pool to the configured reranker against the ORIGINAL question", async () => {
    world(UNITS, ["retrieval-unit-1", "retrieval-unit-2"]);
    const reranker = overlapReranker();
    const spy = vi.spyOn(reranker, "rerank");
    const question = "notice period days";
    await runRetrievalPipeline({ ...baseInput(), reranker, question, sota: { bm25: true, exact: true, multihop: { decompose: true, graphDepth2: true } } });
    expect(spy).toHaveBeenCalledOnce();
    expect(spy.mock.calls[0]![0]).toBe(question);
  });
});

describe("multi-signal top-25 expansion + post-rerank RRF (k=60) + MMR diversity", () => {
  it("with a reranker present, BM25/Exact/Chunk/Claim/Entity + RRF + MMR genuinely surfaces new top-10 evidence and defers near-duplicates", async () => {
    // 10 near-duplicate chunks that the reranker scores highest, plus distinct evidence ranked 11..16 by the reranker
    // that carry strong BM25, Exact ("7", "Caroline Smith"), Claim, and Entity signals.
    const dupes: StoredUnit[] = Array.from({ length: 10 }, (_, i) => unit({
      unit_id: `retrieval-unit-dup-${String(i + 1).padStart(2, "0")}`,
      document_id: "doc-1",
      unit_type: "section",
      text: `Vendor meeting summary covering quarterly planning agenda and general procurement overview section ${String.fromCharCode(65 + i)}.`,
    }));
    const exactHit = unit({
      unit_id: "retrieval-unit-exact-1",
      document_id: "doc-2",
      unit_type: "section",
      text: "Caroline Smith signed 7 exclusive supplier contracts in Zurich.",
      claim_ids: ["claim-caroline-contracts"],
      entity_ids: ["entity-caroline-smith"],
    });
    const claimHit = unit({
      unit_id: "retrieval-unit-claim-1",
      document_id: "doc-3",
      unit_type: "claim",
      text: "Claim: Caroline Smith approved 7 supplier contracts with 90-day payment terms.",
      claim_ids: ["claim-caroline-contracts"],
      entity_ids: ["entity-caroline-smith"],
    });
    const entityHit = unit({
      unit_id: "retrieval-unit-entity-1",
      document_id: "doc-4",
      unit_type: "entity",
      text: "Entity profile: Caroline Smith leads European vendor procurement in Zurich.",
      claim_ids: ["claim-caroline-contracts"],
      entity_ids: ["entity-caroline-smith"],
    });
    const tableHit = unit({
      unit_id: "retrieval-unit-table-1",
      document_id: "doc-5",
      unit_type: "table",
      text: "Procurement table: Caroline Smith | 7 contracts | Zurich hub | Q3.",
      claim_ids: ["claim-caroline-contracts"],
      entity_ids: ["entity-caroline-smith"],
    });

    const allUnits = [...dupes, exactHit, claimHit, entityHit, tableHit];
    const allIds = allUnits.map((u) => u.unit_id);
    harness.reset(allUnits);
    harness.state.scenario.lexicalIds = allIds;
    harness.state.scenario.denseIds = allIds;

    // A deterministic reranker that strictly prefers the 10 near-duplicate chunks over the 4 distinct evidence units
    // (reproducing the exact failure mode where cross-encoder top-10 erases SOTA signals).
    const dupeBiasedReranker = {
      identity: () => ({ provider: "fixture", model: "dupe-biased", revision: "fixture" }),
      rerank: async (_query: string, candidates: Array<{ id: string; text: string }>) => ({
        status: "ok" as const,
        ranked: candidates.map((c) => ({
          id: c.id,
          score: c.id.includes("dup-") ? 0.95 - Number(c.id.slice(-2)) * 0.001 : 0.70,
        })),
        receipt: {
          provider: "fixture", model: "dupe-biased", revision: "fixture", candidateCount: candidates.length,
          inputDigest: "sha256:x", outputDigest: "sha256:y", durationMs: 1, timedOut: false,
        },
      }),
    };

    const question = "How many supplier contracts did Caroline Smith sign (7) in Zurich?";
    const off = await runRetrievalPipeline({ ...baseInput(), question, reranker: dupeBiasedReranker, contextLimit: 10 });
    expect(off.ok).toBe(true);
    const offIds = ids(off);
    expect(offIds).toHaveLength(10);
    // OFF arm returns the 10 near-duplicate chunks and misses all 4 distinct evidence units.
    expect(offIds.every((id) => id.includes("dup-"))).toBe(true);

    const on = await runRetrievalPipeline({
      ...baseInput(),
      question,
      reranker: dupeBiasedReranker,
      contextLimit: 10,
      sota: { bm25: true, exact: true, chunk: true, claim: true, entity: true, mmr: true, channelLimit: 25 },
    });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    const onIds = ids(on);
    expect(onIds).toHaveLength(10);
    // ON arm genuinely surfaces all 4 distinct evidence units into top-10 and defers near-duplicates.
    expect(onIds).toContain("retrieval-unit-exact-1");
    expect(onIds).toContain("retrieval-unit-claim-1");
    expect(onIds).toContain("retrieval-unit-entity-1");
    expect(onIds).toContain("retrieval-unit-table-1");
    expect(onIds).not.toEqual(offIds);
    expect(on.diagnostics.sota).toMatchObject({
      bm25Count: expect.any(Number),
      exactCount: 4,
      chunkCount: expect.any(Number),
      claimCount: 4,
      entityCount: 4,
    });
    expect(on.diagnostics.sota!.mmrDeferredCount).toBeGreaterThan(0);
    expect(on.diagnostics.sota!.expandedPoolCount).toBe(14);
  });
});

describe("Anchor-3 dynamic packing (cosine dedup + tau_min + token budget)", () => {
  const fixedScoreReranker = (scores: Record<string, number>): RerankerAdapter => ({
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

  const packingUnits = (): StoredUnit[] => [
    unit({ unit_id: "retrieval-unit-anchor-a", text: "Alpha anchor sentence about supplier contract terms and notice periods for vendors." }),
    unit({ unit_id: "retrieval-unit-anchor-b", text: "Beta anchor sentence describing payment schedule and invoice timing in detail." }),
    unit({ unit_id: "retrieval-unit-anchor-c", text: "Gamma anchor sentence summarizing delivery milestones for the active project." }),
    unit({ unit_id: "retrieval-unit-dup", text: "A paraphrased duplicate carrying none of the anchor wording at all." }),
    unit({ unit_id: "retrieval-unit-big", text: Array.from({ length: 60 }, (_, i) => `governance chunk ${i}`).join(" ") }),
    unit({ unit_id: "retrieval-unit-good", text: "Delta supporting sentence with distinct vendor obligations and audit rights." }),
    unit({ unit_id: "retrieval-unit-low", text: "Irrelevant filler sentence about weather and lunch menus." }),
  ];

  const packingEmbeddings = {
    "retrieval-unit-anchor-a": [1, 0, 0, 0, 0],
    "retrieval-unit-anchor-b": [0, 1, 0, 0, 0],
    "retrieval-unit-anchor-c": [0, 0, 1, 0, 0],
    "retrieval-unit-dup": [0.97, 0.24, 0, 0, 0], // cosine 0.97 to anchor-a >= 0.88
    "retrieval-unit-big": [0, 0, 0, 1, 0],
    "retrieval-unit-good": [0.7, 0.7, 0, 0, 0],
    "retrieval-unit-low": [0, 0, 0, 0, 1],
  };

  const packingScores = {
    "retrieval-unit-anchor-a": 0.95,
    "retrieval-unit-anchor-b": 0.9,
    "retrieval-unit-anchor-c": 0.85,
    "retrieval-unit-dup": 0.8,
    "retrieval-unit-big": 0.75,
    "retrieval-unit-good": 0.6,
    "retrieval-unit-low": 0.1,
  };

  function packingWorld(overrides: Partial<{ embeddings: Record<string, number[]>; embeddingsFail: boolean }> = {}) {
    const units = packingUnits();
    harness.reset(units);
    const allIds = units.map((entry) => entry.unit_id);
    harness.state.scenario.lexicalIds = allIds;
    harness.state.scenario.denseIds = allIds;
    harness.state.scenario.embeddings = overrides.embeddings ?? packingEmbeddings;
    if (overrides.embeddingsFail) harness.state.scenario.embeddingsFail = true;
  }

  const embeddingReads = () => harness.state.requests.filter((r) => r.url.includes("/foundation_retrieval_embeddings"));

  it("backfills below-tau_min candidates to the context limit in MMR order (9/20 canary regression)", async () => {
    const units = Array.from({ length: 16 }, (_, i) =>
      unit({ unit_id: `retrieval-unit-${i}`, text: `subject${i} clause${i} statement${i} detail${i}` }));
    harness.reset(units);
    harness.state.scenario.lexicalIds = units.map((entry) => entry.unit_id);
    harness.state.scenario.denseIds = units.map((entry) => entry.unit_id);
    const scores = Object.fromEntries(units.map((entry, i) => [entry.unit_id, i < 3 ? 0.9 - i * 0.05 : 0.2 - i * 0.001]));
    const run = (sota: NonNullable<Parameters<typeof runRetrievalPipeline>[0]["sota"]>) => runRetrievalPipeline({
      ...baseInput(),
      question: "supplier contract terms",
      reranker: fixedScoreReranker(scores),
      contextLimit: 10,
      sota,
    });
    const packed = await run({ packing: true, mmr: true });
    const unpacked = await run({ mmr: true });
    expect(packed.ok && unpacked.ok).toBe(true);
    if (!packed.ok || !unpacked.ok) return;
    expect(ids(packed)).toHaveLength(10);
    expect(ids(packed)).toEqual(ids(unpacked));
    expect(packed.diagnostics.sota).toMatchObject({ packingSelectedCount: 10, packingAnchorsSelected: 3 });
  });

  it("pins Anchor-3 first, defers below tau_min, drops cosine duplicate and over-budget candidates, and scopes the embeddings read", async () => {
    packingWorld();
    const result = await runRetrievalPipeline({
      ...baseInput(),
      question: "supplier contract terms",
      reranker: fixedScoreReranker(packingScores),
      contextLimit: 10,
      sota: { packing: { tokenBudget: 200, tauMin: 0.25, duplicateCosineThreshold: 0.88, anchorCount: 3 } },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ids(result)).toEqual([
      "retrieval-unit-anchor-a",
      "retrieval-unit-anchor-b",
      "retrieval-unit-anchor-c",
      "retrieval-unit-good",
      "retrieval-unit-low",
    ]);
    expect(result.diagnostics.sota).toMatchObject({
      packingApplied: true,
      packingSelectedCount: 5,
      packingAnchorsSelected: 3,
      packingDroppedByTauMin: 0,
      packingDroppedByDuplicate: 1,
      packingDroppedByBudget: 1,
    });
    expect(result.diagnostics.sota!.packingUsedTokens).toBeGreaterThan(0);
    expect(result.diagnostics.sota!.packingUsedTokens).toBeLessThanOrEqual(200);

    const reads = embeddingReads();
    expect(reads).toHaveLength(1);
    const url = decodeURIComponent(reads[0]!.url);
    expect(url).toContain(`workspace_key=eq.${WORKSPACE}`);
    expect(url).toContain(`retrieval_profile_id=eq.${PROFILE.id}`);
  });

  describe("packing.windowToBudget", () => {
    const HOT_ROW = "Purchases of property, plant and equipment (1,577) (1,432) (1,205)";
    const page = (label: string, hotLine: number, hot: string) =>
      Array.from({ length: 60 }, (_, i) => (i === hotLine ? hot : `${label} line item ${i} amount ${1000 + i} ${1100 + i}`)).join("\n");
    const longUnits = () => [
      unit({ unit_id: "retrieval-unit-long-a", text: page("alpha", 5, "alpha filler row") }),
      unit({ unit_id: "retrieval-unit-long-b", text: page("beta", 5, "beta filler row") }),
      unit({ unit_id: "retrieval-unit-long-c", text: page("gamma", 40, HOT_ROW) }),
    ];
    const longScores = { "retrieval-unit-long-a": 0.9, "retrieval-unit-long-b": 0.8, "retrieval-unit-long-c": 0.7 };
    const longEmbeddings = {
      "retrieval-unit-long-a": [1, 0, 0],
      "retrieval-unit-long-b": [0, 1, 0],
      "retrieval-unit-long-c": [0, 0, 1],
    };
    const run = async (packing: NonNullable<Parameters<typeof runRetrievalPipeline>[0]["sota"]>["packing"]) => {
      const units = longUnits();
      harness.reset(units);
      const allIds = units.map((entry) => entry.unit_id);
      harness.state.scenario.lexicalIds = allIds;
      harness.state.scenario.denseIds = allIds;
      harness.state.scenario.embeddings = longEmbeddings;
      return runRetrievalPipeline({
        ...baseInput(),
        question: "What were purchases of property plant and equipment in fiscal 2019?",
        reranker: fixedScoreReranker(longScores),
        contextLimit: 10,
        sota: { packing },
      });
    };

    it("off by default: units are admitted whole in rank order and the over-budget answer unit is compacted, not windowed", async () => {
      const result = await run({ tokenBudget: 1250 });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // Anchors that no longer fit are shortened by budget compaction rather than dropped, so the answer unit
      // survives -- but only as the compacted form of itself, and no window is cut for the units ahead of it.
      expect(ids(result)).toEqual(["retrieval-unit-long-a", "retrieval-unit-long-b", "retrieval-unit-long-c"]);
      expect(result.diagnostics.sota).toMatchObject({ packingDroppedByBudget: 0 });
      expect(result.diagnostics.sota!.packingWindowedCount).toBeUndefined();
      const texts = new Map(result.packet.items.map((item) => [item.unitId, item.text]));
      expect(texts.get("retrieval-unit-long-a")).toBe(longUnits()[0]!.text);
      expect(texts.get("retrieval-unit-long-b")).toBe(longUnits()[1]!.text);
      expect(texts.get("retrieval-unit-long-c")!.length).toBeLessThan(longUnits()[2]!.text.length);
      expect(texts.get("retrieval-unit-long-c")).toContain(HOT_ROW);
    });

    it("on: every unit is packed, the answer unit as a window of itself, within the budget", async () => {
      const result = await run({ tokenBudget: 1250, windowToBudget: true });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(ids(result)).toEqual(["retrieval-unit-long-a", "retrieval-unit-long-b", "retrieval-unit-long-c"]);
      expect(result.diagnostics.sota).toMatchObject({ packingDroppedByBudget: 0, packingWindowedCount: 3 });
      expect(result.diagnostics.sota!.packingUsedTokens).toBeLessThanOrEqual(1250);
      const texts = new Map(result.packet.items.map((item) => [item.unitId, item.text]));
      expect(texts.get("retrieval-unit-long-c")).toContain(HOT_ROW);
      for (const [unitId, text] of texts) {
        const whole = longUnits().find((entry) => entry.unit_id === unitId)!.text;
        expect(text.length).toBeLessThan(whole.length);
        expect(whole).toContain(text.replace(/^… /, "").replace(/ …$/, ""));
      }
    });

    it("on, with a selection that already fits: the packet is byte-identical to the off arm", async () => {
      const on = await run({ tokenBudget: 4096, windowToBudget: true });
      const off = await run({ tokenBudget: 4096 });
      expect(on.ok && off.ok).toBe(true);
      if (!on.ok || !off.ok) return;
      expect(on.packet.items.map((item) => [item.unitId, item.text])).toEqual(off.packet.items.map((item) => [item.unitId, item.text]));
      expect(on.diagnostics.sota!.packingWindowedCount).toBe(0);
    });
  });

  it("falls back to text-frequency cosine when embeddings are absent and still suppresses duplicates", async () => {
    const units = [
      unit({ unit_id: "retrieval-unit-a", text: "Notice period is thirty days for termination of this agreement." }),
      unit({ unit_id: "retrieval-unit-b", text: "Notice period is thirty days for termination of this agreement!" }),
      unit({ unit_id: "retrieval-unit-c", text: "Unrelated appendix content about renewal fees and signatures." }),
    ];
    harness.reset(units);
    harness.state.scenario.lexicalIds = units.map((entry) => entry.unit_id);
    harness.state.scenario.denseIds = units.map((entry) => entry.unit_id);
    const result = await runRetrievalPipeline({
      ...baseInput(),
      question: "notice period",
      reranker: fixedScoreReranker({
        "retrieval-unit-a": 0.9,
        "retrieval-unit-b": 0.8,
        "retrieval-unit-c": 0.6,
      }),
      sota: { packing: true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ids(result)).toEqual(["retrieval-unit-a", "retrieval-unit-c"]);
    expect(result.diagnostics.sota).toMatchObject({ packingApplied: true, packingDroppedByDuplicate: 1 });
  });

  it("degrades to text cosine (with a named degradation) when the embeddings read fails", async () => {
    packingWorld({ embeddingsFail: true });
    const result = await runRetrievalPipeline({
      ...baseInput(),
      question: "supplier contract terms",
      reranker: fixedScoreReranker(packingScores),
      sota: { packing: { tokenBudget: 200 } },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.degradations).toContain("sota anchor packing embeddings skipped: RETRIEVAL_STORE_READ_FAILED");
    expect(result.diagnostics.sota).toMatchObject({ packingApplied: true });
    expect(ids(result)).toEqual(expect.arrayContaining([
      "retrieval-unit-anchor-a",
      "retrieval-unit-anchor-b",
      "retrieval-unit-anchor-c",
    ]));
  });

  it("skips packing safely when no reranker ran, records a degradation, and makes no embeddings read", async () => {
    packingWorld();
    const result = await runRetrievalPipeline({
      ...baseInput(),
      question: "supplier contract terms",
      reranker: null,
      embedder: null,
      sota: { packing: true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.degradations).toContain("sota anchor packing skipped: reranker not applied");
    expect(result.diagnostics.sota).toMatchObject({ packingApplied: false, packingSelectedCount: 0 });
    expect(embeddingReads()).toHaveLength(0);
  });
});

describe("SOTA-DIAG-EMPTY: empty-fusion abstention keeps the requested arm in diagnostics", () => {
  const SOTA_ARM = {
    bm25: true, exact: true, dates: { anchorDate: "2023-05-18" },
    ppr: true, linkExpansion: true, packing: true,
  };

  it("off (sota absent or inactive): the abstention has no sota diagnostics", async () => {
    world(UNITS, []);
    for (const extra of [{}, { sota: {} }]) {
      const result = await runRetrievalPipeline({ ...lexicalOnly(), question: "budget notes", ...extra });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.packet.items).toHaveLength(0);
      expect(result.diagnostics.sota).toBeUndefined();
    }
  });

  it("on: the early return carries the arm with zero counters and zero packing counters", async () => {
    world(UNITS, []);
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "budget notes", sota: SOTA_ARM });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(on.packet.items).toHaveLength(0);
    expect(on.packet.abstentionReasons).toContain("no retrieval source returned a candidate for this question");
    expect(on.diagnostics.sota).toMatchObject({
      subQuestionCount: 0, structure2Count: 0, bridgeRounds: 0, bridgeStop: null,
      bm25Count: 0, exactCount: 0, dateCount: 0, matchedDateExpressions: [],
      chunkCount: 0, claimCount: 0, entityCount: 0, pprCount: 0, linkExpansionCount: 0, mmrDeferredCount: 0,
      pprEdgeCount: 0, pprMentionEdgeCount: 0, pprSynonymyEdgeCount: 0,
      pprMatchedEntityCount: 0, pprEntitySeedCount: 0, pprDenseFallback: false,
      linkExpansionLinkCount: 0, linkExpansionFactCount: 0,
      linkExpansionCooccurrenceCount: 0, linkExpansionSemanticCount: 0,
      linkExpansionTemporalCount: 0, linkExpansionCausalCount: 0,
      expandedPoolCount: 0,
      packingApplied: false, packingSelectedCount: 0, packingAnchorsSelected: 0,
      packingUsedTokens: 0, packingDroppedByTauMin: 0, packingDroppedByDuplicate: 0, packingDroppedByBudget: 0,
    });
    // JSON-clean integer/boolean diagnostics only, no request text echoed back.
    expect(JSON.parse(JSON.stringify(on.diagnostics.sota))).toEqual(on.diagnostics.sota);
    expect(JSON.stringify(on.diagnostics.sota)).not.toContain("budget");
  });
});

describe("sourceOne: Source 1 shaping through the real pipeline (default OFF)", () => {
  const CORGI = [
    unit({ unit_id: "retrieval-unit-a", text: "user: any pet advice?\n\nassistant: A corgi needs exercise. Name your corgi something short; corgi names like Biscuit are popular." }),
    unit({ unit_id: "retrieval-unit-b", text: "user: I adopted a corgi and named my corgi Biscuit\n\nassistant: Congrats!" }),
    unit({ unit_id: "retrieval-unit-c", text: "user: what should I cook?\n\nassistant: Try pasta." }),
  ];
  const sourceOneQuestion = "What did I name my corgi?";
  const sourceOneTokens = () => (lexicalCalls()[0]?.body as { p_query_tokens: string[] }).p_query_tokens;
  const OFF_ORDER = ["retrieval-unit-a", "retrieval-unit-b", "retrieval-unit-c"];

  beforeEach(() => world(CORGI, OFF_ORDER));

  it("absent, false and all-switches-off are the same pipeline: same Source 1 tokens, same order, no sota block", async () => {
    const absent = await runRetrievalPipeline({ ...lexicalOnly(), question: sourceOneQuestion });
    const absentTokens = sourceOneTokens();
    for (const sourceOne of [false, {}, { roleAware: false, frameStrip: false }]) {
      harness.reset(CORGI);
      harness.state.scenario.lexicalIds = OFF_ORDER;
      harness.state.scenario.denseIds = [];
      const result = await runRetrievalPipeline({ ...lexicalOnly(), question: sourceOneQuestion, sota: { sourceOne } });
      expect(ids(result)).toEqual(ids(absent));
      expect(sourceOneTokens()).toEqual(absentTokens);
      expect(result.ok && result.diagnostics.sota).toBeFalsy();
    }
    expect(ids(absent)).toEqual(OFF_ORDER);
  });

  it("roleAware: a unit whose USER turn states the fact passes an assistant-heavy unit the database ranked first", async () => {
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: sourceOneQuestion, sota: { sourceOne: { roleAware: true } } });
    expect(ids(result)).toEqual(["retrieval-unit-b", "retrieval-unit-a", "retrieval-unit-c"]);
    expect(result.ok && result.diagnostics.sota).toMatchObject({ sourceOneRoleReordered: 2 });
    expect(result.ok && result.diagnostics.sota).not.toHaveProperty("sourceOneFrameStripped");
    // Re-order only: one Source 1 query, the same tokens as the OFF arm.
    expect(lexicalCalls()).toHaveLength(1);
    expect(sourceOneTokens()).toEqual(expandedTokens(sourceOneQuestion));
  });

  it("roleAware: a question about what the assistant said is left in database order", async () => {
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: "What did you recommend as a name for my corgi?", sota: { sourceOne: { roleAware: true } } });
    expect(ids(result)).toEqual(OFF_ORDER);
    expect(result.ok && result.diagnostics.sota).toMatchObject({ sourceOneRoleReordered: 0 });
  });

  it("roleAware: plain documents (no user:/assistant: labels) keep the database order", async () => {
    world([
      unit({ unit_id: "retrieval-unit-a", text: "Corgi corgi corgi handbook chapter." }),
      unit({ unit_id: "retrieval-unit-b", text: "I named my corgi Biscuit." }),
    ], ["retrieval-unit-a", "retrieval-unit-b"]);
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: sourceOneQuestion, sota: { sourceOne: { roleAware: true } } });
    expect(ids(result)).toEqual(["retrieval-unit-a", "retrieval-unit-b"]);
    expect(result.ok && result.diagnostics.sota).toMatchObject({ sourceOneRoleReordered: 0 });
  });

  it("frameStrip: the Source 1 query drops the frame phrase and its synonym cluster; ordering and the rest of the pipeline are untouched", async () => {
    const question = "How many days passed between my corgi adoption and the vet visit?";
    await runRetrievalPipeline({ ...lexicalOnly(), question });
    const offTokens = sourceOneTokens();
    expect(offTokens).toEqual(expect.arrayContaining(["days", "period", "corgi"]));
    world(CORGI, OFF_ORDER);
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: { sourceOne: { frameStrip: true } } });
    const onTokens = sourceOneTokens();
    for (const frameToken of ["many", "days", "period", "term"]) expect(onTokens).not.toContain(frameToken);
    expect(onTokens).toEqual(expect.arrayContaining(["corgi", "adoption", "vet", "visit"]));
    expect(on.ok && on.diagnostics.sota).toMatchObject({ sourceOneFrameStripped: true });
    expect(on.ok && on.diagnostics.sota).not.toHaveProperty("sourceOneRoleReordered");
    expect(ids(on)).toEqual(OFF_ORDER);
    expect(lexicalCalls()).toHaveLength(1);
  });

  it("frameStrip: a question without a frame phrase sends byte-identical tokens and reports frameStripped:false", async () => {
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: sourceOneQuestion, sota: { sourceOne: { frameStrip: true } } });
    expect(sourceOneTokens()).toEqual(expandedTokens(sourceOneQuestion));
    expect(on.ok && on.diagnostics.sota).toMatchObject({ sourceOneFrameStripped: false });
  });

  it("true enables both, and the diagnostics stay JSON-clean integers/booleans with no question text", async () => {
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: "How many days ago did I name my corgi?", sota: { sourceOne: true } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.sota).toMatchObject({ sourceOneFrameStripped: true, sourceOneRoleReordered: 2 });
    expect(JSON.parse(JSON.stringify(result.diagnostics.sota))).toEqual(result.diagnostics.sota);
    expect(JSON.stringify(result.diagnostics.sota)).not.toContain("corgi");
    expect(ids(result)[0]).toBe("retrieval-unit-b");
  });

  it("a malformed sourceOne fails closed before any database read", async () => {
    await expect(runRetrievalPipeline({ ...lexicalOnly(), question: sourceOneQuestion, sota: { sourceOne: { roleaware: true } } as never })).rejects.toThrow(/sourceOne/);
    expect(lexicalCalls()).toHaveLength(0);
  });
});

describe("A1c query hygiene (sota.queryHygiene)", () => {
  const QUESTION = "How many museums did I visit before the trip?";
  const tokensOf = (calls: ReturnType<typeof lexicalCalls>) => calls.map((call) => (call.body as { p_query_tokens: string[] }).p_query_tokens);
  beforeEach(() => world([unit({ unit_id: "retrieval-unit-a", text: "I visit a museum." })], ["retrieval-unit-a"]));

  it("off: Source 1 sends exactly the baseline expandedTokens, including frame words", async () => {
    await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION });
    const [sent] = tokensOf(lexicalCalls());
    expect(sent).toEqual(expect.arrayContaining(["many", "did", "before", "museums"]));
    expect(sent).not.toContain("museum");
    const withEmptySota = await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION, sota: { queryHygiene: false } });
    expect(withEmptySota.ok).toBe(true);
  });

  it("on: Source 1 drops frame words and adds morphology variants; the request pattern is otherwise unchanged", async () => {
    await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION });
    const requestsOff = harness.state.requests.length;
    harness.state.requests = [];
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION, sota: { queryHygiene: true } });
    expect(on.ok).toBe(true);
    expect(lexicalCalls()).toHaveLength(1);
    expect(harness.state.requests.length).toBe(requestsOff);
    const [sent] = tokensOf(lexicalCalls());
    expect(sent).toEqual(expect.arrayContaining(["museums", "museum", "visit", "trip"]));
    for (const word of ["many", "did", "how"]) expect(sent).not.toContain(word);
    expect(sent).toContain("before"); // calendar relations are the opt-in `temporal` tier, off by default
  });

  it("on: a question that is all scaffolding falls back to the baseline tokens", async () => {
    await runRetrievalPipeline({ ...lexicalOnly(), question: "how many days", sota: { queryHygiene: { temporal: true } } });
    await runRetrievalPipeline({ ...lexicalOnly(), question: "how many days" });
    const [on, off] = tokensOf(lexicalCalls());
    expect(on).toEqual(off);
  });

  it("on: sub-question lexical searches use hygiene too", async () => {
    world([unit({ unit_id: "retrieval-unit-apple", text: "Apple reported revenue growth." })], ["retrieval-unit-apple"]);
    await runRetrievalPipeline({ ...lexicalOnly(), question: "Compare Apple and Microsoft revenue", sota: { queryHygiene: true, multihop: { decompose: true } } });
    const calls = tokensOf(lexicalCalls());
    expect(calls).toHaveLength(3);
    for (const sent of calls) expect(sent).not.toContain("and");
  });
});

describe("session channels (sota.sessionChannels)", () => {
  // LongMemEval-shaped units: one document per conversation session, "user:" / "assistant:" turn labels.
  const conv = (unit_id: string, document_id: string, user: string, assistant = "Sure, happy to help with that.") =>
    unit({ unit_id, document_id, text: `user: ${user}\nassistant: ${assistant}` });
  const QUESTION = "Which wedding ceremony had flowers?";

  it("off: false, absent and an all-tiers-off object are the same pipeline as no session switch, with no session diagnostics", async () => {
    world([
      conv("retrieval-unit-x1", "sess-x", "The wedding was long."),
      conv("retrieval-unit-a1", "sess-a", "I booked the ceremony hall."),
    ], ["retrieval-unit-x1", "retrieval-unit-a1"]);
    const base = await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION });
    for (const sessionChannels of [false, { aggregate: false, hop: false, evidence: false }] as const) {
      const off = await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION, sota: { sessionChannels } });
      expect(ids(off)).toEqual(ids(base));
      expect(off.ok && off.diagnostics.sota).toBeUndefined();
    }
  });

  it("R2 on: the session whose units jointly cover the question is promoted past single-term distractors ranked above it; diagnostics say so", async () => {
    // Six one-session distractors that each match one question term, then one session whose three units each match one
    // term and together match all three. Lexical rank alone puts that session last.
    const distractors = ["The wedding was long.", "The ceremony was short.", "Her flowers were red.", "The wedding cake was lemon.", "The ceremony music was loud.", "His flowers were pink."]
      .map((text, index) => conv(`retrieval-unit-x${index + 1}`, `sess-x${index + 1}`, text));
    const session = [
      conv("retrieval-unit-a1", "sess-a", "I booked the wedding hall."),
      conv("retrieval-unit-a2", "sess-a", "The ceremony is at noon and flowers will be roses."),
      conv("retrieval-unit-a3", "sess-a", "Parking is free."),
    ];
    world([...distractors, ...session], [...distractors, ...session].map((row) => row.unit_id));
    const off = ids(await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION }));
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION, sota: { sessionChannels: { aggregate: true, hop: false, evidence: false } } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const on = ids(result);
    expect(off.indexOf("retrieval-unit-a2")).toBe(7);
    expect(on.indexOf("retrieval-unit-a2")).toBeLessThan(off.indexOf("retrieval-unit-a2"));
    expect(result.diagnostics.sota).toMatchObject({ sessionAggregateCount: 7, sessionHopCount: 0, sessionEvidenceSwaps: 0 });
    expect([...on].sort()).toEqual([...off].sort());
  });

  it("R3 on: a sibling session of the top-ranked session is pulled up; the hop reports its seed", async () => {
    world([
      conv("retrieval-unit-s1", "sess-1", "My cousin's wedding had a bride and groomsmen at the vineyard ceremony."),
      conv("retrieval-unit-p1", "sess-p", "I repaired my bicycle brakes."),
      conv("retrieval-unit-p2", "sess-q", "I cooked pasta with garlic."),
      conv("retrieval-unit-p3", "sess-r", "I watched a documentary."),
      conv("retrieval-unit-s2", "sess-2", "Another wedding: the bride and groomsmen stood at the beach ceremony."),
    ], ["retrieval-unit-s1", "retrieval-unit-p1", "retrieval-unit-p2", "retrieval-unit-p3", "retrieval-unit-s2"]);
    const question = "wedding";
    const off = ids(await runRetrievalPipeline({ ...lexicalOnly(), question }));
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: { sessionChannels: { aggregate: false, hop: true, evidence: false, hopSeeds: 1 } } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(off.indexOf("retrieval-unit-s2")).toBe(4);
    expect(ids(result).indexOf("retrieval-unit-s2")).toBeLessThan(off.indexOf("retrieval-unit-s2"));
    // The hop is an additive boost capped below the seed: the seed session stays first and no unit is dropped.
    expect(ids(result)[0]).toBe(off[0]);
    expect(ids(result)[0]).toBe("retrieval-unit-s1");
    expect([...ids(result)].sort()).toEqual([...off].sort());
    expect(result.diagnostics.sota).toMatchObject({ sessionHopCount: 1, sessionHopSeedCount: 1, sessionAggregateCount: 0 });
  });

  it("R4 on: the unit shown for a session is the one whose user turn states the fact, not the assistant-heavy one ranked first", async () => {
    world([
      conv("retrieval-unit-d1", "sess-d", "Any tips for my garden?", "For tomatoes in a greenhouse, tomatoes need sun and greenhouse ventilation."),
      conv("retrieval-unit-d2", "sess-d", "I planted tomatoes in my greenhouse last week."),
    ], ["retrieval-unit-d1", "retrieval-unit-d2"]);
    const question = "What did I plant in my greenhouse?";
    expect(ids(await runRetrievalPipeline({ ...lexicalOnly(), question, contextLimit: 1 }))).toEqual(["retrieval-unit-d1"]);
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question, contextLimit: 1, sota: { sessionChannels: { aggregate: false, hop: false, evidence: true } } });
    expect(ids(on)).toEqual(["retrieval-unit-d2"]);
    expect(on.ok && on.diagnostics.sota?.sessionEvidenceSwaps).toBe(1);
    // A question about what the assistant said keeps the ranked unit.
    const assistantQuestion = "What did you recommend about tomatoes in a greenhouse?";
    const assistant = await runRetrievalPipeline({ ...lexicalOnly(), question: assistantQuestion, contextLimit: 1, sota: { sessionChannels: { aggregate: false, hop: false, evidence: true } } });
    expect(ids(assistant)).toEqual(["retrieval-unit-d1"]);
    expect(assistant.ok && assistant.diagnostics.sota?.sessionEvidenceSwaps).toBe(0);
  });

  it("R5 on: the window is the best unit of each session first, then second units, within contextLimit", async () => {
    world([
      conv("retrieval-unit-a1", "sess-a", "alpha unrelated chatter"),
      conv("retrieval-unit-a2", "sess-a", "alpha beta gamma together"),
      conv("retrieval-unit-a3", "sess-a", "gamma only"),
      conv("retrieval-unit-b1", "sess-b", "beta gamma"),
    ], ["retrieval-unit-a1", "retrieval-unit-a2", "retrieval-unit-a3", "retrieval-unit-b1"]);
    const question = "alpha beta gamma";
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question, contextLimit: 4 });
    expect(ids(off)).toEqual(["retrieval-unit-a1", "retrieval-unit-a2", "retrieval-unit-a3", "retrieval-unit-b1"]);
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question, contextLimit: 4, sota: { sessionChannels: { aggregate: false, hop: false, evidence: false, depth: true, windowSessions: 2 } } });
    expect(ids(on).slice(0, 2)).toEqual(["retrieval-unit-a2", "retrieval-unit-b1"]);
    expect(ids(on)).toHaveLength(4);
    expect(new Set(ids(on)).size).toBe(4);
    expect(on.ok && on.diagnostics.sota?.sessionWindowSessions).toBe(2);
  });

  it("fails closed on a blocked source before pool text is read, with the same code as off", async () => {
    world([conv("retrieval-unit-a1", "sess-a", "wedding")], ["retrieval-unit-a1"]);
    harness.state.scenario.sourceBlocked = true;
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "wedding" });
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "wedding", sota: { sessionChannels: true } });
    expect(on.ok).toBe(false);
    expect(!on.ok && !off.ok && on.code).toBe(!off.ok && off.code);
  });

  it("a malformed sessionChannels config is rejected (the same fail-closed assert as every other switch)", async () => {
    world([conv("retrieval-unit-a1", "sess-a", "wedding")], ["retrieval-unit-a1"]);
    await expect(runRetrievalPipeline({ ...lexicalOnly(), question: "wedding", sota: { sessionChannels: { hopSeeds: 99 } } })).rejects.toThrow(/hopSeeds/);
  });

  it("diagnostics are JSON-clean integers and echo no question or unit text", async () => {
    world([
      conv("retrieval-unit-a1", "sess-a", "I booked the wedding hall."),
      conv("retrieval-unit-b1", "sess-b", "The wedding was long."),
    ], ["retrieval-unit-a1", "retrieval-unit-b1"]);
    const result = await runRetrievalPipeline({ ...lexicalOnly(), question: "wedding", sota: { sessionChannels: true } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.parse(JSON.stringify(result.diagnostics.sota))).toEqual(result.diagnostics.sota);
    expect(JSON.stringify(result.diagnostics.sota)).not.toContain("wedding");
  });
});

describe("one unit per session (sota.oneUnitPerSession, default OFF)", () => {
  const QUESTION = "what budget notes were discussed";
  const note = (id: string, doc: string) => unit({ unit_id: id, document_id: doc, text: `Budget notes from ${doc}: the planning review covered vendor contracts and timing (${id}).` });
  const POOL = [
    note("retrieval-unit-a1", "doc-a"), note("retrieval-unit-a2", "doc-a"), note("retrieval-unit-a3", "doc-a"),
    note("retrieval-unit-b1", "doc-b"), note("retrieval-unit-c1", "doc-c"), note("retrieval-unit-b2", "doc-b"),
  ];
  const ORDER = POOL.map((u) => u.unit_id);
  beforeEach(() => world(POOL, ORDER));

  it("off (absent or false): the ranked order stands, one session may fill every slot", async () => {
    const expected = ["retrieval-unit-a1", "retrieval-unit-a2", "retrieval-unit-a3"];
    expect(ids(await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION, contextLimit: 3 }))).toEqual(expected);
    expect(ids(await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION, contextLimit: 3, sota: { oneUnitPerSession: false } }))).toEqual(expected);
  });

  it("on: the best unit of each session takes a slot, so lower-ranked sessions reach the top-K", async () => {
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION, contextLimit: 3, sota: { oneUnitPerSession: true } });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(ids(on)).toEqual(["retrieval-unit-a1", "retrieval-unit-b1", "retrieval-unit-c1"]);
    expect(on.diagnostics.sota).toMatchObject({ oneUnitPerSessionBackfilled: 0, mmrDeferredCount: 0 });
  });

  it("on: fewer sessions than slots backfills the skipped same-session units in ranked order", async () => {
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION, contextLimit: 5, sota: { oneUnitPerSession: true } });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(ids(on)).toEqual(["retrieval-unit-a1", "retrieval-unit-b1", "retrieval-unit-c1", "retrieval-unit-a2", "retrieval-unit-a3"]);
    expect(on.diagnostics.sota!.oneUnitPerSessionBackfilled).toBe(2);
  });

  it("on replaces MMR when both are set (the measured control never ran MMR)", async () => {
    const both = await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION, contextLimit: 3, sota: { oneUnitPerSession: true, mmr: true } });
    expect(both.ok).toBe(true);
    if (!both.ok) return;
    expect(ids(both)).toEqual(["retrieval-unit-a1", "retrieval-unit-b1", "retrieval-unit-c1"]);
    expect(both.diagnostics.sota!.mmrDeferredCount).toBe(0);
  });

  describe("entity tier", () => {
    // "zephyr" is held by one document, "budget" by three: zephyr is the entity term, so the tier lifts doc-b's unit.
    const TIER_QUESTION = "what budget notes mention zephyr";
    const TIER_POOL = [
      note("retrieval-unit-a1", "doc-a"),
      unit({ unit_id: "retrieval-unit-b1", document_id: "doc-b", text: "Budget notes from doc-b: the zephyr vendor contract renewal (retrieval-unit-b1)." }),
      note("retrieval-unit-c1", "doc-c"),
    ];
    beforeEach(() => world(TIER_POOL, TIER_POOL.map((u) => u.unit_id)));

    it("off: the entity tier still lifts the unit that holds the entity term", async () => {
      expect(ids(await runRetrievalPipeline({ ...lexicalOnly(), question: TIER_QUESTION, contextLimit: 3 }))).toEqual(["retrieval-unit-b1", "retrieval-unit-a1", "retrieval-unit-c1"]);
      expect(ids(await runRetrievalPipeline({ ...lexicalOnly(), question: TIER_QUESTION, contextLimit: 3, sota: { oneUnitPerSession: false, bm25: true } }))).toEqual(["retrieval-unit-b1", "retrieval-unit-a1", "retrieval-unit-c1"]);
    });

    it("on: the fused order stands, the entity tier does not reorder", async () => {
      expect(ids(await runRetrievalPipeline({ ...lexicalOnly(), question: TIER_QUESTION, contextLimit: 3, sota: { oneUnitPerSession: true } }))).toEqual(["retrieval-unit-a1", "retrieval-unit-b1", "retrieval-unit-c1"]);
    });
  });

  it("the diagnostic is absent unless the flag is on", async () => {
    const other = await runRetrievalPipeline({ ...lexicalOnly(), question: QUESTION, contextLimit: 3, sota: { bm25: true } });
    expect(other.ok && other.diagnostics.sota).toBeDefined();
    expect(other.ok && "oneUnitPerSessionBackfilled" in other.diagnostics.sota!).toBe(false);
  });
});

describe("reranker fusion (sota.rerankerFusion, policy rrf1, default OFF)", () => {
  const QUESTION = "what budget notes were discussed";
  const note = (id: string, doc: string) => unit({ unit_id: id, document_id: doc, text: `Budget notes from ${doc}: the planning review covered vendor contracts and timing (${id}).` });
  // First-pass (lexical) order a1 a2 a3 b1 c1 d1; the stub reranker reads it exactly backwards (d1 best, a1 worst).
  const POOL = [note("retrieval-unit-a1", "doc-a"), note("retrieval-unit-a2", "doc-a"), note("retrieval-unit-a3", "doc-a"), note("retrieval-unit-b1", "doc-b"), note("retrieval-unit-c1", "doc-c"), note("retrieval-unit-d1", "doc-d")];
  const ORDER = POOL.map((u) => u.unit_id);
  const receipt = { provider: "fixture", model: "backwards", revision: "fixture", candidateCount: 0, inputDigest: "sha256:x", outputDigest: "sha256:y", durationMs: 1, timedOut: false };

  /** Scores the candidates it is sent higher the later they arrive (so it reads the first-pass order backwards) and records which ids it was sent. */
  function backwardsReranker(): RerankerAdapter & { sent: string[][] } {
    const sent: string[][] = [];
    return {
      sent,
      identity: () => ({ provider: "fixture", model: "backwards", revision: "fixture" }),
      rerank: async (_query, candidates) => {
        sent.push(candidates.map((candidate) => candidate.id));
        return { status: "ok" as const, ranked: candidates.map((candidate, index) => ({ id: candidate.id, score: index })), receipt: { ...receipt, candidateCount: candidates.length } };
      },
    };
  }
  const failingReranker = (): RerankerAdapter => ({
    identity: () => ({ provider: "fixture", model: "down", revision: "fixture" }),
    rerank: async () => ({ status: "error" as const, reason: "provider down", receipt: { ...receipt, outputDigest: null } }),
  });
  const run = (sota: unknown, reranker: RerankerAdapter | null, contextLimit = 3) =>
    runRetrievalPipeline({ ...lexicalOnly(), reranker, question: QUESTION, contextLimit, sota: sota as never });

  beforeEach(() => world(POOL, ORDER));

  it("oneUnitPerSession alone with a reranker keeps the reranker order (policy 'sess'): the strongest first-pass session is lost", async () => {
    const result = await run({ oneUnitPerSession: true }, backwardsReranker());
    expect(ids(result)).toEqual(["retrieval-unit-d1", "retrieval-unit-c1", "retrieval-unit-b1"]);
    expect(result.ok && "rerankerFusionApplied" in result.diagnostics.sota!).toBe(false);
  });

  it("rrf1 on: the first-pass and reranker ranks vote equally, then one unit per session", async () => {
    // a1 and d1 tie at the top (1/61+1/66 each; first-pass order breaks it), a2 ties c1, a3 ties b1.
    // Fused order a1 d1 a2 c1 a3 b1 -> one per session -> a1 d1 c1.
    const reranker = backwardsReranker();
    const result = await run({ oneUnitPerSession: true, rerankerFusion: true }, reranker);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ids(result)).toEqual(["retrieval-unit-a1", "retrieval-unit-d1", "retrieval-unit-c1"]);
    expect(result.diagnostics.sota).toMatchObject({ rerankerFusionApplied: true, rerankerFusionDepth: 6, oneUnitPerSessionBackfilled: 0 });
    expect(reranker.sent).toEqual([ORDER]);
  });

  it("rrf1 'false' and an absent key are the same as the flag not existing", async () => {
    const plain = ids(await run({ oneUnitPerSession: true }, backwardsReranker()));
    expect(ids(await run({ oneUnitPerSession: true, rerankerFusion: false }, backwardsReranker()))).toEqual(plain);
  });

  it("depth: only that many first-pass candidates reach the reranker; the rest follow in first-pass order", async () => {
    const reranker = backwardsReranker();
    const result = await run({ oneUnitPerSession: true, rerankerFusion: { depth: 4 } }, reranker);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Head a1 a2 a3 b1 read backwards by the reranker: a1 ties b1, a2 ties a3 -> a1 b1 a2 a3, then the tail c1 d1.
    expect(reranker.sent).toEqual([ORDER.slice(0, 4)]);
    expect(ids(result)).toEqual(["retrieval-unit-a1", "retrieval-unit-b1", "retrieval-unit-c1"]);
    expect(result.diagnostics.sota).toMatchObject({ rerankerFusionApplied: true, rerankerFusionDepth: 4 });
  });

  it("a failing reranker degrades to the plain first-pass order with the session cut, and says so", async () => {
    const result = await run({ oneUnitPerSession: true, rerankerFusion: true }, failingReranker());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ids(result)).toEqual(["retrieval-unit-a1", "retrieval-unit-b1", "retrieval-unit-c1"]);
    expect(result.diagnostics.sota).toMatchObject({ rerankerFusionApplied: false });
    expect(result.diagnostics.degradations).toContain("sota reranker fusion skipped: reranker not applied");
  });

  it("a failing reranker with a shallow depth still hands the whole candidate list on (no truncated pool)", async () => {
    const result = await run({ oneUnitPerSession: true, rerankerFusion: { depth: 2 } }, failingReranker(), 4);
    expect(ids(result)).toEqual(["retrieval-unit-a1", "retrieval-unit-b1", "retrieval-unit-c1", "retrieval-unit-d1"]);
  });

  it("no reranker configured: the same degraded path, nothing reordered", async () => {
    const result = await run({ oneUnitPerSession: true, rerankerFusion: true }, null);
    expect(ids(result)).toEqual(["retrieval-unit-a1", "retrieval-unit-b1", "retrieval-unit-c1"]);
    expect(result.ok && result.diagnostics.sota).toMatchObject({ rerankerFusionApplied: false });
    expect(result.ok && result.diagnostics.degradations).toContain("sota reranker fusion skipped: reranker not applied");
  });

  it("requires oneUnitPerSession and fails closed before any database read", async () => {
    for (const sota of [{ rerankerFusion: true }, { rerankerFusion: { depth: 10 } }, { rerankerFusion: true, oneUnitPerSession: false }]) {
      await expect(run(sota, backwardsReranker())).rejects.toThrow(/rerankerFusion requires oneUnitPerSession: true/);
    }
    await expect(run({ oneUnitPerSession: true, rerankerFusion: { depth: 1 } }, backwardsReranker())).rejects.toThrow(/depth must be an integer between 2 and 200/);
    expect(lexicalCalls()).toHaveLength(0);
  });
});
