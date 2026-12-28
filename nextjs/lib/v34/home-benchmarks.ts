/*
  Every figure and every typed path the home page prints beyond the corpus snapshot. They are kept
  here, out of components/v34/routes/home/**, because that folder's guard (home-page.test.ts)
  forbids typed numbers and paths there.

  Our own counts are recounted from saved per-question grade files; vendor figures are each
  vendor's own, read on the date below. lib/v34/home-benchmarks.test.ts pins the arithmetic.
*/
import { HINDSIGHT_CONDITIONS, HINDSIGHT_SOURCE } from "../hindsight-caveat";
import { COMPILE_MAX_DOCUMENTS } from "@/lib/compile-limits";
import { TRIAL_ALLOWANCE } from "@/lib/site-navigation";
import { sourceRegionRaster } from "@/lib/source-page-rasters";

export const BENCH_DATE = "2026-12-24";

/** The default trial policy row (0045) caps a free evaluation at one World (world_limit = 1). */
export const TRIAL_NOTE =
  `${TRIAL_ALLOWANCE.days} days free · No card · ${TRIAL_ALLOWANCE.files} files · ${TRIAL_ALLOWANCE.pages} pages · 1 World · ${COMPILE_MAX_DOCUMENTS} files per compile`;

/** The ontology diagram's "read more": the docs page on the exported ontology. */
export const ONTOLOGY_GUIDE_HREF = "/docs/ontology-output";

/** The 13 LongMemEval-S questions graded wrong, with the gold answer and ours. */
export const LME_MISSES_HREF = "/benchmark-data/longmemeval-s-500q-misses.json";

export interface ProofTile {
  readonly id: string;
  readonly title: string;
  readonly passed: number;
  readonly questions: number;
  readonly value: string;
  /** What `passed` counts, when it is not correct answers. */
  readonly counted?: string;
  readonly detail: string;
  readonly link?: { readonly href: string; readonly label: string };
}

export const PROOF_STRIP = {
  title: "Check the number.",
  lead: "Five test sets, with the count behind each percentage and the conditions it was measured under.",
  tiles: [
    {
      id: "memory",
      title: "Long-term memory",
      passed: 487,
      questions: 500,
      value: "97.4%",
      detail: "LongMemEval-S, questions about long chat histories. Graded by a gpt-4o judge.",
      link: { href: LME_MISSES_HREF, label: "See the 13 missed questions (data file) →" },
    },
    {
      id: "financial",
      title: "Financial figures",
      passed: 144,
      questions: 150,
      value: "96.0%",
      detail:
        "FinanceBench, with the evidence page supplied to the reader and the same model grading. A stricter gpt-4o grader counts 133/150.",
    },
    {
      id: "documents",
      title: "Finding the answer page",
      passed: 39,
      questions: 40,
      value: "97.5%",
      counted: "retrieval hits",
      detail:
        "Retrieval only, not answer accuracy: the answer page was in the top ten. Our own 40 questions on patents and technical documents; no answer was generated or judged.",
    },
    {
      id: "multihop",
      title: "Multi-hop questions",
      passed: 181,
      questions: 200,
      value: "90.5%",
      detail:
        "MultiHop-RAG, a 200-question sample over news articles (ODC-BY). Graded by a gpt-4o judge, a cross-grade of the same answers; rule-based strict matching counts 180/200. Retrieval reserves slots for news outlets the question names, and errors on this sample were reviewed after an earlier run, so it is not held-out.",
      link: { href: "/benchmarks", label: "MultiHop-RAG conditions →" },
    },
    {
      id: "page-images",
      title: "Reading page images",
      passed: 278,
      questions: 292,
      value: "95.2%",
      counted: "fields correct",
      detail:
        "RealDoc-Bench, our 50-document sample. The reader got OCR text plus the page image every time; rule grader, no model judge. Not held-out: a test of the reading method, not of the shipped product.",
      link: { href: "/benchmarks", label: "RealDoc-Bench conditions →" },
    },
  ] satisfies readonly ProofTile[],
} as const;

export interface MemoryRow {
  readonly id: string;
  readonly name: string;
  readonly value: number;
  readonly condition: string;
  readonly source?: string;
  readonly ours?: true;
  /** Correct answers out of MEMORY_CHART.questions. Absent when the row is not charted as misses. */
  readonly passed?: number;
  /** A short label printed beside the name. */
  readonly tag?: string;
  /** Set when the vendor's figure cannot be charted as answer misses; the row is then a note. */
  readonly otherMetric?: string;
}

