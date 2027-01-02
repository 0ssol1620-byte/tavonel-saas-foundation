# 8,192-token reranker config + Anchor-3 dynamic packing (2026-12-19)

Research Patch 5 (P1): `bge-reranker-v2-m3` at 8,192 tokens, cosine 0.88 dedup, and
`tau_min = 0.25` Anchor-3 dynamic packing. Everything here is measurement-only and
default-OFF on the production paths unless explicitly stated.

## 1. Where the 8,192-token reranker is wired

| Path | Model | Context window | How it is enforced |
| --- | --- | --- | --- |
| `retrieval-runtime/main.py` (self-hosted Flash service) | `BAAI/bge-reranker-v2-m3` @`953dc6f6` | **8,192 tokens** | `/rerank` calls `FlagReranker.compute_score(..., normalize=True, max_length=<effective>)`; default 8192. `/model-info` exposes `reranker.maxLength`. Env override `TAVONEL_RERANKER_MAX_LENGTH`, clamped to `[512, 8192]`, invalid values fall back to 8192. |
| Legacy RunPod TEI profile (`bge-m3-v1`) | `BAAI/bge-reranker-v2-m3` @`953dc6f6` | model-native (8,192) | TS adapter (`reranker-adapter-runpod.ts`) forwards the full candidate text to TEI; TEI uses the served model's max input length. |
| Hosted production (`bge-m3-cloudflare-v1`) | `@cf/baai/bge-reranker-base` | 512 tokens | Unchanged. `reranker-adapter-cloudflare.ts` windows query/text to 3,500 chars so the gateway never rejects a long section. This Workers AI model cannot serve 8,192 tokens. |

