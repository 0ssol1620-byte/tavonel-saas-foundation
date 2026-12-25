import { createHmac, timingSafeEqual } from "node:crypto";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";

/*
  Jev gate control plane (A1 wiring prep, 2026-12-13). INERT: no caller yet,
  and the DB config it reads defaults to mode 'off' / cap 0 / empty allowlist
  (supabase/migrations/20261213140000_jev_gate_control_plane.sql, file only).

  Responsibility split (tavonel-jev-product-core-wiring-prep-2026-12-13.md):
  foundation owns flag/allowlist/cap/records; the OCR worker
  (workers/foundation-ocr-gpu) renders pages, calls Jev, and returns
  gateReceipts in the ocr_result body; it holds no DB credential. The actual
  OCR dispatch today is the CDR worker
  (quarantine-sidecar/foundation-cdr-worker/src/ocr.ts
  dispatchOcrAfterSanitize -> postToReader, which signs with TAVONEL_OCR_HMAC),
  NOT Next.js -- so this module is the control-plane half plus the exact
  header contract, and the dispatch-side call sites are:
    before postToReader: prepareGateDispatch(...) -> merge `headers`, or
      dispatch exactly as today when it returns { kind: "champion" };
    after the OCR result returns: completeGateDispatch(...) with the
      result's gateReceipts (settle + persist), or releaseGateDispatch(...)
      when the dispatch never reached the reader.
  Rollback is not issuing a context: no header, champion unchanged.

  Gate context header contract, aligned to the worker as landed
  (workers/foundation-ocr-gpu/app.py parse_gate_context +
  gate_context_signature, jev_gate.py receipts; worker is canonical):
    x-tavonel-ocr-gate-context: base64url(JSON context), context keys
      {mode, profile, maxPages, capReservationId, expiresAt}, plus the
      optional J03 keys {private, sensitive, postocrMaxCalls} only behind
      POSTOCR_CONTEXT_ENV and the J01/J04 keys {private, sensitive,
      injectionSuspect, docstructMaxCalls, pagedupMaxCalls} only behind
      WORKER_CONTRACT_ENV (see below) --
      mode "shadow" or "canary" (GATE_CONTEXT_MODES; the OCR worker as
      landed in JEVCANARY fd939872 still accepts "shadow" only and
      refuses "canary" with GATE_MODE_UNSUPPORTED),
      profile "CORE-8", maxPages a non-negative integer,
      capReservationId ^[A-Za-z0-9_-]{1,128}$, expiresAt epoch SECONDS
      (integer, at most 3600s out; the worker refuses anything else).
    x-tavonel-ocr-gate-signature: base64url(HMAC-SHA256(secret,
      "gate." + timestamp + "." + requestId + "." + inputSha256 + "." +
      contextB64)) reusing the existing OCR HMAC secret (trimmed, as the
      worker trims TAVONEL_OCR_HMAC) and the timestamp/requestId/input
      digest binding of ocr_request_signature, extended with the context
      so mode/profile/page-cap/cap-reservation/expiry cannot be altered
      in transit. Context JSON keys are emitted in GateContext order;
      the worker parses JSON, it does not re-serialize. No headers (or a
      refused context) = champion unchanged; refusal receipts come back
      with capReservationId null.

  Admission is an AND of hard constraints and fails closed on anything
  unknown: tenant consent AND external_transfer_allowed AND not
  private/sensitive AND allowlisted AND mode != off. Jev has ROUTING_ONLY
  authority; receipts never carry document text (TDIL decision receipt).

  Active routing (2026-12-25):
  - Mode "active" is the only mode whose answer can change the OCR result,
    and only one way: a page read from its text layer, SURE-recommended
    "ocr", is read again by raster OCR (worker app.apply_active_routing).
    OCR is never skipped, "hold" drops nothing, any failure keeps the
    native read. Admission, daily cap and receipts are shadow's.
  - "active" is signed only for a caller that says it keeps the reader's
    answer (prepare applyRouting: true, the CDR in-line single dispatch).
    Every other caller, the Jev shadow leg and an older CDR included, gets
    a "shadow" context, so no receipt can claim an execution nobody used.
  - A reader without active support refuses the context
    (GATE_MODE_UNSUPPORTED): champion result, full reserve settled.
  - The DB accepts "active" only after migration
    20261225000000_jev_gate_active_mode.sql (file only, not applied).
  - The thresholds are UNCALIBRATED (jev_gate.py); setting "active" is the
    operator's decision to execute on them anyway.

  Canary contract (control-plane side, 2026-12-18):
  - Mode ladder stays "off" (default) -> "shadow" -> "canary". Default
    JEV_GATE_OFF is unchanged: mode "off", cap 0, no allowlist.
  - Canary is NOT a different wire format. It uses the exact same
    5-key GateContext shape, HMAC binding, profile, page-cap,
    reservation-id and expiry bounds as shadow; only the mode label
    differs, and the mode is inside the signed context so it cannot be
    swapped in transit. No new wire keys, env vars, or DB fields.
  - Admission for canary is the same AND of hard constraints as shadow:
    valid workspace key, allowlisted, consent_granted,
    external_transfer_allowed, sensitivity "public", positive effective
    cap (override ?? daily), positive page cap. Any missing condition
    returns champion and reserves nothing (no reserve call is made).
  - prepareGateDispatch reserves only after admission passes and signs
    the admitted mode; any signing failure releases the reservation.
  - Receipts: same exact 32-key schema, profile CORE-8, and invariants
    for both modes. A batch must be mode-homogeneous. Canary stays
    routing-observation only: executedRoute must equal championRoute (a
    receipt claiming a non-champion execution is refused) and a
    "champion" recommendation cannot be divergent. Receipt mode is
    persisted on the row ("shadow" | "canary", DB check already allows
    both).
  - Worker coupling (open until the paired worker change lands): the
    OCR worker patch fd939872 pins GATE_SUPPORTED_MODES = {"shadow"} and
    refuses a canary context with GATE_MODE_UNSUPPORTED. This module
    emits canary only when the DB config row is explicitly
    mode "canary"; with the default "off" (or "shadow") no canary
    context is issued, so the pair stays fail-closed. Do not set DB
    mode "canary" until the worker contract accepts it: a refused
    canary context currently settles the full reserve as evidence.
*/

export type JevGateMode = "off" | "shadow" | "canary" | "active";
/** Modes a signed gate context and a worker receipt may carry ("off" never gates). */
export type GateContextMode = Exclude<JevGateMode, "off">;
export const GATE_CONTEXT_MODES: readonly GateContextMode[] = Object.freeze(["shadow", "canary", "active"]);
export function isGateContextMode(value: unknown): value is GateContextMode {
  return value === "shadow" || value === "canary" || value === "active";
}
export type JevProvider = "jev" | "mistral";
export type SourceSensitivity = "public" | "private" | "sensitive" | "unknown";

export type JevGateConfig = {
  mode: JevGateMode;
  dailyCapMicro: number;
  maxPagesPerDocument: number;
  allowlisted: boolean;
  capMicroOverride: number | null;
};

export const JEV_GATE_OFF: JevGateConfig = {
  mode: "off", dailyCapMicro: 0, maxPagesPerDocument: 0,
  allowlisted: false, capMicroOverride: null,
};

export type AdmissionFacts = {
  /** Tenant consent for external processing of this source. */
  consentGranted: boolean;
  /** external_transfer_allowed for this source/workspace. */
  externalTransferAllowed: boolean;
  sensitivity: SourceSensitivity;
};

export type AdmissionDecision =
  | { admitted: true; mode: Exclude<JevGateMode, "off">; capMicro: number; maxPages: number }
  | { admitted: false; reasonCodes: readonly string[] };

const WORKSPACE_KEY = /^pilot-[A-Za-z0-9]{1,16}$/;

export function evaluateAdmission(
  workspaceKey: string,
  config: JevGateConfig,
  facts: AdmissionFacts,
): AdmissionDecision {
  const reasonCodes: string[] = [];
  if (!WORKSPACE_KEY.test(workspaceKey)) reasonCodes.push("WORKSPACE_KEY_INVALID");
  if (config.mode === "off") reasonCodes.push("GATE_MODE_OFF");
  if (!config.allowlisted) reasonCodes.push("WORKSPACE_NOT_ALLOWLISTED");
  if (!facts.consentGranted) reasonCodes.push("CONSENT_NOT_GRANTED");
  if (!facts.externalTransferAllowed) reasonCodes.push("EXTERNAL_TRANSFER_NOT_ALLOWED");
  if (facts.sensitivity !== "public") reasonCodes.push("SOURCE_NOT_PUBLIC");
  const capMicro = config.capMicroOverride ?? config.dailyCapMicro;
  if (!Number.isSafeInteger(capMicro) || capMicro <= 0) reasonCodes.push("CAP_ZERO");
  if (!Number.isSafeInteger(config.maxPagesPerDocument) || config.maxPagesPerDocument <= 0) {
    reasonCodes.push("PAGE_CAP_ZERO");
  }
  if (reasonCodes.length > 0 || config.mode === "off") {
    return { admitted: false, reasonCodes };
  }
  return { admitted: true, mode: config.mode, capMicro, maxPages: config.maxPagesPerDocument };
}

/*
  Token reserve estimate (tavonel-jev-token-estimation-formula-2026-12-13.md):
  priced at Mistral's mistral-small-2603 rate (jev_gate.py, read 2026-12-23):
  USD 0.15 per 1M input = 0.15 micro/token, USD 0.60 per 1M output = 0.60
  micro/token, integer math only. The control plane cannot see which provider
  a reader uses, so it always reserves at this rate; an older jev-omni reader
  is over-reserved and still settles at the spend it reports. T_text_ub is the
  UTF-8 byte count of the request JSON without image payloads (byte count
  bounds BPE tokens); T_img_cap 32000 and T_overhead 1024 are provisional
  until calibration. Each call also reserves the full completion budget.
  Extra calls from the worker's HTTP 400 batch halving are not reserved.
*/
export const JEV_IMAGE_TOKEN_CAP = 32_000;
export const JEV_OVERHEAD_TOKENS = 1_024;
/** jev_gate.py MAX_COMPLETION_TOKENS, sent as max_tokens on every call. */
export const JEV_MAX_COMPLETION_TOKENS = 8_192;
export const MISTRAL_PAGE_MICRO = 4_000;

function microFromTokens(inputTokens: number, outputTokens = 0): number {
  return Math.ceil((inputTokens * 15 + outputTokens * 60) / 100);
}

