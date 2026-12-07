# tavonel-split (WO-LI-2 phase A)

The isolated PDF splitter of `receipts/WO-LARGE-INTAKE/DESIGN.md` 2.3 (b) and (d). Phase A is the
skeleton and two local gates (G-S3, G-S4). **Nothing is deployed, called or wired**: the product flag
`TAVONEL_LARGE_INTAKE_SPLIT` still reports "unavailable" (`SPLITTER_IMPLEMENTED` is `false` in
`nextjs/lib/large-intake/flags.ts`, untouched here). G-S1/G-S2 (a zero-traffic revision, lead-run) and the
admission RPC (phase B) come after review.

## Contract

Two signed JSON requests. No source bytes ever enter the service; it GETs one presigned URL and PUTs to
one, on an allow-listed host, without following a redirect.

| Route | Request | Answer |
|---|---|---|
| `POST /v1/inspect` | `{op:"inspect", source_url, claimed_sha256 \| null}` | `{ok:true, pages, bytes, sha256, basis:"server_counted"}` |
| `POST /v1/split-part` | `{op:"part", source_url, part_put_url, source_sha256, first0, end0, stage}` | `{ok:true, first0, end0, pages, bytes, sha256}` |

A refusal is `{ok:false, code}` with `code` in `split_limits.REFUSAL_CODES` and HTTP 422; an operational
failure (`TRANSFER_FAILED`, `SPLIT_UNAVAILABLE`) is HTTP 503 and the only kind a caller may retry. A
timeout or a dead child is a refusal, not a retry: a hostile document causes both.

Signature: `base64url(HMAC-SHA256(TAVONEL_SPLIT_HMAC, "<timestamp>.<request id>.<sha256 hex of the exact body>"))`
in `x-tavonel-split-timestamp`, `-request-id`, `-signature`. Window 300 s; the nonce memory is per instance
(not shared between instances), so a captured request can be accepted once per instance inside its window.

## Rules the code keeps

- pdfium runs only in a child process (`split_core.py`) that `runner.py` kills at the wall-clock bound,
  starts with no service secrets in its environment, and whose answer it accepts only if it is one JSON
  object in the known vocabulary. The address-space cap applies on Linux only.
- A part's bytes are measured after it is written; an oversize part is deleted and reported, never returned.
  The planner that divides an oversize range again is `nextjs/lib/large-intake/parts.ts`.
- The page count is pdfium's, then proved: every page must load. A file whose `startxref` is missing or
  does not point at a cross-reference is refused, because pdfium would repair it and bill on what it found.
- An encrypted source is refused even when its user password is empty: writing a part would strip it.
- `part` re-hashes the fetched source against the digest the plan was made from.

## Known limits (not fixed, not hidden)

- **Memory.** A Cloud Run instance's writable filesystem is in memory, so a 2 GiB source costs 2 GiB of
  the instance limit before pdfium opens it; each `split-part` request re-fetches the source. Both are what
  G-S1/G-S2 measure; the numbers in `service.yaml` are uncalibrated start values. The 6Gi limit is derived
  (2 GiB source + 3 GiB child address-space cap + 25 MiB part + 512 MiB parent reserve = 5.52 GiB) and pinned by
  `tests/test_service_definition.py`; review r1 found the earlier 4Gi below that sum. No source ceiling was lowered or raised.
- **Page count lies.** pdfium recomputes a page count it does not trust, so a cyclic tree, a `/Count` of
  ten million over three pages and a `/Count` *below* the real leaf count (5 real pages under `/Count 2` answer `ok`, 2 pages;
  pages 3-5 are silently absent) are all *accepted* by the splitter alone. The plan refuses
  them by requiring the independent TypeScript page-tree probe (`pdf-probe.ts`) to agree
  (`parts.ts reconcilePageCounts`); phase B must call it, and `parts-cross-tree.test.ts` fails when a file that cuts a source
  or names a splitter route does not. When that probe cannot decide (`probe_undecided`: a source over its scan budget, an
  object-stream-packed tree) the disagreement is not detectable here, and phase B must decide in the open what that admits.
- **SSRF.** URL checks are lexical (scheme, host suffix, no credentials, no IP literal, no redirect). DNS
  resolution to a private address is not checked in-process; the egress path (not created here) is the control.
- **Page content is not decoded.** A decompression-heavy content stream is copied as the compressed
  bytes it is; its bound is the part byte limit and the downstream CDR's own limits.
- **Decompression.** A page tree packed in a Flate object stream is inflated by pdfium before the first page is read, and nothing in
  the service bounds the inflated size except the child's address-space cap (`CHILD_ADDRESS_SPACE_BYTES`, Linux only). Measured on
  the Windows PC without a cap (receipts/WO-LI-2/G-S4): a stream inflating to 512 MiB was accepted and the child peaked at 967 MiB.
  The Linux cap is covered by a unit test that fakes `resource` and NOT by a run: the one real-Linux route available here (WSL) did not
  start. G-S1 must send a stream that inflates past the cap to the zero-traffic revision and record the answer.
- **Encrypted with an empty user password** (a PDF that only restricts printing or copying) is refused, because writing a part
  would strip the encryption. 2 of the 97 public benchmark PDFs are of this kind (G-S3): a product decision, not a bug.
- **One heavy page.** At stage 0 a single page over 5 MiB is a named refusal (`PART_PAGE_TOO_HEAVY`): 4 of the 97 benchmark PDFs.
- pdfium here is whatever `pypdfium2` is installed. The image pins 5.13.0 and the unit tests were run against exactly 5.13.0 in a
  venv built from `requirements.txt` (4.30.0, the system default, behaves differently on a file cut inside its trailer).

## Tests

    cd quarantine-sidecar/split-cloudrun && python -m unittest discover -s tests -v

Unit tests only: no network (a socket tripwire fails any test that opens one), no real object store; stdlib `unittest`, plus the
packages in `requirements.txt`. The TypeScript side is `nextjs/lib/large-intake/parts.test.ts` and `parts-cross-tree.test.ts`
(which reads `split_limits.py` as text and fails when it disagrees with `shared/intakeCeiling.ts`, `LARGE_DOCUMENT_POLICY` or the
refusal vocabulary in `parts.ts`).

## Measurements (`measure/`, receipts under `receipts/WO-LI-2/`)

    py -3.13 measure/gs3_part_inflation.py <task_catalog.json> <out_dir>     # G-S3: part bytes vs the average-page estimate
    py -3.13 measure/gs4_hostile.py <out_dir>                                # G-S4: hostile inputs, named outcome, time bound

Both run the real `runner.py` -> `split_core.py` path on the local PC. They are not G-S1/G-S2 (Cloud Run time, memory, throughput).
