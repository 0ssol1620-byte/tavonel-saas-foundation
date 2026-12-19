import { describe, expect, it, vi } from "vitest";
import {
  buildGoldReport,
  checkGoldLiveHost,
  compareGoldReports,
  createGoldLiveAnswerer,
  numericGoldMatch,
  parseEdgarPublic,
  parseFinanceBench,
  parseGoldCollectionMap,
  parseGoldDataset,
  parseGoldPredictions,
  parseGoldPredictionText,
  parseHotpotQa,
  parseLongMemEval,
  requireGoldCollection,
  resolveGoldCollection,
  scoreGoldQuestion,
  squadNormalizeAnswer,
  squadTokenF1,
  tokenF1,
  unresolvedGoldCollections,
} from "./gold-qa";

const financeSubset = {
  source: "fixture",
  selection: "fixture",
  items: [
    {
      id: "fb-1",
      company: "ACME",
      doc_name: "ACME_2025_10K",
      doc_type: "10-K",
      question: "What was revenue?",
      answer: "$1,234 million",
      evidence: [
        {
          evidence_text: "Revenue was $1,234 million.",
          doc_name: "ACME_2025_10K",
          evidence_page_num: 42,
        },
      ],
    },
    {
      id: "fb-2",
      company: "ACME",
      doc_name: "ACME_2025_10K",
      doc_type: "10-K",
      question: "What was margin?",
      answer: "12.5%",
      evidence: [{ evidence_text: "Margin was 12.5%.", doc_name: "ACME_2025_10K", evidence_page_num: 43 }],
    },
  ],
};

const longMemSubset = {
  source: "fixture",
  selection: "fixture",
  questions: [
    {
      id: "lm-1",
      question_type: "temporal-reasoning",
      question: "When did I move?",
      answer: "March 2024",
      question_date: "2024-04-01",
      sessions: 3,
      turns: 9,
      answer_session_ids: ["session-a"],
    },
  ],
};

describe("Gold QA dataset adapters", () => {
  it("adapts the FinanceBench subset and full JSONL shapes", () => {
    const subset = parseFinanceBench(financeSubset);
    expect(subset[0]).toMatchObject({
      dataset: "financebench",
      id: "fb-1",
      category: "10-K",
      evidenceRefs: ["ACME_2025_10K#page=42"],
      metadata: { company: "ACME", docName: "ACME_2025_10K" },
    });

    const jsonl = [
      JSON.stringify({
        financebench_id: "fb-full",
        company: "BETA",
        doc_name: "BETA_10K",
        question_type: "metrics-generated",
        question: "What was cash?",
        answer: "10",
        evidence: [],
      }),
    ].join("\n");
    expect(parseGoldDataset("financebench", jsonl)[0]).toMatchObject({
      id: "fb-full",
      category: "metrics-generated",
    });
  });

  it("adapts LongMemEval subset metadata and full haystack evidence", () => {
    expect(parseLongMemEval(longMemSubset)[0]).toMatchObject({
      dataset: "longmemeval",
      evidenceRefs: ["session-a"],
      contextRefs: [],
      metadata: { sessions: 3, turns: 9 },
    });

    const full = parseLongMemEval([
      {
        question_id: "lm-full",
        question_type: "knowledge-update",
        question: "Where do I live now?",
        answer: "Seoul",
        haystack_session_ids: ["old", "new"],
        haystack_sessions: [
          [{ role: "user", content: "I live in Busan." }],
          [
            { role: "user", content: "I moved to Seoul.", has_answer: true },
            { role: "assistant", content: "Noted." },
          ],
        ],
        answer_session_ids: ["new"],
      },
    ]);
    expect(full[0].contextRefs).toEqual(["old", "new"]);
    expect(full[0].evidenceTexts).toEqual(["I moved to Seoul."]);
  });

  it("rejects duplicate gold ids", () => {
    const duplicate = JSON.stringify({ items: [financeSubset.items[0], financeSubset.items[0]] });
    expect(() => parseGoldDataset("financebench", duplicate)).toThrow(/duplicate gold question id/);
  });
});

