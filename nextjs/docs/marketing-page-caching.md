# How `/`, `/pricing` and `/research` are edge-cached

`/solutions` was the fourth page here until 2026-12-26 and is now prerendered. See
"Why `/solutions` is static" below. The finding and root cause are kept as written for all four.

Technical audit finding (2026-12-22): these four routes answered
`cache-control: private, no-store` with `x-vercel-cache: MISS`, while `/docs/<section>` and `/explore`
are served from the edge cache.

## Root cause (exact)

Each of the four pages exports `export const dynamic = "force-dynamic"`:

| Route | File | Reason in the file |
| --- | --- | --- |
| `/` | `app/page.tsx:22` | primary CTA is commercial state |
| `/research` | `app/research/page.tsx:16` | same |
| `/solutions` | `app/solutions/page.tsx:25` | same |
| `/pricing` | `app/pricing/page.tsx:30` | reads billing/status per request |

`force-dynamic` makes Next.js emit `Cache-Control: private, no-store, no-cache, must-revalidate`, so
Vercel never stores the response (hence `MISS` every time).

What the pages read at request time is **runtime environment, not a cookie or a session**:

- the CTA comes from `primaryCallToAction()` -> `isLiveCommerce()` -> `readCommercialState(process.env)`
  (`lib/commercial-state.ts`), which reads `COMMERCIAL_MODE`, `PADDLE_SANDBOX`,
  `TAVONEL_BILLING_LAUNCH_APPROVED` and `VERCEL_ENV`;
- `/pricing` also calls `readPublicStatusV2()` and `readConfiguredBillingOffers()` (Paddle price ids,
  `lib/billing-catalog.ts`) and passes the result to the client as data.

`/docs/[section]` (`generateStaticParams`) and `/explore` read none of this and set no
`dynamic`, so they prerender and cache.

Neither `middleware.ts` nor `app/layout.tsx` is the cause: the middleware runs for the cached routes
too, and the root layout reads no `cookies()`/`headers()`. The landing-variant cookie is only written
while `NEXT_PUBLIC_LANDING_EXPERIMENT` names a test (never today).

## What caches them now

`next.config.mjs` sends `Vercel-CDN-Cache-Control: public, s-maxage=300` on `/`, `/pricing` and `/research`.
The pages stay `force-dynamic`, so the answer is still computed at runtime; Vercel's CDN keeps that
rendered response for five minutes. The cache is scoped to the deployment, and an environment change
needs a new deployment, so a cached page cannot carry another deployment's commercial state.

Browsers still receive `cache-control: private, no-store`: Vercel consumes its own header and does not
forward it. The evidence that caching works is `x-vercel-cache: HIT`, not a changed `cache-control`.

Requests with an `rsc` header (client-side navigation) are not covered.

`lib/marketing-edge-cache.test.ts` fails if one of the pages starts reading `next/headers` or request
props, if middleware adds a cookie or nonce to them, or if the list of cached paths changes. A page
that becomes per-visitor must be removed from the list first.

## Why the three are not static or ISR

Prerendering would bake the build-time answer for the CTA and for `/pricing`'s purchase/availability
state into the HTML. `lib/commercial-state.ts` (G1-001 / G1-010 / G2-026) records that this already
happened once: prerendered routes resolved the flags at build time with them scrubbed, so the site
offered two different primary actions depending on the landing page.

## Why `/solutions` is static

Its body imports `lib/explore-sample` (through `app/solutions/[slug]/page.tsx`), which compiles five
sample Worlds at import. With `force-dynamic` every new server instance paid that on a visitor's
request: production p50 TTFB was 25s, of which about 17s active CPU (Vercel metrics, seven days to
2026-12-26). The five-minute edge cache hid it from repeat requests only.

`/solutions` shows the same commercial state as the other prerendered V34 routes (`/platform` in
production carried the same CTA), and `vercel.json` gives the build `COMMERCIAL_MODE` and
`TAVONEL_BILLING_LAUNCH_APPROVED`. A change to those needs a new deployment, as before.

Keep any page that reaches `lib/explore-sample` prerendered.

## Verify on a deployment

Request each path twice with `curl -sD - -o /dev/null <url>`: the second answer should carry
`x-vercel-cache: HIT`. Then request it with `-H "rsc: 1"` and confirm the body is a flight payload,
and without it again that the body is still HTML.