export function estimateJevReserveMicro(input: { textBytes: number; imageCount: number }): number {
  const { textBytes, imageCount } = input;
  if (!Number.isSafeInteger(textBytes) || textBytes < 0
      || !Number.isSafeInteger(imageCount) || imageCount < 1 || imageCount > 8) {
    throw new RangeError("estimateJevReserveMicro: textBytes >= 0 and 1 <= imageCount <= 8 required");
  }
  return microFromTokens(
    textBytes + imageCount * JEV_IMAGE_TOKEN_CAP + JEV_OVERHEAD_TOKENS, JEV_MAX_COMPLETION_TOKENS);
}

/** Reserve for a whole document judged in batches of at most 8 pages. */
export function estimateJevDocumentReserveMicro(input: { textBytesPerBatch: number; pageCount: number }): number {
  const { textBytesPerBatch, pageCount } = input;
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) {
    throw new RangeError("estimateJevDocumentReserveMicro: pageCount >= 1 required");
  }
  let total = 0;
  for (let done = 0; done < pageCount; done += 8) {
    total += estimateJevReserveMicro({ textBytes: textBytesPerBatch, imageCount: Math.min(8, pageCount - done) });
  }
  return total;
}

/*
  J03 upper bound for a document of pageCount pages: every page sent once and
  re-asked once, at the same per-image token cap as CORE-8. The J03 question
  text is not counted; the image cap's headroom is what covers it.
*/
export function estimatePostocrReserveMicro(pageCount: number): number {
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) {
    throw new RangeError("estimatePostocrReserveMicro: pageCount >= 1 required");
  }
  let onePass = 0;
  for (let done = 0; done < pageCount; done += POSTOCR_PAGES_PER_CALL) {
    onePass += estimateJevReserveMicro({
      textBytes: 0, imageCount: Math.min(POSTOCR_PAGES_PER_CALL, pageCount - done),
    });
  }
  return 2 * onePass;
}

export type SettleAmount = {
  settledMicro: number;
  usageMissing: boolean;
  reserveUnderrun: boolean;
};

/*
  Settle at actual usage when reported; without usage settle the full reserve
  (never estimate down). Usage above the reserve settles in full and flags
  reserveUnderrun for audit / cap-constant revision.
*/
export function settleAmountFromUsage(usageTokens: number | null, reservedMicro: number): SettleAmount {
  if (usageTokens === null || !Number.isSafeInteger(usageTokens) || usageTokens < 0) {
    return { settledMicro: reservedMicro, usageMissing: true, reserveUnderrun: false };
  }
  const settledMicro = microFromTokens(usageTokens);
  return { settledMicro, usageMissing: false, reserveUnderrun: settledMicro > reservedMicro };
}

/** UTC calendar-day cap window containing `now`. */
export function dailyWindowUtc(now: Date): { windowStart: string; windowEnd: string } {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return {
    windowStart: new Date(start).toISOString(),
    windowEnd: new Date(start + 86_400_000).toISOString(),
  };
}

export const GATE_CONTEXT_HEADER = "x-tavonel-ocr-gate-context";
export const GATE_SIGNATURE_HEADER = "x-tavonel-ocr-gate-signature";
export const GATE_PROFILE = "CORE-8" as const;
export const GATE_RECEIPT_SCHEMA = "tavonel.jev_gate_receipt.v1" as const;

/* Worker limits (app.py GATE_CONTEXT_MAX_TTL_SECONDS / reservation regex). */
const GATE_CONTEXT_MAX_TTL_SECONDS = 3600;
const CAP_RESERVATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/* Keys after expiresAt are optional (POSTOCR_CONTEXT_ENV, WORKER_CONTRACT_ENV): an older worker refuses them. */
const GATE_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  "mode", "profile", "maxPages", "capReservationId", "expiresAt",
  "private", "sensitive", "postocrMaxCalls",
  "injectionSuspect", "docstructMaxCalls", "pagedupMaxCalls",
]);

/*
  J03 post-OCR triage keys (worker jev_postocr_shadow.py). Default OFF: only
  TAVONEL_JEV_POSTOCR_CONTEXT_ENABLED === "true" emits them. The control plane
  cannot detect a worker's version, and a worker without J03 support refuses
  the whole context (GATE_CONTEXT_INVALID, CORE-8 included), so set it only
  after every reader instance accepts these keys, and unset it before rolling
  a worker back. Design: docs/JEV_J03_CONTROL_PLANE_KEYS.md.
*/
export const POSTOCR_CONTEXT_ENV = "TAVONEL_JEV_POSTOCR_CONTEXT_ENABLED";
/** jev_postocr.py MAX_PAGES_PER_REQUEST. */
export const POSTOCR_PAGES_PER_CALL = 6;

export function postocrContextEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[POSTOCR_CONTEXT_ENV] === "true";
}

/*
  One pass over every page plus one re-ask pass, in batches. Never above
  pageCount: the worker refuses the whole context when postocrMaxCalls
  exceeds its page limit (a one-page document therefore gets no re-ask).
*/
export function maxPostocrCalls(pageCount: number): number {
  return Math.min(pageCount, 2 * Math.ceil(pageCount / POSTOCR_PAGES_PER_CALL));
}

/*
  J01 structure / J04 duplicate-page keys. Default OFF: only
  TAVONEL_JEV_GATE_WORKER_CONTRACT === "2" emits them, together or not at all.
  Set it only after every reader instance accepts all of them; a worker that
  does not refuses the whole context (CORE-8 included). Design:
  docs/JEV_J01_J04_CONTROL_PLANE_KEYS.md.
*/
export const WORKER_CONTRACT_ENV = "TAVONEL_JEV_GATE_WORKER_CONTRACT";
/** Assumed upper bound of the non-image request JSON of one J01 or J04 call. */
export const JEV_SHADOW_TEXT_BYTES_BOUND = 32_768;

export function workerContract2(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[WORKER_CONTRACT_ENV] === "2";
}

/*
  Worst case for J01 (8 pages a call) and J04 (at most 8 pairs, 4 pairs a
  call, two images a pair). A one-page document has no pair: 0 J04 calls.
*/
export function estimateShadowReserve(pageCount: number): {
  docstructMaxCalls: number; pagedupMaxCalls: number; amountMicro: number;
} {
  const textBytes = JEV_SHADOW_TEXT_BYTES_BOUND;
  let amountMicro = estimateJevDocumentReserveMicro({ textBytesPerBatch: textBytes, pageCount });
  const pairs = Math.min(8, (pageCount * (pageCount - 1)) / 2);
  for (let done = 0; done < pairs; done += 4) {
    amountMicro += estimateJevReserveMicro({ textBytes, imageCount: 2 * Math.min(4, pairs - done) });
  }
  return { docstructMaxCalls: Math.ceil(pageCount / 8), pagedupMaxCalls: Math.ceil(pairs / 4), amountMicro };
}

/*
  The signed context exactly as the worker parses it. There is no
  workspace/operation identity in it: the worker must not learn tenant
  identity, and the control plane already knows both from the dispatch.
  capReservationId is the cap-ledger reservation id echoed back in every
  receipt; expiresAt is epoch seconds, not an ISO string.
*/
export type GateContext = {
  mode: GateContextMode;
  profile: typeof GATE_PROFILE;
  maxPages: number;
  capReservationId: string | null;
  expiresAt: number;
  private?: boolean;
  sensitive?: boolean;
  postocrMaxCalls?: number;
  /** Only ever signed false: an unknown or suspect input omits the key. */
  injectionSuspect?: false;
  docstructMaxCalls?: number;
  pagedupMaxCalls?: number;
};

type OptionalContextKey =
  "private" | "sensitive" | "postocrMaxCalls" | "injectionSuspect" | "docstructMaxCalls" | "pagedupMaxCalls";

function optionalContextKeysValid(c: Partial<Record<OptionalContextKey, unknown>>): boolean {
  const callCap = (value: unknown) => value === undefined
    || (Number.isSafeInteger(value) && (value as number) >= 0);
  return (c.private === undefined || typeof c.private === "boolean")
    && (c.sensitive === undefined || typeof c.sensitive === "boolean")
    && (c.injectionSuspect === undefined || c.injectionSuspect === false)
    && callCap(c.postocrMaxCalls) && callCap(c.docstructMaxCalls) && callCap(c.pagedupMaxCalls);
}

/* Absent stays absent, so a context without J03 keys serializes byte-for-byte as before. */
function optionalContextKeys(c: Pick<GateContext, OptionalContextKey>) {
  return {
    ...(c.private === undefined ? {} : { private: c.private }),
    ...(c.sensitive === undefined ? {} : { sensitive: c.sensitive }),
    ...(c.postocrMaxCalls === undefined ? {} : { postocrMaxCalls: c.postocrMaxCalls }),
    ...(c.injectionSuspect === undefined ? {} : { injectionSuspect: c.injectionSuspect }),
    ...(c.docstructMaxCalls === undefined ? {} : { docstructMaxCalls: c.docstructMaxCalls }),
    ...(c.pagedupMaxCalls === undefined ? {} : { pagedupMaxCalls: c.pagedupMaxCalls }),
  };
}

