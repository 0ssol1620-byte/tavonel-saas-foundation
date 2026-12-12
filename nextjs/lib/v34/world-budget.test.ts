import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLAIM_PAGE_EVIDENCE } from "@/components/v34/world/world-instrument";
import { exploreSampleSources, exploreSampleWorld } from "@/lib/explore-sample";
import { sourcePageRaster, sourceRegionRaster } from "@/lib/source-page-rasters";
import { PUBLIC_CORPUS_STATS, readPublicCorpus } from "./public-corpus";
import { exploreEvidenceHref, exploreHrefForRecord } from "./world-explore-bridge";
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
    // The plan's own accounting: 1,513 edges as indexed quads, 567 sprites, the source constellations (92 x 7), the 1,500-point backdrop, one ring.
    const { perSource, backdrop } = WORLD_BUDGET.particles;
    expect(worldVerticesPerFrame()).toBe(WORLD_BUDGET.corpus.relations * 4 + WORLD_BUDGET.corpus.records * 4 + (WORLD_BUDGET.corpus.sourceRecords * perSource + backdrop) * 4 + 24);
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

/*
  The page each public Claim was read from is a typed table (CLAIM_PAGE_EVIDENCE), so this is what makes it true: every
  row is checked against the compiled sample World, which the route itself must never import. A row that names a region
  that is not there, a page or box that moved, or a sentence the region does not say, fails here.
*/
describe("the claim -> source page table", () => {
  const corpus = readPublicCorpus();
  const evidence = (exploreSampleWorld as unknown as { evidence: { id: string; page: number; bbox: number[]; excerpt: string; digest: string }[] }).evidence;

  it("binds exactly the Claim records of the public corpus", () => {
    const claims = corpus.nodes.filter((node) => node.kind === "Claim").map((node) => node.id);
    expect(Object.keys(CLAIM_PAGE_EVIDENCE).sort()).toEqual(claims.sort());
  });

  for (const [recordId, row] of Object.entries(CLAIM_PAGE_EVIDENCE)) {
    it(`${recordId}: names a region that exists, on that page, in that box, in that document`, () => {
      const region = evidence.find((item) => item.id === row.regionId);
      expect(region, `region ${row.regionId} is not in the compiled sample`).toBeDefined();
      expect(region!.page).toBe(row.page);
      expect(region!.bbox).toEqual([...row.bbox1000]);
      expect(region!.digest).toBe(row.sourceSha256);
      const document = exploreSampleSources.find((source) => source.representationFilename === row.source);
      expect(document, row.source).toBeDefined();
      expect(`sha256:${document!.representationSha256}`.replace("sha256:sha256:", "sha256:")).toBe(row.sourceSha256);
      expect(document!.pageCount).toBe(row.pageCount);
    });

    it(`${recordId}: the excerpt is the region's own text, cut at a word and marked, and carries the claim's figure`, () => {
      const region = evidence.find((item) => item.id === row.regionId)!;
      const cut = row.excerpt.replace(/ …$/, "");
      expect(row.excerpt.length).toBeLessThanOrEqual(320);
      expect(row.excerpt.endsWith(" …")).toBe(true);
      expect(region.excerpt.startsWith(cut)).toBe(true);
      expect(region.excerpt).toContain(cut);
      // Cut at a word boundary: the region goes on with a space, not in the middle of one.
      expect(region.excerpt[cut.length]).toBe(" ");
      const note = corpus.nodes.find((node) => node.id === recordId)!.note;
      for (const figure of note.match(/\$\d+(?:\.\d+)? billion/g) ?? []) expect(row.excerpt).toContain(figure);
    });

    it(`${recordId}: has both pictures on disk, resolved through the manifest`, () => {
      expect(sourcePageRaster(row.sourceSha256, row.page)?.file).toBe(row.raster.page);
      const crop = sourceRegionRaster(row.sourceSha256, row.page, row.bbox1000);
      expect(crop?.file).toBe(row.raster.crop.file);
      expect([crop!.width, crop!.height]).toEqual([row.raster.crop.width, row.raster.crop.height]);
      for (const file of [row.raster.page, row.raster.crop.file]) expect(existsSync(join(process.cwd(), "public", file)), file).toBe(true);
    });
  }
});

describe("the claim panel links the claims the bridge covers, and only those, to /explore", () => {
  const instrument = readFileSync(new URL("../../components/v34/world/world-instrument.tsx", import.meta.url), "utf8");
  const island = readFileSync(new URL("../../components/v34/world/world-island.tsx", import.meta.url), "utf8");

  it("takes the href from the bridge, so the panel cannot type a region of its own", () => {
    expect(instrument).not.toContain("/explore?act=evidence");
    expect(instrument).toContain("exploreHrefForRecord(recordId)");
  });

  it("names the same region the claim table reads, for every claim", () => {
    for (const [recordId, row] of Object.entries(CLAIM_PAGE_EVIDENCE)) {
      expect(exploreHrefForRecord(recordId), recordId).toBe(exploreEvidenceHref(row.regionId));
    }
  });

  it("draws the link only when the bridge has an href, labelled for what it opens", () => {
    const link = island.slice(island.indexOf("claim.meta.exploreHref ? ("));
    expect(link.slice(0, 80)).toContain("claim.meta.exploreHref ? (");
    expect(link.slice(0, 500)).toContain("Open the source passage in the compiled sample");
    expect(link.slice(0, 500)).toContain(") : null}");
  });

  it("fires world_to_explore from the click, with the enumerated origin only", () => {
    expect(island).toContain('onClick={() => trackFunnel("world_to_explore", { from: "claim" })}');
    expect(island.match(/world_to_explore/g)).toHaveLength(1);
  });

  it("pauses the 6 s cycle while the claim panel is hovered or focused", () => {
    const slot = island.slice(island.indexOf("data-claim-slot"));
    for (const handler of ["onMouseEnter", "onMouseLeave", "onFocusCapture", "onBlurCapture"]) {
      expect(slot.slice(0, 600), "the claim slot has no " + handler).toContain(handler);
    }
  });
});

describe("the narrow home hero activation policy", () => {
  const island = readFileSync(new URL("../../components/v34/world/world-island.tsx", import.meta.url), "utf8");

  it("defers only the under-900px hero's automatic load, while interaction still starts it", () => {
    expect(island).toContain('const HERO_NARROW_QUERY = "(max-width: 899px)"');
    expect(island).toContain("const HERO_NARROW_AUTO_LOAD_DELAY_MS = 2_600");
    expect(island).toContain("narrowHero ? HERO_NARROW_AUTO_LOAD_DELAY_MS : 200");
    expect(island).toContain("onPointerDownCapture={requestOnTouch}");
    expect(island).toContain("onFocusCapture={requestOnTouch}");
    expect(island).toContain("data-deferred-load={deferredLoad || undefined}");
  });

  it("splits corpus, renderer and first-scene work, and caps the narrow hero's DPR and frame rate", () => {
    expect(island).not.toContain('layoutWorld(data, "layers");');
    expect(island.match(/yieldToIdle\(controller\.signal, 500\)/g)).toHaveLength(4);
    expect(island).toContain("const HERO_NARROW_DPR_CAP = 1.5");
    expect(island).toContain("const HERO_NARROW_FRAME_MS = 34");
    expect(island).toContain("const live = renderer !== null && sceneReady");
  });
});
