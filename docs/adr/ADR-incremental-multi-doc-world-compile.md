# ADR — Incremental, multi-document World compile and retrieval index (50–100+ documents)

- **Status:** proposed, 2026-12-29. PR1 ships two pure modules and this record. No limit, route,
  schema or runtime behaviour changes. No phase below is built, measured or released.
- **Base read:** `main` at `58e122bb2`. Every `path:line` is at that head.
- **Relation to earlier records:** extends [ADR-0003](0003-core-execution-budget-and-async-dispatch.md)
  (execution budget) and [ADR-0011](0011-world-above-one-part.md) (World above one part). It does not
  replace ADR-0011's recommendation; it adds the retrieval-index half, which ADR-0011 did not cover.
- **Labels:** *read* = read in code at this head; *reported* = a live observation supplied with the
  work order and not re-run here; *recorded* = measured by an earlier record; *arithmetic* = computed
  from the figures shown.

## 0. Decision

1. The retrieval index build becomes a resumable, batched build over one compile run. This is the
   first thing to do: it is the bottleneck closest to failing, and it needs no Core change.
2. A World above 12 documents stays one compile within a region-and-byte budget (ADR-0011 §4 C,
   the existing global-collection path). The document count is not raised on any route.
3. Past one Core request or output budget, the route is `corpus_reduce` behind ADR-008's gate
   (ADR-0011 §4 B). **50–100 dense documents (10-K class) in one World is not reachable without that
   Core work.** A queue alone does not get there.
4. Documents carry an explicit issuer, fiscal period and role. Unknown stays unknown.
5. Everything new sits behind `TAVONEL_LARGE_WORLD_COMPILE`, off unless it is exactly `true`.

## 1. Where the limits are (read)

### 1.1 Documents per compile: 12

| Place | What it does |
|---|---|
| `nextjs/lib/compile-limits.ts:28` | `COMPILE_MAX_DOCUMENTS = 12` |
| `nextjs/lib/compile-limits.ts:58` | `judgeCompileSet` refuses more |
| `nextjs/app/api/collections/compile/route.ts:47` | synchronous compile route refuses with `DOCUMENT_SET_TOO_LARGE` |
| `nextjs/lib/collection-compiler.ts:612` | TypeScript compiler throws `collection_document_count_out_of_bounds` |
| `nextjs/lib/compile-admission.ts:33` | evaluation workspaces are refused above 12 |
| `nextjs/app/api/compile-jobs/route.ts:81` | a paid selection above 12 becomes a corpus of parts |
| `nextjs/lib/corpus-batching.ts:107-145` | parts of 12; parts are **separate Worlds, not merged** |
| `nextjs/lib/compile-job-store.ts:384` | runnable-job cap derived from 128 / 12 |

So the product already accepts 128 documents in one run (`CORPUS_MAX_DOCUMENTS`,
`compile-limits.ts:38`). What it does not do by default is put more than 12 into **one** World.

A one-World path above 12 already exists and is off: `nextjs/lib/global-collection-compile.ts`
(flag at `:15`; bounds at `:21-22`: 4 MiB of documents, 10,000 regions), chosen at enqueue in
`compile-job-store.ts:1098`. Large-World work must use it, not add a second one.

### 1.2 Per file

The work order states 5 MiB / 80 pages. **The code at this head admits 25 MiB / 200 pages:**
`shared/intakeCeiling.ts:109` sets `INTAKE_CEILING_STAGE = 1` (`:75`), WO-CEILING-3, 2026-12-14. That
file says behaviour for 81–200 page sources is unmeasured end to end. 5 MiB / 80 pages is stage 0.
Whether production's processors run stage 1 was not checked here.

### 1.3 Single-shot compile

| Bound | Value | Place |
|---|---:|---|
| OCR input read for one part-sized compile | 2 × 4,500,000 B | `collection-compile-run.ts:59`, `core-runtime-v2.ts:28` |
| Core request | 4,500,000 B | `core-runtime-v2.ts:28` |
| Core output, production env | 96 MiB (recorded) | ADR-0011 §0 |
| Stored candidate | 192 MiB | `r2-objects.ts:62` |
| Worker turn | 60 s | `execution-budget.ts:41` |

