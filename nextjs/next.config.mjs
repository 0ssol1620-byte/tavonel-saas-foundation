import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readDeploymentGateSurface } from "./scripts/gate-surface.mjs";

const packageRoot = dirname(fileURLToPath(import.meta.url));
const localHttpPlaywright = process.env.PLAYWRIGHT_LOCAL_HTTP === "1";
/*
  D-05 (docs/adr/0006). The gate-surface digest of this build's own commit, inlined as
  process.env.TAVONEL_GATE_SURFACE_SHA256. The production build's first command
  (`node scripts/gate-surface.mjs --deploy`, the head of prebuild) computed it before any other
  repository code ran; this only reads that record, never recomputes. A production release recorded
  with the same digest covers this deployment; "" (not a Vercel production build, no record, no git,
  HEAD not VERCEL_GIT_COMMIT_SHA, a dirty checkout, no rules file) covers nothing, and the gate then
  needs a release for the exact SHA, as before. Printed so the build log shows it.
*/
const gateSurface = readDeploymentGateSurface() ?? "";
console.log(`customer-data gate surface: ${gateSurface || "none (exact-SHA release only)"}`);

const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.paddle.com https://*.paddle.com https://www.googletagmanager.com https://www.clarity.ms https://scripts.clarity.ms",
  /*
    §41 P-08. `'unsafe-inline'` on styles was covering two very different things, and only one of
    them is used.

    A `<style>` element executes attacker-authored CSS -- selector-driven exfiltration, an
    injected overlay over a real control. A `style="..."` attribute on an element React already
    decided to render is a far narrower thing. Splitting the directive keeps the second and drops
    the first, and it costs nothing here: the 27 prerendered pages of a production build contain
    **zero** `<style>` elements and 13 style attributes, and `app` + `components` contain zero
    `<style>` in source against 39 attribute uses. next/font emits a `<link rel="stylesheet">`,
    not the inline block an earlier note in `lib/csp-report-only.ts` assumed.

    `style-src` stays, and stays permissive, as the fallback for a browser too old to know the
    two narrower directives -- which is also the only browser that reaches the one runtime
    `<style>` injection in the bundle: pdf.js falls back to appending a `<style>` element for
    embedded font faces when `adoptedStyleSheets` is missing. Firefox 75-100 and Safari 15.4-16.3
    understand `style-src-elem` and lack `adoptedStyleSheets`, so on those the evidence viewer
    renders its PDF text in fallback fonts. That is the whole measured cost.

    `be17e00` added gtag.js to script-src after this was written. It is loaded as a
    `<script src>` by `components/marketing-consent.tsx` and injects no `<style>` element, so it
    does not change the measurement above. The same is true of the Microsoft Clarity tag added on
    2026-12-10: one `<script src>` inserted after an explicit choice, no `<style>` element.
  */
  "style-src 'self' 'unsafe-inline'",
  "style-src-elem 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data: blob: https://c.clarity.ms",
  "font-src 'self' data:",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://*.paddle.com https://*.r2.cloudflarestorage.com https://www.google-analytics.com https://region1.google-analytics.com https://*.clarity.ms",
  "frame-src 'self' https://*.paddle.com https://*.r2.cloudflarestorage.com",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  /*
    Production and HTTPS Preview must upgrade insecure subresources. The built-in Playwright
    server is intentionally plain HTTP, though, and WebKit applies this directive to localhost
    itself, turning same-origin CSS/JS requests into HTTPS requests for a port with no TLS
    listener. Omit only in that explicit local test-server process; production never sets it.

    BA-258 is that escape hatch going unused on the other path into the suite.
    `playwright.config.ts` sets `PLAYWRIGHT_LOCAL_HTTP=1` for the server it starts itself, but a
    lane running with `PLAYWRIGHT_EXTERNAL_SERVER=1` starts the server by hand -- and started
    without this variable, WebKit renders every route completely unstyled (Times New Roman, blue
    underlined links) and reports horizontal overflow at widths that have none. The first audit
    pass measured exactly that, and it was not a site defect.

    **It is a build-time switch.** `headers()` is evaluated once and serialized into
    `.next/routes-manifest.json`, so `next start` serves whatever the build decided and setting
    the variable only for `start` changes nothing -- which is a trap, because the server comes up
    and answers, and only WebKit says so, twenty minutes later, as a page with no CSS. The
    built-in `webServer` runs `pnpm build && pnpm start` under one env for exactly this reason.
    By hand:

        PLAYWRIGHT_LOCAL_HTTP=1 \
        NEXT_PUBLIC_SUPABASE_URL=https://test.supabase.co \
        NEXT_PUBLIC_SUPABASE_ANON_KEY=foundation-browser-e2e-anon-key \
        pnpm build && ... pnpm start --hostname 127.0.0.1 --port <port>

    The whole of the `webServer.env` block, and for the build as much as for the server: the two
    `NEXT_PUBLIC_` values are inlined into the client bundle at build time, so a build without
    them serves a bundle with no Supabase origin and every workspace spec fails on a page that is
    fine in production.

    Verify before spending an hour on the run: the CSP of any route must not end in
    `upgrade-insecure-requests`.

        curl -sD - -o /dev/null http://127.0.0.1:<port>/ | grep -i content-security-policy:

    The directive is deliberately not made conditional on the request's own scheme instead.
    `headers()` can branch on `x-forwarded-proto`, which a client is free to send, so the CSP of a
    production response would become something a visitor could ask to have weakened. A local
    variable that no deployment sets is the safer half of that trade.
  */
  localHttpPlaywright ? null : "upgrade-insecure-requests",
].filter(Boolean).join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
  { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), browsing-topics=()" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  /*
    T1-009. `preload` is the directive; the submission is a person's act.

    The header already carried a year and `includeSubDomains`, which are two of the three things
    hstspreload.org checks -- and the list refuses a domain whose header does not also say
    `preload`, so without this word the submission cannot be made at all. Adding it submits
    nothing and changes nothing a browser does today.

    The commitment it prepares is real and is the founder's to make rather than this lane's:
    every hostname under tavonel.com must serve HTTPS for as long as the domain is on the list,
    and removal from it takes months. The lane report names the submission as the founder's
    action.
  */
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains; preload" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
];

