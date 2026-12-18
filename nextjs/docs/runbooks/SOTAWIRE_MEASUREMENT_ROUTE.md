# SOTAWIRE measurement route — preview runbook (2026-12-18)

`POST /api/internal/sota-measurement/search` is the only caller that passes `input.sota`
to `runRetrievalPipeline`. Nothing in production sets any SOTA switch.

## Gate (all three required, checked in this order)

1. `TAVONEL_SOTA_MEASUREMENT_ROUTE=enabled` — otherwise the route is 404.
2. `TAVONEL_SOTA_MEASUREMENT_TOKEN` (>= 32 chars) — Bearer, sha256 constant-time compare.
3. `TAVONEL_SOTA_MEASUREMENT_WORKSPACES` — comma-separated bench workspace allow-list
   (checked before any store read).

Flag on with a missing token or an empty allow-list is 503, never an open door.
Optional: `TAVONEL_SOTA_MEASUREMENT_CODE_SHA` is echoed in the receipt.

## Preview only

Vercel builds a Preview for a commit whose subject line contains `[preview]`
(`nextjs/scripts/vercel-ignore-build.mjs`). Configure the three vars on the Preview
environment for the benchmark branch only — never on Production. The route also needs
the same runtime env as `/api/v1/collections/{id}/ask` (Supabase admin + hosted
retrieval profile) to measure against the production baseline.

## Benchmark resume

```
cd C:\Users\yspow\ai_hub\jev-bench\stage2_canary_live_20261218
py -3 -X utf8 live_canary_20261218.py --only locomo_on,q40_on --measurement-url https://<preview>.vercel.app
```

Stage 2 canary hard cap: $5.00. Do not run Stage 3 ($149) from this route.