import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  completeGateDispatch, createSupabaseJevGateStore, dailyWindowUtc, estimateJevDocumentReserveMicro,
  estimateJevReserveMicro, estimatePostocrReserveMicro, evaluateAdmission, GATE_CONTEXT_HEADER,
  maxPostocrCalls, POSTOCR_CONTEXT_ENV, postocrContextEnabled,
  estimateShadowReserve, WORKER_CONTRACT_ENV, workerContract2,
  GATE_CONTEXT_MODES, GATE_SIGNATURE_HEADER, gateReceiptRows, JEV_GATE_OFF,
  parseGateReceipts, prepareGateDispatch, settleAmountFromReceipts,
  settleAmountFromUsage, signGateContext, verifyGateContext,
  WORKER_RECEIPT_KEYS, type AdmissionFacts, type GateReceiptRow,
  type JevGateConfig, type JevGateStore, type WorkerGateReceipt,
} from "./jev-gate-control-plane";

const WS = "pilot-jevtest1";
const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-13T14:00:00.000Z");
const BINDING = {
  timestamp: "2026-12-13T14:00:00.000Z",
  requestId: "req-jev-1",
  inputSha256: `sha256:${"a".repeat(64)}`,
};
const ON: JevGateConfig = {
  mode: "shadow", dailyCapMicro: 250_000, maxPagesPerDocument: 200,
  allowlisted: true, capMicroOverride: null,
};
const FACTS = { consentGranted: true, externalTransferAllowed: true, sensitivity: "public" as const };
const CANARY_CONFIG: JevGateConfig = { ...ON, mode: "canary" };

describe("evaluateAdmission", () => {
  it("keeps the default config off with zero budget and empty allowlist", () => {
    expect(GATE_CONTEXT_MODES).toEqual(["shadow", "canary", "active"]);
    expect(JEV_GATE_OFF).toEqual({
      mode: "off", dailyCapMicro: 0, maxPagesPerDocument: 0,
      allowlisted: false, capMicroOverride: null,
    });
    const decision = evaluateAdmission(WS, JEV_GATE_OFF, FACTS);
    expect(decision.admitted).toBe(false);
    if (!decision.admitted) {
      expect(decision.reasonCodes).toEqual(expect.arrayContaining([
        "GATE_MODE_OFF", "WORKSPACE_NOT_ALLOWLISTED", "CAP_ZERO", "PAGE_CAP_ZERO",
      ]));
    }
  });

  it("admits only when every hard constraint holds", () => {
    expect(evaluateAdmission(WS, ON, FACTS)).toEqual({
      admitted: true, mode: "shadow", capMicro: 250_000, maxPages: 200,
    });
  });

  it("admits canary on the same hard constraints and reports mode canary", () => {
    expect(evaluateAdmission(WS, CANARY_CONFIG, FACTS)).toEqual({
      admitted: true, mode: "canary", capMicro: 250_000, maxPages: 200,
    });
    expect(evaluateAdmission(WS, { ...CANARY_CONFIG, capMicroOverride: 500 }, FACTS)).toEqual({
      admitted: true, mode: "canary", capMicro: 500, maxPages: 200,
    });
  });

  it("fails closed on canary for each missing condition", () => {
    const cases: Array<{
      label: string; workspaceKey?: string; config?: Partial<JevGateConfig>;
      facts?: Partial<AdmissionFacts>; reason: string;
    }> = [
      { label: "missing consent", facts: { consentGranted: false }, reason: "CONSENT_NOT_GRANTED" },
      { label: "missing transfer", facts: { externalTransferAllowed: false }, reason: "EXTERNAL_TRANSFER_NOT_ALLOWED" },
      { label: "private source", facts: { sensitivity: "private" }, reason: "SOURCE_NOT_PUBLIC" },
      { label: "sensitive source", facts: { sensitivity: "sensitive" }, reason: "SOURCE_NOT_PUBLIC" },
      { label: "unknown sensitivity", facts: { sensitivity: "unknown" }, reason: "SOURCE_NOT_PUBLIC" },
      { label: "empty allowlist", config: { allowlisted: false }, reason: "WORKSPACE_NOT_ALLOWLISTED" },
      { label: "zero daily budget", config: { dailyCapMicro: 0 }, reason: "CAP_ZERO" },
      { label: "zero budget override", config: { capMicroOverride: 0 }, reason: "CAP_ZERO" },
      { label: "zero page cap", config: { maxPagesPerDocument: 0 }, reason: "PAGE_CAP_ZERO" },
      { label: "off mode", config: { mode: "off" }, reason: "GATE_MODE_OFF" },
      { label: "invalid workspace key", workspaceKey: "not-a-workspace", reason: "WORKSPACE_KEY_INVALID" },
    ];
    for (const entry of cases) {
      const decision = evaluateAdmission(
        entry.workspaceKey ?? WS,
        { ...CANARY_CONFIG, ...entry.config },
        { ...FACTS, ...entry.facts },
      );
      expect(decision.admitted, entry.label).toBe(false);
      if (!decision.admitted) {
        expect(decision.reasonCodes, entry.label).toContain(entry.reason);
      }
    }
  });

  it("fails closed on each missing constraint, collecting every reason", () => {
    const decision = evaluateAdmission("not-a-workspace", JEV_GATE_OFF, {
      consentGranted: false, externalTransferAllowed: false, sensitivity: "unknown",
    });
    expect(decision.admitted).toBe(false);
    if (!decision.admitted) {
      expect(decision.reasonCodes).toEqual(expect.arrayContaining([
        "WORKSPACE_KEY_INVALID", "GATE_MODE_OFF", "WORKSPACE_NOT_ALLOWLISTED",
        "CONSENT_NOT_GRANTED", "EXTERNAL_TRANSFER_NOT_ALLOWED",
        "SOURCE_NOT_PUBLIC", "CAP_ZERO", "PAGE_CAP_ZERO",
      ]));
    }
  });

  it("blocks private and sensitive sources even when allowlisted", () => {
    for (const sensitivity of ["private", "sensitive"] as const) {
      expect(evaluateAdmission(WS, ON, { ...FACTS, sensitivity }).admitted).toBe(false);
    }
  });

  it("a cap override of 0 refuses even with a positive config cap", () => {
    expect(evaluateAdmission(WS, { ...ON, capMicroOverride: 0 }, FACTS).admitted).toBe(false);
    const admitted = evaluateAdmission(WS, { ...ON, capMicroOverride: 500 }, FACTS);
    expect(admitted.admitted && admitted.capMicro).toBe(500);
  });
});

