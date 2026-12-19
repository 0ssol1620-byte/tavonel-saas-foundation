import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { ROUTE_DESIGN, routeDesign } from "./route-design";
import { DEEP_THEME_COLOR, routeJsonLd, routeMetadata, routeViewport } from "./route-metadata";
import { V34_ROUTES } from "./routes";

const canonicalOf = (key: Parameters<typeof routeMetadata>[0]) => {
  const canonical = routeMetadata(key).alternates?.canonical;
  return new URL(String(canonical), "https://tavonel.com").href;
};

describe("routeMetadata", () => {
  it("builds every route's head without page-seo refusing it", () => {
    for (const r of V34_ROUTES) {
      const meta = routeMetadata(r.key);
      const description = r.seoDescription ?? r.description;
      expect(meta.title).toBe(r.title);
      expect(meta.description).toBe(description);
      expect(canonicalOf(r.key)).toBe(r.key === "home" ? "https://tavonel.com/" : r.canonical);
      expect(canonicalOf(r.key).startsWith("https://tavonel.com")).toBe(true);
      expect(meta.openGraph).toMatchObject({ url: r.path, title: r.title, description, siteName: "TAVONEL" });
      // Article routes carry og:type=article with the registry dates; everything else website.
      if (r.schema === "Article" && r.article) {
        expect(meta.openGraph, r.key).toMatchObject({
          type: "article",
          publishedTime: r.article.published,
          modifiedTime: r.article.modified,
        });
      } else {
        expect(meta.openGraph, r.key).toMatchObject({ type: "website" });
      }
    }
  });

  it("marks held routes noindex and leaves live routes indexable", () => {
    for (const r of V34_ROUTES) {
      const robots = routeMetadata(r.key).robots;
      if (r.release === "held") expect(robots, r.key).toMatchObject({ index: false });
      else expect(robots, r.key).toBeUndefined();
    }
  });
});

describe("routeViewport", () => {
  it("is light with the paper theme colour", () => {
    expect(routeViewport()).toEqual({ colorScheme: "light", themeColor: "#f7f8f4" });

    // Per route: dark with the deep ground wherever the row says ground deep, light for the rest.
    const deep = ROUTE_DESIGN.filter((row) => row.ground === "deep").map((row) => row.path);
    expect(deep.length).toBeGreaterThan(0);
    for (const path of deep) {
      expect(routeDesign(path)?.ground, path).toBe("deep");
      expect(routeViewport(path), path).toEqual({ colorScheme: "dark", themeColor: DEEP_THEME_COLOR });
    }
    expect(routeViewport("/skills")).toEqual({ colorScheme: "light", themeColor: "#f7f8f4" });
    expect(routeViewport("/no-such-route")).toEqual({ colorScheme: "light", themeColor: "#f7f8f4" });

    // The browser bar is painted in the colour the deep ground is declared with.
    const tokens = readFileSync(join(process.cwd(), "components/v34/tokens.module.css"), "utf8");
    expect(tokens).toMatch(new RegExp(`--v34-d-ground:\\s*${DEEP_THEME_COLOR};`, "i"));
  });

  it("is exported with a deep route path on every deep app/**/page.tsx", () => {
    const appDir = join(process.cwd(), "app");
    const walkPages = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const full = join(dir, name);
        return statSync(full).isDirectory() ? walkPages(full) : name === "page.tsx" ? [full] : [];
      });

    const deepPages: string[] = [];
    for (const file of walkPages(appDir)) {
      const rel = relative(appDir, file).replaceAll("\\", "/");
      const route = rel === "page.tsx" ? "/" : `/${rel.replace(/\/page\.tsx$/, "")}`;
      const probe = route.replace(/\[[^\]]+\]/g, "_param");
      const design = routeDesign(probe);
      if (design?.ground !== "deep") continue;

      const src = readFileSync(file, "utf8");
      // Retired URL stubs unconditionally call notFound() and render app/not-found.tsx (which exports its own deep viewport).
      if (/export\s+default\s+(?:async\s+)?function\s+\w+\([^)]*\)\s*\{\s*notFound\(\);\s*\}/.test(src)) continue;

      deepPages.push(rel);
      const match = src.match(/export\s+const\s+viewport\s*=\s*routeViewport\(\s*["']([^"']+)["']\s*\)/);
      expect(match, `app/${rel} must export viewport = routeViewport("<path>") for deep route ${route}`).not.toBeNull();
      const arg = match![1];
      expect(routeDesign(arg)?.path, `app/${rel} routeViewport("${arg}") must match ${route}`).toBe(design.path);
      expect(routeViewport(arg), `app/${rel} routeViewport("${arg}") must resolve to dark themeColor`).toEqual({
        colorScheme: "dark",
        themeColor: DEEP_THEME_COLOR,
      });
    }
    expect(deepPages.length).toBeGreaterThan(0);
  });
});

