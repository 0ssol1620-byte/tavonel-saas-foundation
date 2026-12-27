/*
  Data of the home page's proof trace (one cited figure) and of the patent sheet the hard cases draw.
  Figures come from the files that already record them (appleBridge, lib/hardest-cases.ts); what is typed
  here is the location of each committed image inside its source, checked by lib/v34/proof-stage.test.ts.

  `marks` are [left, top, right, bottom] in the committed image's own pixels: a display aid drawn
  around a figure, not a compiler region. `bbox1000` is the image's crop of the source page.
*/
import { PATENT_CASE } from "@/lib/hardest-cases";
import { appleBridge } from "@/lib/v34/home-benchmarks";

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
} as const;