describe("reserve estimate and settle", () => {
  it("reserves at the Mistral Small rate, input plus the full completion budget", () => {
    // 700 text bytes + 1 image cap 32000 + overhead 1024 = 33724 tokens at 0.15, 8192 output at 0.60.
    expect(estimateJevReserveMicro({ textBytes: 700, imageCount: 1 }))
      .toBe(Math.ceil((33_724 * 15 + 8_192 * 60) / 100));
    expect(estimateJevReserveMicro({ textBytes: 700, imageCount: 1 })).toBe(9_974);
  });

  it("covers the worker's worst-case spend for one full call", () => {
    // jev_gate.py _spend_micro_usd at 8 image caps of input and max_tokens of output.
    expect(estimateJevReserveMicro({ textBytes: 0, imageCount: 8 }))
      .toBeGreaterThanOrEqual(Math.ceil(8 * 32_000 * 0.15 + 8_192 * 0.6));
  });

  it("batches documents at 8 pages", () => {
    const one = estimateJevReserveMicro({ textBytes: 700, imageCount: 8 });
    const rest = estimateJevReserveMicro({ textBytes: 700, imageCount: 2 });
    expect(estimateJevDocumentReserveMicro({ textBytesPerBatch: 700, pageCount: 10 }))
      .toBe(one + rest);
  });

  it("rejects out-of-contract estimates", () => {
    expect(() => estimateJevReserveMicro({ textBytes: 0, imageCount: 9 })).toThrow(RangeError);
    expect(() => estimateJevDocumentReserveMicro({ textBytesPerBatch: 0, pageCount: 0 })).toThrow(RangeError);
  });

  it("settles at usage, at full reserve without usage, and flags underrun", () => {
    expect(settleAmountFromUsage(462, 425)).toEqual({
      settledMicro: 70, usageMissing: false, reserveUnderrun: false,
    });
    expect(settleAmountFromUsage(null, 425)).toEqual({
      settledMicro: 425, usageMissing: true, reserveUnderrun: false,
    });
    const underrun = settleAmountFromUsage(1_000_000, 425);
    expect(underrun.reserveUnderrun).toBe(true);
    expect(underrun.settledMicro).toBe(150_000);
  });

  it("daily window is the UTC calendar day", () => {
    expect(dailyWindowUtc(NOW)).toEqual({
      windowStart: "2026-12-13T00:00:00.000Z",
      windowEnd: "2026-12-14T00:00:00.000Z",
    });
  });
});

describe("gate context signing (worker contract)", () => {
  const context = {
    mode: "shadow" as const, profile: "CORE-8" as const, maxPages: 10,
    capReservationId: "res-1",
    expiresAt: Math.floor(NOW.getTime() / 1000) + 900,
  };
  const canaryContext = { ...context, mode: "canary" as const };

  /*
    Signs an arbitrary JSON context with the same HMAC binding the worker
    uses, so verifyGateContext can be tested against validly signed but
    out-of-contract bodies (including unsupported modes).
  */
  function rawGateHeaders(body: unknown): Record<string, string> {
    const contextB64 = Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
    const signature = createHmac("sha256", SECRET)
      .update(`gate.${BINDING.timestamp}.${BINDING.requestId}.${BINDING.inputSha256}.${contextB64}`, "utf8")
      .digest("base64url");
    return { [GATE_CONTEXT_HEADER]: contextB64, [GATE_SIGNATURE_HEADER]: signature };
  }

  it("emits the two worker headers and round-trips, binding the request", () => {
    const headers = signGateContext(SECRET, BINDING, context);
    expect(Object.keys(headers).sort()).toEqual(
      [GATE_CONTEXT_HEADER, GATE_SIGNATURE_HEADER].sort());
    const decoded = JSON.parse(
      Buffer.from(headers[GATE_CONTEXT_HEADER], "base64url").toString("utf8"));
    expect(decoded).toEqual(context);
    expect(Object.keys(decoded)).toEqual(
      ["mode", "profile", "maxPages", "capReservationId", "expiresAt"]);
    expect(verifyGateContext(SECRET, BINDING, headers, NOW)).toEqual(context);
    expect(verifyGateContext(SECRET, { ...BINDING, requestId: "req-other" }, headers, NOW)).toBeNull();
    expect(verifyGateContext("x".repeat(40), BINDING, headers, NOW)).toBeNull();
    // The worker trims TAVONEL_OCR_HMAC; a padded secret signs identically.
    expect(signGateContext(`  ${SECRET}  `, BINDING, context)).toEqual(headers);
  });

  it("refuses tampered, expired, over-TTL, and out-of-contract contexts", () => {
    const headers = signGateContext(SECRET, BINDING, context);
    const forged = Buffer.from(JSON.stringify({ ...context, maxPages: 200 }), "utf8")
      .toString("base64url");
    expect(verifyGateContext(SECRET, BINDING,
      { ...headers, [GATE_CONTEXT_HEADER]: forged }, NOW)).toBeNull();
    expect(verifyGateContext(SECRET, BINDING, headers,
      new Date(context.expiresAt * 1000))).toBeNull();
    const overTtl = signGateContext(SECRET, BINDING,
      { ...context, expiresAt: Math.floor(NOW.getTime() / 1000) + 3601 });
    expect(verifyGateContext(SECRET, BINDING, overTtl, NOW)).toBeNull();
    expect(verifyGateContext(SECRET, BINDING, {}, NOW)).toBeNull();
    expect(verifyGateContext(SECRET, BINDING,
      { [GATE_CONTEXT_HEADER]: headers[GATE_CONTEXT_HEADER] }, NOW)).toBeNull();
  });

  it("signs and verifies a canary context with the same wire keys and binding", () => {
    const headers = signGateContext(SECRET, BINDING, canaryContext);
    const decoded = JSON.parse(
      Buffer.from(headers[GATE_CONTEXT_HEADER], "base64url").toString("utf8"));
    expect(decoded).toEqual(canaryContext);
    expect(Object.keys(decoded)).toEqual(
      ["mode", "profile", "maxPages", "capReservationId", "expiresAt"]);
    expect(verifyGateContext(SECRET, BINDING, headers, NOW)).toEqual(canaryContext);
    expect(verifyGateContext(SECRET, { ...BINDING, requestId: "req-other" }, headers, NOW)).toBeNull();
    expect(verifyGateContext("x".repeat(40), BINDING, headers, NOW)).toBeNull();
    // Mode is inside the signature: swapping the mode or page cap breaks it.
    const forgedMode = Buffer.from(JSON.stringify({ ...canaryContext, mode: "shadow" }), "utf8")
      .toString("base64url");
    expect(verifyGateContext(SECRET, BINDING,
      { ...headers, [GATE_CONTEXT_HEADER]: forgedMode }, NOW)).toBeNull();
    const forgedPages = Buffer.from(JSON.stringify({ ...canaryContext, maxPages: 200 }), "utf8")
      .toString("base64url");
    expect(verifyGateContext(SECRET, BINDING,
      { ...headers, [GATE_CONTEXT_HEADER]: forgedPages }, NOW)).toBeNull();
    expect(verifyGateContext(SECRET, BINDING, headers, new Date(canaryContext.expiresAt * 1000))).toBeNull();
  });

  it("refuses canary contexts outside the signed contract, even with a valid signature", () => {
    expect(verifyGateContext(SECRET, BINDING,
      rawGateHeaders({ ...canaryContext, mode: "off" }), NOW)).toBeNull();
    expect(verifyGateContext(SECRET, BINDING,
      rawGateHeaders({ ...canaryContext, mode: "autopilot" }), NOW)).toBeNull();
    expect(verifyGateContext(SECRET, BINDING,
      rawGateHeaders({ ...canaryContext, profile: "CORE-9" }), NOW)).toBeNull();
    expect(verifyGateContext(SECRET, BINDING,
      rawGateHeaders({ ...canaryContext, maxPages: -1 }), NOW)).toBeNull();
    expect(verifyGateContext(SECRET, BINDING,
      rawGateHeaders({ ...canaryContext, capReservationId: "res 1" }), NOW)).toBeNull();
    expect(verifyGateContext(SECRET, BINDING,
      rawGateHeaders({ ...canaryContext, expiresAt: canaryContext.expiresAt - 900 }), NOW)).toBeNull();
    expect(verifyGateContext(SECRET, BINDING,
      rawGateHeaders({ ...canaryContext, expiresAt: canaryContext.expiresAt + 3600 }), NOW)).toBeNull();
    expect(verifyGateContext(SECRET, BINDING,
      rawGateHeaders({ ...canaryContext, extra: "key" }), NOW)).toBeNull();
    // Minimal canary context matches the worker's optional-field handling.
    const minimal = { mode: "canary", maxPages: 2, expiresAt: Math.floor(NOW.getTime() / 1000) + 60 };
    expect(verifyGateContext(SECRET, BINDING, rawGateHeaders(minimal), NOW)).toEqual({
      mode: "canary", profile: "CORE-8", maxPages: 2, capReservationId: null,
      expiresAt: minimal.expiresAt,
    });
  });

  it("refuses to sign anything outside the gate contract", () => {
    expect(() => signGateContext("short", BINDING, context)).toThrow(RangeError);
    expect(() => signGateContext(SECRET, BINDING,
      { ...context, capReservationId: "res 1" })).toThrow(RangeError);
    expect(() => signGateContext(SECRET, BINDING,
      { ...context, expiresAt: context.expiresAt + 0.5 })).toThrow(RangeError);
    expect(() => signGateContext(SECRET, BINDING,
      { ...context, mode: "off" as never })).toThrow(RangeError);
    expect(() => signGateContext(SECRET, BINDING,
      { ...canaryContext, mode: "autopilot" as never })).toThrow(RangeError);
    expect(() => signGateContext(SECRET, BINDING,
      { ...canaryContext, profile: "CORE-9" as never })).toThrow(RangeError);
    expect(() => signGateContext(SECRET, BINDING,
      { ...canaryContext, maxPages: -1 })).toThrow(RangeError);
  });
});

