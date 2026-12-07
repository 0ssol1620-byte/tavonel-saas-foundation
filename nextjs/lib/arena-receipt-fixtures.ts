import { createHash } from "node:crypto";

/*
  WO-RTR-17: FIXTURE receipts only (arena-receipt.v1). No real Arena receipt exists before RTR-14, and no number here is a
  measurement: every figure is invented to make the arithmetic checkable by hand. Test data, never imported by product code.

  The sealing below is written independently of the module under test on purpose: a fixture sealed by that module
  would prove the module agrees with itself. This is Core's receipt.py rule restated (sha256 over the sorted-key compact JSON of
  the body without receipt_digest; same_condition_key over the Python-default dump of the condition tuple).
*/

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Doc = Record<string, any>;

export const H = (char: string) => `sha256:${char.repeat(64)}`;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Doc;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
const digestOf = (doc: Doc) => {
  const { receipt_digest: _ignored, ...body } = doc;
  return `sha256:${createHash("sha256").update(canonical(body), "utf8").digest("hex")}`;
};
export const sealReceipt = <T extends Doc>(doc: T): T => ({ ...doc, receipt_digest: digestOf(doc) });

const AXIS = (verdict: string, id: string) => ({ verdict, register_entry_id: id, snapshot_sha256: null });
const NA = { code: AXIS("not_applicable", "r-code"), weights: AXIS("not_applicable", "r-weights"), dataset: AXIS("not_applicable", "r-dataset"), hosted: AXIS("not_applicable", "r-hosted") };

/** An unsealed arm receipt: the candidate (a hosted API model) or the incumbent (the native engine), both measured on stratum R. */
export function armBody(role: "candidate" | "incumbent"): Doc {
  const candidate = role === "candidate";
  return {
    schema_version: "arena-receipt.v1",
    kind: "arm_receipt",
    receipt_id: candidate ? "arena-arm-00000000000000c1" : "arena-arm-00000000000000a0",
    created_at: "2026-11-24T10:00:00Z",
    benchmark_id: "bench-fixture-h2",
    phase: "P3",
    run_status: "EXECUTED",
    candidate: candidate
      ? { registry_id: "fixture-model-x", provider_kind: "hosted_api", model_id: "vendor/model-x", revision: "2026-11-01", api_version: "2026-11-01",
        runtime: { version: "api", image_digest: null }, licences: { ...NA, hosted: AXIS("cleared_evaluation_only", "r-hosted-x") } }
      : { registry_id: "fixture-incumbent", provider_kind: "native", model_id: "native-engine", revision: "engine-3.9.2",
        api_version: null, runtime: { version: "3.9.2", image_digest: null }, licences: { ...NA } },
    conditions: {
      input_mode: "page_image_png",
      render: { dpi: 200, format: "png", spec_sha256: H("b") },
      prompt: { id: "prompt-1", sha256: H("2") },
      schema: { id: "schema-1", sha256: H("3") },
      normaliser: { id: "norm-1", sha256: H("6") },
      evaluator: { id: "eval-1", revision: "1", sha256: H("7") },
      price_snapshot: { id: candidate ? "price-x" : "price-cpu", sha256: candidate ? H("4") : H("5"), captured_at: "2026-11-19T00:00:00Z",
        basis: candidate ? "priced" : "no_marginal_cost_cpu" },
      decoding: { temperature: 0, max_output_tokens: 4096 },
    },
    corpus: { manifest_id: "manifest-h2", manifest_sha256: H("8"), split: "holdout", holdout_state: "opened_once", strata: ["R"], n_pages: 200, n_fields: 1000 },
    results: {
      pages_attempted: 200,
      pages_with_output: 195,
      // Both arms attempted all 200 pages. candidate: 20 semantic of 200 pages (10%), 5 operational (2.5%), false accept 10 of 950 accepted,
      // 940 of 1000 fields accepted exact; incumbent: 30 semantic of 200 (15%), 5 operational (2.5%), 20 of 950, 930 of 1000.
      trusted: candidate
        ? { fields_total: 1000, accepted_total: 950, accepted_exact: 940, false_accept: 10, held: 30, pages_trusted: 150 }
        : { fields_total: 1000, accepted_total: 950, accepted_exact: 930, false_accept: 20, held: 20, pages_trusted: 140 },
      failures: candidate
        ? { operational: { count: 5, reasons: { http_5xx: 5 } }, semantic: { count: 20, reasons: { refused: 12, empty_output: 8 } } }
        : { operational: { count: 5, reasons: { timeout: 5 } }, semantic: { count: 30, reasons: { wrong_output: 30 } } },
      cost: candidate
        ? { usd_billed: null, usd_derived: 9, usd_per_trusted_page: 0.06, denominator: "pages_trusted", basis: "derived_lower_bound" }
        : { usd_billed: null, usd_derived: 0, usd_per_trusted_page: 0, denominator: "pages_trusted", basis: "derived_lower_bound" },
      latency: { p50_s: 1.5, p95_s: 4.5 },
    },
    budget: { envelope_id: "ENV-FIXTURE", ledger_sha256: H("9"), usd_spent: candidate ? 9 : 0 },
    provenance: { git_sha: "a".repeat(40), runner_version: "runner-fixture-1", raw_outputs_manifest_sha256: H("c") },
  };
}