Recorded, synthetic (ADR-0011 §2.3): under the 96 MiB output budget one compile reached 72 documents
of 60 regions and only 12 documents of 200 regions. ADR-0011 §2.4 also records a Core HTTP 500 when
one entity is named on about 1,440 lines; whether that is fixed in the deployed Core was not checked.

### 1.4 Single-shot retrieval index build: 300 s

Two callers run the whole build inside one request, both `maxDuration = 300`:
`app/api/v1/collections/[id]/retrieval-index/route.ts:26,133` and
`app/api/collections/[id]/promote/route.ts:38,355`.

`ensureRetrievalIndexForActiveWorld` (`retrieval-index-status.ts:165`) →
`compileRetrievalArtifacts` (`retrieval-compile.ts:96`):

1. compile all units in memory (`:118`);
2. insert all units (`:163`; batches of ≤200 rows / 256 KiB, 15 s timeout, `retrieval-store.ts:60-71`);
3. embed all units, 32 at a time, one after another, **holding every vector in memory** (`:94`, `:178`, `:311-348`);
4. insert all vectors (`:187`);
5. mark the run `completed` (`:218`).

**Reported** (2026-12-29 14:40 KST): the largest active 10-K World (`collection-36f4e504…`, 6,766
units) took **254.4 s of 300 s**. Arithmetic: 37.6 ms a unit; 45.6 s of headroom is about 1,200 more
units; the wall is at about 7,980 units. The split between embedding, inserts and reads was not
measured. The route comment's earlier figure was 23–27 ms a unit at about 4,000 units.

What goes wrong past the wall (read):

- Nothing is kept. An embedder failure at unit 6,000 discards all 6,000 vectors.
- A killed function leaves a `running` run and its units. A run counts as abandoned only 15 minutes
  after `started_at` (`retrieval-store.ts:419,436`).
- `unit_id` is deterministic and the primary key is `(workspace_key, unit_id)`, not per run
  (migration `0020`). A retry inside those 15 minutes collides with the dead run's units and fails.

### 1.5 Two things that degrade before anything times out (read)

- `loadStructureCandidates` asks for at most 2,000 units with **no `order`**
  (`retrieval-store.ts:982-999`, called at `retrieval-pipeline.ts:698`). A 6,766-unit World already
  gives the structure channel an arbitrary subset.
- Dense search has no vector index (migration `0020` declares `vector` without a dimension and adds no
  ANN index), under a 10 s RPC timeout (`retrieval-store.ts:1033`). Latency at 50,000+ units is
  unmeasured.

## 2. Target architecture for 50–100+ documents per World

```text
document ──> prepare job (per document_sha256) ──> verified compile input + region/byte counts
                                                              │
selection ──> one-World verdict (judgeOneWorldSelection) ─────┤
                 fits ──> one compile ────────────────────────┤
                 does not fit ──> parts ──> corpus_reduce (ADR-008 gate; until then: separate Worlds)
                                                              │
candidate World ──> human activation ──> resumable retrieval-index build (many worker turns)
```

### 2a. Per-document asynchronous ingest and prepare queue

- **Unit of work:** one document version. **Idempotency key:**
  `(workspace_key, document_sha256, reader release digest, compile-input schema version)`. A second
  upload of the same bytes, or a redelivered job, finds the finished row. The key never crosses
  workspaces.
- **Output:** the verified compile input and its counts (pages, regions, bytes), so the one-World
  verdict is known at selection time and no document is read twice.
- **Runner:** the existing durable compile-job queue and `/api/internal/jobs/run` (every minute,
  60 s). Same lease, authority and source-access checks; no second scheduler.
- **What it does not do:** a per-document compile output is not a piece of a World that Foundation can
  concatenate (ADR-0011 §5 E: rejected). Merging is Core's `corpus_reduce`.
