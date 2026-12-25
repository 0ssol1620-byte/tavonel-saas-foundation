# tavonel-foundation-cdr

Foundation-only Cloudflare Worker that loads `quarantine/{workspaceId}/{documentId}/source` from R2 and sanitizes it through the IAM-protected PDFium/ClamAV Cloud Run CDR. The Worker obtains a short-lived Google identity token through the bounded Vercel identity broker at the canonical project origin; file bytes travel directly from the Worker to the private CDR service and never through Vercel.

After a successful create-once `sanitized.pdf` write, if an OCR reader is configured — `FOUNDATION_OCR_URL` set to a Foundation OCR target (not `tavonel-pdf-cdr` / prod) for the RunPod reader, or `TAVONEL_OCR_PROVIDER=mistral` — the Worker GETs the immutable PDF from R2, POSTs `/v1/ocr`, and writes sibling `ocr.json` create-once. If neither is configured, OCR is skipped and CDR still returns clean.

### Mistral OCR 4 reader (`TAVONEL_OCR_PROVIDER=mistral`)

Mistral OCR (`mistral-ocr-4-1`, Zero Data Retention on) is the sole production OCR path. The RunPod
reader is DEPRECATED for production OCR (`docs/OCR_WORKER_STATUS.md`); what this README says about it below
describes that legacy path.

