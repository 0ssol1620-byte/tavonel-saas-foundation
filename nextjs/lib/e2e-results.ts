/**
 * The result boards on /benchmarks: our runs, and figures other systems publish about themselves.
 *
 * Every row carries its own conditions, because the rows on one board rarely share them: the
 * reader, the judge, the evidence given to the reader and the population all move the figure.
 * The boards are not rankings, and none of them is a benchmark-registry record.
 *
 * Our counts come from the 2026-12-22 to 2026-12-24 run files; the MultiHop-RAG gpt-4o judge count
 * is a 2026-12-25 cross-grade of the 2026-12-24 answers. The other figures were read at
 * the linked source on `RESULTS_CHECKED_ON`.
 */

/**
 * Hindsight's LongMemEval-S figure, described once for /benchmarks, the home chart and /compare.
 *
 * The conditions are the ones the vendor's benchmarks page states. Its main page labels the same
 * figure "retrieval accuracy", which is why the home chart does not count it as answer misses.
 */
export const HINDSIGHT_SOURCE = "https://benchmarks.hindsight.ai/benchmarks";
export const HINDSIGHT_CONDITIONS = "Vendor's own benchmark; gemini-3.1-pro reader, gemini-2.5-flash-lite judge, 500 questions";

export const RESULTS_CHECKED_ON = "2026-12-24";

export type Judging = "independent" | "self" | "rules" | "retrieval";

export type ResultRow = {
  readonly name: string;
  /** Percent, 0 to 100. */
  readonly value: number;
  /** Decimal places printed; one unless a row needs two. */
  readonly places?: 2;
  /** Ours: passed / total. Theirs: only when the source states it. */
  readonly passed?: number;
  readonly total?: number;
  readonly detail: string;
  readonly ours?: true;
  /** Ours only: who scored the answers. "self" is the reader's own model; "retrieval" means no answer was graded. */
  readonly judging?: Judging;
  /** The same answers under another judge: stated in a sentence, not drawn as a bar. */
  readonly secondary?: true;
  readonly source?: string;
  /** Ours only: held-out status, evidence handed to the reader and receipt availability. */
  readonly labels?: readonly string[];
};

export type ResultGroup = { readonly label: string; readonly rows: readonly ResultRow[] };

export type ResultBoard = {
  readonly id: string;
  readonly title: string;
  readonly measure: string;
  readonly groups: readonly ResultGroup[];
  readonly notes: readonly string[];
  readonly attribution?: string;
};

/** GDP.pdf run gdp100q_v1_clean: criteria pass rate over the 98 tasks graded in both arms. */
export function gdpPacketSummary(): string {
  return "Over 98 paired tasks of the 100, the criteria pass rate was 88.9% with the PDF alone and 88.7% with the packet added: 0.2 points lower, so packet version 1 showed no measured gain. Tasks passing every criterion were 42 with the PDF alone and 38 with the packet. Reader and judge were claude-opus-5-6, one run on 2026-12-23.";
}

const NOT_HELD_OUT = "Not held-out";
const NO_RECEIPT = "No downloadable receipt";
const LME_RECEIPT = "Partial file only: the 13 misses";
const GOLD_PAGE = "Gold evidence page given";
const UNSHOWN = "Not shown to be held-out";

