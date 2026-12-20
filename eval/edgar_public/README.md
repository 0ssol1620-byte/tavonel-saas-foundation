# TAVONEL public EDGAR 10-K/10-Q starter suite (0.2.0-draft)

Draft, unpublished. 10 questions over 8 SEC EDGAR primary documents. No FinanceBench content.
Source of `manifest.json`: the JSON block of `edgar_public_suite_plan_20261219.md`.

Requires Node 22+, no dependencies.

```sh
node check.mjs static                 # offline: structure + grader self-test
node check.mjs xbrl                   # expected values vs SEC companyfacts
SEC_USER_AGENT="<name> <contact email>" node check.mjs docs   # bytes, SHA-256, anchors
node check.mjs grade answers.json     # grade a runner's output (needs verified documents)
```

Run docs successfully before each live grade using the same directory. Use
`node check.mjs docs --offline` for replay only. Cache files retain raw responses.
For edgar-path-v1, document lengths, digests and citation source_sha256 exclude
only the terminal script path after its leading slash. See filingBytes for the
exact grammar. Raw sizes and hashes appear in docs output.

## Manifest hash (H4)

`manifest_sha256` = SHA-256 of the UTF-8 bytes of `manifest.json` after RFC 8785 (JCS)
canonicalization, so formatting and key order do not change it. The expected value is pinned in
`manifest.jcs.sha256`; every command stops on a mismatch or a duplicate key. The pin detects an
unintended edit only. Anyone who can edit both files can change both, so compare it with the value
in a published receipt. Change the pin only together with `suite_version`.

PowerShell: `$env:SEC_USER_AGENT="<name> <contact email>"; node check.mjs docs`

## answers.json

```json
{"results": [
  {"qid": "EP-01", "status": "answered", "answer_value": 478834, "answer_unit": "USD millions",
   "citations": [{"doc_id": "D01", "source_sha256": "<manifest hash>", "quote": "Total net sales"}]}
]}
```

- `status`: `answered`, `abstained` or `error`.
- EP-06: `values` is a list of segment names.
- EP-07: `values` = `{winner, AAPL_rd_pct, MSFT_rd_pct, difference_pp}`.
- EP-09: `values` = `{google_cloud_revenue_q3_2026: {value, unit}, google_cloud_revenue_yoy_growth_pct: {value, unit}}`.
- A question passes only with a correct value and a citation for every evidence document.

## Gold QA offline dry-run

`nextjs/eval/gold-qa/run_gold_qa.mjs` accepts `--dataset edgar --input eval/edgar_public/manifest.json`
and an `answers.json` (or generic prediction rows) as `--predictions`. It reads only the manifest,
never filing bytes, refuses `--live-base-url`, and writes a proxy report. `check.mjs` remains the
authoritative grader for units, `source_sha256` and anchor quotes; use `check.mjs static` for the H4
pin and `check.mjs grade answers.json --no-doc-check` (or `--dir=cache/docs`) for the dry-run pass.

```sh
node --experimental-strip-types nextjs/eval/gold-qa/run_gold_qa.mjs \
  --dataset edgar --input eval/edgar_public/manifest.json \
  --predictions answers.json --out eval/gold-qa/results/edgar-dry-run.json
```

## Limits

- `pageNumber1`/`bbox1000` are not compiled, so they are not checked. HTML ingest vs pinned
  HTML-to-PDF render is still undecided (OPEN-1).
- A quote passes if it holds an anchor token and occurs in the document. This does not prove
  the quoted span supports the answer.
- No receipts or signatures yet. n=10.
- Not legal advice. Human gold review and founder/legal sign-off are pending before publication.
