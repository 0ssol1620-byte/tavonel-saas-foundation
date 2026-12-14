# `eval/gold-qa` — FinanceBench / LongMemEval_S regression harness

Status: **IMPLEMENTED_NOT_PROVEN**. This harness makes no quality claim by itself. It adapts the
public FinanceBench and LongMemEval_S shapes collected under
`C:\Users\yspow\work\tavonel-benchmarks\`, scores offline predictions or live Ask responses, and
writes a report whose rates carry denominators.

It is a deterministic proxy, not an LLM judge and not an entailment check. A row is `correct`
when the answer exactly matches, contains a short gold answer, matches a single-number gold
within tolerance (including percent/fraction variants), or reaches token F1 >= 0.8. The report
keeps exact-match, contains-gold, token F1, numeric match, evidence precision/recall/F1,
missing/abstained counts, latency, category breakdowns, and per-row metadata so the proxy can be
audited instead of trusted blindly.

## Inputs

FinanceBench accepts either:

- the publisher JSONL (`financebench_merged.jsonl`), or
- the local subset wrapper (`financebench/subsets/financebench_sample.json`, `{ items: [...] }`).

Evidence refs are `doc_name#page=<evidence_page_num>`.

LongMemEval_S accepts either:

- the full publisher JSON array (`longmemeval_s_cleaned.json`), including haystack sessions, or
- the local subset wrapper (`longmemeval/subsets/longmemeval_s_sample.json`, `{ questions: [...] }`).

Evidence refs are `answer_session_ids`. The subset intentionally omits haystack content, so it is
enough for offline scoring and question selection, but a live LongMemEval run still needs a
per-question World/collection mapping built from the full file.

Offline predictions may be a JSON array, `{ predictions: [...] }`, or JSONL. Each row needs an
`id` (or `question_id`) and an `answer` (or `prediction` / `response`). Optional fields:
`evidenceRefs`, `sessionIds`, `answer_session_ids`, `citations`, `abstained`, `status`,
`latencyMs`, `code`, `answerMode`, `retrievalPath`, and `routeClass`.

## Offline run

From `nextjs/`:

```powershell
node --experimental-strip-types eval/gold-qa/run_gold_qa.mjs `
  --dataset financebench `
  --input C:\Users\yspow\work\tavonel-benchmarks\financebench\subsets\financebench_sample.json `
  --predictions C:\path\to\predictions.jsonl `
  --out eval\gold-qa\results\financebench-sample.json
```

The JSON report and a Markdown sibling are written with `wx`: an existing report is never
overwritten. `--offset` and `--limit` select a deterministic slice for smoke runs.

## Live run

Live mode posts each question to `/api/v1/collections/{id}/ask`. The token comes from
`TAVONEL_EVAL_WORKSPACE_TOKEN` and is never written to the report.

```powershell
$env:TAVONEL_EVAL_WORKSPACE_TOKEN = "<redacted>"
node --experimental-strip-types eval/gold-qa/run_gold_qa.mjs `
  --dataset financebench `
  --input C:\Users\yspow\work\tavonel-benchmarks\financebench\subsets\financebench_sample.json `
  --live-base-url http://localhost:3000 `
  --collection-id collection-<32 hex> `
  --out eval\gold-qa\results\financebench-live.json
```

Use `--collections map.json` when questions need different collections. Lookup order is question
id, company, document name, category, then dataset; `--collection-id` is the fallback. This is
the shape LongMemEval needs when each question has its own World.

Host policy is fail-closed:

- loopback is allowed;
- any other host must be named exactly with `--allow-host`;
- non-loopback hosts must use HTTPS;
- production hosts are refused unless both `--allow-host <exact host>` and `--allow-production`
  are present.

An HTTP failure aborts the run instead of being scored as an abstention. HTTP 429 is retried up
to three times using `Retry-After` (capped at 60 seconds).

## Regression comparison

Pass a previous report with `--baseline`. The runner compares correct rate, mean token F1, and
evidence F1; it also fails when the dataset, selected question count, or source SHA-256 changes.
The default allowed drop is 0.02 (two percentage points), adjustable with `--max-drop`.
Regression failure exits with status 2 after writing/printing the report.

```powershell
node --experimental-strip-types eval/gold-qa/run_gold_qa.mjs `
  --dataset longmemeval `
  --input C:\Users\yspow\work\tavonel-benchmarks\longmemeval\subsets\longmemeval_s_sample.json `
  --predictions C:\path\to\predictions.jsonl `
  --baseline eval\gold-qa\results\longmemeval-baseline.json `
  --max-drop 0.02 `
  --out eval\gold-qa\results\longmemeval-current.json
```

## Tests

```powershell
npx vitest run eval/gold-qa/metrics.test.ts
```

The suite covers both dataset adapters, subset/full shapes, numeric and percent matching,
evidence scoring, missing/abstained denominators, regression failure, live host policy, and Ask
response mapping with a mocked fetch.
