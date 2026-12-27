/**
 * /tools/pdf-rotation-checker: what a PDF declares about each page's rotation and box. Runs in the browser.
 *
 * Only `/Rotate` and the page box are read. A scan stored sideways inside an upright page declares neither,
 * so this cannot see it, and the page says so.
 */
import type * as PdfJs from "pdfjs-dist";

export type PageGeometry = {
  /** `/Rotate` in degrees, as inherited from the page tree. */
  readonly rotate: number;
  /** The effective page box `[x0, y0, x1, y1]` (CropBox within MediaBox), before rotation. */
  readonly view: readonly number[];
  /** Points per box unit (`/UserUnit`). */
  readonly userUnit?: number;
};

export type PageFinding = {
  readonly page: number;
  readonly rotate: number;
  readonly boxWidthPt: number;
  readonly boxHeightPt: number;
  readonly displayWidthPt: number;
  readonly displayHeightPt: number;
  readonly orientation: "portrait" | "landscape" | "square";
  readonly rotated: boolean;
};

export type RotationReport = {
  readonly tool: "tavonel.com/tools/pdf-rotation-checker";
  readonly totalPages: number;
  readonly rotatedPages: number;
  readonly landscapePages: number;
  /** Pages that are rotated, landscape or both. */
  readonly flaggedPages: number;
  readonly limits: string;
  readonly pages: readonly PageFinding[];
};

export const REPORT_LIMITS =
  "Reads /Rotate and the page box only. Content drawn or scanned sideways on an upright page is not detected.";

const hundredths = (value: number) => Math.round(value * 100) / 100;

export function inspectPage(page: number, geometry: PageGeometry): PageFinding {
  const rotate = ((geometry.rotate % 360) + 360) % 360;
  const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = geometry.view;
  const unit = geometry.userUnit || 1;
  const boxWidthPt = hundredths(Math.abs(x1 - x0) * unit);
  const boxHeightPt = hundredths(Math.abs(y1 - y0) * unit);
  const turned = rotate === 90 || rotate === 270;
  const displayWidthPt = turned ? boxHeightPt : boxWidthPt;
  const displayHeightPt = turned ? boxWidthPt : boxHeightPt;
  // Half a point of slack: a box rounded by its producer is still square.
  const difference = displayWidthPt - displayHeightPt;
  const orientation = Math.abs(difference) <= 0.5 ? "square" : difference > 0 ? "landscape" : "portrait";
  return { page, rotate, boxWidthPt, boxHeightPt, displayWidthPt, displayHeightPt, orientation, rotated: rotate !== 0 };
}

export const isFlagged = (page: PageFinding) => page.rotated || page.orientation === "landscape";

/** The report carries page geometry only: no file name, text, author or other document metadata. */
export function buildReport(pages: readonly PageFinding[]): RotationReport {
  return {
    tool: "tavonel.com/tools/pdf-rotation-checker",
    totalPages: pages.length,
    rotatedPages: pages.filter((page) => page.rotated).length,
    landscapePages: pages.filter((page) => page.orientation === "landscape").length,
    flaggedPages: pages.filter(isFlagged).length,
    limits: REPORT_LIMITS,
    pages,
  };
}

/** Opens the bytes with PDF.js and reads every page's geometry. No page is rendered and no text is extracted. */
export async function inspectPdf(
  pdfjs: Pick<typeof PdfJs, "getDocument">,
  data: Uint8Array,
  onProgress?: (done: number, total: number) => void,
): Promise<RotationReport> {
  const task = pdfjs.getDocument({ data, enableXfa: false });
  try {
    const document = await task.promise;
    const pages: PageFinding[] = [];
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      pages.push(inspectPage(number, page));
      page.cleanup();
      onProgress?.(number, document.numPages);
    }
    return buildReport(pages);
  } finally {
    await task.destroy();
  }
}

export function failureMessage(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "PasswordException") return "This PDF is password protected. Remove the password, then check it again.";
  if (name === "InvalidPDFException") return "This file could not be read as a PDF.";
  return "The check did not finish. The file may be damaged, or this browser may be too old for the PDF reader.";
}
