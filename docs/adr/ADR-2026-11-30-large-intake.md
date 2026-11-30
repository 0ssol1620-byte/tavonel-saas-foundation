# WO-LARGE-INTAKE: very large documents and very large corpora, with no manual splitting and no surprise refusals

- **Status:** proposed design, 2026-11-30. Nothing here is built, shipped or proven. No threshold in it is calibrated.
- **Question (founder, 2026-11-30):** "Can't we just raise the limits massively? Customers will put in large data."
- **Base read:** Foundation `origin/main` `ef8e2ccc` (worktree `D:/CodexProjects/v34-lanes/large-intake`, branch `codex/v34-large-intake`). Every `file:line` is at that head. No production system, hosted service or paid API was contacted; no build, Playwright or whole-suite vitest ran.
- **Labels:** *read* = read in code or a committed document at the line given. *receipt* = a number a committed receipt or evidence file records (the receipt file itself is cited when this tree holds it; otherwise the committed comment or ADR that quotes it). *ran* = executed in this work order. *calc* = arithmetic on figures shown, not a measurement. *unmeasured* = no receipt exists; nothing is guessed in its place.
- **Prices are not touched.** Any dollar figure for a customer is the arithmetic of constants already in code (`nextjs/lib/usage-pricing.ts:3-6`), not a price-book edit (`PB-2026-11-V22` is quoted by name only).

## 0. The founder's question, in five lines

1. **"Just raise it" would re-create accepted-then-dropped.** The 5 MiB / 80 pages is not one number; it is a measurement copied into six places (intake, DB CHECKs, the Cloudflare worker, the Cloud Run rasterizer, the GPU reader, `ocr.json` bounds), and the processors behind it were never measured past it (`shared/intakeCeiling.ts:14-29`; ADR-0006 table). Raising the intake constant alone admits, stores, bills and then refuses, which is the 2026-11-10 failure (12 of 18 manuals).
2. **What we can raise now without touching a processor:** how many files, how they are batched and paced, how a big file travels, and how it is counted and quoted (a server-side plan, page count and spend envelope, all behind default-OFF flags). That removes the surprises; it does not by itself raise what one processor request can read.
3. **What needs processors:** a source above 5 MiB / 80 pages needs either a server-side splitter that produces compliant parts (no processor change, because every part fits stage 0) or a processor stage raise, each with its own measurement gate (section 2.6). The splitter is the only route that reaches 1,000+ pages and hundreds of MiB.
4. **What is genuinely hard, and not an intake limit:** "one World". One World is bounded by Core's output budget (96 MiB in production) and a 4.5 MB request, in regions and bytes, not pages (ADR-0011 section 2.3). A 1,000-page manual can become one logical *document* with original page numbers in citations; a thousand files cannot become one *World* until `corpus_reduce` passes its gate (ADR-0011 option B, planning range 2027-02 to 2027-04).
5. **What stays a hard limit, said plainly:** the plan's own page and storage allowance, the spend envelope the customer approved, encrypted files, archives inside archives, non-PDF files over the ceiling, and the free evaluation's 3 files / 50 pages. A source larger than the customer's allowance is refused *at the quote, before upload bytes are processed*, with the number it would take.

## 1. What actually bounds size, pages and files

Verdict key: **RAISE** = a processor or constant that can be raised after its measurement gate; **SPLIT** = work around by producing compliant pieces; **STREAM** = work around by not holding the whole object; **HARD** = genuinely bounded by a platform, a contract or a decision, and the doc says so.

### 1.1 Per source: bytes and pages

