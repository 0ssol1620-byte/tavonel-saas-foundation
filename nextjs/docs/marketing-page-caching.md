# Why `/`, `/pricing`, `/research` and `/solutions` are not edge-cached

Technical audit finding (2026-12-22): these four routes answer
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

## Why this change does not flip them to static/ISR

Prerendering would bake the build-time answer for the CTA and for `/pricing`'s purchase/availability
state into the HTML. `lib/commercial-state.ts` (G1-001 / G1-010 / G2-026) records that this already
happened once: prerendered routes resolved the flags at build time with them scrubbed, so the site
offered two different primary actions depending on the landing page. Whether the Vercel build
environment sees the same Paddle ids and launch flags as the runtime cannot be proven from the
repository, and a wrong answer here is a wrong "Start with your files" / checkout offer on a
billing page. Not a risk worth taking for a cache header.

## Safe ways forward (not done here)

1. **`/research`, `/solutions`, `/`**: `isLiveCommerce()` is deterministic per deployment. Making the
   CTA a build-time constant is safe only after a deploy check that the production *build* environment
   carries the same four variables as the runtime (then drop `force-dynamic`; add `revalidate = 300`
   if wanted). Verify with `curl -I` that `x-vercel-cache` becomes `HIT` and the CTA label is unchanged.
2. **`/pricing`**: keep dynamic, or split the price/availability block into a small client island fed
   by an uncached `/api` read, leaving the static shell cacheable.
