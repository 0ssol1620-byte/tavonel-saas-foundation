import { createHash } from "node:crypto";

/*
  J07: is a pair of disagreeing claims a contradiction, a revision update, or a difference of scope?

  ADVISORY ONLY. The verdict is a review label. This module imports no store and returns data: nothing
  merges, deletes, supersedes or re-ranks a claim or a revision, and no release gate reads it.

  TAVONEL_JEV_J07_MODE, default off: off computes nothing; shadow classifies and logs one line of hashes
  and counters. Anything else reads as off. There is no enforcing mode.

  Gateway order, as in workers/foundation-ocr-gpu/jev_decision_gateway.py:
    G7 kill switch -> structural rules (no model, nothing leaves the process) -> G0 admission -> G1 pin
    -> one call -> G2 top-1 + margin -> G5 fail to `uncertain`. G6: no re-ask. G8: every result carries
    its cost, and unknown spend is -1, not 0.

  NO JUDGE IS WIRED. A judge needs a provider, a data-transfer policy for claim text and a spend
  reservation, all open. THRESHOLDS ARE UNCALIBRATED and default to null, so even a wired judge
  yields `uncertain` until someone measures them. No confidence is ever reported as high.
*/

export const J07_SCHEMA = "tavonel.jev_j07_pair_verdict.v1" as const;
export const J07_EVENT = "tavonel.jev_j07_shadow.v1" as const;
export const J07_TIMEOUT_MS = 10_000;
export const J07_MAX_CLAIM_CHARS = 4_000;
const PROB_SUM_TOLERANCE = 0.01;

const LABELS = ["contradiction", "revision_update", "scope_difference"] as const;
export type J07Label = (typeof LABELS)[number];
export type J07Verdict = J07Label | "uncertain";
export type J07Band = "medium" | "low" | "none";
export type J07State = "DISABLED" | "DECIDED" | "REFUSED" | "FAILED";
export type J07Reason =
  | "G7_KILL_SWITCH_OFF" | "INPUT_INVALID" | "IDENTICAL_TEXT"
  | "SCOPE_KEY_DIFFERS" | "PERIOD_DIFFERS" | "SAME_LINEAGE_LATER_REVISION" | "SAME_SCOPE_DISAGREEMENT"
  | "NO_JUDGE" | "G0_PRIVACY_REFUSED_OR_UNKNOWN" | "G0_INJECTION_SUSPECT_OR_UNKNOWN" | "G0_NO_CAP_RESERVATION"
  | "G1_PIN_INVALID" | "G2_THRESHOLD_UNCALIBRATED" | "G2_BAD_PROBABILITY" | "G2_BELOW_THRESHOLD"
  | "POLICY_NO_REVISION_ORDER" | "MODEL_VERDICT" | "JUDGE_REFUSED" | "JUDGE_FAILED" | "G8_SPEND_UNKNOWN"
  | "INTERNAL_ERROR";

export type J07Claim = Readonly<{
  id: string;
  text: string;
  /** The logical source. Two versions of one file share it. */
  documentId: string;
  /** Position in that document's version order; absent when unknown. Never compared across documents. */
  revision?: number;
  /** Declared scope such as subject, period, region, unit. Never guessed here. */
  scope?: Readonly<Record<string, string>>;
}>;

export type J07Pair = Readonly<{
  a: J07Claim;
  b: J07Claim;
  /** The Core's own reason on a `contradicts` edge. */
  coreReason?: "numeric_disagreement" | "polarity_disagreement";
}>;

export type J07Thresholds = Readonly<{ top1Min: number | null; marginMin: number | null }>;
export const J07_THRESHOLDS: J07Thresholds = Object.freeze({ top1Min: null, marginMin: null });

export type J07Pin = Readonly<{
  modelId: string;
  promptSha256: string;
  schemaSha256: string;
  priceSnapshot: Readonly<{ date: string; revision: string; promptUsdPerToken: number; completionUsdPerToken: number }>;
}>;

