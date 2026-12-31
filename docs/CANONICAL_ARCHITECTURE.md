# Canonical architecture

**Status:** Pointer. Do not duplicate the freeze.

The authority model (Core Engine vs Product Platform, donor repos, promotion boundary, provider fail-closed rule) is canonical in:

- `docs/CANONICAL_RESPONSIBILITY.md`

Product–Core compile envelopes: `shared/productCoreCompileEnvelope.ts`  
Cross-language field map: `shared/productCoreFieldMap.ts`  
Candidate/atomic promotion: `shared/candidateWorldContract.ts`

## Production OCR path

Mistral OCR is the sole production OCR path: model `mistral-ocr-4-1`, Zero Data Retention (ZDR) on.

`quarantine/.../source` → Cloud Run content disarm → `sanitized.pdf` → `tavonel-foundation-cdr` worker
(`TAVONEL_OCR_PROVIDER=mistral`, pinned in its `wrangler.jsonc`) → `POST /v1/ocr` at Mistral, PDF inline
→ `ocr.json`. A missing `MISTRAL_API_KEY` is retried; there is no automatic fallback to another reader.

The RunPod GPU reader (`workers/foundation-ocr-gpu`) is DEPRECATED for production OCR. Its code path
remains in the worker (provider `reader`, and the optional Jev shadow leg for pilot workspaces, whose
OCR answer is discarded). Retrieval embedding and reranking run on the
TAVONEL retrieval gateway (`quarantine-sidecar/foundation-retrieval-gateway`), not on RunPod. See `docs/OCR_WORKER_STATUS.md`.
