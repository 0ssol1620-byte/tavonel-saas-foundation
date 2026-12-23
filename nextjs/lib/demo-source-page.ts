/**
 * The text layer of the one page /demo cites: fp-200-maintenance-manual-revC.pdf, page 1.
 * x and baseline are PDF points from the top-left of the A4 page. lib/signed-product-demo.test.ts
 * reads the PDF and fails if any line, position or size here differs from it.
 */
export const DEMO_SOURCE_PAGE = {
  documentId: "fp200-maintenance-manual",
  width: 595,
  height: 842,
  /** The part of the page that carries text; the rest of the sheet is empty. */
  crop: { x: 52, y: 48, width: 402, height: 188 },
  lines: [
    { x: 66, baseline: 80, size: 13, text: "Scheduled maintenance for feedwater pump FP-200," },
    { x: 66, baseline: 95, size: 13, text: "revision C." },
    { x: 66, baseline: 121, size: 10.5, text: "Perform the full service procedure every 2,000 operating hours. This interval" },
    { x: 66, baseline: 136, size: 10.5, text: "replaces the 1,500 hour interval published in revision B." },
    { x: 66, baseline: 162, size: 10.5, text: "Before replacing the mechanical seal, isolate the unit and fully depressurise" },
    { x: 66, baseline: 177, size: 10.5, text: "the casing. Confirm zero pressure at gauge PG-11 before removing any fastener." },
    { x: 66, baseline: 203, size: 10.5, text: "The pump is rated for continuous duty at 2.4 MPa discharge pressure, and" },
    { x: 66, baseline: 218, size: 10.5, text: "inspection points are listed in table 12.1." },
  ],
} as const;

export type DemoSourcePage = typeof DEMO_SOURCE_PAGE;

/**
 * The cited bbox (thousandths of the page) as an SVG rectangle in page points, padded. The 8pt at
 * the sides keeps the outline clear of the text on a phone, where the drawing is under half size:
 * e2e/overlap-audit.spec.ts wants more than 2 CSS px.
 */
export function markRect(page: DemoSourcePage, [left, top, right, bottom]: readonly [number, number, number, number]) {
  return {
    x: (left * page.width) / 1000 - 8,
    y: (top * page.height) / 1000,
    width: ((right - left) * page.width) / 1000 + 16,
    height: ((bottom - top) * page.height) / 1000 + 3,
  };
}