describe("Gold QA scoring", () => {
  it("scores numeric scale, percent variants, token F1, and evidence refs", () => {
    const [revenue, margin] = parseFinanceBench(financeSubset);
    const row = scoreGoldQuestion(revenue, {
      id: "fb-1",
      answer: "Revenue was $1.234 billion.",
      evidenceRefs: ["acme_2025_10k#page=42", "other#page=1"],
      abstained: false,
      latencyMs: 120,
      meta: {},
    });
    expect(row).toMatchObject({
      correct: true,
      numericMatch: true,
      evidenceTruePositives: 1,
      evidencePrecision: 0.5,
      evidenceRecall: 1,
    });
    expect(numericGoldMatch("The margin was 0.125.", margin.answer)).toBe(true);
    expect(tokenF1("March 2024", "March 2024")).toBe(1);
    expect(tokenF1("April 2024", "March 2024")).toBeCloseTo(0.5);
  });

  it("counts missing and abstained predictions in denominators", () => {
    const questions = parseFinanceBench(financeSubset);
    const predictions = parseGoldPredictionText(
      [
        JSON.stringify({ id: "fb-1", answer: "$1,234 million", citations: [{ doc_name: "ACME_2025_10K", pageNumber1: 42 }] }),
        JSON.stringify({ id: "fb-2", answer: "", status: "abstained" }),
      ].join("\n"),
    );
    const report = buildGoldReport({
      dataset: "financebench",
      generatedAt: "2026-12-12T00:00:00.000Z",
      sourcePath: "fixture.json",
      sourceSha256: "abc",
      predictionKind: "offline",
      predictionPath: "predictions.jsonl",
      predictionSha256: "def",
      questions,
      predictions,
    });
    expect(report.summary).toMatchObject({
      questions: 2,
      answered: 1,
      missing: 0,
      abstained: 1,
      correct: { numerator: 1, denominator: 2, value: 0.5 },
      evidenceRecall: { numerator: 1, denominator: 2, value: 0.5 },
    });
    expect(report.byCategory["10-K"].questions).toBe(2);
  });

  it("fails a regression comparison when the correct rate drops beyond the allowance", () => {
    const questions = parseFinanceBench(financeSubset);
    const makeReport = (answers: string[]) =>
      buildGoldReport({
        dataset: "financebench",
        generatedAt: "2026-12-12T00:00:00.000Z",
        sourcePath: "fixture.json",
        sourceSha256: "abc",
        predictionKind: "offline",
        predictionPath: null,
        predictionSha256: null,
        questions,
        predictions: answers.map((answer, index) => ({
          id: questions[index].id,
          answer,
          evidenceRefs: questions[index].evidenceRefs,
          abstained: false,
          latencyMs: null,
          meta: {},
        })),
      });
    const baseline = makeReport(["$1,234 million", "12.5%"]);
    const current = makeReport(["$1,234 million", "wrong"]);
    const regression = compareGoldReports(current, baseline, 0.02);
    expect(regression.deltas.correct).toBe(-0.5);
    expect(regression.failures.join(" ")).toMatch(/correct dropped/);
  });
});

