/*
  J13: de-identified ops/failure triage. A machine code and an HTTP status go in, an ops bucket comes out.

  TAVONEL_JEV_OPS_TRIAGE_MODE, default off:
    off     nothing is computed: the input is not read and the judge is never called.
    shadow  one telemetry line per failure: allowlisted values, buckets and counters.
  Anything else reads as off and logs a configuration error. There is no enforcing mode: alerts,
  retries, billing and responses are the same in both.

  NOTHING FREE-FORM LEAVES THIS FILE. `scrubOpsInput` is the only door: three keys, each from a closed
  set or a bounded integer. Any other key refuses the whole input, and a code outside OPS_CODES becomes
  "UNLISTED" -- an UPPER_SNAKE shape test would let a name or an identifier through.

  NO JUDGE IS WIRED, so no provider is called. The table below is the classifier. A Jev judge is only
  consulted for what the table leaves `unknown`, and its bucket is advisory (`recommendedBucket`).
  G-gates, as in workers/foundation-ocr-gpu/jev_decision_gateway.py: G7 mode switch, G0 payload
  allowlist and cap reservation, G1 pin, G2 top-1 + margin (thresholds null: UNCALIBRATED, abstains),
  G5 doubt stays `unknown`, G6 no re-ask, G8 calls, tokens and spend in the same line.
*/

export const OPS_TRIAGE_EVENT = "tavonel.jev_ops_triage_shadow.v1" as const;
export const OPS_JUDGE_TIMEOUT_MS = 10_000;

export const OPS_BUCKETS = ["auth", "quota", "ocr_timeout", "parse_reject", "transient_provider", "unknown"] as const;
export type OpsBucket = (typeof OPS_BUCKETS)[number];

export const OPS_SOURCES = ["api", "ocr", "cdr", "provider"] as const;
export type OpsSource = (typeof OPS_SOURCES)[number];

const CODES_BY_BUCKET: Record<OpsBucket, readonly string[]> = {
  auth: [
    "AUTH_REQUIRED", "API_KEY_INVALID", "API_KEY_EXPIRED", "API_KEY_REVOKED", "API_SCOPE_REQUIRED",
    "API_KEY_AUTHORIZATION_REVOKED", "API_KEY_AUDIENCE_INVALID", "WORKSPACE_MEMBERSHIP_REQUIRED",
    "INVALID_SIGNATURE", "OAUTH_TOKEN_REFRESH_FAILED", "OAUTH_REFRESH_TOKEN_MISSING", "OAUTH_PROVIDER_DENIED",
  ],
  quota: [
    "RATE_LIMITED", "API_RATE_LIMITED", "ACTIVATION_RATE_LIMITED", "INTAKE_RATE_LIMITED",
    "INTAKE_DAILY_QUOTA_EXCEEDED", "WORKSPACE_CONCURRENCY_LIMIT",
    "COMPILE_JOB_WORKSPACE_LIMIT_REACHED", "WORKSPACE_SEAT_LIMIT_REACHED", "TRIAL_LIMIT_REACHED",
    "TRIAL_WORLD_LIMIT_REACHED", "TRIAL_FILE_LIMIT_EXCEEDED", "TRIAL_PAGE_LIMIT_EXCEEDED", "GPU_CREDITS_REQUIRED",
  ],
  // Also covers a network failure: the worker records both under one code.
  ocr_timeout: ["OCR_TIMEOUT_OR_NETWORK"],
  parse_reject: [
    "UNSUPPORTED_FORMAT", "ENCRYPTED_SOURCE", "CORRUPT_SOURCE", "PARSER_OOM", "MALWARE_QUARANTINED",
    "OCR_SOURCE_EMPTY", "ZIP_MALFORMED", "FILE_UNREADABLE", "MIME_TYPE_UNSUPPORTED",
    "SOURCE_EXCEEDS_PROCESSING_CEILING", "REQUEST_TOO_LARGE",
  ],
  transient_provider: [
    "OCR_HTTP_UNAVAILABLE", "CORE_UNAVAILABLE", "RETRIEVAL_RUNTIME_UNAVAILABLE", "MODEL_PROVIDER_CIRCUIT_OPEN",
    "API_RATE_LIMIT_UNAVAILABLE", "ACTIVATION_RATE_LIMIT_UNAVAILABLE",
  ],
  // Real codes whose cause the code alone does not say. The status may still decide them.
  unknown: [
    "OCR_HTTP_REJECTED", "OCR_RESPONSE_NOT_JSON", "OCR_RESPONSE_INVALID", "OCR_PERSISTED_RESULT_INVALID",
    "OCR_PAGES_INCOMPLETE", "OCR_RESULT_WRITE_FAILED", "OCR_SOURCE_MISSING", "QUEUE_RETRIES_EXHAUSTED",
  ],
};

