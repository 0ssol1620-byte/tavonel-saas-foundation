# ADR: native text and data sources with source anchors

- Status: **Proposed**. PR1 (types, validators, tests) is implemented; nothing calls it.
- Date: 2026-12-27
- Product base: `85e48996`. Core read for this ADR: `0ssol1620-byte/ai-knowledge-compiler` `main`
  (`5982afef` on the day of writing); the Product pinned `CORE_ENGINE_REF` `bd0fb334` then.

## Problem

Every source becomes a PDF before anything reads it: CDR emits `sanitized.pdf`, OCR reads it, and
evidence is located by page and box. For `.md`, `.txt`, `.csv`, `.json` and `.jsonl` that renders
text into pixels and reads the pixels back. It costs GPU time, can alter characters, and loses the
line, row and key that a reader would cite.

## What actually requires a page

| Layer | Requirement today |
| --- | --- |
| Core `ProductCoreRegion` | `page_index0`, `page_number1` required; **`bbox1000` optional**; `extra="forbid"`; `str_strip_whitespace=True` |
| Core `ProductCoreDocument` | `ocr_object_key` and `page_count >= 1` required; at least one region |
| Core `PreviousUnit` | `page_number1` required (incremental recompile) |
| Product `CollectionOcrRegion`, `GroundedAnswer` citations | `pageNumber1` and `bbox1000` required |
| Retrieval units, `foundation_compiled_claims`, context packet | page and box already nullable |
| `shared/documentProcessing.ts` `bindSanitizationProof` | output MIME must be `application/pdf` |
| CDR worker `keys.ts` | OCR sibling keys are derived only from a key ending `/sanitized.pdf` |

So the blocker is the required page fields, the required OCR object and the PDF-only CDR output. The
box is not what blocks Core.

## Decision

Add a native route beside the PDF route. A source takes exactly one of them. Text is never rendered
to PDF on the native route. The PDF route is not modified.

### 1. Intake: `shared/qualifiedDocumentInputs.ts`

The upload whitelist stays a projection of the capability manifest. PR1 adds a separate list in
`shared/textSourceIntake.ts` that reuses the same filename rules and is not merged into the whitelist.

| Format | Extension | Declared MIME |
| --- | --- | --- |
| Markdown | `.md` | `text/markdown`, `text/x-markdown` |
| Text | `.txt` | `text/plain` |
| CSV | `.csv` | `text/csv` |
| JSON | `.json` | `application/json` |
| JSON Lines | `.jsonl` | `application/jsonl`, `application/x-ndjson`, `application/x-jsonlines` |

Browsers often report `.md` and `.jsonl` as empty, and Windows may report `.csv` as
`application/vnd.ms-excel`; the client picks the MIME from the extension, as the workspace picker
already does.

Going live means manifest rows, gated by a new `NATIVE_TEXT_INPUTS_LIVE = false`. It is **not**
`TEXT_INPUTS_LIVE`: that gate releases `text/plain`, `text/csv` and `text/html` through LibreOffice to
PDF. When the native route ships, `txt` and `csv` move to it and `TEXT_INPUTS_LIVE` must not add
second rows for the same MIME (`assertDistinctMimes` would refuse the manifest). `text/html` stays on
the PDF route.

`evidenceLocatorKinds` and `LocatorKind` are frozen USKC enums. `json_pointer` fits `json`;
`text_lines` and `table_rows` have no value. **Contract proposal:** add `text` and `delimited` to the
locator kinds in both repositories before any manifest row is written.

### 2. CDR: one of two outputs

| Source | Output |
| --- | --- |
| PDF, Office, image, HTML | `sanitized.pdf` (unchanged) |
| md, txt, csv, json, jsonl | `sanitized.utf8` and `text-manifest.json` |

Order, unchanged in its first three steps: signed request, input digest check, **ClamAV scan**, then
parse. The canonical form is the one `parseTextSource` implements:

- strict UTF-8; UTF-16 and legacy code pages (including CP949) are refused, not guessed;
- a UTF-8 BOM is removed; CRLF and lone CR become LF; only LF ends a line (not U+2028, not VT/FF);
- C0, DEL and C1 controls other than TAB and LF are refused (NUL also catches most binaries);
- no Unicode normalization and no trimming, so quotes match the source;
- JSON and every JSONL line must parse; CSV quoting must be closed;
- size bound 5 MiB (`MAX_TEXT_SOURCE_BYTES`), below the PDF ceiling, until measured.

`text-manifest.json` (`tavonel.sanitized_text.v1`): `format`, `sourceSha256`, `sourceByteLength`,
`sha256`, `byteLength`, `lineCount`, `recordCount`, `bomRemoved`, `newlinesNormalized`.

The CDR service is Python, so PR2 reimplements these rules there. A shared fixture file of
input bytes and expected manifest or refusal is run by both test suites, the same coupling
`capabilityInputs.generated.json` provides for MIME lists.

Keys: `immutable/<ws>/<ws>/<doc>/<version>/sanitized.utf8`, `<version>` from the canonical digest, with
`text-manifest.json` and the CDR receipt as siblings. PR2 has to visit every consumer of the
`sanitized.pdf` name: CDR worker `keys.ts`, `sanitize.ts`, `ocr.ts`, `text-layer-shadow.ts`;
`shared/completedReadReceipt.ts`; `nextjs/lib/{immutable-keys,r2-objects,r2-presign,ocr-progress,
ask-vision-*}.ts`; `app/api/documents/[id]/progress/route.ts`; migration `0049`. `bindSanitizationProof`
accepts `text/plain; charset=utf-8` only for a text proof. Segmentation, OCR dispatch, Jev page gates
and vision reading do not apply to a text artifact and must skip it explicitly.

### 3. `SourceAnchor` (`shared/sourceAnchor.ts`)

```ts
{ kind: "pdf_region",   pageIndex0, pageNumber1, bbox1000 | null }
{ kind: "text_lines",   lineStart, lineEnd, charStart?, charEnd?, headingPath? }
{ kind: "table_rows",   sheetOrFile, rowStart, rowEnd, headers? }
{ kind: "json_pointer", pointer, lineStart?, lineEnd? }
```

- Lines and rows are 1-based and inclusive.
- `charStart`/`charEnd` are code point offsets (Python `str` indexing, not JavaScript UTF-16 units):
  start in `lineStart`, exclusive end in `lineEnd`. Both or neither.
- Offsets refer to the artifact, never to `region.text`, which Core strips of surrounding whitespace.
- A CSV row is a record, not a physical line; the header record is row 1.
- A JSONL anchor carries the record's line in `lineStart`/`lineEnd`; its pointer is relative to it.
- A JSON object with duplicate keys parses but makes a pointer ambiguous. PR2 refuses it; PR1 does not.
- The PR1 validator checks shape. PR3 must also check the anchor against the manifest
  (`lineEnd <= lineCount`, `rowEnd <= recordCount`) and that the pointer resolves.

`pdf_region` is today's three fields. A record without `source_anchor` is read through
`pdfRegionFromLegacy`; no stored row is rewritten.

### 4. Core (in `ai-knowledge-compiler`)

```python
class ProductCoreRegion(ContractModel):
    page_index0: int | None = None
    page_number1: int | None = None
    bbox1000: BBox1000 | None = None
    anchor: SourceAnchor | None = None   # Field(discriminator="kind")
```

Validator: either both page fields (equal as today, `anchor` absent or `pdf_region` agreeing with
them), or a non-`pdf_region` anchor with no page fields and no box. On `ProductCoreDocument`, exactly
one of `ocr_object_key` (with `page_count`) or `text_manifest_object_key`. `PreviousUnit`, the evidence
read and `canonicalDocuments` take the same union. Core's native Office parsers are not part of this.

Unit identity: add `anchor` to hashed material only when it is not a `pdf_region`, so no existing
World digest changes. PR3 proves that with a golden recompile of a PDF-only corpus.

