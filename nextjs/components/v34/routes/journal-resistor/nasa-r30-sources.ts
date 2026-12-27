/* The public document this teardown reads, and the two crops cut from it. */

export const PDF_URL = "https://ntrs.nasa.gov/api/citations/19680010155/downloads/19680010155.pdf";
export const NTRS_RECORD_URL = "https://ntrs.nasa.gov/citations/19680010155";

/** The same values the specimen receipts in `lib/specimen-sources.json` record; the test compares them. */
export const DOCUMENT = {
  sha256: "77e6a80db0f9c3e8a6ea23dfafd6a663c4c52f6b39f7b612b55fbd6e28b820f6",
  bytes: 2767773,
  pages: 78,
} as const;

export const SCHEMATIC_PAGE = 39;
export const PARTS_PAGE = 74;
export const CHECKED_ON = "2026-12-27";

/** A highlight drawn over a crop, in percent of the crop, so the image file stays as the page prints it. */
export type Mark = { readonly tone: "answer" | "trap"; readonly left: number; readonly top: number; readonly width: number; readonly height: number };

export type Crop = {
  readonly file: string;
  readonly width: number;
  readonly height: number;
  readonly alt: string;
  readonly heading: string;
  readonly caption: string;
  readonly marks: readonly Mark[];
};

export const SCHEMATIC_CROP: Crop = {
  file: "/journal/nasa-r30/p039-fig26-r30.webp",
  width: 407,
  height: 429,
  heading: "Page 39 · the schematic",
  alt: "Part of Figure 26, a VHF receiver schematic. R30, labelled 51K, runs vertically at the lower right. R29, labelled 100K, runs horizontally just above it, with capacitors C45 and C46 to their left.",
  caption: `Page ${SCHEMATIC_PAGE} of ${DOCUMENT.pages}, Fig. 26. Solid box: R30 = 51K. Dashed box: R29 = 100K, the neighbour.`,
  marks: [
    { tone: "trap", left: 40, top: 20.5, width: 17.5, height: 17 },
    { tone: "answer", left: 55.5, top: 57, width: 19, height: 14.5 },
  ],
};

export const PARTS_CROP: Crop = {
  file: "/journal/nasa-r30/p074-parts-r30.webp",
  width: 1360,
  height: 498,
  heading: "Page 74 · the parts list",
  alt: "Part of the VHF Receiver Parts List. The second row reads Resistor, fixed comp., 51K, 1/4w 5% with symbol R30. A lower row reads 100K, 1/4w 5% with symbols R27, R29.",
  caption: `Page ${PARTS_PAGE} of ${DOCUMENT.pages}, parts list (printed as A-2). Solid box: the R30 row. Dashed box: the row that holds R29.`,
  marks: [
    { tone: "answer", left: 1.5, top: 36.8, width: 94.5, height: 6.2 },
    { tone: "trap", left: 1.5, top: 78.2, width: 94.5, height: 6.2 },
  ],
};
