import type { Metadata, Viewport } from "next";
import { pageMetadata } from "@/lib/page-seo";
import { breadcrumbList } from "@/lib/structured-data";
import { routeDesign } from "./route-design";
import { V34_LIVE_ROUTES, V34_ORIGIN, v34Route, v34RouteByPath, type V34RouteKey } from "./routes";

/** Held routes are noindex; pageMetadata also writes the canonical and og:url from the path. */
export function routeMetadata(key: V34RouteKey): Metadata {
  const route = v34Route(key);
  const { title, description, path, release } = route;
  // pageMetadata writes og:type and og:site_name itself; nothing to add here.
  // Article routes pass their registry dates so the og card agrees with the Article JSON-LD
  // and the byline: one source, three renderings.
  return pageMetadata({
    title,
    description: route.seoDescription ?? description,
    canonical: path,
    index: release === "live",
    article: route.schema === "Article" && route.article ? route.article : null,
  });
}

/** The deep ground (--v34-d-ground in components/v34/tokens.module.css; lib/v34/route-metadata.test.ts pins the two together). */
export const DEEP_THEME_COLOR = "#0b1012";

/**
 * V34 palette is fixed regardless of OS appearance: Paper for a paper route, the deep ground for a route whose RouteDesign row
 * says `ground: "deep"`. The browser chrome (Android address bar, installed-app frame) reads `theme-color` and `color-scheme`, not
 * the page CSS, so a deep route that kept the light pair sat a near-black page inside a pale bar.
 */
export function routeViewport(path?: string): Viewport {
  if (path && routeDesign(path)?.ground === "deep") return { colorScheme: "dark", themeColor: DEEP_THEME_COLOR };
  return { colorScheme: "light", themeColor: "#f7f8f4" };
}

type JsonLd = Record<string, unknown>;

/** Breadcrumb names come from the registry: every registered ancestor path, then the page. */
function trail(key: V34RouteKey) {
  const route = v34Route(key);
  const steps: { name: string; path: string }[] = [];
  const segments = route.path.split("/").filter(Boolean);
  for (let i = 1; i < segments.length; i += 1) {
    const ancestor = v34RouteByPath(`/${segments.slice(0, i).join("/")}`);
    if (ancestor) steps.push({ name: ancestor.ogLabel, path: ancestor.path });
  }
  steps.push({ name: route.schema === "Article" ? route.heading : route.ogLabel, path: route.path });
  return steps;
}

/**
 * Truthful structured data only: WebSite on home, BreadcrumbList below it, WebPage for non-home
 * WebPage routes (linked by @id to the site-wide #website and #software nodes), CollectionPage
 * with its live ItemList, and an Article when the record carries real publication dates. No rating,
 * price or review, and no SearchAction.
 */
export function routeJsonLd(key: V34RouteKey): readonly JsonLd[] {
  const route = v34Route(key);
  if (key === "home") {
    return [{ "@context": "https://schema.org", "@type": "WebSite", name: "TAVONEL", url: `${V34_ORIGIN}/` }];
  }
  const nodes: JsonLd[] = [breadcrumbList(trail(key))];
  if (route.release === "live" && route.schema === "WebPage") {
    nodes.push({
      "@context": "https://schema.org",
      "@type": "WebPage",
      "@id": `${route.canonical}#webpage`,
      url: route.canonical,
      name: route.heading,
      description: route.description,
      inLanguage: "en",
      isPartOf: { "@id": `${V34_ORIGIN}/#website` },
      about: { "@id": `${V34_ORIGIN}/#software` },
    });
  }
  if (route.schema === "CollectionPage") {
    // The declaration and the output agree: a CollectionPage whose ItemList is the live
    // articles under it, generated from the registry so held pieces never appear.
    const items = V34_LIVE_ROUTES.filter(
      (r) => r.schema === "Article" && r.path.startsWith(`${route.path}/`),
    );
    nodes.push({
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: route.heading,
      url: route.canonical,
      mainEntity: {
        "@type": "ItemList",
        itemListElement: items.map((r, i) => ({
          "@type": "ListItem",
          position: i + 1,
          name: r.heading,
          url: r.canonical,
        })),
      },
    });
  }
  if (route.schema === "Article" && route.article) {
    const organization = { "@id": `${V34_ORIGIN}/#organization` };
    nodes.push({
      "@context": "https://schema.org",
      "@type": "Article",
      headline: route.heading,
      description: route.description,
      // The article's own share card, served by the opengraph-image.tsx beside its page. It is
      // the same picture the unfurled preview shows, built from this record's label and description.
      image: `${route.canonical}/opengraph-image`,
      mainEntityOfPage: route.canonical,
      datePublished: route.article.published,
      dateModified: route.article.modified,
      inLanguage: "en",
      author: organization,
      publisher: organization,
    });
  }
  return nodes;
}
