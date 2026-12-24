import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appleBridge, LME_MISSES_HREF, MEMORY_CHART, PROOF_STRIP } from "./home-benchmarks";

const percent = (passed: number, questions: number) => `${((passed / questions) * 100).toFixed(1)}%`;

describe("home proof figures", () => {
  it("prints each percentage from its own count", () => {
    for (const tile of PROOF_STRIP.tiles) expect(tile.value, tile.id).toBe(percent(tile.passed, tile.questions));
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
});