/*
  Worker receipt exactly as jev_gate.py _base_receipt + a SCORED update
  emit it. batchSpendMicroUsd / batchInputTokens repeat on every page
  of the batch.
*/
const RECEIPT: WorkerGateReceipt = {
  schemaVersion: "tavonel.jev_gate_receipt.v1",
  pageIndex0: 0, pageNumber1: 1, mode: "shadow", profile: "CORE-8",
  authority: "R1_SHADOW", calibration: "UNCALIBRATED", state: "SCORED",
  verdict: "V_CLEAN", marginState: "SURE", top1: 0.91, margin: 0.82,
  probabilities: { V_CLEAN: 0.91, V_TABLE_DENSE: 0.09 },
  answers: {
    native_insufficient: { pYes: 0.03 },
    visual_category: { choice: "V_CLEAN", probabilities: { V_CLEAN: 0.91 } },
  },
  championRoute: "native", recommendedRoute: "native",
  executedRoute: "native", divergence: false,
  reasonCodes: ["GATE_SCORED", "GATE_SURE", "W36_NATIVE_TEXT_LAYER", "W36_V_CLEAN"],
  modelId: "sionic-ai/jev-omni", servedModelId: "sionic-ai/jev-omni",
  promptSha256: "a".repeat(64), legacyCalibratedPromptSha256: "b".repeat(64),
  configSha256: "c".repeat(64), renderSpec: "page_png_144dpi_v1",
  imageSha256: "d".repeat(64), capReservationId: "res-1",
  batchIndex: 0, batchInputTokens: 462, batchSpendMicroUsd: 6,
  batchLatencyMs: 120, providerRequestId: "prov-1",
};

function pageReceipt(pageIndex0: number, over: Partial<WorkerGateReceipt> = {}): WorkerGateReceipt {
  return { ...RECEIPT, pageIndex0, pageNumber1: pageIndex0 + 1, ...over };
}

describe("parseGateReceipts (worker allowlist)", () => {
  it("pins the exact 32-key worker receipt keyset", () => {
    expect(WORKER_RECEIPT_KEYS).toHaveLength(32);
    expect([...WORKER_RECEIPT_KEYS].sort()).toEqual(Object.keys(RECEIPT).sort());
    expect(parseGateReceipts([RECEIPT])).toEqual([RECEIPT]);
  });

  it("accepts refusal and skipped receipts with null batch fields", () => {
    const refused = pageReceipt(0, {
      state: "HOLD_INADMISSIBLE", verdict: null, marginState: null,
      top1: null, margin: null, probabilities: null, answers: null,
      recommendedRoute: "champion", reasonCodes: ["GATE_CONTEXT_EXPIRED"],
      servedModelId: null, imageSha256: null, capReservationId: null,
      batchIndex: null, batchInputTokens: null, batchSpendMicroUsd: null,
      batchLatencyMs: null, providerRequestId: null,
    });
    expect(parseGateReceipts([refused])).toEqual([refused]);
  });

  it("accepts canary receipts under the same schema and safety invariants", () => {
    const canary = pageReceipt(0, { mode: "canary" });
    expect(parseGateReceipts([canary])).toEqual([canary]);
    // Canary is routing-observation only: no non-champion execution claim.
    expect(parseGateReceipts([
      { ...canary, executedRoute: "raster" },
    ])).toBeNull();
    expect(parseGateReceipts([
      { ...canary, recommendedRoute: "champion", divergence: true },
    ])).toBeNull();
    // A true recommendation divergence is still representable.
    expect(parseGateReceipts([
      pageReceipt(0, { mode: "canary", recommendedRoute: "ocr", divergence: true }),
    ])).not.toBeNull();
    // Canary refusal receipts (worker refused before egress) keep the same shape.
    const refusedCanary = pageReceipt(0, {
      mode: "canary", state: "HOLD_INADMISSIBLE", verdict: null, marginState: null,
      top1: null, margin: null, probabilities: null, answers: null,
      recommendedRoute: "champion", reasonCodes: ["GATE_CONTEXT_EXPIRED"],
      servedModelId: null, imageSha256: null, capReservationId: null,
      batchIndex: null, batchInputTokens: null, batchSpendMicroUsd: null,
      batchLatencyMs: null, providerRequestId: null,
    });
    expect(parseGateReceipts([refusedCanary])).toEqual([refusedCanary]);
  });

  it("refuses unknown or missing keys, malformed fields, and non-arrays", () => {
    expect(parseGateReceipts([{ ...RECEIPT, page_text: "secret" }])).toBeNull();
    const { batchIndex: _dropped, ...missing } = RECEIPT;
    expect(parseGateReceipts([missing])).toBeNull();
    expect(parseGateReceipts([{ ...RECEIPT, top1: 1.5 }])).toBeNull();
    // "off" and unknown labels are not receipt modes; only shadow/canary are.
    expect(parseGateReceipts([{ ...RECEIPT, mode: "off" }])).toBeNull();
    expect(parseGateReceipts([{ ...RECEIPT, mode: "autopilot" }])).toBeNull();
    expect(parseGateReceipts([{ ...RECEIPT, mode: null }])).toBeNull();
    expect(parseGateReceipts([{ ...RECEIPT, profile: "CORE-9" }])).toBeNull();
    expect(parseGateReceipts([{ ...RECEIPT, pageNumber1: 7 }])).toBeNull();
    expect(parseGateReceipts([{ ...RECEIPT, state: "SKIPPED" }])).toBeNull();
    expect(parseGateReceipts("nope")).toBeNull();
    expect(parseGateReceipts(undefined)).toBeNull();
    expect(parseGateReceipts([])).toBeNull();
  });

  it("refuses batches that disagree with themselves or break batch shape", () => {
    // Same batchIndex, different repeated spend: cannot settle.
    expect(parseGateReceipts([
      RECEIPT, pageReceipt(1, { batchSpendMicroUsd: 7 }),
    ])).toBeNull();
    expect(parseGateReceipts([RECEIPT, pageReceipt(0)])).toBeNull();
    expect(parseGateReceipts([
      RECEIPT, pageReceipt(1, { capReservationId: "res-2" }),
    ])).toBeNull();
    // A batch must be homogeneous in mode; mixed shadow/canary refuses.
    expect(parseGateReceipts([
      RECEIPT, pageReceipt(1, { mode: "canary" }),
    ])).toBeNull();
    expect(parseGateReceipts([
      pageReceipt(0, { batchIndex: 1 }),
    ])).toBeNull();
    const nineInBatch = Array.from({ length: 9 }, (_, i) => pageReceipt(i));
    expect(parseGateReceipts(nineInBatch)).toBeNull();
  });
});

