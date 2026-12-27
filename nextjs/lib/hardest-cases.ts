import type { Route } from "next";

/*
  The three cases shown at /benchmarks/cases.

  Every quoted output and verdict below is copied from a recorded run; none is written for the page.
  None of the three is a run of the hosted product, and each case says what was run instead. Do not
  relabel one as a product trace. q-a06 stays open until a run through retrieval and routing answers
  it: the 2026-12-25 page-image read was handed page 29 directly.
*/

export const HARDEST_CASES_PATH = "/benchmarks/cases" as Route;

export const PATENT_CASE = {
  id: "40Q q-a06",
  source: "Scanned US patent 5,456,789, drawing sheet 1 of 6 (page 29 of the scan set)",
  headline: "Which number is missing from the text?",
  question:
    "In FIG. 1, what reference numerals label the pair of rolls at the top gripping the board, and the pair of rolls at the very bottom?",
  /** One OCR model reading of page 29, whole markdown output. */
  ocrOutput: ["U.S. Patent", "Oct. 10, 1995", "Sheet 1 of 6", "5,456,789", "![img-0.jpeg](img-0.jpeg)", "FIG. 1"].join("\n"),
  numerals: ["20", "22", "46", "48"],
  answerKey: "The top pair is 20 and 22; the bottom pair is 46 and 48.",
  status: "Direct page read only: not yet answered through search and routing",
  vision:
    "A direct model test, not a Tavonel product run: we gave Claude Sonnet 5.6 the image of page 29 ourselves, and it matched the answer key in 3 of 3 runs on 2026-12-25.",
  routing:
    "Routing is not shown to send that page. In a keyword-search stand-in it ranked third, and the page-image reader, which is off by default, takes two.",
  /* The home page's wording of the same facts as `vision` and `routing` above; keep the four in step. */
  homeOcr: "A text OCR reading returned only the page header and “FIG. 1”. The drawing stayed a picture, so 20, 22, 46 and 48 never became text.",
  homeRotation: "Scanned sideways (90°): shown upright here, and read as scanned in our separate model test, with no manual turning.",
  homeKeyNote: "Worked benchmark example: this is the benchmark’s published answer for the sheet, so you can check it against the drawing.",
  homeVision: "In a separate test outside Tavonel, Claude Sonnet 5.6 read this page image directly and matched it in 3 of 3 runs on 2026-12-25.",
  homeRouting: "Finding this page automatically is still open. A keyword-search stand-in ranked it third, and the page-image reader, off by default, takes two.",
  run: "One OCR reading of the scanned page, and a separate direct model test on the page image. No run through the Tavonel product or its document search.",
} as const;

export const FINANCE_CASE = {
  id: "FinanceBench financebench_id_04672",
  dataset: "FinanceBench",
  source: "3M 10-K for FY2018, consolidated balance sheet, page 58",
  headline: "Is $8.738 billion the right figure?",
  question:
    "Assume that you are a public equities analyst. Answer the following question by primarily using information that is shown in the balance sheet: what is the year end FY2018 net PPNE for 3M? Answer in USD billions.",
  gold: "$8.70",
  /** USD millions, as printed on the page. */
  gross: 24_873,
  depreciation: 16_135,
  net: 8_738,
  answer: "Final answer: $8.738 billion (approximately $8.74 billion)",
  verdicts: [
    { judge: "Claude Opus 5.6 (same model that answered)", verdict: "correct" },
    { judge: "Claude Sonnet 5.6", verdict: "incorrect" },
    { judge: "GPT-4o (2024-08-06)", verdict: "incorrect" },
    { judge: "GPT-4o mini", verdict: "incorrect" },
  ],
} as const;

export const MEMORY_CASE = {
  id: "LongMemEval-S 031748ae",
  dataset: "LongMemEval-S",
  source: "Chat history spread over separate sessions",
  headline: "How many engineers did they lead?",
  question:
    "How many engineers do I lead when I just started my new role as Senior Software Engineer? How many engineers do I lead now?",
  turns: [
    { date: "2023-05-11", quote: "we'll be a group of 5 engineers and a manager.", note: "A head count for an outing" },
    { date: "2023-05-11", quote: "I lead a team of 4 engineers in my new role as Senior Software Engineer.", note: "At the start" },
    { date: "2023-10-24", quote: "I now lead a team of five engineers", note: "The update" },
  ],
  answer:
    "You led 4 engineers when you started your new role as Senior Software Engineer (per your May 11, 2023 session), and you now lead 5 (per your October 24, 2023 session).",
  abstention: {
    id: "031748ae_abs",
    question: "How many engineers do I lead when I just started my new role as Software Engineer Manager?",
    answer:
      "No information available. The excerpts only mention your role as Senior Software Engineer (leading 4 engineers when it was new, later 5), not a Software Engineer Manager role.",
  },
} as const;

/** 8738 -> "$8,738M" */
export const millions = (value: number) => `$${value.toLocaleString("en-US")}M`;

/** The page's arithmetic, derived from the three printed lines so the copy cannot drift from them. */
export function financeCheck() {
  const { gross, depreciation, net, gold } = FINANCE_CASE;
  const goldMillions = Math.round(Number(gold.slice(1)) * 1000);
  const billions = net / 1000;
  return {
    computed: gross - depreciation,
    billions: billions.toFixed(3),
    oneDecimal: billions.toFixed(1),
    twoDecimals: billions.toFixed(2),
    gapMillions: net - goldMillions,
    gapPercent: (((net - goldMillions) / goldMillions) * 100).toFixed(1),
  };
}
