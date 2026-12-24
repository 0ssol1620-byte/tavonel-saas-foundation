import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CompareBody } from "@/components/v34/routes/compare/compare";
import { BENCHMARKS, BENCHMARKS_COPY, ourScore } from "./compare-benchmarks";

const html = renderToStaticMarkup(createElement(CompareBody));
const by = (id: string) => BENCHMARKS.find((b) => b.id === id)!;
const published = (id: string) => Object.fromEntries(by(id).published.map((r) => [r.system, r.score]));
const ours = (id: string) => by(id).ours.map((r) => [r.passed, r.total, ourScore(r)]);

describe("/compare benchmark figures", () => {
  it("attributes each RealDoc-Bench figure to the right system", () => {
    expect(published("realdocbench")).toEqual({ "Extend Parse 2.0": 96.0, Reducto: 88.7, "Reducto (Agentic)": 91.4 });
  });

  it("derives our scores from the counted results", () => {
    expect(ours("realdocbench")).toEqual([[273, 292, 93.5], [278, 292, 95.2]]);
    expect(ours("longmemeval")).toEqual([[487, 500, 97.4], [490, 500, 98.0]]);
    expect(ours("financebench")).toEqual([[144, 150, 96.0], [133, 150, 88.7]]);
    expect(ours("multihop-rag")).toEqual([[180, 200, 90.0]]);
  });

  it("carries the published figures that have a source", () => {
    expect(published("longmemeval")).toEqual({ Augmem: 98.0, Hindsight: 94.6, Mem0: 94.8, Supermemory: 97.0, Zep: 90.2 });
    expect(published("financebench")).toEqual({ "GPT-4-Turbo": 85.0, "GPT-5-mini": 94.0, "Mafin 2.5": 98.7 });
    expect(published("multihop-rag")).toEqual({ EntiGraph: 85.4, "HippoRAG 2": 70.3, SPA: 88.4 });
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
    expect(html).toContain("Outlet-slot rule");
    expect(html).toContain("ODC-BY");
    expect(html.replace(/<[^>]*>/g, " ")).not.toMatch(/#1\b|number one|state[- ]of[- ]the[- ]art|\bSOTA\b|\bleads?\b|\bR-0[12]\b|OpenGateway/i);
  });
});
