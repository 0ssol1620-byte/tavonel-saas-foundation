# V36 — Implementation and independent acceptance plan
2026-12-08 | Design work orders, not implementation receipts

## START HERE
Read TAVONEL_CANONICAL_MASTERPLAN_V5_8_V36_2026-12-08.md; open index.html offline. The original V35.1 canonical MD and 49-route HTML remain authoritative historical artifacts in the owner library (hashes in masterplan); do not use the public companion UI as a substitute for unreviewed historical requirements. Before coding retrieve the original via authorized library, verify hash, and trace inherited D/U/EG/W35 gates. This package adds V36 IDs, not a duplicate product. Never publish internal archives, credentials or customer materials to this public repository. Do not merge or deploy this branch merely because it contains design docs.

## Baseline and evidence
The 2026-12-08 read-only audit accessed both repositories and their README/main documents, recent commit lists, and local repository status. Observed Foundation recent commit e4b532ecae85d613256457d7751ae81d955b7e3d and Core 546a555faa6f67640fa891795d47ab550e1ae17e; these are observations, not verified deployed heads. Foundation README describes external Core v2 dispatch and Foundation deterministic v1 fallback; external equivalence receipt relay is not computation. Core README describes runnable local vertical slice, CIR, native-first routing, adapters and fail-closed external integrations. Local Foundation and Core worktrees were dirty; no changes, cleanups, pushes or resets of those worktrees authorized by this plan. Actual deployment flags, code paths, CI receipts, installer, paid provider readiness, customer tests and permissions were not fully audited. All work starts with W36-00, no percentages from doc counts.

## Work graph (one owner per interface; independent QA)
| ID | Owner | Prerequisites | Deliverable / pass condition |
|---|---|---|---|
| W36-00 | Release lead | none | Read-only inventory exact default heads, worktrees, flags excluding secrets, deployment digest, CI, current route contracts, D/U/EG trace; signed evidence ledger with gaps |
| W36-01 | Security | 00 | Threat model + derived ACL proof-set contract; cross-tenant negative fixtures and policy epoch invalidation |
| W36-02 | Foundation | 00,01 | Durable jobs, approvals, idempotency, outbox, lease, status and cancel contract; crash/replay and stale-plan rejection |
| W36-03 | Local runtime | 00,01 | Signed installer/CLI, root grants, sandbox, encrypted CAS, journal, offline deny; no arbitrary paths |
| W36-04 | Connectors | 00,01,02 | Local + one cloud adapter with cursor, ACL, snapshots, revocation; census conservation tests |
| W36-05 | Core IR | 00,01 | Stable identity, region anchors, normalized digest, source version and policy dependency semantics |
| W36-06 | Organizer | 04,05 | Resumable labels/dedup/version candidates, uncertainty and virtual views; independent 500-doc gold |
| W36-07 | Ontology | 05,06 | Schema proposals, attributable questions/answers, preview migration and conflicts; false merge suite |
| W36-08 | Router | 05 | Qualified route registry, privacy admission, native/region/peer paths, cap ledger; shadow telemetry |
| W36-09 | Core compiler | 05,07,08 | Dependency closure, temporal semantics, cold/incremental equality, hold/recovery |
| W36-10 | Security + Retrieval | 01,05,09 | Policy filtering before retrieval and after synthesis, cache/aggregate/export noninterference |
| W36-11 | Agent integration | 02,04,07,09,10 | Read MCP unchanged; distinct workflow tools, host negotiation, OAuth/local auth and bounded results |
| W36-12 | Product UI | 00,02 | Persona-neutral onboarding, grants, census, questions, review, evidence; live truth labels, responsive accessibility |
| W36-13 | QA lead | 03,04,06–12 | One real local + one real hosted vertical journey; P0 closure with independent review; no sales if blocked |
| W36-14 | Connector/format | 13 | Extend NAS/SMB, cloud and collaboration, format/language qualification matrix |
| W36-15 | Router research | 08,13 | Frozen holdout, matched quality/coverage/cost, route ablations and canary/rollback |
| W36-16 | Steward | 09,10,13 | Watchers, reconciliation, impact preview, revoke/delete priority, bounded repair jobs |
| W36-17 | Runtime + Core | 03,09,10,13 | Signed portable package, two-location semantic/evidence parity, tamper quarantine |
| W36-18 | Sync & governance | 16,17 | Hybrid plan, scope/rights, conflicting revisions, approval and pointer CAS; no automatic originals |
| W36-19 | Business + Legal | 17 | Source rights registry, usage/seat/metering tests, four-persona validation, pricing hypotheses |
| W36-20 | Exchange | 17,19 | First-party cleared free pack, rights preview, import and update; no fabricated listings |
| W36-21 | Exchange + Billing | 20 | Approved commercial scope, entitlement after verified webhook, refund/replay/legal/payout controls |
| W36-22 | UX + QA | 12,13 | Reuse existing route system, map all 49 historical routes, actual feature visibility and WCAG/perf verification |
| W36-23 | Independent QA | 13,14,15,16,18,22 | External pilot readiness and separate customer receipts by persona, rollback drill; sales gate |
| W36-24 | Release | 21,23 | Exchange launch review only after rights, security, payment, customer and operations sign-offs |

