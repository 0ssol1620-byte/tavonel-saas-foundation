import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import ExplorePage from "../app/explore/page";
import ExploreStage from "../components/explore/explore-stage";
import { SolutionsBody } from "../components/v34/routes/solutions/solutions";
import SolutionPage, { SOLUTIONS } from "../app/solutions/[slug]/page";
import SolutionWorkflowProof, { solutionWorkflowEvidence } from "../app/solutions/solution-workflow-proof";
import { readFileSync } from "node:fs";
import { exploreSampleArtifact, exploreSampleAnswers, exploreSampleDocuments, exploreSampleWorld } from "./explore-sample";
import { SOLUTION_PROOF_PICKS } from "./solution-proof-picks";
import {
  REGION_BOUND,
  RELATION_BOUND,
  boundVisualWorld,
  layoutVisualWorld,
  toVisualWorldModel,
  type VisualWorldModel,
} from "./visual-world-model";

// This suite owns Solutions composition and evidence, rather than commercial state or chrome.
vi.mock("@/components/public-page-shell", () => ({
  PublicPageShell: ({ children }: { children: ReactNode }) => createElement("main", null, children),
}));
vi.mock("@/components/public-primary-cta", () => ({ default: () => null }));
// The /explore page is read for the model it hands the stage, never rendered as the client stage.
vi.mock("@/components/explore/explore-stage", () => ({ default: () => null }));

const entries = Object.entries(SOLUTIONS) as [keyof typeof SOLUTIONS, typeof SOLUTIONS[keyof typeof SOLUTIONS]][];
const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");

