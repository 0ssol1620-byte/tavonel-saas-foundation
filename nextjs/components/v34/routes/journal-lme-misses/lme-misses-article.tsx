import type { ArticleBlock } from "@/components/v34/ui/article-layout";
import { AtAGlance, type GlanceCard } from "@/components/v34/ui/at-a-glance";
import { LimitMatrix, type LimitRow } from "@/components/v34/ui/limit-matrix";
import { ReadNext } from "@/components/v34/routes/journal/read-next";
import { v34Route } from "@/lib/v34/routes";
import misses from "@/public/benchmark-data/longmemeval-s-500q-misses.json";
import { articleDates } from "../journal/article-dates";
import { EvidenceArticleBody, EvidenceArticlePage, type EvidenceArticle } from "../journal/evidence-article";

/*
  The questions, expected answers and our answers are read from the published misses file, so the
  page and the download cannot differ. The one sentence per miss below is our reading of the two
  answers side by side; it claims no cause that the file does not show.
*/

export const MISSES_FILE = "/benchmark-data/longmemeval-s-500q-misses.json";

export const MISS_NOTES: Readonly<Record<string, string>> = {
  "7405e8b1": "The answer says yes and gives both discounts, then doubts that the UberEats order was the first one. The expected answer is a plain yes.",
  gpt4_2f56ae70: "Wrong service. The answer compared how long each had been in use and picked Apple TV+ over Disney+.",
  gpt4_15e38248: "Undercount. The answer lists three pieces of furniture where four are expected.",
  "09ba9854_abs": "The question has no answer in the history, and the right move was to say so. The answer estimated a saving from general fare figures instead.",
  gpt4_4929293b: "Wrong event. The answer named a niece's kindergarten graduation where the expected event is a cousin's wedding.",
  a1cc6108: "The answer says your own age is never stated. The expected answer is 11.",
  "2318644b": "The answer says over $270 more per night and the expected answer is $270. A grader could argue either way. The judge said no, so it counts as a miss.",
  "37f165cf": "The answer found no novels finished in January or March and declined. The expected answer is a page total.",
  "370a8ff4": "Arithmetic on dates: the answer counts about 11.5 weeks between the two dates it names, and 15 are expected.",
  "08f4fc43": "The answer says 30 days, which is the number in the expected answer. We think the judge was wrong here. It still counts as a miss, because we do not overrule the judge on our own results.",
  gpt4_e061b84f: "The answer found one of the three sports events and declined to order them.",
  "7024f17c": "The answer reaches 0.5 hours but says the jog falls just before last week, so it hedges on the figure it gives.",
  ba358f49: "The answer says your age is never stated. The expected answer is 33.",
};

const plain = (text: string) => text.replaceAll("**", "");
const passedPercent = ((misses.correct / misses.questions) * 100).toFixed(1);

const missBlocks: ArticleBlock[] = misses.misses.flatMap((miss, index) => {
  const note = MISS_NOTES[miss.id];
  if (!note) throw new Error(`journal: miss ${miss.id} has no note`);
  return [
    { kind: "h3", text: `${index + 1}. ${miss.question}` },
    { kind: "list", items: [
      `Record ${miss.id}, ${miss.type}${miss.abstention ? ", abstention" : ""}`,
      `Expected: ${miss.gold}`,
      `Our answer: ${plain(miss.answer)}`,
    ] },
    { kind: "p", text: note },
  ];
});

const missTypes = [...new Set(misses.misses.map((miss) => miss.type))];

export const GLANCE: readonly GlanceCard[] = [
  { label: "Accepted answers", value: `${misses.correct}/${misses.questions}`, detail: `${passedPercent}% by the official judge.` },
  { label: "Misses printed below", value: String(misses.misses.length), detail: "Each with its question, the expected answer and ours." },
  { label: "Abstention misses", value: String(misses.misses.filter((miss) => miss.abstention).length), detail: "Rejected where the right move was to say the history has no answer." },
  { label: "Question types missed", value: String(missTypes.length), detail: `${missTypes.map((type) => `${type}: ${misses.misses.filter((miss) => miss.type === type).length}`).join(", ")}.` },
];

export const LIMITS: readonly LimitRow[] = [
  { level: "shown", status: "Shown", what: "Every rejected answer", detail: "The question, the expected answer and our answer." },
  { level: "limit", status: "Not traced", what: "Cause of each miss", detail: "Retrieval and reading are not separated." },
  { level: "limit", status: "Not published", what: "Accepted answers", detail: "The download holds the misses only." },
  { level: "limit", status: "Seen before", what: "The question set", detail: "The session setting was chosen after an earlier run over these questions." },
  { level: "limit", status: "Not tested", what: "The hosted product", detail: "This is an offline run of the reading method." },
];

export const BLOCKS: readonly ArticleBlock[] = [
  { kind: "p", text: `LongMemEval-S asks ${misses.questions} questions over long chat histories. In our run of December 24, 2026, the official judge model accepted ${misses.correct} answers, or ${passedPercent}%. This page prints the other ${misses.misses.length}, each with the question, the expected answer and what we answered.` },
  { kind: "figure", node: <AtAGlance cards={GLANCE} /> },
  { kind: "h2", text: "How the run was set up" },
  { kind: "list", items: [
    `Reader: ${misses.reader}`,
    `Retrieval: ${misses.retrieval}, and the reader received those sessions in full`,
    `Judge: ${misses.judge}`,
    "A second judge, gpt-4o-mini, accepted 490 of the same answers. We report the official judge.",
  ] },
  { kind: "p", text: "The setting of ten sessions was chosen after reading an earlier run over these same questions. That makes the score a measurement on a set we had already seen, and you should read it that way. It is also an offline run of the reading method, which is different from a test of the hosted product." },
  { kind: "h2", text: "The misses" },
  ...missBlocks,
  { kind: "h2", text: "What we take from them" },
  { kind: "p", text: "Several answers decline or undercount, several pick the wrong item or compute the wrong figure, and a few turn on how a grader reads a hedge. We have not traced each one back to retrieval or to reading, so this page makes no claim about which of the two failed." },
  { kind: "figure", node: <LimitMatrix label="What this page shows and what it does not" rows={LIMITS} /> },
  { kind: "p", text: "The download below holds the same records as this page. It is a partial record of the run: it contains the misses, and the accepted answers are not published." },
  { kind: "figure", node: (
    <ReadNext label="Read next" links={[
      { href: v34Route("journal-financebench").path, label: "Why the grader changes the score" },
      { href: v34Route("journal").path, label: "All field guides" },
    ]} />
  ) },
];

export const ARTICLE: EvidenceArticle = {
  route: "journal-lme-misses",
  dek: "Every question the judge rejected, with the expected answer and ours.",
  coverCaption: "A score is printed with the questions it missed.",
  blocks: BLOCKS,
  sources: [
    { label: "The misses file (JSON)", href: `https://tavonel.com${MISSES_FILE}`, note: "The records printed on this page." },
    { label: "LongMemEval (Wu et al.), MIT License", href: "https://github.com/xiaowu0162/LongMemEval", note: "The benchmark and its questions." },
  ],
};

export function Body({ published, modified }: { published: string; modified: string }) {
  return <EvidenceArticleBody article={ARTICLE} published={published} modified={modified} />;
}

export default function Article() {
  return <EvidenceArticlePage article={ARTICLE} {...articleDates(ARTICLE.route)} />;
}
