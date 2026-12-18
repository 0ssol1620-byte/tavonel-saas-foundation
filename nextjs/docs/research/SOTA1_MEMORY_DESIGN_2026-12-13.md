# SOTA 1 — memory benchmarks (LoCoMo / LongMemEval): audit and design

Date: 2026-12-13. Base: `origin/main` 9a0eddce. Branch: `feat/sota1-relative-date-20261213`.
Status: design + one pure slice (S0). Nothing here is wired into retrieval, no migration is applied, no
benchmark number below is a result of this branch.

Sources: `to_muse/processed/20261213_1655_sota_benchmark_upgrades.md` section 3,
`20261213_1658_sota_benchmarks_approved_go.md` (SOTA 1), and the LoCoMo forensics in commit `3707f53f`
(`fix/locomo-retrieval-20261213`, read-only reference).

Baseline to beat: LoCoMo 48.3% (cat1 33.9%, cat3 18.5%) on the 300-question production sample
(`tavonel-benchmarks/runs_20261213/eval_lo300.json`). 3707f53f's forensics: 45 of 85 wrong cat1/cat3 answers
were ranking misses (gold passage findable by term search, buried by full-question ranking).

## 0. Findings that change the plan

1. **Three of the five SOTA ingredients already exist; the gaps are narrower than the research note implies.**
   Lexical channel (Postgres FTS, `ts_rank_cd`), RRF fusion, and a hosted cross-encoder rerank
   (bge-reranker-base, Cloudflare; `reranker-adapter*.ts`, `retrieval-pipeline.ts:403-417`) are all in
   production code. Top-K is already small: 50 candidates in, `contextLimit` 10 out
   (`retrieval-pipeline.ts:146-147`).
2. **LoCoMo category numbering.** In `locomo10.json` the categories are 1 multi-hop (282 q), 2 temporal
   (321 q), 3 open-domain (96 q), 4 single-hop (841 q), 5 adversarial (446 q). Relative-date resolution
   (c) attacks **cat2 and LongMemEval `temporal-reasoning` (133 q) / `knowledge-update` (78 q)**, not
   cat1/cat3 directly. The 48.3% breakdown handed to us has no cat2 line; the measurement plan below adds it
   so the (c) slice is not judged on the wrong categories. Cat1/cat3 are served by (a) and (b).
3. **The benchmark corpus already flattens turns to lines, but the session date lives in one heading line.**
   `runs_20261213/prep.py:42-58` writes one text file per conversation:
   `## Session N — <date_time>` then one line per turn `D1:3 Speaker: text`. A turn's own unit therefore
   never contains its session date, so a relative expression inside a turn ("yesterday", "last Tuesday")
   cannot be resolved from the unit alone. This is the main reason (c) needs a provenance slice, not just a
   resolver.
4. **No relative-date implementation existed.** `grep` for weekday/yesterday/last-week logic over
   `nextjs/lib` found none; `GroundedChunk.temporalRefs` is only matched against years in the query
   (`grounded-ask.ts:317`). `valid_to` appears only in OAuth/grant code and tests.

## 1. (a) Exact-name/number channel + small Top-K cross-encoder rerank

### What exists
| Piece | File / symbol | State |
| --- | --- | --- |
| Lexical search | `lexical-search.ts` `buildLexicalSearchQuery`; RPC in `supabase/migrations/0023_retrieval_search_rpc.sql` | `ts_rank_cd(search_vector, to_tsquery('simple', tok1 \| tok2 …))` — OR query, cover-density rank. Not BM25. |
| Index | `0022_retrieval_lexical_search.sql` | `search_tokens text[]` (<= 5000) + generated `search_vector tsvector`, GIN index |
| Tokenizer | `lexical-tokens.ts` `tokens` / `expandedTokens` | regex `[\p{L}\p{N}]{2,}` — **drops 1-character tokens, so "3", "5", "7" and single-digit counts never reach the index or the query**; small stop list; a 9-group synonym table |
| Fusion | `rank-fusion.ts` `reciprocalRankFusion` (k=60 from `RetrievalProfile.fusion`) | genuine RRF; 3707f53f adds per-list weights |
| Rerank | `reranker-adapter.ts` `rerankWithFallback`; profiles in `retrieval-profile.ts:87-143` | cross-encoder already applied to the fused pool; degrades to fused order |
| Candidate / context limits | `retrieval-pipeline.ts:146-147` | 50 / 10 |