`extra="forbid"` fixes the order: **Core is released and deployed first**, then the Product sends
`anchor`. A text document sent to an older Core is refused with a validation error.

### 5. Database (additive only)

```sql
alter table public.foundation_retrieval_units add column source_anchor jsonb;
alter table public.foundation_compiled_claims add column source_anchor jsonb;
-- on both:
--   check (source_anchor is null
--          or (jsonb_typeof(source_anchor) = 'object'
--              and source_anchor->>'kind' in ('text_lines','table_rows','json_pointer')
--              and page_number1 is null and bbox1000 is null));
```

PDF evidence keeps its columns and leaves `source_anchor` null, so there is one source of truth per
row and no backfill. No column is dropped or retyped. `record_foundation_compiled_claim` gets a new
function name for the anchor argument (adding a defaulted parameter would create an ambiguous
PostgREST overload). `contentDigest` includes the anchor only when present, as validity dates do.

### 6. Next.js viewer, citations, MCP

- Types: `CollectionOcrRegion`, `RetrievalUnit`, context packet and citations carry an optional
  `anchor`; page and box become nullable **only** for native evidence. Each
  `pageNumber1: number` consumer is a compile error to resolve, not to cast.
- Viewer: a text evidence pane (line numbers, highlighted range, CSV table with header row, JSON
  path) beside the page-image viewer. Source text is rendered as escaped text; Markdown is not
  rendered to HTML. No page raster is requested.
- Citation labels: `p. 3` (unchanged), `lines 12-18 · Setup > Install`, `ledger.csv rows 4-9`,
  `/items/3/price (line 12)`.
- MCP: `metadata.anchors[]` is added; `pages` and `bboxes` stay and are empty for native evidence.
  The sealed result id gets `v: 3` carrying the anchor; `v1` and `v2` ids keep working. `trust` and
  the untrusted-content notice apply unchanged. `packages/tavonel-mcp` pins published bytes, so a
  bridge change is its own release. OpenAPI is updated in the same PR.
- World Package and download formats that list page and box must state the anchor before native
  Worlds can be exported.
- CSV cells beginning `= + - @` are data here; any spreadsheet export has to escape them.

## Rollout

| PR | Repo | Content | Gate to merge or enable |
| --- | --- | --- | --- |
| 1 | Product | Anchor types, validators, text parser, tests, this ADR | Unreferenced code; no behaviour change |
| 2 | Product | CDR text sanitizer, key and proof changes, shared fixtures | `TAVONEL_CDR_NATIVE_TEXT` off; image rebuilt and qualified by the founder |
| 3 | Core | Union parser, unit identity, evidence responses | PDF golden recompile identical; deployed before PR4 sends anchors |
| 4 | Product | Migration, compile wiring, viewer, citations, MCP | `NATIVE_TEXT_INPUTS_LIVE` off until a live fixture per format round-trips |

Rollback at any stage is turning the gate off; the added columns stay, unused.

A Product-only step landed between PR2 and the rows above: the billing helper, the CDR worker's
identity allowlist for `/v1/sanitize-text` (only with `TAVONEL_CDR_NATIVE_TEXT="1"`), and the intake
check for `.md`, `.txt`, `.csv` and `.json` behind `NATIVE_TEXT_INPUTS_LIVE = false`
(`shared/nativeTextInputs.ts`). `.jsonl` stays out of intake.

A second Product-only step wires the CDR worker: with its own `TAVONEL_CDR_NATIVE_TEXT="1"` it sends
the four MIME types to `/v1/sanitize-text`, stores `sanitized.utf8`, `text-manifest.json` and
`cdr-receipt.json`, and settles with `pages = textBillingPages(artifact)` and reason
`NATIVE_TEXT_SANITIZED`. The page count prices the read only for workspaces in
`TAVONEL_PAGE_METER_COHORT`; every other workspace pays the flat per-document charge, as for a PDF.
No manifest row exists, and nothing lists, compiles or displays a `sanitized.utf8`, so the gate must
stay off.

