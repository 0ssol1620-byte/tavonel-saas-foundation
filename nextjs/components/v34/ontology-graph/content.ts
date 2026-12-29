/*
  The landing's lineage graph, as data. Server only: the page passes the result to the client component.

  It is an illustration over three committed public Apple filings, not a recorded compile. Every figure,
  page and region is read from the files that already record them (appleBridge, explore-sample.sources.json).
  Two strands are examples of behaviour and say so on the node: the net sales figures shown agree, so the
  conflict strand marks no real disagreement; the abstain strand asks for a full fiscal 2026 figure, which
  none of the three filings can state (the 10-Q covers one quarter).

  lib/v34/ontology-graph.test.ts holds the kinds and relation names to what it lists as built-in or illustrative.
*/
import rawSources from "@/lib/explore-sample.sources.json";
import { EXPLORE_CTA } from "@/lib/site-navigation";
import { appleBridge } from "@/lib/v34/home-benchmarks";
import type { OntologyGraphData } from "./lineage";

export const ONTOLOGY_EXPLAINER_HREF = "/guide/what-is-an-ai-ontology";

const LATER_FILING_ID = "apple-2026-q1-10-q";

function committed(documentId: string) {
  const source = rawSources.find((entry) => entry.documentId === documentId);
  if (!source) throw new Error(`ontology graph: no committed source "${documentId}"`);
  return source;
}

