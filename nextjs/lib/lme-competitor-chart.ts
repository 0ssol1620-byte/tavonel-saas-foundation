/**
 * LongMemEval-S: our earlier retrieval-stage figures, shown in the archive on /benchmarks.
 *
 * Retrieval All@5: every gold evidence session is among the five sessions selected for the
 * question. No answer is generated and nothing is judged. 465/500 is the count in the result file
 * whose SHA-256 begins `a2beafbc`; 440/470 is the same per-question result with the 30 abstention
 * questions (no gold session) left out, which is the official retrieval subset. It is a narrower
 * denominator, not a second run.
 */

export const LME_CHART = {
  benchmark: "LongMemEval-S",
  measuredOn: "2026-12-22",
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