Why the explicit `max_length` matters: `FlagReranker.compute_score` defaults to
`max_length=512`; without passing it, the 8,192-token model silently truncates the tail of
long 10-K sections and multi-turn sessions (FlagEmbedding issue #990). The fix is in
`retrieval-runtime/main.py` (module docstring, `/model-info`, `/rerank`) and covered by
`retrieval-runtime/test_main.py` (default 8192, env override, low/high/invalid clamping).

### Safety boundaries

- No retrieval profile identity changed (`profileDigest` untouched), so no existing World
  needs a recompile and no silent rank mixing can occur.
- Production hosted path still uses `bge-reranker-base` (512t). Moving production to the
  8,192t `bge-reranker-v2-m3` is a **new hosted profile + reindex** (and a provider that
  hosts v2-m3), not a flip of `TAVONEL_RERANKER_MAX_LENGTH` (that env var only affects the
  self-hosted `retrieval-runtime` service).
- Named constants `BGE_RERANKER_V2_M3_MAX_TOKENS = 8192` and
  `CLOUDFLARE_BGE_RERANKER_BASE_MAX_TOKENS = 512` live in `nextjs/lib/retrieval-profile.ts`
  so a future profile switch cannot inherit the wrong window by accident.

## 2. Anchor-3 dynamic packing (SOTAWIRE `packing` switch)

Implemented in `nextjs/lib/anchor-packing.ts` and wired into
`runRetrievalPipeline` (`nextjs/lib/retrieval-pipeline.ts`) behind the SOTAWIRE
measurement config (`input.sota.packing`). Off by default: production Ask/Search routes
never pass `input.sota`, and the flag-off golden test is unchanged.

Algorithm:

1. Pin up to **3** reranked anchors first (stubs shorter than 20 characters are already
   excluded by `pickSemanticAnchors`).
2. Pack the caller's preferred order (`backfillIds`, the MMR top-K when MMR runs) right after
   the anchors, ahead of `tauMin`. A candidate the caller's relevance+diversity selection
   already chose is not displaced by a non-preferred candidate that merely clears the
   uncalibrated floor. On Wave 2 R2 `q-a10`, eight non-anchor passages cleared 0.25 (several
   content-free `FIG.` stubs) and took eight of ten slots, leaving one backfill slot and
   dropping the wheel 14/15 passages the MMR selection had ranked into the top-10.
3. Walk the remaining World-Gate-eligible candidates in rank order and defer any non-anchor
   whose normalized reranker probability is below `tauMin` (**0.25**). The floor is a
   priority, not a drop: see step 5.
   - Scores in `[0, 1]` are treated as already-normalized probabilities (TEI/Workers AI
     adapters); scores outside that range are mapped through the logistic sigmoid.
4. Drop any candidate whose cosine similarity to an already-selected candidate is
   `>= duplicateCosineThreshold` (**0.88**). Embeddings are loaded for the eligible
   candidates from `foundation_retrieval_embeddings` scoped to
   `(workspace_key, retrieval_profile_id, unit_id in (...))`; if that read fails or rows are
   missing, the stage degrades to deterministic token-frequency cosine over the same text
   and records a degradation instead of failing the request.
   Skip candidates that would exceed the token budget (`tokenBudget`, default **1,250**,
   plus **16** framing tokens per unit) and continue greedily; the final packet is also
   capped by `contextLimit`. The per-unit cost is a deterministic estimate: CJK characters
   count one token each and the remaining text counts four characters per token, matching
   the reader context density. Markdown table syntax is charged at that same density, not
   as one token per symbol, so table units keep their real budget share.
5. Backfill the slots still free (up to `contextLimit`) from the deferred candidates in rank
   order, under the same duplicate and budget checks. `packingDroppedByTauMin` counts only
   deferred candidates left without a slot. The default 1,250-token budget can still end the
   packet before `contextLimit`; raise `tokenBudget` if the arm should reach it with long
   units.
6. If the reranker did not run (`rerankerApplied = false`), packing is skipped safely with
   degradation `sota anchor packing skipped: reranker not applied` and the previous
   selection path (MMR / ranked top-K) applies.

Config (fail-closed; unknown keys throw via `assertSotaWiringConfig`):

```json
{
  "sota": {
    "packing": {
      "tokenBudget": 1250,
      "tauMin": 0.25,
      "duplicateCosineThreshold": 0.88,
      "anchorCount": 3
    }
  }
}
```

`packing: true` uses the defaults. Bounds: `tokenBudget` integer 128..4096, `tauMin` and
`duplicateCosineThreshold` finite in (0, 1], `anchorCount` integer 1..10.

Optional `windowToBudget` (boolean, default off, absent from the resolved config unless set).
Off, the packer admits units whole in rank order and skips any that no longer fit, so two
page-sized top units can spend the whole budget and the unit that holds the answer (rank 4-8)
is a budget drop. On, every unit that passes the duplicate / tau / limit gates is admitted and
the budget is shared: each unit above the largest common cap that fits is handed to the reader
as a verbatim window of itself centred on the question's words (`… ` / ` …` mark a cut end),
and the lowest-priority units are dropped until each remaining unit gets at least 200 tokens.
A selection that already fits the budget is identical either way. Extra diagnostic when on:
`packingWindowedCount`. On an offline lexical 40Q proxy (uncalibrated, not a product number) it
recovered evidence pages and answer text on a few questions and cost one elsewhere, so it stays
behind this flag until a real run (with the reranker and dense channels) confirms it.

Measurement diagnostics (`diagnostics.sota`, internal; also surfaced as integer
`channelCounts` in the measurement-only route): `packingApplied`, `packingSelectedCount`,
`packingAnchorsSelected`, `packingUsedTokens`, `packingDroppedByTauMin`,
`packingDroppedByDuplicate`, `packingDroppedByBudget`.

## Score thresholds and recalibration (s63 PR-4)

Every bar below was set for `bge-reranker-base` probabilities. None has been calibrated for another
serving reranker (`TAVONEL_RETRIEVAL_SERVING_RERANKER`), and none was re-measured for max-passage
scores (`TAVONEL_RETRIEVAL_MAX_PASSAGE_RRF`), which take a unit's best window and so can clear a
bar more often. Measure before switching either on.

| Bar | Value | Where | How to override |
|---|---|---|---|
| strong / cross-script Ask floor | 0.01 / 0.5 | `ask-relevance-gate.ts` (`BGE_RERANKER_BASE_THRESHOLDS`), also `v2-cross-world-verdict.ts` | `thresholds` argument; no request-path caller passes one yet |
| packing `tauMin` | 0.25 | `anchor-packing.ts` | `SotaWiringConfig.packing.tauMin` |
| reader escalation top-1 | 0.35 | `sota-reader.ts` | `escalationTop1Threshold` |

The temporal boost (`temporal-rerank.ts`) applies a sigmoid to the score by default, although the
hosted reranker already returns a probability. `TAVONEL_RETRIEVAL_TEMPORAL_PROBABILITY_SCORES=on`
(default off) uses the probability as it is. It changes ordering only for units with validity dates.

## 3. Verification

```bash
cd nextjs
node_modules/.bin/vitest run lib/anchor-packing.test.ts lib/sota-wiring.test.ts \
  lib/retrieval-sota-wiring.test.ts lib/retrieval-sota-flag-off.test.ts \
  lib/retrieval-sota-ablation-dry.test.ts lib/sota-measurement-route.test.ts \
  lib/retrieval-store.test.ts lib/retrieval-profile.test.ts
cd ../retrieval-runtime
py -3 test_main.py
```

## 4. Rollback

- Packing: drop `packing` from the measurement `sota` config (nothing in production sets it).
- 8,192 window: unset `TAVONEL_RERANKER_MAX_LENGTH` (restores default 8192 for
  `bge-reranker-v2-m3`) or revert the `retrieval-runtime/main.py` commit; hosted production
  is untouched either way.
