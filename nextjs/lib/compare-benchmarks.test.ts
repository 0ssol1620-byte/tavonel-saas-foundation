import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CompareBody } from "@/components/v34/routes/compare/compare";
import { BENCHMARKS, BENCHMARKS_COPY, missedBars, ourScore } from "./compare-benchmarks";

const html = renderToStaticMarkup(createElement(CompareBody));
const by = (id: string) => BENCHMARKS.find((b) => b.id === id)!;
const published = (id: string) => Object.fromEntries(by(id).published.map((r) => [r.system, r.score]));
const ours = (id: string) => by(id).ours.map((r) => [r.passed, r.total, ourScore(r)]);

describe("/compare benchmark figures", () => {
  it("attributes each RealDoc-Bench figure to the right system", () => {
    expect(published("realdocbench")).toEqual({ "Extend Parse 2.0": 96.0, LlamaParse: 89.2, "LlamaParse (Agentic)": 92.2, Reducto: 88.7, "Reducto (Agentic)": 91.4 });
  });

  it("derives our scores from the counted results", () => {
    expect(ours("realdocbench")).toEqual([[273, 292, 93.5], [278, 292, 95.2]]);
    expect(ours("longmemeval")).toEqual([[487, 500, 97.4], [490, 500, 98.0]]);
    expect(ours("financebench")).toEqual([[144, 150, 96.0], [133, 150, 88.7]]);
    expect(ours("multihop-rag")).toEqual([[181, 200, 90.5]]);
  });

  it("carries the published figures that have a source", () => {
    expect(published("longmemeval")).toEqual({ Augmem: 98.0, Hindsight: 94.6, "Mem0¹": 94.8, Supermemory: 94.0, Zep: 90.2 });
    expect(published("financebench")).toEqual({ "GPT-4-Turbo": 85.0, "GPT-4.1": 93.3, "GPT-5-mini": 94.0, "Mafin 2.5": 98.7 });
    expect(published("multihop-rag")).toEqual({ EntiGraph: 85.4, "HippoRAG 2": 70.3, SPA: 88.4 });
  });

  it("keeps each published count in step with its printed score", () => {
    for (const benchmark of BENCHMARKS) {
      for (const row of benchmark.published) {
        expect(row.passed === undefined, row.system).toBe(row.total === undefined);
        if (row.passed === undefined || row.total === undefined) continue;
        expect(ourScore({ ...row, passed: row.passed, total: row.total, unit: "questions" }), row.system).toBe(row.score);
      }
    }
    expect(by("financebench").published.find((r) => r.system === "GPT-4.1")).toMatchObject({ passed: 140, total: 150, source: "https://arxiv.org/abs/2605.25030" });
  });

  it("counts misses only where a row covers the benchmark's question count", () => {
    const labels = (id: string) => Object.fromEntries(missedBars(by(id)).map((b) => [b.system, b.label]));
    expect(labels("financebench")).toMatchObject({ "Tavonel C-1, gpt-4o judge": "17 of 150 missed", "GPT-4.1": "10 of 150 missed", "GPT-4-Turbo": "15.0% missed" });
    expect(labels("longmemeval")).toMatchObject({ "Tavonel C-1, gpt-4o judge": "13 of 500 missed", "Mem0¹": "26 of 500 missed", Hindsight: "5.4% missed" });
    for (const bar of missedBars(by("realdocbench"))) expect(bar.label, bar.system).toMatch(/^\d+\.\d% missed$/);
  });

  it("draws every bar from zero on its own benchmark's scale, in table order, mint for our rows only", () => {
    for (const benchmark of BENCHMARKS) {
      const bars = missedBars(benchmark);
      expect(bars.map((b) => b.system)).toEqual([...benchmark.ours.filter((r) => !r.secondary), ...benchmark.published].map((r) => r.system));
      expect(bars.filter((b) => b.ours)).toHaveLength(benchmark.ours.filter((r) => !r.secondary).length);
      expect(Math.max(...bars.map((b) => parseFloat(b.width))), benchmark.id).toBe(100);
    }
  });

  it("scores LongMemEval-S on the gpt-4o judge and states the gpt-4o-mini run only as a secondary check", () => {
    expect(by("longmemeval").ours.filter((r) => !r.secondary).map((r) => r.system)).toEqual(["Tavonel C-1, gpt-4o judge"]);
    const visible = html.replace(/<[^>]*>/g, "");
    expect(visible).toContain("Primary score for Tavonel C-1: 97.4% (487 of 500)");
    expect(visible).toContain("gpt-4o-mini passed 490 of 500 (98.0%)");
    expect(visible).not.toContain("Tavonel C-1, gpt-4o-mini judge");
  });

  it("keeps hyphenated ids, dates and C-1 on one line", () => {
    for (const token of ["C-1,", "gpt-4o-2024-08-06,"]) expect(html).toContain(`>${token}</span>`);
  });

  it("explains the two Mem0 figures", () => {
    expect(by("longmemeval").footnote).toMatch(/94\.8%.*93\.4%/);
  });

  it("gives every row a condition, every published row a source, in alphabetical order", () => {
    for (const benchmark of BENCHMARKS) {
      for (const row of [...benchmark.ours, ...benchmark.published]) expect(row.condition, row.system).not.toBe("");
      for (const row of benchmark.published) expect(row.source, row.system).toMatch(/^https:\/\//);
      const names = benchmark.published.map((r) => r.system);
      expect(names, benchmark.id).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    }
  });

  it("renders every benchmark with its caveat and claims no rank", () => {
    expect(html.match(/<table\b/g)).toHaveLength(BENCHMARKS.length);
    expect(html).toContain(BENCHMARKS_COPY.title);
    expect(html.replace(/<[^>]*>/g, "")).toContain("Outlet-slot rule");
    expect(html).toContain(">ODC-BY.</span>");
    expect(html.replace(/<[^>]*>/g, " ")).not.toMatch(/#1\b|number one|state[- ]of[- ]the[- ]art|\bSOTA\b|\bleads?\b|\bR-0[12]\b|OpenGateway/i);
  });
});