| # | Limit | Value | Where (read) | Verdict | Note |
|---|---|---|---|---|---|
| L1 | Intake bytes (app) | 5 MiB (stage 0); 25 MiB / 200 pages defined, disabled | `shared/intakeCeiling.ts:32-36`, `:44-46`, `:72` (`INTAKE_CEILING_STAGE = 0`); `nextjs/lib/r2-presign.ts:29`; capability route 413 `nextjs/app/api/uploads/capability/route.ts:61-76` | RAISE (stage) / SPLIT | A copy of the processors' constants; "a measurement of the deployed processors, not a target" (`intakeCeiling.ts:16-18`) |
| L2 | Intake bytes (DB) | 1 to 5,242,880 | `supabase/migrations/0051_intake_ceiling_and_gate_evidence.sql:47`, `:87`, `:131`; `20261003120000_intake_approval_budget_invariants.sql:72`, `:437-438` (cited by ADR-0006) | RAISE (migration, same window as processors) | Five literals; replacing the wrapper function drops the deletion tombstone guard (RELEASE_ORDER W2-D) |
| L3 | Worker source read | 5 MiB (`PARSER_OOM`); stage 1 25 MiB | `quarantine-sidecar/foundation-cdr-worker/src/keys.ts:4`, `:9`; `src/sanitize.ts:550` | RAISE (gate G-P2) | The real bound is the 128 MB isolate holding the source and its multipart copy (ADR-0004 B2, `PLAN:80`): unmeasured |
| L4 | CDR input / pages / output | 5 MiB, 80 pages, 18 MiB out; stage 1 25 MiB, 200, 45 MiB, 8-page raster ranges; measurement hard max 50 MiB / 500 / 128 MiB | `quarantine-sidecar/cdr-cloudrun/app.py:64-66`, `:88-90`, `:102-105` | RAISE (gate G-P1, G-P3) | `measure_limits.py` is the measurement harness that already exists |
| L5 | CDR range mode | a signed `_p<start0>_<end0>` request renders one range of a document up to 500 pages; each request still bounded by `LIMITS.pages` | `app.py:116`, `:756`, `:789`; ADR-0006 | RAISE (done in code, flag off) | Processor half merged; site half is not (RELEASE_ORDER 2026-11-10 note) |
| L6 | Cloud Run request | 120 s timeout; declared 2 vCPU / 4 GiB (+ clamd sidecar 2 vCPU / 4 GiB); max 3 instances; one request each | `quarantine-sidecar/cdr-cloudrun/service.yaml:30`, `:42-43`, `:87-88`, `:110-111` | RAISE (config) | `service.yaml` is a declaration; the live service was read once, 2026-11-10 (ADR-0006) |
| L7 | Cloud Run HTTP/1 request body | 32 MiB (vendor) | ADR-0004 `PLAN:81`, not reproduced | HARD for a *request*; STREAM around it | A source above ~32 MiB can never be a CDR request body; it needs a read from object storage or HTTP/2 (ADR-0006 "Bytes are a separate track") |
| L8 | GPU reader | 18 MiB / 80 pages; stage 1 45 MiB / 200; hard max 128 MiB / 500 | `workers/foundation-ocr-gpu/app.py:25-26`, `:34-35`, `:42-44` | RAISE (gates G-P3, G-P4) | A push to `workers/foundation-ocr-gpu/**` on `main` builds a GPU image (ADR-0004 "Work this unblocks") |
| L9 | OCR request | 85 s; 8 pages per range; 4 cold-start retries (15, 30, 60, 60 s) | `src/ocr.ts:208` (per ADR-0006); `wrangler.jsonc:36-47`; `src/index.ts:201-215` | RAISE (range size) | Sized from receipts (section 4) |
| L10 | OCR result bounds | 80 pages / 4M chars / 50k regions / 24 MiB; stage 1 200 / 10M / 125k / 60 MiB | `src/ocr.ts:132-133` | RAISE (gate G-P2) | Pinned by `nextjs/lib/intake-ceiling-cross-tree.test.ts` |
| L11 | Queue consumer | batch 1, `max_concurrency` 3, 10 retries, 15-minute wall, 85 s per OCR request | `wrangler.jsonc:53-62` | RAISE concurrency (must equal Cloud Run `maxScale` 3 and not exceed RunPod max workers; `service.yaml:25-30`) | The three-way equality is a test (`tests/test_service_definition.py`) |
| L12 | Upload transfer | one presigned PUT; presign valid 300 s; client abandons at 120 s | `capability/route.ts:199-203`; `nextjs/lib/upload-transfer.ts:62` | STREAM (multipart, resumable) | The 120 s was sized to 5 MiB at an assumed 43 KiB/s (`upload-transfer.ts:58-60`); a 2 GiB single PUT cannot finish in either window |
| L13 | Admission rate | 20 uploads and 500 MiB per minute; 200 uploads and **2 GiB per 24 h** per workspace (trial 5 / 100 MiB; 10 / 150 MiB) | `0051...sql:74-77`, `:138-145`, `:150-163` | RAISE by *design* (run-level admission), not by constant | A 3 GB folder cannot upload in one day today; this is the largest hidden refusal for multi-GB (finding F-5) |
| L14 | Page estimate at intake | the browser's page-tree count is a **claim**; the server does not decode the document | `capability/route.ts:271-287`; `shared/intakeCeiling.ts:19-21` | STREAM (server-side count, WO-LI-2) | The only truthful page count today is the CDR's, after upload and spend started |
| L15 | Approval set | 128 files, 512 KiB metadata, 10,240 pages per set, 1 to 80 pages per file, expiry 10 to 15 minutes | `nextjs/lib/intake-approval.ts:20-22`; `20261003130000_intake_approval_file_cap.sql:14` and `20261003120000...sql:62`, `:75` (cited by ADR-0006) | HARD per set; chain sets under an envelope | Do not raise: it is a DB invariant under the intake lock |
| L16 | Page quote | 1 to 10,000 pages per quote; 4 units standard, 6 units maximum; USD 0.01 per unit | `nextjs/lib/usage-pricing.ts:3-6`, `:112-125` | HARD per source (matches the 10,000-page split policy) | `quoteCompilePages` returns null above 10,000: a run quote must sum sources |
| L17 | Split policy (unwired) | source up to 2 GiB and 10,000 pages; parts up to 5 MiB and 80 pages; at most 256 parts | `nextjs/lib/operations-p0.ts:19-34`, `:100-123` | **Inconsistent, see F-1** | Reachable only through `POST /api/operations/p0/admission`; no splitter exists (`docs/runbooks/P0_LARGE_DOCUMENTS.md`) |
| L18 | Deletion inventory | 512 objects, 1 GiB, fails closed | `nextjs/lib/source-deletion-inventory-r2.ts:24`, `:27`, `:170-171` | STREAM (page the inventory) | A split source exceeds both; must be fixed before any part fan-out (WO-LI-3) |

### 1.2 Per corpus: files, compile, World

| # | Limit | Value | Where (read) | Verdict | Note |
|---|---|---|---|---|---|
| C1 | Files per selection / approval / run | 128 | `nextjs/lib/archive-expand.ts:33`; `intake-approval.ts:20`; `compile-limits.ts:39`; `compile-job-store.ts:391`, `:979` | RAISE by chaining sets, not by raising | One run envelope owns many 128-member approvals (section 2.4) |
| C2 | Documents per compile | 12 (a count; the real bound is bytes and regions) | `compile-limits.ts:27-28`; `corpus-batching.ts:89-100` | RAISE as a budget in regions and bytes | ADR-0011 option C; `GLOBAL_COLLECTION_MAX_BYTES` 4 MiB, 10,000 regions (`global-collection-compile.ts:21-22`) |
| C3 | Core request | 4.5 MB serialized; 9 MB of `ocr.json` read per compile | `nextjs/lib/core-runtime-v2.ts:28`; `collection-compile-run.ts:56` | HARD (platform) until chunked compile input and by-reference reads exist | `compile-input-manifest.ts` is a contract with no transfer behind it; ADR-0004 Part C |
| C4 | Compile turn | 60 s turn, 8 s reserve, Core waited on 52 s; cron `* * * * *`; at most 5 jobs advanced per tick, one invocation | `nextjs/lib/execution-budget.ts:41`; `nextjs/vercel.json:12-14`; `nextjs/lib/compile-job-worker.ts:534-558` | RAISE by fan-out (measure first, G-T3) | One invocation per minute is the corpus-scale bottleneck candidate; it is not measured |
| C5 | Workspace runnable compile jobs | 22 (derived from 128 / 12 times 2) | `compile-job-store.ts:350-351` | RAISE (derived constant) | Becomes wrong the moment a run exceeds 128 files; it is a share-of-pool ceiling, not a product limit (`:344-348`) |
| C6 | World size | Core output budget 96 MiB in production (192 MiB in code), stored candidate 192 MiB, Core 500 documents and 100,000 units per request | ADR-0011 section 0, section 2.3, section 2.4 | **HARD until `corpus_reduce`** | Reached at 72 to 84 documents of 60 regions, at 12 to 24 documents of 200 regions (receipts under `v34-lanes/receipts/WO-BIG-0/probe/`) |
| C7 | Parts are separate Worlds | not merged | `corpus-batching.ts:18-24`; ADR-0011 section 1 | HARD until option B; honest federated read (D) meanwhile | Concatenating part ontologies was rejected (ADR-0011 option E) |
| C8 | ZIP | 25 MB main thread, 200 MB worker, 500 MiB expansion, 128 entries, ratio 100, no nested archive, no encryption | `archive-expand.ts:22`, `:30`, `:32-34` | STREAM (server-side expansion, ADR-0002) | Guards run on the central directory before any byte is expanded; they must be the same code on the server path (ADR-0002 "The guards") |
| C9 | Free evaluation | 3 files, 50 pages, 1 World, 7 days, no archives | `lib/site-navigation.ts:121` (per WO-DESIGN-CONNECT 6.1) | HARD (a product decision) | Not part of this design |
| C10 | Plan allowance and storage | Personal and Developer 500 pages (2,000 credits) and 10 GB; Team 3,000 / 100 GB and Business 12,000 / 500 GB are not for sale | `nextjs/lib/billing-catalog.ts:67-68`, `:89-90`, `:111-112`, `:131-132`; `intake-admission.ts:15-33` | HARD per plan | **A 10,000-page source is 20 times a monthly allowance of the two plans that can be bought.** Overage opt-in does not exist (ADR-2026-11-18 overage section 2: "nothing bills it yet"); top-up is not available (WO-DESIGN-CONNECT 6.3) |

