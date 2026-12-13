import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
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
import { surfaceClass, type V34Surface } from "@/components/v34/ui/surface";
import { activationPolicy } from "@/lib/activation-policy";
import { DOCS_SECTIONS } from "@/lib/docs-content";
import { sampleEvidencePage } from "@/lib/evidence-regions";
import { reach } from "./import-graph";
import { ROUTE_DESIGN, ROUTE_DESIGN_SIDE_TABLE_KEYS, V34_ROUTES_WITHOUT_DESIGN, routeDesign } from "./route-design";
import { V34_ROUTE_KEYS, V34_ROUTES, v34Route, type V34RouteKey } from "./routes";

const ROOT = join(__dirname, "..", "..");
const SELF = "lib/v34/route-design.ts";

/* The page master plan's section 2 table (lines 117-129), written out independently of the module:
   path -> [surface, dark min %, dark max %]. Footer excluded (lead decision, 2026-12-12). */
const PLAN: Record<string, readonly ["paper" | "mixed" | "instrument", number, number]> = {};
function plan(paths: string[], surface: "paper" | "mixed" | "instrument", min: number, max: number) {
  for (const path of paths) PLAN[path] = [surface, min, max];
}
plan(["/"], "paper", 25, 35);
plan(["/world"], "mixed", 40, 55);
plan(["/explore", "/demo"], "instrument", 70, 90);
plan(["/platform", "/compiler", "/methods", "/capabilities"], "paper", 15, 25);
plan(["/evidence", "/changes"], "mixed", 30, 45);
plan(["/engineering", "/research", "/research/*"], "paper", 10, 25);
plan(["/connect", "/developers", "/api", "/cookbooks", "/skills"], "paper", 20, 35);
plan(["/security", "/trust", "/benchmarks", "/evaluation", "/reproducibility"], "paper", 10, 20);
plan(["/status", "/changelog"], "paper", 0, 15);
plan(["/pricing", "/billing"], "paper", 0, 10);
plan(["/docs/*", "/docs/mcp", "/guide", "/sources"], "paper", 5, 20);
plan(["/journal/*", "/company", "/community", "/contact"], "paper", 0, 10);
plan(["/privacy", "/terms", "/refunds", "/subprocessors"], "paper", 0, 0);

/* Named in a plan archetype, given no mode and no ratio: the table says null, it does not guess. */
const SILENT = [
  "/solutions/*", "/markets", "/personal", "/outcomes", "/enterprise", "/studio", "/governance", "/steward",
  "/compare", "/teams", "/catalog", "/marketplace", "/federation",
];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" || name.startsWith(".") ? [] : sources(path);
    return /\.(tsx?|mjs)$/.test(name) ? [path] : [];
  });
}

const pages = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? pages(path) : name === "page.tsx" ? [path] : [];
      })
    : [];

const registryPaths = new Set<string>(V34_ROUTES.map((route) => route.path));