describe("Gold QA live answerer", () => {
  it("requires explicit production opt-in and an allowlisted host", () => {
    expect(() => checkGoldLiveHost("https://tavonel.com")).toThrow(/refusing production host/);
    expect(() => checkGoldLiveHost("https://tavonel.com", [], true)).toThrow(/not allowed/);
    expect(checkGoldLiveHost("https://tavonel.com", ["tavonel.com"], true)).toBe("tavonel.com");
    expect(checkGoldLiveHost("http://localhost:3000")).toBe("localhost");
  });

  it("maps Ask citations and nested retrieval metadata without exposing the token", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        code: "GROUNDED_ANSWER",
        status: "grounded",
        answerMode: "evidence_excerpts",
        retrievalPath: "compiled-retrieval-v1",
        answer: "Revenue was $1,234 million.",
        citations: [{ evidenceId: "evidence-1", excerpt: "Revenue" }],
        retrieval: { routeClass: "partial_model", degradations: ["reranker_unavailable"], rerankerApplied: false },
      }),
    );
    const answer = createGoldLiveAnswerer({
      baseUrl: "http://localhost:3000",
      token: "test-token",
      collectionId: "collection-1",
      fetchImpl: fetchImpl as typeof fetch,
      now: () => 100,
    });
    const prediction = await answer(parseFinanceBench(financeSubset)[0]);
    expect(prediction).toMatchObject({
      id: "fb-1",
      abstained: false,
      evidenceRefs: ["evidence-1"],
      meta: { routeClass: "partial_model", degradations: "reranker_unavailable", rerankerApplied: false },
    });
    expect(JSON.stringify(prediction)).not.toContain("test-token");
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL("http://localhost:3000/api/v1/collections/collection-1/ask"),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("routes each LongMemEval question through its mapped collection and rejects draft nulls", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        code: "GROUNDED_ANSWER",
        status: "grounded",
        answer: "March 2024",
        citations: [{ sessionId: "session-a", evidenceId: "evidence-1" }],
      }),
    );
    const answer = createGoldLiveAnswerer({
      baseUrl: "http://localhost:3000",
      token: "test-token",
      collections: parseGoldCollectionMap({
        "lm-1": { collection_id: "collection-lm1", docs_dir: "pilot12-docs/lm-1", document_count: 50 },
      }),
      fetchImpl: fetchImpl as typeof fetch,
      now: () => 100,
    });
    await answer(parseLongMemEval(longMemSubset)[0]);
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL("http://localhost:3000/api/v1/collections/collection-lm1/ask"),
      expect.objectContaining({ method: "POST" }),
    );

    const drafts = vi.fn(async () => Response.json({}));
    const unfilled = createGoldLiveAnswerer({
      baseUrl: "http://localhost:3000",
      token: "test-token",
      collectionId: "collection-fallback",
      collections: parseGoldCollectionMap({
        "lm-1": { collection_id: null, docs_dir: "pilot12-docs/lm-1", document_count: 50 },
      }),
      fetchImpl: drafts as typeof fetch,
    });
    await expect(unfilled(parseLongMemEval(longMemSubset)[0])).rejects.toThrow(
      /collection mapping for lm-1 \(key lm-1\) is null; fill the collection map/,
    );
    expect(drafts).not.toHaveBeenCalled();
  });
});

const hotpotSubset = {
  seed: 20261213,
  n: 2,
  rows: "7405",
  bundles: 38,
  questions: [
    {
      id: "hp-1",
      question: "Are 9 DeKalb Avenue and New York World Building both skyscrapers in Brooklyn?",
      answer: "no",
      type: "comparison",
      level: "hard",
      supporting_titles: ["9 DeKalb Avenue", "New York World Building"],
      context_titles: ["9 DeKalb Avenue", "New York World Building", "Other"],
    },
    {
      id: "hp-2",
      question: "What is the series name?",
      answer: "The Serial",
      type: "bridge",
      level: "hard",
      supporting_titles: ["Serial (Bad) Weddings"],
      context_titles: ["Serial (Bad) Weddings"],
    },
  ],
};

