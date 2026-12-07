import { createHash } from "node:crypto";

import rawSchema from "./contracts/arena-receipt.v1.schema.json";

/*
  WO-RTR-17 (WO-E-ARN-2 consumer): the Foundation side of the Arena receipt contract (arena-receipt.v1). Pure; no I/O. INTERNAL ONLY:
  nothing here is a public DTO, and a refusal names a CODE, never a receipt field, rate, margin or cost.

  The page-router activation gate asks one question of this module: does this benchmark receipt, with the arm receipts it names,
  support routing the candidate arm instead of the incumbent arm, for ONE stratum? Everything the receipt can be checked against is
  recomputed here from its own counts; nothing it says about itself is trusted:
    - the receipt is validated against the pinned schema (a copy of Core's, pinned by sha256 in arena-receipt-schema-pin.test.ts) and
      its receipt_digest is recomputed over the canonical body (the same bytes Core's receipt.py hashes);
    - `decision.activation_eligible` is a CLAIM. It is never read to allow anything. Eligibility is recomputed from the arms (run
      status, holdout state, licence axis, price basis, legacy pins); a claim the recomputation does not support is refused;
    - every rate is a count over a named denominator; operational and semantic failures are separate buckets that are never summed
      (reasons must add up to each bucket's own count; a merged or extra bucket does not satisfy the schema);
    - the arms must come from ONE benchmark (same benchmark_id, same condition tuple, frozen before they ran), cover exactly the
      one stratum the contract names (a pooled arm has no per-stratum rate), and the candidate may not be worse than the incumbent on
      the semantic-failure rate or the false-accept rate, nor have a higher operational-failure rate, nor cover fewer fields exactly. All of
  these compare counts over the SAME denominators (both arms attempted every page of one corpus); each has its own refusal code and none
  offsets another.
  UNCALIBRATED: the "not worse" comparison is the ladder's rule ("a benchmark says the new path is not worse", CLAUDE.md) with a
  margin of exactly zero on point estimates. No margin, interval or threshold here is calibrated; the preregistered H1-H5 margins
  (RTR-11b) are not read, and nothing here lets a receipt authorise anything the rollback bound and the canary do not also allow.
*/

/** sha256 of the canonical serialisation of the imported schema (sorted keys, compact). A different schema is a different contract. */
export const ARENA_SCHEMA_CANONICAL_SHA256 = "sha256:c4ddcdb18da1304b9c22094ce38d2a16d3be1dcbe3e2d90b826af27222f18eb5";

export type ArenaRefusal =
  | "ARENA_SCHEMA_PIN_MISMATCH"
  | "ARENA_RECEIPT_MISSING"
  | "ARENA_BINDING_INVALID"
  | "ARENA_RECEIPT_SCHEMA_INVALID"
  | "ARENA_NUMBER_NOT_CANONICAL"
  | "ARENA_DIGEST_MISMATCH"
  | "ARENA_ARM_MISSING"
  | "ARENA_ARM_NOT_IN_BENCHMARK"
  | "ARENA_CROSS_BENCHMARK"
  | "ARENA_NOT_SAME_CONDITION"
  | "ARENA_TIMESTAMP_INVALID"
  | "ARENA_NOT_FROZEN_BEFORE_RUN"
  | "ARENA_REPLAY_ARM"
  | "ARENA_MIXED_TRANSPORT"
  | "ARENA_PIN_INVALID"
  | "ARENA_COUNTS_INCONSISTENT"
  | "ARENA_FAILURE_BUCKETS_MERGED"
  | "ARENA_WRONG_STRATUM"
  | "ARENA_STRATUM_POOLED"
  | "ARENA_NOT_ELIGIBLE"
  | "ARENA_CLAIM_UNSUPPORTED"
  | "ARENA_RATE_UNDEFINED"
  | "ARENA_DENOMINATOR_MISMATCH"
  | "ARENA_CANDIDATE_WORSE"
  | "ARENA_OPERATIONAL_WORSE"
  | "ARENA_COVERAGE_WORSE";

/** What the contract names: ONE benchmark receipt (by id and digest), ONE candidate arm, ONE incumbent arm and ONE stratum. */
export type ArenaBinding = {
  benchmarkReceiptId: string;
  benchmarkReceiptDigest: string;
  candidateArmReceiptId: string;
  incumbentArmReceiptId: string;
  stratum: string;
};