function base64url(bytes: Buffer): string {
  return bytes.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function gateSignature(secret: string, timestamp: string, requestId: string, inputSha256: string, contextB64: string): string {
  const raw = createHmac("sha256", secret.trim())
    .update(`gate.${timestamp}.${requestId}.${inputSha256}.${contextB64}`, "utf8")
    .digest();
  return base64url(raw);
}

/*
  Sign a gate context into the two worker headers. Throws RangeError on
  anything outside the gate contract (short secret, mode other than
  "shadow"/"canary", wrong profile, bad page cap / reservation id /
  expiry), so a caller can never dispatch a malformed context.
*/
export function signGateContext(
  secret: string,
  binding: { timestamp: string; requestId: string; inputSha256: string },
  context: GateContext,
): Record<string, string> {
  if (secret.trim().length < 32) throw new RangeError("signGateContext: secret must be at least 32 characters");
  if (!isGateContextMode(context.mode) || context.profile !== GATE_PROFILE
      || !Number.isSafeInteger(context.maxPages) || context.maxPages < 0
      || (context.capReservationId !== null && !CAP_RESERVATION_ID.test(context.capReservationId))
      || !Number.isSafeInteger(context.expiresAt) || context.expiresAt <= 0
      || !optionalContextKeysValid(context)) {
    throw new RangeError("signGateContext: context is outside the gate contract");
  }
  const ordered: GateContext = {
    mode: context.mode,
    profile: context.profile,
    maxPages: context.maxPages,
    capReservationId: context.capReservationId,
    expiresAt: context.expiresAt,
    ...optionalContextKeys(context),
  };
  const contextB64 = base64url(Buffer.from(JSON.stringify(ordered), "utf8"));
  return {
    [GATE_CONTEXT_HEADER]: contextB64,
    [GATE_SIGNATURE_HEADER]: gateSignature(
      secret, binding.timestamp, binding.requestId, binding.inputSha256, contextB64),
  };
}

/*
  Verify gate headers exactly as the worker does (app.py
  parse_gate_context); null on any mismatch, refusal, expiry, or
  malformation. A missing profile reads as the pinned profile and a
  missing capReservationId as null, matching the worker.
*/
export function verifyGateContext(
  secret: string,
  binding: { timestamp: string; requestId: string; inputSha256: string },
  headers: Readonly<Record<string, string | undefined>>,
  now: Date,
): GateContext | null {
  const contextB64 = headers[GATE_CONTEXT_HEADER];
  const signature = headers[GATE_SIGNATURE_HEADER];
  if (!contextB64 || !signature || !/^[A-Za-z0-9_-]+$/.test(contextB64)) return null;
  const expected = gateSignature(secret, binding.timestamp, binding.requestId, binding.inputSha256, contextB64);
  const a = Buffer.from(signature, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(contextB64.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("utf8"));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const c = parsed as Record<string, unknown>;
  if (Object.keys(c).some((key) => !GATE_CONTEXT_KEYS.has(key))) return null;
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const mode = c.mode;
  if (!isGateContextMode(mode)
      || (c.profile !== undefined && c.profile !== GATE_PROFILE)
      || !Number.isSafeInteger(c.maxPages) || (c.maxPages as number) < 0
      || (c.capReservationId !== undefined && c.capReservationId !== null
        && (typeof c.capReservationId !== "string" || !CAP_RESERVATION_ID.test(c.capReservationId)))
      || !Number.isSafeInteger(c.expiresAt)
      || (c.expiresAt as number) <= nowSeconds
      || (c.expiresAt as number) > nowSeconds + GATE_CONTEXT_MAX_TTL_SECONDS
      || !optionalContextKeysValid(c)) {
    return null;
  }
  return {
    mode,
    profile: GATE_PROFILE,
    maxPages: c.maxPages as number,
    capReservationId: (c.capReservationId as string | null | undefined) ?? null,
    expiresAt: c.expiresAt as number,
    ...optionalContextKeys(c as Pick<GateContext, OptionalContextKey>),
  };
}

/*
  Worker gateReceipts (ocr_result optional field, jev_gate.py
  _base_receipt): one receipt per page, camelCase, exactly the 32 keys
  below in worker order -- every receipt carries every key, with nulls
  where a field does not apply. Validation is an exact allowlist: an
  unknown key (e.g. document text a future worker might add) or a missing
  key refuses the whole batch. Batch fields (batchInputTokens,
  batchSpendMicroUsd, batchLatencyMs, servedModelId, providerRequestId)
  describe the provider call for a batch of at most 8 pages and are
  REPEATED on every page receipt in that batch; settle and any spend
  aggregation must count each batchIndex once, never sum per page.
*/
export type WorkerGateReceipt = {
  schemaVersion: typeof GATE_RECEIPT_SCHEMA;
  pageIndex0: number;
  pageNumber1: number;
  mode: GateContextMode;
  profile: typeof GATE_PROFILE;
  authority: string;
  calibration: string;
  state: "SCORED" | "SKIPPED" | "HOLD_INADMISSIBLE" | "ERROR_CONTRACT"
    | "OFF_UNREACHABLE" | "OFF_TIMEOUT";
  verdict: string | null;
  marginState: "SURE" | "UNSURE" | null;
  top1: number | null;
  margin: number | null;
  probabilities: Record<string, number> | null;
  answers: Record<string,
    | { choice: string | null; probabilities: Record<string, number> | null }
    | { pYes: number | null }> | null;
  championRoute: "native" | "raster" | "none";
  recommendedRoute: "champion" | "native" | "ocr" | "hold";
  executedRoute: "native" | "raster" | "none";
  divergence: boolean;
  reasonCodes: string[];
  modelId: string;
  servedModelId: string | null;
  promptSha256: string;
  legacyCalibratedPromptSha256: string;
  configSha256: string;
  renderSpec: string;
  imageSha256: string | null;
  capReservationId: string | null;
  batchIndex: number | null;
  batchInputTokens: number | null;
  batchSpendMicroUsd: number | null;
  batchLatencyMs: number | null;
  providerRequestId: string | null;
};

/* _base_receipt key order in jev_gate.py; pinned by test. */
export const WORKER_RECEIPT_KEYS: readonly string[] = [
  "schemaVersion", "pageIndex0", "pageNumber1", "mode", "profile",
  "authority", "calibration", "state", "verdict", "marginState", "top1",
  "margin", "probabilities", "answers", "championRoute",
  "recommendedRoute", "executedRoute", "divergence", "reasonCodes",
  "modelId", "servedModelId", "promptSha256",
  "legacyCalibratedPromptSha256", "configSha256", "renderSpec",
  "imageSha256", "capReservationId", "batchIndex", "batchInputTokens",
  "batchSpendMicroUsd", "batchLatencyMs", "providerRequestId",
];
const WORKER_RECEIPT_KEY_SET: ReadonlySet<string> = new Set(WORKER_RECEIPT_KEYS);
const RECEIPT_STATES: ReadonlySet<string> = new Set([
  "SCORED", "SKIPPED", "HOLD_INADMISSIBLE", "ERROR_CONTRACT",
  "OFF_UNREACHABLE", "OFF_TIMEOUT",
]);
const RECEIPT_VERDICTS: ReadonlySet<string> = new Set([
  "V_CLEAN", "V_TABLE_DENSE", "V_DEGRADED", "V_NON_TEXT", "V_UNREADABLE",
  "OTHER",
]);
const HEX64 = /^[a-f0-9]{64}$/;
const REASON_CODE = /^[A-Z0-9_]{1,128}$/;
/* jev_gate.py MAX_IMAGES_PER_REQUEST. */
const MAX_PAGES_PER_BATCH = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function reqString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length >= 1 && value.length <= max
    ? value : undefined;
}

function optString(value: unknown, max: number): string | null | undefined {
  if (value === null) return null;
  return reqString(value, max);
}

function optProbability(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === "number" && Number.isFinite(value)
    && value >= 0 && value <= 1 ? value : undefined;
}

function optNonNegativeInt(value: unknown): number | null | undefined {
  if (value === null) return null;
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number) : undefined;
}

function probabilityRecord(
  value: unknown, keys: ReadonlySet<string> | null,
): Record<string, number> | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (keys !== null && !keys.has(key)) return undefined;
    if (keys === null && !/^[A-Za-z0-9_]{1,64}$/.test(key)) return undefined;
    const probability = optProbability(entry);
    if (probability === undefined || probability === null) return undefined;
    out[key] = probability;
  }
  return out;
}

function parseAnswers(value: unknown): WorkerGateReceipt["answers"] | undefined {
  if (value === null) return null;
  if (!isRecord(value) || Object.keys(value).length > 16) return undefined;
  const out: NonNullable<WorkerGateReceipt["answers"]> = {};
  for (const [questionId, entry] of Object.entries(value)) {
    if (!/^[a-z0-9_]{1,64}$/.test(questionId) || !isRecord(entry)) return undefined;
    const keys = Object.keys(entry).sort().join(",");
    if (keys === "pYes") {
      const pYes = optProbability(entry.pYes);
      if (pYes === undefined) return undefined;
      out[questionId] = { pYes };
    } else if (keys === "choice,probabilities") {
      const choice = optString(entry.choice, 64);
      const probabilities = probabilityRecord(entry.probabilities, null);
      if (choice === undefined || probabilities === undefined) return undefined;
      out[questionId] = { choice, probabilities };
    } else {
      return undefined;
    }
  }
  return out;
}

/*
  Outside "active" the champion route is what ran. In "active" the only other
  execution is a SCORED native page, recommended "ocr", read by raster OCR.
*/
function executedRouteAllowed(item: Record<string, unknown>): boolean {
  if (item.executedRoute === item.championRoute) return true;
  return item.mode === "active" && item.state === "SCORED" && item.championRoute === "native"
    && item.recommendedRoute === "ocr" && item.executedRoute === "raster";
}

