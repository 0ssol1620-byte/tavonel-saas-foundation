import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PUBLIC_CORPUS_STATS, readPublicCorpus } from "./public-corpus";
import { WORLD_BUDGET, driftDegreesPerSecond, worldVerticesPerFrame } from "./world-budget";

const baseline = JSON.parse(readFileSync(new URL("./perf-baseline-2026-12-11.json", import.meta.url), "utf8")) as {
  routes: { path: string; samples: { performance: number; lcpMs: number; cls: number; tbtMs: number; scriptBytes: number }[]; median: Record<string, number> }[];
};
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

describe("world budget", () => {
  it("counts exactly the public corpus it is a budget for", () => {
    const corpus = readPublicCorpus();
    const stats = PUBLIC_CORPUS_STATS(corpus);
    expect(WORLD_BUDGET.corpus.records).toBe(stats.records);
    expect(WORLD_BUDGET.corpus.relations).toBe(stats.relations);
    expect(WORLD_BUDGET.corpus.documents).toBe(Object.keys(corpus.sources).length);
    expect(WORLD_BUDGET.corpus.sourceRecords).toBe(stats.layers.find((layer) => layer.kind === "Source")?.count);
  });

  it("keeps one frame inside the vertex ceiling it publishes", () => {
    expect(worldVerticesPerFrame()).toBeLessThanOrEqual(WORLD_BUDGET.vertexBudget);
    // The plan's own accounting: 1,513 edges as indexed quads, 567 sprites, 92 glyphs, one ring.
    expect(worldVerticesPerFrame()).toBe(WORLD_BUDGET.corpus.relations * 4 + WORLD_BUDGET.corpus.records * 4 + WORLD_BUDGET.corpus.sourceRecords * 4 + 24);
  });

  it("draws the instrument in five calls, as the plan states", () => {
    expect(WORLD_BUDGET.drawCalls).toBe(5);
  });

  it("turns the drift constant into the 5.7°/s the plan quotes", () => {
    expect(driftDegreesPerSecond()).toBeGreaterThan(5.6);
    expect(driftDegreesPerSecond()).toBeLessThan(5.8);
    expect(Number(driftDegreesPerSecond().toFixed(2))).toBe(5.73);
  });

  it("holds the existing gates to the values the gate files own", () => {
    expect(WORLD_BUDGET.gates.lcpMs).toBe(3_000);
    expect(WORLD_BUDGET.gates.cls).toBeCloseTo(0.1);
    expect(WORLD_BUDGET.gates.tbtMs).toBe(300);
    expect(WORLD_BUDGET.gates.homeScriptRatchetBytes).toBe(166_912);
    // The target is stricter than the gate, never looser.
    expect(WORLD_BUDGET.gates.lcpTargetMs).toBeLessThan(WORLD_BUDGET.gates.lcpMs);
    expect(WORLD_BUDGET.frames.mobileP95Ms).toBeGreaterThan(WORLD_BUDGET.frames.desktopP95Ms);
  });

  it("records a PR-0 Lighthouse baseline whose printed medians are the medians of its own samples", () => {
    expect(baseline.routes.map((route) => route.path)).toEqual(["/", "/world", "/research", "/pricing"]);
    for (const route of baseline.routes) {
      expect(route.samples.length, route.path).toBe(5);
      for (const key of ["performance", "lcpMs", "cls", "tbtMs"] as const) {
        expect(route.median[key], `${route.path} ${key}`).toBeCloseTo(median(route.samples.map((sample) => sample[key])), 5);
      }
      expect(route.median.scriptBytes, `${route.path} scriptBytes`).toBe(median(route.samples.map((sample) => sample.scriptBytes)));
    }
  });

  it("records the funnel baseline it measured, and says so when it could not", () => {
    const funnel = JSON.parse(readFileSync(new URL("./perf-baseline-2026-12-11.json", import.meta.url), "utf8")) as {
      funnel: { ga4Property: string; events: string[]; historyRead: boolean; note: string };
    };
    expect(funnel.funnel.ga4Property).toMatch(/^G-[A-Z0-9]{8,}$/);
    expect(funnel.funnel.events.length).toBeGreaterThan(10);
    expect(funnel.funnel.note.length).toBeGreaterThan(20);
  });
});