- A failed document names itself and blocks only the selections that contain it.

### 2b. Resumable retrieval-index build

One run, many turns. The run stays `running`, so queries cannot see it
(`findLatestCompletedRun`) until every unit and vector is stored.

- **Plan** (PR1, `lib/retrieval-index-batch-plan.ts`): units sorted by `unit_id`, cut at 128 units or
  200,000 characters. The plan digest covers workspace, collection, manifest, profile, bounds and each
  unit's `contentDigest`. A cursor is `(plan digest, next offset)`.
- **State** (PR2, new table): run id, plan digest, phase (`units` | `vectors`), next offset, attempts,
  lease owner and expiry, last error class.
- **Turn:** take the lease → check the World is still active (the `0021` trigger checks only at run
  insert) → check source access and derived-data admission again → recompile units from the artifact →
  plan → write up to 8 batches → move the cursor after each stored batch → release.
- **Finish:** count stored units and vectors; both must equal `totalUnits`; then mark `completed`.
- **Retry, including an embedder 502:** the cursor does not move, so the same batch is read again with
  backoff. After a fixed number of attempts the run is `failed` with the error class.
- **Writing a batch twice must be harmless.** Units: a conflict is accepted only when the stored row
  has this run id and this content digest (`verifyUnitsCommitted` already tests that). Vectors:
  `Prefer: resolution=ignore-duplicates` on this path; safe because a vector cascades with its unit,
  so an existing one belongs to this run's row with the same text.
- **Reclaim must change in the same PR.** `reclaimAbandonedCompileRuns` judges by `started_at` and
  would delete a healthy build older than 15 minutes. It must read the lease instead.
- **The inline path stays** for flag-off, and remains what `promote` does for small Worlds.

Arithmetic at the reported rate (uncalibrated): 128 units ≈ 4.8 s; 8 batches ≈ 39 s a turn; 6,766
units = 53 batches = 7 turns, about 7 minutes on a once-a-minute runner. That is slower end to end
than today's 254 s and cannot be killed halfway. Each turn also re-reads the artifact and recompiles
the units; that cost is unmeasured and PR2 measures it first.

The user-turn companion vectors (`retrieval-compile.ts:245-300`) are all-or-nothing today and need
their own phase, or stay inline-only; PR2 decides and says which.

### 2c. Issuer, fiscal period and role

In cross-company test Worlds (`GEN`, `Maxim`, `Altria`) entities and periods blurred (reported).
What the code does today (read):

- Entities merge on the casefolded label across every document (`collection-compiler.ts:739-743`;
  Core does the same, ADR-0011 §3.1).
- A retrieval unit carries a document id and no issuer, period or role.
- `planCorpusBatches` can keep companies apart, but the compile-jobs route passes no `companies`
  (`app/api/compile-jobs/route.ts:82-88`), so it does not on that path.

Design:

| Field | Meaning |
|---|---|
| `entity_id` | the **issuer or subject company** of a document. Stored as `issuer_entity_id`: `entity_ids` on a unit already means ontology entity nodes |
| `fiscal_period` | the issuer's own label plus start and end dates (`FY2026`, not a bare year) |
| `document_role` | e.g. `annual_report`, `quarterly_report`, `contract`, `amendment`, `manual`, `other` |

- One row per `(workspace_key, document_id, document_version_key)`, not columns on units: units are
  derived and regenerated, a tag a person confirmed must survive that (the quarantine table is the
  precedent).
- Each value records who said it: `person`, `source_metadata` or `proposed`. A proposal filters
  nothing until confirmed. Missing means unknown and is shown as unknown.
- Retrieval takes an optional scope and applies it **inside** the lexical and dense RPCs, structure
  seeding and hydration, so another issuer's unit is never a candidate.
- A question naming one issuer is scoped to it. A comparison retrieves per issuer and period with a
  separate quota each and labels every citation. An untagged document is never counted as any issuer.
- Scoping retrieval does not split a merged ontology entity. Preventing that merge is Core work and is
  not promised here.

