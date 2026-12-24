/*
  RouteDesign Manifest: the per-route ground, archetype, signature, dark-band cap and serif policy, as a static
  table keyed by route PATH (half the plan's routes are retained pages outside the V34 registry).

  Source: tavonel-page-master-plan-top5-2026-12-12.md, section 2 table ("전 라우트 모드 매핑") and section 3 lists.
  Nothing here is measured.

  Rules the lead fixed on 2026-12-12:
  - The footer is EXCLUDED from any dark share (it is a light surface in the shell: `--v34-green`). A share is the
    dark area of `main` over the height of `main`.
  - The palette stays V34 (#f7f8f4 paper / #102922 dark); the plan's warm paper and navy are not used.

  Dark-theme decision, 2026-12-13 (tavonel-dark-develop-plan, stage 0b): the site moves to a dark default
  surface. Palette: the lime/forest identity is kept (lime is a dot only); the ground is #0b1012 with panel
  #0e0f11; Paper (#f7f8f4) stays only for the raw-evidence viewer (source page renders, citation card
  interiors). The tokens are --v34-d-* in tokens.module.css.

  Surface and dark share, dark stage 3-8b (ratified 2026-12-14, B3=B). The plan's per-route page character
  (Paper / Hybrid / Instrument) and dark-share range were targets for a LIGHT-default site. They are gone from
  the manifest, both together, so no row can state one without the other: there is no `surface` and no
  `darkShareMin` / `darkShareMax` on any row. The dark-theme plan gives no per-route dark-default share, and none is
  invented here. What remains of the idea hangs on `ground`, not on a row field: a deep route's dark-share floor
  and paper-share cap, written in `route-design.test.ts`.

  `ground`: the ground the route's chrome paints, "paper" or "deep" (the `.deep` surface of `tokens.module.css`).
  `V34Page` reads it, so a route's ground is this one row and nothing else: a stage flips a route by changing its
  row here (stage 1 Home, then the stages listed at DEEP_GROUND below). A page outside the manifest (the 404) says
  `deep` on `PublicSitePage` itself.

  A key ending `/*` covers that path and everything below it. An exact key beats a prefix key.

  Fields follow the design review's section 5.5 interface, each null where the review and the master plan are silent:
  - `archetype`: the plan's A01..A06 lists (section 3). Routes the lists do not name stay null.
  - `signature`: the one named scene of a core-ten route (section 3 table). Only those routes have one.
  - `maxDarkBands`: section 2.4, "general page: at most 2 full-bleed dark bands"; null for the pages the
    rule exempts or does not reach (/world, /explore, working benches), 0 on the legal pages (NO_DARK_BAND).
  - `serifPolicy`: section 6.6 limits (home one headline stretch; Research and Journal editorial;
    Pricing, MCP docs, Status and the legal pages none). Anything the limits do not name is null.
  The page-level dark band COUNT is measured by `route-design.test.ts` in report mode; only a ratchet on
  today's count is enforced there, because the design may still move to another dark/paper balance.

  Server-only by where it is imported (`components/v34/shell/v34-page.tsx`, a server component), the same rule as
  `route-templates.ts`: it must not reach a client bundle (`route-design.test.ts` walks the import graph).
*/

/** What the route's chrome is drawn on: the Paper default, or the `.deep` ground (dark-theme stage 1 / 2). */
export type RouteGround = "paper" | "deep";

export type RouteArchetype =
  | "product-narrative" | "instrument-workspace" | "institutional-editorial"
  | "decision-ledger" | "developer-reference" | "ecosystem-index";

export type RouteSignature =
  | "living-atlas" | "world-observatory" | "evidence-workbench" | "plan-ledger" | "revision-trace"
  | "research-folio" | "trust-ledger" | "execution-trace" | "revision-timeline" | "evidence-lens";

export type SerifPolicy = "none" | "editorial";

export interface RouteDesign {
  /** Exact path, or `/base/*` for the base path and everything below it. No trailing slash except `/`. */
  readonly path: string;
  /** The ground `V34Page` draws the route's header and footer on. Every row declares it; there is no null. */
  readonly ground: RouteGround;
  /** Plan A01..A06 membership; null where the plan's archetype lists do not name the route. */
  readonly archetype: RouteArchetype | null;
  /** The route's single named signature scene (core ten only); null for every other route. */
  readonly signature: RouteSignature | null;
  /** Most full-bleed dark bands; null where the 2.4 rule exempts the page or is silent. */
  readonly maxDarkBands: number | null;
  /** Where serif type may appear on the route; null where the 6.6 limits are silent. */
  readonly serifPolicy: SerifPolicy | null;
}

