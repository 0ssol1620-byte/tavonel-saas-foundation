/*
  RouteDesign Manifest (draft): the page master plan's per-route surface and dark budget, as a static
  table keyed by route PATH (half the plan's routes are retained pages outside the V34 registry).

  Source: tavonel-page-master-plan-top5-2026-12-12.md, section 2 table ("전 라우트 모드 매핑"), lines 115-129.
  Nothing here is measured: the numbers are the plan's targets, not a reading of today's pages.

  Rules the lead fixed on 2026-12-12:
  - The footer is EXCLUDED from the dark share until it becomes a light surface (today it is
    `--v34-forest`). The share is the dark area of `main` over the height of `main`.
  - The palette stays V34 (#f7f8f4 paper / #102922 dark); the plan's warm paper and navy are not used.
  - The ratio is checked by a unit test only (`route-design.test.ts`), no e2e.

  `surface` is the PAGE character (plan: Paper / Hybrid / Instrument), not a band's colour class.
  `null` means the plan is silent for that route: it lists the route in an archetype but gives it no
  mode or ratio. A null is never to be filled by guessing.

  A key ending `/*` covers that path and everything below it. An exact key beats a prefix key.

  Server-only by where it is imported (nothing yet; a server component when wired), the same rule as
  `route-templates.ts`: it must not reach a client bundle (`route-design.test.ts` walks the import graph).
*/

export type RouteSurface = "paper" | "instrument" | "mixed";

export interface RouteDesign {
  /** Exact path, or `/base/*` for the base path and everything below it. No trailing slash except `/`. */
  readonly path: string;
  /** Plan "Paper" / "Hybrid" / "Instrument 중심"; null where the plan is silent. */
  readonly surface: RouteSurface | null;
  /** Plan target range of dark area in `main`, percent, footer excluded. Null where the plan is silent. */
  readonly darkShareMin: number | null;
  /** Upper end of that range, percent. Null where the plan is silent. */
  readonly darkShareMax: number | null;
}

function row(paths: readonly string[], surface: RouteSurface, darkShareMin: number, darkShareMax: number): RouteDesign[] {
  return paths.map((path) => ({ path, surface, darkShareMin, darkShareMax }));
}

/* Routes the plan names in an archetype (section 3, A01/A02/A03/A04/A06) with no mode or ratio. */
function silent(paths: readonly string[]): RouteDesign[] {
  return paths.map((path) => ({ path, surface: null, darkShareMin: null, darkShareMax: null }));
}

export const ROUTE_DESIGN: readonly RouteDesign[] = [
  ...row(["/"], "paper", 25, 35), // plan line 117: 브랜드·발견
  ...row(["/world"], "mixed", 40, 55), // line 118: 제품 세계관, Hybrid
  ...row(["/explore", "/demo"], "instrument", 70, 90), // line 119: 제품 체험, Instrument 중심
  ...row(["/platform", "/compiler", "/methods", "/capabilities"], "paper", 15, 25), // line 120: 제품 설명
  ...row(["/evidence", "/changes"], "mixed", 30, 45), // line 121: 근거·변경, Hybrid
  ...row(["/engineering", "/research/*"], "paper", 10, 25), // line 122: 기술·연구 (/research and /research/*)
  ...row(["/connect", "/developers", "/api", "/cookbooks", "/skills"], "paper", 20, 35), // line 123: 연결·개발자
  ...row(["/security", "/trust", "/benchmarks", "/evaluation", "/reproducibility"], "paper", 10, 20), // line 124: 신뢰·검증
  ...row(["/status", "/changelog"], "paper", 0, 15), // line 125: 운영
  ...row(["/pricing", "/billing"], "paper", 0, 10), // line 126: 구매
  ...row(["/docs/*", "/guide", "/sources"], "paper", 5, 20), // line 127: 문서
  ...row(["/journal/*", "/company", "/community", "/contact"], "paper", 0, 10), // line 128: 에디토리얼
  ...row(["/privacy", "/terms", "/refunds", "/subprocessors"], "paper", 0, 0), // line 129: 법률
  // Silent: listed by archetype in plan lines 150 (A01 narrative, A02 instrument workspace, A03 editorial,
  // A04 decision ledger, A06 index) without a mode or a dark share.
  ...silent([
    "/solutions/*", "/markets", "/personal", "/outcomes", "/enterprise", // A01
    "/studio", // A02
    "/governance", "/steward", // A03
    "/compare", "/teams", // A04
    "/catalog", "/marketplace", "/federation", // A06
  ]),
];

const EXACT = new Map(ROUTE_DESIGN.filter((r) => !r.path.endsWith("/*")).map((r) => [r.path, r]));
const PREFIX = ROUTE_DESIGN.filter((r) => r.path.endsWith("/*")).map((r) => ({ base: r.path.slice(0, -2), design: r }));

/** The design row for a pathname (query, hash and a trailing slash ignored), or undefined if the table has none. */
export function routeDesign(pathname: string): RouteDesign | undefined {
  const path = pathname.replace(/[?#].*$/, "").replace(/(.)\/+$/, "$1");
  return EXACT.get(path) ?? PREFIX.find(({ base }) => path === base || path.startsWith(`${base}/`))?.design;
}
