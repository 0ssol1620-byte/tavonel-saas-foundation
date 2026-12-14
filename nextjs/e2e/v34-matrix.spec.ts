/**
 * V34 route x width matrix (architecture section 5). Run against ONE built server:
 *
 *   V34_SHOW_HELD=1 pnpm start --port 3117     (QA mode, every route renders)
 *   VERCEL_ENV=production pnpm start --port 3118   (production mode, held routes 404)
 *
 * Every held route, /film included, answers 404 on a server started without V34_SHOW_HELD=1 (and not a
 * Vercel preview): the page calls releaseGate and /film's layout uses the same helper (lib/v34/release.ts).
 * The matrix opens its contexts with bypassCSP (the app's style-src-elem 'self' refuses the style
 * the passes inject) and with the analytics consent declined (a fixed panel would sit over the footer).
 *   PLAYWRIGHT_EXTERNAL_SERVER=1 PLAYWRIGHT_BASE_URL=http://127.0.0.1:3117 V34_QA_OUT=<dir> \
 *     playwright test e2e/v34-matrix.spec.ts --project=v34-chromium
 *
 * Select subsets with --grep on the tags: @route:/world, @w:412, @pass:contrast. Env filters:
 * V34_ROUTE (comma list of paths), V34_RELEASE (live | held: only the registry rows in that state),
 * V34_WIDTHS (comma list), V34_SERVER_MODE (qa | production, for the SEO pass). Violations are collected per route and per pass, never stopping at the first, and
 * written to <V34_QA_OUT>/receipt.json; full-page screenshots at 1440 and 412 go to
 * <V34_QA_OUT>/<engine>/<route-key>/<width>-<scheme>.png.
 */

import { expect, test, type Page } from "@playwright/test";
import { routeDesign } from "@/lib/v34/route-design";
import {
  V34_WIDTHS,
  applyTextZoom200,
  collect,
  colorSchemePass,
  forcedColorsPass,
  layoutPass,
  openContext,
  openZoomedContext,
  pressedFramesPass,
  reducedMotionPass,
  statePass,
  textStructurePass,
  type Violation,
} from "./support/v34-passes";
import { contrastPass, controlContrast, controlContrastPass, openContentDetails } from "./support/v34-contrast";
import { DRAWER_MAX_WIDTH, DRAWER_TRIGGER, drawerPass, moreMenuPass, tapUntilOpen } from "./support/v34-drawer";
import { keyboardWalk } from "./support/v34-keyboard";
import { WORLD_ROOT, assertWorldAgreement, forceWorldMode, readWorldState, staticSvgCounts, waitForWorldLive, type WorldMode, type WorldState } from "./support/v34-world";
import { checkSeo, checkSeoUnique, fetchSeo, fetchSitemapPaths, type SeoFacts } from "./support/v34-seo";
import { flushReceipt, qaOut, record, screenshotPath, writeScreenshot } from "./support/v34-receipt";

/* `rootScheme`: a route whose RouteDesign ground is deep (lib/v34/route-design.ts: Home (body bands since stage 3.1), /compare, /benchmarks, /guide, /pricing (stage 2.3), the docs, /api, /cookbooks and /changelog (stage 3-2), the trust and legal pages (stage 3.3), /evaluation, /reproducibility, /sources, /research/notes, /demo and /benchmarks/gdp-pdf (stage 3-4), /platform, /compiler, /methods and /capabilities (stage 3-5), /solutions, /markets, /personal and /enterprise (stage 3-6a), /security, /evidence, /changes and /engineering (stage 3-6b), /connect, /developers, /world, /studio and /research (with /research/*, stage 3-7a), /company, /contact, /journal, /journal/* and /billing (stage 3-7b; the held /journal/markets and /journal/property rows are deep in the manifest but serve 404, and /community stays a paper row) and,
   since stage 2.4, /explore, whose workbench kept a dark root under the V34 header since WO-CI-6C and used to declare it here)
   has the dark root (tokens.module.css, dark-theme stage 2.1); every other V34 body is light. A row can still declare one. */