describe("routeJsonLd", () => {
  it("gives home a WebSite and nothing that claims a rating, price or search action", () => {
    const nodes = routeJsonLd("home");
    expect(nodes.map((n) => n["@type"])).toEqual(["WebSite"]);
  });

  it("nests the breadcrumb for an article under its hub", () => {
    const [crumbs] = routeJsonLd("journal-mcp") as [{ itemListElement: { name: string; item: string }[] }];
    expect(crumbs.itemListElement.map((i) => i.name)).toEqual(["TAVONEL", "Journal", "How an AI client reads a World through MCP"]);
    expect(crumbs.itemListElement.at(-1)?.item).toBe("https://tavonel.com/journal/mcp");
  });

  it("emits only allowed types, and an Article only with the registry's dates", () => {
    const allowed = new Set(["WebSite", "WebPage", "BreadcrumbList", "Article", "Organization", "CollectionPage"]);
    for (const r of V34_ROUTES) {
      for (const node of routeJsonLd(r.key)) {
        expect(allowed.has(String(node["@type"])), r.key).toBe(true);
        expect(JSON.stringify(node)).not.toMatch(/Offer|AggregateRating|Review|SearchAction/);
      }
      const article = routeJsonLd(r.key).find((n) => n["@type"] === "Article");
      if (!r.article) {
        expect(article, r.key).toBeUndefined();
        continue;
      }
      expect(article, r.key).toMatchObject({ datePublished: r.article.published, dateModified: r.article.modified, inLanguage: "en" });
      // Same spelling as the site-wide graph's `url`/`@id` (no trailing slash).
      const org = { "@id": "https://tavonel.com/#organization" };
      expect(article, r.key).toMatchObject({ author: org, publisher: org });
      // The article's share card is the image the Article declares, at the route's own metadata file.
      expect(article, r.key).toMatchObject({ image: `${r.canonical}/opengraph-image` });
    }
    // Non-home WebPage routes (such as /compare) emit a WebPage node linked by @id to #website and #software.
    const comparePage = routeJsonLd("compare").find((n) => n["@type"] === "WebPage");
    expect(comparePage).toMatchObject({
      "@id": "https://tavonel.com/compare#webpage",
      url: "https://tavonel.com/compare",
      inLanguage: "en",
      isPartOf: { "@id": "https://tavonel.com/#website" },
      about: { "@id": "https://tavonel.com/#software" },
    });
    // The journal hub declares CollectionPage; its ItemList is exactly the live articles.
    const hub = routeJsonLd("journal").find((n) => n["@type"] === "CollectionPage") as
      | { mainEntity: { itemListElement: { url: string }[] } }
      | undefined;
    expect(hub).toBeDefined();
    expect(hub!.mainEntity.itemListElement.map((i) => i.url)).toEqual(
      V34_ROUTES.filter((r) => r.schema === "Article" && r.release === "live").map((r) => r.canonical),
    );
  });
});