/** D33 §1.1 and decision 6. Source, then final destination. */
const V34_REDIRECTS = [
  ["/product", "/platform"],
  ["/product/compiled-world", "/world"],
  ["/product/continuous-knowledge", "/changes"],
  ["/product/document-understanding", "/compiler"],
  ["/product/knowledge-compiler", "/journal/compiler"],
  ["/how-it-works", "/compiler"],
  ["/knowledge-compiler", "/journal/compiler"],
  ["/integrations", "/connect"],
  ["/resources", "/journal"],
];

/*
  s56 red-team PR-G (2026-12-26): thin or redundant pages, answered with a 301 at the section that
  replaces each. Their page files stay; app/sitemap.ts and public/llms.txt do not list them. /explore
  is not one of them. Each anchor is an id on the destination page.
*/
const THIN_PAGE_REDIRECTS = [
  ["/docs/changelog", "/changelog"],
  ["/billing", "/pricing#credits"],
  ["/research/notes", "/benchmarks#methodology"],
  ["/evaluation", "/enterprise#evaluation-scope"],
  ["/methods", "/compiler"],
  ["/studio", "/demo#walkthrough"],
];

/*
  The bundled SEC 10-Q documents (public/explore-sample/sec-source/) link their certification
  exhibits by relative filename, and those files are not bundled. The documents are verbatim copies
  whose bytes are hashed, so the links are answered here with the same file on EDGAR instead of
  being edited. Accession numbers: lib/explore-sample.sources.json.
*/
const SEC_EXHIBIT_REDIRECTS = [
  ["000032019326000006", "12272025"],
  ["000032019326000013", "03282026"],
  ["000032019326000020", "06272026"],
].flatMap(([accession, periodEnd]) =>
  ["311", "312", "321"].map((exhibit) => {
    const file = `a10-qexhibit${exhibit}${periodEnd}.htm`;
    return {
      source: `/explore-sample/sec-source/${file}`,
      destination: `https://www.sec.gov/Archives/edgar/data/320193/${accession}/${file}`,
      permanent: false,
    };
  }),
);

