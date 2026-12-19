# retrieval-runtime

A custom RunPod Flash service serving pinned BGE-M3 (embedding) and bge-reranker-v2-m3
(reranking) behind a small HTTP API — see `main.py`'s module docstring for the exact
pinned revisions and response schemas.

**STATUS: built and tested, but not the deployed Wave 2 GPU backend.** The actual
production path deploys the official Hugging Face Text Embeddings Inference image
(`ghcr.io/huggingface/text-embeddings-inference`) directly as two RunPod Load Balancer
Serverless endpoints, wired from `nextjs/lib/retrieval-runtime-config.ts` — no Dockerfile,
no registry credential, and no custom handler needed. `nextjs/lib/embedder-adapter-runpod.ts`
and `nextjs/lib/reranker-adapter-runpod.ts` speak TEI's own `/embed`/`/rerank` wire contract,
not this service's `tavonel.embedding_result.v1`/`tavonel.rerank_result.v1` envelopes.
This service is preserved as a working alternative backend (e.g. for a future customer VPC
deployment that cannot pull TEI's public image) — switching to it is a data change
(point `RETRIEVAL_RUNPOD_EMBEDDER_URL`/`RETRIEVAL_RUNPOD_RERANKER_URL` at it once deployed
and give the TS adapters its envelope format back), not something currently wired up.

## Reranker context window (8,192 tokens)

`BAAI/bge-reranker-v2-m3` natively accepts 8,192 tokens, but `FlagReranker.compute_score`
defaults to `max_length=512` and silently drops the tail of long sections. `/rerank` now
passes an explicit `max_length` (default **8192**) and `/model-info` reports the effective
`reranker.maxLength`.

- Override with `TAVONEL_RERANKER_MAX_LENGTH`; values are clamped to `[512, 8192]` and a
  malformed value falls back to `8192`, so a typo cannot re-enable silent truncation or
  exceed the model's native window.
- This applies only to this self-hosted `bge-reranker-v2-m3` runtime. Production's hosted
  Cloudflare Workers AI `@cf/baai/bge-reranker-base` is a 512-token model (the hosted
  adapter windows text to 3,500 chars); adopting the 8,192-token reranker there needs a
  new retrieval profile and reindex, not an env change. See
  `docs/runbooks/RERANKER_8192_CONFIG_2026-12-19.md`.

## Local iteration

```bash
uv tool install --python 3.13 runpod-flash   # or: pip install runpod-flash
flash login                                   # or: export RUNPOD_API_KEY=...
cd retrieval-runtime
flash dev
```

`flash dev` runs a local server whose routes execute on a real remote GPU worker. Routes
are namespaced by file: `main.py`'s `/health` is served at `/main/health`, etc.

## Deploy

```bash
flash deploy
```

Only do this once every route has been exercised under `flash dev`. Record the resulting
endpoint URL in `RUNPOD_EMBEDDING_URL`/`RUNPOD_API_KEY` for the TS adapters.

## Testing without a GPU

```bash
python test_main.py
```

Stubs out `FlagEmbedding`, `huggingface_hub`, and `runpod_flash` so no network call and no
GPU are touched. This proves the request-shaping/validation logic and response schemas are
correct; it cannot prove the real pinned models produce correct embeddings or rerank
scores — that requires an actual `flash dev`/`flash deploy` run against a live worker.
