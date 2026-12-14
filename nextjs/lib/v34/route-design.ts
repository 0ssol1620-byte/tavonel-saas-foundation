/*
  RouteDesign Manifest (draft): the page master plan's per-route surface and dark budget, as a static
  table keyed by route PATH (half the plan's routes are retained pages outside the V34 registry).

  Source: tavonel-page-master-plan-top5-2026-12-12.md, section 2 table ("전 라우트 모드 매핑"), lines 115-129.
  Nothing here is measured: the numbers are the plan's targets, not a reading of today's pages.

  Rules the lead fixed on 2026-12-12:
  - The footer is EXCLUDED from the dark share (it is now a light surface:
    `--v34-green`). The share is the dark area of `main` over the height of `main`.
  - The palette stays V34 (#f7f8f4 paper / #102922 dark); the plan's warm paper and navy are not used.

  Dark-theme decision, 2026-12-13 (tavonel-dark-develop-plan, stage 0b): the site moves to a dark default
  surface in later stages. Palette: the lime/forest identity is kept (lime is a dot only); the ground is
  #08090a with panel #0e0f11; Paper (#f7f8f4) stays only for the raw-evidence viewer (source page renders,
  citation card interiors). The tokens exist as --v34-d-* in tokens.module.css and nothing reads them yet.
  The table below is NOT changed by this decision: its surface and dark-share numbers are still the
  2026-12-12 plan's TARGETS for a light-default site. The dark-theme plan gives no per-route dark-default
  share and no band cap, so none is invented here: every such number stays as it is, or null where the
  plan was silent. When a later stage fixes a dark-default share, it lands as new numbers with their source
  in this table and in `route-design.test.ts` together; the 50% test below ("paper < 50, instrument >= 50")
  describes the light-default reading and is the line that stage will have to move on purpose.
  - The ratio is checked by a unit test only (`route-design.test.ts`), no e2e.

  `ground` (dark-theme stage 2.0): the ground the route's chrome paints, "paper" or "deep" (the `.deep`
  surface of `tokens.module.css`). It is a different axis from `surface`: `surface` is the plan's page
  character and dark-share budget (a light-default reading, unchanged), `ground` is what the page is
  actually drawn on. `V34Page` reads it, so a route's ground is this one row and nothing else: stage 1
  made Home a deep row (chrome only; stage 3.1 takes its body bands deep too, the source-record
  evidence inset staying Paper), stage 2.1 makes /compare the first whole-page deep row, stage 2.2
  /benchmarks and /guide (retained pages that pass `path` to `PublicSitePage`); a later
  stage flips a route by changing its row here. Nothing in this
  table says how much of a body is dark; the dark share and band cap above are untouched by it.

  `surface` is the PAGE character (plan: Paper / Hybrid / Instrument), not a band's colour class.
  `null` means the plan is silent for that route: it lists the route in an archetype but gives it no
  mode or ratio. A null is never to be filled by guessing.

  A key ending `/*` covers that path and everything below it. An exact key beats a prefix key.

  Fields beyond surface and dark share follow the design review's section 5.5 interface
  (`RouteDesign { archetype, surface, signature, maxDarkBands, darkRatioTarget, serifPolicy }`), each
  null where the review and the master plan are silent:
  - `archetype`: the plan's A01..A06 lists (section 3). Routes the lists do not name stay null.
  - `signature`: the one named scene of a core-ten route (section 3 table). Only those routes have one.
  - `maxDarkBands`: section 2.4, "general page: at most 2 full-bleed dark bands"; null for the pages the
    rule exempts or does not reach (/world, /explore, working benches), 0 where the dark share is 0%.
  - `serifPolicy`: section 6.6 limits (home one headline stretch; Research and Journal editorial;
    Pricing, MCP docs, Status and the legal pages none). Anything the limits do not name is null.
  - `darkRatioTarget` of the review is `darkShareMin`/`darkShareMax` here, in percent.
  - the review's `surface: "hybrid"` is `"mixed"` here (the draft's name, kept).
  The page-level dark band COUNT is measured by `route-design.test.ts` in report mode; only a ratchet on
  today's count is enforced there, because the design may still move to another dark/paper balance.

  Server-only by where it is imported (`components/v34/shell/v34-page.tsx`, a server component), the same rule as
  `route-templates.ts`: it must not reach a client bundle (`route-design.test.ts` walks the import graph).
*/

/* Design-document terms: surface "mixed" = the design's "hybrid"; darkShareMin/Max = its "darkRatioTarget" range. Names kept from the draft to avoid churn (Muse, 2026-12-13). */
export type RouteSurface = "paper" | "instrument" | "mixed";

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
  /** Plan "Paper" / "Hybrid" / "Instrument 중심"; null where the plan is silent. */
  readonly surface: RouteSurface | null;
  /** The ground `V34Page` draws the route's header and footer on. Every row declares it; there is no null. */
  readonly ground: RouteGround;
  /** Plan target range of dark area in `main`, percent, footer excluded. Null where the plan is silent. */
  readonly darkShareMin: number | null;
  /** Upper end of that range, percent. Null where the plan is silent. */
  readonly darkShareMax: number | null;
  /** Plan A01..A06 membership; null where the plan's archetype lists do not name the route. */
  readonly archetype: RouteArchetype | null;
  /** The route's single named signature scene (core ten only); null for every other route. */
  readonly signature: RouteSignature | null;
  /** Most full-bleed dark bands; null where the 2.4 rule exempts the page or is silent. */
  readonly maxDarkBands: number | null;
  /** Where serif type may appear on the route; null where the 6.6 limits are silent. */
  readonly serifPolicy: SerifPolicy | null;
}