function parseWorkerReceipt(item: unknown): WorkerGateReceipt | null {
  if (!isRecord(item)) return null;
  const keys = Object.keys(item);
  if (keys.length !== WORKER_RECEIPT_KEYS.length
      || keys.some((key) => !WORKER_RECEIPT_KEY_SET.has(key))) return null;
  const authority = reqString(item.authority, 64);
  const calibration = reqString(item.calibration, 64);
  const verdict = item.verdict === null ? null
    : typeof item.verdict === "string" && RECEIPT_VERDICTS.has(item.verdict)
      ? item.verdict : undefined;
  const marginState = item.marginState === null ? null
    : item.marginState === "SURE" || item.marginState === "UNSURE"
      ? item.marginState : undefined;
  const top1 = optProbability(item.top1);
  const margin = optProbability(item.margin);
  const probabilities = probabilityRecord(item.probabilities, RECEIPT_VERDICTS);
  const answers = parseAnswers(item.answers);
  const modelId = reqString(item.modelId, 120);
  const servedModelId = optString(item.servedModelId, 120);
  const renderSpec = reqString(item.renderSpec, 64);
  const imageSha256 = item.imageSha256 === null ? null
    : typeof item.imageSha256 === "string" && HEX64.test(item.imageSha256)
      ? item.imageSha256 : undefined;
  const capReservationId = item.capReservationId === null ? null
    : typeof item.capReservationId === "string"
        && CAP_RESERVATION_ID.test(item.capReservationId)
      ? item.capReservationId : undefined;
  const batchIndex = optNonNegativeInt(item.batchIndex);
  const batchInputTokens = optNonNegativeInt(item.batchInputTokens);
  const batchSpendMicroUsd = optNonNegativeInt(item.batchSpendMicroUsd);
  const batchLatencyMs = optNonNegativeInt(item.batchLatencyMs);
  const providerRequestId = optString(item.providerRequestId, 200);
  const reasonCodes = Array.isArray(item.reasonCodes)
    && item.reasonCodes.length >= 1 && item.reasonCodes.length <= 8
    && item.reasonCodes.every(
      (code) => typeof code === "string" && REASON_CODE.test(code))
    && (item.reasonCodes as string[]).join(",").length <= 128
    ? [...(item.reasonCodes as string[])] : undefined;
  const mode = item.mode;
  if (item.schemaVersion !== GATE_RECEIPT_SCHEMA
      || !Number.isSafeInteger(item.pageIndex0)
      || (item.pageIndex0 as number) < 0 || (item.pageIndex0 as number) > 99_999
      || item.pageNumber1 !== (item.pageIndex0 as number) + 1
      || !isGateContextMode(mode) || item.profile !== GATE_PROFILE
      || authority === undefined || calibration === undefined
      || typeof item.state !== "string" || !RECEIPT_STATES.has(item.state)
      || verdict === undefined || marginState === undefined
      || top1 === undefined || margin === undefined
      || probabilities === undefined || answers === undefined
      || (item.championRoute !== "native" && item.championRoute !== "raster"
        && item.championRoute !== "none")
      || (item.recommendedRoute !== "champion" && item.recommendedRoute !== "native"
        && item.recommendedRoute !== "ocr" && item.recommendedRoute !== "hold")
      || !executedRouteAllowed(item)
      || typeof item.divergence !== "boolean"
      || (item.recommendedRoute === "champion" && item.divergence)
      || reasonCodes === undefined
      || modelId === undefined || servedModelId === undefined
      || typeof item.promptSha256 !== "string" || !HEX64.test(item.promptSha256)
      || typeof item.legacyCalibratedPromptSha256 !== "string"
      || !HEX64.test(item.legacyCalibratedPromptSha256)
      || typeof item.configSha256 !== "string" || !HEX64.test(item.configSha256)
      || renderSpec === undefined || imageSha256 === undefined
      || capReservationId === undefined
      || batchIndex === undefined || batchInputTokens === undefined
      || batchSpendMicroUsd === undefined || batchLatencyMs === undefined
      || providerRequestId === undefined) {
    return null;
  }
  const state = item.state as WorkerGateReceipt["state"];
  /*
    Scored fields are set together by the worker and only on SCORED;
    batch spend/tokens/served/provider are set together on a provider
    200, latency on any answered call, batchIndex on any attempted batch.
  */
  if (state === "SCORED") {
    if (verdict === null || marginState === null || top1 === null
        || margin === null || probabilities === null || answers === null
        || Object.keys(probabilities).length === 0
        || Math.abs(Object.values(probabilities).reduce((a, b) => a + b, 0) - 1) > 0.01) {
      return null;
    }
  } else if (verdict !== null || marginState !== null || top1 !== null
      || margin !== null || probabilities !== null || answers !== null) {
    return null;
  }
  if ((batchSpendMicroUsd !== null
        && (batchIndex === null || batchInputTokens === null || batchLatencyMs === null))
      || (batchInputTokens !== null && batchSpendMicroUsd === null)
      || (batchLatencyMs !== null && batchIndex === null)
      || ((servedModelId !== null || providerRequestId !== null)
        && batchSpendMicroUsd === null)) {
    return null;
  }
  return {
    schemaVersion: GATE_RECEIPT_SCHEMA,
    pageIndex0: item.pageIndex0 as number,
    pageNumber1: item.pageNumber1 as number,
    mode,
    profile: GATE_PROFILE,
    authority,
    calibration,
    state,
    verdict,
    marginState,
    top1,
    margin,
    probabilities,
    answers,
    championRoute: item.championRoute,
    recommendedRoute: item.recommendedRoute,
    executedRoute: item.executedRoute as WorkerGateReceipt["executedRoute"],
    divergence: item.divergence,
    reasonCodes,
    modelId,
    servedModelId,
    promptSha256: item.promptSha256,
    legacyCalibratedPromptSha256: item.legacyCalibratedPromptSha256,
    configSha256: item.configSha256,
    renderSpec,
    imageSha256,
    capReservationId,
    batchIndex,
    batchInputTokens,
    batchSpendMicroUsd,
    batchLatencyMs,
    providerRequestId,
  };
}

/*
  Parse worker gateReceipts; null refuses the batch (persist nothing,
  settle the full reserve). Cross-receipt invariants: one receipt per
  page, one mode for the whole batch ("shadow" or "canary", never mixed),
  one capReservationId for the whole dispatch (null only when the
  worker refused the context before egress), batch indexes contiguous
  from 0 with at most 8 pages each, and the repeated batch fields
  identical within a batch -- a batch that disagrees with itself cannot
  be settled unambiguously.
*/
export function parseGateReceipts(value: unknown): WorkerGateReceipt[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20_000) return null;
  const receipts: WorkerGateReceipt[] = [];
  const seenPages = new Set<number>();
  const batches = new Map<number, WorkerGateReceipt[]>();
  for (const item of value) {
    const receipt = parseWorkerReceipt(item);
    if (receipt === null || seenPages.has(receipt.pageIndex0)) return null;
    if (receipts.length > 0
        && (receipt.capReservationId !== receipts[0].capReservationId
          || receipt.mode !== receipts[0].mode)) return null;
    seenPages.add(receipt.pageIndex0);
    receipts.push(receipt);
    if (receipt.batchIndex !== null) {
      const batch = batches.get(receipt.batchIndex) ?? [];
      batch.push(receipt);
      batches.set(receipt.batchIndex, batch);
    }
  }
  const batchIndexes = [...batches.keys()].sort((a, b) => a - b);
  for (const [position, batchIndex] of batchIndexes.entries()) {
    if (batchIndex !== position) return null;
    const batch = batches.get(batchIndex) as WorkerGateReceipt[];
    if (batch.length > MAX_PAGES_PER_BATCH) return null;
    const first = batch[0];
    for (const receipt of batch) {
      if (receipt.batchSpendMicroUsd !== first.batchSpendMicroUsd
          || receipt.batchInputTokens !== first.batchInputTokens
          || receipt.batchLatencyMs !== first.batchLatencyMs
          || receipt.servedModelId !== first.servedModelId
          || receipt.providerRequestId !== first.providerRequestId) {
        return null;
      }
    }
  }
  return receipts;
}

export type ReceiptSettleAmount = SettleAmount & { batchesSettled: number };

/*
  Settle from worker receipts: batchSpendMicroUsd counted ONCE per
  batchIndex (it is repeated on every page in the batch). Spend is
  unknown -- and the full reserve settles, never an estimate down --
  when the receipts do not echo this dispatch's capReservationId (a
  refused context, or receipts from another dispatch) or when an
  attempted batch reports no spend (timeout / unreachable / HTTP error:
  the provider may still have billed it). Receipts with no attempted
  batch at all (every page skipped, gate unconfigured, prompt pin
  mismatch) settle 0: no provider call was made.
*/
export function settleAmountFromReceipts(
  receipts: readonly WorkerGateReceipt[],
  reservedMicro: number,
  capReservationId: string,
): ReceiptSettleAmount {
  const batches = new Map<number, number | null>();
  for (const receipt of receipts) {
    if (receipt.batchIndex !== null && !batches.has(receipt.batchIndex)) {
      batches.set(receipt.batchIndex, receipt.batchSpendMicroUsd);
    }
  }
  const unknown = receipts.length === 0
    || receipts.some((receipt) => receipt.capReservationId !== capReservationId)
    || [...batches.values()].some((spend) => spend === null);
  if (unknown) {
    return {
      settledMicro: reservedMicro, usageMissing: true,
      reserveUnderrun: false, batchesSettled: 0,
    };
  }
  let settledMicro = 0;
  for (const spend of batches.values()) settledMicro += spend as number;
  return {
    settledMicro,
    usageMissing: false,
    reserveUnderrun: settledMicro > reservedMicro,
    batchesSettled: batches.size,
  };
}

/*
  Gateway run summary (worker jev_pageflags_gateway.summary, schema
  tavonel.jev_gateway_run_summary.v1): the call-cost SUMMARY of the extra
  PAGEFLAGS provider calls, carried next to -- never inside -- the exact 32-key
  CORE-8 receipts. Default OFF: only TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED ===
  "true" reads it; OFF the field is ignored and nothing below runs. Strict
  allowlist; spend is integer micro-USD; every number is bounded and finite.
*/
export const GATEWAY_SUMMARY_ENV = "TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED";
export const GATEWAY_SUMMARY_SCHEMA = "tavonel.jev_gateway_run_summary.v1";
/** The worker batches the extra call at <= 5 pages (jev_pageflags_gateway). */
export const GATEWAY_PAGES_PER_CALL = 5;
const GATEWAY_MAX_COUNT = 20_000;
const GATEWAY_MAX_TOKENS = 10_000_000_000;
const GATEWAY_MAX_MICRO = 1_000_000_000_000;

export function gatewaySummaryEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[GATEWAY_SUMMARY_ENV] === "true";
}

export type GatewaySummary = {
  schemaVersion: typeof GATEWAY_SUMMARY_SCHEMA;
  placement: "PAGEFLAGS-12";
  capReservationId: string;
  capReservationCoversExtraCalls: boolean;
  extraCalls: number;
  extraInputTokens: number;
  extraSpendMicroUsd: number;
  extraSpendUnknownRows: number;
  gatewayRows: number;
  refusedBatches: number;
  settleFailures: number;
  core8: { scoredPages: number; providerCalls: number; spendMicroUsd: number };
};

const GATEWAY_SUMMARY_KEYS: readonly string[] = [
  "schemaVersion", "placement", "capReservationId", "capReservationCoversExtraCalls", "extraCalls",
  "extraInputTokens", "extraSpendMicroUsd", "extraSpendUnknownRows", "gatewayRows", "refusedBatches",
  "settleFailures", "core8",
];
const GATEWAY_CORE8_KEYS: readonly string[] = ["scoredPages", "providerCalls", "spendMicroUsd"];

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

