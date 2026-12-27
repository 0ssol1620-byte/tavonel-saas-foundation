/*
  Data of the home page's five-tab Proof stage. Figures come from the files that already record
  them (appleBridge, lib/hardest-cases.ts, MEMORY_CHART, the published misses file, MCP_PACKAGE_SPEC); what is
  typed here is the location of each committed image inside its source, checked by
  lib/v34/proof-stage.test.ts.

  `marks` are [left, top, right, bottom] in the committed image's own pixels: a display aid drawn
  around a figure, not a compiler region. `bbox1000` is the image's crop of the source page.
*/
import misses from "@/public/benchmark-data/longmemeval-s-500q-misses.json";
import { MCP_PACKAGE_SPEC } from "@/lib/developer-snippets";
import { FINANCE_CASE, PATENT_CASE, millions } from "@/lib/hardest-cases";
import { appleBridge, LME_MISSES_HREF, MEMORY_CHART } from "@/lib/v34/home-benchmarks";

export type Box = readonly [number, number, number, number];

export interface SourceImage {
  readonly file: string;
  readonly width: number;
  readonly height: number;
  readonly sha256: string;
}

export interface InspectRow {
  readonly term: string;
  readonly value: string;
  /** Raw file names, paths, digests and model ids: folded under "Technical details". */
  readonly technical?: true;
}

export const TABS = [
  { id: "apple", label: "Apple filings", hint: "One figure, two real filings" },
  { id: "patent", label: "Patent drawing", hint: "Numbers inside a picture" },
  { id: "finance", label: "Balance sheet", hint: "Three lines, one subtraction" },
  { id: "memory", label: "500 questions", hint: "Every miss counted" },
  { id: "redline", label: "Contract change", hint: "Illustrative clause" },
] as const;

export type TabId = (typeof TABS)[number]["id"];

const APPLE_BRIDGE = appleBridge();

/** Two public Apple filings, the committed crops of the regions that state one figure. Not a recorded run. */
export const APPLE = {
  title: "One figure, stated in two filings.",
  check: APPLE_BRIDGE.check,
  link: APPLE_BRIDGE.link,
  filings: APPLE_BRIDGE.filings,
  inspect: APPLE_BRIDGE.filings.flatMap((filing): InspectRow[] => [
    { term: filing.name, value: `PDF page ${filing.page}, ${filing.representation}` },
    { term: `${filing.name} file`, value: filing.file, technical: true },
    { term: `${filing.name} SHA-256`, value: filing.sourceSha256.replace("sha256:", ""), technical: true },
    { term: `${filing.name} region (bbox1000)`, value: filing.bbox1000.join(", "), technical: true },
  ]),
} as const;

const PATENT_IMAGE: SourceImage = {
  file: "/proof-stage/us5456789-sheet1.webp",
  width: 1000,
  height: 1420,
  sha256: "f1e01762a515cac46f48948e158141ba01d6470c40cafa0235635567bebc196e",
};

/** Side of the square window around one numeral, in the committed sheet's own pixels. */
const CALLOUT_SIDE = 60;

/** Centres of the four reference numerals in the committed sheet, in PATENT_CASE.numerals order. */
const NUMERAL_CENTRES = [[368, 326], [591, 326], [374, 1248], [589, 1253]] as const;

