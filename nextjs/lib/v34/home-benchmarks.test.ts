import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RESULT_BOARDS } from "../e2e-results";
import { appleBridge, LME_MISSES_HREF, MEMORY_CHART, PROOF_STRIP } from "./home-benchmarks";

const percent = (passed: number, questions: number) => `${((passed / questions) * 100).toFixed(1)}%`;

describe("home proof figures", () => {
  it("prints each percentage from its own count", () => {
    for (const tile of PROOF_STRIP.tiles) expect(tile.value, tile.id).toBe(percent(tile.passed, tile.questions));
  });

  it("takes the MultiHop-RAG and RealDoc-Bench counts from the /benchmarks runs, with their caveats", () => {
    const counted = (board: string) =>
      RESULT_BOARDS.find((entry) => entry.id === board)!.groups.flatMap((group) => group.rows).filter((row) => row.ours).map((row) => `${row.passed}/${row.total}`);
    const tile = (id: string) => PROOF_STRIP.tiles.find((entry) => entry.id === id)!;
    const multihop = tile("multihop");
    expect(counted("multihop-rag")[0]).toBe(`${multihop.passed}/${multihop.questions}`);
    expect(counted("multihop-rag")).toContain("180/200");
    expect(multihop.detail).toContain("180/200");
    expect(multihop.detail).toMatch(/gpt-4o.*not held-out/);
    const images = tile("page-images");
    expect(counted("realdoc-bench")).toContain(`${images.passed}/${images.questions}`);
    expect(images.detail).toMatch(/sample.*Not held-out.*not of the shipped product/);
  });

  it("publishes as many misses as the memory count leaves out", () => {
    const file = JSON.parse(readFileSync(join(process.cwd(), "public", LME_MISSES_HREF), "utf8"));
    const tile = PROOF_STRIP.tiles[0]!;
    expect([file.correct, file.questions]).toEqual([tile.passed, tile.questions]);
    expect(file.misses).toHaveLength(tile.questions - tile.passed);
  });

  it("colours one row as ours, orders by figure and links every other figure to its publisher", () => {
    const rows = MEMORY_CHART.rows;
    expect(rows.filter((row) => "ours" in row).map((row) => row.id)).toEqual(["tavonel"]);
    expect(rows.map((row) => row.value)).toEqual(rows.map((row) => row.value).sort((a, b) => b - a));
    for (const row of rows) if (!("ours" in row)) expect("source" in row && row.source, row.id).toMatch(/^https:\/\//);
  });
});

describe("the Apple evidence bridge", () => {
  // Parses two multi-megabyte input files.
  it("cites regions the compiler recorded, with a committed crop for each", { timeout: 120_000 }, () => {
    const recorded = new Set<string>();
    const walk = (value: unknown): void => {
      if (!value || typeof value !== "object") return;
      const region = value as { pageNumber1?: number; bbox1000?: number[] };
      if (region.pageNumber1 && region.bbox1000) recorded.add(`${region.pageNumber1}:${region.bbox1000.join(",")}`);
      Object.values(value).forEach(walk);
    };
    for (const name of ["w0", "w2"]) walk(JSON.parse(readFileSync(join(process.cwd(), "lib", `explore-sample.${name}.inputs.json`), "utf8")));
    for (const filing of appleBridge().filings) {
      expect([...recorded], filing.id).toContain(`${filing.page}:${filing.bbox1000.join(",")}`);
      expect(filing.crop.bbox1000).toEqual(filing.bbox1000);
      expect(filing.href).toContain(`#page=${filing.page}`);
    }
  });

  it("marks the figure where the committed PDF's text layer puts it", { timeout: 120_000 }, async () => {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const needles = { "10-k": "416,161", proxy: "$416.2 billion" } as const;
    for (const filing of appleBridge().filings) {
      const data = new Uint8Array(readFileSync(join(process.cwd(), "public", "explore-sample", filing.file)));
      const page = await (await pdfjs.getDocument({ data, useSystemFonts: false }).promise).getPage(filing.page);
      // The geometry of scripts/render-source-pages.mjs: a 1400px page, crops cut from twice that.
      const viewport = page.getViewport({ scale: (1400 / page.getViewport({ scale: 1 }).width) * 2 });
      const [left, top] = [(filing.bbox1000[0] / 1000) * viewport.width, (filing.bbox1000[1] / 1000) * viewport.height];
      const needle = needles[filing.id];
      // The first line of the region that states the figure.
      const item = (await page.getTextContent()).items.find((entry) => {
        if (!("str" in entry) || !entry.str.includes(needle)) return false;
        const y = viewport.convertToViewportPoint(entry.transform[4], entry.transform[5])[1]! - top;
        return y > 0 && y <= filing.crop.height;
      });
      if (!item || !("str" in item)) throw new Error(`${filing.id}: figure not in the region`);
      const [x, baseline] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]) as [number, number];
      const width = item.width * viewport.scale;
      // Proportional by character: exact when the item is the figure alone, within a few characters inside a justified line.
      const start = x - left + (item.str.indexOf(needle) / item.str.length) * width;
      const end = start + (needle.length / item.str.length) * width;
      const [x0, y0, x1, y1] = filing.markPx;
      const slack = item.str === needle ? 0 : 60;
      expect(start, filing.id).toBeGreaterThanOrEqual(x0 - slack);
      expect(end, filing.id).toBeLessThanOrEqual(x1 + slack);
      expect(baseline - top, filing.id).toBeGreaterThan(y0);
      expect(baseline - top, filing.id).toBeLessThanOrEqual(y1);
      expect(x1).toBeLessThanOrEqual(filing.crop.width);
      expect(y1).toBeLessThanOrEqual(filing.crop.height);
    }
  });
});