type RouteRow = { path: string; release: "live" | "held"; rootScheme?: "dark" };
const rootSchemeOf = (path: string, declared?: "dark") => declared ?? (routeDesign(path)?.ground === "deep" ? "dark" : "light");

/*
  Lane F-lib builds "@/lib/v34/routes"; until integration the import is allowed to fail so this
  file still loads (the matrix then registers a single skipped placeholder). The registry is read
  by shape: the first array export whose rows carry a `path`, with `release` (or `status`) saying
  live or held.
*/
async function loadRoutes(): Promise<RouteRow[]> {
  const mod = (await import("@/lib/v34/routes").catch((error: unknown) => {
    // Only "the module is not there" is tolerated; an alias, syntax or evaluation error must fail the run.
    const e = error as { code?: string; message?: string };
    const msg = e.message ?? "";
    const missing = (e.code === "ERR_MODULE_NOT_FOUND" || /Cannot find module|Failed to resolve|Could not resolve/i.test(msg)) && /lib\/v34\/routes/.test(msg);
    if (!missing) throw error;
    return null;
  })) as Record<string, unknown> | null;
  if (!mod) return [];
  const candidates = [mod.V34_ROUTES, mod.ROUTES, mod.routes, mod.default, ...Object.values(mod)];
  const list = candidates.find((c): c is Record<string, unknown>[] => Array.isArray(c) && c.length > 0 && typeof (c[0] as { path?: unknown })?.path === "string");
  return (list ?? []).map(r => ({
    path: String(r.path),
    release: (r.release ?? r.status) === "held" ? "held" : "live",
  }));
}

const only = (name: string) => process.env[name]?.split(",").map(s => s.trim()).filter(Boolean) ?? null;
const routeFilter = only("V34_ROUTE");
const widthFilter = only("V34_WIDTHS")?.map(Number);
const serverMode = process.env.V34_SERVER_MODE === "production" ? "production" : "qa";
const releaseFilter = process.env.V34_RELEASE?.trim() || null;
if (releaseFilter !== null && releaseFilter !== "live" && releaseFilter !== "held") {
  throw new Error(`V34_RELEASE must be "live" or "held", got ${JSON.stringify(releaseFilter)}`);
}

/*
  Pages that render a V34 body but are not one of the 43 targets, so the registry has no row for
  them (architecture section 1.2: /research/program is the old /research body in its new place), and
  pages that share a component a V34 body renders (/evaluation renders the /contact form,
  components/contact-form.tsx). Without a row here the matrix never opens them.
*/
const V34_BODIES_OUTSIDE_REGISTRY: RouteRow[] = [
  { path: "/research/program", release: "live" },
  { path: "/evaluation", release: "live" },
  { path: "/explore", release: "live" },
];

const registryRoutes = await loadRoutes();
const allRoutes = registryRoutes.length > 0 ? [...registryRoutes, ...V34_BODIES_OUTSIDE_REGISTRY.filter(r => !registryRoutes.some(x => x.path === r.path))] : [];
const routes = allRoutes.filter(r => (!routeFilter || routeFilter.includes(r.path)) && (!releaseFilter || r.release === releaseFilter));

/*
  A run checks every route it was asked for, or fails. A path V34_ROUTE names that has no row would
  run nothing for it, and the run would pass on fewer routes than requested: Git Bash rewrites a
  leading "/platform" into a Windows path unless MSYS_NO_PATHCONV=1 is set, which silently dropped
  the first route of a list twice.
*/
const unknownRoutes = routeFilter?.filter(path => !allRoutes.some(r => r.path === path)) ?? [];
if (unknownRoutes.length > 0) {
  test("V34_ROUTE names only routes the matrix has rows for", () => {
    expect(unknownRoutes, `requested ${routeFilter!.length} route(s), ${routes.length} have rows`).toEqual([]);
  });
}
// V34_WIDTHS may also name a width off the standard list (920, inside the 900-959 hero tray range) to probe a breakpoint.
const widths: number[] = widthFilter ?? [...V34_WIDTHS];
const SCHEMES = ["light", "dark"] as const;
const SHOT_WIDTHS: readonly number[] = [1440, 412];
// Routes that carry the live world island. `/` left this list when the hero's picture became the film: it keeps every other pass,
// and its "world modes agree" test (same name, same count) asserts the island is absent instead.
const WORLD_ROUTES = ["/world"];
const at = (...w: number[]) => widths.filter(x => w.includes(x));

