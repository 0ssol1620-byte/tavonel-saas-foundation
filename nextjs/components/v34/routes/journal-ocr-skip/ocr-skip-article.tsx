import type { ArticleBlock } from "@/components/v34/ui/article-layout";
import { ScrollTable } from "@/components/v34/ui/scroll-table";
import { ReadNext } from "@/components/v34/routes/journal/read-next";
import { v34Route } from "@/lib/v34/routes";
import { articleDates } from "../journal/article-dates";
import { EvidenceArticleBody, EvidenceArticlePage, type EvidenceArticle } from "../journal/evidence-article";

/*
  Figures come from the 73-page validation of 2026-12-25, with the three rules applied to the stored
  per-page results. The thresholds are the ones in the worker (jev-ocr-skip.ts); the article test
  reads that file, so a changed threshold fails here.
*/

export const RULE = { minNativeChars: 50, imageCoveragePercent: 5, garbledPercent: 2 } as const;

export const BLOCKS: readonly ArticleBlock[] = [
  { kind: "p", text: "Many PDF pages already carry their text. Sending such a page to OCR costs money and time and can introduce reading errors. Skipping OCR on the wrong page loses content silently. We wrote a small routing rule, tested it on a small sample, and are leaving it switched off for now." },
  { kind: "h2", text: "The rule" },
  { kind: "p", text: "A page goes to OCR when any of these three signals fires:" },
  { kind: "list", items: [
    `Fewer than ${RULE.minNativeChars} characters of native text.`,
    `Images cover ${RULE.imageCoveragePercent}% of the page or more.`,
    `Garbled characters make up ${RULE.garbledPercent}% or more of the text.`,
  ] },
  { kind: "p", text: "The code adds caution around those three. A page with a missing metric, a non-link annotation or a text layer that disagrees with itself also goes to OCR, and a missing or mismatched layer file sends the whole document." },
  { kind: "h2", text: "What the validation found" },
  { kind: "figure", node: (
    <ScrollTable
      label="The three signals applied to the validation sample"
      caption="73 pages read with mistral-ocr-4-1, compared with the native text of the same pages, December 25, 2026."
      columns={["Measure", "Result"]}
      rows={[
        ["Pages in the sample", "73"],
        ["Pages the rule would keep away from OCR", "45"],
        ["Numbers OCR read that the native text lacked, on those pages", "7, on 3 pages"],
        ["The same count against position-sorted native text", "15, on 4 pages"],
        ["OCR cost of the validation", "$0.292"],
      ]}
    />
  ) },
  { kind: "p", text: "So the rule did not come out lossless. Some of the missing numbers may be labels inside figures that OCR read and the text layer never held, and we have not inspected those pages by eye. Until someone does, we treat them as losses." },
  { kind: "h2", text: "What a sample this small can and cannot say" },
  { kind: "list", items: [
    "The pages were picked to cover difficult kinds of page, so the share that skips OCR here is no forecast for your documents.",
    "They come from a handful of public document sets, mostly financial filings and benchmark documents.",
    "The reference is another machine reading, not a human transcription.",
    "The validation measured text with PyMuPDF, and the production path uses PDFium.",
    "Labels drawn as vector paths trigger none of the three signals.",
    "Pages served from the text layer lose markdown table structure, and the effect on retrieval is unmeasured.",
    "No live request has exercised the partial-page path.",
  ] },
  { kind: "h2", text: "Where it stands" },
  { kind: "p", text: "The code is merged and off by default. Turning it on waits for the missed pages to be inspected and for a shadow run on live traffic that records, page by page, what the rule would have done. The per-page validation results are internal and are not published, which means you cannot re-derive the table above from this page." },
  { kind: "figure", node: (
    <ReadNext label="Read next" links={[
      { href: v34Route("methods").path, label: "How a document is compiled" },
      { href: v34Route("journal").path, label: "All field guides" },
    ]} />
  ) },
];

export const ARTICLE: EvidenceArticle = {
  route: "journal-ocr-skip",
  dek: "Three signals decide whether a page needs OCR. The sample that tests them is small.",
  coverCaption: "A page is read from its text layer only when no signal fires.",
  blocks: BLOCKS,
  sources: [
    { label: "Mistral OCR documentation", href: "https://docs.mistral.ai/capabilities/document_ai/basic_ocr", note: "The OCR reader used in the validation." },
  ],
};

export function Body({ published, modified }: { published: string; modified: string }) {
  return <EvidenceArticleBody article={ARTICLE} published={published} modified={modified} />;
}

export default function Article() {
  return <EvidenceArticlePage article={ARTICLE} {...articleDates(ARTICLE.route)} />;
}
