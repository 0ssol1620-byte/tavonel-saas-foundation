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

  Gate context header contract (worker must verify identically):
    x-tavonel-gate-context: <base64url(JSON context)>.<base64url(signature)>
    signature = HMAC-SHA256(secret, "gate." + timestamp + "." + requestId +
      "." + inputSha256 + "." + base64url(JSON context))
  reusing the existing OCR HMAC secret and the timestamp/requestId/input
  digest binding of ocr_request_signature (workers/foundation-ocr-gpu/app.py),
  extended with the context so mode/cap-reservation/page-cap/expiry cannot be
  altered in transit. Context JSON keys are emitted in the fixed order of
  GateContext below; the worker parses JSON, it does not re-serialize.

  Admission is an AND of hard constraints and fails closed on anything
  unknown: tenant consent AND external_transfer_allowed AND not
  private/sensitive AND allowlisted AND mode != off. Jev has ROUTING_ONLY
  authority; receipts never carry document text (TDIL decision receipt).
*/

export type JevGateMode = "off" | "shadow" | "canary";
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
  price 1.26e-8 USD/input token = 0.0126 micro/token, integer math only,
  micro = ceil(tokens * 126 / 10000). T_text_ub is the UTF-8 byte count of
  the request JSON without image payloads (byte count bounds BPE tokens);
  T_img_cap 32000 and T_overhead 1024 are provisional until calibration.
*/
export const JEV_IMAGE_TOKEN_CAP = 32_000;
export const JEV_OVERHEAD_TOKENS = 1_024;
export const MISTRAL_PAGE_MICRO = 4_000;

function microFromTokens(tokens: number): number {
  return Math.ceil((tokens * 126) / 10_000);
}

