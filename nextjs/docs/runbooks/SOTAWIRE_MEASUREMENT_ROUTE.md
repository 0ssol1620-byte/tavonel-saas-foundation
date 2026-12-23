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

## Reader arm (default OFF, 2026-12-20)

The C1 reader (`lib/sota-reader.ts`) is off unless all three vars are set and the
request body asks for it with `"reader": {"enabled": true}`:

1. `TAVONEL_SOTA_MEASUREMENT_READER=enabled`
2. `TAVONEL_SOTA_MEASUREMENT_READER_BASE_URL` — https base URL of a chat-completions provider
3. `TAVONEL_SOTA_MEASUREMENT_READER_API_KEY`

Asked for but not configured is 503 `MEASUREMENT_READER_NOT_CONFIGURED`, returned before
any store read. When active, the route sends the instruction-filtered evidence units from
the allow-listed bench workspace (uncitable units dropped, newlines flattened) to the
configured provider and adds `reader: { result, withheldUnits }` to the response. Score
citations with `reader.result.citedEvidenceIds` (success only), not by mapping
`citedUnitIds` to `items[].evidenceIds`: contained same-source units are merged before the
reader, so that mapping misses the merged units' evidence. Provider
errors surface as `reader.result.ok=false` without the provider body. Ask has separate
`TAVONEL_SOTA_ASK_READER`, `..._READER_BASE_URL` and `..._READER_API_KEY` vars and stays
off independently.

## Preview only

Vercel builds a Preview for a commit whose subject line contains `[preview]`
(`nextjs/scripts/vercel-ignore-build.mjs`). Configure the three vars on the Preview
environment for the benchmark branch only — never on Production. The route also needs
the same runtime env as `/api/v1/collections/{id}/ask` (Supabase admin + hosted
retrieval profile) to measure against the production baseline.

## Packing arm (Patch 5, 2026-12-19)

`input.sota.packing` enables Anchor-3 dynamic packing (cosine 0.88 near-duplicate
suppression, `tauMin` 0.25 score floor, 1,250-token budget, top-3 reranked anchors).
It needs a reranker result and an embeddings read scoped to the eligible candidates; if
the reranker did not run it is skipped with a named degradation, and if the embeddings
read fails it falls back to text-frequency cosine. Response `channelCounts` carries the
integer `packing*` counts. Details and the 8,192-token reranker config:
`docs/runbooks/RERANKER_8192_CONFIG_2026-12-19.md`.

## Benchmark resume

```
cd C:\Users\yspow\ai_hub\jev-bench\stage2_canary_live_20261218
py -3 -X utf8 live_canary_20261218.py --only locomo_on,q40_on --measurement-url https://<preview>.vercel.app
```

Stage 2 canary hard cap: $5.00. Do not run Stage 3 ($149) from this route.