Critical path: 00 → 01/02/03/04/05 → 06/07/08 → 09/10 → 11/12 → 13. First delivery is a working vertical slice, not 24 disconnected components. W36-08/15, UX design and legal research may proceed independently without writing overlapping files. Use ADR and interface owners to resolve conflicts; preserve historical work and failure logs. No estimates of elapsed time until baseline and team capacity known.

## Contract examples (proposal, not active)
Workflow tool preflight_compile returns immutable plan_digest, approved_scope_hash, policy_epoch, allowed_locations, eligible_route_ids, cost_interval {currency, low, high, units, assumptions}, budget_cap, expires_at, coverage, held_reasons, requires_approval. request_compile accepts plan_digest + approval_receipt + idempotency_key only; actor and scope resolved server-side. get_job returns monotonic sequence, phase, accepted/held/failed/excluded/pending counters and safe next action. request_activation binds candidate_digest + expected_active_revision + approval_receipt; compare-and-swap, not overwrite. Knowledge fetch uses exact evidence ID within authorized world/revision and returns immutable source ID, locator, excerpt digest, citation, unavailable_reason if needed. Never substitute a neighboring hit.

World package manifest: format_version, publisher, logical_world_id, revision_id, parent_ids, schema_digest, input_manifest_digest, semantic_digest, artifacts [{relative_path, sha256, size, media_type}], rights_ref, source_coverage, runtime_compatibility, signature, trust_chain, issued_at, expiry (where applicable). Verify canonical serialization, signature, rights, limits and path safety before staging. Do not trust claims in package merely because signed.

Policy test algebra: if proof A requires s1 AND s2, and independent proof B requires s3, allow only if (allow(s1) AND allow(s2)) OR allow(s3). All output provenance must be projected to visible sufficient proofs only. Unknown proof graph denies. Recompute aggregates and suggestions on allowed view; cache key includes scope + epoch + snapshot. Compare all returned fields, error class, result order and counts for adversarial hidden-source variants; timing side channels measured and mitigated.