export type J07Judge = Readonly<{
  /** Admission facts about the source text. Only a confirmed `false` for all three admits a call. */
  private?: boolean;
  sensitive?: boolean;
  injectionSuspect?: boolean;
  capReservationId?: string;
  pin?: J07Pin;
  judge: (
    input: Readonly<{ a: J07Claim; b: J07Claim }>,
    signal: AbortSignal,
  ) => Promise<
    | { ok: true; probabilities: Readonly<Record<string, unknown>>; responseModel: string; inputTokens: number; outputTokens: number }
    | { ok: false }
  >;
  timeoutMs?: number;
}>;

export type J07Cost = Readonly<{
  calls: 0 | 1;
  inputTokens: number;
  outputTokens: number;
  /** -1: a call was made and its price is unknown. */
  spendMicroUsd: number;
  capReservationId: string | null;
}>;

export type J07Result = Readonly<{
  schema: typeof J07_SCHEMA;
  advisory: true;
  calibration: "UNCALIBRATED";
  state: J07State;
  verdict: J07Verdict;
  reasonCodes: readonly J07Reason[];
  confidence: J07Band;
  cost: J07Cost;
}>;

type Env = Readonly<Record<string, string | undefined>>;
const NO_COST: J07Cost = Object.freeze({ calls: 0, inputTokens: 0, outputTokens: 0, spendMicroUsd: 0, capReservationId: null });

function log(level: "info" | "error", line: Record<string, unknown>) {
  try {
    console[level](JSON.stringify(line));
  } catch { /* telemetry never changes a verdict */ }
}

export function j07Mode(env: Env = process.env): "off" | "shadow" {
  const raw = env.TAVONEL_JEV_J07_MODE?.trim() ?? "";
  if (raw === "" || raw === "off") return "off";
  if (raw === "shadow") return "shadow";
  log("error", { event: "jev_j07_misconfigured", code: "TAVONEL_JEV_J07_MODE_INVALID" });
  return "off";
}

function result(
  state: J07State, verdict: J07Verdict, reasonCodes: readonly J07Reason[], confidence: J07Band = "none", cost: J07Cost = NO_COST,
): J07Result {
  return { schema: J07_SCHEMA, advisory: true, calibration: "UNCALIBRATED", state, verdict, reasonCodes, confidence, cost };
}

const normal = (text: string) => text.normalize("NFC").replace(/\s+/g, " ").trim();
const valid = (c: J07Claim) =>
  normal(c.text) !== "" && c.text.length <= J07_MAX_CLAIM_CHARS && c.documentId.trim() !== "" && c.id.trim() !== "";

/*
  A year counts only with a period cue ("in 2024", "FY2024", "2024년"): a bare 2000 is as likely a quantity.
  "since 2020" and "as of 2024" are deliberately not cues, since their ranges overlap other years.
*/
function periods(text: string) {
  const years = new Set<string>();
  for (const m of text.matchAll(/\b(?:in|during|fy|fiscal(?: year)?)\s*((?:19|20)\d{2})(?![\d,]|\.\d)/gi)) years.add(m[1]!);
  for (const m of text.matchAll(/(?:^|[^\d,.])((?:19|20)\d{2})(?=\s*년)/g)) years.add(m[1]!);
  const quarters = new Set([...text.matchAll(/\bQ([1-4])\b|([1-4])\s*분기/gi)].map((m) => (m[1] ?? m[2])!));
  return { years, quarters };
}

// When the sentences differ only in the period, the period itself is what is disputed ("founded in 1998" / "in 1999").
const withoutPeriods = (text: string) => normal(text).replace(/(?:19|20)\d{2}|Q[1-4]|[1-4]\s*분기/gi, "#");

const disjoint = (x: Set<string>, y: Set<string>) => x.size > 0 && y.size > 0 && ![...x].some((v) => y.has(v));
const scopeOf = (c: J07Claim) =>
  new Map(Object.entries(c.scope ?? {}).map(([k, v]) => [k, normal(v).toLowerCase()] as const).filter(([, v]) => v !== ""));

