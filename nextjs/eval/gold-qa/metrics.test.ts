import { describe, expect, it, vi } from "vitest";
import {
  buildGoldReport,
  checkGoldLiveHost,
  compareGoldReports,
  createGoldLiveAnswerer,
  numericGoldMatch,
  parseFinanceBench,
  parseGoldDataset,
  parseGoldPredictionText,
  parseLongMemEval,
  scoreGoldQuestion,
  tokenF1,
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
});