export function ontologyGraph(): OntologyGraphData {
  const [tenK, proxy] = appleBridge().filings as [ReturnType<typeof appleBridge>["filings"][number], ReturnType<typeof appleBridge>["filings"][number]];
  const later = committed(LATER_FILING_ID);
  const yearEnd = committed(tenK.documentId).reportDate;
  const region = (bbox: readonly number[]) => `bbox1000 ${bbox.join(", ")}`;
  const question = "Apple's net sales for the full fiscal year 2026";

  return {
    initial: "claim-exact",
    links: [
      { href: EXPLORE_CTA.href, label: `${EXPLORE_CTA.label} →` },
      { href: ONTOLOGY_EXPLAINER_HREF, label: "What is an AI ontology? →" },
    ],
    tiers: [
      { kind: "document", title: "Sources", legend: "Document" },
      { kind: "entity", title: "Typed entities", legend: "Entity" },
      { kind: "claim", title: "Claims & checks", legend: "Claim" },
      { kind: "outcome", title: "Outcomes & pages", legend: "Evidence / Outcome" },
    ],
    nodes: [
      {
        id: "doc-10k", kind: "document", type: "Document", title: tenK.name, meta: `PDF · p.${tenK.page}`, tone: "plain", y: 110,
        status: "Source version read",
        facts: [["File", tenK.file], ["Read as", tenK.representation], ["Cited page", String(tenK.page)]],
        source: { href: tenK.href, label: "Open the source PDF →" },
      },
      {
        id: "doc-proxy", kind: "document", type: "Document", title: proxy.name, meta: `REF · p.${proxy.page}`, tone: "plain", y: 250,
        status: "Source version read",
        facts: [["Form", "DEF 14A"], ["Read as", proxy.representation], ["Cited page", String(proxy.page)]],
        source: { href: proxy.href, label: "Open the source PDF →" },
      },
      {
        id: "doc-10q", kind: "document", type: "Document", title: "FY2026 Q1 10-Q", meta: `REF · filed ${later.filingDate}`, tone: "plain", y: 390,
        status: "Later filing",
        facts: [["File", later.representationFilename], ["Read as", "reference render of the SEC HTML"], ["Covers", "One quarter of fiscal 2026"]],
        source: { href: `/explore-sample/${later.representationFilename}`, label: "Open the source PDF →" },
      },
      {
        id: "period", kind: "entity", type: "Period", title: "FY2025 Revenue", meta: `Year ended ${yearEnd}`, tone: "plain", y: 110,
        status: "Typed entity",
        facts: [["Kind", "Reporting period"], ["Fiscal year ended", yearEnd]],
      },
      {
        id: "metric", kind: "entity", type: "Metric", title: "Total Net Sales", meta: "Income statement line", tone: "plain", y: 250,
        status: "Typed entity",
        facts: [["Kind", "Measure"], ["Stated by", "All three filings, each for its own period"]],
      },
      {
        id: "company", kind: "entity", type: "Entity", title: "Apple Inc.", meta: "Company", tone: "plain", y: 390,
        status: "Typed entity",
        facts: [["Kind", "Company"], ["Named in", "The filings on the left"]],
      },
      {
        id: "claim-exact", kind: "claim", type: "Claim · exact", title: tenK.figure, figure: true, meta: "Stated in millions", tone: "plain", y: 80,
        status: "Exact figure, cited to its page",
        facts: [["Source", `${tenK.name}, page ${tenK.page}`], ["Region", region(tenK.bbox1000)], ["Note", tenK.note]],
        source: { href: tenK.href, label: `Open page ${tenK.page} →` },
      },
      {
        id: "claim-rounded", kind: "claim", type: "Claim · rounded", title: proxy.figure, figure: true, meta: "Rounded in prose", tone: "plain", y: 188,
        status: "Rounds from the 10-K figure",
        facts: [["Source", `${proxy.name}, page ${proxy.page}`], ["Region", region(proxy.bbox1000)], ["Note", proxy.note]],
        source: { href: proxy.href, label: `Open page ${proxy.page} →` },
      },
      {
        id: "check-diff", kind: "claim", type: "Revision diff", title: "Prior vs New", meta: "Later filing check", tone: "conflict", y: 310,
        status: "Example path",
        facts: [["Compares", "A later filing's statement with the recorded one"], ["Here", "The net sales figures shown agree"]],
      },
      {
        id: "check-query", kind: "claim", type: "Query check", title: "FY2026 net sales", meta: "Full year asked", tone: "abstain", y: 420,
        status: "Unanswered",
        facts: [["Asked", question], ["Found", "The 10-Q covers one quarter only"]],
      },
      {
        id: "page-10k", kind: "outcome", type: "Cited · bbox", title: `10-K · Page ${tenK.page}`, meta: "Income statement", tone: "cited", y: 80,
        status: "Cited",
        facts: [["Document", tenK.name], ["Page", String(tenK.page)], ["Region", region(tenK.bbox1000)], ["Read as", tenK.representation]],
        source: { href: tenK.href, label: "Open the cited page →" },
      },
      {
        id: "page-proxy", kind: "outcome", type: "Rounded match", title: `Proxy · Page ${proxy.page}`, meta: "Prose region", tone: "cited", y: 188,
        status: "Cited · rounded match",
        facts: [["Document", proxy.name], ["Page", String(proxy.page)], ["Region", region(proxy.bbox1000)], ["Read as", proxy.representation]],
        source: { href: proxy.href, label: "Open the cited page →" },
      },
      {
        id: "outcome-conflict", kind: "outcome", type: "Human review", title: "Conflict Flag", meta: "If values differ", tone: "conflict", y: 310,
        status: "Example · held for a person",
        facts: [["When", "Two filings state different values for one measure and period"], ["Then", "A person reviews both sources"], ["Here", "The net sales figures shown agree"]],
      },
      {
        id: "outcome-abstain", kind: "outcome", type: "No evidence", title: "Abstain", meta: "Answer withheld", tone: "abstain", y: 420,
        status: "Abstain",
        facts: [["Asked", question], ["Found", "No full-year figure in these filings"], ["Then", "The answer is withheld"]],
      },
    ],
    edges: [
      { from: "doc-10k", to: "period", label: "states", thread: "exact" },
      { from: "doc-10k", to: "metric", label: "states", thread: "exact" },
      { from: "doc-proxy", to: "metric", label: "states", thread: "rounded" },
      { from: "doc-10q", to: "metric", label: "states", thread: "conflict" },
      { from: "doc-10q", to: "company", label: "mentions", thread: "abstain" },
      { from: "claim-exact", to: "period", label: "mentions", thread: "exact" },
      { from: "claim-exact", to: "metric", label: "mentions", thread: "exact" },
      { from: "claim-rounded", to: "metric", label: "mentions", thread: "rounded" },
      { from: "check-diff", to: "metric", label: "compares", thread: "conflict" },
      { from: "check-query", to: "company", label: "asks_about", thread: "abstain" },
      { from: "claim-exact", to: "claim-rounded", label: "rounds_to", thread: "rounding" },
      { from: "claim-exact", to: "page-10k", label: "supported_by", thread: "exact" },
      { from: "claim-rounded", to: "page-proxy", label: "supported_by", thread: "rounded" },
      { from: "check-diff", to: "outcome-conflict", label: "contradicts?", thread: "conflict" },
      { from: "check-query", to: "outcome-abstain", label: "no_match", thread: "abstain" },
    ],
  };
}