describe("settleAmountFromReceipts", () => {
  it("counts batch spend once per batchIndex, not per page", () => {
    const receipts = [
      RECEIPT,
      pageReceipt(1),
      pageReceipt(2, {
        batchIndex: 1, batchInputTokens: 800, batchSpendMicroUsd: 10,
        providerRequestId: "prov-2",
      }),
      pageReceipt(3, {
        batchIndex: 1, batchInputTokens: 800, batchSpendMicroUsd: 10,
        providerRequestId: "prov-2",
      }),
    ];
    expect(settleAmountFromReceipts(receipts, 425, "res-1")).toEqual({
      settledMicro: 16, usageMissing: false, reserveUnderrun: false,
      batchesSettled: 2,
    });
    expect(settleAmountFromReceipts(receipts, 10, "res-1").reserveUnderrun).toBe(true);
  });

  it("settles the full reserve when spend is unknown or foreign", () => {
    const timedOut = [pageReceipt(0, {
      state: "OFF_TIMEOUT", verdict: null, marginState: null, top1: null,
      margin: null, probabilities: null, answers: null,
      recommendedRoute: "champion", reasonCodes: ["W36_GATE_TIMEOUT"],
      servedModelId: null, batchInputTokens: null, batchSpendMicroUsd: null,
      batchLatencyMs: null, providerRequestId: null,
    })];
    expect(settleAmountFromReceipts(timedOut, 425, "res-1")).toMatchObject({
      settledMicro: 425, usageMissing: true, batchesSettled: 0,
    });
    expect(settleAmountFromReceipts([RECEIPT], 425, "res-other")).toMatchObject({
      settledMicro: 425, usageMissing: true,
    });
    expect(settleAmountFromReceipts(
      [pageReceipt(0, { capReservationId: null })], 425, "res-1"),
    ).toMatchObject({ settledMicro: 425, usageMissing: true });
  });

  it("settles 0 when no batch was attempted under this reservation", () => {
    const skipped = [pageReceipt(0, {
      state: "SKIPPED", verdict: null, marginState: null, top1: null,
      margin: null, probabilities: null, answers: null,
      recommendedRoute: "champion", reasonCodes: ["GATE_PAGE_CAP_REACHED"],
      servedModelId: null, batchIndex: null, batchInputTokens: null,
      batchSpendMicroUsd: null, batchLatencyMs: null, providerRequestId: null,
    })];
    expect(settleAmountFromReceipts(skipped, 425, "res-1")).toEqual({
      settledMicro: 0, usageMissing: false, reserveUnderrun: false,
      batchesSettled: 0,
    });
  });
});

describe("gateReceiptRows", () => {
  it("maps worker receipts to rows with batch totals on one page only", () => {
    const rows = gateReceiptRows([RECEIPT, pageReceipt(1)], {
      workspaceKey: WS, documentId: "doc-1", operationKey: "doc-1-attempt-1",
    });
    expect(rows.map((row) => row.spend_micro)).toEqual([6, null]);
    expect(rows.map((row) => row.input_tokens)).toEqual([462, null]);
    expect(rows.map((row) => row.batch_spend_micro)).toEqual([6, 6]);
    expect(rows[0]).toMatchObject({
      workspace_key: WS, document_id: "doc-1", version_key: null,
      operation_key: "doc-1-attempt-1", page_index0: 0,
      stage: "ocr_routing", mode: "shadow", verdict: "V_CLEAN",
      gate_state: "SCORED", margin_state: "SURE", champion_route: "native",
      recommended_action: "native", executed_action: "native",
      reason_code: "GATE_SCORED,GATE_SURE,W36_NATIVE_TEXT_LAYER,W36_V_CLEAN",
      provider: "jev", model_id: "sionic-ai/jev-omni",
      model_revision: "sionic-ai/jev-omni", question_set: "CORE-8",
      cap_reservation_id: "res-1", batch_index: 0,
    });
  });

  it("preserves the canary mode on receipt rows", () => {
    const rows = gateReceiptRows([pageReceipt(0, { mode: "canary" })], {
      workspaceKey: WS, documentId: "doc-1", operationKey: "doc-1-attempt-1",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      mode: "canary", executed_action: "native", recommended_action: "native",
      cap_reservation_id: "res-1",
    });
  });
});

