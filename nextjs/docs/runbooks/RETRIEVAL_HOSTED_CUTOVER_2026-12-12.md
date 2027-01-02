# Retrieval cutover: hosted per-token models (2026-12-12)

## Why

`deliverables/tavonel-gold-qa-benchmark-2026-12-12.md` §3 recorded two facts that together meant
production had been answering on a third of its pipeline:

1. `TAVONEL_RETRIEVAL_MODEL_REGISTRY_JSON` was absent from the production environment, so
   `readRetrievalModelRegistry()` returned null and **no embedder or reranker adapter was ever
   built**. Every `/ask` reported `routeClass: "deterministic"` and
   `degradations: ["dense_unavailable","reranker_unavailable"]`.
2. The RunPod TEI endpoints those adapters would have called scale to zero: `workers ready 0`, and
   an embed request answered **HTTP 409 in 1.4 s**. The adapter made one attempt with a 30 s
   timeout, and `/ask` has a 60 s `maxDuration`, so a cold start could not be waited out even in
   principle. Keeping a worker warm was quoted at ≈$245/month per endpoint.

Nothing checked either fact, which is why it lasted a month. The fix is two things: a model
endpoint that cannot be cold, and a health check that fails loudly when the route degrades.

## What runs now

| Role | Before | After |
| --- | --- | --- |
| Embedder | RunPod TEI `BAAI/bge-m3` @`142964af`, scale-to-zero | **Cloudflare Workers AI `@cf/baai/bge-m3`** (same weights, 1024D, normalized), per token |
| Reranker | RunPod TEI `BAAI/bge-reranker-v2-m3` @`953dc6f6`, scale-to-zero | **Cloudflare Workers AI `@cf/baai/bge-reranker-base`**, per token |
| Transport | Adapter → RunPod LB URL | Adapter → `tavonel-foundation-retrieval-gateway` Worker with an `AI` binding |
| Credential in Vercel | `TAVONEL_RUNPOD_API_KEY` (account-wide) | one random gateway secret; no Cloudflare account credential leaves Cloudflare |
| Fixed cost | ≈$245/month per warm endpoint | **$0** (Workers AI free allowance 10,000 neurons/day; embed 1,075 neurons/M tokens, rerank 283) |
| Profile | `bge-m3-v1` | `bge-m3-cloudflare-v1` (a new recipe; see "Reindex") |

The embedding space is unchanged (BGE-M3, 1024D, cosine), so the cutover is a deployment change
rather than a new vector space. `BAAI/bge-m3` is the model identity; `@cf/baai/bge-m3` is the
catalogue id the gateway sends, and the adapter checks the id the gateway reports before trusting
a vector.

