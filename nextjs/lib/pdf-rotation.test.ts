import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import sitemap from "@/app/sitemap";
import Page from "@/app/tools/pdf-rotation-checker/page";
import { buildReport, failureMessage, inspectPage, inspectPdf, isFlagged } from "./pdf-rotation";
import { PUBLIC_MARKETING_PATHS } from "./marketing-analytics";

const PATH = "/tools/pdf-rotation-checker";
const read = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8");

/** A real PDF with one page per entry, each entry being the page dictionary's own keys. */
function pdf(pages: readonly string[], tree = ""): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${i + 3} 0 R`).join(" ")}] ${tree} >>`,
    ...pages.map((keys) => `<< /Type /Page /Parent 2 0 R ${keys} >>`),
  ];
  let body = "%PDF-1.7\n";
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

describe("inspectPage", () => {
  const portrait = [0, 0, 612, 792];

  it.each([
    [0, "portrait", false],
    [90, "landscape", true],
    [180, "portrait", true],
    [270, "landscape", true],
    [-90, "landscape", true],
    [360, "portrait", false],
  ] as const)("reads /Rotate %i on a portrait box", (rotate, orientation, rotated) => {
    expect(inspectPage(1, { rotate, view: portrait })).toMatchObject({ orientation, rotated });
  });

  it("shows a rotated landscape box as portrait, and still flags it", () => {
    const page = inspectPage(1, { rotate: 90, view: [0, 0, 792, 612] });
    expect(page).toMatchObject({ orientation: "portrait", boxWidthPt: 792, displayWidthPt: 612 });
    expect(isFlagged(page)).toBe(true);
  });

  it("measures an offset box by its sides, in points", () => {
    expect(inspectPage(1, { rotate: 0, view: [100, 100, 400, 300], userUnit: 2 })).toMatchObject({ boxWidthPt: 600, boxHeightPt: 400 });
  });

  it("calls a box square within half a point", () => {
    expect(inspectPage(1, { rotate: 0, view: [0, 0, 500.4, 500] }).orientation).toBe("square");
  });
});

describe("inspectPdf", () => {
  it("reads rotation, inherited rotation and the crop box from real PDF bytes", async () => {
    const report = await inspectPdf(
      pdfjs,
      pdf(
        [
          "/MediaBox [0 0 612 792] /Rotate 0",
          "/MediaBox [0 0 612 792]",
          "/MediaBox [0 0 1224 792] /Rotate 0",
          "/MediaBox [0 0 612 792] /CropBox [0 0 612 400] /Rotate 0",
        ],
        "/Rotate 90",
      ),
    );
    expect(report.pages.map((page) => [page.page, page.rotate, page.orientation])).toEqual([
      [1, 0, "portrait"],
      [2, 90, "landscape"],
      [3, 0, "landscape"],
      [4, 0, "landscape"],
    ]);
    expect(report).toMatchObject({ totalPages: 4, rotatedPages: 1, landscapePages: 3, flaggedPages: 3 });
  });

  it("rejects bytes that are not a PDF with a plain message", async () => {
    const error = await inspectPdf(pdfjs, new TextEncoder().encode("not a pdf")).catch((caught: unknown) => caught);
    expect(failureMessage(error)).toBe("This file could not be read as a PDF.");
  });
});

describe("report", () => {
  it("holds geometry and counts only", () => {
    const report = buildReport([inspectPage(1, { rotate: 90, view: [0, 0, 612, 792] })]);
    expect(Object.keys(report)).toEqual(["tool", "totalPages", "rotatedPages", "landscapePages", "flaggedPages", "limits", "pages"]);
    expect(Object.keys(report.pages[0]!)).toEqual(["page", "rotate", "boxWidthPt", "boxHeightPt", "displayWidthPt", "displayHeightPt", "orientation", "rotated"]);
  });
});

describe(PATH, () => {
  it("states that the file stays on the device and offers one sign-up link in the page body", () => {
    const html = renderToStaticMarkup(createElement(Page));
    const main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
    expect(main).toContain("Runs locally in your browser. Your PDF never leaves your device.");
    expect(main).toContain("Need citations that survive rotated drawings?");
    expect(main).toContain("Try Tavonel free — 50 pages");
    expect(main.match(/href="\/login\?start=free"/g)).toHaveLength(1);
    expect(main).toContain('data-clarity-mask="true"');
  });

  it("has no way to send the file anywhere", () => {
    for (const file of ["lib/pdf-rotation.ts", "components/tools/pdf-rotation-checker.tsx"]) {
      expect(read(file), file).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket|FormData|\/api\//);
    }
  });

  it("is listed for crawlers, readers and runs no analytics", () => {
    expect(sitemap().map((entry) => new URL(entry.url).pathname)).toContain(PATH);
    for (const file of ["public/llms.txt", "public/llms-full.txt"]) expect(read(file)).toContain(`](https://tavonel.com${PATH})`);
    expect(PUBLIC_MARKETING_PATHS).not.toContain(PATH);
  });
});
