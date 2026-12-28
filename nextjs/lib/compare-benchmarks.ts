/**
 * The published-figures section of /compare: our benchmark runs and, apart from them, the figures
 * others publish. Sources were read and our result files counted on `CHECKED_ON`.
 *
 * Rows under one benchmark do not share a protocol (reader, judge, sample, or what the system is
 * given), so the page prints no rank and every row carries its own condition. None of our rows is a
 * measurement of the shipped product. A figure with no source found is left out, not carried over.
 */

import { HINDSIGHT_CONDITIONS, HINDSIGHT_SOURCE } from "./hindsight-caveat";

export const CHECKED_ON = "2026-12-24";

/** RealDoc-Bench paper (arXiv v1, 5 June 2026), written by Extend. Its rows and list prices were read on 2026-12-26. */
const REALDOC_PAPER = "https://arxiv.org/abs/2606.07401v1";

const paperRow = (interval: string): string =>
  `Extend's paper (arXiv 2606.07401v1), Table 3, per-field, ±${interval} (95% interval half-width). Read 2026-12-26.`;

/** Table 6 of the same paper: list price per 1,000 pages in US dollars (the paper prints it per page). */
export const PARSER_PRICES = {
  source: REALDOC_PAPER,
  readOn: "2026-12-26",
  rows: [
    { system: "Extend (Performance v2)", usdPer1kPages: 40 },
    { system: "LlamaParse", usdPer1kPages: 3.75 },
    { system: "LlamaParse (Agentic)", usdPer1kPages: 12.5 },
    { system: "Reducto", usdPer1kPages: 30 },
    { system: "Reducto (Agentic)", usdPer1kPages: 60 },
  ],
} as const;

export interface OurRow {
  readonly system: string;
  readonly passed: number;
  readonly total: number;
  /** What `total` counts. */
  readonly unit: "fields" | "questions";
  readonly condition: string;
  /** The same answers under another judge: stated in a sentence under the table, never charted or listed. */
  readonly secondary?: true;
}

export interface PublishedRow {
  readonly system: string;
  /** Percent, to one decimal, as the source prints it or rounded from two decimals. */
  readonly score: number;
  /** Set only where the source gives the question count, so the chart can say how many were missed. */
  readonly passed?: number;
  readonly total?: number;
  readonly condition: string;
  readonly source: string;
}

/** One line of what two vendors publish about each other, in the words and figures their own pages print. We ran neither. */
export interface VendorClaim {
  readonly page: string;
  readonly itself: string;
  readonly other: string;
  readonly dated: string;
  readonly source: string;
}

export interface Benchmark {
  readonly id: string;
  readonly title: string;
  /** Why the rows below cannot be read as a ranking. */
  readonly note: string;
  readonly footnote?: string;
  readonly attribution?: string;
  /** Vendor-run comparison posts, kept apart from `published`: they are claims about each other, not rows of the board. */
  readonly vendorClaims?: {
    readonly rows: readonly VendorClaim[];
    readonly differ: string;
    readonly whyDiffer: string;
  };
  /** The question count of the whole benchmark. A miss count is shown only for rows run on all of it. */
  readonly questions?: number;
  readonly ours: readonly OurRow[];
  /** Alphabetical by system, so the order says nothing about the figures. */
  readonly published: readonly PublishedRow[];
}

export const BENCHMARKS_COPY = {
  eyebrow: "Published figures",
  title: "Benchmark figures, with their conditions.",
  lead: `Our research runs next to figures other teams publish, as read on ${CHECKED_ON}. Protocols differ between rows, so these tables do not rank the systems. Our runs are benchmark harnesses, not measurements of the shipped product.`,
  columns: { system: "System", score: "Score", condition: "Condition and source" },
  chartNote: "Share missed, drawn from zero: a shorter bar means fewer missed. Each chart has its own scale, and rows differ in protocol.",
  tableCaption: "Scores, conditions and sources",
  oursGroup: "Our research runs",
  publishedGroup: "Published by others",
  sourceLabel: "Source",
  secondaryJudge: (primary: OurRow, second: OurRow): string =>
    `Primary score for Tavonel C-1: ${ourScore(primary).toFixed(1)}% (${primary.passed} of ${primary.total}), graded by gpt-4o-2024-08-06, the benchmark's own judge. Secondary judge check, not charted or compared: the same answers graded by gpt-4o-mini passed ${second.passed} of ${second.total} (${ourScore(second).toFixed(1)}%).`,
} as const;

