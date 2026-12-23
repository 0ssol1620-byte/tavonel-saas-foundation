# J01 / J04 control-plane keys and dollar reservation

Status: implemented behind a default-off switch. Migration file not applied, no deploy, no switch set.

**The worker half is not on main.** PR #599 was closed unmerged when its base branch was deleted. The worker on main refuses a context with these keys (`GATE_CONTEXT_INVALID`, CORE-8 included), so the switch must stay unset.

## Switch

`TAVONEL_JEV_GATE_WORKER_CONTRACT`, on only for the exact string `2`. Off, the signed context and the ledger writes are unchanged.

The keys are signed only when all of these hold: the switch, `TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED=true`, admission mode `shadow`, a clearance row for the exact input bytes, and a successful extra reservation that was also settled. Any failure omits them and keeps the CORE-8 gate.

| Signed key | Value |
|---|---|
| `private`, `sensitive` | `false` (admission only passes `sensitivity = "public"`, a workspace-level declaration) |
| `injectionSuspect` | `false`, only with a row in `foundation_jev_injection_clearances` |
| `docstructMaxCalls` (J01) | `ceil(pages / 8)` |
| `pagedupMaxCalls` (J04) | `ceil(min(8, pages * (pages - 1) / 2) / 4)` |

`pages` is the config `maxPagesPerDocument`, because the page count is unknown before the reader answers.

## Dollar reservation

J01/J04 spend is only in the worker ledger and never returns. The worst case is reserved on its own row (`<operationKey>:jx`) and settled in full at prepare, so there is no refund. It assumes at most 32,768 bytes of non-image JSON per call. At 80 pages it is 580,608 micro-USD at the Mistral rate. Token caps are provisional: call counts are enforced, the dollar amount is an estimate.

The `:jx` row stays booked if signing or the reader call later fails. It over-counts, never under-counts.

## Before setting the switch

1. Land the worker half: the #599 code, plus accepting `injectionSuspect` and passing it to J01/J04, plus `gateContextContract: 2` on `/health` (the last two are not in #599).
2. Apply the migration and deploy that worker to every reader instance.
3. Insert clearance rows for the corpus bytes, size the daily cap, then set the switch.

Rollback: unset the switch first, wait for signed contexts to expire (900 s), then roll the worker back.