/** `later` is true only for two known, different versions of one document. */
const ordered = ({ a, b }: J07Pair) =>
  a.documentId === b.documentId && Number.isInteger(a.revision) && Number.isInteger(b.revision) && a.revision !== b.revision;

/** Structural rules. null means they cannot say. */
function structural(pair: J07Pair): J07Result | null {
  const { a, b, coreReason } = pair;
  if (normal(a.text) === normal(b.text)) return result("DECIDED", "uncertain", ["IDENTICAL_TEXT"]);
  const left = scopeOf(a);
  const right = scopeOf(b);
  if ([...left].some(([k, v]) => right.has(k) && right.get(k) !== v)) {
    return result("DECIDED", "scope_difference", ["SCOPE_KEY_DIFFERS"], "medium");
  }
  const pa = periods(a.text);
  const pb = periods(b.text);
  const sameYear = [...pa.years].some((y) => pb.years.has(y));
  const periodsDiffer = disjoint(pa.years, pb.years) || (disjoint(pa.quarters, pb.quarters) && (sameYear || pa.years.size + pb.years.size === 0));
  if (periodsDiffer && withoutPeriods(a.text) !== withoutPeriods(b.text)) {
    return result("DECIDED", "scope_difference", ["PERIOD_DIFFERS"], "low"); // read from prose, so low
  }
  // Without the Core having flagged a disagreement, two different sentences are just two sentences.
  if (!coreReason) return null;
  const sameScope = left.has("subject") && left.has("period") && left.size === right.size
    && [...left].every(([k, v]) => right.get(k) === v);
  if (ordered(pair)) return result("DECIDED", "revision_update", ["SAME_LINEAGE_LATER_REVISION"], sameScope ? "medium" : "low");
  // Same document with an unknown revision order could still be an update: not a contradiction yet.
  if (sameScope && (a.documentId !== b.documentId || (Number.isInteger(a.revision) && a.revision === b.revision))) {
    return result("DECIDED", "contradiction", ["SAME_SCOPE_DISAGREEMENT"], "medium");
  }
  return null;
}

const HEX64 = /^[0-9a-f]{64}$/;
const price = (v: number) => Number.isFinite(v) && v > 0;
const pinOk = (p: J07Pin | undefined): p is J07Pin =>
  !!p && p.modelId.trim() !== "" && HEX64.test(p.promptSha256) && HEX64.test(p.schemaSha256)
  && /^\d{4}-\d{2}-\d{2}$/.test(p.priceSnapshot.date) && p.priceSnapshot.revision.trim() !== ""
  && price(p.priceSnapshot.promptUsdPerToken) && price(p.priceSnapshot.completionUsdPerToken);

/** G2. */
function choose(probabilities: Readonly<Record<string, unknown>>, t: J07Thresholds): J07Label | J07Reason {
  if (t.top1Min === null || t.marginMin === null) return "G2_THRESHOLD_UNCALIBRATED";
  const entries = Object.entries(probabilities ?? {});
  const good = entries.every(([k, p]) => (LABELS as readonly string[]).includes(k) && typeof p === "number" && p >= 0 && p <= 1);
  const sum = entries.reduce((total, [, p]) => total + (p as number), 0);
  if (entries.length === 0 || !good || Math.abs(sum - 1) > PROB_SUM_TOLERANCE) return "G2_BAD_PROBABILITY";
  const ranked = (entries as [J07Label, number][]).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
  const [label, top1] = ranked[0]!;
  return top1 >= t.top1Min && top1 - (ranked[1]?.[1] ?? 0) >= t.marginMin ? label : "G2_BELOW_THRESHOLD";
}

