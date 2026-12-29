import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProofSurface, type ProofSurfaceProps } from "@/components/v34/ui/proof-surface";
import RouteStub from "@/components/v34/route-stub";
import { AutopilotBody } from "@/components/v34/routes/autopilot/autopilot";
import { CapabilitiesBody } from "@/components/v34/routes/capabilities/capabilities";
import { CatalogBody } from "@/components/v34/routes/catalog/catalog";
import { ChangesBody } from "@/components/v34/routes/changes/changes";
import { CompareBody } from "@/components/v34/routes/compare/compare";
import { CommunityBody } from "@/components/v34/routes/community/community";
import { CompanyBody } from "@/components/v34/routes/company/company";
import { CompilerBody } from "@/components/v34/routes/compiler/compiler";
import { ConnectBody } from "@/components/v34/routes/connect/connect";
import { ContactBody } from "@/components/v34/routes/contact/contact";
import { CreatorsBody } from "@/components/v34/routes/creators/creators";
import { DevelopersBody } from "@/components/v34/routes/developers/developers";
import { EngineeringBody } from "@/components/v34/routes/engineering/engineering";
import { EnterpriseBody } from "@/components/v34/routes/enterprise/enterprise";
import { EvidenceBody } from "@/components/v34/routes/evidence/evidence";
import { FederationBody } from "@/components/v34/routes/federation/federation";
import { FilmBody } from "@/components/v34/routes/film/film";
import { GovernanceBody } from "@/components/v34/routes/governance/governance";
import { HomeBody } from "@/components/v34/routes/home/home";
import { JournalBody } from "@/components/v34/routes/journal/journal";
import { CompilerBody as JournalCompilerBody } from "@/components/v34/routes/journal-compiler/compiler-article";
import { MarketsBody as JournalMarketsBody } from "@/components/v34/routes/journal-markets/markets-article";
import { McpBody } from "@/components/v34/routes/journal-mcp/mcp-article";
import { PropertyBody } from "@/components/v34/routes/journal-property/property-article";
import { Body as JournalFinancebenchBody } from "@/components/v34/routes/journal-financebench/financebench-article";
import { Body as JournalNasaR30Body } from "@/components/v34/routes/journal-resistor/resistor-article";
import { Body as JournalLmeMissesBody } from "@/components/v34/routes/journal-lme-misses/lme-misses-article";
import { Body as JournalOcrSkipBody } from "@/components/v34/routes/journal-ocr-skip/ocr-skip-article";
import { ResearchBody as JournalResearchBody } from "@/components/v34/routes/journal-research/research-article";
import { RevisionBody } from "@/components/v34/routes/journal-revision/revision-article";
import { MarketplaceBody } from "@/components/v34/routes/marketplace/marketplace";
import { MarketsBody } from "@/components/v34/routes/markets/markets";
import { MethodsBody } from "@/components/v34/routes/methods/methods";
import { OutcomesBody } from "@/components/v34/routes/outcomes/outcomes";
import { PersonalBody } from "@/components/v34/routes/personal/personal";
import { PlatformBody } from "@/components/v34/routes/platform/platform";
import { RealestateBody } from "@/components/v34/routes/realestate/realestate";
import { ResearchBody } from "@/components/v34/routes/research/research";
import { SecurityBody } from "@/components/v34/routes/security/security";
import { SkillsBody } from "@/components/v34/routes/skills/skills";
import { SolutionsBody } from "@/components/v34/routes/solutions/solutions";
import { StewardBody } from "@/components/v34/routes/steward/steward";
import { StudioBody } from "@/components/v34/routes/studio/studio";
import { TeamsBody } from "@/components/v34/routes/teams/teams";
import { TradingBody } from "@/components/v34/routes/trading/trading";
import { WorldBody } from "@/components/v34/routes/world/world";
import { activationPolicy } from "@/lib/activation-policy";
import { sampleEvidencePage } from "@/lib/evidence-regions";
import { PUBLIC_CORPUS_PATH } from "./public-corpus";
import { PUBLIC_WORLD_SOURCE, renderViolations, scanRender } from "./route-provenance";
import { V34_ROUTE_KEYS, type V34RouteKey } from "./routes";
import { scan, totalVisuals } from "../../scripts/check-proof-surface.mjs";

/*
  Render crawl. Two halves.

  1. The contract, enforced: every visual drawn through ProofSurface sits inside a data-provenance-digest
     ancestor, and that digest is the sha256 of the real build artifact on disk, not a string in a test.
  2. The routes, in report mode: no route is migrated yet (PR-5..PR-9), so the visuals drawn outside a
     ProofSurface are counted and pinned, never failed. ROUTE_CRAWL_BASELINE is the count at PR-4; it
     may only fall. The number is printed on every run so a migration shows as a smaller one.
*/