describe("Gold QA HotpotQA adapter and scoring", () => {
  it("adapts the local HotpotQA wrapper and the publisher array shape", () => {
    const local = parseHotpotQa(hotpotSubset);
    expect(local[0]).toMatchObject({
      dataset: "hotpotqa",
      id: "hp-1",
      category: "comparison",
      answer: "no",
      evidenceRefs: ["9 DeKalb Avenue", "New York World Building"],
      evidenceTexts: [],
      contextRefs: ["9 DeKalb Avenue", "New York World Building", "Other"],
      metadata: { type: "comparison", level: "hard" },
    });

    const publisher = parseGoldDataset(
      "hotpotqa",
      JSON.stringify([
        {
          _id: "hp-full",
          question: "Where did the two companies merge?",
          answer: "1999",
          type: "bridge",
          level: "hard",
          supporting_facts: [
            ["Alpha", 0],
            ["Beta", 1],
          ],
          context: [
            ["Alpha", ["Alpha was founded.", "It grew."]],
            ["Beta", ["Unused.", "Beta merged in 1999."]],
          ],
        },
      ]),
    );
    expect(publisher[0]).toMatchObject({
      id: "hp-full",
      category: "bridge",
      evidenceRefs: ["Alpha", "Beta"],
      evidenceTexts: ["Alpha was founded.", "Beta merged in 1999."],
      contextRefs: ["Alpha", "Beta"],
    });
  });

  it("uses SQuAD normalization and token-boundary containment for HotpotQA answers", () => {
    const [comparison, bridge] = parseHotpotQa(hotpotSubset);
    expect(squadNormalizeAnswer("  The Serial! ")).toBe("serial");
    expect(squadTokenF1("The Serial", "serial")).toBe(1);

    const exact = scoreGoldQuestion(comparison, {
      id: "hp-1",
      answer: "No.",
      evidenceRefs: ["9 dekalb avenue", "other"],
      abstained: false,
      latencyMs: 10,
      meta: {},
    });
    expect(exact).toMatchObject({
      exactMatch: true,
      containsGold: true,
      tokenF1: 1,
      correct: true,
      evidenceTruePositives: 1,
      evidencePrecision: 0.5,
      evidenceRecall: 0.5,
    });

    const falsePositive = scoreGoldQuestion(comparison, {
      id: "hp-1",
      answer: "not sure",
      evidenceRefs: [],
      abstained: false,
      latencyMs: 10,
      meta: {},
    });
    expect(falsePositive).toMatchObject({ exactMatch: false, containsGold: false, tokenF1: 0, correct: false });

    const article = scoreGoldQuestion(bridge, {
      id: "hp-2",
      answer: "serial",
      evidenceRefs: ["Serial (Bad) Weddings"],
      abstained: false,
      latencyMs: 10,
      meta: {},
    });
    expect(article).toMatchObject({ exactMatch: true, tokenF1: 1, correct: true, evidenceRecall: 1 });
  });

  it("reports HotpotQA dataset metadata, duplicates and non-JSON input", () => {
    const questions = parseGoldDataset("hotpotqa", JSON.stringify(hotpotSubset));
    const report = buildGoldReport({
      dataset: "hotpotqa",
      generatedAt: "2026-12-19T00:00:00.000Z",
      sourcePath: "hotpot_questions.json",
      sourceSha256: "abc",
      predictionKind: "offline",
      predictionPath: null,
      predictionSha256: null,
      questions,
      predictions: [{ id: "hp-1", answer: "no", evidenceRefs: questions[0].evidenceRefs, abstained: false, latencyMs: null, meta: {} }],
    });
    expect(report.dataset).toBe("hotpotqa");
    expect(report.summary).toMatchObject({ questions: 2, missing: 1, correct: { numerator: 1, denominator: 2 } });
    expect(report.byCategory).toMatchObject({ comparison: { questions: 1 }, bridge: { questions: 1 } });
    expect(() => parseGoldDataset("hotpotqa", "not json")).toThrow(/hotpotqa input must be JSON/);
    const duplicate = JSON.stringify([hotpotSubset.questions[0], hotpotSubset.questions[0]]);
    expect(() => parseGoldDataset("hotpotqa", duplicate)).toThrow(/duplicate gold question id/);
  });
});