### 2d. Flag, phases and rollback

`TAVONEL_LARGE_WORLD_COMPILE` (`lib/large-world-config.ts`): on only when exactly `true`. PR1 has no
reader. It is separate from `TAVONEL_GLOBAL_COLLECTION_COMPILE` (compile side) and never raises
`COMPILE_MAX_DOCUMENTS` or the synchronous route's limit.

| PR | Scope | Gate to leave it | Rollback |
|---|---|---|---|
| **PR1** (this) | flag, bounds, batch planner, tests, ADR | unit tests, `tsc` | revert; nothing reads it |
| **PR2** | build-state table and lease migration; resumable builder on the job runner; lease-aware reclaim; `order` on structure candidates, as its own change | on a synthetic World above 8,000 units: killed mid-build and resumed; injected 502; superseded mid-build; unit and vector sets equal to an inline build | unset the flag: inline path. In-flight runs never reach `completed`, so queries never read them; reclaim removes them. The table is additive and stays |
| **PR3** | document tag table, scoped retrieval in the RPCs, confirm UI | a labelled cross-company question set: zero citations from an unnamed issuer on single-issuer questions | unset the flag: no scope is passed. RPC parameters default to null |
| **PR4** | admit more than 12 into one World through the global-collection verdict; per-document prepare queue; selection-time copy | ADR-0011 WO-BIG-1 released in Core; production-shaped timing and memory run; copy that says which contradiction groups were not checked | unset both flags: parts as today. Worlds already compiled stay readable; their index build needs PR2 to stay on, or they use the excerpt fallback |

Migrations follow `docs/runbooks/RELEASE_ORDER.md`: apply before the code that reads them. PR4 is not
started until PR2 is on in production, because a larger World hits §1.4 first.

### 2e. What becomes possible above 12 documents, and what does not

| | Today (parts above 12) | One large World |
|---|---|---|
| Entity named in documents 1 and 40 | two unrelated Worlds | one entity, evidence from both |
| Period over period (five years of one issuer's filings plus quarters) | split across Worlds | one question, needs `fiscal_period` |
| Peer comparison (many issuers) | only inside a part | one question, needs `entity_id` |
| Contract against amendments across a large set | only if both land in one part | found, needs `document_role` |
| Cross-document contradiction | checked inside each part, never across | checked across, **but** Core skips a group past 496 pairs and reports `CONTRADICTION_GROUP_TOO_LARGE` (ADR-0011 §2.2): a larger World can check fewer |
| Counts and totals | per part; no cross-part total | over the World, only over tagged documents |

These are what the design permits. None has been demonstrated on a real corpus, and no surface may
claim them until PR4's gate is met.

## 3. Open items

| Item | How to settle it |
|---|---|
| Where the 254.4 s goes (embed, insert, artifact read) | per-phase timing logs, first task of PR2 |
| `unit_id` omits the manifest digest, so a second World version of one collection that repeats a chunk id collided with the completed run's units. **Reproduced and fixed** (`lib/retrieval-unit-id-collision.test.ts`) | fixed without a schema change and without changing `unit_id` (quarantine is keyed by it): an overlapping completed run of a superseded version is closed as `RETRIEVAL_COMPILE_RUN_SUPERSEDED` and its units removed. Cost: a rollback to that version needs an index rebuild. Keeping both indexes needs `compile_run_id` in the units and embeddings keys. Two profiles over one active version still collide |
| Production compile time and memory above 12 documents | ADR-0011 §7 |
| Whether production processors run the 25 MiB / 200 page stage | deployment config read |
| Batch bounds | recalibrate from PR2's timing |

## 4. Rejected

- **Raise 12 to 50 or 100.** The build is already at 254 of 300 s, and ADR-0011 shows a count does not
  express the compile bound.
- **Raise `maxDuration`.** It moves the wall and still discards all work on failure.
- **A new run per turn.** Units are keyed per workspace, not per run; the second turn would collide.
- **Concatenate part ontologies in Foundation.** ADR-0011 §5 E.