/** The score of one of our rows, from its own counts, so a percentage is never typed beside them. */
export const ourScore = (row: OurRow): number => Math.round((row.passed / row.total) * 1000) / 10;

export interface MissedBar {
  readonly system: string;
  readonly ours: boolean;
  /** "13 of 500 missed" where the row covers the benchmark's question count, otherwise the share. */
  readonly label: string;
  /** Bar length as a CSS percentage of the largest share missed in this benchmark. */
  readonly width: string;
}

/** The bars of one benchmark, in the table's own order, so the chart implies no ranking either. */
export function missedBars(benchmark: Benchmark): readonly MissedBar[] {
  const rows = [
    ...benchmark.ours.filter((row) => !row.secondary).map((row) => ({ ...row, score: ourScore(row), ours: true })),
    ...benchmark.published.map((row) => ({ ...row, ours: false })),
  ];
  const missed = (score: number) => Math.round((100 - score) * 10) / 10;
  const largest = Math.max(...rows.map((row) => missed(row.score)));
  return rows.map(({ system, ours, score, passed, total }) => ({
    system,
    ours,
    label:
      passed !== undefined && total !== undefined && total === benchmark.questions
        ? `${total - passed} of ${total} missed`
        : `${missed(score).toFixed(1)}% missed`,
    width: `${largest > 0 ? Math.round((missed(score) / largest) * 1000) / 10 : 0}%`,
  }));
}