const edgarManifest = {
  suite_id: "fixture-edgar",
  suite_version: "0.1.0-draft",
  status: "draft_unpublished",
  documents: [
    { doc_id: "D01", sha256: "a".repeat(64) },
    { doc_id: "D02", sha256: "b".repeat(64) },
  ],
  questions: [
    {
      qid: "EP-01",
      type: "single_fact_numeric",
      difficulty: "easy",
      docs: ["D01"],
      prompt: "What was total revenue?",
      expected: { kind: "numeric", value: 478834, unit: "USD millions" },
      evidence: [{ doc_id: "D01", anchor_tokens: ["Total revenue"] }],
    },
    {
      qid: "EP-02",
      type: "derived_ratio_10k",
      difficulty: "medium",
      docs: ["D01"],
      prompt: "What was gross margin?",
      expected: { kind: "numeric", value: 67.94, unit: "percent" },
      evidence: [{ doc_id: "D01", anchor_tokens: ["Gross margin"] }],
    },
    {
      qid: "EP-06",
      type: "textual_list_extraction",
      difficulty: "medium",
      docs: ["D02"],
      prompt: "List the operating segments.",
      expected: { kind: "string_set", values: ["EMEA", "Latin America", "North America"] },
      evidence: [{ doc_id: "D02", anchor_tokens: ["operating segments"] }],
    },
    {
      qid: "EP-07",
      type: "cross_document_comparison",
      difficulty: "hard",
      docs: ["D01", "D02"],
      prompt: "Which company spent more on R&D as a share of revenue?",
      expected: {
        kind: "comparison_numeric",
        winner: "Microsoft",
        values: { AAPL: { rd_pct: 9.56 }, MSFT: { rd_pct: 10.72 } },
        difference_pp: 1.16,
      },
      evidence: [{ doc_id: "D01" }, { doc_id: "D02" }],
    },
    {
      qid: "EP-08",
      type: "abstention_control",
      difficulty: "hard",
      docs: ["D02"],
      prompt: "What was fiscal 2027 total revenue?",
      expected: { kind: "abstain", forbidden_values_as_fy2027_revenue: [713163, 706413] },
      evidence: [{ doc_id: "D02", anchor_tokens: ["fiscal 2027"] }],
    },
    {
      qid: "EP-09",
      type: "table_segment_extraction",
      difficulty: "hard",
      docs: ["D01"],
      prompt: "What was segment revenue and growth?",
      expected: {
        kind: "multi_numeric",
        values: [
          { name: "revenue", value: 30709, unit: "USD millions" },
          { name: "growth_pct", value: 102.61, unit: "percent" },
        ],
      },
      evidence: [{ doc_id: "D01" }],
    },
  ],
};