/* The routes the manifest names. Order is the row order (`DEEP_PLAN` in the test follows it). Comments give the plan line each group came from; the deep-since notes are in DEEP_GROUND below. */
const PATHS: readonly string[] = [
  "/", // plan line 117: brand and discovery
  "/world", // line 118
  "/explore", "/demo", // line 119
  "/platform", "/compiler", "/methods", "/capabilities", // line 120
  "/evidence", "/changes", // line 121
  "/engineering", // line 122, split out
  "/research", "/research/*", "/research/notes", // line 122: /research/notes is an exact row beside /research/*
  "/connect", "/developers", // line 123
  // Held connect children (stage 3-7a): real pages the plan names in no table; the rows exist so their chrome ground is declared deep like the body they render.
  "/connect/agent", "/connect/device",
  "/skills", // line 123, held (stays paper)
  "/api", "/cookbooks", "/cookbooks/*", // line 123; /cookbooks/*: the six cookbook pages below the index
  "/security", // line 124
  "/trust", "/benchmarks", "/evaluation", "/reproducibility", // line 124
  "/status", "/changelog", // line 125
  "/pricing", "/billing", // line 126; /billing split off it at stage 3-7b
  "/docs/*", "/docs/mcp", "/guide", "/sources", // line 127 (/docs/mcp: its own signature)
  "/journal", "/journal/*", "/company", "/contact", // line 128, split out at stage 3-7b; /journal has an exact row so DEEP_GROUND can name the index
  "/community", // line 128, held (stays paper)
  "/privacy", "/terms", "/refunds", "/subprocessors", // line 129: legal; deep since stage 3.3, maxDarkBands 0 via NO_DARK_BAND
  // 3-4: the GDP.pdf result page is in no plan table or archetype list; it is a retained page under /benchmarks (F4).
  "/benchmarks/gdp-pdf",
  // The three worked benchmark cases; like the row above, named by no plan table.
  "/benchmarks/cases",
  // Named by archetype in plan lines 150 (A01 narrative, A02 instrument workspace, A03 editorial, A04 decision ledger, A06 index).
  "/solutions/*", "/markets", "/personal", "/outcomes", "/enterprise", // A01
  "/studio", // A02
  "/governance", "/steward", // A03
  "/compare", "/teams", // A04
  "/catalog", "/marketplace", "/federation", // A06
];

/* Plan section 3 (A01..A06 lists). `/` `/demo` `/evidence` `/changes` `/contact` are in none of them. */
const ARCHETYPES: Readonly<Record<RouteArchetype, readonly string[]>> = {
  "product-narrative": ["/platform", "/compiler", "/methods", "/capabilities", "/solutions/*", "/markets", "/personal", "/outcomes", "/enterprise"],
  "instrument-workspace": ["/world", "/explore", "/studio"],
  "institutional-editorial": [
    "/engineering", "/research", "/research/*", "/research/notes", "/security", "/trust", "/evaluation", "/benchmarks", "/reproducibility",
    "/company", "/journal", "/journal/*", "/governance", "/steward", "/privacy", "/terms", "/refunds", "/subprocessors",
  ],
  "decision-ledger": ["/pricing", "/billing", "/compare", "/status", "/changelog", "/teams"],
  "developer-reference": ["/docs/*", "/docs/mcp", "/api", "/developers", "/connect", "/guide", "/cookbooks", "/cookbooks/*", "/skills"],
  "ecosystem-index": ["/catalog", "/marketplace", "/federation", "/sources", "/community"],
};

/* Plan section 3 table, the ten core routes. */
const SIGNATURES: Readonly<Record<string, RouteSignature>> = {
  "/": "living-atlas", "/world": "world-observatory", "/explore": "evidence-workbench", "/pricing": "plan-ledger",
  "/engineering": "revision-trace", "/research": "research-folio", "/security": "trust-ledger",
  "/docs/mcp": "execution-trace", "/changelog": "revision-timeline", "/evidence": "evidence-lens",
};

/* The routes drawn on the deep ground. Dark-theme stage 1 shipped Home (chrome); stage 3.1 flips its body bands deep end to end (no new path: "/" is already here, and no paper surface remains on Home); stage 2.1 flips /compare end to end (the pilot); stage 2.2 flips the retained reading pages /benchmarks and /guide; stage 2.4 flips the /explore stage; stage 2.3 flips /pricing; stage 3-2 flips the developer reference (/docs/*, /docs/mcp, /api, /cookbooks and the /cookbooks/* prefix row) and /changelog; stage 3.3 flips the trust and legal reading pages (/trust, /status, /privacy, /terms, /refunds, /subprocessors); stage 3-4 flips /evaluation, /reproducibility, /sources, /research/notes, /demo and /benchmarks/gdp-pdf; stage 3-5 flips /platform, /compiler, /methods and /capabilities; stage 3-6a flips /solutions/* (the hub and its five slug pages), /markets, /personal and /enterprise (/outcomes stays paper); stage 3-6b flips /security, /evidence, /changes and /engineering; stage 3-7a flips /connect, /developers, /world, /studio and /research (with /research/*, so /research/program stays deep alongside the notes row stage 3-4 made deep; /skills stays paper), plus the held /connect/agent and /connect/device rows; stage 3-7b flips /company, /contact, /journal (with /journal/*, so every article row is deep; the held /community split off the editorial row stays paper) and /billing; dark batch 2 flips /federation, /teams, /outcomes and /governance (the held /teams keeps its one "connect" band; /outcomes no longer stays paper); the stage that flips a route adds its path here. */
const DEEP_GROUND = ["/", "/compare", "/benchmarks", "/guide", "/explore", "/pricing", "/docs/*", "/docs/mcp", "/api", "/cookbooks", "/cookbooks/*", "/changelog", "/trust", "/status", "/privacy", "/terms", "/refunds", "/subprocessors", "/evaluation", "/reproducibility", "/sources", "/research/notes", "/demo", "/benchmarks/gdp-pdf", "/benchmarks/cases", "/platform", "/compiler", "/methods", "/capabilities", "/solutions/*", "/markets", "/personal", "/enterprise", "/security", "/evidence", "/changes", "/engineering", "/connect", "/developers", "/world", "/studio", "/research", "/research/*", "/connect/agent", "/connect/device", "/company", "/contact", "/journal", "/journal/*", "/billing", "/federation", "/teams", "/outcomes", "/governance"];