/*
  Edge caching for the three per-request public marketing pages (docs/marketing-page-caching.md).
  /solutions is prerendered, so it is not listed.

  They stay `force-dynamic`: the CTA and /pricing's offer are still rendered at runtime from this
  deployment's environment, never baked at build time. Only Vercel's CDN keeps the rendered
  response, for five minutes, and its cache is scoped to the deployment. `Vercel-CDN-Cache-Control`
  is consumed by Vercel and not forwarded, so browsers keep Next's `private, no-store`.

  Exact paths only. A route belongs here only while its HTML is the same for every visitor (no
  cookie, request header or query read on the server); `lib/marketing-edge-cache.test.ts` guards it.
  Requests carrying the `rsc` header ask for the flight payload at the same URL and are left out.
*/
const EDGE_CACHED_MARKETING_PATHS = ["/", "/pricing", "/research"];
const marketingEdgeCacheHeaders = EDGE_CACHED_MARKETING_PATHS.map((source) => ({
  source,
  missing: [{ type: "header", key: "rsc" }],
  headers: [{ key: "Vercel-CDN-Cache-Control", value: "public, s-maxage=300" }],
}));

/** @type {import('next').NextConfig} */
const nextConfig = {
  /*
    CSS chunking stays off. Next 15.5 defaults to merging CSS modules across routes, so Home
    loaded render-blocking bundles containing agent/connect/evidence/solutions/workspace sheets
    it never renders: 8 files, 274,944 raw bytes in a local production build, with one live
    bundle 97.8% unused in Lighthouse. With merging disabled Home loads 5 files / 145,214 raw
    bytes (31,245 gzip) in import order; no stylesheet or class changes. The trade is less
    cross-route CSS sharing, measured here as the smaller first paint.
  */
  experimental: { cssChunking: false },
  poweredByHeader: false,
  // s56 vision reader (default off): the Ask route renders PDF pages with this native module, which cannot be bundled.
  serverExternalPackages: ["@napi-rs/canvas"],
  typedRoutes: true,
  env: { TAVONEL_GATE_SURFACE_SHA256: gateSurface },
  /*
    T1-002 / G2-033 -- the <head> is in the <head>, for everyone.

    Next 15 renders `metadata` into a Suspense boundary and resumes it *after* `</head>` when the
    document is rendered per request, unless the request's user agent is one it classifies as an
    HTML-limited bot. `/` and `/pricing` are both `export const dynamic = "force-dynamic"` (each
    for a stated reason -- the landing CTA and the purchase gates are commercial state, and a
    prerender freezes a build-time answer into a live page), so on those two routes a browser,
    a link-preview unfurler and every simple HTML parser received a document whose <title>,
    description, canonical, hreflang pair and og:* tags arrived ~20KB into the body. Measured on
    production 2026-09-15: head ends at byte 2,113, <title> appears at byte 22,911.

    There is no `streamingMetadata` switch in 15.5.24 -- `htmlLimitedBots` is the only input to
    `shouldServeStreamingMetadata(ua, htmlLimitedBots)` (`next/dist/server/lib/streaming-metadata.js`),
    and a user agent that matches it gets blocking metadata. Matching every user agent is
    therefore the whole fix, and it is the right trade rather than a trick: streaming metadata
    buys a faster first byte for a page whose head is not ready yet, and every head on this site
    is a static object or a synchronous read of a module constant. Nothing here is waiting on a
    fetch, so nothing is being deferred by it.

    Deliberately here rather than in `app/page.tsx` and `app/pricing/page.tsx`: dropping
    `force-dynamic` would re-introduce the frozen-CTA defect those exports were added to fix, and
    the defect is not a property of those two routes -- it is a property of every route that is
    or becomes dynamic. One line covers the two that are dynamic today and the next one added.

    A request with no `user-agent` header at all still streams: `shouldServeStreamingMetadata`
    returns early on an empty UA before the regex is consulted. Every crawler and unfurler sends
    one; a header-less request is a curl invocation, not a reader.
  */
  htmlLimitedBots: /.*/,
  outputFileTracingRoot: packageRoot,
  outputFileTracingIncludes: {
    "/*": ["./public/policy/*2026-09-30*"],
    /*
      The public corpus is read at runtime by the routes that render the World instrument (the home
      page is dynamic). The file is content-addressed: its name is its digest.
    */
    /*
      The home film slot asks whether `public/media/tavonel-hero-loop-v13-9-2-28s-en.mp4` exists at render time
      (lib/v34/film-quiet-proof.ts). A serverless function sees only the files traced into it, so the
      media folder is traced here; without it the slot would stay a title frame after the film is in.
      Only the loop and poster live in `public/media/`: the 89-second full film sits in `public/film/`
      (served as a static file, not traced into this function).
    */
    "/": ["./public/v34/corpus-*.json", "./public/media/*"],
    "/world": ["./public/v34/corpus-*.json"],
  },
  /*
    Founder decision 2026-11-09: global-only presentation. The service is presented in English and
    a Korean reader uses the browser's own translation. Every /ko URL answers 307 (temporary, 2026-12-13 decision: a permanent 308 would pre-commit the /ko namespace in caches; 307 keeps it reclaimable for a future KO locale) with the English
    equivalent, so a link published before this keeps working and a crawler drops the old URL.
    The app/ko sources are deleted; only these redirects remain.

    V34 (2026-11-16, D33 §1.1): the retired product, process and resource routes answer 308 with
    their V34 destination. Each has a /ko twin that goes straight to the final destination, listed
    before the generic /ko rule, so no URL takes two hops. The source pages are deleted by the
    integration step once their content is folded into the target route.
  */
  async redirects() {
    return [
      { source: "/ko", destination: "/", permanent: false },
      ...V34_REDIRECTS.map(([source, destination]) => ({ source: `/ko${source}`, destination, permanent: false })),
      ...THIN_PAGE_REDIRECTS.map(([source, destination]) => ({ source: `/ko${source}`, destination, permanent: false })),
      { source: "/ko/:path*", destination: "/:path*", permanent: false },
      ...V34_REDIRECTS.map(([source, destination]) => ({ source, destination, permanent: true })),
      // `statusCode`, because `permanent: true` answers 308.
      ...THIN_PAGE_REDIRECTS.map(([source, destination]) => ({ source, destination, statusCode: 301 })),
      // 2026-11-10 (founder direction): /arena is retired. Measured results live on /benchmarks.
      { source: "/arena", destination: "/benchmarks", permanent: true },
      { source: "/docs/api", destination: "/api", permanent: true },
      // Guessed addresses for connecting an assistant and signing up. Temporary, so neither path is pinned in a cache.
      { source: "/mcp", destination: "/connect", permanent: false },
      { source: "/signup", destination: "/login", permanent: false },
      ...SEC_EXHIBIT_REDIRECTS,
    ];
  },
  async headers() {
    return [
      {
        source: "/api/v1/:path*",
        headers: [
          { key: "X-TAVONEL-API-Version", value: "1" },
          { key: "Vary", value: "Accept" },
        ],
      },
      /*
        The compile cuts are immutable content served on a mutable path.

        Vercel's default for anything under /public is `max-age=0, must-revalidate`, so every
        visit re-fetched several megabytes of film that had not changed — a returning visitor
        paid the same wait as a first-time one. These files are only ever replaced by a
        redeploy, which changes the deployment and therefore the edge cache, so a year of
        immutable caching is safe and is the difference between "loads again" and "already
        there".
      */
      {
        source: "/film/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
      /*
        The hero loop and its poster, the same reasoning as /film: their file names carry the cut's
        version, they change only with a redeploy, and a returning visitor was re-downloading the
        5.5 MB loop on every visit at Vercel's default max-age=0.
      */
      {
        source: "/media/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
      /* The corpus file's name is its digest, so a changed corpus is a new URL. */
      {
        source: "/v34/corpus-:hash.json",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
      /*
        MCP Registry domain auth (2026-12-10). The public proof at
        /.well-known/mcp-registry-auth is a static file in public/, and
        this entry pins its response: text/plain, never cached, so a
        rotated proof is never served stale. It sits before the /(.*)
        catch-all, whose security headers carry neither Content-Type
        nor Cache-Control, so there is no conflict between the two.
      */
      {
        source: "/.well-known/mcp-registry-auth",
        headers: [
          { key: "Content-Type", value: "text/plain; charset=utf-8" },
          { key: "Cache-Control", value: "no-store" },
        ],
      },
      ...marketingEdgeCacheHeaders,
      { source: "/(.*)", headers: securityHeaders },
    ];
  },
};
export default nextConfig;
