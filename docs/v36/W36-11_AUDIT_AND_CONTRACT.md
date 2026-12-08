# W36-11 — Workflow MCP: audit at `039c185`, and the contract this branch adds

2026-12-08 · read from `0ssol1620-byte/tavonel-saas-foundation` `main` = `039c185ebae939913deb107a8591e2c717f5ae0b`
(merge of PR #297). Blueprint: `TAVONEL_CANONICAL_MASTERPLAN_V5_8_V36_2026-12-08.md` §10 and the W36-11 row of
`EXECUTION.md`; the leftover named in PR #294's body ("Ontology question recording API contract").

This document separates four things that are usually written as one: what exists at the head (**CODE**), what a
suite at the head drives (**TESTED**), what this branch adds (**CODE**, with suites), and what nobody has built
(**DESIGN**). Nothing here is **DEPLOYED** or **CUSTOMER_VERIFIED**: no deployment flag was flipped, no customer
ran anything, and this branch is not merged.

## 1. The read-only Knowledge MCP is unchanged, and there is a tripwire

| Surface | Files | State |
|---|---|---|
| Published bridge, 9 read-only tools | `nextjs/public/developer/tavonel-mcp.mjs`, `nextjs/lib/mcp-tools.ts` | CODE, TESTED (`lib/developer-distribution.test.ts` pins the file list against the artifact) |
| Remote MCP route, OAuth, facade, dispatch | `nextjs/app/api/mcp/**`, `nextjs/lib/remote-mcp*.ts` | CODE, TESTED |
| Tripwire: a branch may not edit the read MCP | `nextjs/scripts/agent-mcp-isolation.mjs` (`READ_ONLY_MCP_FILES`, `READ_ONLY_MCP_DIRECTORIES`) | CODE, TESTED (`lib/agent-mcp-isolation.test.ts`) |

W36-11's first pass condition — "read MCP unchanged" — is therefore enforced by a job, not by a promise. This
branch touches none of those paths, and the registry below adds nothing to the nine-tool table.

## 2. What the agent surface answers today

`POST /api/agent-mcp` serves a table of nine tools (`lib/agent-mcp-tools.ts`): six reads and three proposals
(`propose_compile`, `propose_library_labels`, `propose_label_correction`). Two flag-gated additions are merged in
per workspace by `lib/agent-mcp-registry.ts`:

- `lib/agent-mcp-tools-connect.ts` — 5 tools behind `TAVONEL_CONNECT_AGENT_TOOLS_ENABLED` (exactly `"true"`) and a
  cohort check.
- `lib/agent-mcp-tools-workflow.ts` — 8 tools behind `TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED` (exactly `"true"`):
  `get_pending_decisions`, `get_knowledge_status`, `request_disconnect`, `cancel_compile`, `get_source_status`,
  `request_reprocess_source`, `request_recover_source`, `request_cleanup_source`. Every one is a read or a request
  that answers `performed: false` and where the person acts.

So the separation W36-11 asks for exists in code — a distinct flag, a distinct scope, no tool that decides — and
**host negotiation does not exist at all**: nothing asks a host which release, task or elicitation support it has,
so the portable job-id polling path is the only path exercised.

## 3. The four operations the blueprint names, against the head

| Contract operation | Answers it today | State | What is missing from the contract |
|---|---|---|---|
| `preflight_compile` | none | **DESIGN** | No plan digest, approved-scope hash, policy epoch, eligible route set, cost interval, budget cap or expiry exists to return. `propose_compile` takes document ids and creates a proposal; it preflights nothing. `lib/preflight-report.ts` is a *format* preflight of staged files, not a compile plan. |
| `request_compile` | `propose_compile` | **TESTED** (`lib/agent-mcp-tools.test.ts`) | Takes `documentIds` + `idempotencyKey`, so it cannot bind an approved plan. The actor and workspace are resolved server-side — the contract's requirement — and a client that sends `userId` is refused `INPUT_INVALID` (asserted at `lib/agent-mcp-tools.test.ts:293`). |
| `get_job` | `get_compile_job`, `GET /api/compile-jobs/{jobId}` | **TESTED** | State, exact counts and blockers. The durable monotonic sequence exists — `GET /api/compile-jobs/{jobId}/events` reads an append-only transition table — but no MCP answer carries it. |
| `request_activation` | `POST /api/collections/{id}/promote` (session only) | **CODE** | A signed-in person's compare-and-swap. No agent-facing activation tool, and no `expected_revision` argument anywhere in the MCP surface. |

Also at the head, for the same group: `cancel_compile` (a request, `performed:false`), `POST /api/v1/reviews`
(review records), `POST /api/collections/{id}/world/rollback` (person only). No agent tool asks for a revoke of a
source, a world or a key.

## 4. What this branch adds

Two pure modules and their suites. Neither is wired into a route or the tool table: they decide the contract, and
wiring them is the follow-up a plan digest and an approval receipt have to exist to make possible.

### `nextjs/lib/v36/workflow-mcp.ts` (+ `workflow-mcp.test.ts`)

- **The error set** — V36 §10's twelve codes plus `INVALID_REQUEST`, which the blueprint does not have and a
  malformed envelope needs. One closed table gives each code its disposition (`retry`, `ask_person`, `new_plan`,
  `unsupported`, `terminal`) and one customer sentence. A suite asserts that no sentence contains a slash, a
  token or a digest: no store message can reach an agent's model through this table.
- **The request envelope** — exact keys only, so a payload that names `actor`, `user_id` or `workspace_key` is
  refused as an unknown key rather than ignored. Per-operation rules encode the blueprint's narrow
  `request_compile`: a plan digest, an approval receipt and an idempotency key, and it may not restate the scope,
  the budget or the expected revision — those are in the plan the person approved.
- **Cursors** — the shape of a snapshot-and-principal binding and the refusal of a cursor cut for someone else.
  The signature is not here; `lib/action-receipt-signing.ts` holds the signing material, and this module says so
  rather than pretending a string is signed.
- **The result envelope and the census invariant** — `discovered = accepted + held + excluded + failed + pending`.
  A result whose counters do not conserve is `CONFLICT` with no counter in it, and lists are cut at a stated
  limit with a `truncated` flag rather than sent whole or silently shortened.
- **The job machine** — the blueprint's fifteen states, the legal transitions, `ACTIVE` reachable only from
  `VERIFIED_CANDIDATE` and leaving never, the terminal five, cancel allowed only where a worker holds the job,
  and a sequence that cannot move backwards.
- **The registry** — one row per operation with the reader that answers it and the part of the contract that
  reader does not carry. A suite fails if a row loses its gap or claims a reader it does not have.

### `nextjs/lib/v36/ontology-question.ts` (+ `ontology-question.test.ts`)

The three questions PR #294 said had to be answered before the card could be wired:

1. **Who may ask** — an agent asks through one of the person's grants (`askedBy: "agent"` requires `askedByRef`);
   a person asks in their own session (`askedBy: "person"` requires `askedByRef: null`). A payload naming the
   user is refused.
2. **How the person is attributed** — an `OntologyAttribution` of person id, display name and recorded time, made
   by the route from the authenticated principal. A body that carries its own `actor`, or an attribution with an
   extra key, is refused; the record is an attributed assertion, not a value.
3. **What defer means** — a deferral needs a time after the moment it was recorded and carries no words;
   `unknown` and `rejected` stay distinct and neither takes text, so nothing later fills an unknown in with a
   guess. An answered question takes no second answer: an amendment is a new answer naming the one it
   supersedes, so both stay readable.

The card **stays DESIGN**. `ONTOLOGY_QUESTION_API.wired` is `false`, and a suite holds it equal to the card's own
constant in `lib/v36/world-gaps.ts`, so wiring a route means changing both and the label cannot outlive the gap.

## 5. What is still not done, and is not claimed

| Gap | What it needs |
|---|---|
| `preflight_compile` | A plan digest over (scope, snapshot, routes, budget, expiry) and a store that keeps it. Neither exists. |
| An approval receipt for a compile plan | Proposals carry a signed receipt *after* they run (`lib/action-receipt-signing.ts`, `compile-receipt-signing.ts`); an approval receipt bound to a plan digest is a different object. |
| Host capability discovery and negotiation | A reader for the host matrix; nothing today asks a host what it supports. |
| The job's monotonic sequence in an MCP answer | `readCompileJobEvents` already reads it; `get_compile_job` does not return it. |
| An ontology question route and its table | A migration, a route and a UI that posts to it. This branch ships the record contract only. |
| A conformance suite over the live tool tables | It would import `lib/agent-mcp-tools.ts` and `lib/agent-mcp-tools-workflow.ts`, which the existing suites import behind eight to fourteen `vi.mock`s; writing that harness is its own work order. |

## 6. How to run the suites

    cd nextjs
    pnpm exec vitest run lib/v36/workflow-mcp.test.ts lib/v36/ontology-question.test.ts

At the time this document was written the branch's authoring environment had no Node runtime, so **neither file
was executed locally**. CI is the first execution; the PR body records that plainly rather than reporting a
result nobody ran.

## 7. Second pass: the server side of the same contract

The section above describes the first PR (#300): two pure modules, no wiring. This pass adds the routes and
the store the modules were written for. Everything new is behind a flag that is off by default, and the
schema is a draft under `docs/v36/sql/`, not a migration — so the deployed surface is unchanged.

| Piece | Where | State | What it does not do |
|---|---|---|---|
| Plan model and digest | `nextjs/lib/v36/compile-plan.ts` | CODE, TESTED (`compile-plan.test.ts`) | No measured price, no benchmarked route; both come from the route card |
| Approval receipt | `nextjs/lib/v36/compile-plan-receipt.ts` | CODE, TESTED | HMAC under a dedicated server secret, opaque to the caller; not an Ed25519 trust-store receipt |
| Route card and cost interval | `nextjs/lib/v36/compile-routes.ts` | CODE, TESTED | Unset card means no eligible route, never a default one |
| Plan store and its CAS | `nextjs/lib/v36/compile-plan-store.ts` | CODE, TESTED with a mocked Supabase | Reads `v36_compile_plans`, which no applied migration creates |
| `preflight_compile` | `POST /api/v1/compile-plans` | CODE, TESTED (`route.test.ts`) | Cut a plan, hold it if over budget, store it; dispatches nothing |
| Person's approval | `POST /api/v1/compile-plans/{digest}/approve` | CODE, TESTED | The only place a receipt is minted; one approval per row |
| `request_compile` | `POST /api/v1/compile-plans/{digest}/compile` | CODE, TESTED | Enqueues a job only against an approved plan and a verified receipt; single use is the row |
| `get_job` | `lib/agent-mcp-tools-workflow-v36.ts`, `lib/v36/compile-job-sequence.ts` | CODE, TESTED | A Workflow MCP `get_job` with the durable `sequence` and events path from the same ledger the stream reads. `get_compile_job` on the nine-tool surface is unchanged |
| `request_activation` | `lib/agent-mcp-tools-workflow-v36.ts` | CODE, TESTED | A request tool: reads the revision, says `matches`, answers `performed: false`. The CAS itself stays in `POST /api/collections/{id}/promote` |
| Ontology question routes | `POST /api/v1/ontology/questions`, `POST /api/v1/ontology/questions/{id}/answers` | CODE, TESTED with a mocked store | Asker and attribution come from the session; no UI calls them yet |
| Ontology card | `components/v36/ontology-question-card.tsx`, `lib/v36/world-gaps.ts` | CODE | Label moves DESIGN → CODE; the buttons stay disabled because the screen still does not post |

Flags, all off unless exactly `"true"`:

- `TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED` — the three compile-plan routes.
- `TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED` — the two ontology routes.
- `TAVONEL_PLAN_APPROVAL_SECRET` (>= 32 chars) — mints and verifies approval receipts; unset, approval answers 503.
- `TAVONEL_COMPILE_ROUTE_CARD` — JSON array of qualified routes. Unset means `ROUTE_UNAVAILABLE`.
- `TAVONEL_POLICY_EPOCH` — the epoch a plan is cut under; default `p0`.
- `TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED` — the two W36-11 tools, `get_job` and `request_activation`,
  behind their own gate. The existing workflow table and its 22-tool pin are untouched.

Still not done, and not claimed: a host capability reader; an agent tool for `preflight_compile` or
`request_compile` (the routes exist, the tool surface names only `get_job` and `request_activation`); an applied migration and its
rehearsal; a UI that posts to any of the five routes; and any measurement behind the route card.

### How to run the new suites

    cd nextjs
    pnpm exec vitest run lib/v36/compile-plan.test.ts lib/v36/compile-plan-receipt.test.ts \
      lib/v36/compile-routes.test.ts lib/v36/compile-plan-store.test.ts \
      lib/v36/compile-plan-route.test.ts lib/v36/compile-plan-approve-route.test.ts \
      lib/v36/compile-plan-compile-route.test.ts lib/v36/ontology-question-route.test.ts \
      lib/v36/ontology-answer-route.test.ts lib/agent-mcp-tools-workflow-v36.test.ts

The five route suites live under `lib/v36` and import the handlers by their `app/api/v1/...` path: the shared
Vitest include admits `lib/**/*.test.ts` and does not admit new `app/api` test paths without a config change,
and `scripts/repair-scope.mjs` owns those handlers under `w36-11-workflow-server`.

This authoring environment has a Node runtime but not the repository's dependency tree, so the suites are
written and type-checked here and executed by CI. The PR body records the CI result rather than a local one.

## 8. Environment note for the next pass

The repository is 368 MB; a plain `git clone` fails with HTTP 413. The checkout here was made with a partial
clone plus a codeload tarball, and `pnpm install --frozen-lockfile` was started but not completed inside the
session's time budget. The first PR's CI run is the reason to be careful with types locally: `tsc` was run
against the new files with ambient shims for the modules the dependency tree would provide, which catches the
errors these files can make but is not the repository's own type check.

## 9. Third pass: the schema becomes a migration, and the agent gets the two Compile tools

2026-12-09. What changed, and what is still not claimed.

### The migration and its rehearsal

`docs/v36/sql/W36-11_schema_draft.sql` is gone; the same three tables are now
`supabase/migrations/20261209010000_v36_workflow_plans_and_ontology.sql`, numbered above the head the repository
had (`20261207020000`). The body is the reviewed draft, with three changes: the header says what applies it, the
`revoke all` names `public` as well as `anon` and `authenticated` (as 0038 does), and every `create` stays
`if not exists`, so the rehearsal's second pass replays it.

`supabase/tests/v36_workflow_plans.sql` is the proof, and it is written to run rather than to look thorough: the
three tables exist; RLS is on for each; no verb is held by `anon` or `authenticated`; the service role's grant is
exactly `SELECT, INSERT, UPDATE` on plans and questions and `SELECT, INSERT` on answers, and an UPDATE of an
answer is refused as `42501` when the server role itself tries it. The constraint cases are the states the
contract calls unrepresentable — a plan approved with no approval time, requested with no job, expiring before it
was cut, a duplicate plan digest, a non-digest; an agent's question with no grant, a person's with one, a blank
question, an unknown question state, a basis that is not a digest; an answer for a question that does not exist,
an `answered` with no words, a `deferred` with words or with an earlier time, `unknown` with words, and a second
answer to the same question (the unique violation, not an overwrite). 29 assertions.

`supabase/tests/service_role_grant_matrix.sql` gains the three tables as three more rows (81 → 84), because that
file is the whole matrix by design: a table missing from it is a table whose grant nobody checked.

Neither file has been run against the hosted project. The DB rehearsal applies them to a throwaway Postgres; the
production apply is a separate reviewed release step.

### The two Compile tools on the agent surface

`lib/agent-mcp-tools-workflow-v36.ts` now carries four tools, all behind `TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED`:

| Tool | What it does | What it refuses to do |
|---|---|---|
| `preflight_compile` | Cuts a plan from the route card, stores it, and answers the digest, scope hash, policy epoch, eligible routes, cost interval, budget cap and expiry | Dispatch anything, return a document list, or store a plan whose cheapest route already exceeds the cap (`BUDGET_EXCEEDED`) |
| `request_compile` | Enqueues the compile of a plan **the person approved**, from its digest, the approval receipt and an idempotency key | Restate the scope, the budget or the revision; start anything without a valid receipt; start a second job for a plan that already carries one |
| `get_job` | The job, with the durable sequence the events stream resumes from | — |
| `request_activation` | Reads the revision, says whether the request still matches, and where the person activates | Activate |

Both Compile tools also require `TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED`: a plan whose approval route is dark is a
plan the person cannot approve, so an agent is not handed one.

The authority split is unchanged in substance: the agent picks the documents and the budget it would accept and
asks for a plan; a person approves that plan in the app, which mints the receipt; the agent carries the receipt
back and the job starts. The agent cannot mint a receipt (the secret is server-side only) and cannot approve.
`request_compile` on a plan that is still `preflighted` answers `performed: false, requiresPerson: true` with
where the person acts, rather than an error the agent would retry.

Four codes join `AGENT_ERROR_CODES` (`lib/agent-mcp-tools.ts`): `STALE_PLAN`, `BUDGET_EXCEEDED`,
`ROUTE_UNAVAILABLE`, `INVALID_SIGNATURE`. They are not new: they are the workflow contract's own codes in
`lib/v36/workflow-mcp.ts`, and before this pass a compile-plan failure would have reached an agent as
`UNAVAILABLE`, which says nothing about what to do next.

`lib/v36/workflow-mcp.ts`'s operation registry was corrected to the head it describes: `preflight_compile` and
`request_compile` now name the tools that answer them (still `CODE`, still gapped), and the `get_job` and
`request_activation` rows no longer claim those tools do not exist.

### Still not done, and not claimed

- **The person's approval screen.** The approve route exists; nothing in the app calls it. Until a screen shows
  the plan digest, cost interval and expiry and posts the approval, a person can approve only by API call.
- **The ontology half of the workflow.** Questions can be recorded by a person's route; no route lists them, no
  agent tool asks or reads one, and `components/v36/ontology-question-card.tsx` still renders a disabled preview.
  An agent cannot ask an ontology question yet, and the card cannot show one.
- **Host capability negotiation**, measured route prices, and any deployment: every flag above is off, and no
  workspace has preflighted or requested a compile through MCP.
