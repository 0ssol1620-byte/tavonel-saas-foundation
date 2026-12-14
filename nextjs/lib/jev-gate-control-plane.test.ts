import { describe, expect, it } from "vitest";
import {
  completeGateDispatch, dailyWindowUtc, estimateJevDocumentReserveMicro,
  estimateJevReserveMicro, evaluateAdmission, GATE_CONTEXT_HEADER,
  GATE_SIGNATURE_HEADER, gateReceiptRows, JEV_GATE_OFF, parseGateReceipts,
  prepareGateDispatch, settleAmountFromReceipts, settleAmountFromUsage,
  signGateContext, verifyGateContext, WORKER_RECEIPT_KEYS,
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

describe("evaluateAdmission", () => {
  it("admits only when every hard constraint holds", () => {
    expect(evaluateAdmission(WS, ON, FACTS)).toEqual({
      admitted: true, mode: "shadow", capMicro: 250_000, maxPages: 200,
    });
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
  it("matches the provisional formula: ceil(tokens * 126 / 10000)", () => {
    // 700 text bytes + 1 image cap 32000 + overhead 1024 = 33724 tokens.
    expect(estimateJevReserveMicro({ textBytes: 700, imageCount: 1 }))
      .toBe(Math.ceil((33_724 * 126) / 10_000));
    expect(estimateJevReserveMicro({ textBytes: 700, imageCount: 1 })).toBe(425);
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
      settledMicro: 6, usageMissing: false, reserveUnderrun: false,
    });
    expect(settleAmountFromUsage(null, 425)).toEqual({
      settledMicro: 425, usageMissing: true, reserveUnderrun: false,
    });
    const underrun = settleAmountFromUsage(1_000_000, 425);
    expect(underrun.reserveUnderrun).toBe(true);
    expect(underrun.settledMicro).toBe(12_600);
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

  it("refuses to sign anything the worker would refuse", () => {
    expect(() => signGateContext("short", BINDING, context)).toThrow(RangeError);
    expect(() => signGateContext(SECRET, BINDING,
      { ...context, capReservationId: "res 1" })).toThrow(RangeError);
    expect(() => signGateContext(SECRET, BINDING,
      { ...context, expiresAt: context.expiresAt + 0.5 })).toThrow(RangeError);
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

  it("refuses unknown or missing keys, malformed fields, and non-arrays", () => {
    expect(parseGateReceipts([{ ...RECEIPT, page_text: "secret" }])).toBeNull();
    const { batchIndex: _dropped, ...missing } = RECEIPT;
    expect(parseGateReceipts([missing])).toBeNull();
    expect(parseGateReceipts([{ ...RECEIPT, top1: 1.5 }])).toBeNull();
    expect(parseGateReceipts([{ ...RECEIPT, mode: "canary" }])).toBeNull();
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
});

function fakeStore(config: JevGateConfig, reserveCode = "RESERVED", reservationId = "res-1") {
  const calls: string[] = [];
  const store: JevGateStore = {
    async readConfig() { calls.push("readConfig"); return config; },
    async readAdmissionFacts() { calls.push("readAdmissionFacts"); return FACTS; },
    async reserve(input) {
      calls.push(`reserve:${input.amountMicro}:${input.capMicro}`);
      // REPLAY is an ok answer in the ledger (an identical, already-reserved attempt), with its row.
      return reserveCode === "RESERVED" || reserveCode === "REPLAY"
        ? { ok: true, code: reserveCode, reservationId, reservedMicro: input.amountMicro }
        : { ok: false, code: reserveCode };
    },
    async settle(input) { calls.push(`settle:${input.settledMicro}`); return { ok: true, code: "SETTLED" }; },
    async release() { calls.push("release"); return { ok: true, code: "RELEASED" }; },
    async recordReceipts(rows) { calls.push(`receipts:${rows.length}`); return rows.length; },
  };
  return { store, calls };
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

  it("falls back to champion when off, canary, over page cap, or cap-refused", async () => {
    const off = await prepareGateDispatch({ store: fakeStore(JEV_GATE_OFF).store, ...PREPARE });
    expect(off.kind).toBe("champion");

    // The worker refuses canary contexts; never reserve for one.
    const canary = await prepareGateDispatch({
      store: fakeStore({ ...ON, mode: "canary" }).store, ...PREPARE,
    });
    expect(canary).toEqual({
      kind: "champion", reasonCodes: ["GATE_MODE_UNSUPPORTED_BY_WORKER"],
    });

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
});
