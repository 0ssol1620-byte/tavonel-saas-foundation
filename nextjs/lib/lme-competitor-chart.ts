/**
 * LongMemEval-S: our retrieval-stage figures, and, apart from them, the figures other memory
 * systems publish about themselves.
 *
 * The two are different units and are never put on one axis or in one table:
 *
 *   - `ours` is retrieval All@5: every gold evidence session is among the five sessions selected
 *     for the question. No answer is generated and nothing is judged. 465/500 is the count in the
 *     result file whose SHA-256 begins `a2beafbc`; 440/470 is the same per-question result with
 *     the 30 abstention questions (no gold session) left out, which is the official retrieval
 *     subset. It is a narrower denominator, not a second run.
 *   - `reported` is each vendor's own published figure, with the unit and setup its source page
 *     states, read on `checkedOn`. Most are end-to-end QA: a reader model answers and a judge
 *     model grades.
 *
 * A quotation is never a result (benchmark-registry rule 3), so nothing here enters the
 * registry and the page prints no ranking sentence.
 */

export const LME_CHART = {
  benchmark: "LongMemEval-S",
  measuredOn: "2026-12-22",
  checkedOn: "2026-12-23",
  /** First eight hex digits of the SHA-256 of the 500-question result file. */
  resultFileSha256Prefix: "a2beafbc",
  /** First sixteen hex digits of the SHA-256 of longmemeval_s_cleaned.json. */
  datasetSha256Prefix: "d6f21ea9d60a0d56",
} as const;

export type LmeOurRow = {
  readonly id: string;
  readonly scope: string;
  readonly passed: number;
  readonly questions: number;
  readonly value: number;
};

export const LME_OURS: readonly LmeOurRow[] = [
  { id: "official-470", scope: "Official retrieval subset, abstention questions left out", passed: 440, questions: 470, value: 93.6 },
  { id: "all-500", scope: "All questions, abstention included", passed: 465, questions: 500, value: 93.0 },
];

export type LmeReportedRow = {
  readonly id: string;
  readonly name: string;
  readonly value: number;
  /** What the number counts, as the vendor's page states it. */
  readonly unit: string;
  readonly setup: string;
  readonly source: string;
};

/** Alphabetical, so the order says nothing about the figures. */
export const LME_REPORTED: readonly LmeReportedRow[] = [
  {
    id: "hindsight",
    name: "Hindsight",
    value: 94.6,
    unit: "Labelled retrieval by the vendor; definition not stated",
    setup: "Cut-off depth and question count not stated",
    source: "https://hindsight.ai/benchmarks",
  },
  {
    id: "honcho",
    name: "Honcho",
    value: 90.4,
    unit: "End-to-end QA, model-judged",
    setup: "500 questions; Claude Haiku 4.5 dialectic model; judge not named",
    source: "https://honcho.dev/evals",
  },
  {
    id: "mem0",
    name: "Mem0",
    value: 94.4,
    unit: "End-to-end QA, model-judged",
    setup: "500 questions; top 200 retrieved; reader and judge not stated for this table",
    source: "https://github.com/mem0ai/memory-benchmarks",
  },
  {
    id: "supermemory",
    name: "Supermemory",
    value: 94.0,
    unit: "End-to-end QA, model-judged",
    setup: "500 questions, 31 of them used to tune prompts; Claude Sonnet 5.5 reader; GPT-4o judge",
    source: "https://supermemory.ai/research/runs/longmemeval.md",
  },
  {
    id: "zep",
    name: "Zep",
    value: 90.2,
    unit: "End-to-end QA, model-judged",
    setup: "500 questions; GPT-5.4 reader and judge",
    source: "https://www.getzep.com/research/memory-benchmarks",
  },
];