/**
 * Rendered visuals (svg, img, video, canvas) outside any ProofSurface across the route bodies: 74 at PR-4; main
 * then took PR-1 (#337, home +1, 75) and #341 removed the hero play icon again (home back to 7, 74);
 * /research moved to the evidence band (PR-5, -3) and the merged tree counts 71. The count is the same on
 * Windows and Linux: CI tests the merge with main. Main's own baseline (74) matches its 74 again.
 * Re-measured at PR-D+A (the hero drawings of /connect /developers /security /changes /evidence /solutions
 * /engineering replaced by the sample frame and the evidence band): 48, from the per-route line this test prints.
 * Whichever of PR-B and PR-D+A merges second re-measures it; the ratchet only fails on a count above it.
 */
/*
 * 45 -> 53 for the four labelled schematics added to /compiler and /platform (two per route, each drawn wide and
 * tall: eight rendered svgs, one of each pair shown). They are explanatory diagrams, not marketing visuals: ProofSurface has
 * no class for them (decorative is aria-hidden, synthetic-sample stamps SYNTHETIC DATA). Reviewer decision.
 * 53 -> 57 for the drawn covers of the three measurement articles (s56 PR-I), the same editorial kind as the
 * other journal covers: each appears on its card at /journal and at the head of its article.
 * 57 -> 58 for the home hero's v13.9.2 full-film dialog (s56 H0): the 89-second film is a second <video>
 * beside the 28-second loop, closed on arrival and opened by the visitor.
 * 58 -> 61 for the NASA R30 journal route: its two scanned-page crops and its cover drawing on /journal.
 * ProofSurface takes its provenance from the public corpus, which these two NASA pages are not part of.
 * 61 -> 62 for the home lineage graph (components/v34/ontology-graph): one aria-hidden svg that draws the lines
 * between nodes written in HTML. It is an explanatory diagram over filings, not a corpus artifact, so a
 * ProofSurface digest would name a source it was not drawn from. Reviewer decision.
 */
const ROUTE_CRAWL_BASELINE = 62;

const DATES = { published: "2026-11-16", modified: "2026-11-17" };
const STATUS = { activationPolicy: { ...activationPolicy } };
const BODIES: Record<Exclude<V34RouteKey, "pricing">, () => ReactElement> = {
  home: () => createElement(HomeBody),
  platform: () => createElement(PlatformBody),
  world: () => createElement(WorldBody),
  evidence: () => createElement(EvidenceBody, { view: sampleEvidencePage() }),
  changes: () => createElement(ChangesBody),
  autopilot: () => createElement(AutopilotBody),
  connect: () => createElement(ConnectBody, { remoteOpen: true }),
  personal: () => createElement(PersonalBody),
  research: () => createElement(ResearchBody),
  creators: () => createElement(CreatorsBody),
  teams: () => createElement(TeamsBody),
  enterprise: () => createElement(EnterpriseBody),
  developers: () => createElement(DevelopersBody),
  security: () => createElement(SecurityBody),
  governance: () => createElement(GovernanceBody),
  methods: () => createElement(MethodsBody),
  federation: () => createElement(FederationBody),
  capabilities: () => createElement(CapabilitiesBody, { status: STATUS, failed: false }),
  compare: () => createElement(CompareBody),
  studio: () => createElement(StudioBody),
  solutions: () => createElement(SolutionsBody),
  company: () => createElement(CompanyBody),
  contact: () => createElement(ContactBody),
  compiler: () => createElement(CompilerBody),
  markets: () => createElement(MarketsBody),
  engineering: () => createElement(EngineeringBody),
  billing: () => createElement(RouteStub, { route: "billing", line: "Credits pay for the pages a compile reads." }),
  catalog: () => createElement(CatalogBody),
  marketplace: () => createElement(MarketplaceBody),
  steward: () => createElement(StewardBody),
  skills: () => createElement(SkillsBody),
  outcomes: () => createElement(OutcomesBody),
  film: () => createElement(FilmBody),
  trading: () => createElement(TradingBody),
  realestate: () => createElement(RealestateBody),
  community: () => createElement(CommunityBody),
  journal: () => createElement(JournalBody),
  "journal-compiler": () => createElement(JournalCompilerBody, DATES),
  "journal-mcp": () => createElement(McpBody, DATES),
  "journal-revision": () => createElement(RevisionBody, DATES),
  "journal-markets": () => createElement(JournalMarketsBody, DATES),
  "journal-property": () => createElement(PropertyBody, DATES),
  "journal-research": () => createElement(JournalResearchBody, DATES),
  "journal-lme-misses": () => createElement(JournalLmeMissesBody, DATES),
  "journal-resistor": () => createElement(JournalNasaR30Body, DATES),
  "journal-financebench": () => createElement(JournalFinancebenchBody, DATES),
  "journal-ocr-skip": () => createElement(JournalOcrSkipBody, DATES),
};