`TAVONEL_OCR_PROVIDER` selects the reader behind that same `/v1/ocr` contract. `mistral` is what
production runs and is pinned in `wrangler.jsonc` `vars`, so a deploy that omits `--keep-vars`
keeps Mistral instead of silently reverting to RunPod. Unset or `reader` is the RunPod GPU reader
described above and is unchanged; that value is now only for a deployment that sets it on purpose.
`mistral` routes the call to Mistral OCR 4 (`src/mistral-ocr.ts`; model `mistral-ocr-4-1`, also pinned in `vars`): the Worker sends the sanitized PDF once, inline, to `POST {base}/ocr` as a
Base64 `data:application/pdf;base64,…` document URI (`document.type: "document_url"`) with `include_blocks`,
and answers the Worker's range requests from the one qualified answer held in that dispatch only.
The Worker never calls the Mistral Files API (`/v1/files`) — no upload, no delete, no `file_id` — because
the provider's Zero Data Retention terms cover `/ocr` with an inline or URL document and exclude `/files`.
`src/mistral-ocr.test.ts` pins this: a stub that counts any `/files` request must see zero, and the one
request must be `POST …/ocr`. The request body is built as a `Blob` of the JSON text around Base64 slices
(about 4/3 of the PDF), so the raw bytes and a second `JSON.stringify` copy are not both held during the call. Each paragraph
block becomes one `tavonel.ocr_page_range.v1` region (pixel corners scaled to `bbox1000`, the
block's own confidence, `authority: "unknown"`); a page with markdown but no blocks becomes one
whole-page region, and a page with neither is `no_text`.

Why one whole-document read instead of one per range: an 18 MiB / 80-page raster PDF answered in
**6.1 s** at Mistral (measured 2026-12-09) while the RunPod load balancer returned 502 at 34 s per
range on the same document. The mistral path is live only when the deployed value is `mistral`
(pinned in `wrangler.jsonc`) and the dashboard-only `MISTRAL_API_KEY` is set; a missing key is
retryable, never a silent fallback to RunPod. `FOUNDATION_OCR_URL`, `TAVONEL_OCR_HMAC` and
`RUNPOD_API_KEY` are not read or sent on this path, and neither a completed-read binding nor v3
recognition conflicts are available from it. Mistral is a third party that receives the sanitized
page images, so this provider needs the same customer-data decision any external reader needs; it
is declared on `/subprocessors` and named in the cloud OCR consent sentence
(`nextjs/lib/connect/consent.ts`, `ROUTE_CONSENT.cloud_ocr.what`, text version v5).

The Worker also writes a create-once `cdr-receipt.json`. OCR requests have a hard 25-second client timeout. Any missing source, timeout, HTTP failure, invalid response, or result-write failure produces a create-once `ocr-review.json` with `retryPolicy=explicit_operator_only`. Before every OCR call, the Worker checks for existing `ocr.json` and `ocr-review.json` siblings, so an R2 redelivery or a transient settlement failure retries only the idempotent billing callback and never repeats paid GPU work. The Product UI derives `sanitized`, `ocr_ready`, or `operator_review` from these immutable siblings and stops batch compilation immediately on operator review.

Production processing requires `FOUNDATION_BILLING_SETTLEMENT_URL` to remain the exact canonical Foundation Vercel endpoint and `FOUNDATION_BILLING_SETTLEMENT_HMAC` to be stored as the same server-only secret on both Worker and Vercel. A missing or rejected settlement callback is retryable and prevents queue acknowledgement; CDR rejection releases the reservation, while successful or operator-review GPU outcomes settle the fixed two-credit reservation.

The queue consumer takes one message per invocation (`max_batch_size=1`) and at most three invocations at once (`max_concurrency=3`, raised from 1 for general availability on 2026-11-10). It was 1 because RunPod exposed one paid GPU worker, and concurrent load-balancer calls past the worker count queue until they time out. One invocation holds at most one CDR request and then one OCR request (page ranges are read one after another), so the rule is now: `max_concurrency` equals the CDR Cloud Run `maxScale` (one request per instance, `containerConcurrency: 1`; `cdr-cloudrun/tests/test_service_definition.py` holds this) and never exceeds the RunPod endpoint's max workers. Raise all three together or not at all. Messages are still independent: each reads and writes only its own `quarantine/{workspaceId}/{documentId}/` keys, and the Worker keeps no state between messages. The GPU OCR reader is qualified differently: it keeps its own per-process `RequestReplayGuard` (`workers/foundation-ocr-gpu/app.py`), so with up to three workers the same per-instance replay residual as the CDR applies there. RunPod's `REQUEST_COUNT 1` is a scaling target, not a per-worker cap, so while workers scale up the load balancer can place two tenants' page ranges in one reader process. Inference is serialized by its engine lock and each request's data stays local to that request; its input is the CDR-rebuilt image-only PDF, not the original hostile bytes. Transient messages retry ten times and then move to `foundation-quarantine-dead-letter` instead of disappearing. The same Worker consumes that queue (`src/dead-letter.ts`): it records `dead-letter.json` beside the source and closes the reservation at no charge.

Worker name remains `tavonel-foundation-cdr`. Never deploy `tavonel-quarantine-sidecar`. Upload a version first, verify its preview and exact bindings, and only then promote that exact version. Direct `wrangler deploy` from the company PC remains prohibited because it creates and activates an unverified version in one step.

## Persisted CDR evidence boundary

New clean receipts use `tavonel.cdr_receipt.v2`. Reuse requires the exact source key and
input digest, clean status, provider, target binding, canonical output key and the actual
stored PDF digest. `targetSha256` binds the configured bucket, provider and CDR URL; it
does not attest a renderer image or scanner revision. Change the provider identity when
the execution policy changes at the same URL, and qualify that deployment separately.

The Worker validates persisted PDF and receipt winners after create-once writes too.
A conditional-write conflict never authorizes the stored winner from a fresh response.
Matching v2 redelivery still skips CDR. Legacy v1, mismatched provider/target, malformed
receipts and corrupted PDF bytes are not reusable. If fresh processing produces a
different digest, it creates a separate version. If it collides with incompatible frozen
evidence at the same digest, processing stops with a retryable integrity error before OCR.
Historical evidence is never overwritten automatically.

Before deploying this change, inventory legacy receipts and pending deliveries and agree
an explicit migration or re-intake procedure for same-output collisions. This patch does
not qualify existing OCR siblings, perform IAM provider cutover, or enable customer data.
The UI's presence-based historical progress labels are not v2 validation receipts.

The regression suite covers stale-provider/endpoint collisions, persisted byte corruption,
failed receipt writes, null and throwing conditional conflicts, and valid retry behavior.
Cloudflare documents null conditional PUT results and read-after-write consistency in the
[R2 Workers API reference](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/).

## Federated health authentication
When FOUNDATION_CDR_IDENTITY_HMAC is configured, GET /health requires the existing FOUNDATION_MANUAL_TRIGGER_TOKEN (at least 32 characters) in an Authorization: Bearer header. A missing/short operator token disables the route (404); a missing or invalid request token returns 401 before any downstream request. Configure the monitoring client accordingly before enabling federation. Public synthetic health remains unchanged when no identity secret is configured. The operator token is not the identity HMAC. Never put either in query strings or logs.

The private cutover requires these dashboard-only secrets before version upload:

- `TAVONEL_CDR_HMAC`, matching the private CDR service secret;
- `FOUNDATION_CDR_IDENTITY_HMAC`, matching the Vercel broker secret;
- `FOUNDATION_MANUAL_TRIGGER_TOKEN`, used only by operator health and manual sanitize calls;
- the existing billing and OCR secrets required by their configured downstream services.

An uploaded version is still a candidate. Qualification must prove anonymous health denial, authenticated health, a clean queue delivery with immutable PDF and v2 receipt, replay reuse without a second CDR call, and malicious/malformed refusal before the version receives production traffic.
