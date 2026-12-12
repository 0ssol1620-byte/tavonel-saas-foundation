import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { reach } from "./import-graph";
import { ROUTE_DESIGN, routeDesign } from "./route-design";
import { V34_ROUTES } from "./routes";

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
plan(["/engineering", "/research/*"], "paper", 10, 25);
plan(["/connect", "/developers", "/api", "/cookbooks", "/skills"], "paper", 20, 35);
plan(["/security", "/trust", "/benchmarks", "/evaluation", "/reproducibility"], "paper", 10, 20);
plan(["/status", "/changelog"], "paper", 0, 15);
plan(["/pricing", "/billing"], "paper", 0, 10);
plan(["/docs/*", "/guide", "/sources"], "paper", 5, 20);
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
      const exists = existsSync(page) || registryPaths.has(base);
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