export const RESULT_BOARDS: readonly ResultBoard[] = [
  {
    id: "longmemeval-s",
    title: "LongMemEval-S, 500 questions",
    measure: "End-to-end question answering, model-judged",
    groups: [
      {
        label: "Tavonel, run 2026-12-24",
        rows: [
          { ours: true, labels: [NOT_HELD_OUT, LME_RECEIPT], judging: "independent", name: "Tavonel, official judge model", value: 97.4, passed: 487, total: 500, detail: "Reader claude-opus-5-6; judge gpt-4o-2024-08-06; 2026-12-24" },
          { ours: true, labels: [NOT_HELD_OUT, NO_RECEIPT], judging: "independent", name: "Tavonel, gpt-4o-mini judge", value: 98.0, passed: 490, total: 500, detail: "Same answers; judge gpt-4o-mini; 2026-12-24", secondary: true },
        ],
      },
      {
        label: "Published by others, each under its own setup",
        rows: [
          { name: "Augmem", value: 98.0, passed: 490, total: 500, detail: "Vendor's own run; claude-opus-5-5 reader, gpt-4o-2024-08-06 judge; hosted system, tuned on part of the set", source: "https://github.com/augmentation-ai/augmem" },
          { name: "Mem0", value: 94.8, passed: 474, total: 500, detail: "Vendor's own run, top 50 retrieved (94.4 at top 200); reader and judge not stated", source: "https://github.com/mem0ai/memory-benchmarks" },
          { name: "Hindsight", value: 94.6, detail: HINDSIGHT_CONDITIONS, source: HINDSIGHT_SOURCE },
          { name: "Supermemory", value: 94.0, detail: "Vendor's own run, November 2026; Claude Sonnet 5.5 reader, gpt-4o-2024-08-06 judge; prompts tuned on 31 of the questions", source: "https://supermemory.ai/research/runs/longmemeval.md" },
          { name: "Zep", value: 90.2, passed: 451, total: 500, detail: "Vendor's own run; gpt-5.4 reader and judge", source: "https://www.getzep.com/research/memory-benchmarks/" },
          { name: "MemOS", value: 89.2, detail: "Harness run by the developer of MemOS; gpt-4.1-mini reader, gpt-4o-mini judge", source: "https://github.com/MemTensor/OmniMemEval/blob/main/docs/user_memory/results.md" },
          { name: "EverMemOS", value: 83.0, detail: "Authors' paper; GPT-4.1-mini reader, GPT-4o-mini judge", source: "https://arxiv.org/html/2601.02163" },
        ],
      },
    ],
    notes: [
      "The reader receives the ten retrieved sessions in full. That setting was chosen after reading an earlier run over these same questions, so it is not a held-out measurement.",
    ],
    attribution: "Source: LongMemEval (Wu et al.), MIT License.",
  },
  {
    id: "financebench",
    title: "FinanceBench, 150 questions",
    measure: "Question answering over company filings",
    groups: [
      {
        label: "Tavonel, run 2026-12-24, gold evidence page given to the reader",
        rows: [
          { ours: true, labels: [GOLD_PAGE, NOT_HELD_OUT, NO_RECEIPT], judging: "self", name: "Tavonel, claude-opus-5-6 judge", value: 96.0, passed: 144, total: 150, detail: "Reader claude-opus-5-6, effort high; judge the same model; 2026-12-24" },
          { ours: true, labels: [GOLD_PAGE, NOT_HELD_OUT, NO_RECEIPT], judging: "independent", name: "Tavonel, strict gpt-4o judge", value: 88.67, places: 2, passed: 133, total: 150, detail: "Same answers; judge gpt-4o-2024-08-06; 8 of the 11 differences are rounding; 2026-12-24" },
        ],
      },
      {
        label: "Published by others",
        rows: [
          { name: "Mafin 2.5", value: 98.7, passed: 148, total: 150, detail: "Retrieval over full filings; labelled by the developer, whose labels match the benchmark answer on 136 of 150", source: "https://github.com/VectifyAI/Mafin2.5-FinanceBench" },
          { name: "GPT-5-mini", value: 94.0, detail: "Full evidence pages given; model judge with manual review", source: "https://arxiv.org/html/2605.05538" },
          { name: "GPT-4.1", value: 93.3, passed: 140, total: 150, detail: "Evidence pages given; GPT-4o judge; oracle baseline in the MimirRAG paper, Table 5", source: "https://arxiv.org/pdf/2605.25030" },
          { name: "GPT-4-Turbo", value: 85.0, detail: "Evidence pages given; graded by the benchmark's authors", source: "https://arxiv.org/html/2311.11944v1" },
        ],
      },
    ],
    notes: [
      "Evidence-page results measure reading, not finding the page. The reader prompt was written after reviewing errors from an earlier run over the same questions. A gpt-4o-mini judge passed 128 of 150.",
    ],
    attribution: "Source: FinanceBench (Patronus AI), CC BY-NC 4.0.",
  },
  {
    id: "realdoc-bench",
    title: "RealDoc-Bench, field extraction",
    measure: "Share of fields extracted correctly, rule-graded. The two groups cover different populations",
    groups: [
      {
        label: "Tavonel, 50-document sample: 123 questions, 292 fields, run 2026-12-22",
        rows: [
          { ours: true, labels: [NOT_HELD_OUT, NO_RECEIPT], judging: "rules", name: "Tavonel, page image when needed", value: 93.5, passed: 273, total: 292, detail: "Reader claude-sonnet-5-6 on OCR text plus routed page images; rule grader, no model judge; 2026-12-22" },
          { ours: true, labels: [NOT_HELD_OUT, NO_RECEIPT], judging: "rules", name: "Tavonel, page image every time", value: 95.2, passed: 278, total: 292, detail: "Reader claude-sonnet-5-6 on OCR text plus page image; rule grader, no model judge; 2026-12-22" },
        ],
      },
      {
        label: "Published by Extend, the benchmark's author: full set of 1,356 questions, 3,742 fields",
        rows: [
          { name: "Extend Parse 2.0", value: 96.0, detail: "Gemini 3 Flash reader over parser output; rule grader", source: "https://arxiv.org/html/2606.07401v1" },
          { name: "Reducto Agentic", value: 91.4, detail: "Gemini 3 Flash reader over parser output; rule grader", source: "https://github.com/extend-hq/realdoc-bench" },
          { name: "Reducto", value: 88.7, detail: "Gemini 3 Flash reader over parser output; rule grader", source: "https://github.com/extend-hq/realdoc-bench" },
        ],
      },
    ],
    notes: [
      "Our rows are a sample with a different reader, and the image-routing rule was written on the same sample. They are a test of the reading method, not of the shipped product.",
    ],
    attribution: "Source: RealDoc-Bench (Extend), Hugging Face dataset Extend-AI/RealDoc-Bench.",
  },
  {
    id: "forty-questions",
    title: "40 questions on patents and technical documents",
    measure: "Retrieval only: was the answer page in the top ten. No answer was generated or judged",
    groups: [
      {
        label: "Tavonel internal set, local replay",
        rows: [
          { ours: true, labels: [NOT_HELD_OUT, NO_RECEIPT], judging: "retrieval", name: "Tavonel, baseline", value: 97.5, passed: 39, total: 40, detail: "BM25 retrieval, no reader, no judge; 2026-12-23" },
          { ours: true, labels: [NOT_HELD_OUT, NO_RECEIPT], judging: "retrieval", name: "Tavonel, rotated-page OCR", value: 100, passed: 40, total: 40, detail: "Same replay with local OCR that reads sideways pages; no reader, no judge; 2026-12-23" },
        ],
      },
    ],
    notes: [
      "The set is our own, mixing patents and filings, and the rotation fix was built from its one missed question. Production OCR was not shown to reach the same result.",
    ],
  },
  {
    id: "multihop-rag",
    title: "MultiHop-RAG, 200-question sample",
    measure: "Retrieval-augmented generation (RAG): question answering across news articles",
    groups: [
      {
        label: "Tavonel, run 2026-12-24",
        rows: [
          { ours: true, labels: [NOT_HELD_OUT, NO_RECEIPT], judging: "independent", name: "Tavonel, gpt-4o judge", value: 90.5, passed: 181, total: 200, detail: "BM25 and dense retrieval, bge-reranker-v2-m3, claude-opus-5-6 reader, run 2026-12-24; judge gpt-4o-2024-08-06, cross-graded 2026-12-25" },
          { ours: true, labels: [NOT_HELD_OUT, NO_RECEIPT], judging: "rules", name: "Tavonel, rule-graded", value: 90.0, passed: 180, total: 200, detail: "Secondary check of the same answers: rule-based strict match, no model judge; 2026-12-24", secondary: true },
          { ours: true, labels: [NOT_HELD_OUT, NO_RECEIPT], judging: "rules", name: "Tavonel, BM25 top 20", value: 84.5, passed: 169, total: 200, detail: "Same reader, keyword retrieval only; rule-graded" },
          { ours: true, labels: [NOT_HELD_OUT, NO_RECEIPT], judging: "rules", name: "Tavonel, baseline", value: 77.0, passed: 154, total: 200, detail: "BM25 top 10 with claude-sonnet-5-6; rule-graded" },
        ],
      },
      {
        label: "Published by others, different methods and samples",
        rows: [
          { name: "SPA", value: 88.4, detail: "Fine-tuned Llama-3-8B answering without retrieval", source: "https://arxiv.org/html/2603.22213" },
          { name: "EntiGraph", value: 85.4, detail: "Fine-tuned Qwen2.5-7B answering without retrieval", source: "https://arxiv.org/html/2603.22213" },
          { name: "HippoRAG2", value: 70.3, detail: "Retrieval-augmented, Llama-3.1-8B-Instruct reader", source: "https://arxiv.org/html/2502.11371v3" },
        ],
      },
    ],
    notes: [
      "The headline 90.5% and the secondary rule-graded 90.0% are the same answers under two graders. The BM25 top 20 and baseline rows are rule-graded, so read them against 90.0%.",
      "The headline configuration reserves retrieval slots for any news outlet the question names. That rule relies on how this dataset words its questions.",
      "Errors on these 200 questions were reviewed after an earlier run, so no row here is a held-out measurement.",
    ],
    attribution: "Source: MultiHop-RAG (Tang and Yang), ODC-BY. Article text belongs to its publishers.",
  },
  {
    id: "locomo",
    title: "LoCoMo, 1,540 questions",
    measure: "End-to-end question answering over long conversations, model-judged",
    groups: [
      {
        label: "Tavonel, run 2026-12-24",
        rows: [
          { ours: true, labels: [UNSHOWN, NO_RECEIPT], judging: "self", name: "Tavonel, claude-opus-5-6 judge", value: 92.92, places: 2, passed: 1431, total: 1540, detail: "Reader and judge claude-opus-5-6, 20 sessions retrieved; 2026-12-24" },
          { ours: true, labels: [UNSHOWN, NO_RECEIPT], judging: "independent", name: "Tavonel, gpt-4o-mini judge", value: 86.3, places: 2, passed: 1329, total: 1540, detail: "Same answers; judge gpt-4o-mini; 2026-12-24" },
        ],
      },
    ],
    notes: [
      "Twenty sessions is most of a conversation. This is a model judgement, not the benchmark's token-F1 metric, so other published LoCoMo figures are not shown beside it.",
    ],
    attribution: "Source: LoCoMo (Maharana et al., Snap Research), CC BY-NC 4.0.",
  },
];
