import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runRetrievalPipeline } from "./retrieval-pipeline";
import { baseInput, createHarness, overlapReranker, unit, UNITS, type StoredUnit } from "./__fixtures__/sota-wiring/pipeline-harness";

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
  });

  it("dates on but the question has no date expression: identical order to off, nothing added to the fusion", async () => {
    const question = "What did Caroline do?";
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question });
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question, sota: { dates: { anchorDate: "2023-05-18" } } });
    expect(ids(on)).toEqual(ids(off));
    expect(on.ok && on.diagnostics.sota?.dateCount).toBe(0);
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