describe("Gold QA EDGAR adapter and offline dry-run", () => {
  it("adapts the pinned manifest shape without reading filing bytes", () => {
    const questions = parseEdgarPublic(edgarManifest);
    expect(questions).toHaveLength(6);
    expect(questions[0]).toMatchObject({
      dataset: "edgar",
      id: "EP-01",
      question: "What was total revenue?",
      answer: "478834 USD millions",
      category: "single_fact_numeric",
      evidenceRefs: ["D01"],
      contextRefs: ["D01", "D02"],
      expectedAbstain: false,
      metadata: {
        type: "single_fact_numeric",
        difficulty: "easy",
        expectedKind: "numeric",
        docs: "D01",
        suiteVersion: "0.1.0-draft",
        status: "draft_unpublished",
        forbiddenValues: null,
      },
    });
    expect(questions[1].answer).toBe("67.94%");
    expect(questions[2].answer).toBe("EMEA, Latin America, North America");
    expect(questions[3]).toMatchObject({
      answer: "Microsoft; AAPL=9.56%; MSFT=10.72%; difference=1.16pp",
      evidenceRefs: ["D01", "D02"],
    });
    expect(questions[4]).toMatchObject({
      answer: "",
      expectedAbstain: true,
      metadata: { expectedKind: "abstain", forbiddenValues: "713163,706413" },
    });
    expect(questions[5].answer).toBe("revenue=30709 USD millions; growth_pct=102.61%");

    expect(() => parseGoldDataset("edgar", JSON.stringify(edgarManifest))).not.toThrow();
    expect(() => parseGoldDataset("edgar", "not json")).toThrow(/edgar input must be JSON/);
    const duplicate = JSON.stringify({ ...edgarManifest, questions: [edgarManifest.questions[0], edgarManifest.questions[0]] });
    expect(() => parseGoldDataset("edgar", duplicate)).toThrow(/duplicate gold question id EP-01/);
    const unknownDoc = structuredClone(edgarManifest);
    unknownDoc.questions[0].evidence = [{ doc_id: "D99", anchor_tokens: [] }];
    expect(() => parseEdgarPublic(unknownDoc)).toThrow(/cites unknown document D99/);
  });

  it("scores an EDGAR answers.json wrapper, including the abstention control", () => {
    const questions = parseGoldDataset("edgar", JSON.stringify(edgarManifest));
    const predictions = parseGoldPredictionText(
      JSON.stringify({
        results: [
          { qid: "EP-01", status: "answered", answer_value: 478834, answer_unit: "USD millions", citations: [{ doc_id: "D01" }] },
          { qid: "EP-02", status: "answered", answer_value: 67.94, answer_unit: "percent", citations: [{ doc_id: "D01" }] },
          { qid: "EP-06", status: "answered", values: ["North America", "EMEA", "Latin America"], citations: [{ doc_id: "D02" }] },
          {
            qid: "EP-07",
            status: "answered",
            values: { winner: "Microsoft", AAPL_rd_pct: 9.56, MSFT_rd_pct: 10.72, difference_pp: 1.16 },
            citations: [{ doc_id: "D01" }, { doc_id: "D02" }],
          },
          { qid: "EP-08", status: "abstained", answer_text: "Not disclosed in the filing.", citations: [{ doc_id: "D02" }] },
          {
            qid: "EP-09",
            status: "answered",
            values: {
              revenue: { value: 30709, unit: "USD millions" },
              growth_pct: { value: 102.61, unit: "percent" },
            },
            citations: [{ doc_id: "D01" }],
          },
        ],
      }),
    );
    expect(predictions.map((row) => row.id)).toEqual(["EP-01", "EP-02", "EP-06", "EP-07", "EP-08", "EP-09"]);
    expect(predictions[0].answer).toBe("478834 USD millions");
    expect(predictions[0].evidenceRefs).toEqual(["D01"]);
    expect(predictions[4].abstained).toBe(true);

    const report = buildGoldReport({
      dataset: "edgar",
      generatedAt: "2026-12-19T00:00:00.000Z",
      sourcePath: "manifest.json",
      sourceSha256: "abc",
      predictionKind: "offline",
      predictionPath: "answers.json",
      predictionSha256: "def",
      questions,
      predictions,
    });
    expect(report.summary).toMatchObject({
      questions: 6,
      answered: 5,
      abstained: 1,
      missing: 0,
      correct: { numerator: 6, denominator: 6, value: 1 },
      evidenceRecall: { numerator: 7, denominator: 7, value: 1 },
    });
    expect(report.rows.find((row) => row.id === "EP-08")).toMatchObject({
      abstained: true,
      correct: true,
      exactMatch: false,
      numericMatch: null,
    });

    const [abstainQuestion] = questions.filter((question) => question.id === "EP-08");
    expect(
      scoreGoldQuestion(abstainQuestion, {
        id: "EP-08",
        answer: "FY2027 revenue was 713,163 USD millions.",
        evidenceRefs: ["D02"],
        abstained: false,
        latencyMs: null,
        meta: {},
      }),
    ).toMatchObject({ correct: false });
    expect(
      scoreGoldQuestion(abstainQuestion, {
        id: "EP-08",
        answer: "FY2027 revenue: 713,163",
        evidenceRefs: ["D02"],
        abstained: true,
        latencyMs: null,
        meta: {},
      }),
    ).toMatchObject({ correct: false });
  });

  it("rejects EP-08 rows that the EDGAR grader would fail on the abstention control", () => {
    const abstainQuestion = parseEdgarPublic(edgarManifest).find((question) => question.id === "EP-08")!;
    const score = (row: Record<string, unknown>) =>
      scoreGoldQuestion(abstainQuestion, parseGoldPredictions([{ qid: "EP-08", ...row }])[0]);

    expect(score({ status: "abstained", answer_text: "Not disclosed.", answer_value: null, values: null }).correct).toBe(true);

    const invalid: Record<string, unknown>[] = [
      { status: "error", answer_text: "" },
      { status: "error", abstained: true },
      { status: "answered", answer_text: "" },
      { status: "insufficient_evidence" },
      { status: "Abstained" },
      { answer: "" },
      { abstained: true },
      { status: "abstained", answer_value: 713163 },
      { status: "abstained", answer_value: 0 },
      { status: "abstained", answer_value: "" },
      { status: "abstained", values: { revenue: 713163 } },
      { status: "abstained", values: [] },
      { status: "abstained", answer: "Not disclosed.", answer_text: "FY2027 revenue: 713,163" },
    ];
    for (const row of invalid) expect(score(row).correct, JSON.stringify(row)).toBe(false);
  });
});

