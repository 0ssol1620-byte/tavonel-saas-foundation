import type { ArticleBlock } from "@/components/v34/ui/article-layout";
import { ScrollTable } from "@/components/v34/ui/scroll-table";
import { ReadNext } from "@/components/v34/routes/journal/read-next";
import { RESULT_BOARDS } from "@/lib/e2e-results";
import { FINANCE_CASE, financeCheck, millions } from "@/lib/hardest-cases";
import { v34Route } from "@/lib/v34/routes";
import { articleDates } from "../journal/article-dates";
import { EvidenceArticleBody, EvidenceArticlePage, type EvidenceArticle } from "../journal/evidence-article";

/* The two headline rows come from the /benchmarks data, and the worked example from the recorded hard case. */

const ours = RESULT_BOARDS.find((board) => board.id === "financebench")!.groups[0]!.rows;
export const SELF = ours[0]!;
export const STRICT = ours[1]!;
const gap = SELF.passed! - STRICT.passed!;
const math = financeCheck();

export const BLOCKS: readonly ArticleBlock[] = [
  { kind: "p", text: `We graded one set of ${SELF.total} answers twice. Judged by claude-opus-5-6, the model that wrote them, ${SELF.passed} passed (${SELF.value.toFixed(1)}%). Judged by gpt-4o-2024-08-06, ${STRICT.passed} passed (${STRICT.value}%). The answers are identical, and the ${gap} questions between the two scores were all accepted by the first judge and rejected by the second.` },
  { kind: "figure", node: (
    <ScrollTable
      label="One set of answers, two judges"
      caption="FinanceBench, 150 questions, run of December 24, 2026. The gold evidence page was given to the reader."
      columns={["Judge", "Passed", "Score"]}
      rows={[
        ["claude-opus-5-6 (same model as the reader)", `${SELF.passed} / ${SELF.total}`, `${SELF.value.toFixed(1)}%`],
        ["gpt-4o-2024-08-06", `${STRICT.passed} / ${STRICT.total}`, `${STRICT.value}%`],
        ["claude-sonnet-5-6", "140 / 150", "93.3%"],
        ["gpt-4o-mini", "128 / 150", "85.3%"],
      ]}
    />
  ) },
  { kind: "h2", text: "What the number measures" },
  { kind: "p", text: "The reader was handed the page that holds the evidence. These scores measure reading a filing page and doing the arithmetic. They say nothing about finding that page in a full report. The reader prompt was also written after reviewing errors from an earlier run over the same questions, so the set was not held out." },
  { kind: "h2", text: "Eight of the eleven are rounding" },
  { kind: "p", text: `One example is question ${FINANCE_CASE.id.replace("FinanceBench ", "")}, on a 3M 10-K. The page prints gross property, plant and equipment of ${millions(FINANCE_CASE.gross)} and accumulated depreciation of ${millions(FINANCE_CASE.depreciation)}, so the net is ${millions(math.computed)}. We answered $${math.billions} billion. The answer key says ${FINANCE_CASE.gold}. Read the trailing zero as formatting and the key means $${math.oneDecimal} billion, which the answer matches. Read it as a second decimal place and the answer is wrong. The arithmetic cannot settle this, and each judge picks a convention.` },
  { kind: "h2", text: "The other three are about what counts as the answer" },
  { kind: "list", items: [
    "Corning working capital: our headline figure used total current assets and liabilities, $2,278 million. The key uses a narrower operating definition, $831 million, which our answer showed only as a side calculation.",
    "Pfizer spin-offs: we answered yes and named Upjohn, then added that the spin-off had already closed in 2020.",
    "Ulta inventories: we named the new stores the key asks for and listed two more drivers beside them.",
  ] },
  { kind: "p", text: "A lenient judge takes each of these as containing the expected answer. A stricter one can reasonably refuse all three, the Corning one most of all." },
  { kind: "h2", text: "How to read a benchmark score, ours included" },
  { kind: "list", items: [
    "Ask which model judged. A model grading its own answers is the weakest arrangement.",
    "Ask what the reader was given: the right page, or the whole document.",
    "Ask whether the questions were seen while the prompts were written.",
    "Compare two systems only under the same judge and the same evidence.",
  ] },
  { kind: "p", text: "By that standard the two figures above should be quoted together. Neither one is comparable with a published score from another team whose judge, evidence or prompt differs." },
  { kind: "figure", node: (
    <ReadNext label="Read next" links={[
      { href: v34Route("journal-lme-misses").path, label: "The questions we missed on LongMemEval-S" },
      { href: v34Route("journal").path, label: "All field guides" },
    ]} />
  ) },
];

export const ARTICLE: EvidenceArticle = {
  route: "journal-financebench",
  dek: "The same answers, two judges, two scores.",
  coverCaption: "One answer can pass under one judge and fail under another.",
  blocks: BLOCKS,
  sources: [
    { label: "Tavonel result boards", href: "https://tavonel.com/benchmarks", note: "Both scores with their conditions." },
    { label: "FinanceBench (Patronus AI), CC BY-NC 4.0", href: "https://github.com/patronus-ai/financebench", note: "The benchmark, its questions and its answer keys." },
  ],
};

export function Body({ published, modified }: { published: string; modified: string }) {
  return <EvidenceArticleBody article={ARTICLE} published={published} modified={modified} />;
}

export default function Article() {
  return <EvidenceArticlePage article={ARTICLE} {...articleDates(ARTICLE.route)} />;
}