function boundedInt(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

/** Strict parse; null = refuse (unknown/missing key, non-integer, negative, NaN, huge, wrong type). */
export function parseGatewaySummary(value: unknown): GatewaySummary | null {
  if (!isRecord(value) || !exactKeys(value, GATEWAY_SUMMARY_KEYS)) return null;
  const core8 = value.core8;
  if (!isRecord(core8) || !exactKeys(core8, GATEWAY_CORE8_KEYS)) return null;
  const id = value.capReservationId;
  if (value.schemaVersion !== GATEWAY_SUMMARY_SCHEMA || value.placement !== "PAGEFLAGS-12"
      || typeof id !== "string" || !CAP_RESERVATION_ID.test(id)
      || typeof value.capReservationCoversExtraCalls !== "boolean"
      || !boundedInt(value.extraCalls, GATEWAY_MAX_COUNT)
      || !boundedInt(value.extraInputTokens, GATEWAY_MAX_TOKENS)
      || !boundedInt(value.extraSpendMicroUsd, GATEWAY_MAX_MICRO)
      || !boundedInt(value.extraSpendUnknownRows, GATEWAY_MAX_COUNT)
      || !boundedInt(value.gatewayRows, GATEWAY_MAX_COUNT)
      || !boundedInt(value.refusedBatches, GATEWAY_MAX_COUNT)
      || !boundedInt(value.settleFailures, GATEWAY_MAX_COUNT)
      || !boundedInt(core8.scoredPages, GATEWAY_MAX_COUNT)
      || !boundedInt(core8.providerCalls, GATEWAY_MAX_COUNT)
      || !boundedInt(core8.spendMicroUsd, GATEWAY_MAX_MICRO)
      || value.extraSpendUnknownRows > value.gatewayRows
      || value.refusedBatches > value.gatewayRows) {
    return null;
  }
  return {
    schemaVersion: GATEWAY_SUMMARY_SCHEMA, placement: "PAGEFLAGS-12", capReservationId: id,
    capReservationCoversExtraCalls: value.capReservationCoversExtraCalls,
    extraCalls: value.extraCalls, extraInputTokens: value.extraInputTokens,
    extraSpendMicroUsd: value.extraSpendMicroUsd, extraSpendUnknownRows: value.extraSpendUnknownRows,
    gatewayRows: value.gatewayRows, refusedBatches: value.refusedBatches,
    settleFailures: value.settleFailures,
    core8: {
      scoredPages: core8.scoredPages, providerCalls: core8.providerCalls,
      spendMicroUsd: core8.spendMicroUsd,
    },
  };
}

/** The most extra provider calls a document of `pageCount` pages may make. */
export function maxGatewayCalls(pageCount: number): number {
  return Math.ceil(pageCount / GATEWAY_PAGES_PER_CALL);
}

/** Reserve for the extra calls, batches of <= GATEWAY_PAGES_PER_CALL pages (same token model as CORE-8). */
export function estimateGatewayReserveMicro(input: { textBytesPerBatch: number; pageCount: number }): number {
  const { textBytesPerBatch, pageCount } = input;
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) {
    throw new RangeError("estimateGatewayReserveMicro: pageCount >= 1 required");
  }
  let total = 0;
  for (let done = 0; done < pageCount; done += GATEWAY_PAGES_PER_CALL) {
    total += estimateJevReserveMicro({
      textBytes: textBytesPerBatch, imageCount: Math.min(GATEWAY_PAGES_PER_CALL, pageCount - done),
    });
  }
  return total;
}

export type GatewaySettle =
  | { ok: true; summary: GatewaySummary }
  | { ok: false; code: string };

/*
  Cross-check the summary against this dispatch. Fail closed: a worker that
  reported SHADOW must deliver a valid summary; one for another reservation, or
  with more calls than the reservation's max_calls, is refused.
*/
export function checkGatewaySummary(input: {
  summary: unknown;
  mode: unknown;
  capReservationId: string;
  pageCount: number;
}): GatewaySettle | null {
  const present = input.summary !== undefined && input.summary !== null;
  if (!present) return input.mode === "SHADOW" ? { ok: false, code: "GATEWAY_SUMMARY_MISSING" } : null;
  const summary = parseGatewaySummary(input.summary);
  if (summary === null) return { ok: false, code: "GATEWAY_SUMMARY_INVALID" };
  if (summary.capReservationId !== input.capReservationId) {
    return { ok: false, code: "GATEWAY_RESERVATION_MISMATCH" };
  }
  if (summary.extraCalls > maxGatewayCalls(input.pageCount)) {
    return { ok: false, code: "GATEWAY_CALLS_EXCEED_RESERVATION" };
  }
  return { ok: true, summary };
}

/*
  Persistence shape: snake_case row keys match
  foundation_jev_gate_receipts / the jev_gate_record_receipts RPC. The
  worker receipt carries no tenant identity, so workspace/document/
  operation come from the dispatch. input_tokens / spend_micro hold the
  batch totals on the first page of each batch only (null on the rest)
  so SUM over rows is the true spend; batch_* columns preserve the
  worker's repeated per-page values -- never SUM batch_spend_micro.
*/
export type GateReceiptRow = {
  workspace_key: string;
  document_id: string;
  version_key: string | null;
  operation_key: string;
  page_index0: number;
  stage: string;
  mode: GateContextMode;
  verdict: string | null;
  top1_probability: number | null;
  margin: number | null;
  recommended_action: string | null;
  executed_action: string | null;
  reason_code: string | null;
  divergence: boolean | null;
  provider: JevProvider;
  model_id: string | null;
  model_revision: string | null;
  model_fingerprint: string | null;
  question_set: string | null;
  config_hash: string | null;
  input_render_sha256: string | null;
  input_state_sha256: string | null;
  render_profile: Record<string, unknown> | null;
  probabilities: Record<string, unknown> | null;
  policy_version: string | null;
  thresholds: Record<string, unknown> | null;
  hard_constraints: Record<string, unknown> | null;
  input_tokens: number | null;
  spend_micro: number | null;
  receipt_schema: string;
  gate_state: string;
  margin_state: string | null;
  champion_route: string;
  gate_authority: string;
  calibration: string;
  prompt_sha256: string;
  legacy_calibrated_prompt_sha256: string;
  render_spec: string;
  cap_reservation_id: string | null;
  batch_index: number | null;
  batch_input_tokens: number | null;
  batch_spend_micro: number | null;
  batch_latency_ms: number | null;
  provider_request_id: string | null;
  answers: Record<string, unknown> | null;
};

/*
  Split transmission (cand-053): a document too large for one reader request
  is sent as page-range chunks, each its own operation (documentId +
  chunk inputSha256). The worker states where the chunk sits; the control
  plane re-maps local pages to global ones and validates the whole set.
  No DDL: chunk metadata rides in the nullable render_profile jsonb.
*/
export type JevChunk = {
  index: number;
  count: number;
  pageOffset: number;
  parentSha256: string;
  chunkSha256: string;
  parentPageCount: number;
};

const CHUNK_KEYS = ["index", "count", "pageOffset", "parentSha256", "chunkSha256", "parentPageCount"];
const MAX_GLOBAL_PAGES = 99_999;
const CHUNK_ROWS_PAGE = 1000;
const CHUNK_ROWS_MAX_PAGES = 120;

function nonNegInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Strict parse of the `complete` body's `chunk`; null = refuse. */
export function parseJevChunk(value: unknown): JevChunk | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== CHUNK_KEYS.length || !CHUNK_KEYS.every((key) => keys.includes(key))) return null;
  const { index, count, pageOffset, parentSha256, chunkSha256, parentPageCount } = value;
  if (!nonNegInt(index) || !nonNegInt(count) || !nonNegInt(pageOffset) || !nonNegInt(parentPageCount)
      || count < 2 || index >= count || parentPageCount < count || parentPageCount > MAX_GLOBAL_PAGES
      || pageOffset >= parentPageCount
      || typeof parentSha256 !== "string" || !HEX64.test(parentSha256)
      || typeof chunkSha256 !== "string" || !HEX64.test(chunkSha256)) {
    return null;
  }
  return { index, count, pageOffset, parentSha256, chunkSha256, parentPageCount };
}

/** A stored receipt row, reduced to what the chunk-set checks need. */
export type JevChunkRow = {
  operation_key: string;
  page_index0: number;
  render_profile: Record<string, unknown> | null;
};

function chunkOfRow(row: JevChunkRow): JevChunk | null {
  return row.render_profile === null ? null : parseJevChunk(row.render_profile.chunk);
}

function sameChunk(a: JevChunk, b: JevChunk): boolean {
  return CHUNK_KEYS.every((key) => a[key as keyof JevChunk] === b[key as keyof JevChunk]);
}

/*
  Validate one chunk's receipts against the chunk set already stored for the
  document. Returns a typed refusal code, or null when the chunk may be
  stored. Local pages must be exactly 0..n-1 (n = receipts in the chunk), so
  "local < the chunk's page count" and "no gap inside a chunk" hold together.
  A replay (same operation_key) must carry identical chunk metadata.
*/
export function jevChunkRefusal(
  chunk: JevChunk,
  receipts: readonly WorkerGateReceipt[],
  operationKey: string,
  existing: readonly JevChunkRow[],
): string | null {
  const n = receipts.length;
  if (receipts.some((receipt) => receipt.pageIndex0 >= n)) return "CHUNK_LOCAL_PAGE_OUT_OF_RANGE";
  if (chunk.pageOffset + n > chunk.parentPageCount
      || chunk.pageOffset + n - 1 >= MAX_GLOBAL_PAGES) {
    return "CHUNK_PAGES_EXCEED_PARENT";
  }
  const end = chunk.pageOffset + n;
  for (const row of existing) {
    const other = chunkOfRow(row);
    if (row.operation_key === operationKey) {
      if (other === null || !sameChunk(other, chunk)) return "CHUNK_REPLAY_MISMATCH";
      continue;
    }
    const inRange = row.page_index0 >= chunk.pageOffset && row.page_index0 < end;
    if (other === null) {
      if (inRange) return "CHUNK_DUPLICATE_GLOBAL_PAGE";
      continue;
    }
    if (other.parentSha256 !== chunk.parentSha256) return "CHUNK_PARENT_MISMATCH";
    if (other.count !== chunk.count || other.parentPageCount !== chunk.parentPageCount) {
      return "CHUNK_SET_MISMATCH";
    }
    if (other.index === chunk.index) return "CHUNK_DUPLICATE_INDEX";
    if (inRange) return "CHUNK_RANGE_OVERLAP";
  }
  return null;
}

/*
  A document has receipts only when all `count` chunks are stored, agree on
  the set, and their global pages are contiguous, unique, and sum to
  parentPageCount. rows = every stored row of ONE document. Any legacy
  (chunk-less) row or inconsistency reads as incomplete.
*/
export function jevChunkSetComplete(rows: readonly JevChunkRow[]): boolean {
  const byOperation = new Map<string, { chunk: JevChunk; pages: number[] }>();
  for (const row of rows) {
    const chunk = chunkOfRow(row);
    if (chunk === null) return false;
    const entry = byOperation.get(row.operation_key);
    if (entry === undefined) byOperation.set(row.operation_key, { chunk, pages: [row.page_index0] });
    else if (!sameChunk(entry.chunk, chunk)) return false;
    else entry.pages.push(row.page_index0);
  }
  const entries = [...byOperation.values()];
  if (entries.length === 0) return false;
  const { count, parentSha256, parentPageCount } = entries[0].chunk;
  if (entries.length !== count) return false;
  const indexes = new Set<number>();
  const globalPages = new Set<number>();
  for (const { chunk, pages } of entries) {
    if (chunk.count !== count || chunk.parentSha256 !== parentSha256
        || chunk.parentPageCount !== parentPageCount) {
      return false;
    }
    indexes.add(chunk.index);
    pages.sort((a, b) => a - b);
    for (const [position, page] of pages.entries()) {
      if (page !== chunk.pageOffset + position || page >= parentPageCount || globalPages.has(page)) {
        return false;
      }
      globalPages.add(page);
    }
  }
  return indexes.size === count && globalPages.size === parentPageCount;
}