### 1.3 Findings that change the plan

**F-1. The split policy cannot split what it claims to.** `LARGE_DOCUMENT_POLICY` says "2 GiB / 10,000 pages, 256 parts of at most 5 MiB / 80 pages". Both cannot hold: 256 parts of 5 MiB is 1.25 GiB. *Ran* against the real function (`planLargeDocumentAdmission`, scratch script, 2026-11-30):

```
2048 MiB, 10000 p -> SPLIT_PART_LIMIT_EXCEEDED      1280 MiB, 10000 p -> SPLIT_PART_LIMIT_EXCEEDED
2048 MiB,  5000 p -> SPLIT_PART_LIMIT_EXCEEDED      1229 MiB, 10000 p -> split, 250 parts, 40 p/part
1024 MiB, 10000 p -> split, 209 parts, 48 p/part     500 MiB, 1000 p -> split, 100 parts, 10 p/part
 300 MiB,  3000 p -> split, 62 parts, 49 p/part      100 MiB, 10000 p -> split, 125 parts, 80 p/part
2048 MiB,    20 p -> split, 20 parts, 1 p/part  (a 100 MiB page cannot be a 5 MiB part; the planner is optimistic here)
```

At stage 0 the policy reaches about 1.2 GiB at 10,000 pages, not 2 GiB. At stage 1 parts (25 MiB, 200 pages) it does reach 2 GiB (about 82 parts). So "up to 2 GiB" is a stage-1 property, and part limits must be re-derived from the stage in force, not stated twice.

**F-2. The processor half of splitting already exists, as ranges.** ADR-0006 (processor half merged, flag off) renders and reads a source as consecutive 80-page ranges *of the one stored object*, with a manifest and original page numbers (`page = start0 + local`). That covers a source up to about 32 MiB (L7) and 500 pages. Anything bigger (hundreds of MiB, thousands of pages) cannot be a request body, so it needs a separate producer of compliant parts. There must be **one lineage model for both producers** (section 2.3 (e)); otherwise the library, evidence viewer, export and MCP evidence DTO learn two ways to show "page 612 of this manual".

