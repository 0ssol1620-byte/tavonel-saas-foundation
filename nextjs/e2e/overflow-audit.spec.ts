/**
 * V01 — every public route, every width, no horizontal overflow and nothing clipped away.
 *
 * The audit could not answer this: it read text, not rendered pixels. What existed here was
 * `scripts/find-overflow.mjs`, a hand-run debug tool wired to no script, pinned to one page
 * (`/`), one width (390) and a port (3056) that is not the suite's. Its measurement was the
 * right one, so this spec keeps it and drops everything around it: the element rule is
 * `find-overflow.mjs`'s, applied to every route the navigation declares at seven widths.
 *
 * Why the element rule and not `document.scrollWidth`. The site sets `overflow-x: hidden`, so a
 * block that reaches past the right edge makes the page *look* clean while the content is
 * simply cut off -- `mobile-landing.spec.ts` records the same finding ("`document.scrollWidth`
 * was clean the whole time"). Both are asserted: the document must not scroll sideways, and no
 * element in normal flow may cross the viewport edge.
 *
 * What it deliberately does not flag: anything a real scroll container clips. A wide table or a
 * code block inside `overflow-x: auto|scroll` is a supported pattern, not a defect, so an
 * offender is dropped when a scrolling ancestor clips it. `overflow-x: hidden` is NOT treated as
 * a scroll container -- that is the property that hid these defects in the first place.
 *
 * Widths are driven here rather than by Playwright projects on purpose. They are the seven
 * release viewports in root AGENTS.md. One test per width visits every route and reports any
 * offender with the selector that caused it. The second measurement, added by BA-249, is the
 * vertical one: see `measureClippedRows` below.
 */

import { test, expect } from "@playwright/test";
import { FOOTER_GROUPS, NAV_PENDING_HREFS, PRIMARY_NAV, RESOURCE_LINKS, navHrefs } from "../lib/site-navigation";
import { V34_LIVE_PATHS } from "../lib/v34/routes";
import { measureOverflow, type Offender } from "./support/overflow";

/* 320, 412 and 430 join the seven release widths for V34 (D33 §4, A7): the narrowest phone and the two wide ones. */
const WIDTHS = [1920, 1440, 1280, 1024, 768, 430, 412, 390, 360, 320] as const;

/*
  The nine routes that answer 308 (D33 §1.1). The legacy menu model still names them, and a navigation
  to one lands on its destination, so the audit measures the destination once instead of the redirect.
*/
const RETIRED_TO: Readonly<Record<string, string>> = {
  "/product": "/platform",
  "/product/compiled-world": "/world",
  "/product/continuous-knowledge": "/changes",
  "/product/document-understanding": "/compiler",
  "/product/knowledge-compiler": "/journal/compiler",
  "/how-it-works": "/compiler",
  "/billing": "/pricing",
  "/research/notes": "/benchmarks",
  "/evaluation": "/enterprise",
  "/methods": "/compiler",
  "/studio": "/demo",
  "/knowledge-compiler": "/journal/compiler",
  "/integrations": "/connect",
  "/resources": "/journal",
};

/* The routes the audit named explicitly, plus every route the navigation itself declares --
   so a new nav entry is audited without anyone remembering to add it here.

   `navHrefs()` is the 2026-09-11 menu, which reaches pages no flat list mentioned:
   `/product/compiled-world`, the four docs sections in the Developers panel, and the four
   solution slugs the bar's single "Solutions" link never named. `NAV_PENDING_HREFS` is
   subtracted because a route another lane is still building has nothing to measure; it is empty
   since stage-B integration landed the /solutions hub, and `lib/site-nav-model.test.ts` pins it
   empty, so today this filter removes nothing and every menu destination is measured. */
const ROUTES = [
  ...new Set([
    "/",
    "/explore",
    "/pricing",
    "/docs",
    /*
      Two routes the navigation does not declare, and which this list therefore missed.
      PRIMARY_NAV points "Solutions" at one detail page, so the hub is reachable from every
      solution page and from the panel without ever appearing in a map above; and no
      /docs/[section] page was audited at all, although that template carries the widest
      content on the site -- code samples, endpoint tables, and now an index column beside
      them. "quickstart" is the longest of the twenty-two.
    */
    "/solutions",
    "/docs/quickstart",
    /*
      A child of a nav destination, so no map above reaches it: the menu declares /benchmarks and
      `navHrefs()` returns exactly that. /benchmarks/gdp-pdf is five wide tables and a column of
      64-character digests, which is the shape that overflows a 360px document when a scroll
      frame or a break rule is missing -- exactly what this sweep exists to catch.
    */
    "/benchmarks/gdp-pdf",
    "/sources",
    "/status",
    "/security",
    "/trust",
    ...PRIMARY_NAV.map(link => link.href),
    ...RESOURCE_LINKS.map(link => link.href),
    ...FOOTER_GROUPS.flatMap(group => group.links.map(link => link.href)),
    ...navHrefs(),
    /* Every live V34 route, from the registry, so a route that goes live is audited without an edit here. */
    ...V34_LIVE_PATHS,
  ].map(route => RETIRED_TO[route] ?? route)),
]
  .filter(route => !NAV_PENDING_HREFS.includes(route))
  .sort();