## Acceptance catalogue (proposal IDs)
| ID | Test | Evidence |
|---|---|---|
| A36-01 | Consent scoped root / cloud grant; traversal, secret paths, deny | signed manifest and negative log |
| A36-02 | interrupted scan, rename, archive limits, inaccessible files, partial deletion | status conservation and cursor/reconcile receipt |
| A36-03 | duplicate bytes with different ACL, similar versions, uncertain classification | gold metrics and no destructive source edits |
| A36-04 | mixed-domain schema, translated labels, expert clarification, reject/defer, breaking migration | schema diffs, attributable assertion, rollback |
| A36-05 | native/OCR/table/formula/image and route rejection, budget cap | trace, matched evaluation, actual ledger |
| A36-06 | exact page/bbox/cell/line anchors; stale/invalid locator | source reproduction and fail-closed result |
| A36-07 | identity merge/split, contradictory claims, known_at/valid_at | blind truth fixture + held outcomes |
| A36-08 | edits/deletes/adds across dependencies; full rebuild equivalence | canonical digests, diff and mismatch holds |
| A36-09 | ACL revoke during retrieval, compile, activation, export; side channels | differential negative suite zero unauthorized observations |
| A36-10 | local-only host and inference with network blocked | packet capture or equivalent network proof |
| A36-11 | host close, worker crash, response lost, retry, cancel, duplicate payment | durable events, no duplicate active pointer or charge |
| A36-12 | unsupported host/auth expiration/consent revoke | exact fallback and verified denial |
| A36-13 | activation conflicts, rollback, old version denied after revoke | pointer CAS and policy audit |
| A36-14 | two-runtime import/export, tampered signature, expired rights, missing anchors | parity/hold receipts |
| A36-15 | hybrid divergence, partial upload, sync conflict and retry | digest receipts and no unapproved egress |
| A36-16 | approved source updates, delete, restore backup tombstone | stale indicator, impact closure |
| A36-17 | first-party licensed pack, private vs public visibility | rights audit and no unintended listing |
| A36-18 | entitlement replay, failed payment, refund and revoked online lease | ledger/rights receipts, no mock sale |
| A36-19 | representative persona tasks, mobile/keyboard/screen reader/reduced motion | independent task and WCAG results |
| A36-20 | real LCP/INP/CLS, route payload, network failures | lab and production RUM separately |
| A36-21 | 49 historical route mapping, new UI states, feature truth | route inventory diff + visual snapshots |
| A36-22 | adversarial content instructions, corrupted parser, package traversal | isolated worker and security tests |
| A36-23 | cost fairness, no dropped difficult cases, baseline matched accepted coverage | frozen corpus, CI/paired metrics |
| A36-24 | actual customer first grounded answer + correction + update | consented external receipts, per-persona report |

Gate G36-0 baseline; G36-1 security and contracts; G36-2 local+hosted E2E; G36-3 quality and route economics; G36-4 real pilot and portability; G36-5 public commercial release; G36-6 exchange. Gate owner independent of implementer, unresolved P0 blocks progression. Evidence record: capability_id, repository, commit, test command/version, data provenance, runtime digest, environment, flag state, result, artifact digest, reviewer, date, limitations, next action. States DESIGN/CODE/TESTED/DEPLOYED/CUSTOMER_VERIFIED separately; missing evidence = unknown, not pass. Canary flags revert on ACL leak, data integrity mismatch, duplicate side effect, excessive cost or SLO breach. No production traffic change without separate approval.

## Historical UI route mapping (49 routes from V35.1)
Keep source originals in owner library. For implementation map existing routes rather than create another site.
- Discovery & marketing: home, platform, solutions, personal, research, creators, teams, enterprise, developers, company, contact, pricing, outcomes, film, community.
- Product and workflow: world, evidence, changes, autopilot, connect, studio, compiler, steward, skills, agent-workflow, local-runtime, ontology-studio, world-transfer, router-lab.
- Trust: security, governance, methods, federation, capabilities, engineering, billing.
- Research / insights: insights, insight-compiler, insight-mcp, insight-revision, insight-markets, insight-property, insight-research, markets, trading, realestate.
- Exchange: catalog, marketplace, exchange-desk.
These legacy routes are preserved conceptually, not each reimplemented in the V36 companion. All sector-specific pages remain optional examples, not primary navigation or dominant product messaging.

## Prototype acceptance
Open index.html with network disabled. Verify navigation, audience switch, mode switch, consent scope, census state, ontology correction, compile candidate/approval state, evidence and ACL simulation, route policy, update and import preview. Every counter and state is demonstrative. No actual API, external model, auth, purchase, filesystem or deployment call. Browser and accessibility checks are separately recorded when executed. Design inspection is not product qualification.
