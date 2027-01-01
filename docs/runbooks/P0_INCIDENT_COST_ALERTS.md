# P0 incident and cost alerts

## Envelope

All receivers consume `tavonel.operations_alert.v1`. Payloads contain a UUID, kind, severity, service, summary, observation time, HTTPS runbook link and deterministic dedupe key. Cost alerts also require current USD value and USD threshold. Credentials, raw document text and customer filenames are forbidden.

## Wired producers

| Producer | Path | Receiver |
| --- | --- | --- |
| Operational SLI breach (B35) | `/api/internal/sli-alerts`, every 5 minutes | `OPERATIONS_ALERT_WEBHOOK_URL` via `deliverOperationsAlert` |
| Production smoke failure | `.github/workflows/operations-smoke.yml` | `OPERATIONS_ALERT_WEBHOOK_URL` repository secret |
| Compile job settled `failed` (the durable queue's dead letter) | `lib/compile-job-worker.ts` → `alertCompileJobTurn`, on the one turn whose `failed` write the store accepted as a change | `OPERATIONS_ALERT_WEBHOOK_URL` via `deliverOperationsAlert` |
| Document blocked `DOCUMENT_NEVER_ARRIVED` (no upload within 15 minutes) | same, on the turn that first blocks it | same |
| OCR `OCR_TIMEOUT_OR_NETWORK` / `OCR_HTTP_UNAVAILABLE` / `OCR_RESPONSE_INVALID` | `/api/internal/billing/settle`, after the settlement is durable; the page states the settlement outcome the worker reported | same |
| Remote MCP 5xx spike (≥ 5% of ≥ 20 tool calls in 5 minutes, one instance; uncalibrated) | `/api/mcp`, after the response (`after()`), never in the tool call's latency | same |
| RunPod spend for the current billing day above `TAVONEL_RUNPOD_DAILY_COST_CAP_USD` (critical at 120%) | `/api/internal/sli-alerts`, hourly slot; reads RunPod `GET /v2/billing?bucketSize=day&lastN=2` with `TAVONEL_RUNPOD_API_KEY` and takes the bucket whose own day holds now | same |
| Daily OCR spend stop: RunPod spend for the billing day at or above `TAVONEL_RUNPOD_DAILY_HARD_STOP_USD` (critical, `kind: cost`), or the stop set and spend unreadable (critical, `OCR_SPEND_UNVERIFIED`) | `lib/compute-reservation.ts`, both reservation paths, through `ocrSpendStop` (one RunPod billing read per instance per minute); new reservations answer 503 `OCR_DAILY_SPEND_STOP` / `OCR_SPEND_UNVERIFIED`, already-admitted work finishes | same |
| Compile backlog age: oldest runnable compile job unmoved for more than 15 minutes (warning) or 60 (critical), or the queue unreadable (`compile_backlog_unavailable`, warning) | `/api/internal/sli-alerts`, evaluated and persisted every slot as reasons of the B35 SLI breach. A slot whose only alerts are backlog **age warnings** pages from the hourly (:00) slot alone (`ALERT_HELD_FOR_HOURLY_SLOT` in the other eleven); an unreadable queue (`compile_backlog_unavailable`), critical backlog, or a backlog warning beside any other reason, pages every slot like any SLI breach | same |
| A scheduled check that cannot run: cap set but no key or unreadable billing; release revision unknown or release store unreadable (warning) | the same two checks, paged once a day from the 00:00 UTC slot | same |
| Production `direct_upload` release row within 7 days of its 30-day life, or lapsed (critical) | `/api/internal/sli-alerts`, 00:00 UTC slot | same |

Despite the name, neither RunPod row watches OCR spend today: production OCR is Mistral (`mistral-ocr-4-1`, Zero Data Retention on), whose cost does not appear in RunPod billing. Both rows see the legacy RunPod reader and the retrieval embedder and reranker only.

All of them go through `deliverOperationsAlert` and its 5-minute same-instance dedupe; `alertId` is derived from the trigger, so a receiver can drop repeats by it. With the webhook unset each one returns `ALERT_RECEIVER_UNCONFIGURED` and is counted. Every distinct alert (its `dedupeKey`) is logged to stderr, so one alert never hides another; only the same alert repeating is held to one line per process per hour, with `unconfiguredSinceLastLog` — visible, not fatal. The spend stop measures **all** RunPod spend, so the RunPod embedder and reranker that retrieval calls count toward it, but this gate does not stop them: a retrieval runaway trips the stop and closes new uploads while its own spend continues. Retrieval is governed by the model-provider spend ledger and circuit; check `/api/internal/model-provider/reconcile` and the circuit before assuming OCR is the spender. A client that already holds a reservation but asks for its upload URL again after the stop is also refused; that reservation expires and is released by the ledger, it is not charged.

Before setting the stop: set `TAVONEL_RUNPOD_DAILY_COST_CAP_USD` first and do the one manual billing read in `RELEASE_ORDER.md` ("수동 단계 — RunPod billing 1회 확인"), with its receipt. The stop has never read RunPod billing in production; a wrong host, key scope or response shape makes every new reservation fail closed as `OCR_SPEND_UNVERIFIED`. Record too that RunPod's bucket boundary and billing update delay are acceptable for a stop: spend lands in the bucket late, so the stop can trip after the line, never before it.

A compile job that stays at the head without moving (for example a `global_collection` job left after its flag was turned off, which the worker skips without touching `updated_at`) holds the backlog age up and pages critical every slot. That page is true: the job is stuck. Settle or cancel it to clear the page.

With `TAVONEL_RUNPOD_DAILY_HARD_STOP_USD` unset (or zero, or not a number) nothing is ever refused for spend, which is the behaviour before 2026-11-10; deleting the variable is the rollback. Set it above the alert cap, so the cap pages before the stop refuses. The stop lifts by itself when RunPod's next billing day opens; to lift it sooner, raise or delete the variable and redeploy. With the cost cap unset the cost check reports `RUNPOD_COST_CAP_UNCONFIGURED` in the route's `watch` field and pages nobody.

A source that exhausts `max_retries` moves to `foundation-quarantine-dead-letter`, consumed by the CDR worker (`src/dead-letter.ts`): it writes `quarantine/{ws}/{doc}/dead-letter.json`, then settles at 0 credits with `QUEUE_RETRIES_EXHAUSTED` (`released`, or `operator_review` when R2 already holds a reading), and `/api/internal/billing/settle` pages that code (service `cdr`). A recorded CDR refusal is settled as the refusal instead, without this page. While the settlement endpoint itself is down there is no page: the receipt and the worker log line `"log":"dead_letter"` are the record, and the message is redelivered up to 100 times (about 16 hours) before the queue drops it.

End-to-end timing: the first remote MCP `search_world`/`ask_world` answer from an active World writes one internal receipt to `foundation_operations_receipts`, kind `e2e_timing` (`tavonel.e2e_timing.v1`: upload confirmed → ready → activated → first answer, seconds per hop, null where a record is missing), through the service_role-only `record_foundation_operations_receipt`. It is not in `enterprise_audit_events`, so a customer's audit export never carries it. Read it with `select * from public.foundation_operations_receipts where receipt_kind = 'e2e_timing' order by recorded_at desc` in the SQL editor.

A routing row below with no producer above is defined, not sent.

## External uptime monitor

The production smoke workflow asks for a run every 15 minutes, but GitHub runs scheduled workflows on a best-effort basis.
Measured on 2027-01-01 over the last 198 intervals between scheduled runs: shortest 2 h 53 min, median 6 h 52 min,
longest 26 h 20 min. It is a periodic check, not outage detection. With `OPERATIONS_ALERT_WEBHOOK_URL` unset it also pages
nobody; every run now says so in a warning and in its step summary.

Checklist for a monitor outside GitHub and Vercel (none is configured by this repository):

- [ ] `GET https://tavonel.com/api/healthz`: 200 and the body contains `"ok":true`. Every 1 to 5 minutes.
- [ ] `GET https://tavonel.com/api/readyz`: 200 (503 is not ready). Every 1 to 5 minutes.
- [ ] `GET https://tavonel.com/`: 200.
- [ ] `GET https://tavonel.com/api/mcp`: expect **405**, the healthy answer while the remote MCP is on (404 means off).
- [ ] Alert after 2 or 3 consecutive failures, and on recovery.
- [ ] TLS certificate and domain expiry notices.
- [ ] The alert reaches a phone a person reads; send one test alert and record who acknowledged it and when.
- [ ] Set the repository secret `OPERATIONS_ALERT_WEBHOOK_URL` and the deployment variable of the same name, then run
      "Production smoke" by hand with `origin` set to a bad host and confirm the page arrives.
- [ ] Record the monitor's name, owner and dashboard link here.

## Minimum routing

| Trigger                                       | Severity | Initial owner    | Escalation                             |
| --------------------------------------------- | -------- | ---------------- | -------------------------------------- |
| Public readiness false for 5 minutes          | critical | web on-call      | founder after 15 minutes               |
| CDR or RunPod terminal failure ratio above 5% | critical | pipeline on-call | disable intake if sustained 15 minutes |
| Queue oldest age above 10 minutes             | warning  | pipeline on-call | critical at 30 minutes                 |
| Billing webhook failures                      | critical | billing on-call  | suspend entitlement mutation           |
| Daily provider cost above budget              | warning  | founder          | critical at 120%                       |
| Monthly forecast above budget                 | warning  | founder          | review GPU concurrency and intake caps |

## Response

1. Acknowledge the alert and open an incident ID without customer content.
2. Follow the linked runbook and preserve timestamps, deployment IDs and provider request IDs.
3. For data integrity or tenant-isolation risk, disable affected writes before diagnosis.
4. Release credits for terminal failures through the credit-release runbook.
5. Resolve only after the triggering metric recovers and a synthetic check succeeds.
6. Retain the alert payload, acknowledgements, actions, recovery evidence and follow-up owner.

Creating an alert envelope is not evidence that Vercel, Cloudflare, Supabase or RunPod receiver configuration is live. Each receiver needs a real canary and acknowledgement receipt.