export const MEMORY_CHART = {
  title: "LongMemEval-S, side by side",
  questions: 500,
  fullScore: 100,
  /** Where the zoomed accuracy axis starts, in percent. */
  zoomFloor: 85,
  modes: {
    misses: "Misses (of 500)",
    zoom: "Accuracy",
    full: "Accuracy (0–100%)",
  },
  notes: {
    misses: "Errors out of 500 questions. Shorter is better. Bars start at zero. Tags compare with Tavonel: “fewer” counts the misses below ours, and “×” is a multiple of ours (2.0× is twice as many).",
    zoom: "Zoomed axis starts at 85% to show differences",
    full: "Full axis from 0% to 100%. Longer is better.",
  },
  footnote:
    "Misses are the questions not answered correctly. Supermemory prints only a percentage, so its count is derived from it.",
  caption:
    `Ours was measured here; the others are each vendor's own published figure. Readers, judges and search depth differ, so read this as context, not as a controlled ranking. Checked ${BENCH_DATE}.`,
  rows: [
    {
      id: "augmem",
      name: "Augmem",
      value: 98.0,
      passed: 490,
      tag: "self-reported · Opus 5.5 reader",
      condition: "490/500 · gpt-4o judge · hosted system, tuned on part of the set",
      source: "https://github.com/augmentation-ai/augmem/pull/56",
    },
    {
      id: "tavonel",
      name: "Tavonel",
      value: 97.4,
      passed: 487,
      condition: "487/500 · Claude Opus 5.6 reader, gpt-4o-2024-08-06 judge · top 10 after reranking, a setting chosen after an earlier run on these questions",
      ours: true,
    },
    {
      id: "mem0",
      name: "Mem0",
      value: 94.8,
      passed: 474,
      tag: "self-reported",
      condition: "474/500 · top 50 retrieved (472/500 at top 200) · reader and judge not stated",
      source: "https://github.com/mem0ai/memory-benchmarks",
    },
    {
      id: "hindsight",
      name: "Hindsight",
      value: 94.6,
      tag: "self-reported",
      condition: `${HINDSIGHT_CONDITIONS}.`,
      otherMetric: "Its benchmarks page reports graded answers; not charted as misses, because its main page labels the same figure retrieval accuracy",
      source: HINDSIGHT_SOURCE,
    },
    {
      id: "supermemory",
      name: "Supermemory",
      value: 94.0,
      passed: 470,
      tag: "self-reported",
      condition: "500 questions · Claude Sonnet 5.5 reader, gpt-4o judge · prompts tuned on part of the set",
      source: "https://supermemory.ai/research/runs/longmemeval.md",
    },
    {
      id: "zep",
      name: "Zep",
      value: 90.2,
      passed: 451,
      tag: "self-reported",
      condition: "451/500 · GPT-5.4 reader and judge",
      source: "https://www.getzep.com/research/memory-benchmarks",
    },
  ] satisfies readonly MemoryRow[],
} as const;

/*
  The evidence bridge: one Apple figure, stated twice. The page numbers, regions and source digests
  are the compiler's own (lib/explore-sample.w0 and w2 inputs); the crops are renders of the
  committed PDFs (scripts/render-source-pages.mjs). Nothing in a crop is drawn by hand.

  `markPx` and `lensPx` are [left, top, right, bottom] in the committed crop's own pixels. They are a
  display aid, not a compiler region: the mark surrounds the figure where the PDF's text layer (and,
  inside the proxy's one-item line, the gaps between words in the crop) puts it, and the lens is the
  window of the same crop shown magnified. home-benchmarks.test.ts checks the mark against the PDF.
*/
const FILINGS = [
  {
    id: "10-k",
    documentId: "apple-form-10-k",
    name: "FY2025 Form 10-K",
    figure: "$416,161M",
    note: "Total net sales, in millions, on the income statement.",
    file: "apple-2025-form-10-k.pdf",
    representation: "original PDF",
    sourceSha256: "sha256:108590052c3ba5400c63660d787fe7ed4e43868292946d7a7facebe9ab7d1aab",
    page: 32,
    bbox1000: [31, 140, 965, 234],
    markPx: [1746, 307, 1896, 341],
    lensPx: [1682, 304, 1960, 341],
  },
  {
    id: "proxy",
    documentId: "apple-2026-proxy-def14a",
    name: "2026 Proxy Statement",
    figure: "$416.2B",
    note: "The same year's net sales, rounded in the filing's own prose.",
    file: "apple-2026-proxy-def14a-reference.pdf",
    representation: "reference render of the SEC HTML",
    sourceSha256: "sha256:aa84ce73eb0f181844ccd0bb8a4a53f670fae6a007c086ccdb55f705f8d7a0c2",
    page: 45,
    bbox1000: [62, 466, 949, 621],
    markPx: [650, 4, 904, 52],
    lensPx: [490, 0, 910, 56],
  },
] as const;

type Box = readonly [number, number, number, number];

const percent = (part: number, whole: number) => `${(part / whole) * 100}%`;

/** Where the mark sits over the whole crop, as CSS percentages of the image's own box. */
function markStyle([x0, y0, x1, y1]: Box, crop: { width: number; height: number }) {
  return {
    box: { left: percent(x0, crop.width), top: percent(y0, crop.height), width: percent(x1 - x0, crop.width), height: percent(y1 - y0, crop.height) },
    origin: `${percent((x0 + x1) / 2, crop.width)} ${percent((y0 + y1) / 2, crop.height)}`,
  };
}

/**
 * The lens window as a background of its own box: the same crop file, scaled so the window fills it.
 * A background rather than an oversized <img>, so no element is laid out past the page's edge.
 */
function lensStyle([x0, y0, x1, y1]: Box, crop: { file: string; width: number; height: number }) {
  const [width, height] = [x1 - x0, y1 - y0];
  return {
    aspectRatio: `${width} / ${height}`,
    backgroundImage: `url(${crop.file})`,
    backgroundSize: `${percent(crop.width, width)} auto`,
    backgroundPosition: `${percent(x0, crop.width - width)} ${percent(y0, crop.height - height)}`,
  };
}

export function appleBridge() {
  return {
    question: "What were Apple's net sales for fiscal 2025?",
    answer: "$416.2 billion",
    check: "The 10-K's $416,161 million rounds to the figure the proxy statement gives.",
    link: "Same FY2025 net sales · rounded match",
    filings: FILINGS.map((filing) => {
      const crop = sourceRegionRaster(filing.sourceSha256, filing.page, filing.bbox1000);
      if (!crop) throw new Error(`home: no committed crop for ${filing.file} p.${filing.page}`);
      return {
        ...filing,
        crop,
        mark: markStyle(filing.markPx, crop),
        lens: lensStyle(filing.lensPx, crop),
        href: `/explore-sample/${filing.file}#page=${filing.page}`,
      };
    }),
  };
}
