import { existsSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ontologyGraph, ONTOLOGY_EXPLAINER_HREF } from "@/components/v34/ontology-graph/content";
import { columnLeft, lineage, NODE_HEIGHT, NODE_WIDTH, STAGE_HEIGHT } from "@/components/v34/ontology-graph/lineage";
import { OntologyGraph } from "@/components/v34/ontology-graph/ontology-graph";
import sources from "@/lib/explore-sample.sources.json";
import { EXPLORE_CTA } from "@/lib/site-navigation";
import { BUILT_IN_WORLD_SCHEMA } from "@/lib/workflow-mcp-ontology";
import { appleBridge } from "./home-benchmarks";

const graph = ontologyGraph();
const appleYearEnd = sources.find((s) => s.documentId === "apple-form-10-k")!.reportDate;
const root = join(import.meta.dirname, "../..");
const html = renderToStaticMarkup(createElement(OntologyGraph, { graph }));
const ids = (set: Set<string>) => [...set].sort();
const lit = (id: string) => ids(lineage(graph.edges, id).nodes);
const node = (id: string) => graph.nodes.find((n) => n.id === id)!;

/*
  The landing's lineage graph is an illustration, so the words it uses are listed: a kind or relation the
  built-in vocabulary (lib/workflow-mcp-ontology.ts) does not have must be added here on purpose, under the
  section's caption that says actual types depend on what is compiled.
*/
const ILLUSTRATIVE_TYPES = ["Metric", "Period", "Revision diff", "Query check", "Cited · bbox", "Rounded match", "Human review", "No evidence"];
const ILLUSTRATIVE_RELATIONS = ["states", "compares", "asks_about", "rounds_to", "contradicts?", "no_match"];

describe("the landing's lineage graph: what it says", () => {
  it("uses built-in kinds and relations, or ones listed here as illustrative", () => {
    const relations = BUILT_IN_WORLD_SCHEMA.relations.map((r) => r.name);
    for (const { type } of graph.nodes) {
      expect([...BUILT_IN_WORLD_SCHEMA.classes, ...ILLUSTRATIVE_TYPES], type).toContain(type.replace(/^Claim · \w+$/, "Claim"));
    }
    for (const { label } of graph.edges) expect([...relations, ...ILLUSTRATIVE_RELATIONS], label).toContain(label);
  });

  it("takes its figures, pages and regions from the committed filings", () => {
    const [tenK, proxy] = appleBridge().filings;
    expect([node("claim-exact").title, node("claim-rounded").title]).toEqual([tenK!.figure, proxy!.figure]);
    for (const [id, filing] of [["page-10k", tenK!], ["page-proxy", proxy!]] as const) {
      expect(node(id).title).toContain(`Page ${filing.page}`);
      expect(node(id).source!.href).toBe(filing.href);
      expect(Object.fromEntries(node(id).facts).Region).toBe(`bbox1000 ${filing.bbox1000.join(", ")}`);
    }
    expect(Object.fromEntries(node("period").facts)["Fiscal year ended"]).toBe(appleYearEnd);
    for (const { source } of graph.nodes) {
      if (source) expect(existsSync(join(root, "public", source.href.split("#")[0]!)), source.href).toBe(true);
    }
  });

  it("marks the two example strands as examples: no disagreement is claimed, and the unanswered question is a full year", () => {
    expect(Object.fromEntries(node("outcome-conflict").facts).Here).toBe("The net sales figures shown agree");
    expect(node("outcome-conflict").status).toMatch(/^Example/);
    expect(node("check-query").title).toContain("FY2026");
    expect(Object.fromEntries(node("check-query").facts).Found).toBe("The 10-Q covers one quarter only");
  });
});

describe("the landing's lineage graph: what lights", () => {
  it("lights a claim's own strand and the claim it rounds to", () => {
    expect(lit("claim-exact")).toEqual(["claim-exact", "claim-rounded", "doc-10k", "metric", "page-10k", "period"]);
    expect(lit("claim-rounded")).toEqual(["claim-exact", "claim-rounded", "doc-proxy", "metric", "page-proxy"]);
  });

  it("lights the rounding wherever both of its claims are lit, and nowhere else", () => {
    const rounds = (id: string) => [...lineage(graph.edges, id).edges].some((e) => e.label === "rounds_to");
    expect(["claim-exact", "claim-rounded", "metric"].map(rounds)).toEqual([true, true, true]);
    expect(["page-10k", "doc-proxy", "doc-10q"].map(rounds)).toEqual([false, false, false]);
  });

  it("lights one strand from a cited page, and every strand through a shared node", () => {
    expect(lit("page-10k")).toEqual(["claim-exact", "doc-10k", "metric", "page-10k", "period"]);
    expect(lit("outcome-conflict")).toEqual(["check-diff", "doc-10q", "metric", "outcome-conflict"]);
    expect(lit("outcome-abstain")).toEqual(["check-query", "company", "doc-10q", "outcome-abstain"]);
    expect(lit("metric")).toEqual(ids(new Set(graph.nodes.map((n) => n.id).filter((id) => !["company", "check-query", "outcome-abstain"].includes(id)))));
  });
});

describe("the landing's lineage graph: what it renders", () => {
  it("draws every node as a button, with the legend counted from the nodes and the initial node pressed", () => {
    expect(html.match(/<button\b[^>]*data-node="/g)).toHaveLength(graph.nodes.length);
    const legend = graph.tiers.map((t) => `${t.legend} (${graph.nodes.filter((n) => n.kind === t.kind).length})`);
    expect(legend).toEqual(["Document (3)", "Entity (3)", "Claim (4)", "Evidence / Outcome (4)"]);
    const pressed = [...html.matchAll(/data-node="([\w-]+)"[^>]*aria-pressed="true"/g)].map((m) => m[1]);
    expect(pressed).toEqual([graph.initial]);
    for (const n of graph.nodes) expect(html).toContain(`aria-label="${`${n.type}: ${n.title}. ${n.meta}`.replaceAll("&", "&amp;")}"`);
  });

  it("links the inspector to the sample World and the explainer, both real pages", () => {
    expect(graph.links.map((l) => l.href)).toEqual([EXPLORE_CTA.href, ONTOLOGY_EXPLAINER_HREF]);
    for (const { href } of graph.links) expect(existsSync(join(root, "app", href, "page.tsx")), href).toBe(true);
  });

  it("holds every node's inspector to the same number of relations", () => {
    for (const { id } of graph.nodes) {
      const strands = [...lineage(graph.edges, id).edges];
      const listed = strands.length > 6 ? strands.filter((e) => e.from === id || e.to === id) : strands;
      expect(listed.length, id).toBeGreaterThan(0);
      expect(listed.length, id).toBeLessThanOrEqual(6);
    }
  });

  it("keeps the wide drawing's nodes on the stage and apart from one another", () => {
    expect(columnLeft(0)).toBe(0);
    expect(columnLeft(3) + NODE_WIDTH).toBeCloseTo(100);
    for (const tier of graph.tiers) {
      const centres = graph.nodes.filter((n) => n.kind === tier.kind).map((n) => n.y);
      for (const [i, y] of centres.entries()) {
        expect(y - NODE_HEIGHT / 2).toBeGreaterThanOrEqual(28);
        expect(y + NODE_HEIGHT / 2).toBeLessThanOrEqual(STAGE_HEIGHT);
        if (i) expect(y - centres[i - 1]!).toBeGreaterThanOrEqual(NODE_HEIGHT + 24);
      }
    }
  });
});