function fakeStore(config: JevGateConfig, reserveCode = "RESERVED", reservationId = "res-1") {
  const calls: string[] = [];
  const reserves: Array<{
    amountMicro: number; capMicro: number;
    metadata: Record<string, string | number | boolean>;
  }> = [];
  const recordedRows: GateReceiptRow[][] = [];
  const store: JevGateStore = {
    async readConfig() { calls.push("readConfig"); return config; },
    async readAdmissionFacts() { calls.push("readAdmissionFacts"); return FACTS; },
    async reserve(input) {
      calls.push(`reserve:${input.amountMicro}:${input.capMicro}`);
      reserves.push({
        amountMicro: input.amountMicro, capMicro: input.capMicro,
        metadata: { ...input.metadata },
      });
      // REPLAY is an ok answer in the ledger (an identical, already-reserved attempt), with its row.
      return reserveCode === "RESERVED" || reserveCode === "REPLAY"
        ? { ok: true, code: reserveCode, reservationId, reservedMicro: input.amountMicro }
        : { ok: false, code: reserveCode };
    },
    async settle(input) { calls.push(`settle:${input.settledMicro}`); return { ok: true, code: "SETTLED" }; },
    async release() { calls.push("release"); return { ok: true, code: "RELEASED" }; },
    async recordReceipts(rows) {
      calls.push(`receipts:${rows.length}`);
      recordedRows.push([...rows]);
      return rows.length;
    },
  };
  return { store, calls, reserves, recordedRows };
}

const PREPARE = {
  secret: SECRET, workspaceKey: WS, facts: FACTS,
  operationKey: "doc-1-attempt-1", pageCount: 10, textBytesPerBatch: 700,
  binding: BINDING, now: NOW,
};

describe("prepareGateDispatch", () => {
  it("reserves and issues worker headers when admitted", async () => {
    const { store, calls } = fakeStore(ON);
    const plan = await prepareGateDispatch({ store, ...PREPARE });
    expect(plan.kind).toBe("gate");
    if (plan.kind === "gate") {
      expect(verifyGateContext(SECRET, BINDING, plan.headers, NOW))
        .toEqual(plan.context);
      expect(plan.context).toEqual({
        mode: "shadow", profile: "CORE-8",
        // This document's page count, not the 200-page workspace cap.
        maxPages: 10, capReservationId: "res-1",
        expiresAt: Math.floor(NOW.getTime() / 1000) + 900,
      });
      expect(plan.reservedMicro).toBe(
        estimateJevDocumentReserveMicro({ textBytesPerBatch: 700, pageCount: 10 }));
    }
    expect(calls[0]).toBe("readConfig");
    expect(calls[1]).toMatch(/^reserve:\d+:250000$/);
  });

  it("issues a canary gate context on the same reserve and signing path when admitted", async () => {
    const { store, calls, reserves, recordedRows } = fakeStore(CANARY_CONFIG);
    const plan = await prepareGateDispatch({ store, ...PREPARE });
    expect(plan.kind).toBe("gate");
    if (plan.kind === "gate") {
      expect(plan.context).toEqual({
        mode: "canary", profile: "CORE-8",
        maxPages: 10, capReservationId: "res-1",
        expiresAt: Math.floor(NOW.getTime() / 1000) + 900,
      });
      expect(verifyGateContext(SECRET, BINDING, plan.headers, NOW)).toEqual(plan.context);
      expect(plan.reservedMicro).toBe(
        estimateJevDocumentReserveMicro({ textBytesPerBatch: 700, pageCount: 10 }));
    }
    expect(calls[0]).toBe("readConfig");
    expect(calls[1]).toMatch(/^reserve:\d+:250000$/);
    expect(calls).not.toContain("release");
    expect(reserves).toHaveLength(1);
    expect(reserves[0].metadata).toMatchObject({ page_count: 10, mode: "canary" });
    expect(recordedRows).toHaveLength(0);
  });

  it("refuses canary on each missing admission condition without reserving", async () => {
    const cases: Array<{
      label: string; workspaceKey?: string; config?: Partial<JevGateConfig>;
      facts?: Partial<AdmissionFacts>; reason: string;
    }> = [
      { label: "missing consent", facts: { consentGranted: false }, reason: "CONSENT_NOT_GRANTED" },
      { label: "missing transfer", facts: { externalTransferAllowed: false }, reason: "EXTERNAL_TRANSFER_NOT_ALLOWED" },
      { label: "private source", facts: { sensitivity: "private" }, reason: "SOURCE_NOT_PUBLIC" },
      { label: "empty allowlist", config: { allowlisted: false }, reason: "WORKSPACE_NOT_ALLOWLISTED" },
      { label: "zero daily budget", config: { dailyCapMicro: 0 }, reason: "CAP_ZERO" },
      { label: "zero budget override", config: { capMicroOverride: 0 }, reason: "CAP_ZERO" },
      { label: "zero page cap", config: { maxPagesPerDocument: 0 }, reason: "PAGE_CAP_ZERO" },
      { label: "invalid workspace key", workspaceKey: "not-a-workspace", reason: "WORKSPACE_KEY_INVALID" },
    ];
    for (const entry of cases) {
      const { store, calls, reserves } = fakeStore({ ...CANARY_CONFIG, ...entry.config });
      const plan = await prepareGateDispatch({
        store, ...PREPARE,
        ...(entry.workspaceKey ? { workspaceKey: entry.workspaceKey } : {}),
        ...(entry.facts ? { facts: { ...FACTS, ...entry.facts } } : {}),
      });
      expect(plan.kind, entry.label).toBe("champion");
      if (plan.kind === "champion") {
        expect(plan.reasonCodes, entry.label).toContain(entry.reason);
      }
      expect(calls, entry.label).not.toContain("release");
      expect(calls.some((call) => call.startsWith("reserve:")), entry.label).toBe(false);
      expect(reserves, entry.label).toHaveLength(0);
    }
  });

  it("refuses canary when signing is not configured, releasing the reserve once", async () => {
    const canary = fakeStore(CANARY_CONFIG);
    const plan = await prepareGateDispatch({ store: canary.store, ...PREPARE, secret: "short" });
    expect(plan).toEqual({ kind: "champion", reasonCodes: ["SIGNING_UNCONFIGURED"] });
    expect(canary.calls.filter((call) => call.startsWith("reserve:"))).toHaveLength(1);
    expect(canary.calls.filter((call) => call === "release")).toHaveLength(1);
    expect(canary.reserves[0].metadata.mode).toBe("canary");
  });

  it("applies the same page-cap, cap-refusal and replay guards to canary", async () => {
    const overCap = await prepareGateDispatch({
      store: fakeStore(CANARY_CONFIG).store, ...PREPARE, pageCount: 201,
    });
    expect(overCap).toEqual({ kind: "champion", reasonCodes: ["PAGE_COUNT_OVER_CAP"] });

    const refused = await prepareGateDispatch({
      store: fakeStore(CANARY_CONFIG, "CAP_EXCEEDED").store, ...PREPARE,
    });
    expect(refused).toEqual({ kind: "champion", reasonCodes: ["CAP_EXCEEDED"] });

    const replay = fakeStore(CANARY_CONFIG, "REPLAY");
    const plan = await prepareGateDispatch({ store: replay.store, ...PREPARE });
    expect(plan).toEqual({ kind: "champion", reasonCodes: ["OPERATION_REPLAY"] });
    expect(replay.calls).not.toContain("release");
  });

  it("falls back to champion when off, over page cap, or cap-refused", async () => {
    const offStore = fakeStore(JEV_GATE_OFF);
    const off = await prepareGateDispatch({ store: offStore.store, ...PREPARE });
    expect(off.kind).toBe("champion");
    if (off.kind === "champion") {
      expect(off.reasonCodes).toEqual(expect.arrayContaining([
        "GATE_MODE_OFF", "WORKSPACE_NOT_ALLOWLISTED", "CAP_ZERO", "PAGE_CAP_ZERO",
      ]));
    }
    // Off never touches the reserve ledger.
    expect(offStore.calls).toEqual(["readConfig"]);
    expect(offStore.reserves).toHaveLength(0);

    const overCap = await prepareGateDispatch({
      store: fakeStore(ON).store, ...PREPARE, pageCount: 201,
    });
    expect(overCap).toEqual({ kind: "champion", reasonCodes: ["PAGE_COUNT_OVER_CAP"] });

    const refused = await prepareGateDispatch({
      store: fakeStore(ON, "CAP_EXCEEDED").store, ...PREPARE,
    });
    expect(refused).toEqual({ kind: "champion", reasonCodes: ["CAP_EXCEEDED"] });
  });

  it("never gates a REPLAY of an already-reserved document attempt, and never releases its row", async () => {
    const replay = fakeStore(ON, "REPLAY");
    const plan = await prepareGateDispatch({ store: replay.store, ...PREPARE });
    expect(plan).toEqual({ kind: "champion", reasonCodes: ["OPERATION_REPLAY"] });
    // The reserve was attempted (that is how the replay is seen); nothing was released or settled.
    expect(replay.calls.filter((call) => call.startsWith("reserve:"))).toHaveLength(1);
    expect(replay.calls).not.toContain("release");
    expect(replay.calls.some((call) => call.startsWith("settle:"))).toBe(false);
  });

  it("releases the reservation when signing is unconfigured or the id is unusable", async () => {
    const short = fakeStore(ON);
    const plan = await prepareGateDispatch({ store: short.store, ...PREPARE, secret: "short" });
    expect(plan).toEqual({ kind: "champion", reasonCodes: ["SIGNING_UNCONFIGURED"] });
    expect(short.calls).toContain("release");

    const badId = fakeStore(ON, "RESERVED", "res 1");
    const plan2 = await prepareGateDispatch({ store: badId.store, ...PREPARE });
    expect(plan2).toEqual({ kind: "champion", reasonCodes: ["RESERVATION_ID_INVALID"] });
    expect(badId.calls).toContain("release");
  });
});