describe("Solutions task choices and workflow evidence", () => {
  // V34 (D33 §4 #18): the hub body renders without the frame; the adoption path is /contact.
  it("renders the same input/action/output on hub and every detail, with one adoption path", async () => {
    const hub = renderToStaticMarkup(createElement(SolutionsBody));
    expect(hub).not.toContain('href="/solutions#design-partners-title"');
    for (const [slug, solution] of entries) {
      const detail = renderToStaticMarkup(await SolutionPage({ params: Promise.resolve({ slug }) }));
      expect(hub).toContain(`href="/solutions/${slug}"`);
      for (const value of Object.values(solution.task)) {
        expect(hub).toContain(escape(value));
        expect(detail).toContain(escape(value));
      }
      expect(detail).not.toContain('id="design-partners-title"');
      expect(detail).toContain('href="/contact"');
      expect(detail).not.toContain("#design-partners-title");
      expect(detail).toMatch(/<details[^>]*class="solution-notes"[^>]*open=""/);
      for (const limitation of solution.limitations) expect(detail).toContain(escape(limitation));
      expect(detail).toContain('href="/docs"');
    }
  });

  it("binds every readable passage to the actual sample source and its evidence destination", () => {
    for (const [slug, solution] of entries) {
      const proof = solutionWorkflowEvidence(slug, solution.proof);
      expect(exploreSampleWorld.evidence).toContain(proof.region);
      expect(proof.document.documentId).toBe(proof.region.sourceId);
      const html = renderToStaticMarkup(createElement(SolutionWorkflowProof, { kind: slug, pick: solution.proof }));
      expect(html).toContain(`data-workflow-proof="${slug}"`);
      expect(html).toContain(escape(proof.region.excerpt.slice(0, 100)));
      expect(html).toContain(encodeURIComponent(proof.region.id));
      expect(html).toContain("Five public Apple filings, compiled with the TypeScript sample compiler.");
      expect(html).not.toContain("not customer engagements");
    }
  });

  it("ships every published Solutions target in the bounded /explore model, with its locator and owner", () => {
    // The model /explore actually hands its stage, not a projection rebuilt beside it.
    // Found by type, not by position: the page draws the V34 header before the stage (WO-CI-6B).
    const stage = (ExplorePage().props.children as ReactNode[]).find(
      (child): child is ReactElement<{ model: VisualWorldModel }> => (child as ReactElement | null)?.type === ExploreStage,
    );
    expect(stage, "the page renders the stage").toBeDefined();
    const shipped = stage!.props.model;
    const full = toVisualWorldModel(exploreSampleWorld, exploreSampleDocuments);
    const shippedIds = new Set(shipped.evidence.map((item) => item.id));
    expect(entries.map(([slug]) => slug)).toContain("knowledge-operations");
    /*
      Foundation 424: correctness of the projection, not its size. The bounds are unchanged and
      govern the initial selection only; explicit region retention and page-mates may exceed them,
      so nothing here caps a count or compares the payload against a number.
    */
    expect(REGION_BOUND).toBe(12);
    expect(RELATION_BOUND).toBe(24);
    expect(shippedIds.size, "every shipped region id is unique").toBe(shipped.evidence.length);
    const fullNodeById = new Map(full.nodes.map((node) => [node.id, node] as const));
    for (const node of shipped.nodes) {
      const source = fullNodeById.get(node.id);
      expect(source, node.id).toBeDefined();
      // No shipped object points at a region the browser was not sent.
      for (const ref of node.evidenceRefs) expect(shippedIds.has(ref), `${node.id} ${ref}`).toBe(true);
      // REGION_BOUND still selects each shipped object's leading regions; retention only adds.
      for (const ref of source!.evidenceRefs.slice(0, REGION_BOUND)) {
        expect(node.evidenceRefs, `${node.id} ${ref}`).toContain(ref);
      }
    }
    // Initial selection alone, against the shipped model: explicit retention adds and never drops.
    const baseline = boundVisualWorld(full, layoutVisualWorld(full).placements.map((placement) => placement.id));
    const shippedNodeIds = new Set(shipped.nodes.map((node) => node.id));
    for (const item of baseline.evidence) expect(shippedIds.has(item.id), item.id).toBe(true);
    for (const node of baseline.nodes) expect(shippedNodeIds.has(node.id), node.id).toBe(true);
    // Diagnostics only: serialized UTF-8 byte counts, never the model content.
    const bytes = (value: VisualWorldModel) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    console.info(`[explore-model-bytes] baseline=${bytes(baseline)} corrected=${bytes(shipped)}`);
    for (const [slug, solution] of entries) {
      const { region, document } = solutionWorkflowEvidence(slug, solution.proof);
      const kept = shipped.evidence.filter((item) => item.id === region.id);
      expect(kept, slug).toHaveLength(1);
      expect(kept[0].id, slug).toBe(region.id);
      expect(kept[0].sourceId, slug).toBe(region.sourceId);
      expect(kept[0].sourceId, slug).toBe(document.documentId);
      expect(kept[0].page, slug).toBe(region.page);
      expect(kept[0].bbox1000, slug).toEqual([...region.bbox]);
      expect(kept[0].excerpt, slug).toBe(region.excerpt);
      expect(kept[0], slug).toEqual(full.evidence.find((item) => item.id === region.id));
      // The owner `boundVisualWorld` retains for a kept region, unchanged but for its shipped refs.
      const owner = full.nodes.find((node) => node.evidenceRefs.includes(region.id));
      expect(owner, slug).toBeDefined();
      const shippedOwner = shipped.nodes.find((node) => node.id === owner!.id);
      expect(shippedOwner, slug).toEqual({ ...owner!, evidenceRefs: owner!.evidenceRefs.filter((ref) => shippedIds.has(ref)) });
      expect(shippedOwner!.evidenceRefs, slug).toContain(region.id);
      // The owner the stage resolves `?evidence=` under (a Claim first) is shipped and holds it.
      const stageOwner = shipped.nodes.find((node) => node.kind === "Claim" && node.evidenceRefs.includes(region.id))
        ?? shipped.nodes.find((node) => node.evidenceRefs.includes(region.id));
      expect(stageOwner?.evidenceRefs, slug).toContain(region.id);
      // The source sheet draws the page, so every page-mate ships with the target.
      for (const mate of full.evidence.filter((item) => item.sourceId === region.sourceId && item.page === region.page)) {
        expect(shippedIds.has(mate.id), `${slug} ${mate.id}`).toBe(true);
      }
    }
  });

  it("takes retrieval locator fields and graph CSV bytes from existing emitted files", () => {
    const retrieval = solutionWorkflowEvidence("ai-ready-knowledge", SOLUTIONS["ai-ready-knowledge"].proof);
    const fields = JSON.parse(retrieval.preview!.content);
    const chunks = exploreSampleArtifact.package.files.find((file) => file.path === "rag/chunks.jsonl")!;
    const actual = chunks.content.trim().split("\n").map((line) => JSON.parse(line)).find((item) => item.chunkId === fields.chunkId);
    for (const [key, value] of Object.entries(fields)) expect(actual[key]).toEqual(value);
    expect(actual.text).toBe(retrieval.region.excerpt);
    const graph = solutionWorkflowEvidence("knowledge-graph", SOLUTIONS["knowledge-graph"].proof);
    const csv = exploreSampleArtifact.package.files.find((file) => file.path === graph.preview!.path)!;
    const [header, row] = graph.preview!.content.split("\n");
    expect(csv.content.startsWith(`${header}\n`)).toBe(true);
    expect(csv.content.split("\n")).toContain(row);
    expect(row).toContain(graph.region.id.split(":")[0]);
  });

  it("uses a supported question's returned locator, rather than the retired segment-sales question", () => {
    const proof = solutionWorkflowEvidence("source-grounded-assistants", SOLUTIONS["source-grounded-assistants"].proof);
    const answer = exploreSampleAnswers.find((item) => item.question === proof.question)!;
    expect(answer.status).toBe("grounded");
    expect(answer.citations.some((citation) => citation.sourceId === proof.region.sourceId
      && citation.pageNumber1 === proof.region.page
      && JSON.stringify(citation.bbox1000) === JSON.stringify(proof.region.bbox))).toBe(true);
    expect(proof.region.excerpt).toContain("Research and development");
    expect(proof.question).not.toContain("segment");
  });

  it("shows artifact validation without converting it into activation or scan accuracy", () => {
    const operations = solutionWorkflowEvidence("knowledge-operations", SOLUTIONS["knowledge-operations"].proof);
    const report = exploreSampleArtifact.package.files.find((file) => file.path === "validation/report.json")!;
    expect(operations.validation).toEqual(JSON.parse(report.content));
    expect(exploreSampleArtifact.lifecycle).toBe("candidate");
    expect(exploreSampleArtifact.candidatePromotion).toBe(false);
    const operationHtml = renderToStaticMarkup(createElement(SolutionWorkflowProof, { kind: "knowledge-operations", pick: SOLUTIONS["knowledge-operations"].proof }));
    expect(operationHtml).toContain("“Passed” reports artifact validation of this public candidate.");
    expect(operationHtml).toContain("A candidate, before any activation.");
    expect(operationHtml).not.toContain("activation receipt");
    const readHtml = renderToStaticMarkup(createElement(SolutionWorkflowProof, { kind: "document-intelligence", pick: SOLUTIONS["document-intelligence"].proof }));
    expect(readHtml).toContain("the grid that arranged them is not recovered");
    expect(readHtml).not.toContain("does not establish");
  });

  // Lead decision 9 (WO-CI-24): the package section is ported to /world and the link names it there.
  it("links exported files to the package section on /world", () => {
    for (const kind of ["ai-ready-knowledge", "knowledge-graph"] as const) {
      const html = renderToStaticMarkup(createElement(SolutionWorkflowProof, { kind, pick: SOLUTIONS[kind].proof }));
      expect(html).toContain('href="/world#public-package-proof"');
      expect(html).not.toContain("/product/portable-artifacts");
    }
  });

  it("keeps shared-workspace setup contact-led without promising shared membership administration", async () => {
    const html = renderToStaticMarkup(await SolutionPage({ params: Promise.resolve({ slug: "knowledge-operations" }) }));
    // Catalog v2 (PB-2026-11-V22, WO-CAT-2): the page no longer names a plan for the shared workspace -- nothing is on sale and
    // the 2026-09 Pro label is retired -- so the sentence states the setup itself, still arranged with us and not bought.
    expect(html).toContain("Shared-workspace setup is arranged with us rather than bought at a checkout");
    expect(html).not.toMatch(/Pro/);
    expect(html).toContain("Each workspace has a single owner, and shared administration is scoped with Enterprise.");
    expect(html).not.toContain("we provision the tenant and the roles with you");
  });

  /*
    2026-11-09: /explore reads the picks from `lib/solution-proof-picks`, never from a Solutions page
    module, because importing one ships that page's stylesheets render-blocking on /explore (its
    Lighthouse LCP crossed 3,000 ms on a tenth stylesheet). The page renders the same pick objects.
  */
  it("gives /explore the pages' own picks without importing a Solutions module", () => {
    expect(Object.keys(SOLUTION_PROOF_PICKS).sort()).toEqual(entries.map(([slug]) => slug).sort());
    for (const [slug, solution] of entries) expect(solution.proof, slug).toBe(SOLUTION_PROOF_PICKS[slug]);
    const explore = readFileSync(new URL("../app/explore/page.tsx", import.meta.url), "utf8");
    expect(explore).not.toContain('from "@/app/solutions/');
    expect(explore).toContain('from "@/lib/solution-proof-picks"');
    const picks = readFileSync(new URL("./solution-proof-picks.ts", import.meta.url), "utf8");
    expect(picks).not.toMatch(/\.css"|from "@\/components\//);
  });

  it("fails visibly when a selected source passage is absent", () => {
    expect(() => solutionWorkflowEvidence("knowledge-graph", { form: "DEF 14A", match: /not-a-real-source-passage/, framing: "" })).toThrow("solution_workflow_region_missing");
  });
});

describe("the step rail", () => {
  const rail = async (slug: string) => renderToStaticMarkup(await SolutionPage({ params: Promise.resolve({ slug }) }));
  const marks = (html: string) => [...html.matchAll(/data-flow-mark="(\w+)"[^>]*>.*?<h3>([^<]+)<\/h3>/g)].map((m) => `${m[1]}: ${m[2]}`);

  it("marks the approval, the way back and the branch on the steps that are those, and no other", async () => {
    const found = Object.fromEntries(await Promise.all(entries.map(async ([slug]) => [slug, marks(await rail(slug))])));
    expect(found).toEqual({
      "ai-ready-knowledge": [],
      "document-intelligence": [],
      "knowledge-graph": ["gate: Activate a reviewed World"],
      "source-grounded-assistants": ["branch: Decline when nothing matched"],
      "knowledge-operations": ["gate: Activate explicitly", "return: Rollback when needed"],
    });
  });

  it("does not number a branch as the step after the one before it", async () => {
    expect(await rail("source-grounded-assistants")).not.toContain("<span>05</span>");
  });
});
