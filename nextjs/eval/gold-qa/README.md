# `eval/gold-qa` — FinanceBench / LongMemEval_S / HotpotQA / EDGAR regression harness

Status: **IMPLEMENTED_NOT_PROVEN**. This harness makes no quality claim by itself. It adapts the
public FinanceBench, LongMemEval_S and HotpotQA shapes collected under
`C:\Users\yspow\work\tavonel-benchmarks\` and the EDGAR 10-K/10-Q starter manifest under
`eval/edgar_public/`, scores offline predictions or live Ask responses, and writes a report whose
rates carry denominators.

It is a deterministic proxy, not an LLM judge and not an entailment check. A row is `correct`
when the answer exactly matches, contains a short gold answer, matches a single-number gold
within tolerance (including percent/fraction variants), or reaches token F1 >= 0.8. The report
keeps exact-match, contains-gold, token F1, numeric match, evidence precision/recall/F1,
missing/abstained counts, latency, category breakdowns, and per-row metadata so the proxy can be
audited instead of trusted blindly. HotpotQA rows apply SQuAD answer normalization
(case/punctuation/articles) to exact match and token F1, and require token-boundary containment
so `no` does not match `not sure`.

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

HotpotQA accepts either:

- the local 150-question wrapper (`runs_20261213/hotpot_questions.json`, `{ questions: [...] }`),
- the publisher dev JSON array (`_id`, `supporting_facts`, `context`), or
- a local subset wrapper (`{ questions: [...] }` with `id`, `supporting_titles`, `context_titles`).

Evidence refs are the supporting titles. When `context` is present, `evidenceTexts` carries the
supporting sentences and `contextRefs` carries every context title; the local bundle wrapper has
titles only. The `category` is the HotpotQA `type` (`bridge` / `comparison`).

EDGAR accepts the pinned manifest `eval/edgar_public/manifest.json` (metadata only; filing bytes
are never read, downloaded or committed — `eval/edgar_public/cache/` is gitignored). Each question
becomes a gold row whose `id` is the `qid`, `question` is `prompt`, `category` is the question
`type`, evidence refs are the cited `doc_id`s, and the gold answer is derived from `expected`:
numeric/multi-numeric values with units, segment lists joined with commas, the comparison winner
and ratios, or an abstention expectation for `expected.kind = "abstain"`. For an abstention-control
question, a prediction is `correct` only when its `status` is exactly `abstained`, it carries no
`answer_value` or `values`, and neither its answer nor `answer_text` restates a value listed in
`expected.forbidden_values_as_fy2027_revenue`. An empty answer or `abstained: true` alone does not
count. Predictions may be ordinary prediction rows or the
`eval/edgar_public` `answers.json` shape (`{"results": [{"qid", "status", "answer_value",
"answer_unit", "values", "citations": [{"doc_id", ...}]}]}`); `qid` maps to the row id, structured
values are formatted into an answer string, and citation `doc_id`s become evidence refs.

EDGAR is **offline dry-run only**: `--live-base-url` is refused. This runner is a proxy and does
not enforce the suite's unit rule, `source_sha256`, or anchor/quote resolution; run
`node eval/edgar_public/check.mjs static` for the manifest H4 pin and
`node eval/edgar_public/check.mjs grade answers.json --no-doc-check` (or `--dir=cache/docs` with
the hash-verified filing HTML) for the authoritative EDGAR dry-run pass/fail.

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

EDGAR offline dry-run (no network, no filing bytes):

```powershell
node --experimental-strip-types eval/gold-qa/run_gold_qa.mjs `
  --dataset edgar `
  --input ../eval/edgar_public/manifest.json `
  --predictions C:\path\to\answers.json `
  --out eval\gold-qa\results\edgar-dry-run.json
```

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

The map reader accepts both the flat form and the LongMemEval draft shape:

```json
{
  "e61a7584": "collection-...",
  "b01defab": { "collection_id": "collection-...", "docs_dir": "pilot12-docs/b01defab", "document_count": 50 }
}
```

A `null` `collection_id` (as in an unfilled `collections-map.draft.json`) is an explicit miss: it
does not fall through to `--collection-id`, and the runner refuses the live run before the first
request, naming the unmapped or null-mapped question ids. A single HotpotQA collection can be
mapped by `--collection-id` or with `{"hotpotqa": "collection-..."}`.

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

The suite covers all four dataset adapters (including the EDGAR manifest and `answers.json`
wrapper, with its abstention-control pass/fail case), subset/full shapes, SQuAD normalization and
token-boundary containment for HotpotQA, numeric and percent matching, evidence scoring,
missing/abstained denominators, regression failure, collection-map parsing/resolution
(including draft nulls), live host policy, and Ask response mapping with a mocked fetch.
