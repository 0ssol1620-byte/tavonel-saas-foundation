# OCR worker status (`workers/`)

**No directory under `workers/` is in the production OCR path.** The sole production OCR path is Mistral OCR
(`mistral-ocr-4-1`, Zero Data Retention on), called by `quarantine-sidecar/foundation-cdr-worker`
(`src/mistral-ocr.ts`).

| Directory under `workers/` | Status | Notes |
| --- | --- | --- |
| `foundation-ocr-gpu/` | DEPRECATED for production OCR | Former RunPod GPU reader (endpoint `cohlugjzf0dk9i`). Still reachable in code: `TAVONEL_OCR_PROVIDER=reader`, and the Jev shadow leg when its control plane is configured. |
| `foundation-ocr/` | DEPRECATED, unused in production | Early CPU text-layer extractor. |
| `foundation-ocr-cpu-raster/` | Unused in production | CPU raster reader. |
| `foundation-table-gpu/` | Shadow-only, unused in production | PaddleOCR-VL table reader candidate. |

The code is kept, not deleted: CI workflows, tests (some read these files from `nextjs/`) and release
receipts refer to it. Changes under `foundation-ocr-gpu/` or `foundation-ocr/` can still build and
publish container images through `.github/workflows/`.

Retrieval does not use RunPod: embedding and reranking run on the TAVONEL retrieval gateway
(`quarantine-sidecar/foundation-retrieval-gateway`).