type Variant<P = ProofSurfaceProps> = P extends unknown ? Omit<P, "children" | "caption" | "source"> : never;
const SURFACES: Variant[] = [
  { assetClass: "compiled-proof" },
  { assetClass: "source-evidence", evidence: { source: "apple-2025-form-10-k.pdf", page: 4, bbox1000: [30, 291, 971, 380], coordinateSpace: "bbox1000" } },
  { assetClass: "recorded-demo", recordingId: "compile-cut" },
  { assetClass: "synthetic-sample" },
  { assetClass: "brand-asset", asset: "/brand/page-seal-v22.svg" },
  { assetClass: "decorative" },
];

const fixtureHtml = (extra: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement("div", null, ...SURFACES.map((surface, i) =>
    createElement(ProofSurface, {
      key: i, ...surface, source: PUBLIC_WORLD_SOURCE, caption: "c", ...extra,
      children: createElement("div", null, createElement("svg"), createElement("img", { src: "/x.png", alt: "" }), createElement("video"), createElement("canvas")),
    } as unknown as ProofSurfaceProps))));

describe("proof surface crawl: the contract", () => {
  const scanned = scanRender(fixtureHtml());

  it("puts every visual of every asset class inside a digest ancestor", () => {
    expect(scanned.visuals).toHaveLength(SURFACES.length * 4);
    expect(scanned.visuals.every((v) => v.governed && v.digest !== null)).toBe(true);
    expect(renderViolations(scanned)).toEqual([]);
  });

  it("carries the sha256 of the real corpus artifact on disk", () => {
    const real = createHash("sha256").update(readFileSync(join(import.meta.dirname, "..", "..", "public", PUBLIC_CORPUS_PATH))).digest("hex");
    expect(new Set(scanned.visuals.map((v) => v.digest))).toEqual(new Set([real]));
  });

  it("reports a visual under a surface that lost its digest, and a synthetic frame that lost its label", () => {
    const stripped = fixtureHtml().replaceAll(/ data-provenance-digest="[0-9a-f]{64}"/g, "");
    expect(renderViolations(scanRender(stripped))).toEqual([`${SURFACES.length * 4} visual(s) inside a proof surface with no data-provenance-digest`]);
    const unlabelled = fixtureHtml().replaceAll("PUBLIC SAMPLE · SYNTHETIC DATA", "Sample");
    expect(renderViolations(scanRender(unlabelled))).toEqual(["1 synthetic frame(s) without the in-frame label"]);
  });
});

const BODIES_RENDERED = Object.entries(BODIES).map(([key, body]) => {
  const html = renderToStaticMarkup(body());
  return { key, html, scan: scanRender(html) };
});

/** The genre pill that named the medium ("Illustration", "Concept image") rather than the object. */
const GENRE_PILL = />\s*(?:Illustration|Concept image)\s*</;

describe("proof surface crawl: every route body, report mode", () => {
  it("covers every registry row but /pricing", () => {
    expect([...Object.keys(BODIES), "pricing"].sort()).toEqual([...V34_ROUTE_KEYS].sort());
  });

  it("finds no governed visual without a digest, and no synthetic frame without its label, on any route", () => {
    for (const { key, scan: s } of BODIES_RENDERED) expect(renderViolations(s), key).toEqual([]);
  });

  it("renders no genre pill (Illustration, Concept image) on any route body", () => {
    for (const { key, html } of BODIES_RENDERED) expect(html, key).not.toMatch(GENRE_PILL);
  });

  it("records the visuals still drawn outside a ProofSurface (they may only fall as routes migrate)", () => {
    const ungoverned = BODIES_RENDERED.map(({ key, scan: s }) => ({ key, n: s.visuals.filter((v) => !v.governed).length }));
    const total = ungoverned.reduce((sum, r) => sum + r.n, 0);
    console.info(`proof-surface crawl: ${total} rendered visual(s) outside a ProofSurface in ${ungoverned.filter((r) => r.n > 0).length} of ${ungoverned.length} routes (baseline ${ROUTE_CRAWL_BASELINE}); static: ${totalVisuals(scan())} direct in source`);
    // Permanent: the per-route split, so a total that differs by environment can be pinned to one route.
    console.info(`proof-surface crawl by route: ${ungoverned.filter((r) => r.n > 0).map((r) => `${r.key}=${r.n}`).join(" ")}`);
    expect(total).toBeLessThanOrEqual(ROUTE_CRAWL_BASELINE);
  });
});