describe("completeGateDispatch", () => {
  const COMPLETE = {
    workspaceKey: WS, documentId: "doc-1", operationKey: "doc-1-attempt-1",
    capReservationId: "res-1", reservedMicro: 425,
    responseSha256: "c".repeat(64),
  };

  it("persists receipts and settles batch spend once per batch", async () => {
    const { store, calls } = fakeStore(ON);
    const done = await completeGateDispatch({
      store, ...COMPLETE, gateReceipts: [RECEIPT, pageReceipt(1)],
    });
    expect(done).toMatchObject({
      settled: true, settledMicro: 6, usageMissing: false,
      batchesSettled: 1, receiptsRecorded: 2, receiptsRefused: false,
    });
    expect(calls).toEqual(["receipts:2", "settle:6"]);
  });

  it("refused receipts persist nothing and settle the full reserve", async () => {
    const { store, calls } = fakeStore(ON);
    const done = await completeGateDispatch({
      store, ...COMPLETE, gateReceipts: [{ ...RECEIPT, page_text: "x" }],
    });
    expect(done).toMatchObject({
      settled: true, settledMicro: 425, usageMissing: true,
      receiptsRecorded: 0, receiptsRefused: true,
    });
    expect(calls).toEqual(["settle:425"]);
  });

  it("foreign-reservation receipts are refused; refusal receipts persist", async () => {
    const foreign = fakeStore(ON);
    const doneForeign = await completeGateDispatch({
      store: foreign.store, ...COMPLETE,
      gateReceipts: [pageReceipt(0, { capReservationId: "res-2" })],
    });
    expect(doneForeign).toMatchObject({
      settledMicro: 425, usageMissing: true,
      receiptsRecorded: 0, receiptsRefused: true,
    });

    // Worker refused the context: capReservationId null, no egress.
    // Persisted as evidence, but spend is unproven, so full reserve.
    const refused = fakeStore(ON);
    const doneRefused = await completeGateDispatch({
      store: refused.store, ...COMPLETE,
      gateReceipts: [pageReceipt(0, {
        state: "HOLD_INADMISSIBLE", verdict: null, marginState: null,
        top1: null, margin: null, probabilities: null, answers: null,
        recommendedRoute: "champion", reasonCodes: ["GATE_CONTEXT_EXPIRED"],
        servedModelId: null, imageSha256: null, capReservationId: null,
        batchIndex: null, batchInputTokens: null, batchSpendMicroUsd: null,
        batchLatencyMs: null, providerRequestId: null,
      })],
    });
    expect(doneRefused).toMatchObject({
      settledMicro: 425, usageMissing: true,
      receiptsRecorded: 1, receiptsRefused: false,
    });
  });

  it("persists canary receipts with mode canary and settles by batch spend", async () => {
    const { store, calls, recordedRows } = fakeStore(CANARY_CONFIG);
    const done = await completeGateDispatch({
      store, ...COMPLETE, gateReceipts: [pageReceipt(0, { mode: "canary" })],
    });
    expect(done).toMatchObject({
      settled: true, settledMicro: 6, usageMissing: false,
      batchesSettled: 1, receiptsRecorded: 1, receiptsRefused: false,
    });
    expect(calls).toEqual(["receipts:1", "settle:6"]);
    expect(recordedRows[0][0].mode).toBe("canary");
  });

  it("refuses a mixed shadow/canary batch and settles the full reserve", async () => {
    const { store, calls } = fakeStore(CANARY_CONFIG);
    const done = await completeGateDispatch({
      store, ...COMPLETE,
      gateReceipts: [RECEIPT, pageReceipt(1, { mode: "canary" })],
    });
    expect(done).toMatchObject({
      settled: true, settledMicro: 425, usageMissing: true,
      receiptsRecorded: 0, receiptsRefused: true,
    });
    expect(calls).toEqual(["settle:425"]);
  });
});

