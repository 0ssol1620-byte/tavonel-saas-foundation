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
import { surfaceClass, V34_SURFACES, type V34Surface } from "@/components/v34/ui/surface";
import { activationPolicy } from "@/lib/activation-policy";
import { DOCS_SECTIONS } from "@/lib/docs-content";
import { sampleEvidencePage } from "@/lib/evidence-regions";
import { reach } from "./import-graph";
import { ROUTE_DESIGN, ROUTE_DESIGN_SIDE_TABLE_KEYS, V34_ROUTES_WITHOUT_DESIGN, routeDesign, type RouteDesign, type RouteGround } from "./route-design";
import { V34_ROUTE_KEYS, V34_ROUTES, v34Route, type V34RouteKey } from "./routes";

const ROOT = join(__dirname, "..", "..");
const SELF = "lib/v34/route-design.ts";

/* The page master plan's section 2 table (lines 117-129), written out independently of the module.
   Option A (ratified 2026-12-14): a row on the deep ground is retired from this table to SILENT below; the four legal rows are the one exception and keep the explicit 0-0.
   path -> [surface, dark min %, dark max %]. Footer excluded (lead decision, 2026-12-12). */
const PLAN: Record<string, readonly ["paper" | "mixed" | "instrument", number, number]> = {};
function plan(paths: string[], surface: "paper" | "mixed" | "instrument", min: number, max: number) {
  for (const path of paths) PLAN[path] = [surface, min, max];
}
// "/world" is deep since 3-7a: retired (option A)
// "/" "/explore" and (3-4) "/demo" are deep: retired (option A)
// "/platform" "/compiler" "/methods" "/capabilities" are deep since 3-5: retired (option A)
// "/evidence" "/changes" and "/engineering" are deep since 3-6b: retired (option A)
// "/research" "/research/*" are deep since 3-7a: retired (option A)
plan(["/skills"], "paper", 20, 35); // "/connect" "/developers" (3-7a), "/api" "/cookbooks" "/cookbooks/*" are deep: retired (option A)
// "/security" (3-6b), "/trust" "/benchmarks" and (3-4) "/evaluation" "/reproducibility" are deep: retired (option A)
// "/pricing" and (3-7b) "/billing" are deep: retired (option A)
// "/docs/*" "/docs/mcp" "/guide" and (3-4) "/sources" are deep: retired (option A)
plan(["/community"], "paper", 0, 10); // "/journal" "/journal/*" "/company" "/contact" (3-7b), "/status" "/changelog" are deep: retired (option A)
plan(["/privacy", "/terms", "/refunds", "/subprocessors"], "paper", 0, 0); // deep since 3.3, explicit 0-0 KEPT (option A exception, declared pending)