### Gap
- No exact-name/number precision channel: an OR query dilutes a proper noun or a number among many generic
  tokens; `ts_rank_cd` does not weight by IDF or document length. Numbers of one digit are unindexable.
- True BM25 (IDF + length normalisation) is not present. Supabase Postgres has no BM25 extension we can
  assume (ParadeDB `pg_search` is not available), so "BM25" must be either approximated in SQL or computed
  in the app over the candidate set.
- The reranker sees the fused top-50 but the pipeline cannot tell it which candidates matched an exact
  entity/number; and 3707f53f's facet lists enter RRF at half weight — an exact channel would be a fourth
  list, not a replacement.

### Proposed scope (safe slices)
- **A1 (pure, no DB, no wiring):** `exact-terms.ts` — extract from a question the quoted strings,
  capitalised multi-word names and numeric tokens (including 1-digit numbers and years) and emit a phrase /
  AND `tsquery` plan. Unit tests only. Does not touch `lexical-tokens.ts` behaviour for the existing path.
- **A2 (DB, migration needed, not applied):** one new RPC `foundation_retrieval_exact_search` (security
  definer, empty search_path, service_role only — same posture as 0023) that runs `phraseto_tsquery` /
  `plainto_tsquery` for the A1 plan and ranks with `ts_rank_cd(..., 32 | 4)` normalisation flags. Needs the
  indexed token form to keep 1-char numerics: either relax `{2,}` for digits-only tokens in a **new**
  `exact_tokens` column (preferred: leaves existing `search_tokens` and every recorded content digest
  untouched) or a recompile. This is a retrieval-profile change (profile digest covers lexical config), so
  it ships as a new profile id behind the existing profile-identity gate.
- **A3 (wiring, after 3707f53f merges):** add `exact` as a fourth `FusionInput` list at weight 1 in
  `retrieval-pipeline.ts`; reserve at most 1–2 context slots for exact-term winners via
  `context-selection.ts`. Diagnostics: `exactRank` per unit beside `lexicalRank`.
- **A4 (optional, only if A3 shows ranking still the bottleneck):** app-side BM25 over the 50-candidate pool
  using corpus stats (document frequency per token) stored with the compile run; a pure scorer plus a
  stats table migration. Rerank stays the arbiter; BM25 is only another RRF list.
- Rerank itself: **no new work** beyond keeping `topK=contextLimit` and logging rerank receipts; the research
  note's "small Top-K" is already the production shape.

### Risks
- Exact channel false positives on common capitalised words (sentence starters, months/weekdays — see
  `NOT_A_NAME` in 3707f53f `query-expansion.ts`; reuse that list rather than re-deriving it).
- Index growth from `exact_tokens`: bound it like `search_tokens` (check constraint on cardinality).

## 2. (b) Turn-level chunking with provenance

### What exists
- `RetrievalUnit` (`retrieval-units.ts:11-27`): one `section` unit per OCR region, plus claim/entity units
  per (claim|entity, region). Provenance carried: `documentId`, `documentVersionKey`, `pageNumber1`,
  `bbox1000`, `evidenceIds`, `claimIds`, `entityIds`, `authority`. Table `foundation_retrieval_units` has
  the same columns and a `unit_type` check that **already allows `'event'`**.
- `retrieval-compile.ts` / `retrieval-store.ts` build and persist units; `compileSectionViewUnits` documents
  that true hierarchical structure is a "v1 approximation".
- A conversation `.txt` becomes one region per paragraph/line, so a LoCoMo turn is probably already close to
  one section unit. **Unverified**: confirm by compiling `conv00.txt` in a scratch workspace and counting
  units per `D<session>:<turn>` line before designing anything (task B0 below).

### Gap
- No conversation-aware identity: no `session_id`, `session_date`, `turn_id` (`D1:3`), `speaker` on a unit.
  The heading line carrying the date is a separate unit from the turns beneath it (finding 3).
- No neighbour expansion: a turn is often only answerable with the previous/next turn.

### Proposed scope
- **B0 (measurement, no code):** compile one LoCoMo conversation, report units-per-turn and whether the
  `Session N — date` heading is retrievable together with its turns. Decides whether B1 is needed at all.
- **B1 (pure):** `conversation-turns.ts` — parse the transcript shape `## Session N — <date>` / `<dia_id>
  Speaker: text` into `{ sessionId, sessionDate (ISO), turnId, speaker, text, ordinal }`. Fail closed on a
  malformed date. Unit tests with real LoCoMo-shaped lines (EN and KO).