describe("J03 post-OCR context keys (default off)", () => {
  const BASE_KEYS = ["mode", "profile", "maxPages", "capReservationId", "expiresAt"];
  const J03_KEYS = ["private", "sensitive", "postocrMaxCalls"];
  const decode = (headers: Record<string, string>) =>
    JSON.parse(Buffer.from(headers[GATE_CONTEXT_HEADER], "base64url").toString("utf8")) as Record<string, unknown>;

  async function prepare(config: JevGateConfig, over: Record<string, unknown> = {}) {
    const fake = fakeStore(config);
    const plan = await prepareGateDispatch({ store: fake.store, ...PREPARE, ...over });
    if (plan.kind !== "gate") throw new Error("expected a gate plan");
    return { ...fake, plan };
  }
  const receipts = (n: number, over: Partial<WorkerGateReceipt> = {}) =>
    Array.from({ length: n }, (_, i) => pageReceipt(i, { capReservationId: "res-1", ...over }));
  async function complete(gateReceipts: unknown, enabled?: boolean) {
    const { store, calls } = fakeStore(ON);
    const result = await completeGateDispatch({
      store, workspaceKey: WS, documentId: "doc-1", operationKey: "op-1", capReservationId: "res-1",
      reservedMicro: 100_000, gateReceipts, responseSha256: null,
      ...(enabled === undefined ? {} : { postocrContextEnabled: enabled }),
    });
    return { result, calls };
  }

  it("is enabled only by the exact string true", () => {
    expect(postocrContextEnabled({})).toBe(false);
    for (const value of ["", "1", "TRUE", "true ", "false"]) {
      expect(postocrContextEnabled({ [POSTOCR_CONTEXT_ENV]: value })).toBe(false);
    }
    expect(postocrContextEnabled({ [POSTOCR_CONTEXT_ENV]: "true" })).toBe(true);
  });

  it("flag off: emits exactly the five keys an older worker accepts, and reserves as before", async () => {
    for (const over of [{}, { postocrContextEnabled: false }]) {
      const { plan, reserves } = await prepare(ON, over);
      expect(Object.keys(decode(plan.headers))).toEqual(BASE_KEYS);
      expect(reserves[0].amountMicro).toBe(estimateJevDocumentReserveMicro({
        textBytesPerBatch: PREPARE.textBytesPerBatch, pageCount: PREPARE.pageCount,
      }));
      expect(reserves[0].metadata).not.toHaveProperty("postocr_max_calls");
    }
  });

  it("flag on, shadow: signs the three keys and adds the J03 dollars to the reservation", async () => {
    const off = await prepare(ON);
    const { plan, reserves } = await prepare(ON, { postocrContextEnabled: true });
    expect(Object.keys(decode(plan.headers))).toEqual([...BASE_KEYS, ...J03_KEYS]);
    expect(decode(plan.headers)).toMatchObject({ private: false, sensitive: false, postocrMaxCalls: 4 });
    expect(reserves[0].amountMicro - off.reserves[0].amountMicro).toBe(estimatePostocrReserveMicro(10));
    expect(reserves[0].metadata.postocr_max_calls).toBe(4);
    expect(verifyGateContext(SECRET, BINDING, plan.headers, NOW)).toEqual(plan.context);
  });

  it("flag on, canary: stays the five-key context and reservation", async () => {
    const off = await prepare(CANARY_CONFIG);
    const { plan, reserves } = await prepare(CANARY_CONFIG, { postocrContextEnabled: true });
    expect(Object.keys(decode(plan.headers))).toEqual(BASE_KEYS);
    expect(reserves[0].amountMicro).toBe(off.reserves[0].amountMicro);
  });

  it("flag on: a non-public source reserves nothing and gets no context", async () => {
    for (const sensitivity of ["private", "sensitive", "unknown"] as const) {
      const { store, reserves } = fakeStore(ON);
      const plan = await prepareGateDispatch({
        store, ...PREPARE, facts: { ...FACTS, sensitivity }, postocrContextEnabled: true,
      });
      expect(plan.kind).toBe("champion");
      expect(reserves).toHaveLength(0);
    }
  });

  it("sizes calls and dollars in batches of six with one re-ask pass", () => {
    expect([1, 2, 6, 7, 200].map(maxPostocrCalls)).toEqual([1, 2, 2, 4, 68]);
    expect(estimatePostocrReserveMicro(1)).toBe(2 * 9_869);
    expect(estimatePostocrReserveMicro(6)).toBe(2 * 33_869);
    expect(estimatePostocrReserveMicro(7)).toBe(2 * (33_869 + 9_869));
    expect(estimatePostocrReserveMicro(200)).toBe(2_264_692);
    expect(() => estimatePostocrReserveMicro(0)).toThrow(RangeError);
  });

  it("refuses mistyped J03 keys when signing", () => {
    const context = {
      mode: "shadow" as const, profile: "CORE-8" as const, maxPages: 1,
      capReservationId: "res-1", expiresAt: Math.floor(NOW.getTime() / 1000) + 60,
    };
    for (const bad of [{ private: "false" }, { sensitive: 0 }, { postocrMaxCalls: -1 }, { postocrMaxCalls: 1.5 }]) {
      expect(() => signGateContext(SECRET, BINDING, { ...context, ...bad } as typeof context)).toThrow(RangeError);
    }
  });

  it("settles measured CORE-8 spend plus the J03 upper bound for scored pages", async () => {
    const off = await complete(receipts(2));
    const on = await complete(receipts(2), true);
    expect(off.result).not.toHaveProperty("postocrBookedMicro");
    expect(on.result.postocrBookedMicro).toBe(estimatePostocrReserveMicro(2));
    expect(on.result.settledMicro).toBe(off.result.settledMicro + estimatePostocrReserveMicro(2));
    expect(on.calls).toContain(`settle:${on.result.settledMicro}`);
    expect(on.result.reserveUnderrun).toBe(false);
  });

  it("books no J03 amount for canary receipts, and never adds to a full-reserve settle", async () => {
    const canary = await complete(receipts(2, { mode: "canary" }), true);
    expect(canary.result.postocrBookedMicro).toBe(0);
    const refused = await complete([{ junk: true }], true);
    expect(refused.result).toMatchObject({ settledMicro: 100_000, postocrBookedMicro: 0, usageMissing: true });
  });
});