/** The benchmark receipt and the arm receipts it names, exactly as stored. Untrusted until evaluateArenaReceipt says otherwise. */
export type ArenaEvidence = { benchmark: unknown; arms: readonly unknown[] };

/** A rate is its counts. `rate` is null when the denominator is 0; nothing divides by zero. */
export type ArenaRate = { numerator: number; denominator: number; rate: number | null };
export type ArenaArmRates = {
  /** pages with a semantic failure / pages attempted */
  semanticFailure: ArenaRate;
  /** pages with an operational failure / pages attempted. Kept apart; never added to the semantic rate. */
  operationalFailure: ArenaRate;
  /** accepted fields that were not exact / accepted fields */
  falseAccept: ArenaRate;
  /** accepted exact fields / fields in the corpus */
  acceptedExact: ArenaRate;
};

export type ArenaVerdict =
  | {
      ok: true;
      benchmarkId: string;
      createdAt: string;
      candidatePin: { modelId: string; modelRevision: string; inputMode: string; promptSha256: string; schemaSha256: string; priceSnapshotSha256: string };
      candidate: ArenaArmRates;
      incumbent: ArenaArmRates;
      /** Label, not a measurement: no margin here is calibrated. */
      calibration: "UNCALIBRATED";
    }
  | { ok: false; code: ArenaRefusal };

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);

/* ------------------------------------------------------------------ canonical bytes (Core receipt.py canonical()) */