describe("RouteDesign manifest", () => {
  it("has no duplicate path", () => {
    const paths = ROUTE_DESIGN.map((r) => r.path);
    expect(paths.filter((p, i) => paths.indexOf(p) !== i)).toEqual([]);
  });

  it("names only real routes: an app page or a V34 registry path", () => {
    for (const { path } of ROUTE_DESIGN) {
      const prefix = path.endsWith("/*");
      const base = prefix ? path.slice(0, -2) : path;
      const page = join(ROOT, "app", base === "/" ? "" : base, "page.tsx");
      const docsSection = DOCS_SECTIONS.some((section) => base === `/docs/${section.slug}`); // app/docs/[section]
      const exists = existsSync(page) || registryPaths.has(base) || docsSection;
      expect(exists, `${path} has no app/${base}/page.tsx and is not in the V34 registry`).toBe(true);
      if (prefix) {
        const below = pages(join(ROOT, "app", base)).length > 1 || [...registryPaths].some((p) => p.startsWith(`${base}/`));
        expect(below, `${path} is a prefix key but nothing exists below ${base}`).toBe(true);
      }
    }
  });

  it("keeps every dark share within 0..100 and ordered", () => {
    for (const r of ROUTE_DESIGN) {
      expect([r.darkShareMin === null, r.darkShareMax === null, r.surface === null], r.path).toSatisfy(
        (flags: boolean[]) => flags.every(Boolean) || flags.every((f) => !f),
      );
      if (r.darkShareMin === null || r.darkShareMax === null) continue;
      expect(r.darkShareMin, r.path).toBeGreaterThanOrEqual(0);
      expect(r.darkShareMax, r.path).toBeLessThanOrEqual(100);
      expect(r.darkShareMin, r.path).toBeLessThanOrEqual(r.darkShareMax);
    }
  });

  it("matches the plan's table, and is null exactly where the plan is silent", () => {
    const actual = Object.fromEntries(
      ROUTE_DESIGN.filter((r) => r.surface !== null).map((r) => [r.path, [r.surface, r.darkShareMin, r.darkShareMax]]),
    );
    expect(actual).toEqual(PLAN);
    expect(ROUTE_DESIGN.filter((r) => r.surface === null).map((r) => r.path).sort()).toEqual([...SILENT].sort());
  });

  it("gives an instrument page a majority-dark budget and a legal page none", () => {
    for (const r of ROUTE_DESIGN.filter((x) => x.surface === "instrument")) expect(r.darkShareMax!, r.path).toBeGreaterThanOrEqual(50);
    for (const r of ROUTE_DESIGN.filter((x) => x.surface === "paper")) expect(r.darkShareMax!, r.path).toBeLessThan(50);
    for (const path of ["/privacy", "/terms", "/refunds", "/subprocessors"]) expect(routeDesign(path)?.darkShareMax, path).toBe(0);
  });

  it("looks a route up: exact beats prefix, a prefix covers its base, a miss is undefined", () => {
    expect(routeDesign("/")?.darkShareMax).toBe(35);
    expect(routeDesign("/pricing/")?.darkShareMax).toBe(10);
    expect(routeDesign("/docs?x=1")?.darkShareMax).toBe(20);
    expect(routeDesign("/docs/mcp#top")?.darkShareMax).toBe(20);
    expect(routeDesign("/research/notes")?.darkShareMax).toBe(25);
    expect(routeDesign("/journal/compiler")?.darkShareMax).toBe(10);
    expect(routeDesign("/solutions/legal")?.surface).toBeNull();
    expect(routeDesign("/connect/agent")).toBeUndefined();
    expect(routeDesign("/docsx")).toBeUndefined();
  });

  it("is not reachable from any client component, so it cannot ship to the bundle", () => {
    const clients = ["app", "components", "lib"].flatMap((dir) => sources(join(ROOT, dir)))
      .filter((file) => !/\.test\.tsx?$/.test(file) && /^\s*["']use client["']/m.test(readFileSync(file, "utf8")));
    expect(clients.length).toBeGreaterThan(0);
    const offenders = clients
      .map((file) => file.slice(ROOT.length + 1).replaceAll("\\", "/"))
      .filter((file) => reach(ROOT, file).has(SELF));
    expect(offenders).toEqual([]);
    // The two modules the client nav and registry are built from.
    for (const entry of ["lib/v34/routes.ts", "lib/v34/nav.ts"]) expect(reach(ROOT, entry).has(SELF), entry).toBe(false);
  });
});

/* ------------------------------------------------------------------ section 5.5 fields */

/* The plan's section 3 lists and section 6.6 limits, written out independently of the module. */
const ARCHETYPE_PLAN: Record<string, string> = {};
for (const [archetype, paths] of Object.entries({
  "product-narrative": ["/platform", "/compiler", "/methods", "/capabilities", "/solutions/*", "/markets", "/personal", "/outcomes", "/enterprise"],
  "instrument-workspace": ["/world", "/explore", "/studio"],
  "institutional-editorial": ["/engineering", "/research", "/research/*", "/security", "/trust", "/evaluation", "/benchmarks", "/reproducibility", "/company", "/journal/*", "/governance", "/steward", "/privacy", "/terms", "/refunds", "/subprocessors"],
  "decision-ledger": ["/pricing", "/billing", "/compare", "/status", "/changelog", "/teams"],
  "developer-reference": ["/docs/*", "/docs/mcp", "/api", "/developers", "/connect", "/guide", "/cookbooks", "/skills"],
  "ecosystem-index": ["/catalog", "/marketplace", "/federation", "/sources", "/community"],
})) for (const path of paths) ARCHETYPE_PLAN[path] = archetype;

const SIGNATURE_PLAN: Record<string, string> = {
  "/": "living-atlas", "/world": "world-observatory", "/explore": "evidence-workbench", "/pricing": "plan-ledger",
  "/engineering": "revision-trace", "/research": "research-folio", "/security": "trust-ledger",
  "/docs/mcp": "execution-trace", "/changelog": "revision-timeline", "/evidence": "evidence-lens",
};

describe("RouteDesign manifest, section 5.5 fields", () => {
  const byPath = new Map(ROUTE_DESIGN.map((r) => [r.path, r]));

  it("names a real row in every side-table key, so a typo cannot hide", () => {
    expect(ROUTE_DESIGN_SIDE_TABLE_KEYS.filter((path) => !byPath.has(path))).toEqual([]);
  });

  it("matches the plan's archetype lists, and is null for a route no list names", () => {
    for (const r of ROUTE_DESIGN) expect(r.archetype, r.path).toBe(ARCHETYPE_PLAN[r.path] ?? null);
    expect(ROUTE_DESIGN.filter((r) => r.archetype === null).map((r) => r.path).sort()).toEqual(["/", "/changes", "/contact", "/demo", "/evidence"]);
  });

  it("gives exactly the ten core routes a signature", () => {
    for (const r of ROUTE_DESIGN) expect(r.signature, r.path).toBe(SIGNATURE_PLAN[r.path] ?? null);
    expect(ROUTE_DESIGN.filter((r) => r.signature !== null)).toHaveLength(Object.keys(SIGNATURE_PLAN).length);
  });

  it("applies the 2.4 dark band cap: 2 generally, none at a 0% share, no figure for the exempt pages", () => {
    for (const r of ROUTE_DESIGN) {
      if (["/world", "/explore", "/demo", "/studio"].includes(r.path)) expect(r.maxDarkBands, r.path).toBeNull();
      else if (r.darkShareMax === 0) expect(r.maxDarkBands, r.path).toBe(0);
      else expect(r.maxDarkBands, r.path).toBe(2);
    }
  });

  it("limits serif as 6.6 names it: editorial on home and Research/Journal, none on pricing, MCP, status and the legal pages", () => {
    const actual = Object.fromEntries(ROUTE_DESIGN.filter((r) => r.serifPolicy !== null).map((r) => [r.path, r.serifPolicy]));
    expect(actual).toEqual({
      "/": "editorial", "/research": "editorial", "/research/*": "editorial", "/journal/*": "editorial",
      "/pricing": "none", "/docs/mcp": "none", "/status": "none", "/privacy": "none", "/terms": "none", "/refunds": "none", "/subprocessors": "none",
    });
  });

  it("resolves a signature on its own route only: /docs/mcp beats /docs/*, /research does not pass it down", () => {
    expect(routeDesign("/docs/mcp")?.signature).toBe("execution-trace");
    expect(routeDesign("/docs/quickstart")?.signature).toBeNull();
    expect(routeDesign("/docs/quickstart")?.archetype).toBe("developer-reference");
    expect(routeDesign("/research")?.signature).toBe("research-folio");
    expect(routeDesign("/research/notes")?.signature).toBeNull();
    expect(routeDesign("/research/notes")?.serifPolicy).toBe("editorial");
  });
});

describe("RouteDesign manifest, V34 registry contract", () => {
  it("resolves every registry route to a design row, or lists it as an explicit exemption", () => {
    const missing = V34_ROUTES.map((r) => r.path as string).filter((path) => routeDesign(path) === undefined && !(path in V34_ROUTES_WITHOUT_DESIGN));
    expect(missing, "a registry route with no manifest row and no entry in V34_ROUTES_WITHOUT_DESIGN").toEqual([]);
  });

  it("keeps no stale exemption: an exempt path is a registry route that still resolves to nothing", () => {
    for (const path of Object.keys(V34_ROUTES_WITHOUT_DESIGN)) {
      expect(registryPaths.has(path), `${path} is not a registry route`).toBe(true);
      expect(routeDesign(path), `${path} now has a row; drop the exemption`).toBeUndefined();
      // the exemption reasons say "held": keep that claim true, or the exemption is a silent gap
      expect(V34_ROUTES.find((route) => route.path === path)?.release, `${path} is exempt as held but is not held`).toBe("held");
    }
  });
});

/* ------------------------------------------------------------------ dark bands, measured from rendered HTML */

/*
  Counted from the server-rendered HTML of each route BODY: bands and structure only. No browser, so no pixel
  area, no band heights, no 480px-of-paper-between rule of 2.4. A band is an element carrying one of the token
  surface classes that set a dark background (`tokens.module.css`: dark, connect, forest, heroHome, world),
  counted once however deeply dark surfaces nest. Small dark frames inside a section (ProofSurface, the compile
  and evidence bands, code blocks) are not surface classes and, as 2.4 says of in-section gauges, do not count.
  The footer is a light surface in the shell, outside every body, so it is excluded by construction.

  REPORT MODE. Every run prints the per-route table against the manifest's maxDarkBands. Enforced: the counter
  itself, that the class list matches the stylesheet, and a ratchet (no route above the count measured when
  this was written; lower it as bands go). NOT enforced: the manifest cap against the count, because the design
  may still move the dark/paper balance. The printed line says which routes are over it today.
*/

const DARK_SURFACES = ["dark", "connect", "forest", "heroHome", "world"] as const satisfies readonly V34Surface[];
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

function countDarkBands(html: string): number {
  const dark = new Set<string>(DARK_SURFACES.map(surfaceClass));
  const stack: boolean[] = [];
  let depth = 0;
  let bands = 0;
  for (const [, closing, tag, attrs, selfClosing] of html.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, "").matchAll(/<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g)) {
    if (closing) {
      if (stack.pop()) depth -= 1;
      continue;
    }
    if (selfClosing || VOID.has(tag!.toLowerCase())) continue;
    const isDark = (/\sclass="([^"]*)"/.exec(attrs!)?.[1] ?? "").split(/\s+/).some((c) => dark.has(c));
    if (isDark && depth === 0) bands += 1;
    if (isDark) depth += 1;
    stack.push(isDark);
  }
  return bands;
}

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
};

