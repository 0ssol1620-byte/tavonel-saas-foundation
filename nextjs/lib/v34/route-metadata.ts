import type { Metadata, Viewport } from "next";
import { pageMetadata } from "@/lib/page-seo";
import { breadcrumbList } from "@/lib/structured-data";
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
    description,
    canonical: path,
    index: release === "live",
    article: route.schema === "Article" && route.article ? route.article : null,
  });
}

/** V34 palette is fixed light regardless of OS appearance. */
export function routeViewport(): Viewport {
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
 * Truthful structured data only: WebSite on home, BreadcrumbList below it, and an Article when the
 * record carries real publication dates. No rating, price or review, and no SearchAction.
 */
export function routeJsonLd(key: V34RouteKey): readonly JsonLd[] {
  const route = v34Route(key);
  if (key === "home") {
    return [{ "@context": "https://schema.org", "@type": "WebSite", name: "TAVONEL", url: `${V34_ORIGIN}/` }];
  }
  const nodes: JsonLd[] = [breadcrumbList(trail(key))];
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