export const BENCHMARKS: readonly Benchmark[] = [
  {
    id: "realdocbench",
    title: "RealDoc-Bench, document questions",
    note: "Not a like-for-like comparison. The published figures are per-field accuracy over 3,742 fields. Ours cover 292 fields from a 50-document subset, with a different reader model. Extend wrote the benchmark and is also one of the systems measured.",
    ours: [
      {
        system: "Tavonel C-1, routed vision",
        passed: 273,
        total: 292,
        unit: "fields",
        condition: "Page image sent when a routing rule selects it; the rule was written from errors on these same documents. Claude Sonnet 5.6 reader, measured 2026-12-22.",
      },
      {
        system: "Tavonel C-1, vision on every page",
        passed: 278,
        total: 292,
        unit: "fields",
        condition: "Page image sent with every question. Claude Sonnet 5.6 reader, measured 2026-12-22.",
      },
    ],
    published: [
      {
        system: "Extend Parse 2.0",
        score: 96.0,
        condition: "Repository leaderboard. Extend's own web pages print 95.7.",
        source: "https://github.com/extend-hq/realdoc-bench",
      },
      {
        system: "LlamaParse",
        score: 89.2,
        condition: paperRow("2.0"),
        source: REALDOC_PAPER,
      },
      {
        system: "LlamaParse (Agentic)",
        score: 92.2,
        condition: paperRow("1.5"),
        source: REALDOC_PAPER,
      },
      {
        system: "Reducto",
        score: 88.7,
        condition: `${paperRow("2.0")} Extend's web page prints 88.5.`,
        source: REALDOC_PAPER,
      },
      {
        system: "Reducto (Agentic)",
        score: 91.4,
        condition: `${paperRow("1.7")} Extend's web page prints 91.1.`,
        source: REALDOC_PAPER,
      },
    ],
  },
  {
    id: "longmemeval",
    title: "LongMemEval-S, 500 questions",
    note: "Readers, judges, retrieval depth and even the metric differ between rows. Our reranker and session count were chosen after inspecting retrieval results on these same questions.",
    attribution: "Dataset: LongMemEval, MIT license.",
    footnote: "Mem0 figures differ by source. The README of Mem0's benchmark repository prints 94.8% (474 of 500) at top 50 and 94.4% at top 200. The longmemeval result files committed in the same repository hold an April 2026 run, answered and judged by gpt-5, that counts 467 of 500 (93.4%) at top 200 and 452 of 500 (90.4%) at top 50. Supermemory's page cites the 93.4%. The row shows the README's current figure, which those files do not reproduce.",
    vendorClaims: {
      rows: [
        { page: "Mem0's page: LongMemEval", itself: "Mem0 94.4", other: "Zep 71.2, labelled GPT-4o", dated: "published 8 July 2026, read 2026-12-27", source: "https://mem0.ai/compare/mem0-vs-zep" },
        { page: "Zep's page: LongMemEval", itself: "Zep 90.2%", other: "Mem0 90.4% at top 50", dated: "no date printed, read 2026-12-27", source: "https://www.getzep.com/mem0-alternative/" },
        { page: "Mem0's page: LoCoMo", itself: "Mem0 92.5", other: "Zep 80.32 in its summary list and 83 in its benchmark panel", dated: "published 8 July 2026, read 2026-12-27", source: "https://mem0.ai/compare/mem0-vs-zep" },
        { page: "Zep's page: LoCoMo", itself: "Zep 94.7%", other: "Mem0 91.6%", dated: "no date printed, read 2026-12-27", source: "https://www.getzep.com/mem0-alternative/" },
        { page: "Mem0's page: BEAM 1M / 10M", itself: "Mem0 64.1 / 48.6", other: "Zep: not published", dated: "published 8 July 2026, read 2026-12-27", source: "https://mem0.ai/compare/mem0-vs-zep" },
        { page: "Zep's page: LongMemEval retrieval time at p50", itself: "Zep 104 ms", other: "Mem0 2,470 ms", dated: "no date printed, read 2026-12-27", source: "https://www.getzep.com/mem0-alternative/" },
      ],
      differ: "Where the numbers differ: Mem0's benchmark repository prints 94.8% at top 50, while Zep's comparison page puts Mem0 at 90.4% at top 50 and itself at 90.2%.",
      whyDiffer: "Zep's page prints 90.2% for Zep and 90.4% for Mem0 at top 50, and says both used the same reader prompts and judge. Mem0's page prints 94.4 for itself and 71.2 for Zep, with Zep's figure labelled GPT-4o. The pages are vendor-run, and the runs differ in ways they do not fully state, including date and retrieval depth.",
    },
    questions: 500,
    ours: [
      {
        system: "Tavonel C-1, gpt-4o judge",
        passed: 487,
        total: 500,
        unit: "questions",
        condition: "Judge gpt-4o-2024-08-06, the benchmark's own. Reader claude-opus-5-6, bge-reranker-v2-m3, top 10 sessions. Measured 2026-12-24.",
      },
      {
        system: "Tavonel C-1, gpt-4o-mini judge",
        passed: 490,
        total: 500,
        unit: "questions",
        condition: "The same answers as the row above, graded by gpt-4o-mini.",
        secondary: true,
      },
    ],
    published: [
      {
        system: "Augmem",
        score: 98.0,
        passed: 490,
        total: 500,
        condition: "End-to-end answers. Reader claude-opus-5-5, judge gpt-4o-2024-08-06. The hosted system includes a private encoder.",
        source: "https://github.com/augmentation-ai/augmem/blob/main/bench/longmemeval-s-20261212/README.md",
      },
      {
        system: "Hindsight",
        score: 94.6,
        condition: `${HINDSIGHT_CONDITIONS}.`,
        source: HINDSIGHT_SOURCE,
      },
      {
        system: "Mem0¹",
        score: 94.8,
        passed: 474,
        total: 500,
        condition: "Top 50 results; the same table gives 94.4 at top 200. Reader and judge not stated.",
        source: "https://github.com/mem0ai/memory-benchmarks",
      },
      {
        system: "Supermemory",
        score: 94.0,
        passed: 470,
        total: 500,
        condition: "Vendor's November 2026 run. Claude Sonnet 5.5 reader, gpt-4o-2024-08-06 judge, 30 search results; prompts tuned on 31 of the questions.",
        source: "https://supermemory.ai/research/runs/longmemeval.md",
      },
      {
        system: "Zep",
        score: 90.2,
        passed: 451,
        total: 500,
        condition: "End-to-end answers, 451 of 500. GPT-5.4 reader and judge.",
        source: "https://www.getzep.com/research/memory-benchmarks",
      },
    ],
  },
  {
    id: "financebench",
    title: "FinanceBench, 150 questions",
    note: "What each system is given differs. In the oracle-page condition the page holding the evidence is handed to the model, which is not retrieval over full filings. Judges differ as well.",
    attribution: "Dataset: FinanceBench, Patronus AI, CC BY-NC 4.0.",
    questions: 150,
    ours: [
      {
        system: "Tavonel C-1, self-graded",
        passed: 144,
        total: 150,
        unit: "questions",
        condition: "Oracle page. claude-opus-5-6 at high effort answers and grades; its prompt was revised after reviewing errors on these questions. Measured 2026-12-24.",
      },
      {
        system: "Tavonel C-1, gpt-4o judge",
        passed: 133,
        total: 150,
        unit: "questions",
        condition: "The same oracle-page answers, graded by gpt-4o-2024-08-06.",
      },
    ],
    published: [
      {
        system: "GPT-4-Turbo",
        score: 85.0,
        condition: "Oracle page, human-graded, from the benchmark's own paper.",
        source: "https://arxiv.org/abs/2311.11944",
      },
      {
        system: "GPT-4.1",
        score: 93.3,
        passed: 140,
        total: 150,
        condition: "Evidence pages given, GPT-4o judge. The oracle baseline in the MimirRAG paper (arXiv 2605.25030), Table 5.",
        source: "https://arxiv.org/abs/2605.25030",
      },
      {
        system: "GPT-5-mini",
        score: 94.0,
        passed: 141,
        total: 150,
        condition: "Oracle full page, a baseline in a third-party paper. Judge model not named.",
        source: "https://arxiv.org/abs/2605.05538",
      },
      {
        system: "Mafin 2.5",
        score: 98.7,
        condition: "Retrieves from the full documents, not an oracle page. Question count and judge not stated.",
        source: "https://github.com/VectifyAI/Mafin2.5-FinanceBench",
      },
    ],
  },
  {
    id: "multihop-rag",
    title: "MultiHop-RAG",
    note: "Question samples, reader models and grading differ between rows. Our run is 200 sampled questions with a general-purpose reader over a retrieval pipeline built for this benchmark.",
    footnote: "Outlet-slot rule: when a question names a news outlet, up to six of the 20 retrieved passages are reserved for that outlet. It relies on this dataset naming its outlets in the question.",
    attribution: "Source: MultiHop-RAG dataset, ODC-BY.",
    ours: [
      {
        system: "Tavonel C-1, with outlet-slot rule¹",
        passed: 181,
        total: 200,
        unit: "questions",
        condition: "gpt-4o-2024-08-06 judge, cross-graded 2026-12-25; rule-based strict matching passed 180 of the same answers. claude-opus-5-6 reader; BM25, dense retrieval and reranker. Run 2026-12-24. Not held-out.",
      },
    ],
    published: [
      {
        system: "EntiGraph",
        score: 85.4,
        condition: "As reported in the SPA paper, adapting Qwen2.5-7B.",
        source: "https://arxiv.org/abs/2603.22213",
      },
      {
        system: "HippoRAG 2",
        score: 70.3,
        condition: "Llama-3.1-8B reader, from an independent evaluation paper.",
        source: "https://arxiv.org/abs/2502.11371",
      },
      {
        system: "SPA",
        score: 88.4,
        condition: "Authors' paper, adapting Llama-3-8B; 86.6 when adapting Qwen2.5-7B.",
        source: "https://arxiv.org/abs/2603.22213",
      },
    ],
  },
];

/** Every outside address the section links to, for the route's link guard. */
export const BENCHMARK_SOURCES: readonly string[] = BENCHMARKS.flatMap((b) => b.published.map((row) => row.source));
