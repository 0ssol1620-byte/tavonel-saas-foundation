import type { ArticleBlock } from "@/components/v34/ui/article-layout";

/*
  The forensic note on /journal/research: what the judge disagreements and the one null result on
  /benchmarks were made of. The figures live here, beside their run, not in the article file.

  Run files, 2026-12-23 and 2026-12-24: FinanceBench opus-high answers graded by claude-opus-5-6
  and by gpt-4o-2024-08-06; LoCoMo k20 answers graded by claude-opus-5-6 and by gpt-4o-mini;
  GDP.pdf run gdp100q_v1_clean.
*/
export const FORENSIC_BLOCKS: readonly ArticleBlock[] = [
  { kind: "h2", text: "Forensic note: what a second judge changed" },
  { kind: "p", text: "On 2026-12-24 the same saved answers were graded a second time by a different judge model. The differences were then read one by one or by sample, so that a gap between two scores could be traced to the answers that made it." },
  { kind: "h3", text: "FinanceBench: eight of eleven differences are rounding" },
  { kind: "p", text: "Of 150 answers, the claude-opus-5-6 judge passed 144 and the gpt-4o-2024-08-06 judge passed 133. All eleven differences run in that direction. In eight, the answer carries the filing's unrounded figure or a finer one than the reference, for example $8,738 million against a reference of $8.70 billion, or about 36.5% against 36%. The other three are differences of substance: a working-capital total that contradicts the reference, and two conclusions worded differently enough that a judge can reasonably refuse them." },
  { kind: "h3", text: "LoCoMo: long answers and a stricter reader of them" },
  { kind: "p", text: "Of 1,540 answers, the claude-opus-5-6 judge passed 1,431 and the gpt-4o-mini judge passed 1,329. 117 answers passed only the first judge and 15 passed only the second. The 117 are longer than average. Ten were sampled and read as false negatives of the stricter judge: the reference answer sits inside a longer explanation. A sample of ten does not settle the remaining ones, so both scores stay published." },
  { kind: "h3", text: "GDP.pdf: the added packet gave no gain" },
  { kind: "p", text: "The evaluation compared the PDF alone with the PDF plus a compiled context packet, version 1. Over 98 paired tasks of the 100, the criteria pass rate was 88.9% for the PDF alone and 88.7% with the packet. Tasks passing every criterion were 42 and 38. The difference is too small to read as harm, and it is no evidence of benefit. Reader and judge were claude-opus-5-6, run once on 2026-12-23." },
];