const utf8 = (text: string) => Buffer.from(text, "utf8");
/** Python json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=False): keys sorted by code point (= UTF-8 byte order). */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObj(value)) {
    const keys = Object.keys(value).sort((a, b) => Buffer.compare(utf8(a), utf8(b)));
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
const sha256 = (text: string) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

/** The receipt_digest Core would write: sha256 over the canonical body without the digest field. */
export function arenaReceiptDigest(receipt: Obj): string {
  const { receipt_digest: _digest, ...body } = receipt;
  return sha256(canonical(body));
}

/** Python repr() and JS String() disagree on exponent form and on 1.0; Core refuses both, so a digest can cross the two runtimes. */
function numberErrors(node: unknown): boolean {
  if (typeof node === "number") return !Number.isFinite(node) || (!Number.isInteger(node) && /e/i.test(String(node)));
  if (Array.isArray(node)) return node.some(numberErrors);
  if (isObj(node)) return Object.values(node).some(numberErrors);
  return false;
}

/* ------------------------------------------------------------------ a JSON Schema 2020-12 subset, enough for this schema */

const SUPPORTED = new Set(["$schema", "$id", "title", "description", "type", "required", "properties", "additionalProperties", "oneOf", "$defs",
  "$ref", "enum", "const", "pattern", "minLength", "minimum", "minItems", "items", "format"]);
const SCHEMA = rawSchema as unknown as Obj;

function typeOk(type: string, value: unknown): boolean {
  switch (type) {
    case "object": return isObj(value);
    case "array": return Array.isArray(value);
    case "string": return typeof value === "string";
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "number": return typeof value === "number" && Number.isFinite(value);
    default: throw new Error(`unsupported type ${type}`);
  }
}

/** Errors (empty = valid). Throws on a keyword this subset does not implement, so a changed schema can never be half-checked. */
function validateNode(value: unknown, schema: Obj, path: string, depth = 0): string[] {
  if (depth > 40) throw new Error("schema nesting");
  for (const key of Object.keys(schema)) if (!SUPPORTED.has(key)) throw new Error(`unsupported keyword ${key}`);
  if (typeof schema.$ref === "string") {
    const match = /^#\/\$defs\/([A-Za-z0-9_]+)$/.exec(schema.$ref);
    const target = match ? (SCHEMA.$defs as Obj)[match[1] as string] : undefined;
    if (!isObj(target)) throw new Error(`unresolved ${schema.$ref}`);
    return validateNode(value, target, path, depth + 1);
  }
  const errors: string[] = [];
  const types = schema.type === undefined ? null : Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
  if (types !== null && !types.some((type) => typeOk(type, value))) return [`${path}: type`];
  if (schema.const !== undefined && value !== schema.const) errors.push(`${path}: const`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) errors.push(`${path}: enum`);
  if (typeof value === "string") {
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: pattern`);
    if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push(`${path}: minLength`);
  }
  if (typeof value === "number" && typeof schema.minimum === "number" && value < schema.minimum) errors.push(`${path}: minimum`);
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(`${path}: minItems`);
    if (isObj(schema.items)) value.forEach((item, index) => errors.push(...validateNode(item, schema.items as Obj, `${path}/${index}`, depth + 1)));
  }
  if (isObj(value)) {
    const properties = isObj(schema.properties) ? schema.properties : {};
    for (const key of (schema.required as string[] | undefined) ?? []) if (!(key in value)) errors.push(`${path}/${key}: required`);
    for (const [key, child] of Object.entries(value)) {
      if (key in properties) errors.push(...validateNode(child, properties[key] as Obj, `${path}/${key}`, depth + 1));
      else if (schema.additionalProperties === false) errors.push(`${path}/${key}: additionalProperties`);
      else if (isObj(schema.additionalProperties)) errors.push(...validateNode(child, schema.additionalProperties, `${path}/${key}`, depth + 1));
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = (schema.oneOf as Obj[]).filter((branch) => validateNode(value, branch, path, depth + 1).length === 0).length;
    if (matches !== 1) errors.push(`${path}: oneOf`);
  }
  return errors;
}

/** Test seam: the same validator, over a schema the caller supplies. It must refuse (throw on) anything it does not implement. */
export const arenaSchemaCheck = (value: unknown, schema: Obj): string[] => validateNode(value, schema, "");

let pinChecked: boolean | undefined;
const schemaPinned = () => (pinChecked ??= sha256(canonical(SCHEMA)) === ARENA_SCHEMA_CANONICAL_SHA256);

/* ------------------------------------------------------------------ Core's semantic checks, restated (receipt.py) */

type Arm = {
  receipt_id: string; created_at: string; benchmark_id: string; run_status: string; legacy_unpinned?: string[];
  candidate: { provider_kind: string; model_id: string; revision: string; api_version?: string | null;
    runtime: { image_digest: string | null }; licences: Record<string, { verdict: string }> };
  conditions: { input_mode: string; render?: { spec_sha256?: string }; prompt: { sha256: string }; schema: { sha256: string };
    normaliser: { sha256: string }; evaluator: { sha256: string }; price_snapshot: { sha256: string; basis: string; captured_at: string } };
  corpus: { manifest_sha256: string; split: string; holdout_state: string; strata: string[]; n_pages: number; n_fields: number };
  results: {
    pages_attempted: number; pages_with_output: number;
    trusted: { fields_total: number; accepted_total: number; accepted_exact: number; false_accept: number; held: number; pages_trusted: number };
    failures: Record<"operational" | "semantic", { count: number; reasons: Record<string, number> }>;
    cost: { usd_billed: number | null; usd_derived: number; usd_per_trusted_page: number | null; basis: string };
  };
  budget: { ledger_sha256: string | null; usd_spent: number };
  provenance: { raw_outputs_manifest_sha256: string | null };
};

const ALIAS = /(^|[-_.:@/])(latest|stable|main|master|head|default|current)($|[-_.:@/])/i;
const HEX_REVISION = /^[0-9a-f]{40,64}$/;
const UNRECORDED_SHA = `sha256:${"0".repeat(64)}`;

function pinInvalid(arm: Arm): boolean {
  const { candidate: cand, conditions: cond } = arm;
  if (ALIAS.test(cand.revision) || ALIAS.test(cand.model_id)) return true;
  if (cand.provider_kind === "self_hosted" && (!HEX_REVISION.test(cand.revision) || cand.runtime.image_digest === null)) return true;
  if (cand.provider_kind === "hosted_api" && !cand.api_version) return true;
  if (cond.input_mode === "page_image_png" && !cond.render?.spec_sha256) return true;
  if (cand.provider_kind === "subscription" && cond.price_snapshot.basis !== "unpriced_subscription") return true;
  // The sentinel for "this pin was not recorded" belongs to a replay of frozen outputs, which a benchmark never contains.
  return JSON.stringify(cond).includes(UNRECORDED_SHA);
}

/** The arithmetic Core checks on every arm; false means the counts do not add up. */
function countsConsistent(arm: Arm): boolean {
  const { trusted: t, cost: c } = arm.results;
  const { corpus: corp, results: res } = arm;
  const ok = t.accepted_exact <= t.accepted_total && t.accepted_total <= t.fields_total && t.false_accept === t.accepted_total - t.accepted_exact
    && t.accepted_total + t.held <= t.fields_total && t.fields_total === corp.n_fields
    && res.pages_with_output <= res.pages_attempted && res.pages_attempted <= corp.n_pages
    && (c.usd_per_trusted_page === null || (t.pages_trusted > 0 && Math.abs(c.usd_per_trusted_page - c.usd_derived / t.pages_trusted) <= 1e-6))
    && (c.basis !== "billed" || c.usd_billed !== null)
    && !(arm.conditions.price_snapshot.basis === "unpriced_subscription" && c.usd_per_trusted_page !== null)
    && !(arm.run_status === "EXECUTED" && (arm.budget.ledger_sha256 === null || arm.provenance.raw_outputs_manifest_sha256 === null))
    && !(corp.split === "holdout" && corp.holdout_state === "not_applicable");
  return ok;
}

/** Operational and semantic are different problems; each bucket's reasons must add up to ITS OWN count, nothing borrowed from the other. */
function bucketsSeparate(arm: Arm): boolean {
  return (["operational", "semantic"] as const).every((name) => {
    const bucket = arm.results.failures[name];
    return Object.values(bucket.reasons).reduce((sum, n) => sum + n, 0) === bucket.count;
  });
}

/** Core activation_blockers(), recomputed. Empty means this arm does not block activation. */
function activationBlockers(arm: Arm): string[] {
  const blockers: string[] = [];
  if (arm.run_status !== "EXECUTED") blockers.push("run_status");
  if ((arm.legacy_unpinned ?? []).length > 0) blockers.push("legacy_unpinned");
  if (arm.corpus.split !== "holdout") blockers.push("not_holdout");
  if (arm.corpus.holdout_state === "spent") blockers.push("holdout_spent");
  const axes = arm.candidate.licences;
  if (arm.candidate.provider_kind !== "native" && !["weights", "hosted", "code"].some((key) => axes[key]?.verdict === "cleared_evaluation_only")) {
    blockers.push("no_licence_axis_cleared");
  }
  if (arm.conditions.price_snapshot.basis === "unpriced_subscription") blockers.push("unpriced");
  return blockers;
}

/** Core same_condition_key(): the tuple is dumped with Python json.dumps defaults (", " and ": "), None as null. */
function sameConditionKey(arms: readonly Arm[]): string | null {
  const tuples = new Set(arms.map((arm) => `[${[arm.corpus.manifest_sha256, arm.conditions.schema.sha256, arm.conditions.normaliser.sha256,
    arm.conditions.evaluator.sha256, arm.conditions.render?.spec_sha256 ?? null].map((part) => (part === null ? "null" : JSON.stringify(part))).join(", ")}]`));
  return tuples.size === 1 ? sha256([...tuples][0] as string) : null;
}

/**
 * A real calendar instant in UTC, as epoch ms, or null. Date.parse alone is not enough: it is lenient ("2026-11-28", "Nov 28 2026") and
 * the schema's own pattern admits "2026-99-99T99:99:99Z"; a NaN then makes every comparison false, which reads as "in order". So the
 * text must be YYYY-MM-DDTHH:MM:SS[.f]Z and must survive a round trip through the calendar (no 02-30, no 24:00, no 60 seconds).
 */
export function strictInstant(value: unknown): number | null {
  const match = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/.exec(value) : null;
  if (match === null) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const millis = Number((match[7] ?? "").slice(0, 3).padEnd(3, "0"));
  const at = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis));
  const roundTrips = at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day
    && at.getUTCHours() === hour && at.getUTCMinutes() === minute && at.getUTCSeconds() === second;
  return roundTrips ? at.getTime() : null;
}

const rate = (numerator: number, denominator: number): ArenaRate => ({ numerator, denominator, rate: denominator > 0 ? numerator / denominator : null });
function ratesOf(arm: Arm): ArenaArmRates {
  const { results: r } = arm;
  return {
    semanticFailure: rate(r.failures.semantic.count, r.pages_attempted),
    operationalFailure: rate(r.failures.operational.count, r.pages_attempted),
    falseAccept: rate(r.trusted.false_accept, r.trusted.accepted_total),
    acceptedExact: rate(r.trusted.accepted_exact, r.trusted.fields_total),
  };
}
/** a/b > c/d on counts, without a division. Both denominators are positive when this is called. */
const rateAbove = (a: ArenaRate, b: ArenaRate) => a.numerator * b.denominator > b.numerator * a.denominator;

const SHA = /^sha256:[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,200}$/;
const STRATUM = /^[A-Za-z0-9._:-]{1,64}$/;
const bindingValid = (value: unknown): value is ArenaBinding => isObj(value)
  && ["benchmarkReceiptId", "candidateArmReceiptId", "incumbentArmReceiptId"].every((key) => typeof value[key] === "string" && ID.test(value[key] as string))
  && typeof value.benchmarkReceiptDigest === "string" && SHA.test(value.benchmarkReceiptDigest)
  && typeof value.stratum === "string" && STRATUM.test(value.stratum)
  && value.candidateArmReceiptId !== value.incumbentArmReceiptId;

const refuse = (code: ArenaRefusal): ArenaVerdict => ({ ok: false, code });

/** Structure, number form and digest of one receipt, in that order. Returns the refusal, or null. */
function receiptFault(receipt: unknown, kind: "benchmark_receipt" | "arm_receipt"): ArenaRefusal | null {
  if (!isObj(receipt) || receipt.kind !== kind) return "ARENA_RECEIPT_SCHEMA_INVALID";
  if (validateNode(receipt, { $ref: `#/$defs/${kind}` }, "").length > 0) return "ARENA_RECEIPT_SCHEMA_INVALID";
  if (numberErrors(receipt)) return "ARENA_NUMBER_NOT_CANONICAL";
  if (receipt.receipt_digest !== arenaReceiptDigest(receipt)) return "ARENA_DIGEST_MISMATCH";
  return null;
}

/**
 * Does this evidence support the candidate arm over the incumbent arm for the named stratum? Never throws; anything unreadable is a
 * refusal. Order: schema pin, binding, the benchmark receipt, its arms (one by one), then the facts that join them.
 */
export function evaluateArenaReceipt(bindingInput: unknown, evidenceInput: unknown): ArenaVerdict {
  try {
    if (!schemaPinned()) return refuse("ARENA_SCHEMA_PIN_MISMATCH");
    if (!isObj(evidenceInput) || !isObj(evidenceInput.benchmark) || !Array.isArray(evidenceInput.arms)) return refuse("ARENA_RECEIPT_MISSING");
    if (!bindingValid(bindingInput)) return refuse("ARENA_BINDING_INVALID");
    const binding = bindingInput;
    const bench = evidenceInput.benchmark;
    const fault = receiptFault(bench, "benchmark_receipt");
    if (fault !== null) return refuse(fault);
    if (bench.receipt_id !== binding.benchmarkReceiptId || bench.receipt_digest !== binding.benchmarkReceiptDigest) return refuse("ARENA_DIGEST_MISMATCH");

    const refs = bench.arms as { receipt_id: string; receipt_digest: string }[];
    const names = refs.map((ref) => ref.receipt_id);
    if (new Set(names).size !== names.length) return refuse("ARENA_ARM_MISSING");
    if (!names.includes(binding.candidateArmReceiptId) || !names.includes(binding.incumbentArmReceiptId)) return refuse("ARENA_ARM_NOT_IN_BENCHMARK");
    const supplied = evidenceInput.arms.filter(isObj);
    const arms: Arm[] = [];
    for (const ref of refs) {
      const arm = supplied.find((candidate) => candidate.receipt_id === ref.receipt_id);
      if (arm === undefined) return refuse("ARENA_ARM_MISSING");
      if (arm.receipt_digest !== ref.receipt_digest) return refuse("ARENA_DIGEST_MISMATCH");
      const armFault = receiptFault(arm, "arm_receipt");
      if (armFault !== null) return refuse(armFault);
      arms.push(arm as unknown as Arm);
    }

    if (arms.some((arm) => arm.benchmark_id !== bench.benchmark_id)) return refuse("ARENA_CROSS_BENCHMARK");
    if (arms.some((arm) => arm.run_status === "REPLAY_OF_FROZEN")) return refuse("ARENA_REPLAY_ARM");
    // Every instant the gate reads or orders must be real BEFORE any comparison: NaN compares false, which would read as "in order".
    const frozenAt = strictInstant((bench.preregistration as { frozen_at: string }).frozen_at);
    const instants = [strictInstant(bench.created_at), ...arms.map((arm) => strictInstant(arm.created_at)),
      ...arms.map((arm) => strictInstant(arm.conditions.price_snapshot.captured_at))];
    if (frozenAt === null || instants.some((at) => at === null)) return refuse("ARENA_TIMESTAMP_INVALID");
    if (arms.some((arm) => !((strictInstant(arm.created_at) as number) > frozenAt))) return refuse("ARENA_NOT_FROZEN_BEFORE_RUN");
    if (new Set(arms.map((arm) => arm.candidate.provider_kind === "subscription")).size > 1) return refuse("ARENA_MIXED_TRANSPORT");
    if (sameConditionKey(arms) !== bench.same_condition_key) return refuse("ARENA_NOT_SAME_CONDITION");
    if (arms.some(pinInvalid)) return refuse("ARENA_PIN_INVALID");
    if (!arms.every(bucketsSeparate)) return refuse("ARENA_FAILURE_BUCKETS_MERGED");
    if (!arms.every(countsConsistent)) return refuse("ARENA_COUNTS_INCONSISTENT");

    // The claim is read only to be contradicted: eligibility is the arms', recomputed.
    const blockers = arms.flatMap(activationBlockers);
    if ((bench.decision as { activation_eligible: boolean }).activation_eligible === true && blockers.length > 0) return refuse("ARENA_CLAIM_UNSUPPORTED");
    if (blockers.length > 0) return refuse("ARENA_NOT_ELIGIBLE");

    const candidate = arms.find((arm) => arm.receipt_id === binding.candidateArmReceiptId) as Arm;
    const incumbent = arms.find((arm) => arm.receipt_id === binding.incumbentArmReceiptId) as Arm;
    for (const arm of [candidate, incumbent]) {
      if (arm.corpus.strata.length !== 1) return refuse("ARENA_STRATUM_POOLED");
      if (arm.corpus.strata[0] !== binding.stratum) return refuse("ARENA_WRONG_STRATUM");
    }
    const candidateRates = ratesOf(candidate);
    const incumbentRates = ratesOf(incumbent);
    const compared = [candidateRates.semanticFailure, incumbentRates.semanticFailure, candidateRates.falseAccept, incumbentRates.falseAccept];
    if (compared.some((entry) => entry.denominator === 0)) return refuse("ARENA_RATE_UNDEFINED");
    // Same pages: a rate is only comparable over the same denominator set. Both arms must have attempted EVERY page of one corpus (a
    // stated minimum coverage would be a new receipt field; the contract has none, so the minimum is the whole corpus). 0 of 1 is not 30 of 200.
    if (candidate.corpus.n_pages !== incumbent.corpus.n_pages || candidate.corpus.n_fields !== incumbent.corpus.n_fields
        || candidate.results.pages_attempted !== candidate.corpus.n_pages || incumbent.results.pages_attempted !== incumbent.corpus.n_pages) {
      return refuse("ARENA_DENOMINATOR_MISMATCH");
    }
    // Four separate questions, each its own code, none offsetting another: semantic, then operational, then coverage.
    if (rateAbove(candidateRates.semanticFailure, incumbentRates.semanticFailure) || rateAbove(candidateRates.falseAccept, incumbentRates.falseAccept)) {
      return refuse("ARENA_CANDIDATE_WORSE");
    }
    if (rateAbove(candidateRates.operationalFailure, incumbentRates.operationalFailure)) return refuse("ARENA_OPERATIONAL_WORSE");
    if (rateAbove(incumbentRates.acceptedExact, candidateRates.acceptedExact)) return refuse("ARENA_COVERAGE_WORSE");
    return {
      ok: true,
      benchmarkId: bench.benchmark_id as string,
      createdAt: bench.created_at as string,
      candidatePin: {
        modelId: candidate.candidate.model_id, modelRevision: candidate.candidate.revision, inputMode: candidate.conditions.input_mode,
        promptSha256: candidate.conditions.prompt.sha256, schemaSha256: candidate.conditions.schema.sha256,
        priceSnapshotSha256: candidate.conditions.price_snapshot.sha256,
      },
      candidate: candidateRates,
      incumbent: incumbentRates,
      calibration: "UNCALIBRATED",
    };
  } catch {
    return refuse("ARENA_RECEIPT_SCHEMA_INVALID");
  }
}
