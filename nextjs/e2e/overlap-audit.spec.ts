/**
 * Overlap audit (founder report 2026-11-10): no public page draws text on top of text, across a
 * border or an arrow, past the box it sits in, under a fixed bar, or clipped without saying so.
 *
 * The founder's example was the /docs/concepts lifecycle diagram, whose edge labels ("compile",
 * "activate", "read back") were printed across the borders of the boxes on either side.
 * `overflow-audit.spec.ts` could not see it -- nothing left the viewport. The measurement is
 * `measureOverlap` in support/overlap.ts; its header defines the six kinds.
 *
 * Routes: every URL the sitemap publishes, read from the running server's /sitemap.xml so a new
 * page is audited without anyone adding it here, plus the four routes the report named. Widths:
 * the three phones, the tablet edge, the small laptop and the two desktops. One test per width.
 *
 * The allowlist is for overlaps that are the design, each named with its reason. It is not for
 * a defect nobody has fixed yet: an entry here must say why the collision is intended.
 */

import { test, expect } from "@playwright/test";
import { V34_LIVE_PATHS } from "../lib/v34/routes";
import { measureOverlap, type OverlapFinding } from "./support/overlap";

/* 320, 412 and 1920 join the seven widths for V34 (D33 §4, A7). */
const WIDTHS = [1920, 1440, 1280, 1024, 768, 430, 412, 390, 360, 320] as const;
/* Registry paths that answer 301 (s56 PR-G) are left out: following one lands scrolled to an anchor, where the
   sticky header covers text by design, and the sitemap already lists the destination. */
const REDIRECTED = new Set(["/billing", "/methods", "/studio"]);
const NAMED_ROUTES = ["/docs", "/docs/concepts", "/explore", "/guide", "/pricing", ...V34_LIVE_PATHS.filter(path => !REDIRECTED.has(path))];

const ALLOWED: ReadonlyArray<{ kind: OverlapFinding["kind"]; route?: RegExp; a: RegExp; b?: RegExp; reason: string }> = [];

const allowed = (route: string, finding: OverlapFinding) => ALLOWED.some(entry =>
  entry.kind === finding.kind
  && (!entry.route || entry.route.test(route))
  && entry.a.test(finding.a)
  && (!entry.b || entry.b.test(finding.b)));

test.describe.configure({ mode: "parallel" });

for (const width of WIDTHS) {
  test(`no public route draws text over text, edges or fixed bars at ${width}px`, async ({ browser, baseURL }) => {
    test.setTimeout(300_000);
    const sitemap = await (await fetch(new URL("/sitemap.xml", baseURL))).text();
    const routes = [...new Set([
      ...[...sitemap.matchAll(/<loc>[^<]*?\/\/[^/<]+(\/[^<]*)?<\/loc>/g)].map(match => match[1] || "/"),
      ...NAMED_ROUTES,
    ])].filter(route => !route.endsWith(".xml")).sort();
    // A sitemap that lost its pages would turn this audit into a pass over nothing.
    expect(routes.length, "sitemap routes").toBeGreaterThan(40);

    const context = await browser.newContext({ viewport: { width, height: width <= 430 ? 844 : 900 } });
    /* The unanswered consent bar is fixed to the foot of the screen, so it lies over whatever is there until it is
       answered, by design. This audit measures the pages: they are read with a stored refusal. The bar against the
       hero and the footer is measured by marketing-consent.spec.ts and site-nav.spec.ts. */
    await context.addInitScript(() => window.localStorage.setItem("tavonel.analytics-consent.v1",
      JSON.stringify({ allowed: false, expires: Date.now() + 3_600_000 })));
    const page = await context.newPage();
    const failures: string[] = [];
    try {
      for (const route of routes) {
        const response = await page.goto(route, { waitUntil: "domcontentloaded", timeout: 60_000 });
        expect(response?.status(), `${route} did not render`).toBeLessThan(400);
        /* Widths are font widths: measured in the fallback face, a label can fit that does not.
           Then two frames, so the layout the fonts trigger has been drawn. No fixed settle: this is
           layout, not motion, and the spec walks every sitemap route seven times inside Product
           QA's 45-minute job (a 500ms settle cost 33s of each width's ~55s in CI). */
        await page.evaluate(async () => {
          await document.fonts.ready;
          await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        });
        for (const finding of await page.evaluate(measureOverlap)) {
          if (allowed(route, finding)) continue;
          /* A sideways page scroll names no element by itself (WO-CI-41: the hosted run reported one the same build
             does not show locally). Say which elements end right of the viewport and whether a stylesheet was
             still loading, so the failure can be fixed where it is. The finding still fails the audit. */
          const offenders = finding.kind !== "page-scroll" ? "" : await page.evaluate(() => {
            const edge = document.documentElement.clientWidth;
            const wide = [...document.querySelectorAll<HTMLElement>("body *")]
              .map(element => ({ element, right: Math.round(element.getBoundingClientRect().right) }))
              .filter(({ right }) => right > edge + 1);
            const deepest = wide.filter(({ element }) => !wide.some(other => other.element !== element && element.contains(other.element)));
            const names = deepest.slice(0, 5).map(({ element, right }) =>
              `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}.${String(element.className).trim().split(/\s+/).slice(0, 2).join(".")}@${right}`);
            const pendingSheets = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].filter(link => !link.sheet).length;
            return ` offenders(${wide.length}; clientWidth ${edge}, innerWidth ${window.innerWidth}, pending stylesheets ${pendingSheets}, ${document.readyState}): ${names.join(", ") || "none"}`;
          });
          failures.push(`${route} ${finding.kind}: ${finding.a} | ${finding.b} ${finding.text} [${finding.box}]${offenders}`);
        }
      }
    } finally {
      await context.close();
    }
    expect(failures, `overlapping or clipped text at ${width}px:\n${failures.join("\n")}`).toEqual([]);
  });
}