export function gateReceiptRows(
  receipts: readonly WorkerGateReceipt[],
  identity: {
    workspaceKey: string;
    documentId: string;
    versionKey?: string | null;
    operationKey: string;
    chunk?: JevChunk | null;
    /** Flag ON only: rides in render_profile (jsonb, no DDL) of the document's first row. */
    gatewaySummary?: GatewaySummary | null;
  },
): GateReceiptRow[] {
  const firstPageOfBatch = new Map<number, number>();
  for (const receipt of receipts) {
    if (receipt.batchIndex === null) continue;
    const current = firstPageOfBatch.get(receipt.batchIndex);
    if (current === undefined || receipt.pageIndex0 < current) {
      firstPageOfBatch.set(receipt.batchIndex, receipt.pageIndex0);
    }
  }
  const firstPage = identity.gatewaySummary ? Math.min(...receipts.map((r) => r.pageIndex0)) : -1;
  return receipts.map((receipt) => {
    const batchTotalsHere = receipt.batchIndex !== null
      && firstPageOfBatch.get(receipt.batchIndex) === receipt.pageIndex0;
    return {
      workspace_key: identity.workspaceKey,
      document_id: identity.documentId,
      version_key: identity.versionKey ?? null,
      operation_key: identity.operationKey,
      // Chunked: global page = chunk offset + the chunk-local page the worker reported.
      page_index0: (identity.chunk?.pageOffset ?? 0) + receipt.pageIndex0,
      stage: "ocr_routing",
      mode: receipt.mode,
      verdict: receipt.verdict,
      top1_probability: receipt.top1,
      margin: receipt.margin,
      recommended_action: receipt.recommendedRoute,
      executed_action: receipt.executedRoute,
      reason_code: receipt.reasonCodes.join(","),
      divergence: receipt.divergence,
      provider: "jev",
      model_id: receipt.modelId,
      model_revision: receipt.servedModelId,
      model_fingerprint: null,
      question_set: receipt.profile,
      config_hash: receipt.configSha256,
      input_render_sha256: receipt.imageSha256,
      input_state_sha256: null,
      render_profile: identity.chunk || (identity.gatewaySummary && receipt.pageIndex0 === firstPage)
        ? {
          ...(identity.chunk ? { chunk: identity.chunk } : {}),
          ...(identity.gatewaySummary && receipt.pageIndex0 === firstPage
            ? { gatewaySummary: identity.gatewaySummary } : {}),
        }
        : null,
      probabilities: receipt.probabilities,
      policy_version: null,
      thresholds: null,
      hard_constraints: null,
      input_tokens: batchTotalsHere ? receipt.batchInputTokens : null,
      spend_micro: batchTotalsHere ? receipt.batchSpendMicroUsd : null,
      receipt_schema: receipt.schemaVersion,
      gate_state: receipt.state,
      margin_state: receipt.marginState,
      champion_route: receipt.championRoute,
      gate_authority: receipt.authority,
      calibration: receipt.calibration,
      prompt_sha256: receipt.promptSha256,
      legacy_calibrated_prompt_sha256: receipt.legacyCalibratedPromptSha256,
      render_spec: receipt.renderSpec,
      cap_reservation_id: receipt.capReservationId,
      batch_index: receipt.batchIndex,
      batch_input_tokens: receipt.batchInputTokens,
      batch_spend_micro: receipt.batchSpendMicroUsd,
      batch_latency_ms: receipt.batchLatencyMs,
      provider_request_id: receipt.providerRequestId,
      answers: receipt.answers,
    };
  });
}

export type CapResult = { ok: boolean; code: string; reservationId?: string; reservedMicro?: number };

/** PostgREST answers at most this many rows; a count at the bound is reported as truncated. */
const USAGE_ROWS_MAX = 1000;

export type JevRoutingUsage = {
  committedMicro: number;
  activePages: number;
  escalatedPages: number;
  truncated: boolean;
};

export interface JevGateStore {
  readConfig(workspaceKey: string): Promise<JevGateConfig>;
  /**
   * Admission facts from the DB only (allowlist row, migration
   * 20261213150000). Null when the row or the columns are absent: the
   * dispatch handler treats that as champion, never as consent. The CDR
   * never asserts these facts.
   */
  readAdmissionFacts(workspaceKey: string): Promise<AdmissionFacts | null>;
  reserve(input: {
    workspaceKey: string; provider: JevProvider; operationKey: string;
    amountMicro: number; capMicro: number;
    windowStart: string; windowEnd: string; expiresAt: string;
    metadata: Record<string, string | number | boolean>;
  }): Promise<CapResult>;
  settle(input: {
    workspaceKey: string; operationKey: string; settledMicro: number;
    responseSha256: string | null; servedModel: string | null;
  }): Promise<CapResult>;
  release(input: { workspaceKey: string; operationKey: string }): Promise<CapResult>;
  recordReceipts(rows: readonly GateReceiptRow[]): Promise<number>;
  /**
   * Stored rows of one document, for split-transmission set checks. Null =
   * unreadable or truncated: a chunk is then refused (fail closed). Absent on
   * a store that cannot read = chunks refused too.
   */
  readChunkRows?(workspaceKey: string, documentId: string): Promise<JevChunkRow[] | null>;
  /** Today's spend and active-mode page counts, for the status surface. Null = unreadable. */
  readRoutingUsage?(workspaceKey: string, windowStart: string): Promise<JevRoutingUsage | null>;
  /** True only when an operator cleared these exact bytes. Absent method or any failure = unknown. */
  readInjectionClearance?(workspaceKey: string, inputSha256: string): Promise<boolean>;
}

/*
  Supabase-backed store. Every failure reads as OFF / refusal: a control
  plane outage must degrade to the champion path, never block OCR and never
  admit spend it could not record.
*/
export function createSupabaseJevGateStore(
  env: Readonly<Record<string, string | undefined>> = process.env,
): JevGateStore {
  const config = readSupabaseAdminConfig(env);
  async function rpc(name: string, body: Record<string, unknown>): Promise<unknown> {
    if (!config) return null;
    try {
      const response = await supabaseAdminRequest(config, `/rest/v1/rpc/${name}`, {
        method: "POST", body: JSON.stringify(body),
      });
      if (!response.ok) return null;
      return await response.json() as unknown;
    } catch {
      return null;
    }
  }
  function capResult(value: unknown): CapResult {
    if (!isRecord(value) || typeof value.ok !== "boolean" || typeof value.code !== "string") {
      return { ok: false, code: "STORE_UNAVAILABLE" };
    }
    return {
      ok: value.ok, code: value.code,
      reservationId: typeof value.reservation_id === "string" ? value.reservation_id : undefined,
      reservedMicro: typeof value.reserved_micro === "number" ? value.reserved_micro : undefined,
    };
  }
  return {
    async readConfig(workspaceKey) {
      if (!config || !WORKSPACE_KEY.test(workspaceKey)) return JEV_GATE_OFF;
      try {
        const [configResponse, allowResponse] = await Promise.all([
          supabaseAdminRequest(config,
            "/rest/v1/foundation_jev_gate_config?id=eq.1&select=mode,daily_cap_micro,max_pages_per_document"),
          supabaseAdminRequest(config,
            `/rest/v1/foundation_jev_gate_allowlist?workspace_key=eq.${encodeURIComponent(workspaceKey)}&select=enabled,cap_micro_override`),
        ]);
        if (!configResponse.ok || !allowResponse.ok) return JEV_GATE_OFF;
        const configRows = await configResponse.json() as unknown;
        const allowRows = await allowResponse.json() as unknown;
        if (!Array.isArray(configRows) || configRows.length !== 1 || !isRecord(configRows[0])) {
          return JEV_GATE_OFF;
        }
        const row = configRows[0];
        if (row.mode !== "off" && !isGateContextMode(row.mode)) return JEV_GATE_OFF;
        const allow = Array.isArray(allowRows) && isRecord(allowRows[0]) ? allowRows[0] : null;
        return {
          mode: row.mode,
          dailyCapMicro: typeof row.daily_cap_micro === "number" ? row.daily_cap_micro : 0,
          maxPagesPerDocument: typeof row.max_pages_per_document === "number" ? row.max_pages_per_document : 0,
          allowlisted: allow?.enabled === true,
          capMicroOverride: typeof allow?.cap_micro_override === "number" ? allow.cap_micro_override : null,
        };
      } catch {
        return JEV_GATE_OFF;
      }
    },
    async readInjectionClearance(workspaceKey, inputSha256) {
      const hex = inputSha256.replace(/^sha256:/, "");
      if (!config || !WORKSPACE_KEY.test(workspaceKey) || !HEX64.test(hex)) return false;
      try {
        const response = await supabaseAdminRequest(config,
          `/rest/v1/foundation_jev_injection_clearances?workspace_key=eq.${encodeURIComponent(workspaceKey)}&input_sha256=eq.${hex}&select=input_sha256`);
        if (!response.ok) return false;
        const rows = await response.json() as unknown;
        return Array.isArray(rows) && rows.length === 1 && isRecord(rows[0]) && rows[0].input_sha256 === hex;
      } catch {
        return false;
      }
    },
    async readAdmissionFacts(workspaceKey) {
      if (!config || !WORKSPACE_KEY.test(workspaceKey)) return null;
      try {
        const response = await supabaseAdminRequest(config,
          `/rest/v1/foundation_jev_gate_allowlist?workspace_key=eq.${encodeURIComponent(workspaceKey)}&select=consent_granted,external_transfer_allowed,sensitivity`);
        if (!response.ok) return null;
        const rows = await response.json() as unknown;
        if (!Array.isArray(rows) || !isRecord(rows[0])) return null;
        const row = rows[0];
        const sensitivity: SourceSensitivity =
          row.sensitivity === "public" || row.sensitivity === "private"
          || row.sensitivity === "sensitive" ? row.sensitivity : "unknown";
        return {
          consentGranted: row.consent_granted === true,
          externalTransferAllowed: row.external_transfer_allowed === true,
          sensitivity,
        };
      } catch {
        return null;
      }
    },
    async reserve(input) {
      return capResult(await rpc("jev_gate_reserve", {
        p_workspace_key: input.workspaceKey, p_provider: input.provider,
        p_operation_key: input.operationKey, p_amount_micro: input.amountMicro,
        p_cap_micro: input.capMicro, p_window_start: input.windowStart,
        p_window_end: input.windowEnd, p_expires_at: input.expiresAt,
        p_metadata: input.metadata,
      }));
    },
    async settle(input) {
      return capResult(await rpc("jev_gate_settle", {
        p_workspace_key: input.workspaceKey, p_operation_key: input.operationKey,
        p_settled_micro: input.settledMicro, p_response_sha256: input.responseSha256,
        p_served_model: input.servedModel,
      }));
    },
    async release(input) {
      return capResult(await rpc("jev_gate_release", {
        p_workspace_key: input.workspaceKey, p_operation_key: input.operationKey,
      }));
    },
    async recordReceipts(rows) {
      if (rows.length === 0) return 0;
      const value = await rpc("jev_gate_record_receipts", { p_rows: rows });
      return typeof value === "number" ? value : 0;
    },
    async readRoutingUsage(workspaceKey, windowStart) {
      if (!config || !WORKSPACE_KEY.test(workspaceKey)) return null;
      const who = `workspace_key=eq.${encodeURIComponent(workspaceKey)}`;
      const since = encodeURIComponent(windowStart);
      try {
        const [ledgerResponse, receiptResponse] = await Promise.all([
          supabaseAdminRequest(config,
            `/rest/v1/foundation_jev_cap_ledger?${who}&provider=eq.jev&window_start=eq.${since}&status=in.(reserved,settled)&select=status,reserved_micro,settled_micro&limit=${USAGE_ROWS_MAX}`),
          supabaseAdminRequest(config,
            `/rest/v1/foundation_jev_gate_receipts?${who}&mode=eq.active&created_at=gte.${since}&select=champion_route,executed_action&limit=${USAGE_ROWS_MAX}`),
        ]);
        if (!ledgerResponse.ok || !receiptResponse.ok) return null;
        const ledger = await ledgerResponse.json() as unknown;
        const receipts = await receiptResponse.json() as unknown;
        if (!Array.isArray(ledger) || !Array.isArray(receipts)
            || !ledger.every(isRecord) || !receipts.every(isRecord)) return null;
        let committedMicro = 0;
        for (const row of ledger) {
          const amount = row.status === "settled" ? row.settled_micro : row.reserved_micro;
          if (!Number.isSafeInteger(amount)) return null;
          committedMicro += amount as number;
        }
        return {
          committedMicro,
          activePages: receipts.length,
          escalatedPages: receipts.filter(
            (row) => row.champion_route === "native" && row.executed_action === "raster").length,
          truncated: ledger.length >= USAGE_ROWS_MAX || receipts.length >= USAGE_ROWS_MAX,
        };
      } catch {
        return null;
      }
    },
    async readChunkRows(workspaceKey, documentId) {
      if (!config || !WORKSPACE_KEY.test(workspaceKey)) return null;
      const base = `/rest/v1/foundation_jev_gate_receipts?workspace_key=eq.${encodeURIComponent(workspaceKey)}&document_id=eq.${encodeURIComponent(documentId)}&select=operation_key,page_index0,render_profile&order=operation_key.asc,page_index0.asc&limit=${CHUNK_ROWS_PAGE}`;
      const all: JevChunkRow[] = [];
      try {
        // Paged read: PostgREST caps one response at 1000 rows, a document may hold more.
        for (let page = 0; page < CHUNK_ROWS_MAX_PAGES; page += 1) {
          const response = await supabaseAdminRequest(config, `${base}&offset=${page * CHUNK_ROWS_PAGE}`);
          if (!response.ok) return null;
          const rows = await response.json() as unknown;
          if (!Array.isArray(rows) || !rows.every((row) => isRecord(row)
              && typeof row.operation_key === "string" && Number.isSafeInteger(row.page_index0)
              && (row.render_profile === null || isRecord(row.render_profile)))) {
            return null;
          }
          all.push(...rows as JevChunkRow[]);
          if (rows.length < CHUNK_ROWS_PAGE) return all;
        }
        return null; // more rows than any document can hold: refuse rather than guess
      } catch {
        return null;
      }
    },
  };
}

