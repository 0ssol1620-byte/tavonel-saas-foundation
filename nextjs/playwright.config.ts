const playwrightPackage =
  process.env.PLAYWRIGHT_TEST_PACKAGE ?? "@playwright/test";
const playwrightModule = await import(playwrightPackage);
const { defineConfig } =
  "defineConfig" in playwrightModule
    ? playwrightModule
    : playwrightModule.default;

const widths = [1920, 1440, 1280, 1024, 768, 390, 360] as const;

/*
  The specs added by the 2026-09-11 competitive-audit QA lane (V01-V05, V08, S07, U06).

  Named as a set because they are run by their own projects: each drives the viewport, context or
  media it needs from inside the test, so running them once per width project would repeat the
  same measurement seven times. `auditWidthSpecs` is the subset for which the viewport is the
  variable rather than something the spec sets itself.

  `self-serve-journey` (journey A7, JOURNEY-MAP-2026-10-17 §8.1) joins the set for the same reason:
  it runs once at 1440 and opens its own 360/390/430 contexts for the phone checks.
*/
const auditSpecs = /(overflow-audit|overlap-audit|contrast-zoom-audit|dialog-focus-audit|film-fallback-audit|film-motion-control-audit|failure-states-audit|billing-lifecycle|cross-tenant-negative|compile-resume|workspace-intake-triage|self-serve-journey)\.spec\.ts/;
const auditWidthSpecs = /(contrast-zoom-audit|failure-states-audit|billing-lifecycle)\.spec\.ts/;
/*
  The V34 QA matrix (lane F-qa) and its self-test. They set their own widths, engines and media from
  inside the test, so the seven width projects and the reduced-motion project skip them: running them
  there would repeat the matrix once per width. The v34-* projects below run them, once per engine.
*/
const v34Specs = /v34-(matrix|support\.selftest)\.spec\.ts/;
const testPort = Number(process.env.PLAYWRIGHT_PORT ?? "3117");
/*
  PLAYWRIGHT_BASE_URL points the suite at a deployment instead of the local server.

  Added to run the launch suite against a Vercel Preview, which is the only place some
  questions can be answered -- whether a prefetch race reproduces on real hosting is not
  something `pnpm start` on one machine can decide either way. Setting it implies an external
  server, so the built-in webServer is skipped without needing both variables.
*/
const externalBaseUrl = process.env.PLAYWRIGHT_BASE_URL?.trim();
const testBaseUrl = externalBaseUrl || `http://127.0.0.1:${testPort}`;
const usesExternalServer = Boolean(externalBaseUrl) || process.env.PLAYWRIGHT_EXTERNAL_SERVER === "1";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: true,
  retries: 1,
  // Repair-scope CI sets PLAYWRIGHT_WORKERS=4: ubuntu-latest has 4 vCPU but Playwright's CI default is 2 workers,
  // and the browser step is the long pole of that job. Unset elsewhere, so local runs keep the default.
  workers: process.env.PLAYWRIGHT_WORKERS ? Number(process.env.PLAYWRIGHT_WORKERS) : undefined,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    browserName: "chromium",
    baseURL: testBaseUrl,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [
    ...widths.map(width => ({
      name: `${width}`,
      testIgnore: [/launch-qa.*\.spec\.ts/, auditSpecs, v34Specs],
      use: { viewport: { width, height: width <= 390 ? 844 : 900 } },
    })),
    /*
      UX-L6 (UX-PLAN-2026-10-17 sections 3.6 and 8.2, R4-MJ2): the two wide phones, for the consent
      spec only.

      At 390x844 and 360x844 the hero film reaches the bottom sheet's 104px zone, so the 8 s sheet
      always waits and the checks of what it may cover never ran there. At 430x932 the frame ends
      above the zone and the sheet opens; 412x915 sits at the zone's edge (frame bottom 811-824px
      against a zone from 811, EN/KO). Both are the devices' own CSS viewports.
      Scoped to marketing-consent.spec.ts instead of joining `widths`: the other phone checks set
      their own 412/430 viewports from project 390, and two more width projects would run every
      other spec twice more. launch-qa's consent step runs all projects, so it runs these.
    */
    ...([[412, 915], [430, 932]] as const).map(([width, height]) => ({
      name: `${width}`,
      testMatch: /marketing-consent\.spec\.ts/,
      use: { viewport: { width, height } },
    })),
    {
      name: "reduced-motion",
      testIgnore: [/launch-qa.*\.spec\.ts/, auditSpecs, v34Specs],
      use: {
        viewport: { width: 1440, height: 900 },
        reducedMotion: "reduce" as const,
      },
    },
    /*
      The competitive-audit QA specs, run once rather than once per width.

      They are excluded from the seven width projects above because each of them drives the
      viewports, contexts and media it needs -- `overflow-audit` walks all seven widths itself,
      `film-fallback-audit` opens 899 and 901, `contrast-zoom-audit` builds a 640px/2x context
      for 200% zoom. Running them in the width projects as well would multiply 544 tests by
      seven to re-measure what the spec already measured.

      `audit-768` and `audit-1280` add the two viewports the product-qa job never covered --
      the tablet edge and the small laptop -- for the specs where viewport is the variable.
      `overflow-audit` is not among them: it covers both widths from the inside.
    */
    {
      name: "audit",
      testMatch: auditSpecs,
      use: { viewport: { width: 1440, height: 900 } },
    },
    ...([768, 1280] as const).map(width => ({
      name: `audit-${width}`,
      testMatch: auditWidthSpecs,
      use: { viewport: { width, height: width === 768 ? 1024 : 900 } },
    })),
    /*
      V34 matrix (D33 §5): one project per engine, all at 1440x900 light. The width, the reduced-motion
      and the forced-colors contexts are opened inside the spec. Run recipe, from the lane receipt:
      V34_QA_OUT=outputs/v34/qa/<sha> V34_QA_COMMIT=<sha> PLAYWRIGHT_EXTERNAL_SERVER=1
      PLAYWRIGHT_BASE_URL=http://127.0.0.1:3117 playwright test --project=v34-chromium
      The held-route 404 check runs the SEO pass against the production-mode server with
      V34_SERVER_MODE=production and --grep '@pass:seo'.
    */
    ...(["chromium", "firefox", "webkit"] as const).map(browserName => ({
      name: `v34-${browserName}`,
      testMatch: /v34-matrix\.spec\.ts/,
      use: {
        browserName,
        viewport: { width: 1440, height: 900 },
        colorScheme: "light" as const,
        /*
          Untraced in every engine. WebKit: the same Windows trace deadlock the launch projects document
          below. All: the contrast, keyboard and consent passes are hundreds of actions and screenshots
          each, and the trace's per-action snapshots took them past 120 s on a loaded machine where the
          untraced run takes 15-25 s. `trace` is worker-scoped, so it cannot be turned off for those
          tests alone. Assertions and failure screenshots are unchanged.
        */
        trace: "off" as const,
      },
    })),
    /* The harness's own fixtures; needs no server. Run with PLAYWRIGHT_EXTERNAL_SERVER=1. */
    {
      name: "v34-selftest",
      testMatch: /v34-support\.selftest\.spec\.ts/,
      use: { browserName: "chromium" as const },
    },
    ...(["chromium", "firefox", "webkit"] as const).map(browserName => ({
      name: `launch-${browserName}`,
      testMatch: /launch-qa.*\.spec\.ts/,
      use: {
        browserName,
        viewport: { width: 1440, height: 900 },
        // Playwright 1.62's Windows WebKit port can deadlock while recording a trace for native
        // <details> interactions even when the same assertions finish immediately with tracing
        // disabled. Chromium/Firefox retain failure traces; WebKit keeps failure screenshots and
        // all assertions, but skips the instrumentation that can turn a passing browser flow into
        // a runner timeout. CI's browser coverage is unchanged.
        trace: browserName === "webkit" ? "off" as const : "retain-on-failure" as const,
      },
    })),
  ],
  webServer: usesExternalServer ? undefined : {
    // Exercise the production CSP. Next's development React Refresh runtime
    // requires eval, which the shipped policy intentionally forbids.
    // CI runs check, tests, and the full build in its required nextjs job. The browser suites
    // need a production bundle, not another copy of prebuild's full check and 5,000+ tests.
    command: `pnpm exec next build && pnpm start --hostname 127.0.0.1 --port ${testPort}`,
    url: `${testBaseUrl}/workspace`,
    reuseExistingServer: false,
    timeout: Number(process.env.PLAYWRIGHT_WEB_SERVER_TIMEOUT ?? "300000"),
    env: {
      NEXT_PUBLIC_SUPABASE_URL: "https://test.supabase.co",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "foundation-browser-e2e-anon-key",
      PLAYWRIGHT_LOCAL_HTTP: "1",
      // WO-CN-12A / WO-CN-08: the connect pages are off by default; the fixture build turns them on with sample data.
      TAVONEL_CONNECT_AGENT_PAGE_ENABLED: "true",
      TAVONEL_CONNECT_DEVICE_PAGE_ENABLED: "true",
      TAVONEL_CONNECT_UI_FIXTURE: "true",
    },
  },
});