/** Dark bands per route body at the time of writing. A count above it fails; a lower one means lower this. */
const DARK_BAND_BASELINE: Record<Exclude<V34RouteKey, "pricing">, number> = {
  home: 2,
  platform: 1,
  world: 0,
  evidence: 2,
  changes: 0,
  autopilot: 1,
  connect: 2,
  personal: 1,
  research: 0,
  creators: 0,
  teams: 1,
  enterprise: 0,
  developers: 1,
  security: 1,
  governance: 0,
  methods: 1,
  federation: 0,
  capabilities: 0,
  compare: 0,
  studio: 0,
  solutions: 0,
  company: 1,
  contact: 0,
  compiler: 1,
  markets: 1,
  engineering: 1,
  billing: 0,
  catalog: 0,
  marketplace: 0,
  steward: 1,
  skills: 1,
  outcomes: 0,
  film: 0,
  trading: 1,
  realestate: 0,
  community: 0,
  journal: 0,
  "journal-compiler": 0,
  "journal-mcp": 0,
  "journal-revision": 0,
  "journal-markets": 0,
  "journal-property": 0,
  "journal-research": 0,
};

describe("dark bands: the counter", () => {
  const dark = surfaceClass("dark");
  const forest = surfaceClass("forest");
  const paper = surfaceClass("paper");

  it("counts sibling dark sections, counts a nested dark surface once, and ignores paper and non-surface dark frames", () => {
    expect(countDarkBands(`<main><section class="${paper}"><p>x</p></section></main>`)).toBe(0);
    expect(countDarkBands(`<main><section class="${dark} a"><br/><img src="x"/></section><section class="${paper}"></section><section class="b ${forest}"></section></main>`)).toBe(2);
    expect(countDarkBands(`<section class="${dark}"><div class="${forest}"><div class="${dark}"></div></div></section><section class="${dark}"></section>`)).toBe(2);
    expect(countDarkBands(`<section class="${paper}"><div class="proofFrame"><figure></figure></div></section>`)).toBe(0);
  });

  it("lists exactly the surfaces tokens.module.css gives a dark colour scheme", () => {
    const css = readFileSync(join(ROOT, "components", "v34", "tokens.module.css"), "utf8");
    const darkSchemeSelectors = [...css.matchAll(/([^{}]+)\{[^{}]*color-scheme:\s*dark[^{}]*\}/g)]
      .flatMap((m) => [...m[1]!.matchAll(/\.(\w+)/g)].map((c) => c[1]!));
    // `deep` (dark-theme stage 1) is the dark chrome ground of the header, drawer and footer. It is never a band in a
    // route body, so it is not counted above, but it does carry the dark scheme, so it is listed here.
    expect([...darkSchemeSelectors].sort()).toEqual([...DARK_SURFACES, "deep"].sort());
  });
});