Evidence for the registry's `revision` field: Cloudflare does not expose a hub commit sha for a
catalogue model, so the pin is the date the model entered its catalogue (2025-03-17, "New models
in Workers AI"). That is what can actually be checked from outside; claiming a hub revision
nobody verified would be worse than saying which pin this is. Both models are declared
**zero data retention** on Cloudflare's model pages.

## Deployment

Gateway (code under `quarantine-sidecar/foundation-retrieval-gateway`):

```bash
cd quarantine-sidecar/foundation-retrieval-gateway
npx wrangler@3.114.0 deploy --config wrangler.jsonc
# one random secret; the same value goes to Vercel as TAVONEL_RETRIEVAL_API_KEY
npx wrangler@3.114.0 secret put TAVONEL_RETRIEVAL_GATEWAY_TOKEN --config wrangler.jsonc
```

Deployed 2026-12-12 as
`https://tavonel-foundation-retrieval-gateway.tavonel-controlplane.workers.dev`
(version `1a088be5-0760-4b49-a129-4f73dde80f61`).

Production environment (Vercel, Production scope):

| Variable | Value |
| --- | --- |
| `TAVONEL_RETRIEVAL_EMBEDDER_URL` | `https://tavonel-foundation-retrieval-gateway.tavonel-controlplane.workers.dev` |
| `TAVONEL_RETRIEVAL_RERANKER_URL` | same host |
| `TAVONEL_RETRIEVAL_API_KEY` | the gateway secret (sensitive) |
| `TAVONEL_RETRIEVAL_ALLOWED_HOSTS` | `tavonel-foundation-retrieval-gateway.tavonel-controlplane.workers.dev` |
| `TAVONEL_RETRIEVAL_MODEL_REGISTRY_JSON` | `docs/runbooks/retrieval-registry-2026-12-12.json`, minified |
| `TAVONEL_RETRIEVAL_PROVIDER_GOVERNANCE` | unset (off). See below. |
| `TAVONEL_RETRIEVAL_TEMPORAL_PROBABILITY_SCORES` | unset (off). `on` stops the temporal boost applying a second sigmoid to reranker probabilities; reorders dated units only. |
| `TAVONEL_RETRIEVAL_SERVING_RERANKER` | unset (`@cf/baai/bge-reranker-base`). Query-time only, so no reindex. Another value needs one approved registry row whose `model` equals it, and a gateway that serves it; the deployed gateway serves only the default, so any other value degrades to the fused order today. The gateway source also allowlists `Qwen/Qwen3-Reranker-4B` and `-0.6B` (DeepInfra; not deployed, no key). Unapproved example rows: `docs/runbooks/retrieval-registry-qwen3-reranker.example.json`. If the gateway falls back to bge, the app rejects that answer and keeps the fused order. |

### Why the hosted provider is not inside the `gpu_second` gate

`governEmbedderAdapter`/`governRerankerAdapter` meter GPU SECONDS against a RunPod daily cap and
refuse a provider whose circuit row does not exist. Workers AI bills per token, so a gpu_second
reservation is not a bound on its spend, and the circuit row for a new provider is created by a
service-role-only RPC (`initialize_model_provider_circuit_v1`). Enabling the gate before that row
exists makes every hosted call fail with `MODEL_PROVIDER_CIRCUIT_STATE_UNAVAILABLE` — the same
silent degradation this cutover removes. So it is opt-in (`..._PROVIDER_GOVERNANCE=on`) until a
per-token ledger and a circuit row for `cloudflare` exist. The gateway secret and Cloudflare's
account allowance bound the exposure, and `foundation_model_attempt_receipts` still records every
retrieval attempt.

`TAVONEL_RETRIEVAL_ALLOWED_HOSTS` is required: without it `readRetrievalRuntimeEnv` builds no adapter,
so a configuration cannot silently start talking to an unnamed destination.

## Reindex (required, once)

`profileDigest` covers the reranker identity, so the cutover is a **new retrieval profile**
(`bge-m3-cloudflare-v1`). A World compiled under the old profile has no run for the new one, which
means `/ask` falls back to excerpt concatenation and `/search` answers `SEARCH_INDEX_MISSING`
until its index is rebuilt. The rebuild is the route that already exists for exactly this:

```bash
POST https://tavonel.com/api/v1/collections/{collection_id}/retrieval-index
Authorization: Bearer <key with collections:compile scope in that workspace>
```

It compiles nothing that is not already the active World, needs no LLM, and re-embeds the units
with the hosted embedder (~1,000 units per 40-page filing; a few seconds and well under a cent).

## Verification

```bash
cd nextjs
TAVONEL_RETRIEVAL_EMBEDDER_URL=... TAVONEL_RETRIEVAL_RERANKER_URL=... \
TAVONEL_RETRIEVAL_API_KEY=... TAVONEL_RETRIEVAL_ALLOWED_HOSTS=... \
E2E_KEY=... \
node scripts/retrieval-health.mjs --live --collection collection-... 
```

`gateway` checks: a vector per input, the profile's dimension, `normalize: true` honoured (L2 norm
1), and a known pair ranked correctly. `live` checks the claim the marketing page makes: a real
`/ask` answering with `routeClass: "full_model"` and an **empty** `degradations` list.

## Rollback

The RunPod TEI adapters and the `bge-m3-v1` production branch were removed on 2026-12-31, so pointing
the variables back at a RunPod host no longer works. Rolling back means reverting that change (and
the cutover), restoring worker capacity on the TEI endpoints, and rebuilding the indexes with
`retrieval-index`. The two profiles' embeddings coexist in `foundation_retrieval_embeddings` (they are
profile-scoped by primary key).