/* Named in a plan archetype, given no mode and no ratio: the table says null, it does not guess. */
const SILENT = [
  "/solutions/*", "/markets", "/personal", "/outcomes", "/enterprise", "/studio", "/governance", "/steward",
  "/compare", "/teams", "/catalog", "/marketplace", "/federation",
  // Option A: every deep row except the legal four. Countable: DEEP_PLAN minus the legal four, below.
  "/", "/explore", "/api", "/cookbooks", "/cookbooks/*", "/trust", "/benchmarks", "/status", "/changelog", "/pricing", "/docs/*", "/docs/mcp", "/guide",
  "/demo", "/evaluation", "/reproducibility", "/sources", "/research/notes", "/benchmarks/gdp-pdf",
  "/platform", "/compiler", "/methods", "/capabilities",
  "/evidence", "/changes", "/engineering", "/security",
  "/world", "/connect", "/developers", "/research", "/research/*",
  "/connect/agent", "/connect/device", // held connect children (stage 3-7a): in no plan table, so null, not guessed
  "/billing", "/journal", "/journal/*", "/company", "/contact",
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
    expect(routeDesign("/")?.darkShareMax).toBeNull(); // deep since stage 1, option A
    expect(routeDesign("/billing/")?.darkShareMax).toBeNull(); // deep since 3-7b, option A
    expect(routeDesign("/pricing/")?.path).toBe("/pricing");
    expect(routeDesign("/docs?x=1")?.path).toBe("/docs/*");
    expect(routeDesign("/docs/mcp#top")?.path).toBe("/docs/mcp");
    expect(routeDesign("/research/notes")?.darkShareMax).toBeNull(); // deep since 3-4, exact row beside /research/*
    expect(routeDesign("/research/program")?.darkShareMax).toBeNull(); // via the /research/* row, deep since 3-7a
    expect(routeDesign("/journal/compiler")?.darkShareMax).toBeNull(); // via the /journal/* row, deep since 3-7b
    expect(routeDesign("/journal")?.path).toBe("/journal"); // the exact row beside the prefix row, so DEEP_GROUND can name the index
    expect(routeDesign("/community")?.darkShareMax).toBe(10); // split off the editorial row, held paper
    expect(routeDesign("/solutions/legal")?.surface).toBeNull();
    expect(routeDesign("/cookbooks/documents-to-grounded-work")?.path).toBe("/cookbooks/*");
    expect(routeDesign("/cookbooks")?.path).toBe("/cookbooks");
    expect(routeDesign("/connect/agent")?.ground).toBe("deep"); // exact held row since stage 3-7a
    expect(routeDesign("/connect/unknown")).toBeUndefined();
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
  "institutional-editorial": ["/engineering", "/research", "/research/*", "/research/notes", "/security", "/trust", "/evaluation", "/benchmarks", "/reproducibility", "/company", "/journal", "/journal/*", "/governance", "/steward", "/privacy", "/terms", "/refunds", "/subprocessors"],
  "decision-ledger": ["/pricing", "/billing", "/compare", "/status", "/changelog", "/teams"],
  "developer-reference": ["/docs/*", "/docs/mcp", "/api", "/developers", "/connect", "/guide", "/cookbooks", "/cookbooks/*", "/skills"],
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
    expect(ROUTE_DESIGN.filter((r) => r.archetype === null).map((r) => r.path).sort()).toEqual(["/", "/benchmarks/gdp-pdf", "/changes", "/connect/agent", "/connect/device", "/contact", "/demo", "/evidence"]);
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
      "/": "editorial", "/research": "editorial", "/research/*": "editorial", "/research/notes": "editorial", "/journal": "editorial", "/journal/*": "editorial",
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

/* Dark-theme stage 2.0. The ground a route's chrome is drawn on, written out independently of the module:
   stage 1 made Home a deep row (chrome; stage 3.1 takes its body bands deep, the source-record evidence inset staying
   Paper - no new entry below, "/" is already first), stage 2.1 made /compare the first whole-page deep row, stage 2.2 the two
   retained reading pages /benchmarks and /guide, stage 2.4 the /explore stage, stage 2.3 /pricing, stage 3-2 the developer reference (/docs/*, /docs/mcp, /api, /cookbooks, /cookbooks/*) and /changelog, stage 3.3 the trust and legal reading pages, stage 3-4 /demo, /evaluation, /reproducibility, /sources, /research/notes and /benchmarks/gdp-pdf, stage 3-5 /platform, /compiler, /methods and /capabilities, stage 3-6a /solutions/*, /markets, /personal and /enterprise, stage 3-6b /security, /evidence, /changes and /engineering, stage 3-7a /connect, /developers, /world, /studio, /research and /research/* plus the held /connect/agent and /connect/device rows, stage 3-7b /company, /contact, /journal, /journal/* and /billing (the held /community split off the editorial row stays paper). A later stage that flips a route changes this list and the row together. */
const DEEP_PLAN = [
  "/", "/world", "/explore", "/demo", "/platform", "/compiler", "/methods", "/capabilities", "/evidence", "/changes", "/engineering", "/research", "/research/*", "/research/notes", "/connect", "/developers", "/connect/agent", "/connect/device", "/api", "/cookbooks", "/cookbooks/*", "/security", "/trust", "/benchmarks", "/evaluation",
  "/reproducibility", "/status", "/changelog", "/pricing", "/billing", "/docs/*", "/docs/mcp", "/guide", "/sources", "/journal", "/journal/*", "/company", "/contact", "/privacy", "/terms",
  "/refunds", "/subprocessors", "/benchmarks/gdp-pdf", "/solutions/*", "/markets", "/personal", "/enterprise", "/studio", "/compare",
]; // the manifest's own row order; 49 rows (/solutions/* .. /studio are the silent A01 rows, so they sit before /compare; /outcomes, between /personal and /enterprise there, stays paper)

describe("RouteDesign manifest, ground (dark-theme stage 2.0)", () => {
  it("declares paper or deep on every row: there is no row without a ground", () => {
    for (const r of ROUTE_DESIGN) expect(["paper", "deep"], r.path).toContain(r.ground);
  });

  it("is deep exactly where the stage that flipped it says, and paper everywhere else", () => {
    expect(ROUTE_DESIGN.filter((r) => r.ground === "deep").map((r) => r.path)).toEqual(DEEP_PLAN);
    expect(routeDesign("/")?.ground).toBe("deep");
    expect(routeDesign("/compare")?.ground).toBe("deep");
    expect(routeDesign("/benchmarks")?.ground).toBe("deep");
    expect(routeDesign("/guide")?.ground).toBe("deep");
    expect(routeDesign("/explore")?.ground).toBe("deep");
    expect(routeDesign("/pricing")?.ground).toBe("deep");
    // stage 3-2: a prefix row carries every docs section and every cookbook page; /docs/mcp and /cookbooks are exact rows beside them
    for (const path of ["/docs", "/docs/quickstart", "/docs/mcp", "/api", "/cookbooks", "/cookbooks/documents-to-grounded-work", "/changelog"]) {
      expect(routeDesign(path)?.ground, path).toBe("deep");
    }
    for (const path of ["/trust", "/status", "/privacy", "/terms", "/refunds", "/subprocessors"]) expect(routeDesign(path)?.ground, path).toBe("deep");
    for (const path of ["/evaluation", "/reproducibility", "/sources", "/research/notes", "/demo", "/benchmarks/gdp-pdf"]) expect(routeDesign(path)?.ground, path).toBe("deep"); // stage 3-4
    for (const path of ["/platform", "/compiler", "/methods", "/capabilities"]) expect(routeDesign(path)?.ground, path).toBe("deep"); // stage 3-5
    for (const path of ["/solutions", "/solutions/knowledge-graph", "/markets", "/personal", "/enterprise"]) expect(routeDesign(path)?.ground, path).toBe("deep"); // stage 3-6a: the /* row covers the slug pages
    for (const path of ["/security", "/evidence", "/changes", "/engineering"]) expect(routeDesign(path)?.ground, path).toBe("deep"); // stage 3-6b
    for (const path of ["/world", "/connect", "/developers", "/studio", "/research", "/research/program"]) expect(routeDesign(path)?.ground, path).toBe("deep"); // stage 3-7a: /research/program through the /research/* row
    for (const path of ["/connect/agent", "/connect/device"]) expect(routeDesign(path)?.ground, path).toBe("deep"); // stage 3-7a: held rows, declared so the chrome ground matches the body
    for (const path of ["/company", "/contact", "/journal", "/journal/compiler", "/journal/markets", "/billing"]) expect(routeDesign(path)?.ground, path).toBe("deep"); // stage 3-7b: /journal/* covers every article, held ones included
    // not flipped: /community (held, split off the editorial row) and /skills (held) stay paper plan rows; /teams and /outcomes are other stages
    for (const path of ["/community", "/teams", "/outcomes", "/skills"]) {
      expect(routeDesign(path)?.ground, path).toBe("paper");
    }
  });

  it("retires the light-era numbers on deep rows (option A) and keeps the explicit legal 0-0, so no deep row is silent by accident", () => {
    expect(routeDesign("/")).toMatchObject({ ground: "deep", surface: null, darkShareMin: null, darkShareMax: null, maxDarkBands: 2 });
    expect(routeDesign("/compare")).toMatchObject({ surface: null, darkShareMin: null, darkShareMax: null, maxDarkBands: 2 });
    // every deep row is silent except the four legal rows, which keep the explicit cap (declared pending, not a measurement)
    const LEGAL = ["/privacy", "/terms", "/refunds", "/subprocessors"];
    expect(DEEP_PLAN.filter((path) => !SILENT.includes(path))).toEqual(LEGAL);
    for (const path of LEGAL) expect(routeDesign(path), path).toMatchObject({ ground: "deep", surface: "paper", darkShareMin: 0, darkShareMax: 0, maxDarkBands: 0 });
    // the unflipped sibling keeps its plan row
    expect(routeDesign("/community")).toMatchObject({ ground: "paper", surface: "paper", darkShareMin: 0, darkShareMax: 10, maxDarkBands: 2 });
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
/* The light band classes. `nestedLight` (an evidence inset inside a dark band) and `deep` (the ground itself, never a band in a body)
   are in neither list: a band is a full-bleed section painted against the page's ground. */
const LIGHT_SURFACES = ["paper", "light", "green", "cases", "routeFoot", "bridge", "final"] as const satisfies readonly V34Surface[];
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

function countBands(html: string, surfaces: readonly V34Surface[]): number {
  const dark = new Set<string>(surfaces.map(surfaceClass));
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

const countDarkBands = (html: string) => countBands(html, DARK_SURFACES);
const countLightBands = (html: string) => countBands(html, LIGHT_SURFACES);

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
  home: 1, // the hero (heroHome); the connect band went deep in dark-theme stage 3.1
  platform: 1,
  world: 0,
  evidence: 0,
  changes: 0,
  autopilot: 1,
  connect: 2,
  personal: 0,
  research: 0,
  creators: 0,
  teams: 1,
  enterprise: 0,
  developers: 1,
  security: 0,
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
  markets: 0,
  engineering: 0,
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
    // `site` (dark-theme stage 2.1) is the document rule `html:has(.site[data-v34-chrome="deep"])`: the root of a page whose
    // RouteDesign ground is deep carries the dark scheme (scrollbar, overscroll). It is a rule on the document, not a band surface.
    expect([...darkSchemeSelectors].sort()).toEqual([...DARK_SURFACES, "deep", "site"].sort());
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

/* ------------------------------------------------------------------ inversion-aware metrics (dark-theme stage 2.0) */

/*
  Q2 (lead, 2026-12-13): the light-default metrics are inverted by the route's `ground`, not kept as numbers.
  - dark share: a FLOOR on a deep route (plan 2.4's dark-share range is the paper-ground reading and still applies there);
  - paper share: a CAP on a deep route, measured outside verbatim evidence (an evidence inset is excluded from numerator and denominator);
  - band cap: the same geometry, counted against the ground: dark bands on a paper route, LIGHT bands on a deep one.

  NOTHING HERE IS MEASURED YET. These are functions over areas a caller supplies; no page is passed to them, because the
  repository has no browser measurement of dark share or paper area (the band count above is HTML structure only) and no
  route's BODY is on the deep ground yet (Home's chrome is; its bands are still the paper-default ones counted above). The two
  numbers below are the lead's Q2 figures, to be confirmed against the first stage-1 page measured in a browser BEFORE 2.1:
  if that measurement contradicts them they come back to the lead, they are not loosened here.
*/
const DEEP_DARK_SHARE_FLOOR = 90; // percent; Q2 lead figure, to be set from stage-1 measurement
const DEEP_PAPER_SHARE_CAP = 10; // percent, outside verbatim evidence; Q2 lead figure, to be set from stage-1 measurement

type Colour = "dark" | "light";
/** Areas of `main` in one unit (px of height at one width). `evidence` is the part of `paper` that is a verbatim evidence inset. */
interface Areas { readonly dark: number; readonly paper: number; readonly evidence: number }

/** The band colour a route's cap counts: the colour against its ground. */
const offGround = (ground: RouteGround): Colour => (ground === "deep" ? "light" : "dark");
const bandsAgainstGround = (html: string, ground: RouteGround): number => (offGround(ground) === "dark" ? countDarkBands(html) : countLightBands(html));
/** The cap keeps the manifest's geometry (`maxDarkBands`, null where the 2.4 rule exempts the page) and names the colour it now counts. */
const bandCap = (design: Pick<RouteDesign, "ground" | "maxDarkBands">): { colour: Colour; max: number | null } => ({ colour: offGround(design.ground), max: design.maxDarkBands });

/** Dark and paper share of `main`, percent, with the evidence inset left out of both numerator and denominator. */
function shares({ dark, paper, evidence }: Areas): { dark: number; paper: number } {
  if (dark < 0 || paper < 0 || evidence < 0 || evidence > paper) throw new RangeError("areas must be non-negative and the evidence inset part of the paper area");
  const outside = paper - evidence;
  const total = dark + outside;
  if (total === 0) throw new RangeError("no area outside verbatim evidence to measure");
  return { dark: (100 * dark) / total, paper: (100 * outside) / total };
}

/** What a route's measured areas break: the plan's dark-share range on a paper ground, the floor and the cap on a deep one. */
function shareFindings(design: Pick<RouteDesign, "ground" | "darkShareMin" | "darkShareMax">, areas: Areas): string[] {
  const got = shares(areas);
  if (design.ground === "deep") {
    return [
      ...(got.dark < DEEP_DARK_SHARE_FLOOR ? [`dark share ${got.dark.toFixed(1)}% is under the ${DEEP_DARK_SHARE_FLOOR}% floor`] : []),
      ...(got.paper > DEEP_PAPER_SHARE_CAP ? [`paper share ${got.paper.toFixed(1)}% is over the ${DEEP_PAPER_SHARE_CAP}% cap`] : []),
    ];
  }
  const { darkShareMin: min, darkShareMax: max } = design;
  return min === null || max === null ? [] : got.dark < min || got.dark > max ? [`dark share ${got.dark.toFixed(1)}% is outside the plan's ${min}-${max}%`] : [];
}

describe("inversion-aware metrics, parameterised by the route's declared ground", () => {
  const paper = surfaceClass("paper");
  const dark = surfaceClass("dark");
  const html = `<main><section class="${paper}"></section><section class="${paper}"></section><section class="${dark}"></section><div class="${surfaceClass("nestedLight")}"></div></main>`;

  it("classifies every surface class once: dark band, light band, the deep ground or an evidence inset", () => {
    expect([...DARK_SURFACES, ...LIGHT_SURFACES, "nestedLight", "deep"].sort()).toEqual([...V34_SURFACES].sort());
  });

  it("counts the bands against the route's ground: dark on paper, light on deep; an evidence inset is neither", () => {
    expect(countLightBands(html)).toBe(2);
    expect(bandsAgainstGround(html, "paper")).toBe(1);
    expect(bandsAgainstGround(html, "deep")).toBe(2);
    expect(bandsAgainstGround(`<main><section class="${surfaceClass("deep")}"></section></main>`, "deep")).toBe(0);
  });

  it("keeps the manifest's cap geometry and only changes the colour it counts", () => {
    for (const r of ROUTE_DESIGN) expect(bandCap(r), r.path).toEqual({ colour: r.ground === "deep" ? "light" : "dark", max: r.maxDarkBands });
    expect(bandCap({ ground: "deep", maxDarkBands: null })).toEqual({ colour: "light", max: null });
  });

  it("leaves the evidence inset out of both numerator and denominator", () => {
    expect(shares({ dark: 900, paper: 100, evidence: 0 })).toEqual({ dark: 90, paper: 10 });
    expect(shares({ dark: 900, paper: 400, evidence: 300 })).toEqual({ dark: 90, paper: 10 });
    expect(() => shares({ dark: 1, paper: 1, evidence: 2 })).toThrow(RangeError);
    expect(() => shares({ dark: 0, paper: 5, evidence: 5 })).toThrow(RangeError);
  });

  it("holds a deep route to the floor and the cap, and a paper route to the plan's range", () => {
    const deep = { ground: "deep", darkShareMin: null, darkShareMax: null } as const;
    expect(shareFindings(deep, { dark: 900, paper: 100, evidence: 0 })).toEqual([]);
    expect(shareFindings(deep, { dark: 900, paper: 700, evidence: 600 })).toEqual([]);
    expect(shareFindings(deep, { dark: 800, paper: 200, evidence: 0 })).toEqual([expect.stringContaining("under the 90% floor"), expect.stringContaining("over the 10% cap")]);
    // CM1: after stage 3-7b no LIVE route keeps a numeric plan range on the paper ground ( /skills and /community are the only such rows and both are held ), so the example is a literal row like `deep` above, not a route that a later flip would break. The range is /skills' 20-35, not a 0-10, so the under-the-minimum arm runs as well as the over-the-maximum one.
    const paperRange = { ground: "paper", darkShareMin: 20, darkShareMax: 35 } as const; // the plan's 20-35% range, as the held /skills row carries it
    expect(shareFindings(paperRange, { dark: 25, paper: 75, evidence: 0 })).toEqual([]);
    expect(shareFindings(paperRange, { dark: 5, paper: 95, evidence: 0 })).toEqual([expect.stringContaining("outside the plan's 20-35%")]);
    expect(shareFindings(paperRange, { dark: 50, paper: 50, evidence: 0 })).toEqual([expect.stringContaining("outside the plan's 20-35%")]);
    expect(shareFindings(routeDesign("/teams")!, { dark: 50, paper: 50, evidence: 0 }), "a silent paper row has no range to break").toEqual([]);
    expect(shareFindings(routeDesign("/compare")!, { dark: 50, paper: 50, evidence: 0 }), "a silent deep row still answers to the floor and the cap").toEqual([expect.stringContaining("under the 90% floor"), expect.stringContaining("over the 10% cap")]);
  });

  it("holds the first deep body (/compare, stage 2.1) to its ground: no light band, within the cap counted against the ground", () => {
    const html = renderToStaticMarkup(BODIES.compare());
    const { colour, max } = bandCap(routeDesign("/compare")!);
    expect(colour).toBe("light");
    expect(countLightBands(html)).toBe(0);
    expect(bandsAgainstGround(html, "deep")).toBeLessThanOrEqual(max!);
    expect(countDarkBands(html), "a dark scene band would be a second ground inside the deep one").toBe(0);
  });

  it("holds the Home body (stage 3.1) to its ground: no light band, the hero the one dark scene (D6), paper only as an evidence inset", () => {
    const html = renderToStaticMarkup(BODIES.home());
    expect(bandCap(routeDesign("/")!).colour).toBe("light");
    expect(countLightBands(html), "no paper, light, green, cases, bridge or final band under the deep ground").toBe(0);
    expect(countDarkBands(html), "the hero keeps its green radial (D6); every other band is the deep ground").toBe(1);
    // The one paper surface left is the source record under the compile window, marked as the evidence original it is.
    expect(html.split(surfaceClass("nestedLight")).length - 1).toBe(1);
    expect(html).toMatch(new RegExp(`class="[^"]*${surfaceClass("nestedLight")}[^"]*"[^>]*data-evidence-inset=""`));
  });
});