- **B2 (units + migration, not applied):** carry `session_date`, `turn_id`, `speaker`, `ordinal` as nullable
  unit metadata. Preferred storage: one nullable `provenance jsonb` column (check: object, bounded size) so a
  second conversational dataset (LongMemEval session ids) needs no further migration. `contentDigest` must
  fold the metadata in, otherwise recompiles cannot be verified byte-for-byte (the file's own invariant).
- **B3 (wiring):** when a turn unit is selected, optionally add its +/-1 neighbours (same session) inside the
  existing context limit, preferring the neighbour with higher term coverage. Reuses 3707f53f's near-duplicate
  deferral so neighbours do not crowd out reserved facet slots.
- **B4:** surface `turnId`/`sessionDate` in the answer's citations so provenance is user-visible.

### Risks
- Changing unit text or digest invalidates recorded compiles; keep text unchanged and add provenance as new
  fields; ship under a new profile id.
- LongMemEval haystack sessions are separate documents per session, LoCoMo is one file per conversation: B1
  must handle both, so its parser takes a "format" argument rather than guessing.

## 3. (c) Code-based relative dates and bitemporal validity

### What exists
- **Nothing relative-date** before this slice (finding 4).
- `world-temporal-view.ts`: only manifest-version and source-revision axes; the file states per-object dates
  are not recorded. `world-read-model.ts` `firstSeen` is `notYet(...)` in compiled artifacts.
- API surface already accepts `known_at`, `valid_at`, `as_of` (`world-activation-history.ts:46 parseTemporal`;
  `app/api/v1/world/[id]/[lens]/route.ts`, `app/api/collections/[id]/search/route.ts`) and **answers
  `valid_at` with 422 `VALID_TIME_NOT_RECORDED`** (`api-error-codes.ts:75`).
- `retrieval-pipeline.ts:518` returns `heldConflicts: []` with the note that bitemporal claims do not exist.

### Implemented in this branch (S0, pure, unwired)
- `nextjs/lib/relative-date.ts` — `resolveRelativeDate(expr, anchor)` (null unless the whole input is one
  unambiguous expression), `resolveRelativeDates(text, anchor)` (every expression in a sentence),
  `extractAbsoluteDates(text)`, `textMentionsDateInRange(text, range)`. Output is a half-open
  `[start, endExclusive)` day range with granularity and the matched substring. EN + KO. Semantics and the
  fail-closed list are fixed in the file header; the important ones:
  - `last <weekday>` = most recent such weekday strictly before the anchor; `<weekday> last week`
    (`지난주 화요일`) = that weekday of the previous Mon–Sun week. Both exist because they differ whenever the
    anchor falls after the weekday.
  - Rejected (no range, not a guess): bare `this Tuesday` / `이번 화요일`, `in the last week`, `the last week of
    March`, `in 3 days`, `3 days later`, `half a year ago`, `1.5 weeks ago`, `a few days ago`, `지난주말`,
    `오늘날`, `어제오늘`, `내일모레`, `엊그제`, `5월 3일 전`, counts over 1000, years outside 1000–9000.
  - A malformed anchor throws; it never defaults to today.
- `nextjs/lib/temporal-validity.ts` — `isValidAt`, `overlapsDateRange`, `closeValidity`, `filterValidAt`
  over half-open `[validFrom, validTo)` intervals, so an as-of query and a resolved relative-date range
  compose without off-by-one translation. A closed interval is never re-closed or edited; a correction is a
  new interval.
- Both are registered in `scripts/repair-scope.mjs` under `ask-verbatim-windows` (one minimal edit; see
  merge notes).

### Gap and next slices
- **C1 (wiring, after 3707f53f merges) — exact wiring point.**
  1. Query side: `query-expansion.ts` (new in 3707f53f) `expandQuery` already derives facets from the
     question. Add a `dateRanges: DateRange[]` field produced by
     `resolveRelativeDates(question, anchorDate)`, where `anchorDate` is the question date: LongMemEval
     provides it per question; for LoCoMo the question has none, so the anchor is the session date of the
     candidate (see C2) and the query side only uses absolute dates and period words.
  2. Candidate side: in `context-selection.ts` `selectContextUnits`, treat
     `textMentionsDateInRange(candidate.text, range)` as a reserved-slot criterion beside the facet
     winners, and add a fusion list `date` (units that mention a date in range, ranked by lexical rank) at
     weight 0.5 in `retrieval-pipeline.ts` where the facet lists (`facetPromises`) are built. Diagnostics: `matchedDateExpression`.
  3. Fail closed: no resolved range → the code path adds no list and no slot, i.e. today's behaviour.
- **C2 (index-time anchoring, needs B1/B2):** resolve each turn's relative expressions against its own
  `sessionDate` at compile time and store the absolute range(s) as `resolved_dates` (provenance jsonb), so a
  question asking "when did X happen?" can match the *resolved* date even though the turn says "yesterday".
  Recompile required; new profile id.
- **C3 (bitemporal storage, migration needed, not applied):** add nullable `valid_from date`, `valid_to date`
  (check `valid_to > valid_from`) to `foundation_retrieval_units` (claim-type units first), recorded time stays
  `created_at`. Knowledge-update handling: when a newer claim contradicts an older one for the same
  (subject, predicate), close the older with `closeValidity`. Detection of "same subject+predicate" is the
  hard, model-adjacent part and is **out of scope until Pungsol/Duo decide the policy** (open decision 4).
  Lifting the 422 on `valid_at` additionally needs an API contract change and docs-parity updates
  (`retrieval-docs-parity.test.ts`, `docs-content.ts`, OpenAPI).
- **C4:** as-of filter `filterValidAt` at retrieval for `valid_at` questions; `heldConflicts` populated from
  overlapping open intervals. Deletion-tombstone worlds are not touched by any slice here.

## 4. Merge order (after `fix/locomo-retrieval-20261213`, commit 3707f53f)

3707f53f touches: `ask-evidence-window.ts`, `context-selection.ts` (new), `query-expansion.ts` (new),
`rank-fusion.ts`, `retrieval-pipeline.ts`, `scripts/repair-scope.mjs`.

| Order | Slice | Files | Conflict with 3707f53f |
| --- | --- | --- | --- |
| 0 | S0 (this branch) | new `relative-date{,.test}.ts`, `temporal-validity{,.test}.ts`, this doc; one-line-pair edit in `repair-scope.mjs` | **Textual conflict only in `repair-scope.mjs`**: both branches rewrite the same two single-line arrays (`paths:` / `unitFiles:`) of the `ask-verbatim-windows` entry. Resolve by taking the union of both arrays, sorted. No semantic conflict. Merge 3707f53f first, then rebase this branch and re-run the repair-scope suite. |
| 1 | B0 measurement | none | none |
| 2 | A1, B1 (pure modules) | new files only | none (new files); register in `repair-scope.mjs` after S0 to avoid a third conflict |
| 3 | C1 wiring | `query-expansion.ts`, `context-selection.ts`, `retrieval-pipeline.ts` | edits files 3707f53f created/changed — only after it is merged |
| 4 | A2/A3, B2/B3, C2 | migrations + wiring | new profile id; needs a production recompile |
| 5 | C3/C4 | migration + policy decision | needs open decision 4 |

Migrations (numbering follows the repo's current `YYYYMMDDHHMMSS_` scheme; none created here): `exact_tokens` +
`foundation_retrieval_exact_search` RPC (A2); `provenance jsonb` (B2); `valid_from`/`valid_to` (C3). Each needs
pgTAP coverage in `supabase/tests/` like `foundation_retrieval_search_rpc.sql`, and a disposable-database
rehearsal before registration (repair-scope's "unregistered draft" convention).

## 5. Test plan

- S0 (done): `relative-date.test.ts` — weekday math for every anchor weekday, Sunday-anchor week edge, year
  and month boundaries, leap day / non-leap Feb / 365-day offsets across a leap year, KO weekday/period/
  counted/native-day-word forms, 31 fail-closed phrases, year-bound guards, purity. `temporal-validity.test.ts`
  — half-open edges, unbounded sides, re-close refusal, as-of filter after a knowledge update.
- A1/B1: table-driven extraction tests on LoCoMo- and LongMemEval-shaped lines (real turn text from the
  corpus, EN and KO), plus property tests (extraction is idempotent; never emits a token containing tsquery
  syntax — mirrors `lexical-search.ts` `SAFE_TOKEN`).
- A2/B2/C3: pgTAP for each RPC/column (tenant isolation, `valid_to > valid_from`, bounded sizes), and the
  existing `retrieval-lexical-search-migration.test.ts` / `retrieval-search-rpc-migration.test.ts` pattern
  for the TS-side SQL agreement tests.
- C1: pipeline tests with a stub reranker asserting (i) no resolved range → identical output to before,
  (ii) a range reserves a slot for a date-matching unit, (iii) diagnostics record the matched expression.
- Regression guard: `retrieval-pipeline.test.ts`, `rank-fusion.test.ts`, `retrieval-pipeline-korean-smoke.test.ts`
  must pass unchanged for every slice that is not explicitly changing ranking.

## 6. Measurement plan (vs the 48.3% baseline)

Same harness as the baseline (`eval_lo300.json`, 300 q, balanced 30 per conversation across categories) so
numbers are comparable; add the full LoCoMo 1986-q run once per slice that changes ranking.

| Run | Slice | Primary categories | Report |
| --- | --- | --- | --- |
| R0 | baseline + 3707f53f | cat1, cat3 | per-category accuracy incl. **cat2** (missing from the handed-over breakdown), `rankingMiss` count from the forensics script |
| R1 | + A (exact channel) | cat1, cat3, cat4 | delta per category; exact-channel hit rate; precision of reserved exact slots |
| R2 | + B (turn provenance + neighbours) | cat1, cat3 | delta; share of gold turns retrieved with neighbour vs without |
| R3 | + C1/C2 (dates) | **cat2**, LongMemEval `temporal-reasoning` | delta; share of temporal questions where a date range resolved (coverage) and, where resolved, accuracy |
| R4 | + C3 (valid_to) | LongMemEval `knowledge-update` | delta; stale-fact answer rate before/after |
| R5 | all | all five benchmarks | final table |

Each run records, per category: accuracy, abstention rate, **context tokens per question** (sum of the
returned units' tokens — the context limit stays 10, so a token regression means unit text grew) and
**end-to-end tokens per correct answer**; plus reranker latency/receipts. Efficiency target: no slice may
raise mean context tokens per question by more than ~10% without a matching accuracy gain; B3 neighbours must
fit inside the existing limit rather than extend it (3707f53f showed widening to 25 lost precision).
Report accuracy as `correct/total` with the 95% interval — at n=300 the per-category intervals are wide
(cat3 has 96 total questions), so a category delta below ~8 points on the sample is not evidence.
No expected gain is claimed here; the research note's figures (+8 points BM25, hybrid 89–94%) come from other
systems and corpora.

## 7. Decisions for Pungsol / Duo

Decided 2026-12-13 (Pungsol, `20261213_1736`) unless marked open. "Pinned" = covered by a named test in
`relative-date.test.ts` ("decided defaults (2026-12-13)"); the defaults were read against `relative-date.ts` and
already matched, so no code change was needed.

1. **DECIDED 2026-12-13 - Week convention: ISO Monday-start** calendar weeks (`mondayOfWeek`). Sunday-start would
   be a one-line change but must be global; not taken. Pinned: `last week` / `this week` / `<weekday> last week`
   for a Sunday anchor stay in the Mon-Sun week that ends on it.
2. **DECIDED 2026-12-13 - `last <weekday>` = most recent past occurrence**, strictly before the anchor (1-7 days
   back, never the anchor day). `<weekday> last week` stays the separate, explicit "that weekday of the previous
   Mon-Sun week" form.
3. **DECIDED 2026-12-13 - `N weeks ago` = 7-day window centred on anchor - 7N** (`[centre-3d, centre+4d)`), not the
   calendar week containing it.
4. **OPEN - Knowledge-update policy for C3:** who decides two claims are the same (subject, predicate) - rule-based
   keys, or a model-assisted step (which would need a Model Arena decision)? Until decided, `valid_to` is
   storage-only.
5. **DECIDED 2026-12-13 - Corpus dates are unit provenance (B2), not a benchmark-harness text transform.** Session
   dates are carried as unit metadata (`provenance`), never injected into the corpus text, so existing numbers stay
   comparable and the product path is the one measured. B1 (`conversation-turns.ts`) is the parser half.
6. **DECIDED 2026-12-13 - New retrieval profile id for A2/B2/C2: approved.** The next hosted id after
   `bge-m3-cloudflare-v1` is `bge-m3-cloudflare-v2`, reserved as a constant in `retrieval-profile.ts`
   (`RESERVED_HOSTED_PROFILE_ID_V2`): not wired, not the default, and no builder until the recipe change
   (`exact_tokens` / provenance) exists - an identical-recipe builder would produce a misleading digest. Adopting it
   forces a recompile of benchmark worlds.