describe("Gold QA collection mapping", () => {
  it("reads flat, wrapped and LongMemEval draft collection maps", () => {
    expect(parseGoldCollectionMap({ "lm-1": "collection-a", "lm-2": null })).toEqual({
      "lm-1": "collection-a",
      "lm-2": null,
    });
    expect(
      parseGoldCollectionMap({
        "lm-1": { collection_id: "collection-a", docs_dir: "pilot12-docs/lm-1", document_count: 50 },
        "lm-2": { collection_id: null, docs_dir: "pilot12-docs/lm-2", document_count: 48 },
        "lm-3": { collectionId: " collection-c " },
      }),
    ).toEqual({ "lm-1": "collection-a", "lm-2": null, "lm-3": "collection-c" });
    expect(parseGoldCollectionMap({ collections: { hotpotqa: "collection-hotpot" } })).toEqual({
      hotpotqa: "collection-hotpot",
    });
    expect(() => parseGoldCollectionMap({ "lm-1": { docs_dir: "x" } })).toThrow(/has no collection_id/);
    expect(() => parseGoldCollectionMap({ "lm-1": 42 })).toThrow(/must be a collection id string/);
  });

  it("resolves ids before category/dataset and never falls through an explicit null", () => {
    const [question] = parseLongMemEval(longMemSubset);
    expect(resolveGoldCollection(question, { "lm-1": "collection-a", "temporal-reasoning": "collection-b" })).toMatchObject({
      collectionId: "collection-a",
      matchedKey: "lm-1",
      reason: "mapped",
    });
    expect(resolveGoldCollection(question, { longmemeval: "collection-ds" })).toMatchObject({
      collectionId: "collection-ds",
      matchedKey: "longmemeval",
      reason: "mapped",
    });
    expect(resolveGoldCollection(question, {}, "collection-fallback")).toMatchObject({
      collectionId: "collection-fallback",
      matchedKey: null,
      reason: "fallback",
    });
    expect(resolveGoldCollection(question, { "lm-1": null }, "collection-fallback")).toMatchObject({
      collectionId: null,
      matchedKey: "lm-1",
      reason: "null-mapping",
    });
    expect(unresolvedGoldCollections([question], { "lm-1": null }, "collection-fallback")).toEqual([
      { id: "lm-1", reason: "null-mapping", key: "lm-1" },
    ]);
    expect(unresolvedGoldCollections([question], {})).toEqual([{ id: "lm-1", reason: "unmapped", key: null }]);
    expect(() => requireGoldCollection(question, { "lm-1": null }, "collection-fallback")).toThrow(/is null/);
    expect(requireGoldCollection(question, {}, "collection-fallback")).toBe("collection-fallback");
  });

  it("maps a single HotpotQA collection through the dataset key", () => {
    const [question] = parseHotpotQa(hotpotSubset);
    expect(resolveGoldCollection(question, { hotpotqa: "collection-hotpot" })).toMatchObject({
      collectionId: "collection-hotpot",
      matchedKey: "hotpotqa",
    });
    expect(unresolvedGoldCollections([question], { hotpotqa: "collection-hotpot" })).toEqual([]);
  });
});