const BUCKET_OF: ReadonlyMap<string, OpsBucket> = new Map(
  OPS_BUCKETS.flatMap((bucket) => CODES_BY_BUCKET[bucket].map((code) => [code, bucket] as const)),
);
export const OPS_CODES: readonly string[] = [...BUCKET_OF.keys()];
export const UNLISTED_CODE = "UNLISTED" as const;

/** The whole payload. Nothing else is ever handed to a judge or written to a log. */
export type OpsPayload = Readonly<{ source: OpsSource; code: string; httpStatus: number | null }>;

const INPUT_KEYS = new Set(["source", "code", "httpStatus"]);

/** Null refuses the input. Refused input is never echoed: a key name can carry data too. */
export function scrubOpsInput(input: unknown): OpsPayload | null {
  if (typeof input !== "object" || input === null) return null;
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) return null; // an Error or a Response is not a payload
  if (!Object.keys(input).every((key) => INPUT_KEYS.has(key))) return null;
  const { source, code, httpStatus } = input as Record<string, unknown>; // read once
  if (!OPS_SOURCES.includes(source as OpsSource)) return null;
  return Object.freeze({
    source: source as OpsSource,
    code: typeof code === "string" && BUCKET_OF.has(code) ? code : UNLISTED_CODE,
    httpStatus: typeof httpStatus === "number" && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599
      ? httpStatus : null,
  });
}

/** Deterministic. The code wins; the status decides only what the code leaves open. */
export function classifyOps({ source, code, httpStatus }: OpsPayload): OpsBucket {
  const byCode = BUCKET_OF.get(code) ?? "unknown";
  if (byCode !== "unknown" || httpStatus === null) return byCode;
  if (httpStatus === 401 || httpStatus === 403) return "auth";
  if (httpStatus === 429) return "quota";
  // Our own API answers 4xx and 5xx for many reasons; only a reader's or provider's status says more.
  if (source === "api") return "unknown";
  if (source === "ocr" && (httpStatus === 408 || httpStatus === 504)) return "ocr_timeout";
  if (httpStatus === 413 || httpStatus === 415 || httpStatus === 422) return "parse_reject";
  if (httpStatus === 502 || httpStatus === 503 || httpStatus === 504) return "transient_provider";
  return "unknown";
}

export type OpsPin = Readonly<{
  modelId: string;
  promptSha256: string;
  schemaSha256: string;
  price: Readonly<{ date: string; revision: string; promptUsdPerToken: number; completionUsdPerToken: number }>;
}>;

export type OpsThresholds = Readonly<{ top1Min: number | null; marginMin: number | null }>;
export const OPS_THRESHOLDS: OpsThresholds = Object.freeze({ top1Min: null, marginMin: null }); // UNCALIBRATED

export type OpsJudge = Readonly<{
  pin: OpsPin;
  capReservationId: string;
  judge: (
    input: Readonly<{ payload: OpsPayload; buckets: readonly OpsBucket[] }>,
    signal: AbortSignal,
  ) => Promise<
    | { ok: true; probabilities: Readonly<Record<string, unknown>>; inputTokens: number; outputTokens: number }
    | { ok: false }
  >;
  thresholds?: OpsThresholds;
  timeoutMs?: number;
}>;

export type OpsModelStage = "NOT_CONFIGURED" | "NOT_NEEDED" | "NOT_ADMITTED" | "ANSWERED" | "REFUSED" | "FAILED";

type Env = Readonly<Record<string, string | undefined>>;

function log(level: "info" | "error", line: Record<string, unknown>) {
  try {
    console[level](JSON.stringify(line));
  } catch { /* telemetry never changes anything */ }
}

export function opsTriageMode(env: Env = process.env): "off" | "shadow" {
  const raw = env.TAVONEL_JEV_OPS_TRIAGE_MODE?.trim() ?? "";
  if (raw === "" || raw === "off") return "off";
  if (raw === "shadow") return "shadow";
  log("error", { event: "jev_ops_triage_misconfigured", code: "TAVONEL_JEV_OPS_TRIAGE_MODE_INVALID" });
  return "off";
}

