/**
 * LongMemEval-S, 500 questions: our retrieval-stage figures beside the figures other memory
 * systems report about themselves.
 *
 * The two kinds of number are not the same kind of thing, and the data keeps them apart:
 *
 *   - `ours` is a measurement from a run executed here. The metric is All@5: every gold
 *     evidence session is among the five sessions selected for the question. It stops at
 *     retrieval; no answer was generated and nothing was judged. 465/500 and 467/500 are counts
 *     in the 500-question result file whose SHA-256 begins `a2beafbc`.
 *   - `reported` is each vendor's own published figure, recorded as theirs. Their reader model,
 *     judge, retrieval depth and whether the figure is end to end are theirs, and differ from
 *     ours and from each other. They are plotted on one axis only because the benchmark and
 *     the question count are shared.
 *
 * A quotation is never a result (benchmark-registry rule 3), so nothing here enters the
 * registry and the page prints no ranking sentence.
 */

export const LME_CHART = {
  benchmark: "LongMemEval-S",
  questions: 500,
  /** First eight hex digits of the SHA-256 of the 500-question result file. */
  resultFileSha256Prefix: "a2beafbc",
  /** The axis does not start at zero; the chart says so where the reader sees the axis. */
  axisMin: 85,
  axisMax: 100,
  axisTicks: [85, 90, 95, 100],
} as const;

export type LmeRow = {
  readonly id: string;
  readonly name: string;
  /** One short line saying what the number is. */
  readonly note: string;
  readonly value: number;
  readonly kind: "ours" | "reported";
};

export const LME_ROWS: readonly LmeRow[] = [
  { id: "hindsight", name: "Hindsight", note: "self-reported", value: 94.6, kind: "reported" },
  { id: "mem0", name: "Mem0", note: "self-reported", value: 94.4, kind: "reported" },
  { id: "supermemory", name: "Supermemory", note: "self-reported", value: 94.0, kind: "reported" },
  { id: "tavonel-sess", name: "Tavonel C1", note: "session selection, 467 of 500", value: 93.4, kind: "ours" },
  { id: "tavonel-rrf1", name: "Tavonel C1", note: "rank fusion (rrf1), 465 of 500", value: 93.0, kind: "ours" },
  { id: "honcho", name: "Honcho", note: "self-reported", value: 92.6, kind: "reported" },
  { id: "zep", name: "Zep", note: "self-reported", value: 90.2, kind: "reported" },
];

/** 0 to 100, the dot's distance along the plot. */
export const lmePosition = (value: number): number =>
  ((value - LME_CHART.axisMin) / (LME_CHART.axisMax - LME_CHART.axisMin)) * 100;
