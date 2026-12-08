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