**F-3. "One World" is bounded by Core output, not by intake.** Core output reached the 96 MiB production budget at 72 to 84 documents of 60 regions and at 12 to 24 documents of 200 regions (ADR-0011 2.3 b, c). Real manuals measured 6,072 regions in six documents and a 38,980,103 B package (ADR-0011 section 1 row 7), about 6.4 KB per region; the synthetic probes imply 14 to 24 KB per region (*calc* on ADR-0011's tables). So one World holds on the order of 4,000 to 16,000 regions at the production budget. A dense scan page is about 150 regions (receipts: 147.6 per page synthetic T7; 163.7 mean, 305.9 densest on public benchmark pages, ADR-0004). A 10,000-page document is on the order of 1.5 million regions: two orders of magnitude past one World. This is not fixable in Foundation; the route is `corpus_reduce` (ADR-0011 B), not a bigger limit.

**F-4. Large intake meets the allowance before it meets a size limit.** 10,000 pages at the quote's constants is 40,000 units standard (USD 400) and 60,000 maximum (USD 600) (*calc* on `usage-pricing.ts:3-6`, `:113-125`); the plans for sale include 500 pages. Without overage opt-in or a consented maximum, a 1,000-page manual on Personal is refused for allowance. The design must show that at the quote and offer the real ways forward (upgrade, a smaller selection), not a size error.

**F-5. Upload is the quiet wall for multi-GB.** Presign 300 s, client timeout 120 s, one PUT, and a fixed 2 GiB / 200 per 24 h per workspace counted over admission rows. A 5 GB folder takes at least three days under L13 even if every file were admitted.

**F-6. A split source cannot be deleted today.** One deletion inventory is capped at 512 objects and 1 GiB and fails closed (`source-deletion-inventory-r2.ts:24`, `:27`). A 300-part source (parts, sanitized PDFs, `ocr.json`, sidecars) is well past both. Customers' ability to delete is a stop-the-line surface; splitting must not ship before this is paged (ADR-0006 "Deletion" says the same).

**F-7. The compile runner is one invocation per minute.** `* * * * *` cron, at most 5 turns per tick, each turn up to 52 s of waiting on Core (C4). For thousands of files this is probably the bottleneck before the GPU. It is a hypothesis; gate G-T3 measures it.

## 2. Target architecture

### 2.1 Rules this design keeps (from `CLAUDE.md`)

- Object storage is immutable artifact truth; PostgreSQL is workflow, identity, permission and publish truth. Parts and manifests are create-once objects; run state, lineage and money are rows.
- Delivery is at-least-once; every consumer is idempotent; a worker ACKs only after its output is durable and a receipt is committed. Every id below is derived (content hash plus ordinal plus splitter version), so a redelivery rewrites nothing.
- Every document is hostile. The splitter and the expander parse attacker bytes: no tools, no service-role credential, no outbound network except the two presigned object URLs it was handed.
- Fail closed: a logical document is never `ready` with a missing part; partial state is never shown as a finished World.
- Separate operational from semantic failure: a pod that died retries; a page that cannot be split is a named refusal before any spend.
- No new infrastructure class without a measured bottleneck and an ADR. The splitter is one more Cloud Run service of the class already in use; no Kubernetes, Kafka or new database.
- No silent fallback and no invented numbers: an ETA is not shown until it has a receipt (section 4); a page count carries its basis (`claimed` or `server_counted`).

### 2.2 The flow (one large source)

```
browser/bridge        Foundation (Vercel)          R2                     split service (Cloud Run)     existing pipeline
1 plan(claims)  ---->  plan + quote bounds (no bytes)
2 stage upload  ----------------------------------> staging/<ws>/<doc>/source   (multipart, resumable, no OCR spend)
3                      request inspect ---------------signed, presigned GET----> inspect: sha256, magic, encrypted?,
                                                                                  PAGE COUNT (PDFium), per-page weight
                       <------------- exact pages, bytes, verdict ----------------
4 approve envelope  -> reservation (credits hold) under the customer's hard limit
5                      request split --------------signed, presigned GET/PUT----> split into <=80 p / <=5 MiB parts,
                                                                                  MEASURE bytes, subdivide, hash
                       <------ ordered part manifest (sha256, bytes, pages, offset) ----------
6                      commit lineage rows + admit parts (system admission) ; R2 server-side copy staging->quarantine
7                                                                                                        part pipeline: CDR -> OCR -> ocr.json (unchanged)
8                      all parts terminal ok -> logical document READY (manifest committed, create-once)
9                      co-batched compile by region/byte budget -> part Worlds + one logical-document view
```

Point 3 is the whole answer to "page counting before reserve": **the first act on the server is to count, before any OCR or compile spend**, and a client that claimed 10 pages for a 10,000-page file is caught at step 3, not billed at step 7. The browser's pdf.js count stays as a *preview* only (labelled `claimed`).

### 2.3 Components

**(a) Staging upload, resumable and multipart.** A source above the stage ceiling uploads to a *staging* prefix that does not trigger the existing quarantine notification (today the key pattern `quarantine/<ws>/<doc>/source`, `keys.ts:3`, enters the queue on arrival). R2 supports S3 multipart; the browser slices the `File` (no whole-file memory), presigns each part on demand (the existing signer pattern, `r2-presign.ts:67-135`), retries a part, and resumes after a reload from a server-held part list. Timeout scales with size and observed throughput, not 120 s. Staging bytes count against the plan's storage allowance, are capped per workspace, and expire (start values in section 3.3). Unverified: whether the bucket's event notification rules are prefix-filtered so staging does not fire them (gate G-U1); R2 CORS must expose `ETag` for multipart (the 2026-08-28 CORS record is for single PUT).

**(b) Inspect (server-side page counting).** A new `POST /v1/inspect` on the split service (below). Input: a presigned GET for the staged object, the claimed sha256. Output, as data only: verified sha256, magic bytes, encrypted flag, page count, byte size, a refusal code, and per-page weight distribution if it can be taken without a full render. Page counting is PDFium's `FPDF_GetPageCount` on a bounded, time-limited parse; a source whose page tree is malformed, cyclic or claims more than 10,000 pages is a named refusal. For non-PDF formats the count is not known before conversion and **is not invented**: an image is 1 page (PNG/JPEG), a multi-page TIFF is counted from its directory chain, DOCX/PPTX/XLSX keep today's rule (counted when read, quoted as an upper bound of the stage ceiling) and a non-PDF over the ceiling is refused with "export to PDF" until a conversion path is measured (`NON_PDF_SPLIT_UNSUPPORTED`, `operations-p0.ts:103-105`).

**(c) Plan, quote, envelope.** The plan is a pure function over per-file verdicts (the planner `planIntake` on branch `codex/v34-intake-limits` commit `24e5801f`, not on `main`): fits, split (with parts and offsets), too large, unsupported. The quote is exact pages after inspect (`server_counted`) and an upper bound before it (`claimed`, clearly labelled). The customer approves a **run envelope**: maximum pages, maximum credits (their hard spend limit), valid-until. Nothing is reserved above the envelope; nothing is reserved before approval. When the quote exceeds the plan's allowance or storage the plan says by how much and stops there (finding F-4).

**(d) The splitting worker.** One new Cloud Run service `tavonel-split` of the existing CDR pattern: HMAC-signed requests (`request_boundary.py`), `containerConcurrency` 1, small `maxScale` (start value 2), no secrets beyond the HMAC verifier, and egress limited to the object store through the two presigned URLs it is handed (a new egress rule: ADR-2026-11-02 section 3.1 says the CDR has no internet path, and `service.yaml:40` routes egress through the VPC, so a path to R2 does not exist today and is part of decision 1). The Cloudflare worker, which already holds the CDR URL and HMAC, calls it from a queue message; long work is one range of parts per message with a continuation message, the same idempotent continuation ADR-0006 already uses (`FOUNDATION_SEGMENT_CONTINUATION`), so no message holds the 15-minute wall. Writer: **`pypdfium2` (already pinned and NOTICE-listed, `cdr-cloudrun/requirements.txt:5`, `NOTICE:23`)**: import a page range into a new document and save. MuPDF/PyMuPDF are excluded (`cdr-cloudrun/README.md:35`). `qpdf`, `pdf-lib` or any other PDF writer is a new component: a row in `docs/ip/TECHNOLOGY_INTAKE_REGISTER.yaml` first (a licence is not patent freedom to operate). The Core register has no row naming pypdfium2 (grep of `docs/ip` in the Core repo: 0 hits); a new *use* of it (writing split PDFs) should be recorded.
Part rule (from `P0_LARGE_DOCUMENTS.md`, kept): parts in page order, each at most the stage's bytes and pages, **bytes measured after writing, never estimated**; an oversize part is divided again; a single page heavier than a part is a named refusal; encrypted or malformed output is a refusal; every part is hashed and bound to the source digest and page range. Known risk to measure (G-S3): importing a page range copies shared resources (fonts, images) into every part, so part bytes can be far above the average-page estimate.

**(e) Lineage, design A, unified with ADR-0006.** Each part is an ordinary document (own document id, own admission, own CDR/OCR receipts, own settlement), derived deterministically (UUID v5 of logical source id and ordinal), so replays collide on purpose. A new lineage table (section 2.4) records, per part: logical source id, ordinal, part count, first and last original page, `page_offset`, source and part sha256, splitter version. A citation is stored as (part document, local page) and **presented** as original page = local + offset, with a link to the part's own rendered page; stored evidence artifacts are unchanged, so no hash history is rewritten. ADR-0006's `segments/manifest.json` is the same record for the *range* producer. The decision here is that **both producers write one manifest shape** and the library, evidence viewer, export (`verify:package`) and compile read it once (ADR-0006 "Site half" items 1 to 3). Frozen files: `nextjs/lib/remote-mcp*.ts` and `nextjs/app/api/mcp/**` cannot be edited in this lane; the MCP evidence DTO needs its own approved work order plus the read-MCP regression suite (WO-DESIGN-CONNECT 2.1).

**(f) Per-part pipeline: unchanged.** Parts enter `quarantine/<ws>/<partDoc>/source` by a server-side copy from staging after the lineage rows exist (order matters: lineage and admission first, bytes second), then CDR, OCR, `ocr.json`, billing settlement as today. Every part fits stage 0, so **no processor changes for the splitter route**.

**(g) The MERGE step, said honestly.** Three things are called "merge", and they are different:
1. **Logical document commit** (cheap, safe, in scope): the manifest over all parts, ordered and hashed, written create-once only when every part is terminal-ok. Until then the document is `assembling` and nothing of it is shown as ready or compiled (fail-closed; "never expose partial world state as ACTIVE"). Search, evidence and citations use original page numbers.
2. **Co-batched compile** (in scope): parts of one logical document are packed into as few compiles as the region and byte budget allows (ADR-0011 option C, through the existing global-collection judge, `global-collection-compile.ts:21-22`), instead of cutting by count at 12 and by document-id order (`corpus-batching.ts:89-100`), which scatters one manual across unrelated parts.
3. **One World** (out of scope, gated): folding part Worlds into one needs `corpus_reduce` behind its real-corpus gate, a Core release with a storage-reading reduce, and a delivery package (ADR-0011 section 3.2 (1)-(4)). Until then a logical document that does not fit one compile is shown as one document with N compiled sections and an honest federated read (ADR-0011 option D), never called one World, and never merged by concatenation (option E rejected).

**(h) Corpus runs as a durable job.** A run owns a manifest (file keys, sha256, size, claimed type), an envelope (section c) and many existing 128-member approvals as batches. State per item: `listed, staged, inspected, quoted, approved, splitting, parts_processing, ready, refused(code), cancelled`. A run advances in batches of N (start value 32 files, never above 128) from a worker turn: take the next batch, create its whole-set approval **inside the envelope** (the existing function, unchanged invariants: one approval per complete set, reservation under the intake lock), upload/stage, fan out. Reservation is **per batch**, so unspent envelope is never held; a failed batch releases its reservation (existing release path). Resume after failure is by item state (the run is its own checkpoint, as the compile job already is: terminal is terminal, idempotent enqueue, events as rows, `compile-job-store.ts:22-62`). **Pause on allowance end**: a batch whose reservation is refused for allowance moves the run to `paused_allowance`, the customer sees the upgrade link and the exact pages remaining, and on resume the run re-quotes (a changed price fingerprint is a new confirmation, WO-DESIGN-CONNECT 6.3). A cancel stops the next batch and keeps what finished.

**(i) Server-side ZIP and folder expansion.** Above the browser worker's 200 MB (L: C8), upload the archive to staging and expand it server-side, per ADR-0002: same guards, same numbers, applied to the central directory *before* any byte is expanded, each member written as its own document under its relative path with its own sha256. The guard code must exist once: either run `archive-expand.ts`'s pure functions in an isolated Node service, or hold the numbers in one shared JSON read by both languages and pinned by a cross-tree test, the way `intakeCeiling.ts` already is. The expander shares the splitter's sandbox profile (no credentials, presigned URLs only). Bomb protections kept and extended for streaming: declared sizes are enforced against *actual* bytes while streaming, entry count and nesting refused, ratio per entry, wall-clock kill, Zip64 handled explicitly. This is the second hostile-parsing surface; it follows the splitter, not precedes it.

**(j) Bridge and daemon for multi-GB local folders.** Per WO-DESIGN-CONNECT: scan builds a plan with counts and bytes only (metadata, no file opened); the person approves the plan; transfer is `run_ingest` or the daemon, uploading by capability URL straight to object storage, re-hashing each file immediately before upload, resumable by a local journal, pausing on any refusal, never retrying a refused file forever (`DESIGN.md:167`, `:426-430`). Changes this design asks of it: `oversize` stops being a skip reason (`DESIGN.md:296` "Over 5 MiB or empty: skipped") and becomes `eligible_large` with its bytes and (claimed) pages in the plan; transfer uses the multipart path (a); the daemon draws from the same run envelope (section h). The bridge never splits locally: splitting stays server-side so there is one splitter and one lineage. A local-only route (no server ceiling) remains the bridge's own decision (WO-DESIGN-CONNECT 9.3).

**(k) Processor stage raises (parallel track).** Stage 1 (25 MiB / 200 pages) and ADR-0006 ranges *reduce the number of parts* and keep a mid-size manual one document with its own page numbers. They are valuable and slow (calendar time, deploys). They are **not on the critical path** of the splitter route, and the splitter's part size follows the stage in force (fixing F-1). Section 2.6 lists their gates.

### 2.4 Data model sketch (tables only; names are proposals)

| Table | Purpose | Key facts |
|---|---|---|
| `foundation_intake_runs` | one run: workspace, state, envelope (`max_pages`, `max_credits`, `valid_until`), counters (listed, staged, approved, ready, refused), `price_fingerprint`, flags snapshot | state machine like `foundation_compile_jobs` (migration 0038): monotonic, terminal-is-terminal, lease for the worker turn |
| `foundation_intake_run_items` | one file per row: `file_key` (existing `deriveFileKey`), sha256, bytes, claimed pages and basis, `server_pages`, verdict, refusal code, `batch_ordinal`, `logical_source_id` | unique `(run_id, file_key)` makes enqueue idempotent |
| `foundation_source_parts` | lineage: `logical_source_id`, `ordinal`, `part_count`, `part_document_id`, `first_page`, `last_page`, `page_offset`, `source_sha256`, `part_sha256`, `part_bytes`, `splitter_version`, `state` | unique `(logical_source_id, ordinal, splitter_version)`; `part_document_id` derived (UUID v5) |
| `foundation_logical_documents` | the committed manifest: `logical_source_id`, `state` (`assembling` or `ready`), `manifest_sha256`, `part_count` | `ready` is written once, and only if every part is terminal-ok |

All service-role only at first (the repository's "RLS enabled, no policy" pattern; check the migration-history drift fact before applying: memory records drift between repo and production). One migration, single head (`tests/unit/test_migration_graph.py`-style guard exists in the repo for Foundation migrations too: confirm in WO-LI-1). Rollback SQL drafts live under `supabase/drafts/`, as for 20261110040000.

### 2.5 Failure paths (each gets a test, as the repository requires)

| Failure | What happens | Customer sees |
|---|---|---|
| Upload interrupted | multipart part list is durable; resume re-uploads missing parts; staging expires after the TTL | "Resume upload" with the exact bytes left |
| Hash differs from the claimed sha256 | refuse at inspect, nothing reserved | "This file changed since you selected it" |
| Encrypted, malformed or cyclic PDF; claims over 10,000 pages | named refusal at inspect, nothing reserved | the reason in plain words and what to do (remove the password and add it again) |
| Page heavier than a part | refusal at split, reservation released | the page number and its size |
| Splitter pod dies or times out | the message retries (operational); idempotent: deterministic part ids, create-only writes accept an identical existing object | nothing; the item shows `splitting` |
| A part refused by CDR or OCR | the part is `refused(code)`; the logical document stays `assembling`, never `ready`; credits for that part released per the existing rule (a read that produced nothing usable is not charged) | the refused page range, named; the rest keeps its state |
| Allowance or envelope reached | run `paused_allowance` or `paused_envelope`; no further reservation | exact pages left, the upgrade link, "continue" re-quotes |
| Redelivered message | no-op (create-once objects, derived ids, `unique` lineage) | nothing |
| A worker cannot parse the manifest | fail closed; operator review | "We are looking at this file", with a reference id |

### 2.6 Measurement gates: what raising a stage or starting a service needs

No number below is chosen first. Each gate records its result as a receipt (seconds, bytes, pixels, memory, denominator) and the ceiling or knob is **derived from it** in the same commit, as `intakeCeiling.ts` rule 1 and ADR-0004 Part E require.

| Gate | Measurement | Owner (builds) | Who runs and deploys | Agent-doable with existing connectors | Founder `!` |
|---|---|---|---|---|---|
| G-P1 | CDR at stage 1: peak memory and wall for 5 documents near 25 MiB / 200 pages, p95 (`measure_limits.py`, zero-traffic revision with `TAVONEL_CDR_MAX_*`) | lane agent | orchestrating session, `gcloud` (Cloud Run revision) | harness and analysis yes; deploy needs the gcloud login the session has | secret values (CDR HMAC) typed by founder |
| G-P2 | Worker isolate memory: 25 MiB source plus multipart copy; 60 MiB `ocr.json` through `TextDecoder` and `JSON.parse` in 128 MB | lane agent (test Worker) | orchestrator, `wrangler versions upload` to a test route | Cloudflare connector reads Worker config and code; `wrangler` does uploads | `wrangler secret put` values |
| G-P3 | Cloud Run non-streaming response bound for a 45 MiB CDR output; GPU reader load-balancer body bound for 45 MiB multipart | lane agent | orchestrator | RunPod MCP (`get-endpoint`, `endpoint-health`, `get-endpoint-request-metrics`, `update-endpoint`) yes | none if no new secret |
| G-P4 | GPU: per-range time at 200-page sources, 8-page ranges, against the 85 s request; VRAM at the stage | lane agent | orchestrator; push to `workers/foundation-ocr-gpu/**` on `main` builds the image (delegated merge rule applies) | RunPod MCP yes; spend of a measurement run is small (*calc* in section 4) | none |
| G-P5 | Deletion inventory for the per-document object sum at the stage | lane agent | merge | yes (code and tests) | none |
| G-P6 | GDP census recompute: 100 documents, 4,592 pages (RELEASE_ORDER W2-D) | research lane | orchestrator | yes (public documents only) | none |
| G-S1 | Splitter: peak RSS, wall, disk and bytes in and out for synthetic PDFs of 25 MiB / 200 p, 100 MiB / 1,000 p, 500 MiB / 5,000 p, 2 GiB / 10,000 p | lane agent (harness like `measure_limits.py`) | orchestrator, a zero-traffic revision of the new service | harness yes; revision deploy via gcloud | HMAC value |
| G-S2 | GCP to R2 read and write throughput from that revision (2 GiB download; 300 part uploads) | lane agent | orchestrator | yes | R2 presign credentials stay where they are (Vercel env); nothing typed |
| G-S3 | Part byte inflation: part bytes versus the average-page estimate on the 97 public benchmark PDFs (`FIT` receipt corpus) and synthetic shared-resource PDFs | lane agent | orchestrator | yes (public documents only) | none |
| G-S4 | Hostile-input negatives: malformed xref, cyclic page tree, claimed 10 million pages, encrypted, truncated, decompression-heavy streams; each fails closed with a named code inside a hard time bound | lane agent | orchestrator | yes | none |
| G-T1 | Sustained pages per minute at the real concurrency (3) over a 1,000-page synthetic document; cold start under fan-out | lane agent | orchestrator | RunPod MCP `get-endpoint-cold-start-metrics`, `list-serverless-billing` | none |
| G-T2 | Cost per 1,000 pages end to end from billing lines | lane agent | orchestrator | yes | none |
| G-T3 | Compile runner: jobs advanced per minute with N queued parts; Core time versus regions on a preview of the staged bundle | compile lane | orchestrator (preview deploy; Vercel builds are billable, batch) | partly (Vercel MCP logs) | none |
| G-U1 | R2 multipart from a browser: CORS exposes `ETag`; notification rules do not fire on staging; resume after abort | lane agent | orchestrator | Cloudflare connector `r2_bucket_get` for reads; CORS and notification rule edits via API/wrangler | none |
| G-R1 | pgTAP: envelope, batch reservation, pause and resume, release on refusal, idempotent enqueue | lane agent | orchestrator, Supabase connector | yes (agent applies reviewed migrations per the 2026-11-18 direction) | none |

**Who deploys what.** Cloud Run (CDR, split): `gcloud`, orchestrating session under the 2026-11-09 delegation, each with a recorded rollback revision. Cloudflare worker: `wrangler versions upload` then `deploy`, rollback by `versions deploy <prev>`. RunPod: endpoint setting changes through the MCP, image through the `main` merge. Supabase: reviewed migrations through the connector. Vercel: merge to `main`, billable builds batched (founder rule 2026-11-04). **The founder types secret values only** (a new `TAVONEL_SPLIT_HMAC`, any new service-account key); everything around them is prepared by the agent.

## 3. Cost and safety

### 3.1 Quote when the page count is unknown

1. **Before inspect:** the quote is an *upper bound* and says so: a claimed PDF count, otherwise the stage ceiling for a single non-PDF source; never a number derived from file size (that basis was removed for being an invented fact, `usage-pricing.ts:19-30`).
2. **After inspect:** exact `server_counted` pages; the quote is exact at the standard rate, the approval is the maximum rate (4 and 6 units per page: `STANDARD_UNITS_PER_PAGE`, `MAX_UNITS_PER_PAGE`).
3. **The envelope is the customer's hard limit.** Reservation is per batch inside it. Settlement uses observed pages from the reader and is capped at the approved per-document maximum (existing settlement, ADR-0005 amended 2026-11-09), so a wrong claim can cost the customer nothing beyond their approved maximum and costs us nothing beyond a count.
4. **A 2 GiB source of unknown pages is never reserved on a guess.** If inspect cannot count it (non-PDF, a parse the service refuses), it is refused with a reason before reserve.

### 3.2 Spend caps

- Customer: the run envelope (maximum credits and pages) and the plan allowance; whichever is lower stops the run. Overage is not billed anywhere today (ADR-2026-11-18 section 2), so the default is a hard stop; opt-in maximum is the separate E-BIL work.
- Ours: the splitter and inspect have no per-page cost to the customer; their compute is bounded by `maxScale` and a daily cap on inspected bytes per workspace (start value), and the GPU spend by the existing worker concurrency (3) and the reservation (a part is read only after its credits are held).
- Stop-the-line signal reused: a run whose observed spend per page exceeds the quote's maximum by any margin pauses itself and alerts (runaway spend is a stop-the-line item).

### 3.3 Rate limits and abuse (start values, uncalibrated)

| Control | Today | Proposed start value | Why |
|---|---|---|---|
| User uploads per minute, per 24 h | 20 and 200 (L13) | unchanged for individual uploads | stops scripted floods |
| System-created part admissions | n/a | not counted against L13; counted against the run envelope and a parts-in-flight cap (24 per workspace) | the customer did not make 417 uploads; the cap is on work in flight, not on count |
| Daily upload bytes | 2 GiB fixed | the plan's storage remaining, capped (start 20 GiB per 24 h) | 10 GB plan storage is the real bound |
| Staging | none | bytes capped by plan storage remaining; 24 h TTL without an approved run; one active staged run per workspace plus one queued | stops "upload forever, never approve" |
| Active runs | n/a | 2 per workspace (cf. `WORKSPACE_RUNNABLE_COMPILE_LIMIT`, `compile-job-store.ts:350`) | share-of-pool fairness |
| Inspect and split calls | n/a | one in flight per workspace; hard wall-clock kill per call | DoS on the sandbox |
| Plan endpoint | n/a | existing per-credential API rate limit, no bytes accepted | cheap to serve |

### 3.4 What stays a hard limit, and what the customer sees

| Limit | Why it stays | Customer sees (before any spend) |
|---|---|---|
| 2 GiB / 10,000 pages per source (re-derived from the stage, not stated twice: F-1) | splitter budget, the 10,000-page quote bound, and the deletion inventory | "Up to 2 GB and 10,000 pages in one file" with the file's own numbers |
| Encrypted file | cannot be read; stripping a password is not ours to do | "Remove the password and add it again" |
| Non-PDF over the ceiling | no measured conversion route | "Export to PDF first" |
| Archive inside an archive; encrypted archive; ratio over 100 | bomb protection | the entry and the rule |
| A page heavier than a part | cannot be divided | the page number |
| Plan allowance, storage, envelope | money and contract | the exact shortfall and the options |
| One World size | Core output and request bytes | "Shown as one document in N sections", never "one World" |
| Free evaluation (3 files / 50 pages) | product decision | unchanged |

## 4. Throughput: what the receipts support, and what they do not

**Receipted figures** (every one with its source):

| Figure | Value | Source |
|---|---|---|
| GPU reader seconds per page, 62 public benchmark documents | 3,252.6 s over 1,350 pages = 2.41 s per page; fit 9.88 + 1.955 x pages seconds per request | `quarantine-sidecar/foundation-cdr-worker/wrangler.jsonc:29-31`; `docs/adr/ADR-2026-11-02-text-layer-first-cdr.md:19`. Research-pod run, endpoint timeout 900 s; the underlying receipts live in the Core working tree |
| Warm document mode, synthetic dense scans, one density (147.6 regions per page) | 2.316 to 2.689 s per page; 80 pages 218.507 s; 10 pages 25.970 s; eight 10-page ranges 202.142 s | T7 receipt `PRODUCT-PATH-OCR-TIMING.json`, sha256 `7c5b1fe1...2a5b`, quoted in ADR-0005 (a test endpoint, not production) |
| Page mode, client wall per page | median 3.164 s, max 10.208 s, 188 pages (client in Korea to a US worker, includes transfer) | F5 receipt, ADR-0004 "What was measured" |
| Cold start | 29.8 s and 40.3 s | `docs/evidence/ocr/FOUNDATION_GPU_OCR_FULL_SEQUENCE_2026-08-29.md` (29.81 s), `src/index.ts:201`; F5 (40.3 s) |
| Concurrency in production | 3 queue consumers, Cloud Run `maxScale` 3, RunPod 0 to 3 workers, shared by all tenants | `wrangler.jsonc:60`; `service.yaml:30`; ADR-0006 table (RunPod read 2026-11-10) |
| GPU price per worker-second, three workers | USD 0.00031 | ADR-0006, quoting the campaign ledger ("ledger, not a receipt") |

**Derived (calc), clearly the best case with no other tenant:**

| Pages | One worker, 2.41 s per page | Three workers, 2.41 s per page | Three workers, 8-page ranges (3.19 s per page from the fit) | GPU cost at USD 0.00031 per s |
|---|---|---|---|---|
| 100 | 4.0 min | 1.3 min | 1.8 min | about 0.08 to 0.10 USD |
| 1,000 | 40 min | 13 min | 18 min | about 0.75 to 0.99 USD |
| 10,000 | 6.7 h | 2.2 h | 3.0 h | about 7.5 to 9.9 USD |

Pages per minute at three workers: 56 to 75 (one worker: 19 to 25). The cost column is GPU worker-seconds only; Cloud Run, Cloudflare and Core compile time are not included (ADR-0006 estimated about 0.04 USD of Cloud Run for a 300-page source, a calc and not a receipt).

**Not measured, so not stated as a number anywhere in the product:** CDR render time and memory per 80-page range of a long source (ADR-0006 "Not measured"); DOCX conversion of a long document; splitter throughput and memory (G-S1, G-S2); R2 transfer rates; compile time versus pages in production (ADR-0011 section 7); how the compile runner behaves with hundreds of queued parts (G-T3); behaviour at three busy workers with other tenants' traffic; any density other than the two measured shapes (T7 lists densities other than about 148 regions per page as not proven). The 1,300 of 1,350 pages that carried a text layer were all re-OCR'd (ADR-2026-11-02 section 1); the text-layer-first CDR path would cut GPU time on such sources but is off, changed recall by -7 of 452 numbers in the research arm, and is a founder decision (ADR-2026-11-02 section 2). It is a lever, not an assumption.

**What the customer is shown:** progress in pages done and parts done, and a stated stage; **no ETA until G-T1 has a receipt**. A time estimate built from the numbers above would be a promise this system has not measured under load.

## 5. Work orders

Sizes: S under a day, M a few days, L a week or more including a release window. Every flag is default OFF and turns on only with the exact string `"true"` (the convention in WO-DESIGN-CONNECT section 13), with kill by unsetting it.

| WO | Title | Files (proposed) | Size | Risk | Depends on | Ratchets touched | Rollback |
|---|---|---|---|---|---|---|---|
| **WO-LI-1** | **Server-side plan, quote, envelope and run skeleton. No processor change, no bytes.** `POST /api/intake/plan` (claims in, plan and quote bounds out, dry-run), pure run state machine, the four tables, flags | `nextjs/lib/large-intake/{plan,quote,run-state,flags}.ts` and tests; `nextjs/app/api/intake/plan/route.ts` (404 when OFF); one migration (tables, service-role only) with `supabase/drafts/rollback-*.sql`; `api-error-codes` entries | M | low | the planner on `codex/v34-intake-limits` (24e5801f; merge it first, or take it in this WO) | `api-error-codes` registry; migration single-head guard; repair-scope groups; `compile-limits.test.ts` and `operations-p0.test.ts` must still pass unchanged; **no constant is raised** | flag off; tables unused; drop by rollback SQL |
| **WO-LI-2** | **Splitting worker: inspect and split.** New `tavonel-split` service; queue message and continuation in the Cloudflare worker; part admission RPC; lineage rows; `staging/` prefix. Also fixes F-1 (part limits from the stage in force) | `quarantine-sidecar/split-cloudrun/` (app, request boundary reuse, tests, `service.yaml`, NOTICE); `foundation-cdr-worker/src/split.ts` and tests; `lib/large-intake/parts.ts`; migration `admit_foundation_split_part` (system admission reuses the existing CHECKs, **raises no ceiling**); `lib/operations-p0.ts` (policy derived from the stage) | L | **high** (new hostile-parsing service, new egress rule) | WO-LI-1, WO-LI-3 (deletion), gates G-S1 to G-S4 | `intake-ceiling-cross-tree.test.ts` (extended to the new service's constants); `service.yaml` equality tests; `test_service_definition.py`; security suite | unset `FOUNDATION_LARGE_SPLIT` on the worker and `TAVONEL_LARGE_INTAKE_SPLIT`; originals stay quarantined; parts delete with their source |
| **WO-LI-3** | **Deletion that does not depend on object count.** Page the inventory; prerequisite for any fan-out | `nextjs/lib/source-deletion-inventory-r2.ts` and tests | M | medium (customer deletion path; stop-the-line surface) | none | the 512 / 1 GiB tests change with the decision, recorded | revert; behaviour for small sources identical |
| **WO-LI-4** | **Lineage reader and citation rebasing, one manifest for ranges and parts.** Library, evidence viewer, export, `verify:package`; MCP evidence DTO as its own approved WO | `nextjs/lib/immutable-keys.ts` and the readers named in ADR-0006 site half; `world-visual/original-source-page`; export and package verify | L | medium to high | WO-LI-2 contract; ADR-0006 site half | export and `verify:package` tests; evidence viewer tests; `lib/remote-mcp*` frozen | flag off; stored evidence unchanged |
| **WO-LI-5** | **Co-batching and the logical document.** Pack by regions and bytes; commit the logical-document manifest; federated read for what does not fit one World | `nextjs/lib/corpus-batching.ts`, `compile-job-store.ts` (enqueue choice), `global-collection-compile.ts`; copy in the compile panel | M to L | medium (compile gating) | WO-LI-4; WO-BIG-1 and WO-BIG-2 (the Core 500 fix, the judge) | `corpus-batching.test.ts`, `compile-limits.test.ts`; copy pins (`PER_FILE_LIMIT_SENTENCE` changes only when it becomes true end to end) | flag off; per-count batching stays |
| **WO-LI-6** | **Durable corpus run.** Envelope, per-batch approvals inside it, pause and resume, progress API and panel; runner fan-out if G-T3 says so; `WORKSPACE_RUNNABLE_COMPILE_LIMIT` re-derived | `lib/large-intake/run-worker.ts`; `app/api/intake/runs/**`; `compile-job-store.ts` constant; pgTAP | L | medium | WO-LI-1; can run in parallel with WO-LI-2 | migration guard; `compile-job-*` tests; workspace layout and mobile QA at 360 to 430 px for the panel (founder checks a phone) | flag off; runs stop at their next batch |
| **WO-LI-7** | **Large upload transport.** Multipart resumable browser to R2; staging order; scaled timeouts; run-level admission instead of the 2 GiB per day for approved runs | `nextjs/lib/upload-transfer.ts`, `app/api/uploads/multipart/**`, `intake-admission.ts`; migration for the admission rule | L | medium | G-U1; WO-LI-1 | `upload-transfer.test.ts`, `intake-admission-migration.test.ts`; CORS record | flag off; single PUT path unchanged |
| **WO-LI-8** | **Server-side archive and folder expansion.** Same guards as `archive-expand.ts`, streaming, on the splitter's sandbox profile | `quarantine-sidecar/split-cloudrun/` (expand op) or an isolated Node service; shared guard constants plus cross-tree test | M to L | high (second hostile surface) | WO-LI-2 | `archive-expand.test.ts` (in `security:suite`) | unset flag; browser path unchanged |
| **WO-LI-9** | **Bridge and daemon for multi-GB folders.** `eligible_large`, multipart, envelope, resumable journal | `tavonel-bridge` (per WO-DESIGN-CONNECT), source agent | L | medium | WO-DESIGN-CONNECT build; WO-LI-6, WO-LI-7 | source-agent tests; `source-agent-operations.md` | revoke grant; daemon stops within one cycle |
| **Track P** | **Processor stage raises, per processor, each behind its gate.** Stage 1 per RELEASE_ORDER W2-D; ADR-0006 site half and the worker flag; larger worker bytes | the files named in `RELEASE_ORDER.md` W2-D; `shared/intakeCeiling.ts`; `intake-ceiling-cross-tree.test.ts` | L (calendar-bound) | medium | G-P1 to G-P6 | the cross-tree test, as a **re-derived** ratchet from a recorded measurement and never a raise to go green; the migration CHECK literals | processors first, then the constant (the runbook's order) |
| **External** | **One World above the compile budget.** `corpus_reduce` (ADR-0011 B) with a storage-reading reduce, `compile_request.v3` by-reference (ADR-0004 Part C), asynchronous Core dispatch (ADR-0003 option 2) | Core repository and `core-runtime-v2.ts` | L (not this lane) | high | consented real corpus; Core release | Core protected modules untouched | not applicable |

**Phase 1 (WO-LI-1) is shippable alone.** It changes no processor, no constant, no customer path: with every flag off the routes answer 404 and the tables are unused. It makes three things true for the first time: the server has a plan and a spend envelope for any selection, it can say exactly which limit each file meets and what it would take, and a run has a durable skeleton to attach the splitter to.

**Phase 2 (WO-LI-2, with WO-LI-3 first)** is the splitting worker. It is the first work order that makes a >5 MiB or >80-page source processable without a processor change.

**Orchestration.** WO-LI-1, WO-LI-3 and Track P's measurements can start now in parallel (disjoint files). WO-LI-6 and WO-LI-7 follow WO-LI-1. WO-LI-2 starts after G-S1 to G-S4 have receipts. Heavy local lanes capped at about four.

## 6. Decisions needed, and what this document does not decide

1. **A new isolated service and a new egress rule** (the splitter reaches R2 through two presigned URLs). The constitution requires an ADR and a measured bottleneck for new infrastructure; the bottleneck is real (L7: a >32 MiB source cannot be a request body). Founder or orchestrator, with the delegation of 2026-11-09. Alternative considered and not preferred: splitting inside the Cloudflare worker (the isolate is 128 MB) or in the browser (the founder ruled it out).
2. **Stage, inspect, then approve** for large sources (upload before approval, bounded by staging caps), instead of today's approve-then-upload. It is what makes server-side page counting possible before spend.
3. **Lineage design A** (parts as documents) as the first release, unified with ADR-0006's manifest; and "one World" **not** claimed for large documents until `corpus_reduce` (ADR-0011 B).
4. **The numbers**: re-derive the 2 GiB / 10,000 pages / 256 parts policy from the stage in force (F-1); replace the 2 GiB per 24 h upload byte limit for approved runs; start values in section 3.3.
5. **Overage or a consented maximum** for plans whose allowance a large source exceeds (E-BIL); until then a large source above the allowance is a hard stop with the shortfall named.
6. **Text-layer-first CDR** as a throughput lever (off today; recall regression recorded): a founder decision, not assumed here.

## 7. What was and was not done in this work order

Read: the files cited above, ADR-0002, 0003, 0004, 0005, 0006, 0011, ADR-2026-11-02, ADR-2026-11-18 overage, `WO-INTAKE-LIMITS/PLAN.md`, `WO-DESIGN-CONNECT/DESIGN.md`. Ran: one scratch script over `planLargeDocumentAdmission` (the table in F-1). Not run: any build, any test suite, any production, RunPod, Cloud Run, Cloudflare, Supabase or Vercel call; no prices, constants, flags, migrations or processors were changed; no code in the product tree was edited.