export type GateDispatchPlan =
  | { kind: "champion"; reasonCodes: readonly string[] }
  | {
      kind: "gate";
      headers: Record<string, string>;
      context: GateContext;
      reservedMicro: number;
    };

/*
  Pre-dispatch: admission -> cap reserve -> signed context header. Any
  refusal or failure returns the champion plan; the caller dispatches OCR
  exactly as today. operationKey is the document attempt id (idempotency).
*/
export async function prepareGateDispatch(input: {
  store: JevGateStore;
  secret: string;
  workspaceKey: string;
  facts: AdmissionFacts;
  operationKey: string;
  pageCount: number;
  textBytesPerBatch: number;
  binding: { timestamp: string; requestId: string; inputSha256: string };
  now: Date;
  reservationTtlSeconds?: number;
  /** TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED: also reserve the extra PAGEFLAGS calls (max_calls). */
  gatewaySummaryEnabled?: boolean;
  /** TAVONEL_JEV_POSTOCR_CONTEXT_ENABLED: reserve the J03 calls and sign the three J03 keys (shadow only). */
  postocrContextEnabled?: boolean;
  /** TAVONEL_JEV_GATE_WORKER_CONTRACT === "2": reserve and sign the J01/J04 keys (shadow + gateway only). */
  workerContract2?: boolean;
  /** The caller keeps the reader's answer. Absent = an "active" config signs "shadow". */
  applyRouting?: boolean;
}): Promise<GateDispatchPlan> {
  const config = await input.store.readConfig(input.workspaceKey);
  const admission = evaluateAdmission(input.workspaceKey, config, input.facts);
  if (!admission.admitted) return { kind: "champion", reasonCodes: admission.reasonCodes };
  /*
    Admission has already refused "off" and every missing hard
    constraint (allowlist, consent, external transfer, public source,
    positive effective cap, positive page cap) without touching the
    reserve. Both admitted modes, "shadow" and "canary", use the same
    reserve + signed-context path; the context carries the admitted mode
    (see the canary contract at the top). A worker that does not
    implement canary refuses the context fail-closed
    (GATE_MODE_UNSUPPORTED), so the DB mode must stay off/shadow until
    the paired worker contract lands.
  */
  const mode: GateContextMode = admission.mode === "active" && input.applyRouting !== true
    ? "shadow" : admission.mode;
  const reservationTtlSeconds = input.reservationTtlSeconds ?? 900;
  if (!Number.isSafeInteger(reservationTtlSeconds) || reservationTtlSeconds < 1) {
    return { kind: "champion", reasonCodes: ["RESERVATION_TTL_INVALID"] };
  }
  if (!Number.isSafeInteger(input.pageCount) || input.pageCount < 1
      || input.pageCount > admission.maxPages) {
    return { kind: "champion", reasonCodes: ["PAGE_COUNT_OVER_CAP"] };
  }
  let amountMicro: number;
  try {
    amountMicro = estimateJevDocumentReserveMicro({
      textBytesPerBatch: input.textBytesPerBatch, pageCount: input.pageCount,
    });
  } catch {
    return { kind: "champion", reasonCodes: ["ESTIMATE_INVALID"] };
  }
  let maxExtraCalls = 0;
  if (input.gatewaySummaryEnabled === true) {
    try {
      amountMicro += estimateGatewayReserveMicro({
        textBytesPerBatch: input.textBytesPerBatch, pageCount: input.pageCount,
      });
    } catch {
      return { kind: "champion", reasonCodes: ["ESTIMATE_INVALID"] };
    }
    maxExtraCalls = maxGatewayCalls(input.pageCount);
  }
  // J03 runs on shadow contexts only; canary keeps the 5-key context and reservation.
  const postocr = input.postocrContextEnabled === true && mode === "shadow";
  const postocrMaxCalls = postocr ? maxPostocrCalls(input.pageCount) : 0;
  if (postocr) amountMicro += estimatePostocrReserveMicro(input.pageCount);
  const { windowStart, windowEnd } = dailyWindowUtc(input.now);
  const expiresAt = new Date(
    input.now.getTime() + reservationTtlSeconds * 1000,
  ).toISOString();
  /*
    The context expiry is epoch seconds and the worker refuses anything
    more than 3600s out, whatever the ledger reservation TTL is.
  */
  const contextExpiresAt = Math.floor(
    (input.now.getTime()
      + Math.min(reservationTtlSeconds, GATE_CONTEXT_MAX_TTL_SECONDS) * 1000) / 1000,
  );
  const reserved = await input.store.reserve({
    workspaceKey: input.workspaceKey, provider: "jev",
    operationKey: input.operationKey, amountMicro, capMicro: admission.capMicro,
    windowStart, windowEnd, expiresAt,
    metadata: {
      page_count: input.pageCount, mode,
      ...(input.gatewaySummaryEnabled === true ? { gateway_max_calls: maxExtraCalls } : {}),
      ...(postocr ? { postocr_max_calls: postocrMaxCalls } : {}),
    },
  });
  if (!reserved.ok || !reserved.reservationId) {
    return { kind: "champion", reasonCodes: [reserved.code] };
  }
  /*
    The ledger answers REPLAY for a document attempt (documentId + inputSha256) it has already
    reserved, whatever state that row is in. The earlier attempt already had its one dispatch
    (or released it); a second reader call on the same document would be spend the ledger cannot
    record, because complete is refused on a released/settled row. Never gate a replay, and never
    release it: the row belongs to the earlier attempt and expires on its own TTL.
  */
  if (reserved.code === "REPLAY") {
    return { kind: "champion", reasonCodes: ["OPERATION_REPLAY"] };
  }
  if (!CAP_RESERVATION_ID.test(reserved.reservationId)) {
    await input.store.release({ workspaceKey: input.workspaceKey, operationKey: input.operationKey });
    return { kind: "champion", reasonCodes: ["RESERVATION_ID_INVALID"] };
  }
  /*
    J01/J04 spend never comes back to the control plane, so its worst case is booked on its own ledger row,
    settled in full before the context is signed. Any failure leaves the context exactly as without the contract.
  */
  let shadowKeys: Partial<GateContext> = {};
  if (input.workerContract2 === true && input.gatewaySummaryEnabled === true && mode === "shadow") {
    try {
      if (await input.store.readInjectionClearance?.(input.workspaceKey, input.binding.inputSha256) === true) {
        const { amountMicro: shadowMicro, ...callCaps } = estimateShadowReserve(input.pageCount);
        const row = { workspaceKey: input.workspaceKey, operationKey: `${input.operationKey}:jx` };
        const extra = await input.store.reserve({
          ...row, provider: "jev", amountMicro: shadowMicro, capMicro: admission.capMicro,
          windowStart, windowEnd, expiresAt, metadata: { page_count: input.pageCount, placement: "J01-J04" },
        });
        // A REPLAY row belongs to an earlier attempt: no keys, and never release it.
        if (extra.ok && extra.code === "RESERVED") {
          const settled = await input.store.settle({
            ...row, settledMicro: shadowMicro, responseSha256: null, servedModel: null,
          });
          if (settled.ok) {
            shadowKeys = { private: false, sensitive: false, injectionSuspect: false, ...callCaps };
          } else {
            await input.store.release(row);
          }
        }
      }
    } catch {
      shadowKeys = {};
    }
  }
  const context: GateContext = {
    mode,
    profile: GATE_PROFILE,
    /*
      Judge exactly this document's pages, not the workspace page cap:
      the worker also refuses maxPages above its own PAGES_LIMIT, and a
      document that reached OCR dispatch is already within it.
    */
    maxPages: input.pageCount,
    capReservationId: reserved.reservationId,
    expiresAt: contextExpiresAt,
    // Admission has already required sensitivity "public", so both facts are false here.
    ...(postocr ? { private: false, sensitive: false, postocrMaxCalls } : {}),
    ...shadowKeys,
  };
  let headers: Record<string, string>;
  try {
    headers = signGateContext(input.secret, input.binding, context);
  } catch {
    await input.store.release({ workspaceKey: input.workspaceKey, operationKey: input.operationKey });
    return { kind: "champion", reasonCodes: ["SIGNING_UNCONFIGURED"] };
  }
  return {
    kind: "gate",
    headers,
    context,
    reservedMicro: reserved.reservedMicro ?? amountMicro,
  };
}

