import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BENCHMARKS } from "./compare-benchmarks";
import { RESULT_BOARDS } from "./e2e-results";
import { MEMORY_CHART } from "./v34/home-benchmarks";
import { E2eResults } from "../app/benchmarks/e2e-results";

const html = renderToStaticMarkup(createElement(E2eResults));
const rows = RESULT_BOARDS.flatMap((board) => board.groups.flatMap((group) => group.rows));
const ours = rows.filter((row) => row.ours);
const theirs = rows.filter((row) => !row.ours);
const board = (id: string) => RESULT_BOARDS.find((entry) => entry.id === id)!;
const row = (id: string, name: string) => board(id).groups.flatMap((group) => group.rows).find((entry) => entry.name === name)!;

describe("result boards", () => {
  it("derives every printed count from its percentage", () => {
    for (const entry of rows) {
      if (entry.passed === undefined || entry.total === undefined) continue;
      const exact = (entry.passed / entry.total) * 100;
      expect(Math.abs(exact - entry.value), `${entry.name} ${entry.passed}/${entry.total}`).toBeLessThan(0.051);
    }
  });

  it("gives each of our rows a count and each other row an https source", () => {
    for (const entry of ours) {
      expect(entry.passed, entry.name).toBeDefined();
      expect(entry.total, entry.name).toBeDefined();
    }
    for (const entry of theirs) {
      expect(entry.source, entry.name).toMatch(/^https:\/\//);
      expect(html).toContain(`href="${entry.source}"`);
    }
  });

  it("states the reader, judge and date on each end-to-end row of ours", () => {
    for (const id of ["longmemeval-s", "financebench", "locomo"]) {
      for (const entry of board(id).groups.flatMap((group) => group.rows).filter((item) => item.ours)) {
        expect(entry.detail, entry.name).toMatch(/judge/);
        expect(entry.detail, entry.name).toContain("2026-12-24");
      }
    }
  });

  it("charts the gpt-4o score only, with the gpt-4o-mini grading as a sentence", () => {
    const visible = html.replace(/<!-- -->|<[^>]*>/g, "");
    const memory = visible.slice(0, visible.indexOf("FinanceBench"));
    expect(memory).not.toContain("Tavonel, gpt-4o-mini judge");
    expect(visible).toContain("gpt-4o-mini passed 490/500 (98.00%)");
  });

  it("attributes RealDoc-Bench figures to the system that produced them", () => {
    expect(row("realdoc-bench", "Extend Parse 2.0").value).toBe(96.0);
    expect(row("realdoc-bench", "Reducto Agentic").value).toBe(91.4);
    expect(row("realdoc-bench", "Reducto").value).toBe(88.7);
  });

  it("prints one Supermemory figure and source on home, /benchmarks and /compare", () => {
    const home = MEMORY_CHART.rows.find((entry) => entry.name === "Supermemory")!;
    const compare = BENCHMARKS.find((entry) => entry.id === "longmemeval")!.published.find((entry) => entry.system === "Supermemory")!;
    const benchmarks = row("longmemeval-s", "Supermemory");
    expect([home.value, benchmarks.value, compare.score]).toEqual([94.0, 94.0, 94.0]);
    expect([benchmarks.source, compare.source]).toEqual([home.source, home.source]);
  });

  it("cites the GPT-4.1 oracle-page figure to the table that prints it", () => {
    const entry = row("financebench", "GPT-4.1");
    expect([entry.value, entry.passed, entry.total]).toEqual([93.3, 140, 150]);
    expect(entry.detail).toContain("Table 5");
    expect(entry.source).toBe("https://arxiv.org/pdf/2605.25030");
  });

  it("labels every row of ours with held-out status and receipt availability", () => {
    for (const entry of ours) expect(entry.labels?.join(" "), entry.name).toMatch(/held-out.*(receipt|misses)/);
    for (const entry of board("financebench").groups[0]!.rows) expect(entry.labels).toContain("Gold evidence page given");
  });

  it("calls the 40-question figures retrieval and nothing else", () => {
    expect(board("forty-questions").measure).toContain("Retrieval only");
  });

  it("credits the non-commercial and share licences", () => {
    for (const licence of ["CC BY-NC 4.0", "ODC-BY", "MIT License"]) expect(html).toContain(licence);
  });

  it("draws each bar from zero at its own value and claims no rank", () => {
    for (const entry of rows.filter((item) => !item.secondary)) expect(html).toContain(`width:${entry.value}%`);
    const lower = html.toLowerCase();
    for (const claim of ["#1", "accuracy", "state-of-the-art", "sota", "beats", "outperform"]) {
      expect(lower, claim).not.toContain(claim);
    }
  });
});
