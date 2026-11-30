# ADR-0013 — Connect and the World lifecycle (customer agents, local files, Worlds as products)

- **Status:** adopted for build, 2026-11-30. Design `[DESIGN]`, nothing proven: every figure it mentions is a
  start value taken from existing code or ledgers, uncalibrated. No gate (U36, U37, U21, U13) is marked passed.
- **Number:** the work order named 0011; `0011-world-above-one-part.md` already holds that number on `main`, and
  `0010` and `0012` are held by drafts on other branches, so this is 0013.
- **Source:** the design pack `receipts/WO-DESIGN-CONNECT/` (`DESIGN.md`, `THREAT.md`, `WORKORDERS.md`,
  `DECISIONS.md`), written 2026-11-30. Work order WO-CN-00 (this contract); WO-CN-01..21 build on it.
- **Contract (WO-CN-00):** `nextjs/lib/connect/contracts.ts` (types and the tool table),
  `nextjs/lib/connect/error-codes.ts` (codes with a plain-language message and a next action),
  `nextjs/lib/connect/consent.ts` (fixed consent sentences, tier A, no import), each with a test next to it.
  Not yet added to `lib/api-error-codes.ts`; the integration work order does that after the owner lanes merge.

## Context

On 2026-11-30 the founder set the product direction: customers connect their own agents through MCP, scan,
classify and reprocess their own files, co-build ontologies by conversation, buy and use Worlds, and build Worlds
on their own computer and optionally hand them to TAVONEL. Customer convenience is the first priority.

Three facts shape everything below. A remote server cannot read a customer's disk. ChatGPT cannot run a local
MCP server at all. And whatever a local tool returns is placed in the context of the customer's model provider,
which is a data recipient in its own right.

## Hypotheses (H1–H7) and their verdicts

| H | Statement | Verdict |
|---|---|---|
| H1 | TAVONEL never reaches into a customer machine. A scoped, revocable, audited grant lets the customer's agent push approved items; sensitive classes are denied by default; the plan is visible. | **Confirmed, with one correction.** The customer's host model is itself a data recipient, so bridge tools return aggregates by default (counts per class and folder alias). File names and excerpts reach the agent only through two separate, revocable opt-ins (`share_with_agent`). |
| H2 | Three surfaces: remote MCP, local bridge MCP over stdio, a source-agent daemon. | **Confirmed, extended to five:** R remote read MCP, A remote agent MCP (proposes), B local bridge (stdio), L local-World MCP (stdio), D daemon; plus W, the signed-in web workspace where every confirmation lives. |
| H3 | scan → classify (advisory) → plan with page and USD quote → approve → capability upload → compile → review → active; reprocessing derives, never overwrites. | **Confirmed, with four corrections:** the quote is advisory and unknown page counts are priced at its ceiling; production has no whole-set approval lineage, so a server-enforced envelope is new; triage staging would move bytes before approval and stays off for the bridge; the plan carries a route per document. |
| H4 | Ontology co-build by conversation through the Steward tools; versioned and temporal; authoritative conflicts stay open; the agent proposes, a person confirms. | **Confirmed for labels, relations and objects; corrected for aliases, merges and constraints,** which wait for Core evaluation and the identity merge bar (0.92). The conversation tools are read-heavy; the only writers are proposals confirmed in the app. |
| H5 | Worlds as products: portable package, catalog, entitlement-based read-only mounting, Paddle purchase. | **Confirmed with scope corrections:** a World Package v1 manifest adds origin, trust, licence and rights fields; mounts become extra readable collections without editing the frozen read MCP; a World is a one-time price, a new SKU class. Nothing is sellable yet. |
| H6 | Local compile of locally supportable formats into a local package served over stdio; contribution to TAVONEL is explicit. | **Corrected by the founder and rewritten.** Local build is one route, not the lesser one. Routing is a decision per document, shown in the plan with pages, credits and consent per route; the cloud route is never described as a downgrade and the customer is never blocked from the best path for having started locally. |
| H7 | One Connect page, per-host copy-paste or one-click setup, one OAuth, sane defaults, plain-language status, undo everywhere, a fast first answer. | **Confirmed.** Deep links verified for two hosts only; the first useful answer comes from the remote read MCP on a ready World while ingest runs. No host-specific quality claim is made. |

## Decisions (D1–D10), taken by the lead under the 2026-11-09 delegation, on the recommended option

