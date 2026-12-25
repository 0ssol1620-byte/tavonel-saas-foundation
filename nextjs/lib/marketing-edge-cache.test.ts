import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { middleware } from "../middleware";

/*
  A shared cache answers every visitor with one visitor's render. These are the conditions that
  make that safe for the three pages `next.config.mjs` lets Vercel's CDN keep.
*/
const root = resolve(import.meta.dirname, "..");
// The import walk reads a few hundred files; a cold disk outlasts the 5s default.
vi.setConfig({ testTimeout: 60_000 });
const PAGES: Record<string, string> = {
  "/": "app/page.tsx",
  "/pricing": "app/pricing/page.tsx",
  "/research": "app/research/page.tsx",
};

function resolveModule(from: string, specifier: string): string | null {
  if (!specifier.startsWith("@/") && !specifier.startsWith(".")) return null;
  const base = specifier.startsWith("@/") ? resolve(root, specifier.slice(2)) : resolve(dirname(from), specifier);
  return ["", ".ts", ".tsx", ".mjs", "/index.ts", "/index.tsx"]
    .map((suffix) => base + suffix)
    .find((file) => existsSync(file) && statSync(file).isFile()) ?? null;
}

/** Every first-party module a render of `entry` can reach, with its source. */
function importGraph(entry: string) {
  const seen = new Map<string, string>();
  const queue = [resolve(root, entry)];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file) || !/\.(tsx?|mjs)$/.test(file)) continue;
    const source = readFileSync(file, "utf8");
    seen.set(file, source);
    for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g)) {
      const next = resolveModule(file, match[1]!);
      if (next) queue.push(next);
    }
  }
  return seen;
}

async function headerRules() {
  const { default: nextConfig } = await import("../next.config.mjs");
  return nextConfig.headers!();
}

afterEach(() => vi.unstubAllEnvs());

describe("public marketing edge cache", () => {
  it("is set for exactly the three pages,for five minutes, and not for flight requests", async () => {
    const cached = (await headerRules()).filter((rule) =>
      rule.headers.some((header) => /cdn-cache-control/i.test(header.key)));
    expect(cached.map((rule) => rule.source)).toEqual(Object.keys(PAGES));
    for (const rule of cached) {
      expect(rule.headers).toEqual([{ key: "Vercel-CDN-Cache-Control", value: "public, s-maxage=300" }]);
      expect(rule.missing).toEqual([{ type: "header", key: "rsc" }]);
    }
  });

  it("leaves rendering at runtime, so no commercial state is baked in at build time", () => {
    for (const file of Object.values(PAGES)) {
      expect(readFileSync(resolve(root, file), "utf8"), file).toContain('export const dynamic = "force-dynamic";');
    }
  });

  it.each(Object.entries(PAGES))("%s renders without reading anything about the visitor", (_path, page) => {
    const graph = new Map([...importGraph(page), ...importGraph("app/layout.tsx")]);
    expect(graph.size).toBeGreaterThan(5);
    for (const [file, source] of graph) {
      expect(source, `${file} reads the request`).not.toMatch(/["']next\/headers["']/);
      expect(source, `${file} reads a session on the server`).not.toMatch(/["']@supabase\/ssr["']/);
    }
    expect(readFileSync(resolve(root, page), "utf8"), `${page} takes request props`)
      .not.toMatch(/\b(searchParams|cookies)\b\s*[:}(,]/);
  });

  it.each(Object.keys(PAGES))("middleware adds no cookie and no per-response nonce to %s", (path) => {
    vi.stubEnv("NEXT_PUBLIC_LANDING_EXPERIMENT", "");
    const request = Object.assign(
      new Request(`https://tavonel.com${path}`, { headers: { cookie: "sb-access-token=someone" } }),
      { nextUrl: new URL(`https://tavonel.com${path}`) },
    );
    const response = middleware(request);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("content-security-policy")).toBeNull();
    expect(response.headers.get("content-security-policy-report-only")).toBeNull();
  });
});

/*
  `lib/explore-sample` compiles five sample Worlds when it is first imported (about 27s of CPU).
  That is a build cost on a prerendered page and a visitor's wait on a per-request one.
*/
describe("pages that import the compiled sample are prerendered", () => {
  const sample = resolve(root, "lib/explore-sample.ts");

  it.each(["app/solutions/page.tsx", "app/solutions/[slug]/page.tsx"])("%s is not per-request", (page) => {
    expect(importGraph(page).has(sample)).toBe(true);
    expect(readFileSync(resolve(root, page), "utf8")).not.toMatch(/dynamic\s*=\s*["']force-dynamic["']/);
  });

  it.each(Object.values(PAGES))("%s, rendered per request, does not import it", (page) => {
    expect(importGraph(page).has(sample)).toBe(false);
  });

  it("renders no unknown solution slug on demand", () => {
    expect(readFileSync(resolve(root, "app/solutions/[slug]/page.tsx"), "utf8"))
      .toContain("export const dynamicParams = false;");
  });
});