A third Product-only step adds the runtime half that needs no Core change, all behind
`NATIVE_TEXT_INPUTS_LIVE`: intake holds the four formats to 5 MiB; a `sanitized.utf8` with its
manifest and CDR receipt is listed as `nativeText` (never as `sanitizedKey`);
`/api/documents/[id]/source` serves it as `text/plain` after checking its digest, manifest and
receipt; and a compile that selects one is refused with `NATIVE_TEXT_COMPILE_UNSUPPORTED`. Still
missing from the PR 4 row: the migration, compile wiring, viewer, citations and MCP.

A fourth Product-only step (PR5) replaces that blanket refusal in the compile run. Each selected text
source is read, checked against its manifest and receipt, held to the intake rules
(`nextjs/lib/native-text-compile-input.ts`) and counted with `textBillingPages`. A defective one is
named in `COMPILE_DOCUMENT_DEFECTS`; a sound one is refused with
`NATIVE_TEXT_CORE_CONTRACT_UNAVAILABLE`, because Core `main` still requires an OCR object and a page
per region (PR 3 above has not shipped) and no page is invented for text. The durable job worker still
blocks a text source with `NATIVE_TEXT_COMPILE_UNSUPPORTED`, so the other documents of its job compile.

A fifth Product-only step follows Core PR 3, merged as `89449bd2` (ai-knowledge-compiler#215), and
moves `CORE_ENGINE_REF` there. `buildNativeTextCoreDocument`
(`nextjs/lib/native-text-compile-input.ts`) builds the native route of `compile_request.v2`:
`textManifestObjectKey`, `lineCount`, `recordCount` where the manifest has one, and regions located
by anchor only. It applies Core's range and identifier checks first. Nothing calls it, so the
refusals above are unchanged. Moving the pin deploys nothing, and which Core commit the deployment at
`FOUNDATION_CORE_V2_URL` runs has to be checked there.

A sixth Product-only step (s59) wires the PR 4 row as far as it can go without a new surface, all
behind `NATIVE_TEXT_INPUTS_LIVE` (still `false`):

- **Segmentation and anchor checks** (`nextjs/lib/native-text-segmentation.ts`). md and txt: line
  blocks with heading paths, and code point offsets inside a line longer than 2,000 characters. csv:
  one region per record, header as row 1, `sheetOrFile` = `<documentId>.csv`. json: the source range
  of a pointer (an object member includes its key), split into children above 720 characters.
  `buildNativeTextCoreDocument` refuses a region that does not quote its anchor
  (`REGION_TEXT_MISMATCH`).
- **Compile.** The compile run sends native texts beside read PDFs in one request; the durable job
  worker treats a listed text as ready; a revision compile accepts and sends `PreviousUnit`s with
  `sourceAnchor`. A global collection still refuses text (`NATIVE_TEXT_COMPILE_UNSUPPORTED`).
  `NATIVE_TEXT_CORE_CONTRACT_UNAVAILABLE` is gone: an older Core now answers the compile with its own
  validation refusal.
- **Response.** The projection refuses (`CORE_V2_PROJECTION_INVALID`) unless every unit of a text
  source has an anchor that quotes it and no page, every PDF unit has no anchor, and every chunk citing
  a text unit has no page or box and repeats the unit anchors in `evidenceRefs`. The artifact lists a
  text source as `sourceKind: "native_text"` with no `sanitizedKey`, `ocrJsonKey` or `pageCount`.
  The signed download passes, and its delivery copy prints `p?`.
- **Retrieval units** carry `sourceAnchor` and no page. A chunk that joins several regions gets the
  anchor covering them (a line or row range; for JSON the common pointer). The store names
  `source_anchor` only when a run holds a text unit.
- **Migration** `20270101090000_native_text_source_anchor.sql` (file only, **not applied**), with
  `record_foundation_compiled_claim_with_anchor`. No application code calls either claim function.

A seventh Product-only step (s61) wires the read side, with the gate still `false`:

- The retrieval store selects `source_anchor` (only while the gate is on), and the anchor travels through
  `ContextPacketItem` and both Ask citation shapes. `parseChunks` returns page and native chunks in file
  order. `buildWorldReadModel` accepts a chunk with no page only for a source the artifact declares as
  `native_text`. Page evidence is checked as before.
- Citation labels, `metadata.anchors[]` on MCP `fetch` (declared and emitted only with the gate on, as is
  the OpenAPI change), locator kinds `text` and `delimited`, and the manifest rows (`NATIVE_TEXT_ENTRIES`).
- Refused for native evidence rather than recorded with an invented page: a review decision, a label
  correction, and the MCP `get_source_span` tool.

Still missing before the gate may be turned on:
(Newer status and the blockers this list misses: `docs/NATIVE_TEXT_GO_LIVE.md`.)

- [ ] Apply migration `20270101090000`. It has only static tests: it has not run on a Postgres.
- [ ] Viewer text pane (the viewer shows the excerpt and its label, not the source text), and sealed MCP
      result id `v: 3` (a v2 id fetches the whole evidence).
- [ ] Review decisions for native evidence: the ledger requires a page and a box, so a native World's
      review reasons cannot be decided.
- [ ] The public `/world` style stage (`visual-world-model.ts`) draws page evidence only.
- [ ] `canonicalDocuments[].blocks[].sourceRefs` and the knowledge model's refs are not re-checked by
      the projection; only units and chunks, which are what Product indexes, are.
- [ ] Locator kinds `text` and `delimited` in the core repository.
- [ ] Update the MCP `tools/list` digest pins and the server card in the change that turns the gate on.
- [ ] One live fixture per format, compiled on the deployed Core. The response shape above is built
      from Core's source at `89449bd2`, not observed from a running Core.

Live rollout, in order. Each step is off again by reverting that step alone.

0. Deploy Core at `89449bd2` or later and confirm the deployed commit. Merging is not deploying, and
   an older Core refuses a text document.
1. Founder: build and qualify the CDR image, then deploy it with `TAVONEL_CDR_NATIVE_TEXT: "1"`
   (`quarantine-sidecar/cdr-cloudrun/service.yaml`, and the pin in `tests/test_text_source.py`).
2. Ship the PR 4 row above: migration, document listing, compile wiring, viewer, citations, MCP.
3. Add `"TAVONEL_CDR_NATIVE_TEXT": "1"` to `vars` in `foundation-cdr-worker/wrangler.jsonc` and deploy
   the worker. The CDR goes first: a worker ahead of it retries on 404 and then dead-letters.
4. Decide `TAVONEL_PAGE_METER_COHORT` (Vercel). Reservations hold the processing ceiling (200
   pages) for a text file, and a charge is capped at that hold, so text above 600,000 code points is
   under-billed until intake counts it.
5. Add the manifest rows (after the locator-kind enum change), then set
   `NATIVE_TEXT_INPUTS_LIVE = true` (`shared/nativeTextInputs.ts`, a code change and a site deploy).
6. Round-trip one live fixture per format and check its ledger row.

## Open decisions (founder)

1. Billing. **Decided:** 3,000 Unicode code points of the normalized artifact are one standard
   page, `Math.ceil(codePoints / 3000)`, minimum 1 (`shared/textBilling.ts`). The CDR worker meters
   with it behind its flag; no reservation calls it.
2. The locator kind additions to the frozen USKC enums.
3. Whether `.txt`/`.csv` should ship earlier through the existing PDF route (`TEXT_INPUTS_LIVE`) or
   wait for the native route.
4. Non-UTF-8 Korean files (CP949) are refused under this ADR. Accepting them needs an explicit,
   recorded transcoding step.

## Alternatives rejected

- **Allowlist only:** intake fails at confirmation or CDR, or the file is paid for and refused.
- **Text to PDF to OCR:** works for `txt`/`csv`, but cannot cite lines, rows or keys.
- **Fake pages for text (page 1, full box):** passes every validator and cites nothing.
- **Replacing page columns with JSON for PDF rows:** needs a backfill and changes digests.
