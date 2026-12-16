import type { ReactNode } from "react";
import { routeDesign } from "@/lib/v34/route-design";
import { ROUTE_TEMPLATES } from "@/lib/v34/route-templates";
import { v34Route, type V34RouteKey } from "@/lib/v34/routes";
import tokens from "../tokens.module.css";
import { surfaceClass, type V34Surface } from "../ui/surface";
import SiteFooter from "./site-footer";
import SiteHeader from "./site-header";
import s from "./v34-page.module.css";

/**
 * The frame every V34 route renders inside: the token wrapper, the header, the one `<main>` and the
 * footer. A route's page file is thin: metadata, the release gate, then `<V34Page route="key">`.
 *
 * Landmarks: banner (header), navigation (primary, More, footer groups, each labelled), main and
 * contentinfo. The page's single h1 belongs to the page body (`Hero` or `ArticleLayout`), not to
 * this frame, so a body that forgets it is visible in review instead of being papered over here.
 *
 * The skip link is the root layout's `SkipLink`, which points at `#main`; `main` is focusable so
 * that jump lands the keyboard on the page body. No second skip link is rendered here.
 */
export default function V34Page({ route, path, surface, deep: deepProp, className, template, children }: {
  /** The registry route this page is. A retained public route (docs, legal, status ...) has none. */
  route?: V34RouteKey;
  /**
   * A retained page's own path, given on the server so the bar marks the section the page sits in
   * (`current()`: /solutions/knowledge-graph marks Solutions). A registry route's path comes from `route`.
   */
  path?: string;
  /** The surface the page body sits on before any band paints its own. Unset: the page's own ground (deep where its RouteDesign row says so, else paper). */
  surface?: V34Surface;
  /**
   * Draw the whole page deep without a RouteDesign row. Only for a page outside the manifest (the 404 has no path, so no row);
   * every route in the manifest takes its ground from its row and does not pass this.
   */
  deep?: boolean;
  /** Classes a retained page's own stylesheets key on (`PublicSitePage` passes "page public-page"). */
  className?: string;
  /**
   * The page template a retained public page declares (T1..T5). A registry route declares the one
   * `ROUTE_TEMPLATES` gives it (null there: outside the §5.4 inventory, nothing declared).
   */
  template?: string;
  children: ReactNode;
}) {
  const declared = template ?? (route ? ROUTE_TEMPLATES[route] ?? undefined : undefined);
  const currentPath = route ? v34Route(route).path : path;
  // The header, its More panel and drawer, and the footer are drawn on the ground the route's
  // RouteDesign row declares (`ground`); a path with no row stays on paper, unless the page outside the
  // manifest says `deep` itself (the 404). A route in the manifest flips by changing its row, not by passing a prop here.
  const deep = deepProp ?? (currentPath !== undefined && routeDesign(currentPath)?.ground === "deep");
  return (
    <div className={className ? `${tokens.site} ${className}` : tokens.site} data-v34-site="" data-v34-chrome={deep ? "deep" : undefined} data-template={declared}>
      <SiteHeader currentPath={currentPath} deep={deep} />
      <main id="main" tabIndex={-1} className={`${surfaceClass(surface ?? (deep ? "deep" : "paper"))} ${s.main}`}>
        {children}
      </main>
      <SiteFooter deep={deep} />
    </div>
  );
}