const text = (v: unknown) => typeof v === "string" && v.trim() !== "";
const price = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
const sha = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** G0 reservation and G1 pin. Unknown is refused. */
function admitted(judge: OpsJudge): boolean {
  const pin = judge.pin;
  return text(judge.capReservationId) && text(pin?.modelId) && sha(pin?.promptSha256) && sha(pin?.schemaSha256)
    && /^\d{4}-\d{2}-\d{2}$/.test(pin?.price?.date ?? "") && text(pin?.price?.revision)
    && price(pin?.price?.promptUsdPerToken) && price(pin?.price?.completionUsdPerToken);
}

/** G2, same rule as jev_decision_gateway.choice_decision. Any doubt is `unknown` (G5). */
function choose(probabilities: Readonly<Record<string, unknown>>, t: OpsThresholds): OpsBucket {
  if (t.top1Min === null || t.marginMin === null) return "unknown";
  const entries = Object.entries(probabilities ?? {});
  const valid = entries.every(([label, p]) =>
    OPS_BUCKETS.includes(label as OpsBucket) && typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1);
  const ranked = (entries as [OpsBucket, number][]).sort((a, b) => b[1] - a[1]);
  if (!valid || ranked.length === 0 || Math.abs(ranked.reduce((sum, [, p]) => sum + p, 0) - 1) > 0.01) return "unknown";
  const top1 = ranked[0]![1];
  return top1 >= t.top1Min && top1 - (ranked[1]?.[1] ?? 0) >= t.marginMin ? ranked[0]![0] : "unknown";
}

type JudgeResult = {
  modelStage: OpsModelStage;
  recommendedBucket: OpsBucket;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** -1: a call was made and what it cost is unknown. */
  spendMicroUsd: number;
  capReservationId: string | null;
};

async function judgeStage(payload: OpsPayload, bucket: OpsBucket, judge: OpsJudge | undefined): Promise<JudgeResult> {
  const none = (modelStage: OpsModelStage): JudgeResult => ({
    modelStage, recommendedBucket: bucket, calls: 0, inputTokens: 0, outputTokens: 0, spendMicroUsd: 0, capReservationId: null,
  });
  if (bucket !== "unknown" || (payload.code === UNLISTED_CODE && payload.httpStatus === null)) return none("NOT_NEEDED");
  if (!judge) return none("NOT_CONFIGURED");
  if (!admitted(judge)) return none("NOT_ADMITTED");
  const called = (modelStage: OpsModelStage): JudgeResult =>
    ({ ...none(modelStage), calls: 1, spendMicroUsd: -1, capReservationId: judge.capReservationId });
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { abort.abort(); reject(new Error("timeout")); }, judge.timeoutMs ?? OPS_JUDGE_TIMEOUT_MS);
    });
    const result = await Promise.race([judge.judge({ payload, buckets: OPS_BUCKETS }, abort.signal), deadline]);
    if (result.ok !== true) return called("REFUSED");
    const { inputTokens, outputTokens } = result;
    if (!count(inputTokens) || !count(outputTokens)) return called("FAILED");
    const { promptUsdPerToken, completionUsdPerToken } = judge.pin.price;
    return {
      ...called("ANSWERED"),
      recommendedBucket: choose(result.probabilities, judge.thresholds ?? OPS_THRESHOLDS),
      inputTokens,
      outputTokens,
      spendMicroUsd: Math.ceil((inputTokens * promptUsdPerToken + outputTokens * completionUsdPerToken) * 1_000_000),
    };
  } catch {
    return called("FAILED"); // the error is not logged: a provider error body can echo the request
  } finally {
    clearTimeout(timer);
  }
}

/** Never rejects and returns nothing: the caller cannot do anything differently because of it. */
export async function recordOpsTriageShadow(input: unknown, options: { judge?: OpsJudge; env?: Env } = {}): Promise<void> {
  if (opsTriageMode(options.env) !== "shadow") return;
  try {
    const payload = scrubOpsInput(input);
    if (!payload) {
      log("error", { event: "jev_ops_triage_refused", code: "PAYLOAD_NOT_ALLOWLISTED", bucket: "unknown" });
      return;
    }
    const bucket = classifyOps(payload);
    log("info", { event: OPS_TRIAGE_EVENT, ...payload, bucket, ...(await judgeStage(payload, bucket, options.judge)) });
  } catch (error) {
    // Name only: a message can quote the input.
    log("error", { event: "jev_ops_triage_failed", bucket: "unknown", code: error instanceof Error ? error.name : "UNKNOWN" });
  }
}