export function estimateJevReserveMicro(input: { textBytes: number; imageCount: number }): number {
  const { textBytes, imageCount } = input;
  if (!Number.isSafeInteger(textBytes) || textBytes < 0
      || !Number.isSafeInteger(imageCount) || imageCount < 1 || imageCount > 8) {
    throw new RangeError("estimateJevReserveMicro: textBytes >= 0 and 1 <= imageCount <= 8 required");
  }
  return microFromTokens(textBytes + imageCount * JEV_IMAGE_TOKEN_CAP + JEV_OVERHEAD_TOKENS);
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

export type GateContext = {
  v: 1;
  mode: Exclude<JevGateMode, "off">;
  workspaceKey: string;
  operationKey: string;
  reservationId: string;
  maxPages: number;
  expiresAt: string;
};

function base64url(bytes: Buffer): string {
  return bytes.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function gateSignature(secret: string, timestamp: string, requestId: string, inputSha256: string, contextB64: string): string {
  const raw = createHmac("sha256", secret)
    .update(`gate.${timestamp}.${requestId}.${inputSha256}.${contextB64}`, "utf8")
    .digest();
  return base64url(raw);
}

export function signGateContext(
  secret: string,
  binding: { timestamp: string; requestId: string; inputSha256: string },
  context: GateContext,
): string {
  if (secret.trim().length < 32) throw new RangeError("signGateContext: secret must be at least 32 characters");
  const contextB64 = base64url(Buffer.from(JSON.stringify(context), "utf8"));
  return `${contextB64}.${gateSignature(secret, binding.timestamp, binding.requestId, binding.inputSha256, contextB64)}`;
}

/** Verify a gate context header; null on any mismatch, expiry, or malformation. */
export function verifyGateContext(
  secret: string,
  binding: { timestamp: string; requestId: string; inputSha256: string },
  header: string,
  now: Date,
): GateContext | null {
  const dot = header.lastIndexOf(".");
  if (dot <= 0) return null;
  const contextB64 = header.slice(0, dot);
  const signature = header.slice(dot + 1);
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
  if (parsed === null || typeof parsed !== "object") return null;
  const c = parsed as Record<string, unknown>;
  if (c.v !== 1 || (c.mode !== "shadow" && c.mode !== "canary")
      || typeof c.workspaceKey !== "string" || !WORKSPACE_KEY.test(c.workspaceKey)
      || typeof c.operationKey !== "string" || c.operationKey.length < 1 || c.operationKey.length > 200
      || typeof c.reservationId !== "string" || c.reservationId.length < 1
      || !Number.isSafeInteger(c.maxPages) || (c.maxPages as number) < 1
      || typeof c.expiresAt !== "string" || Number.isNaN(Date.parse(c.expiresAt))
      || Date.parse(c.expiresAt) <= now.getTime()) {
    return null;
  }
  return c as unknown as GateContext;
}

/*
  Worker gateReceipts (ocr_result optional field) and their persistence shape.
  Snake_case row keys match foundation_jev_gate_receipts / the
  jev_gate_record_receipts RPC. Validation is an allowlist: unknown keys
  (e.g. document text a future worker might add) refuse the whole batch.
*/
export type GateReceiptRow = {
  workspace_key: string;
  document_id: string;
  version_key: string | null;
  operation_key: string;
  page_index0: number;
  stage: string;
  mode: Exclude<JevGateMode, "off">;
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
};

const RECEIPT_KEYS: ReadonlySet<string> = new Set([
  "workspace_key", "document_id", "version_key", "operation_key", "page_index0",
  "stage", "mode", "verdict", "top1_probability", "margin", "recommended_action",
  "executed_action", "reason_code", "divergence", "provider", "model_id",
  "model_revision", "model_fingerprint", "question_set", "config_hash",
  "input_render_sha256", "input_state_sha256", "render_profile", "probabilities",
  "policy_version", "thresholds", "hard_constraints", "input_tokens", "spend_micro",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function optString(value: unknown, max: number): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "string" && value.length >= 1 && value.length <= max ? value : undefined;
}

function optProbability(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "number" && value >= 0 && value <= 1 ? value : undefined;
}

function optNonNegativeInt(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;
}

function optRecord(value: unknown): Record<string, unknown> | null | undefined {
  if (value === null || value === undefined) return null;
  return isRecord(value) ? value : undefined;
}

/** Parse worker gateReceipts; null refuses the batch (persist nothing). */
export function parseGateReceipts(value: unknown): GateReceiptRow[] | null {
  if (!Array.isArray(value) || value.length > 20_000) return null;
  const rows: GateReceiptRow[] = [];
  for (const item of value) {
    if (!isRecord(item) || Object.keys(item).some((key) => !RECEIPT_KEYS.has(key))) return null;
    const workspaceKey = optString(item.workspace_key, 22);
    const documentId = optString(item.document_id, 200);
    const operationKey = optString(item.operation_key, 200);
    const stage = optString(item.stage, 64);
    if (!workspaceKey || !WORKSPACE_KEY.test(workspaceKey) || !documentId || !operationKey
        || !stage || !/^[a-z0-9_]{1,64}$/.test(stage)
        || (item.mode !== "shadow" && item.mode !== "canary")
        || (item.provider !== "jev" && item.provider !== "mistral")
        || !Number.isSafeInteger(item.page_index0)
        || (item.page_index0 as number) < 0 || (item.page_index0 as number) > 99_999
        || (item.divergence !== null && item.divergence !== undefined && typeof item.divergence !== "boolean")) {
      return null;
    }
    const row: GateReceiptRow = {
      workspace_key: workspaceKey,
      document_id: documentId,
      version_key: optString(item.version_key, 200) ?? null,
      operation_key: operationKey,
      page_index0: item.page_index0 as number,
      stage,
      mode: item.mode,
      verdict: optString(item.verdict, 64) ?? null,
      top1_probability: optProbability(item.top1_probability) ?? null,
      margin: optProbability(item.margin) ?? null,
      recommended_action: optString(item.recommended_action, 64) ?? null,
      executed_action: optString(item.executed_action, 64) ?? null,
      reason_code: optString(item.reason_code, 128) ?? null,
      divergence: typeof item.divergence === "boolean" ? item.divergence : null,
      provider: item.provider,
      model_id: optString(item.model_id, 120) ?? null,
      model_revision: optString(item.model_revision, 120) ?? null,
      model_fingerprint: optString(item.model_fingerprint, 200) ?? null,
      question_set: optString(item.question_set, 64) ?? null,
      config_hash: optString(item.config_hash, 64) ?? null,
      input_render_sha256: optString(item.input_render_sha256, 64) ?? null,
      input_state_sha256: optString(item.input_state_sha256, 64) ?? null,
      render_profile: optRecord(item.render_profile) ?? null,
      probabilities: optRecord(item.probabilities) ?? null,
      policy_version: optString(item.policy_version, 64) ?? null,
      thresholds: optRecord(item.thresholds) ?? null,
      hard_constraints: optRecord(item.hard_constraints) ?? null,
      input_tokens: optNonNegativeInt(item.input_tokens) ?? null,
      spend_micro: optNonNegativeInt(item.spend_micro) ?? null,
    };
    // An optional field present but malformed must refuse, not silently null.
    for (const key of RECEIPT_KEYS) {
      if (item[key] !== undefined && item[key] !== null
          && (row as Record<string, unknown>)[key] === null) {
        return null;
      }
    }
    rows.push(row);
  }
  return rows;
}

export type CapResult = { ok: boolean; code: string; reservationId?: string; reservedMicro?: number };

export interface JevGateStore {
  readConfig(workspaceKey: string): Promise<JevGateConfig>;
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
        if (row.mode !== "off" && row.mode !== "shadow" && row.mode !== "canary") return JEV_GATE_OFF;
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
}): Promise<GateDispatchPlan> {
  const config = await input.store.readConfig(input.workspaceKey);
  const admission = evaluateAdmission(input.workspaceKey, config, input.facts);
  if (!admission.admitted) return { kind: "champion", reasonCodes: admission.reasonCodes };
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
  const { windowStart, windowEnd } = dailyWindowUtc(input.now);
  const expiresAt = new Date(
    input.now.getTime() + (input.reservationTtlSeconds ?? 900) * 1000,
  ).toISOString();
  const reserved = await input.store.reserve({
    workspaceKey: input.workspaceKey, provider: "jev",
    operationKey: input.operationKey, amountMicro, capMicro: admission.capMicro,
    windowStart, windowEnd, expiresAt,
    metadata: { page_count: input.pageCount, mode: admission.mode },
  });
  if (!reserved.ok || !reserved.reservationId) {
    return { kind: "champion", reasonCodes: [reserved.code] };
  }
  const context: GateContext = {
    v: 1, mode: admission.mode, workspaceKey: input.workspaceKey,
    operationKey: input.operationKey, reservationId: reserved.reservationId,
    maxPages: admission.maxPages, expiresAt,
  };
  let header: string;
  try {
    header = signGateContext(input.secret, input.binding, context);
  } catch {
    await input.store.release({ workspaceKey: input.workspaceKey, operationKey: input.operationKey });
    return { kind: "champion", reasonCodes: ["SIGNING_UNCONFIGURED"] };
  }
  return {
    kind: "gate",
    headers: { "x-tavonel-gate-context": header },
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
  receiptsRecorded: number;
  receiptsRefused: boolean;
};

/*
  Post-dispatch: persist receipts and settle at actual usage. Receipts that
  fail validation are refused (persist nothing) and, with usage unknown, the
  full reserve settles -- spend is never estimated down. Failures are
  reported, not thrown: the OCR result already exists, and an unsettled
  reservation is swept by jev_gate_expire.
*/
export async function completeGateDispatch(input: {
  store: JevGateStore;
  workspaceKey: string;
  operationKey: string;
  reservedMicro: number;
  gateReceipts: unknown;
  usageTokens: number | null;
  responseSha256: string | null;
  servedModel: string | null;
}): Promise<GateDispatchCompletion> {
  const rows = parseGateReceipts(input.gateReceipts);
  const receiptsRefused = rows === null;
  const receiptsRecorded = rows === null ? 0 : await input.store.recordReceipts(rows);
  const amount = settleAmountFromUsage(input.usageTokens, input.reservedMicro);
  const settled = await input.store.settle({
    workspaceKey: input.workspaceKey, operationKey: input.operationKey,
    settledMicro: amount.settledMicro, responseSha256: input.responseSha256,
    servedModel: input.servedModel,
  });
  return {
    settled: settled.ok, code: settled.code, settledMicro: amount.settledMicro,
    usageMissing: amount.usageMissing, reserveUnderrun: amount.reserveUnderrun,
    receiptsRecorded, receiptsRefused,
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