describe("J01/J04 context keys (default off)", () => {
  const BASE_KEYS = ["mode", "profile", "maxPages", "capReservationId", "expiresAt"];
  const NEW_KEYS = ["private", "sensitive", "injectionSuspect", "docstructMaxCalls", "pagedupMaxCalls"];
  const ON_INPUT = { workerContract2: true, gatewaySummaryEnabled: true };
  const decode = (headers: Record<string, string>) =>
    JSON.parse(Buffer.from(headers[GATE_CONTEXT_HEADER], "base64url").toString("utf8")) as Record<string, unknown>;

  type Over = {
    clearance?: "yes" | "no" | "throws" | "absent"; extraReserve?: string; extraSettle?: boolean;
  };
  async function prepare(input: Record<string, unknown> = ON_INPUT, over: Over = {}, config: JevGateConfig = ON) {
    const fake = fakeStore(config);
    const rows: Array<{ op: string; key: string; micro?: number }> = [];
    const { reserve, settle, release } = fake.store;
    const clearance = over.clearance ?? "yes";
    const reads: string[][] = [];
    if (clearance !== "absent") {
      fake.store.readInjectionClearance = async (workspaceKey, inputSha256) => {
        reads.push([workspaceKey, inputSha256]);
        if (clearance === "throws") throw new Error("store down");
        return clearance === "yes";
      };
    }
    fake.store.reserve = async (row) => {
      rows.push({ op: "reserve", key: row.operationKey, micro: row.amountMicro });
      if (row.operationKey.endsWith(":jx") && over.extraReserve) {
        return { ok: over.extraReserve === "REPLAY", code: over.extraReserve, reservationId: "res-x" };
      }
      return reserve(row);
    };
    fake.store.settle = async (row) => {
      rows.push({ op: "settle", key: row.operationKey, micro: row.settledMicro });
      return over.extraSettle === false ? { ok: false, code: "STORE_UNAVAILABLE" } : settle(row);
    };
    fake.store.release = async (row) => {
      rows.push({ op: "release", key: row.operationKey });
      return release(row);
    };
    const plan = await prepareGateDispatch({ store: fake.store, ...PREPARE, ...input });
    if (plan.kind !== "gate") throw new Error("expected a gate plan");
    return { ...fake, plan, rows, reads };
  }

  it("is enabled only by the exact string 2", () => {
    expect(workerContract2({})).toBe(false);
    for (const value of ["", "1", "true", "2 ", "02", "3"]) {
      expect(workerContract2({ [WORKER_CONTRACT_ENV]: value })).toBe(false);
    }
    expect(workerContract2({ [WORKER_CONTRACT_ENV]: "2" })).toBe(true);
  });

  it("sizes call caps and worst-case dollars", () => {
    expect(estimateShadowReserve(80)).toEqual({ docstructMaxCalls: 10, pagedupMaxCalls: 2, amountMicro: 580_608 });
    expect(estimateShadowReserve(1)).toMatchObject({ docstructMaxCalls: 1, pagedupMaxCalls: 0 });
    expect(estimateShadowReserve(2)).toMatchObject({ docstructMaxCalls: 1, pagedupMaxCalls: 1 });
    expect(estimateShadowReserve(9)).toMatchObject({ docstructMaxCalls: 2, pagedupMaxCalls: 2 });
    expect(() => estimateShadowReserve(0)).toThrow(RangeError);
  });

  it("on: signs the five keys and books the worst case on its own settled row", async () => {
    const off = await prepare({ gatewaySummaryEnabled: true });
    const { plan, rows, reads } = await prepare();
    const bound = estimateShadowReserve(PREPARE.pageCount);
    expect(Object.keys(decode(plan.headers))).toEqual([...BASE_KEYS, ...NEW_KEYS]);
    expect(decode(plan.headers)).toMatchObject({
      private: false, sensitive: false, injectionSuspect: false,
      docstructMaxCalls: bound.docstructMaxCalls, pagedupMaxCalls: bound.pagedupMaxCalls,
    });
    expect(verifyGateContext(SECRET, BINDING, plan.headers, NOW)).toEqual(plan.context);
    expect(reads).toEqual([[WS, BINDING.inputSha256]]);
    const jx = `${PREPARE.operationKey}:jx`;
    expect(rows.slice(1)).toEqual([
      { op: "reserve", key: jx, micro: bound.amountMicro },
      { op: "settle", key: jx, micro: bound.amountMicro },
    ]);
    // The CORE-8 row and the amount the CDR echoes at complete are unchanged.
    expect(rows[0]).toEqual(off.rows[0]);
    expect(plan.reservedMicro).toBe(off.plan.reservedMicro);
  });

  it("composes with the J03 keys when both switches are on", async () => {
    const { plan } = await prepare({ ...ON_INPUT, postocrContextEnabled: true });
    expect(decode(plan.headers)).toMatchObject({
      private: false, sensitive: false, injectionSuspect: false,
      postocrMaxCalls: 4, docstructMaxCalls: 2, pagedupMaxCalls: 2,
    });
    expect(verifyGateContext(SECRET, BINDING, plan.headers, NOW)).toEqual(plan.context);
  });

  it("off, gateway off or canary: five keys and no extra ledger row", async () => {
    for (const [input, config] of [
      [{}, ON], [{ gatewaySummaryEnabled: true }, ON], [{ workerContract2: true }, ON], [ON_INPUT, CANARY_CONFIG],
    ] as const) {
      const { plan, rows, reads } = await prepare(input, {}, config);
      expect(Object.keys(decode(plan.headers))).toEqual(BASE_KEYS);
      expect(rows.map((row) => row.key)).toEqual([PREPARE.operationKey]);
      expect(reads).toEqual([]);
    }
  });

  it.each([
    ["no clearance row", { clearance: "no" }, []],
    ["clearance read throws", { clearance: "throws" }, []],
    ["store cannot read clearances", { clearance: "absent" }, []],
    ["cap exceeded", { extraReserve: "CAP_EXCEEDED" }, ["reserve"]],
    ["replayed row (never released)", { extraReserve: "REPLAY" }, ["reserve"]],
    ["settle refused", { extraSettle: false }, ["reserve", "settle", "release"]],
  ] as const)("%s: no new key, CORE-8 gate kept", async (_name, over, extraOps) => {
    const { plan, rows } = await prepare(ON_INPUT, over);
    expect(Object.keys(decode(plan.headers))).toEqual(BASE_KEYS);
    expect(rows.filter((row) => row.key.endsWith(":jx")).map((row) => row.op)).toEqual(extraOps);
    expect(rows.filter((row) => row.op === "release" && !row.key.endsWith(":jx"))).toEqual([]);
  });

  it("refuses to sign or accept a suspect or mistyped key", async () => {
    const { plan } = await prepare();
    for (const bad of [{ injectionSuspect: true }, { injectionSuspect: "false" }, { docstructMaxCalls: -1 }, { pagedupMaxCalls: 1.5 }]) {
      expect(() => signGateContext(SECRET, BINDING, { ...plan.context, ...bad } as never)).toThrow(RangeError);
    }
  });

  it("supabase store: true only for exactly the matching row", async () => {
    const hex = "a".repeat(64);
    const read = async (body: unknown, status = 200, sha = `sha256:${hex}`) => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
      vi.stubGlobal("fetch", fetchMock);
      try {
        const store = createSupabaseJevGateStore({
          NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k".repeat(64),
        });
        return { ok: await store.readInjectionClearance!(WS, sha), calls: fetchMock.mock.calls.length };
      } finally {
        vi.unstubAllGlobals();
      }
    };
    expect(await read([{ input_sha256: hex }])).toEqual({ ok: true, calls: 1 });
    for (const [body, status] of [[[], 200], [[{ input_sha256: "b".repeat(64) }], 200], [{}, 200], [[{ input_sha256: hex }], 404]] as const) {
      expect((await read(body, status)).ok).toBe(false);
    }
    expect(await read([{ input_sha256: hex }], 200, "not-a-sha")).toEqual({ ok: false, calls: 0 });
  });
});