/** Python json.dumps default separators; null for an absent render pin. */
export function sameConditionKey(arms: Doc[]): string {
  const tuple = (arm: Doc) => `[${[arm.corpus?.manifest_sha256, arm.conditions?.schema?.sha256, arm.conditions?.normaliser?.sha256, arm.conditions?.evaluator?.sha256,
    arm.conditions?.render?.spec_sha256].map((part) => part ?? null).map((part) => (part === null ? "null" : JSON.stringify(part))).join(", ")}]`;
  return `sha256:${createHash("sha256").update(tuple(arms[0] as Doc), "utf8").digest("hex")}`;
}

type Edits = { candidate?: (doc: Doc) => void; incumbent?: (doc: Doc) => void; benchmark?: (doc: Doc) => void };

/**
 * A sealed benchmark receipt, its two sealed arms and the binding a contract would carry. `edits` run BEFORE sealing, so an edited
 * receipt is internally consistent (its digest is right) unless a test tampers with it afterwards.
 */
export function buildArena(edits: Edits = {}) {
  const candidate = armBody("candidate");
  const incumbent = armBody("incumbent");
  edits.candidate?.(candidate);
  edits.incumbent?.(incumbent);
  const arms = [sealReceipt(candidate), sealReceipt(incumbent)];
  const benchmarkBody: Doc = {
    schema_version: "arena-receipt.v1",
    kind: "benchmark_receipt",
    receipt_id: "arena-bench-00000000000000b1",
    created_at: "2026-11-26T00:00:00Z",
    benchmark_id: "bench-fixture-h2",
    same_condition_key: sameConditionKey(arms),
    preregistration: { id: "prereg-fixture", sha256: H("d"), frozen_at: "2026-11-20T00:00:00Z" },
    arms: arms.map((arm) => ({ receipt_id: arm.receipt_id, receipt_digest: arm.receipt_digest })),
    hypotheses: [{ id: "H1", outcome: "inconclusive" }],
    decision: { activation_eligible: true, reasons: ["fixture"], adr_required: false },
  };
  edits.benchmark?.(benchmarkBody);
  const benchmark = sealReceipt(benchmarkBody);
  return {
    evidence: { benchmark, arms },
    binding: {
      benchmarkReceiptId: benchmark.receipt_id as string,
      benchmarkReceiptDigest: benchmark.receipt_digest as string,
      candidateArmReceiptId: arms[0]?.receipt_id as string,
      incumbentArmReceiptId: arms[1]?.receipt_id as string,
      stratum: "R",
    },
  };
}