type RouteReport = { route: string; documentOverflow: number; offenders: Offender[]; clipped: ClipOffender[] };

/**
 * BA-249 — the vertical half of the same question, on the card grids.
 *
 * `.tiles` clips on purpose: `overflow: hidden` is what gives the grid its rounded corners over
 * a 1px seam background. That makes it the one place where a row track sized smaller than the
 * card sitting in it produces no scrollbar and no horizontal offender — the tiles simply overlap
 * and the last line of every one of them is sliced off. /trust shipped that way.
 *
 * The rule: in a container that clips its overflow and lays its children out in rows (grid or
 * flex), no in-flow child's border box may pass the container's content box. Restricting it to
 * grid and flex containers is deliberate — a `-webkit-line-clamp` block is a clip that is doing
 * its job, and a visually hidden `thead` is 1px tall by design.
 */
type ClipOffender = { container: string; child: string; past: number; detail: string };

function measureClippedRows(): ClipOffender[] {
  const name = (element: Element) => {
    const cls = typeof element.className === "string" && element.className.trim()
      ? `.${element.className.trim().split(/\s+/).slice(0, 3).join(".")}`
      : "";
    return `${element.tagName.toLowerCase()}${cls}`.slice(0, 120);
  };

  const offenders: ClipOffender[] = [];
  for (const container of document.querySelectorAll("body *")) {
    const style = getComputedStyle(container);
    if (style.display === "none" || style.visibility === "hidden") continue;
    if (style.overflowY !== "hidden" && style.overflowY !== "clip") continue;
    if (!/^(inline-)?(grid|flex)$/.test(style.display)) continue;
    // A one-pixel box is a visually hidden pattern, not a laid-out container.
    if (container.clientHeight <= 2) continue;

    const box = container.getBoundingClientRect();
    const contentBottom = box.bottom
      - parseFloat(style.borderBottomWidth)
      - parseFloat(style.paddingBottom);

    for (const child of container.children) {
      const childStyle = getComputedStyle(child);
      if (childStyle.display === "none" || childStyle.visibility === "hidden") continue;
      // Out-of-flow children are positioned against the box on purpose.
      if (childStyle.position === "absolute" || childStyle.position === "fixed") continue;
      /* The Home film's declared desktop crop (see `declaredFilmCrop` in measureOverflow): the
         frame clips the scale(2) media on purpose, measured 1496px drawn in a 748px frame at 1440.
         Same conditions: declared crop, transformed media, untransformed box no taller than the frame. */
      if (container.matches('.compile-film-sequence[data-wide-view="crop"] .compile-film-viewport')
        && childStyle.transform !== "none"
        && (child as HTMLElement).offsetHeight <= container.clientHeight + 1) continue;
      const childBox = child.getBoundingClientRect();
      if (childBox.height < 1) continue;
      const past = childBox.bottom - contentBottom;
      if (past <= 1) continue;
      offenders.push({
        container: name(container),
        child: name(child),
        past: Math.round(past * 10) / 10,
        detail: `child ${Math.round(childBox.height)}px, container clientHeight ${container.clientHeight} vs scrollHeight ${container.scrollHeight}`,
      });
      if (offenders.length >= 12) return offenders;
    }
  }
  return offenders;
}

for (const width of WIDTHS) {
  test(`no public route overflows or clips its content at ${width}px`, async ({ browser }) => {
    test.setTimeout(180_000);
    const context = await browser.newContext({ viewport: { width, height: width <= 430 ? 844 : 900 } });
    const page = await context.newPage();
    const failures: RouteReport[] = [];
    try {
      for (const route of ROUTES) {
        const response = await page.goto(route, { waitUntil: "domcontentloaded", timeout: 60_000 });
        // A route that does not render cannot be measured, and silently skipping it would let a
        // broken page pass this audit.
        expect(response?.status(), `${route} did not render`).toBeLessThan(400);
        /* Layout, not motion: one frame plus a short settle is enough for the composition, and
           this suite must not depend on a film finishing. */
        // Pre-hydration the walkthrough and pipeline stack every panel; their data-ready marker appears once they mount.
        await page.waitForFunction(() => !document.querySelector("[data-v34-walkthrough]:not([data-ready]), [data-pipeline]:not([data-ready])"));
        await page.waitForTimeout(500);
        const measured = await page.evaluate(measureOverflow);
        const clipped = await page.evaluate(measureClippedRows);
        if (measured.documentOverflow > 1 || measured.offenders.length > 0 || clipped.length > 0) {
          failures.push({ route, ...measured, clipped });
        }
      }
    } finally {
      await context.close();
    }
    const report = failures
      .map(entry => [
        `${entry.route} (document overflow ${entry.documentOverflow}px)`,
        ...entry.offenders.map(offender => `    ${offender.selector} — ${offender.reason} [${offender.box}]`),
        ...entry.clipped.map(clip => `    ${clip.container} clips ${clip.child} by ${clip.past}px — ${clip.detail}`),
      ].join("\n"))
      .join("\n");
    expect(failures, `overflow or clipped content at ${width}px:\n${report}`).toEqual([]);
  });
}