export const PATENT = {
  image: PATENT_IMAGE,
  surface: {
    world: "us-patent-5456789",
    digest: "030c9879791a1dd0232a4c5ab1ee80b5c9058a9146dcaeb7ecf0fb0f6ffa6e2a",
    source: "US5456789.pdf",
    page: 2,
    bbox1000: [54, 49, 952, 917] as const,
    caption: "US patent 5,456,789 · drawing sheet 1 of 6",
  },
  alt: "US patent 5,456,789, drawing sheet 1 of 6: FIG. 1, printed sideways, with numbered rolls",
  marks: NUMERAL_CENTRES.map(([x, y]): Box => [x - 22, y - 22, x + 22, y + 22]),
  numerals: PATENT_CASE.numerals,
  /** Each numeral magnified: a window of the same committed sheet, placed as a CSS background. */
  callouts: NUMERAL_CENTRES.map(([x, y], i) => ({
    numeral: PATENT_CASE.numerals[i]!,
    style: {
      backgroundImage: `url(${PATENT_IMAGE.file})`,
      backgroundSize: `${(PATENT_IMAGE.width / CALLOUT_SIDE) * 100}% auto`,
      backgroundPosition: `${((x - CALLOUT_SIDE / 2) / (PATENT_IMAGE.width - CALLOUT_SIDE)) * 100}% ${((y - CALLOUT_SIDE / 2) / (PATENT_IMAGE.height - CALLOUT_SIDE)) * 100}%`,
    },
  })),
  ocr: PATENT_CASE.homeOcr,
  rotation: PATENT_CASE.homeRotation,
  badge: "Routing open",
  title: "The numbers are in the drawing.",
  answer: PATENT_CASE.answerKey,
  answerNote: PATENT_CASE.homeKeyNote,
  vision: PATENT_CASE.homeVision,
  routing: PATENT_CASE.homeRouting,
  inspect: [
    { term: "Source", value: "US patent 5,456,789 (public copy from Google Patents), page 2 of 13" },
    { term: "How it was tested", value: "One OCR reading of the scanned page and a separate model test on the page image, both outside the Tavonel product and its document search." },
    { term: "Source file", value: "US5456789.pdf", technical: true },
    { term: "Source file SHA-256", value: "030c9879791a1dd0232a4c5ab1ee80b5c9058a9146dcaeb7ecf0fb0f6ffa6e2a", technical: true },
    { term: "Benchmark location", value: PATENT_CASE.source, technical: true },
    { term: "Region shown (bbox1000)", value: "54, 49, 952, 917", technical: true },
    { term: "Image", value: PATENT_IMAGE.file, technical: true },
    { term: "Image SHA-256", value: PATENT_IMAGE.sha256, technical: true },
  ] satisfies readonly InspectRow[],
} as const;

const FINANCE_CROP: SourceImage = {
  file: "/proof-stage/3m-2018-10k-p058-ppe.webp",
  width: 1218,
  height: 80,
  sha256: "a8ea088fe58502888953b7db998231144ea37ad410faa7c6baea7a6bcdf22a29",
};

const FINANCE_PAGE: SourceImage = {
  file: "/proof-stage/3m-2018-10k-p058.webp",
  width: 1224,
  height: 1160,
  sha256: "826dd86bbb82a2e2f4b9c53192826d4bdeb57354b7963a35ca7da367ec2c86f4",
};

const FINANCE_SOURCE = { world: "3m-2018-10k", digest: "faf10c53fc6f1a8aa346ec3db79145e3ae6fbb3753c8064924e174d0a973934d", source: "3M_2018_10K.pdf", page: 58 } as const;

export const FINANCE = {
  surface: { ...FINANCE_SOURCE, bbox1000: [90, 273, 753, 306] as const, caption: "3M Form 10-K, FY2018 · consolidated balance sheet, page 58" },
  pageSurface: { ...FINANCE_SOURCE, bbox1000: [0, 0, 1000, 732] as const, caption: "The same page, whole table" },
  crop: FINANCE_CROP,
  page: FINANCE_PAGE,
  alt: "3M Form 10-K for FY2018, page 58: property, plant and equipment, accumulated depreciation and the net figure",
  /* Tints, one per row, clear of each other and of the crop's two ruled lines. */
  marks: [[1143, 3, 1215, 24], [1132, 28, 1217, 50], [1154, 55, 1215, 76]] as readonly Box[],
  question: "What is 3M’s net property, plant and equipment for FY2018?",
  title: "Check the subtraction.",
  lines: [
    { label: "Property, plant and equipment", value: millions(FINANCE_CASE.gross) },
    { label: "Less: accumulated depreciation", value: millions(FINANCE_CASE.depreciation) },
    { label: "Net, as printed", value: millions(FINANCE_CASE.net) },
  ],
  equation: `${millions(FINANCE_CASE.gross)} − ${millions(FINANCE_CASE.depreciation)} = ${millions(FINANCE_CASE.net)}`,
  note: `Claude Opus 5.6 was handed this page directly, with no document search and outside the hosted product. It answered ${millions(FINANCE_CASE.net)}. The benchmark’s key says ${FINANCE_CASE.gold} billion, and graders disagree about whether that passes.`,
  inspect: [
    { term: "Source", value: "3M Form 10-K for FY2018 (FinanceBench copy of the SEC filing), page 58 of 160" },
    { term: "Source file", value: "3M_2018_10K.pdf", technical: true },
    { term: "Source file SHA-256", value: "faf10c53fc6f1a8aa346ec3db79145e3ae6fbb3753c8064924e174d0a973934d", technical: true },
    { term: "Region shown (bbox1000)", value: "90, 273, 753, 306", technical: true },
    { term: "Image", value: FINANCE_CROP.file, technical: true },
    { term: "Image SHA-256", value: FINANCE_CROP.sha256, technical: true },
    { term: "Benchmark question", value: FINANCE_CASE.id, technical: true },
  ] satisfies readonly InspectRow[],
} as const;