type Base = Pick<RouteDesign, "path" | "surface" | "darkShareMin" | "darkShareMax">;

function row(paths: readonly string[], surface: RouteSurface, darkShareMin: number, darkShareMax: number): Base[] {
  return paths.map((path) => ({ path, surface, darkShareMin, darkShareMax }));
}

/* Routes the plan names in an archetype (section 3, A01/A02/A03/A04/A06) with no mode or ratio. */
function silent(paths: readonly string[]): Base[] {
  return paths.map((path) => ({ path, surface: null, darkShareMin: null, darkShareMax: null }));
}

/* Option A (ratified 2026-12-14): a route already on the deep ground carries no light-era surface/darkShare numbers.
   Q2 inverts the metrics by ground (deep floor 90 / paper cap 10), so the plan section 2 figures for a flipped route are
   retired to silent null instead of stating a dark share the rendered page contradicts. Rows stay in plan order; an
   unflipped row keeps its plan numbers. ONE exception, decided in the same record: the four legal rows keep the plan's
   explicit 0-0 (and so maxDarkBands 0). They are deep since stage 3.3 and that cap is DECLARED-PENDING, not a measurement;
   it is reconciled with the founder's legal-wording PR or stage 3-8, never silently here. */
const BASE: readonly Base[] = [
  ...silent(["/"]), // deep since stage 1, body bands deep since stage 3.1; plan line 117 numbers retired (option A)
  ...silent(["/world"]), // deep since stage 3-7a; plan line 118 numbers retired (option A)
  ...silent(["/explore"]), // deep since stage 2.4; plan line 119 numbers retired (option A)
  ...silent(["/demo"]), // deep since stage 3-4; plan line 119 numbers retired (option A)
  ...silent(["/platform", "/compiler", "/methods", "/capabilities"]), // deep since stage 3-5; plan line 120 numbers retired (option A)
  ...silent(["/evidence", "/changes"]), // deep since stage 3-6b; plan line 121 numbers retired (option A)
  ...silent(["/engineering"]), // deep since stage 3-6b, split out of plan line 122; plan numbers retired (option A)
  ...silent(["/research", "/research/*"]), // deep since stage 3-7a, split out of plan line 122; plan numbers retired (option A)
  ...silent(["/research/notes"]), // deep since stage 3-4: an exact row beside /research/* (also deep, since 3-7a); plan line 122 numbers retired (option A)
  ...silent(["/connect", "/developers"]), // deep since stage 3-7a, split out of plan line 123; plan numbers retired (option A)
  // Held connect children (stage 3-7a): real pages the plan names in no table, so surface and share stay null
  // rather than guessed; the rows exist so their chrome ground is declared deep like the body they render.
  ...silent(["/connect/agent", "/connect/device"]),
  ...row(["/skills"], "paper", 20, 35), // plan line 123, not flipped yet (held)
  ...silent(["/api", "/cookbooks", "/cookbooks/*"]), // deep since stage 3-2; plan line 123 numbers retired (option A); /cookbooks/*: the six cookbook pages below the index
  ...silent(["/security"]), // deep since stage 3-6b; plan line 124 numbers retired (option A)
  ...silent(["/trust", "/benchmarks"]), // deep since stages 3.3 / 2.2; plan line 124 numbers retired (option A)
  ...silent(["/evaluation", "/reproducibility"]), // deep since stage 3-4; plan line 124 numbers retired (option A)
  ...silent(["/status", "/changelog"]), // deep since stages 3.3 / 3-2; plan line 125 numbers retired (option A)
  ...silent(["/pricing"]), // deep since stage 2.3; plan line 126 numbers retired (option A)
  ...silent(["/billing"]), // deep since stage 3-7b, split off plan line 126; plan numbers retired (option A)
  ...silent(["/docs/*", "/docs/mcp", "/guide"]), // deep since stage 3-2 (/docs/*, /docs/mcp) and 2.2 (/guide); plan line 127 numbers retired (option A)
  ...silent(["/sources"]), // deep since stage 3-4; plan line 127 numbers retired (option A)
  ...silent(["/journal", "/journal/*", "/company", "/contact"]), // deep since stage 3-7b, split out of plan line 128; plan numbers retired (option A); /journal gets an exact row so DEEP_GROUND can name the index (the /journal/* prefix row resolved it before)
  ...row(["/community"], "paper", 0, 10), // line 128: 에디토리얼 (held; stays paper at stage 3-7b)
  ...row(["/privacy", "/terms", "/refunds", "/subprocessors"], "paper", 0, 0), // line 129: 법률. Deep since stage 3.3, explicit 0-0 kept on purpose (option A exception); DECLARED-PENDING, see above
  // Silent: listed by archetype in plan lines 150 (A01 narrative, A02 instrument workspace, A03 editorial,
  // A04 decision ledger, A06 index) without a mode or a dark share.
  // 3-4: the GDP.pdf result page is in no plan table or archetype list; it is a retained page under /benchmarks (F4).
  ...silent(["/benchmarks/gdp-pdf"]),
  ...silent([
    "/solutions/*", "/markets", "/personal", "/outcomes", "/enterprise", // A01
    "/studio", // A02
    "/governance", "/steward", // A03
    "/compare", "/teams", // A04
    "/catalog", "/marketplace", "/federation", // A06
  ]),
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

/* The routes drawn on the deep ground. Dark-theme stage 1 shipped Home (chrome); stage 3.1 flips its body bands deep end to end (no new path: "/" is already here, and the one Paper surface left is the source-record evidence inset); stage 2.1 flips /compare end to end (the pilot); stage 2.2 flips the retained reading pages /benchmarks and /guide; stage 2.4 flips the /explore stage; stage 2.3 flips /pricing; stage 3-2 flips the developer reference (/docs/*, /docs/mcp, /api, /cookbooks and the /cookbooks/* prefix row) and /changelog; stage 3.3 flips the trust and legal reading pages (/trust, /status, /privacy, /terms, /refunds, /subprocessors); stage 3-4 flips /evaluation, /reproducibility, /sources, /research/notes, /demo and /benchmarks/gdp-pdf; stage 3-5 flips /platform, /compiler, /methods and /capabilities; stage 3-6a flips /solutions/* (the hub and its five slug pages), /markets, /personal and /enterprise (/outcomes stays paper); stage 3-6b flips /security, /evidence, /changes and /engineering; stage 3-7a flips /connect, /developers, /world, /studio and /research (with /research/*, so /research/program stays deep alongside the notes row stage 3-4 made deep; /skills stays paper), plus the held /connect/agent and /connect/device rows; stage 3-7b flips /company, /contact, /journal (with /journal/*, so every article row is deep; the held /community split off the editorial row stays paper) and /billing; the stage that flips a route adds its path here. */
const DEEP_GROUND = ["/", "/compare", "/benchmarks", "/guide", "/explore", "/pricing", "/docs/*", "/docs/mcp", "/api", "/cookbooks", "/cookbooks/*", "/changelog", "/trust", "/status", "/privacy", "/terms", "/refunds", "/subprocessors", "/evaluation", "/reproducibility", "/sources", "/research/notes", "/demo", "/benchmarks/gdp-pdf", "/platform", "/compiler", "/methods", "/capabilities", "/solutions/*", "/markets", "/personal", "/enterprise", "/security", "/evidence", "/changes", "/engineering", "/connect", "/developers", "/world", "/studio", "/research", "/research/*", "/connect/agent", "/connect/device", "/company", "/contact", "/journal", "/journal/*", "/billing"];

/* Section 2.4: "/world, /explore and the real workbenches are exempt from the length rules". /demo shares /explore's
   plan row but is not named by the exemption, so it is left null (unspecified) rather than guessed either way. */
const DARK_BAND_EXEMPT = ["/world", "/explore", "/demo", "/studio"];
const GENERAL_MAX_DARK_BANDS = 2;

/* Plan section 6.6 serif limits, by named route only. */
const SERIF: Readonly<Record<SerifPolicy, readonly string[]>> = {
  editorial: ["/", "/research", "/research/*", "/research/notes", "/journal", "/journal/*"],
  none: ["/pricing", "/docs/mcp", "/status", "/privacy", "/terms", "/refunds", "/subprocessors"],
};

const lookup = <T extends string>(table: Readonly<Record<T, readonly string[]>>, path: string): T | null =>
  (Object.keys(table) as T[]).find((key) => table[key].includes(path)) ?? null;

export const ROUTE_DESIGN: readonly RouteDesign[] = BASE.map((base) => ({
  ...base,
  archetype: lookup(ARCHETYPES, base.path),
  ground: DEEP_GROUND.includes(base.path) ? "deep" : "paper",
  signature: SIGNATURES[base.path] ?? null,
  // A 0% dark share leaves no room for a band, so 0 is the same statement, not a new number.
  maxDarkBands: DARK_BAND_EXEMPT.includes(base.path) ? null : base.darkShareMax === 0 ? 0 : GENERAL_MAX_DARK_BANDS,
  serifPolicy: lookup(SERIF, base.path),
}));

/* The side tables above, for the test that proves every key names a row (a typo would otherwise be silent). */
export const ROUTE_DESIGN_SIDE_TABLE_KEYS: readonly string[] = [
  ...Object.values(ARCHETYPES).flat(), ...Object.keys(SIGNATURES), ...DARK_BAND_EXEMPT, ...Object.values(SERIF).flat(), ...DEEP_GROUND,
];

/*
  V34 registry routes the plan names in no table and no archetype list. All are held routes. A registry
  route is either resolved by `routeDesign` or listed here with the reason; `route-design.test.ts` proves
  both halves, so a new route cannot ship in neither.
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