async function modelStage(pair: J07Pair, judge: J07Judge | undefined, thresholds: J07Thresholds): Promise<J07Result> {
  if (!judge) return result("REFUSED", "uncertain", ["NO_JUDGE"]);
  const refusals: J07Reason[] = [];
  if (judge.private !== false || judge.sensitive !== false) refusals.push("G0_PRIVACY_REFUSED_OR_UNKNOWN");
  if (judge.injectionSuspect !== false) refusals.push("G0_INJECTION_SUSPECT_OR_UNKNOWN");
  if (!judge.capReservationId?.trim()) refusals.push("G0_NO_CAP_RESERVATION");
  const { pin } = judge;
  if (!pinOk(pin)) refusals.push("G1_PIN_INVALID");
  if (refusals.length > 0 || !pinOk(pin)) return result("REFUSED", "uncertain", refusals);

  const unknownSpend: J07Cost = { calls: 1, inputTokens: 0, outputTokens: 0, spendMicroUsd: -1, capReservationId: judge.capReservationId! };
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { abort.abort(); reject(new Error("timeout")); }, judge.timeoutMs ?? J07_TIMEOUT_MS);
    });
    const answer = await Promise.race([judge.judge({ a: pair.a, b: pair.b }, abort.signal), deadline]);
    if (answer.ok !== true) return result("FAILED", "uncertain", ["JUDGE_REFUSED", "G8_SPEND_UNKNOWN"], "none", unknownSpend);
    const { inputTokens, outputTokens } = answer;
    if (![inputTokens, outputTokens].every((n) => Number.isInteger(n) && n >= 0)) {
      return result("FAILED", "uncertain", ["G8_SPEND_UNKNOWN"], "none", unknownSpend);
    }
    const cost: J07Cost = {
      ...unknownSpend, inputTokens, outputTokens,
      spendMicroUsd: Math.ceil((inputTokens * pin.priceSnapshot.promptUsdPerToken + outputTokens * pin.priceSnapshot.completionUsdPerToken) * 1_000_000),
    };
    if (typeof answer.responseModel !== "string" || !answer.responseModel.startsWith(pin.modelId)) {
      return result("FAILED", "uncertain", ["G1_PIN_INVALID"], "none", cost);
    }
    const chosen = choose(answer.probabilities, thresholds);
    if (!(LABELS as readonly string[]).includes(chosen)) return result("DECIDED", "uncertain", [chosen as J07Reason], "none", cost);
    if (chosen === "revision_update" && !ordered(pair)) return result("DECIDED", "uncertain", ["POLICY_NO_REVISION_ORDER"], "none", cost);
    return result("DECIDED", chosen as J07Label, ["MODEL_VERDICT"], "low", cost);
  } catch {
    // The error is not logged: a provider error body can echo claim text.
    return result("FAILED", "uncertain", ["JUDGE_FAILED", "G8_SPEND_UNKNOWN"], "none", unknownSpend);
  } finally {
    clearTimeout(timer);
  }
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Never rejects. */
export async function classifyClaimPair(
  pair: J07Pair,
  options: { env?: Env; judge?: J07Judge; thresholds?: J07Thresholds } = {},
): Promise<J07Result> {
  try {
    if (j07Mode(options.env) !== "shadow") return result("DISABLED", "uncertain", ["G7_KILL_SWITCH_OFF"]);
    if (!valid(pair.a) || !valid(pair.b)) return result("REFUSED", "uncertain", ["INPUT_INVALID"]);
    const out = structural(pair) ?? await modelStage(pair, options.judge, options.thresholds ?? J07_THRESHOLDS);
    log("info", {
      event: J07_EVENT, claimSha256: [sha(pair.a.text), sha(pair.b.text)],
      state: out.state, verdict: out.verdict, reasonCodes: out.reasonCodes, confidence: out.confidence, ...out.cost,
    });
    return out;
  } catch (error) {
    log("error", { event: "jev_j07_failed", code: error instanceof Error ? error.name : "UNKNOWN" });
    return result("FAILED", "uncertain", ["INTERNAL_ERROR"]);
  }
}