const tags = (route: string, width: number | "*", pass: string) => ({ tag: ["@v34", `@route:${route}`, `@w:${width}`, `@pass:${pass}`] });

async function settle(page: Page, route: string, query = ""): Promise<void> {
  await page.goto(route + query, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("load").catch(() => undefined);
  await page.waitForTimeout(500);
}

function report(route: string, width: number, violations: Violation[]): string {
  return `${route} @${width}: ${violations.length} violation(s)\n${violations.map(v => `  [${v.pass}] ${v.selector}: ${v.detail}`).join("\n")}`;
}

test.afterAll(() => {
  flushReceipt();
});

if (routes.length === 0) {
  test("v34 route registry is not available yet", async () => {
    // A real QA run (V34_QA_OUT set) with no registry fails: never a green run with zero checks.
    expect(process.env.V34_QA_OUT, '"@/lib/v34/routes" did not load during a QA run').toBeUndefined();
    test.skip(true, '"@/lib/v34/routes" did not load (lane F-lib has not been integrated)');
  });
}

for (const { path: route, release, rootScheme: declaredScheme } of routes) {
  const rootScheme = rootSchemeOf(route, declaredScheme);
  const heldInProduction = release === "held" && serverMode === "production";

  /* Default-state passes at every width, in light and dark OS appearance. */
  for (const width of widths) {
    test(`${route} ${width}px layout and text`, tags(route, width, "layout"), async ({ browser, browserName }) => {
      test.skip(heldInProduction, "held routes 404 in production mode; the SEO pass covers them");
      const all: Violation[] = [];
      for (const scheme of SCHEMES) {
        const ctx = await openContext(browser, width, { colorScheme: scheme });
        const page = await ctx.newPage();
        try {
          await settle(page, route);
          const violations = await collect({
            layout: () => layoutPass(page),
            text: () => textStructurePass(page),
            scheme: () => colorSchemePass(page, rootScheme),
          });
          const out = qaOut();
          let screenshot: string | undefined;
          let screenshotSha256: string | undefined;
          if (out && SHOT_WIDTHS.includes(width)) {
            screenshot = screenshotPath(out, browserName, route, width, scheme);
            screenshotSha256 = writeScreenshot(screenshot, await page.screenshot({ fullPage: true }));
          }
          record({ route, width, engine: browserName, colorScheme: scheme, pass: "layout", violations, screenshot, screenshotSha256, browserVersion: browser.version() });
          all.push(...violations.map(v => ({ ...v, detail: `${scheme}: ${v.detail}` })));
        } finally {
          await ctx.close();
        }
      }
      expect(all, report(route, width, all)).toEqual([]);
    });
  }

  /* Rendered-pixel contrast, both appearances. */
  for (const width of at(412, 1440)) {
    test(`${route} ${width}px contrast`, tags(route, width, "contrast"), async ({ browser, browserName }) => {
      test.skip(heldInProduction, "held in production");
      // Two appearances, up to 90 sampled elements each, one screenshot per text line: a long page needs more than the default 30s.
      // /world at 1440px measures the heavy Living Atlas page (WebGL + hundreds of nodes) and has exceeded
      // 120s on loaded CI runners three times on #340 while passing locally in ~30s; give that one case 240s.
      test.setTimeout(route === "/world" && width === 1440 ? 240_000 : 120_000);
      const all: Violation[] = [];
      for (const scheme of SCHEMES) {
        const ctx = await openContext(browser, width, { colorScheme: scheme });
        const page = await ctx.newPage();
        try {
          // The world island steps its focus cycle while the page is live, so a claim panel can unmount mid-pass and its text can never be measured (WO-CI-35). Measure contrast against the frozen frame the island documents for QA: the camera is pinned and the cycle is stopped, so every sampled element stays mounted.
          await settle(page, route, WORLD_ROUTES.includes(route) ? "?v34-world=freeze" : "");
          const text = await contrastPass(page);
          const measured = await controlContrast(page);
          const controls = measured.violations;
          // How many elements each pass measured, so a row that passes on next to nothing shows it in the receipt.
          const checked: Record<string, number> = { text: text.checked, controls: measured.checked };
          // Text and controls inside a closed <details> body are not painted, so both passes above skip them (an unpainted box samples whatever lies beneath).
          // Open the content disclosures in main and measure both again; the text pass is scoped to the disclosures so its sample cap is spent on them.
          const closed = await openContentDetails(page);
          const reported = [...text.reported];
          const excepted = [...text.excepted];
          if (closed > 0) {
            const seen = new Set(controls.map(v => `${v.selector} ${v.detail}`));
            const again = await controlContrast(page);
            checked.controlsDetailsOpen = again.checked;
            controls.push(...again.violations.filter(v => !seen.has(`${v.selector} ${v.detail}`)).map(v => ({ ...v, detail: `details open: ${v.detail}` })));
            const seenText = new Set(text.violations.map(v => `${v.selector} ${v.detail}`));
            const opened = await contrastPass(page, { scope: "main details" });
            checked.textDetailsOpen = opened.checked;
            text.violations.push(...opened.violations.filter(v => !seenText.has(`${v.selector} ${v.detail}`)).map(v => ({ ...v, detail: `details open: ${v.detail}` })));
            reported.push(...opened.reported);
            excepted.push(...opened.excepted);
          }
          const violations = [...text.violations, ...controls];
          record({ route, width, engine: browserName, colorScheme: scheme, pass: "contrast", violations, reported, excepted, checked });
          all.push(...violations.map(v => ({ ...v, detail: `${scheme}: ${v.detail}` })));
        } finally {
          await ctx.close();
        }
      }
      expect(all, report(route, width, all)).toEqual([]);
    });
  }

  /* Keyboard walk, then state passes, on the two screenshot widths. */
  for (const width of at(412, 1440)) {
    test(`${route} ${width}px keyboard and states`, tags(route, width, "keyboard"), async ({ browser, browserName }) => {
      test.skip(heldInProduction, "held in production");
      // A 250-stop walk, twelve hover targets, and a context close that waits on the page's GL context under load.
      test.setTimeout(90_000);
      const ctx = await openContext(browser, width);
      const page = await ctx.newPage();
      try {
        await settle(page, route);
        // The island swaps its controls and links as it loads and then every 6 s; walk the live page, not the image it replaces.
        if (WORLD_ROUTES.includes(route)) await waitForWorldLive(page);
        const walk = await keyboardWalk(page);
        const states = await collect({ states: () => statePass(page) });
        const violations = [...walk.violations, ...states];
        record({ route, width, engine: browserName, colorScheme: "light", pass: "keyboard", state: `${walk.stops} stops`, violations, reported: walk.reported });
        expect(violations, report(route, width, violations)).toEqual([]);
      } finally {
        await ctx.close();
      }
    });
  }

  /* Reduced motion and forced colours (Chromium only: forcedColors emulation). */
  for (const width of at(1440)) {
    test(`${route} ${width}px reduced motion and forced colors`, tags(route, width, "motion"), async ({ browser, browserName }) => {
      test.skip(heldInProduction || browserName !== "chromium", "held in production, or forced-colors emulation is Chromium-only");
      const ctx = await openContext(browser, width);
      const page = await ctx.newPage();
      try {
        await settle(page, route);
        const motion = await reducedMotionPass(page);
        const forced = await forcedColorsPass(page);
        // Last: it presses every aria-pressed control (and back), which a segmented choice does not undo.
        await page.emulateMedia({ forcedColors: "none" });
        const pressed = await pressedFramesPass(page);
        const violations = [...motion, ...forced, ...pressed];
        record({ route, width, engine: browserName, colorScheme: "light", pass: "motion-forced-colors", violations });
        expect(violations, report(route, width, violations)).toEqual([]);
      } finally {
        await ctx.close();
      }
    });
  }

  /* 200% zoom: half the CSS viewport at DPR 2 for every width >= 640, plus one 200% text-size pass. */
  for (const width of widths.filter(w => w >= 640)) {
    test(`${route} ${width}px 200% zoom`, tags(route, width, "zoom"), async ({ browser, browserName }) => {
      test.skip(heldInProduction, "held in production");
      const ctx = await openZoomedContext(browser, width);
      const page = await ctx.newPage();
      try {
        await settle(page, route);
        const violations = [...(await layoutPass(page))];
        if (width === 1440) {
          await applyTextZoom200(page);
          violations.push(...(await layoutPass(page)).map(v => ({ ...v, detail: `text 200%: ${v.detail}` })));
        }
        record({ route, width, engine: browserName, colorScheme: "light", pass: "zoom", state: "200%", violations });
        expect(violations, report(route, width, violations)).toEqual([]);
      } finally {
        await ctx.close();
      }
    });
  }

  /*
    The phone and tablet drawer (WO-CI-9), at every width of the run that it serves: it opens, its
    contents hold contrast while open, Escape closes it and returns focus without reaching the page's
    own key listeners (WO-CI-14), a followed link closes it. The page is opened at its first response
    byte, not settled, so taps lost before hydration are measured.
  */
  for (const width of widths.filter(w => w <= DRAWER_MAX_WIDTH)) {
    test(`${route} ${width}px drawer`, tags(route, width, "drawer"), async ({ browser, browserName }) => {
      test.skip(heldInProduction, "held in production");
      // Up to 30 sampled lines and 30 controls in the drawer, an Escape round and two followed links.
      test.setTimeout(120_000);
      const ctx = await openContext(browser, width);
      const page = await ctx.newPage();
      try {
        await page.goto(route, { waitUntil: "commit" });
        const drawer = await drawerPass(page, route);
        // A page outside the registry may carry another shell; every registry route must carry the V34 header.
        const outsideRegistry = !registryRoutes.some(r => r.path === route);
        if (!drawer.hasHeader && outsideRegistry) {
          record({ route, width, engine: browserName, colorScheme: "light", pass: "drawer", state: "no V34 header: not a V34-shell page", violations: [] });
          test.skip(true, `${route} renders no V34 header (outside the registry), so it has no V34 drawer`);
        }
        record({ route, width, engine: browserName, colorScheme: "light", pass: "drawer", violations: drawer.violations, reported: drawer.reported });
        expect(drawer.violations, report(route, width, drawer.violations)).toEqual([]);
      } finally {
        await ctx.close();
      }
    });
  }

  /* Above the drawer's widths the header's More menu holds the same Escape promises (WO-CI-14). */
  for (const width of widths.filter(w => w > DRAWER_MAX_WIDTH)) {
    test(`${route} ${width}px more menu`, tags(route, width, "drawer"), async ({ browser, browserName }) => {
      test.skip(heldInProduction, "held in production");
      const ctx = await openContext(browser, width);
      const page = await ctx.newPage();
      try {
        await settle(page, route);
        const outsideRegistry = !registryRoutes.some(r => r.path === route);
        if (outsideRegistry && (await page.locator("[data-v34-header]").count()) === 0) {
          record({ route, width, engine: browserName, colorScheme: "light", pass: "menu", state: "no V34 header: not a V34-shell page", violations: [] });
          test.skip(true, `${route} renders no V34 header (outside the registry), so it has no V34 More menu`);
        }
        const violations = await moreMenuPass(page);
        record({ route, width, engine: browserName, colorScheme: "light", pass: "menu", violations });
        expect(violations, report(route, width, violations)).toEqual([]);
      } finally {
        await ctx.close();
      }
    });
  }

  /* World: three modes forced, one digest. */
  if (route === "/" || WORLD_ROUTES.includes(route)) {
    for (const width of at(412, 1440)) {
      test(`${route} ${width}px world modes agree`, tags(route, width, "world"), async ({ browser, browserName }) => {
        test.skip(heldInProduction, "held in production");
        if (route === "/") {
          // The hero's picture is the product film, not the world island: same test name and count, asserting what is true now.
          const ctx = await openContext(browser, width);
          const page = await ctx.newPage();
          try {
            await settle(page, route);
            const violations: Violation[] = [];
            const islands = await page.locator(`${WORLD_ROOT}, [data-world-root], [data-world-instrument]`).count();
            if (islands !== 0) violations.push({ pass: "world", selector: WORLD_ROOT, detail: `${islands} world island node(s) on Home; the hero's picture is the film` });
            const films = await page.locator("[data-film-state]").count();
            if (films !== 1) violations.push({ pass: "world", selector: "[data-film-state]", detail: `${films} film slot(s) on Home, expected exactly 1` });
            record({ route, width, engine: browserName, colorScheme: "light", pass: "world", state: "no world island; film slot present", violations });
            expect(violations, report(route, width, violations)).toEqual([]);
          } finally {
            await ctx.close();
          }
          return;
        }
        const states: Partial<Record<WorldMode, WorldState>> = {};
        let svg: { nodes: number; edges: number } | undefined;
        let webglAvailable = true;
        // The hero is live at every width since PR-1 (no 900px static gate): each forced mode must reach its own mode.
        for (const mode of ["webgl", "canvas2d", "static"] as const) {
          const ctx = await openContext(browser, width);
          const page = await ctx.newPage();
          try {
            await forceWorldMode(page, mode);
            await settle(page, route);
            // The island loads on idle once the static image has painted; reveal it either way.
            await page.getByRole("button", { name: /explore the layers/i }).first().click({ timeout: 1500 }).catch(() => undefined);
            states[mode] = await readWorldState(page, mode);
            if (mode === "webgl") webglAvailable = await page.evaluate(() => !!document.createElement("canvas").getContext("webgl"));
            svg ??= await staticSvgCounts(page);
          } finally {
            await ctx.close();
          }
        }
        // Only a browser whose own probe has no WebGL drops the mode; a renderer that falls to canvas2d where WebGL exists is a violation.
        const noWebgl = !webglAvailable;
        if (noWebgl) delete states.webgl;
        const violations = assertWorldAgreement(states, svg);
        record({ route, width, engine: browserName, colorScheme: "light", pass: "world", state: noWebgl ? "webgl unavailable in this browser" : "all three modes", violations });
        expect(violations, report(route, width, violations)).toEqual([]);
      });
    }
  }
}

/*
  The drawer before hydration, measured and reported, not judged: the trigger is a React button, so a
  tap before the page's scripts run opens nothing. Locally the scripts land before the first tap can,
  so the window a slow phone has is reproduced by holding every script chunk 1.5 s. One route: the
  trigger is the same shell component on every page.
*/
if (routes.some(r => r.path === "/")) {
  for (const width of widths.filter(w => w <= DRAWER_MAX_WIDTH)) {
    test(`/ ${width}px drawer before hydration`, tags("/", width, "drawer"), async ({ browser, browserName }) => {
      const ctx = await openContext(browser, width);
      const page = await ctx.newPage();
      try {
        await page.route("**/_next/static/chunks/**", async r => {
          await new Promise(done => setTimeout(done, 1500));
          await r.continue().catch(() => undefined);
        });
        await page.goto("/", { waitUntil: "commit" });
        await page.locator(DRAWER_TRIGGER).first().waitFor({ state: "visible", timeout: 10_000 });
        const first = await tapUntilOpen(page, 20_000);
        const violations: Violation[] = first ? [] : [{ pass: "drawer-open", selector: DRAWER_TRIGGER, detail: "tapping the trigger for 20 s with scripts held 1.5 s never opened the drawer" }];
        const reported: Violation[] = first ? [{ pass: "drawer-hydration", selector: DRAWER_TRIGGER, detail: `scripts held 1.5 s: ${first.lost} tap(s) on the visible trigger opened nothing; the first open came ${first.ms} ms after the trigger showed` }] : [];
        record({ route: "/", width, engine: browserName, colorScheme: "light", pass: "drawer-hydration", state: "script chunks held 1.5 s", violations, reported });
        expect(violations, report("/ (before hydration)", width, violations)).toEqual([]);
      } finally {
        await ctx.close();
      }
    });
  }
}

/*
  The consent panel is the one surface every other pass answers away (declined in openContext). Home is
  where it first shows: left pending, it is waited for and then judged on its own, in the two screenshot widths.
*/
if (routes.some(r => r.path === "/")) {
  for (const width of at(412, 1440)) {
    test(`/ ${width}px consent panel`, tags("/", width, "consent"), async ({ browser, browserName }) => {
      test.setTimeout(120_000);
      const ctx = await openContext(browser, width, { consent: "pending" });
      const page = await ctx.newPage();
      try {
        // Same frozen frame as the contrast pass: the claim panel must stay mounted while its text is measured.
        await settle(page, "/", "?v34-world=freeze");
        const panel = page.locator("[data-marketing-consent-panel]");
        await expect(panel, "the consent panel did not appear").toBeVisible({ timeout: 20_000 });
        // Judge the panel where it rests, not mid-way through its entry animation.
        await panel.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)));
        const text = await contrastPass(page);
        const violations: Violation[] = [...text.violations, ...(await controlContrastPass(page))];
        if (browserName === "chromium") violations.push(...(await forcedColorsPass(page)));
        await page.emulateMedia({ forcedColors: "none" });
        const walk = await keyboardWalk(page);
        violations.push(...walk.violations);
        // The panel's controls exist only in this state, so the default-state hover sample never sees them: hover every one here.
        violations.push(...(await statePass(page, "[data-marketing-consent-panel]")));
        record({ route: "/", width, engine: browserName, colorScheme: "light", pass: "consent", state: "pending", violations, reported: text.reported });
        expect(violations, report("/ (consent pending)", width, violations)).toEqual([]);
      } finally {
        await ctx.close();
      }
    });
  }
}