/* Section 2.4: "/world, /explore and the real workbenches are exempt from the length rules". /demo shares /explore's
   plan row but is not named by the exemption, so it is left null (unspecified) rather than guessed either way. */
const DARK_BAND_EXEMPT = ["/world", "/explore", "/demo", "/studio"];
const GENERAL_MAX_DARK_BANDS = 2;
/* The legal pages: no room for a band. This was derived from a 0% dark-share row; with the share gone it is the same statement, listed. They are deep since stage 3.3 and the 0 is DECLARED-PENDING, not a measurement; whether it becomes the general 2 is a separate decision, not taken here. */
const NO_DARK_BAND = ["/privacy", "/terms", "/refunds", "/subprocessors"];

/* Plan section 6.6 serif limits, by named route only. */
const SERIF: Readonly<Record<SerifPolicy, readonly string[]>> = {
  editorial: ["/", "/research", "/research/*", "/research/notes", "/journal", "/journal/*"],
  none: ["/pricing", "/docs/mcp", "/status", "/privacy", "/terms", "/refunds", "/subprocessors"],
};

const lookup = <T extends string>(table: Readonly<Record<T, readonly string[]>>, path: string): T | null =>
  (Object.keys(table) as T[]).find((key) => table[key].includes(path)) ?? null;

export const ROUTE_DESIGN: readonly RouteDesign[] = PATHS.map((path) => ({
  path,
  archetype: lookup(ARCHETYPES, path),
  ground: DEEP_GROUND.includes(path) ? "deep" : "paper",
  signature: SIGNATURES[path] ?? null,
  maxDarkBands: DARK_BAND_EXEMPT.includes(path) ? null : NO_DARK_BAND.includes(path) ? 0 : GENERAL_MAX_DARK_BANDS,
  serifPolicy: lookup(SERIF, path),
}));

/* The side tables above, for the test that proves every key names a row (a typo would otherwise be silent). */
export const ROUTE_DESIGN_SIDE_TABLE_KEYS: readonly string[] = [
  ...Object.values(ARCHETYPES).flat(), ...Object.keys(SIGNATURES), ...DARK_BAND_EXEMPT, ...NO_DARK_BAND, ...Object.values(SERIF).flat(), ...DEEP_GROUND,
];

/*
  V34 registry routes the plan names in no table and no archetype list. All are held routes. A registry
  route is either resolved by `routeDesign` or listed here with the reason; `route-design.test.ts` proves
  both halves, so a new route cannot ship in neither.

  Releasing a held route is one PR that does all four, or none: (1) a PATHS row here, (2) its path in DEEP_GROUND,
  (3) the body flipped to the deep surface, (4) the path in `DEEP_PLAN` and in the e2e deep path loops. A row
  alone would draw the chrome deep over a paper body; a body alone would leave the chrome on paper.
*/
export const V34_ROUTES_WITHOUT_DESIGN: Readonly<Record<string, string>> = {
  "/autopilot": "held; the plan lists no row or archetype for it",
  "/creators": "held; the plan lists no row or archetype for it",
  "/film": "held; the plan lists no row or archetype for it",
  "/trading": "held; the plan lists no row or archetype for it",
  "/realestate": "held; the plan lists no row or archetype for it",
};

const EXACT = new Map(ROUTE_DESIGN.filter((r) => !r.path.endsWith("/*")).map((r) => [r.path, r]));
const PREFIX = ROUTE_DESIGN.filter((r) => r.path.endsWith("/*")).map((r) => ({ base: r.path.slice(0, -2), design: r }));

/** The design row for a pathname (query, hash and a trailing slash ignored), or undefined if the table has none. */
export function routeDesign(pathname: string): RouteDesign | undefined {
  const path = pathname.replace(/[?#].*$/, "").replace(/(.)\/+$/, "$1");
  return EXACT.get(path) ?? PREFIX.find(({ base }) => path === base || path.startsWith(`${base}/`))?.design;
}