describe("dark bands: every route body, report mode", () => {
  const measured = Object.entries(BODIES).map(([key, body]) => {
    const path = v34Route(key as V34RouteKey).path as string;
    return { key: key as Exclude<V34RouteKey, "pricing">, path, bands: countDarkBands(renderToStaticMarkup(body())), max: routeDesign(path)?.maxDarkBands };
  });

  it("covers every registry row but /pricing (a client page, not measured here)", () => {
    expect([...measured.map((m) => m.key), "pricing"].sort()).toEqual([...V34_ROUTE_KEYS].sort());
  });

  it("prints the count per route against the manifest cap, and fails only above the ratchet", () => {
    const status = (m: (typeof measured)[number]) => (m.max === undefined ? "no row" : m.max === null ? "no cap" : m.bands > m.max ? `OVER cap ${m.max}` : `within cap ${m.max}`);
    console.info(`dark bands per route body (HTML structure only, no pixel area; footer excluded; /pricing not measured):\n${measured.map((m) => `  ${m.path.padEnd(22)} ${String(m.bands).padStart(2)}  ${status(m)}`).join("\n")}`);
    console.info(`dark bands over the manifest cap today (report only): ${measured.filter((m) => m.max != null && m.bands > m.max).map((m) => `${m.path}=${m.bands}/${m.max}`).join(" ") || "none"}`);
    for (const m of measured) expect(m.bands, `${m.path}: dark bands above the ratchet`).toBeLessThanOrEqual(DARK_BAND_BASELINE[m.key]);
  });
});