const SYSTEM_IDS = ["tavonel", "mem0", "supermemory", "zep"] as const;

/** Fewest misses first. */
export const SYSTEMS = SYSTEM_IDS.map((id) => {
  const row = MEMORY_CHART.rows.find((entry) => entry.id === id);
  if (!row || !("passed" in row) || row.passed === undefined) throw new Error(`proof-stage: no charted LongMemEval-S row for ${id}`);
  return { id, name: row.name, passed: row.passed, misses: MEMORY_CHART.questions - row.passed, value: row.value, condition: row.condition };
});

/** The longest bar, so every bar is drawn from zero on one scale. */
export const MOST_MISSES = Math.max(...SYSTEMS.map((system) => system.misses));

const fewer = MEMORY_CHART.rows.flatMap((row) =>
  "passed" in row && row.passed !== undefined && row.passed > SYSTEMS[0]!.passed ? [`${row.name} reports ${MEMORY_CHART.questions - row.passed} misses`] : [],
);

export const MEMORY = {
  title: `${SYSTEMS[0]!.passed} of ${MEMORY_CHART.questions} answered correctly.`,
  score: `LongMemEval-S ${SYSTEMS[0]!.passed}/${MEMORY_CHART.questions} = ${SYSTEMS[0]!.value}%`,
  axis: `Misses out of ${MEMORY_CHART.questions} questions. Shorter is better.`,
  note: `Ours was measured here, with a retrieval setting chosen after an earlier run on these questions; the others are each vendor’s own published figure, with different readers, judges and search depth.${fewer.length ? ` Not drawn: ${fewer.join(", ")} (self-reported).` : ""}`,
  missesHref: LME_MISSES_HREF,
  missesLabel: `Read the ${misses.misses.length} missed questions (data file)`,
  inspect: [
    { term: "Answers written by", value: "Claude Opus 5.6" },
    { term: "Passages searched", value: "Top 10 after reranking" },
    { term: "Answers graded by", value: "OpenAI GPT-4o, as a judge model" },
    /* Our own row's condition is the three rows above; its raw ids are under Technical details. */
    ...SYSTEMS.slice(1).map((system) => ({ term: system.name, value: system.condition })),
    { term: "Results file", value: LME_MISSES_HREF, technical: true },
    { term: "Reader", value: misses.reader, technical: true },
    { term: "Retrieval", value: misses.retrieval, technical: true },
    { term: "Judge", value: misses.judge, technical: true },
    { term: SYSTEMS[0]!.name, value: SYSTEMS[0]!.condition, technical: true },
  ] satisfies readonly InspectRow[],
} as const;

export type Segment = string | { readonly was: string; readonly now: string };

export const REDLINE = {
  title: "See what a revision changed.",
  kind: "Contract",
  heading: "Clause 4.2 · Liability and cure period",
  segments: [
    "Each party’s total liability under this agreement is limited to ",
    { was: "$500K", now: "$1.2M" },
    ". A party may end the agreement if a material breach stays uncured ",
    { was: "14", now: "30" },
    " days after written notice.",
  ] satisfies readonly Segment[],
  cardTitle: "Revision diff, as an MCP Apps card (illustration)",
  command: `npx -y ${MCP_PACKAGE_SPEC}`,
  commandNote: "The local connector returns text. Cards are drawn by hosts that support MCP Apps, over the remote connector, where the operator has enabled them.",
  inspect: [
    { term: "Source", value: "An illustrative clause written for this page. Synthetic data." },
  ] satisfies readonly InspectRow[],
} as const;

export const SOFT_CTA = {
  lead: "Have a document like one of these?",
  primary: "Try it on your own file",
  secondary: "Read the hard cases",
  secondaryHref: "/benchmarks/cases",
} as const;