/* SEO: one test over the whole set, because uniqueness is a property of the set. */
test("v34 SEO set", tags("*", "*", "seo"), async ({ request, browserName }) => {
  test.skip(routes.length === 0, "no route registry");
  const sitemap = await fetchSitemapPaths(request);
  const rows: { route: string; facts: SeoFacts }[] = [];
  const all: Violation[] = [];
  for (const { path: route, release } of routes) {
    const facts = await fetchSeo(request, route);
    rows.push({ route, facts });
    const violations = checkSeo(facts, { route, release, server: serverMode, inSitemap: sitemap.has(route) });
    record({ route, width: 0, engine: browserName, colorScheme: "light", pass: "seo", state: serverMode, violations });
    all.push(...violations);
  }
  const unique = checkSeoUnique(rows);
  record({ route: "*", width: 0, engine: browserName, colorScheme: "light", pass: "seo-unique", violations: unique });
  all.push(...unique);
  expect(all, all.map(v => `[${v.pass}] ${v.selector}: ${v.detail}`).join("\n")).toEqual([]);
});

/*
  Held routes, by measurement and not by reading source order (WO-FND-INT-2 item 4). Run against a server
  started WITHOUT V34_SHOW_HELD (and not a Vercel preview), with V34_SERVER_MODE=production: every held
  registry route must answer 404 and five live routes 200. It is skipped, with the reason, on the QA-mode
  server, where the flag is on and every held route renders.
*/
test("held routes answer 404 and live routes 200 on a server without V34_SHOW_HELD", tags("*", "*", "held"), async ({ request }) => {
  test.skip(serverMode !== "production", "the server runs with V34_SHOW_HELD=1 (V34_SERVER_MODE is not production), so held routes render by design");
  const held = registryRoutes.filter(r => r.release === "held");
  const live = registryRoutes.filter(r => r.release === "live").slice(0, 5);
  expect(held.length, "the registry has held routes").toBeGreaterThan(0);
  expect(live.length, "the registry has five live routes").toBe(5);
  const status = async (route: string) => (await request.get(route, { maxRedirects: 0 })).status();
  const wrong: string[] = [];
  for (const { path } of held) if ((await status(path)) !== 404) wrong.push(`held ${path} did not answer 404`);
  for (const { path } of live) if ((await status(path)) !== 200) wrong.push(`live ${path} did not answer 200`);
  expect(wrong).toEqual([]);
});
