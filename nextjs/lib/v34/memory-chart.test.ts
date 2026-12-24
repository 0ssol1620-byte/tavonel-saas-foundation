import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { barWidth, chartedRows, MemoryChart, MemoryChartView, versusOurs, type ChartMode } from "@/components/v34/routes/home/memory-chart";
import { MEMORY_CHART } from "./home-benchmarks";

const rows = chartedRows(MEMORY_CHART);
const row = (id: string) => rows.find((entry) => entry.id === id)!;
const render = (mode: ChartMode) => renderToStaticMarkup(createElement(MemoryChartView, { chart: MEMORY_CHART, mode, onMode: () => {} }));
const text = (html: string) => html.replace(/<[^>]*>/g, "");
const bar = (html: string, id: string) => html.slice(html.indexOf(`data-bar="${id}"`)).split("</li>")[0]!;

describe("memory chart figures", () => {
  it("charts answer misses fewest first, a higher published score above ours, and leaves Hindsight off the bars", () => {
    expect(rows.map((entry) => [entry.id, MEMORY_CHART.questions - entry.passed])).toEqual([
      ["augmem", 10], ["tavonel", 13], ["mem0", 26], ["supermemory", 30], ["zep", 49],
    ]);
  });

  it("derives each percentage from its count", () => {
    for (const entry of rows) expect(entry.value.toFixed(1), entry.id).toBe(((entry.passed / MEMORY_CHART.questions) * 100).toFixed(1));
  });

  it("states competitors against our misses, and never a multiple for a row that misses fewer", () => {
    expect(rows.map((entry) => versusOurs(MEMORY_CHART, entry))).toEqual(["3 fewer", undefined, "2.0×", "2.3×", "3.8×"]);
  });

  it("scales misses from zero, the full axis by the figure and the zoomed axis from its floor", () => {
    expect(barWidth(MEMORY_CHART, "misses", row("zep"))).toBe(100);
    expect(barWidth(MEMORY_CHART, "misses", row("mem0"))).toBeCloseTo((26 / 49) * 100);
    expect(barWidth(MEMORY_CHART, "full", row("tavonel"))).toBe(97.4);
    expect(barWidth(MEMORY_CHART, "zoom", row("tavonel"))).toBeCloseTo(((97.4 - 85) / 15) * 100);
  });
});

describe("memory chart render", () => {
  it("opens on misses without script", () => {
    const html = renderToStaticMarkup(createElement(MemoryChart, { chart: MEMORY_CHART }));
    expect(html).toContain('data-mode="misses"');
    expect(html).toBe(render("misses"));
    expect(text(bar(html, "tavonel"))).toContain("13 misses / 500");
    expect(text(bar(html, "augmem"))).toContain("self-reported · Opus 5.5 reader");
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  });

  it("says the zoomed axis is zoomed, only in the zoomed view", () => {
    const note = "Zoomed axis starts at 85% to show differences";
    expect(text(render("zoom"))).toContain(note);
    for (const mode of ["misses", "full"] as const) expect(text(render(mode))).not.toContain(note);
    expect(text(bar(render("zoom"), "tavonel"))).toContain("97.4%");
  });

  it("keeps Hindsight as a note with both of the vendor's descriptions, in every view", () => {
    for (const mode of Object.keys(MEMORY_CHART.modes) as ChartMode[]) {
      const html = render(mode);
      expect(html).not.toContain('data-bar="hindsight"');
      const note = text(html.slice(html.indexOf('data-note-row="hindsight"')).split("</li>")[0]!);
      expect(note).toContain("retrieval accuracy");
      expect(note).toContain("graded answers");
      expect(note).toContain("94.6%");
    }
  });
});