| # | Decision |
|---|---|
| D1 | Bridge runtime: a Python single file that wraps the reviewed source agent, now; a signed binary or `.mcpb` later (blocked on a code-signing certificate and a spike). |
| D2 | Approval: a per-plan confirmation by default plus a server-enforced envelope (files, bytes, credits, per-plan cap, valid-until). Auto-approval inside the envelope is a per-grant opt-in, off by default. The agent sees aggregates only. |
| D3 | A narrow local compile engine (`local-v0`) for native-text formats, labelled `LOCAL_UNVERIFIED`, distributed as a binary under an EULA with an intake-register row per dependency. Core is called, never modified. The recorded plan decision D-1 is amended by the lead. |
| D4 | Routing default: `cloud_allowed`; `local_only` is an explicit grant property. Native-text files are the customer's choice per plan; OCR-needing files go to the cloud OCR route once the plan is approved and allowance exists. |
| D5 | ChatGPT is a consumer of Worlds through the remote MCP; ingest runs through the bridge on a local-capable host or the web uploader. No tunnel. Apps SDK file parameters after directory approval. |
| D6 | Catalog: a free first-party NIST SP 800-53 World first; paid one-time prices live in a separate price-book addendum, amounts the founder's, none proposed here. |
| D7 | Creator payouts deferred to 2027; invite-only manual licensing pilots in the interim. |
| D8 | Two contribution modes with two consent texts: private contribution (no reuse, deletion on request) and catalog publication (non-exclusive, revocable for future distribution, no training or benchmark use unless a separate box is ticked, default off). Publication stays staged behind D7 and independent review. |
| D9 | When allowance ends: upgrade-only for the first cohort, an overage opt-in before any wider cohort, never automatic overage. |
| D10 | Keep Dynamic Client Registration; request Client ID Metadata Documents on the shared issuer before 2027-07. No new work order here. |

## Decision

1. **The contract lives in three import-free modules** (`contracts`, `error-codes`, `consent`) so every later work
   order imports one definition of a grant, a plan, a route, a consent record, a tool, an error and a sentence.
2. **A route is a decision per document with its own pages, credits, USD and consent.** The route kinds are
   `cloud_native`, `cloud_ocr`, `local_native` and `skipped`; a document with no capability evidence is
   `needs_decision`, never guessed. No type, sentence or code describes a route as a downgrade.
3. **Consent is a fixed sentence, recorded by version.** The sentences carry no digit, plan name or token; the
   figures on a consent screen come from the quote or the grant. A consent record is made only by a person in a
   signed-in session (`recordedBy: "signed_in_person"`). Wording is covered by an exact-string test, so changing a
   sentence is a visible edit that goes to tier A review.
4. **Every error has a sentence a customer can read and one next step.** Codes are constants; the catalogue test
   in `lib/api-error-codes.ts` is not touched until the integration work order.
5. **A tool's confirmation level follows what it does.** Read-only is C0; a destructive local tool asks the host
   (C1); a spend, a grant change or a change to a World is confirmed in a signed-in TAVONEL session (C2). No tool
   pays, activates, or deletes server documents.
6. **A person can pause or cancel the rest of a transfer at any time; files already processed stay processed.**
7. **A consent sentence is true or it is not shipped.** Each sentence is bound, in `consent-facts.ts`, to the
   repository line it relies on (a built fact, or a decision in this ADR that a work order must deliver), and a test
   fails for a sentence without a binding. The cloud-route sentences state only what the processing addendum, the
   subprocessors page and the privacy notice say; the quote step is described as what it sends (a description of each
   file), not as sending nothing; local-only describes what the Bridge does, not what the person's AI app may do.
8. **The quote step sends a neutral name, never the real one.** Each file reaches the quote under a neutral name that keeps
   only its extension (`quoteName`, e.g. file-001.pdf). The real name (`displayName`) is sent only after the person
   approves the plan and only if they chose to share names. The quote route checks a valid name with a qualified
   extension, so it accepts the neutral one unchanged; what name the stored document then carries when names are not
   shared is open. The Bridge's quote step (a later lane) implements this.

## Consequences

- WO-CN-01..21 import these modules and add only new files plus one named integration hook each.
- The consent sentences are English. Korean sentences, and whether the cloud OCR sentence should name the
  processing provider, go to the tier A review with the English text; neither is decided here.
- Everything in `DESIGN.md` section 14 still holds: no claim that any host works, none about local build quality,
  local OCR or compiler parity, none about scan completeness. Local CPU OCR is an open measurement.

## Not claimed

No number here is calibrated. `LOCAL_UNVERIFIED` is a label, not a hedge. Nothing in this ADR is legal review,
counsel approval or a security test result.