export type GateDispatchCompletion = {
  settled: boolean;
  code: string;
  settledMicro: number;
  usageMissing: boolean;
  reserveUnderrun: boolean;
  batchesSettled: number;
  receiptsRecorded: number;
  receiptsRefused: boolean;
  /** Present only for a chunked complete: null = accepted, else the typed refusal. */
  chunkCode?: string | null;
  /** Flag ON only. Null = summary accepted (or none sent); else the typed refusal. */
  gatewayCode?: string | null;
  gatewaySpendMicro?: number;
  /** J03 flag ON only: the upper bound added to the settle (not measured spend). */
  postocrBookedMicro?: number;
};

/*
  Post-dispatch: persist receipts and settle from them (batch spend once
  per batchIndex; see settleAmountFromReceipts). Receipts that fail
  validation, or that echo a different capReservationId, are refused
  (persist nothing) and the full reserve settles -- spend is never
  estimated down. Refusal receipts from the worker (capReservationId
  null: the context was refused before any egress) are persisted as
  evidence but still settle the full reserve, because their spend
  fields cannot prove nothing was billed. Failures are reported, not
  thrown: the OCR result already exists, and an unsettled reservation
  is swept by jev_gate_expire.
*/
export async function completeGateDispatch(input: {
  store: JevGateStore;
  workspaceKey: string;
  documentId: string;
  versionKey?: string | null;
  operationKey: string;
  capReservationId: string;
  reservedMicro: number;
  gateReceipts: unknown;
  responseSha256: string | null;
  chunk?: JevChunk | null;
  /**
   * A chunk the handler already refused (malformed / sha mismatch) after the
   * reader was billed: nothing is stored and the full reserve settles.
   */
  chunkRefusal?: string | null;
  /** Flag ON only (handler passes nothing otherwise): worker run summary + the mode it reported. */
  gatewaySummaryEnabled?: boolean;
  gatewaySummary?: unknown;
  gatewayMode?: unknown;
  /** Flag ON only: book the J03 upper bound, because J03 spend never comes back from the worker. */
  postocrContextEnabled?: boolean;
}): Promise<GateDispatchCompletion> {
  const receipts = parseGateReceipts(input.gateReceipts);
  const foreignReservation = receipts !== null && receipts.some(
    (receipt) => receipt.capReservationId !== null
      && receipt.capReservationId !== input.capReservationId);
  let chunkCode: string | null = input.chunkRefusal ?? null;
  if (input.chunk && receipts !== null && !foreignReservation) {
    const existing = input.store.readChunkRows
      ? await input.store.readChunkRows(input.workspaceKey, input.documentId) : null;
    chunkCode = existing === null ? "CHUNK_STORE_UNAVAILABLE"
      : jevChunkRefusal(input.chunk, receipts, input.operationKey, existing);
    if (chunkCode === "CHUNK_STORE_UNAVAILABLE") {
      // Transient read failure: store nothing and do NOT settle, so the sender's retry
      // of complete can still succeed on the same reservation.
      return {
        settled: false, code: chunkCode, settledMicro: 0, usageMissing: false,
        reserveUnderrun: false, batchesSettled: 0, receiptsRecorded: 0,
        receiptsRefused: false, chunkCode,
      };
    }
  }
  const gateway = input.gatewaySummaryEnabled === true && receipts !== null && !foreignReservation
      && chunkCode === null
    ? checkGatewaySummary({
      summary: input.gatewaySummary, mode: input.gatewayMode,
      capReservationId: input.capReservationId, pageCount: receipts.length,
    })
    : null;
  const gatewayCode = gateway !== null && !gateway.ok ? gateway.code : null;
  const receiptsRefused = receipts === null || foreignReservation || chunkCode !== null
    || gatewayCode !== null;
  const receiptsRecorded = receiptsRefused || receipts === null ? 0
    : await input.store.recordReceipts(gateReceiptRows(receipts, {
      workspaceKey: input.workspaceKey,
      documentId: input.documentId,
      versionKey: input.versionKey ?? null,
      operationKey: input.operationKey,
      chunk: input.chunk ?? null,
      gatewaySummary: gateway?.ok ? gateway.summary : null,
    }));
  const amount: ReceiptSettleAmount = receipts === null || foreignReservation || chunkCode !== null
      || gatewayCode !== null
    ? {
      ...settleAmountFromUsage(null, input.reservedMicro), batchesSettled: 0,
    }
    : settleAmountFromReceipts(receipts, input.reservedMicro, input.capReservationId);
  /*
    CORE-8 spend + the extra calls' spend, one number; unknown anywhere (usage missing, or a gateway
    row whose spend is unknown) keeps the full reserve: never estimated down. A refused summary books
    the full reserve (the calls were made) but is reported as NOT settled from evidence.
  */
  let gatewaySpendMicro = 0;
  if (gateway?.ok) {
    gatewaySpendMicro = gateway.summary.extraSpendMicroUsd;
    if (gateway.summary.extraSpendUnknownRows > 0 && !amount.usageMissing) {
      amount.settledMicro = input.reservedMicro;
      amount.usageMissing = true;
    } else if (!amount.usageMissing) {
      amount.settledMicro += gatewaySpendMicro;
      amount.reserveUnderrun = amount.settledMicro > input.reservedMicro;
    }
  }
  /*
    J03 runs after the response and writes its spend to the worker ledger only, so it is booked at its upper
    bound for the pages it may send: the shadow pages CORE-8 SCORED. Unknown spend already holds the full
    reserve, which includes J03.
  */
  let postocrBookedMicro = 0;
  if (input.postocrContextEnabled === true && receipts !== null && !amount.usageMissing) {
    const scored = receipts.filter((r) => r.mode === "shadow" && r.state === "SCORED").length;
    if (scored > 0) {
      postocrBookedMicro = estimatePostocrReserveMicro(scored);
      amount.settledMicro += postocrBookedMicro;
      amount.reserveUnderrun = amount.settledMicro > input.reservedMicro;
    }
  }
  const servedModels = new Set(
    (receipts ?? []).map((receipt) => receipt.servedModelId)
      .filter((model): model is string => model !== null));
  const settled = await input.store.settle({
    workspaceKey: input.workspaceKey, operationKey: input.operationKey,
    settledMicro: amount.settledMicro, responseSha256: input.responseSha256,
    servedModel: servedModels.size === 1 ? [...servedModels][0] : null,
  });
  return {
    settled: settled.ok && gatewayCode === null, code: settled.code, settledMicro: amount.settledMicro,
    usageMissing: amount.usageMissing, reserveUnderrun: amount.reserveUnderrun,
    batchesSettled: amount.batchesSettled,
    receiptsRecorded, receiptsRefused,
    ...(input.chunk || input.chunkRefusal ? { chunkCode } : {}),
    ...(input.gatewaySummaryEnabled === true ? { gatewayCode, gatewaySpendMicro } : {}),
    ...(input.postocrContextEnabled === true ? { postocrBookedMicro } : {}),
  };
}

export const JEV_ROUTING_STATUS_SCHEMA = "tavonel.jev_routing_status.v1";

/*
  Read-only status for one workspace. Reports what the control plane would
  decide now; whether a given dispatch can apply it depends on the CDR path
  (appliesTo), which this side cannot see. Reserves and writes nothing.
*/
export async function jevRoutingStatus(input: { store: JevGateStore; workspaceKey: string; now: Date }) {
  const { store, workspaceKey, now } = input;
  const config = await store.readConfig(workspaceKey);
  const facts = await store.readAdmissionFacts(workspaceKey);
  const admission = evaluateAdmission(workspaceKey, config,
    facts ?? { consentGranted: false, externalTransferAllowed: false, sensitivity: "unknown" });
  const { windowStart, windowEnd } = dailyWindowUtc(now);
  const usage = await store.readRoutingUsage?.(workspaceKey, windowStart) ?? null;
  const dailyCapMicro = config.allowlisted ? config.capMicroOverride ?? config.dailyCapMicro : 0;
  return {
    schemaVersion: JEV_ROUTING_STATUS_SCHEMA,
    mode: config.mode,
    activeRouting: config.mode === "active" && admission.admitted,
    admitted: admission.admitted,
    reasonCodes: admission.admitted ? [] : [...admission.reasonCodes],
    dailyCapMicro,
    remainingMicro: usage ? Math.max(0, dailyCapMicro - usage.committedMicro) : null,
    maxPagesPerDocument: config.maxPagesPerDocument,
    windowStart,
    windowEnd,
    today: usage,
    calibration: "UNCALIBRATED" as const,
    policy: "escalate_native_text_to_ocr_only" as const,
    appliesTo: "single_dispatch_runpod_reader" as const,
  };
}

/** Dispatch never reached the reader: release the full reserve. */
export async function releaseGateDispatch(input: {
  store: JevGateStore;
  workspaceKey: string;
  operationKey: string;
}): Promise<CapResult> {
  return input.store.release({ workspaceKey: input.workspaceKey, operationKey: input.operationKey });
}
