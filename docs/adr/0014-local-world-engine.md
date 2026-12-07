# ADR-0014 — The local World engine (`local-v0`): what would ship, under which licences, what the product may say

- **Status:** PROPOSED, 2026-12-07 (WO-CN-13). Not adopted until the lead records it in the ledger. It decides what
  CN-14 may start from; it clears nothing. **Nothing here is cleared for production, redistribution or freedom to
  operate.** Legal wording (section 8 and the EULA draft) is a draft for the lead's delegated reading, not legal
  review, and no counsel was consulted.
- **Number:** 0014. `0013-connect-world-lifecycle.md` is on `main`; `0010` and `0012` are held by drafts on
  `codex/v34-b-00` and `codex/v34-life-1` (checked with `git ls-tree` over every local and remote branch on
  2026-12-07; no branch holds 0014).
- **Builds on:** ADR-0013 decision D3 (a narrow `local-v0` engine, `LOCAL_UNVERIFIED`, binary under a EULA, an
  intake-register row per dependency, Core called and never modified). This ADR does not reopen D3; it answers the
  questions D3 left to CN-13.
- **Evidence:** `receipts/WO-CN-13/` outside the repository (`D:/CodexProjects/v34-lanes/receipts/WO-CN-13/`):
  `module-inventory.json` (every Core file with sha256 and disposition), `licence-inventory.json` plus
  `licence-snapshots/<sha256>.txt` (licence texts read out of the exact wheels Core's `uv.lock` pins),
  `NOTES.md`, `EULA-EXPORT-DRAFT.md`, `SHA256SUMS.txt`.
- **Core commit read:** `dc264eca35b197d46ae125e4d015e3bdf25207ad` (`origin/main` of the Core repository,
  2026-12-07). Read by `git archive` and `ast.parse`; **no Core code was executed and nothing was installed.**
  Register rows are on Core branch `codex/core-cn13-20261207`.

## Context

D3 says "narrow local engine, Core called not modified". Reading Core shows that "called, not modified" is harder
than it sounds, because the packages that would do the work import each other eagerly. Seven facts decide what can
ship (each is static: it comes from `module-inventory.json`, not from running anything).

| # | Fact | Consequence |
|---|---|---|
| F1 | `akc_native_parsers` (10 files) does `from akc_cir import ...` in eight files. `akc_cir/__init__.py` loads 38 of the package's 39 modules at import time (all but `identity_ledger`; closure of module-level imports, read statically). | The parsers cannot be shipped without all of `akc_cir`. That includes the eight modules Protected Core names (`inspection`, `recovery_policy`, `reconciler`, `identity`, `semantic_diff`, `dependency`, `recompilation`, `world_state`). They are present in the artifact and unchanged; `local-v0` has no reason to call them. |
| F2 | `akc_native_parsers/security.py` does `from akc_security import ...`. `akc_security/__init__.py` imports `pdf_secrets` (top-level `cryptography` and `redis`) and `preview_redaction` (top-level Pillow). | A text-only local engine would carry `cryptography`, `redis` and Pillow (and their transitive wheels) only because of an import chain, unless Core changes. `claim_broker.py` and `tenant_context.py` (SQLAlchemy) are not imported by `__init__` and can be left out without editing any file. |
| F3 | `akc_compiler_runtime/__init__.py` imports `pipeline` and `store`; `pipeline.py` imports `akc_cir.dependency`, `.recompilation`, `.semantic_diff`, `.world_state`. Its output is a world-state store, not World Package v1. | Not a candidate. Importing even its small `extraction.py` loads the pipeline. |
| F4 | `akc_local_mcp` needs the `mcp` SDK and `pydantic_settings`; its `trace_impact` tool walks dependency edges. `akc_desktop_app` and `akc_desktop_watcher` wrap a Windows folder watcher the Bridge replaces. | Not shipped. Surface L is `bridge/serve.py` (CN-11, stdlib). |
| F5 | The parsers accept `docx pptx xlsx html htm srt vtt` and PDF (`pypdf` text layer). **There is no parser for `.md`, `.txt` or `.csv`, none for HWP, and no OCR anywhere in these packages** (search for `ocr`, `rapidocr`, `tesseract` finds nothing). | DESIGN 9.1 and `LOCAL_ENGINE_CAPABILITY.nativeTextMimes` (`lib/connect/route-table.ts`) already list `text/plain`, `text/csv`, `text/markdown` as local routes, and say "the engine ships with WO-CN-13". It does not: CN-13 is documents only, and those three formats need new parser code in CN-14. Until then the route table is ahead of the code (section 7). |
| F6 | An image-only PDF yields no text through `pypdf`; images are registered, not read. | `local-v0` must name such pages as skipped, never emit empty text as if it were a reading. |
| F7 | The hostile-parser design (THREAT T-22) says "child process with rlimits". Python's `resource` module does not exist on Windows (`ModuleNotFoundError: No module named 'resource'` on this PC, `py -3.13`). | CN-14 needs another bound on Windows (Job Objects or equivalent) and must say what it measured. Not a CN-13 decision. |

## Decision (proposed)

### 1. The ship set

`local-v0` is a new Core package `packages/local-world` (L-8, section 6) that **imports, unchanged**:

| Core package | Files shipped | Why |
|---|---|---|
| `akc_native_parsers` | 10 of 10 | the parsers (F5). It has no `pyproject.toml` today; packaging is CN-14's. |
| `akc_cir` | 39 of 39 | F1: the whole package or nothing, because `__init__` is eager (`identity_ledger.py` is the one file it does not load; it ships with the package rather than editing the tree). |
| `akc_security` | 9 of 11 (not `claim_broker.py`, `tenant_context.py`) | F2: the parsers import it. |

Every shipped file is pinned by sha256 in `module-inventory.json`; the release gate for CN-14 is that the shipped
bytes equal those hashes (a mismatch is "source or evidence hash mismatch" in CLAUDE.md's stop-the-line list).
`packages/local-world` is **new code** (parsers for `md/txt/csv`, deterministic rule-based extraction, the World
Package v1 writer, `compiler.mode=local-v0`, `trust=LOCAL_UNVERIFIED`, `ocr=none`).

Not shipped, with the reason: `akc_compiler_runtime` (F3), `akc_local_mcp` (F4), `akc_desktop_app`,
`akc_desktop_watcher` (F4), and everything else in Core (router, retrieval, health-scan, source-adapters,
domain-packs, exporters, product-core, parallel-runtime, quality, telemetry, absorption, contracts).

### 2. Protected Core is imported unchanged

No file under `akc_cir` or `akc_security` is edited, copied, forked, stripped or re-exported by `local-world`.
`akc_cir.identity` may be used for identifiers if CN-14 needs it; `local-world` does not call `recompilation`,
`dependency`, `world_state` or `semantic_diff`, and CN-14 adds an import-graph test that fails if it does. The
engine makes no claim about any Protected Core behaviour: it does not say it resolves identities, tracks
changes or recompiles.

### 3. The FTO position is a risk the lead takes, in words, not a clearance

Three of the shipped `akc_cir` modules (`recompilation`, `dependency`, `world_state`) are in areas the intake
register names under RED entries (`touches:` on `tech_palantir_universal_data_pipeline` and
`tech_palantir_propagated_deletion`; both stay `DESIGN_AROUND`). Shipping them in a customer-installed binary is
distribution of that code even if `local-v0` never runs it. Founder answer FTO-1 (2026-11-18, recorded on Core
branch `codex/v34-fto1-founder`, not yet on `main`) removes the wait for outside counsel and leaves the register
unchanged: "an engineering conformance check ... before each ... opens to customers (FTO-1A) ... is an
engineering check, not a legal opinion". So:

- The lead decides which of three placements stands (options A/B/C in section 4).
- Whichever stands, FTO-1A (engineering conformance of the shipped shape against each RED entry's `avoid` text)
  is a precondition for CN-14 reaching a customer. It is not done by this lane.
- No copy anywhere says "cleared", "legally reviewed", "free to operate" or "independent invention".
- An open-source licence is copyright permission from that contributor. It is not patent freedom to operate.

### 4. Open placement decision for the lead (F1, F2)

| Option | What it is | Cost | Honest limit |
|---|---|---|---|
| **A (recommended for the first build)** | Ship `akc_cir` (39), `akc_security` (9 of 11) and `akc_native_parsers` unchanged, with `cryptography`, `redis`, Pillow and their wheels. | Larger binary; three libraries the engine never uses; more licences to carry (section 5). | Zero Core edits, so no Protected Core ladder. Carries the F3-adjacent modules (section 3). |
| B | First make `akc_security/__init__` and `akc_cir/__init__` lazy in Core, through the replacement ladder (compatibility contract, shadow, benchmark, canary, rollout). | Core change and its no-regression benchmark; it blocks CN-14 until done. | The right fix if the lead wants the binary free of unused crypto and of the three register-named modules. Not a CN-13 deliverable. |
| C | Build a stripped copy of the packages at packaging time (an edited tree). | Cheap. | **Rejected:** that is an edit of Protected Core by another name, and the shipped bytes would no longer equal the hashes. |

### 5. The four licence axes, stated separately

Code, model weights, dataset and hosted-API terms are four separate licences; reading one clears none of the others.

| Axis | `local-v0` | What was read | What is NOT cleared |
|---|---|---|---|
| **Code (Core)** | `LICENSE` of the Core repository: "All rights reserved ... proprietary unless a file or third-party notice explicitly states otherwise". | Core `LICENSE` at the commit above. | Nothing external is needed for first-party code; the EULA (section 8) is what a customer receives. |
| **Code (third-party wheels)** | 20 wheels, 20,023,573 bytes (sum of `uv.lock` sizes of the wheels read; Windows CPython 3.13 or pure-Python). Licences from wheel metadata and the licence file inside the wheel: MIT (pydantic, pydantic-core, annotated-types, typing-inspection, python-docx, python-pptx, openpyxl, et-xmlfile, beautifulsoup4, soupsieve, redis), BSD-3-Clause (pypdf, lxml, pycparser), BSD-2-Clause (XlsxWriter), PSF-2.0 / PSFL (typing-extensions, defusedxml), MIT-CMU (Pillow), MIT-0 (cffi), Apache-2.0 OR BSD-3-Clause (cryptography). Each wheel's sha256 equals the `uv.lock` hash. | The licence files, not a summary of them. | No NOTICE file and no SBOM exist for the shipped set. Bundled native code inside wheels carries its own notices that were listed, not judged: Pillow's licence file aggregates brotli, FreeType, HarfBuzz, lcms2, libavif, libjpeg-turbo, libpng, libwebp, OpenJPEG, libtiff, xz and zlib-ng (FreeType's text offers FTL or GPLv2; the GPL text is in the file); lxml's file says a GPL `test.py` is believed to fall under the "aggregation" clause (it is a test runner, not part of the shipped modules; unverified that the wheel omits it); `cryptography` and `pydantic-core` are compiled wheels (native and Rust code) whose bundled-component notices were **not read**. |
| **Weights** | None. `local-v0` runs no model. `compiler.ocr` is `none`. | n/a | If CN-15 ever adds a local OCR engine, its weights are a new row with their own licence (RapidOCR's Apache-2.0 code licence does not clear its weights; see `tool_rapidocr_3_9_2`). |
| **Dataset** | None shipped or used by the engine. | n/a | A test corpus for CN-14's comparison must be public documents under their own rights rows (CN-14 acceptance). |
| **Hosted API** | None. The engine makes no network call (THREAT T-22; CN-11's socket-guard pattern). | n/a | Any cloud route is the cloud product, with its own terms, not `local-v0`. |

Also **not read and therefore not claimed**: the CPython runtime licence and any bundled VC runtime; the
packaging tool's licence (a frozen-binary builder such as PyInstaller carries its own terms and an exception
clause; which tool, if any, is CN-14's choice and needs its own row first); the licences of the Debian/Windows
system libraries a build may add.

### 6. L-8 (for the lead to confirm)

CN-14 is allowed as a **new package** in Core, `packages/local-world`, on its **own Core branch**, with
**independent review** (a separate agent with no implementation context), no edit to Protected Core. Two points
for the lead to settle when confirming: (a) `receipts/WO-MCP-3/PLAN.md` L-8 says the branch is cut "off `core-int`";
this lane cut its register branch off `origin/main` as the brief said, so the lead names the base CN-14 uses;
(b) this is not MCP work, so "Core is read-only for MCP" does not apply, but the Core CLAUDE.md rule that the
session that implements does not approve its own result does.

### 7. What "local OCR: not available in this version" says until CN-15 has a receipt

- Fact stated: this version of the local engine does not read scanned or image-only pages. `compiler.ocr = none` in
  every package it writes. It does not read handwriting, photographs or image-only PDFs.
- Plan wording (draft; a consent or plan screen follows the existing fixed-sentence rule in ADR-0013 decision 3
  and the Korean wording needs a native reader): `Text recognition is not part of this version of the local
  builder. Pages that are pictures of text are listed as not read here, with the reason. You can choose the
  TAVONEL cloud route for those files; nothing changes until you do.`
- Skip reason: a named code (proposed `local_ocr_unavailable`), per file and per page, never silent. The cloud route is
  offered as a choice, never described as better, and the customer is never blocked from the route they started on.
- No accuracy, speed or "works on scans" statement of any kind until CN-15 records a receipt with its denominator.
  A measured band after that is quoted from the receipt and nothing more.
- Consequence for code already on `main`: `LOCAL_ENGINE_CAPABILITY.nativeTextMimes` lists `text/plain`, `text/csv`,
  `text/markdown` and its `source` string says the engine "ships with WO-CN-13". Both are wrong today (F5). This lane
  does not edit them (they are another lane's files); the lead should have the next owner change the list to what the
  Bridge's installed engine reports, which is what the field's own `engine_not_installed` state is for.

### 8. What the product may and may not say

May say (each only when true of the shipped build): "builds a World on this computer from files that contain
text"; "the World is labelled `LOCAL_UNVERIFIED`"; "no text recognition in this version"; the list of file types the
installed engine reports; what was skipped and why.
May not say: parity, equivalence or "the same as" the TAVONEL compiler; "verified", "trusted", "accurate",
"calibrated"; any score, speed or accuracy figure; "secure", "sandboxed" or "safe" about parsing (a bound is a
design, not a result, until CN-14 measures it); OCR, scans, handwriting or HWP; anything about what the customer's
AI app does with the content; "legally reviewed", "cleared", "free to operate".

### 9. EULA and export-control note

`receipts/WO-CN-13/EULA-EXPORT-DRAFT.md` is a draft outline for the lead's delegated reading: licence grant and
limits, third-party notices, no warranty, output ownership, no telemetry unless a later ADR adds it, and an
export-control note. The note flags that if `cryptography` ships (option A), the build contains encryption
functionality and its classification and any filing are **undetermined and UNVERIFIED**; it does not conclude. It
does not mention Korean law beyond saying the question is open.

## Preconditions for CN-14 (what it must have before it starts)

1. The lead's ledger row adopting this ADR, naming option A or B, and confirming L-8 including the Core base branch.
2. Register rows merged on Core (this lane's branch), and FTO-1A scheduled before any customer build.
3. A decision on the Windows hostile-parser bound (F7) and on which packaging tool (own register row first).
4. Parsers for `md/txt/csv` written as new code in `local-world` (F5), each with a failure-path test.
5. The shipped-bytes equals-hashes check, and a copy test that fails on any string in section 8's "may not say".

## Consequences

- CN-14 stays BLOCKED until item 1 above. CN-15 (local CPU OCR spike) may start from this ADR and must add its own
  four-axis rows; its absence is what section 7 says.
- Nothing is published. F-9 stays on hold; no patent, paper or marketing text comes out of this lane.
- Rollback: delete the ADR and the register branch; nothing was deployed, built or installed.

## Not claimed

No number here is calibrated. Every count and hash comes from `module-inventory.json` and
`licence-inventory.json` and is static-analysis or file-read evidence, not a run. "Static" means: the import chain
in F1 and F2 was read from top-level statements; it was not confirmed by importing the packages. Nothing in this ADR
is legal review, a clearance, a security test result, or a statement about patent freedom to operate.
