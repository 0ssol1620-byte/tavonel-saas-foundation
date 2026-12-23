# J03 control-plane keys and dollar reservation

Status: implemented behind a default-off flag. No deploy, no switch set. Worker half: PR #596.

## Flag

`TAVONEL_JEV_POSTOCR_CONTEXT_ENABLED`, on only for the exact string `true`.

Off (default): the signed gate context keeps exactly `mode, profile, maxPages, capReservationId, expiresAt`, and reserve and settle are unchanged.

## What it adds (shadow mode only)

| Signed key | Value | Source |
|---|---|---|
| `private` | `false` | Admission already requires `sensitivity = "public"`. Any other source gets no context at all. |
| `sensitive` | `false` | Same. |
| `postocrMaxCalls` | `min(pages, 2 * ceil(pages / 6))` | One pass plus one re-ask pass, 6 pages per call. |

`pages` is the config `maxPagesPerDocument`, because the page count is unknown before the reader answers. A one-page document gets one call and no re-ask: the worker refuses the whole context when `postocrMaxCalls` is above its page limit.

Canary contexts never carry these keys: J03 runs on shadow contexts only.

## Older workers

The control plane cannot tell which worker version will receive a context. A worker without J03 support refuses a context with unknown keys (`GATE_CONTEXT_INVALID`): champion OCR is unaffected, but CORE-8 receipts are refusals and the full reserve settles. **The flag is the only guard**, so:

1. Deploy the PR #596 worker to every reader instance.
2. Then set the flag.
3. To roll the worker back, unset the flag first and wait for in-flight documents to complete.

## Dollar reservation

Price and token caps are those of CORE-8 (Mistral `mistral-small-2603`): `ceil((input_tokens * 15 + output_tokens * 60) / 100)` micro-USD, 32,000 input tokens per image, 1,024 overhead and 8,192 output tokens per call.

Reserve added at prepare: `2 * sum over batches of 6 of estimate(images in the batch)`.

| Pages | CORE-8 reserve (micro-USD) | J03 added | Total |
|---|---|---|---|
| 6 | 33,869 | 67,738 | 101,607 |
| 10 | 58,138 | 116,276 | 174,414 |
| 200 | 1,086,725 | 2,264,692 | 3,351,417 |

The total roughly triples. At a 200-page cap, a 250,000 micro-USD daily cap does not hold even the CORE-8 reserve (1,086,725), so the document is refused by the ledger and runs champion with **no CORE-8 either**. Size the daily cap before setting the flag.

The J03 question text is not counted. The 32,000-token image cap is far above what a page image uses, and that headroom covers it.

## Settlement

J03 runs after the OCR response and records spend only in the worker ledger. Nothing returns to the control plane, so it books the upper bound and never estimates down:

- Known CORE-8 spend: `settled = CORE-8 spend + gateway spend (if on) + J03 bound for the SCORED shadow pages`.
- Unknown spend, refused receipts or refused summary: the full reserve, which already includes J03.
- No SCORED page: nothing added.

`postocrBookedMicro` in the completion is that bound, not measured spend. It is booked even if the worker's J03 switches are off.

## Limits

- The flag is read at prepare and again at complete. Turning it off between the two leaves that document's J03 spend unbooked; turning it on between them books J03 for a document that had none. Carrying the fact across would need a ledger column or a CDR change.
- `reservedMicro` comes back from the CDR at complete, as before.
- Replacing the bound with measured spend needs the worker to return a J03 summary, which cannot be in the OCR response while J03 runs after it.
- `injection_suspect` still has no upstream source.
