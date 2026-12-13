import { describe, expect, it } from "vitest";
import {
  completeGateDispatch, dailyWindowUtc, estimateJevDocumentReserveMicro,
  estimateJevReserveMicro, evaluateAdmission, JEV_GATE_OFF, parseGateReceipts,
  prepareGateDispatch, settleAmountFromUsage, signGateContext,
  verifyGateContext, type GateReceiptRow, type JevGateConfig,
  type JevGateStore,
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

describe("gate context signing", () => {
  const context = {
    v: 1 as const, mode: "shadow" as const, workspaceKey: WS,
    operationKey: "doc-1-attempt-1", reservationId: "res-1", maxPages: 200,
    expiresAt: "2026-12-13T14:15:00.000Z",
  };

  it("round-trips and binds timestamp, request id, and input digest", () => {
    const header = signGateContext(SECRET, BINDING, context);
    expect(verifyGateContext(SECRET, BINDING, header, NOW)).toEqual(context);
    expect(verifyGateContext(SECRET, { ...BINDING, requestId: "req-other" }, header, NOW)).toBeNull();
    expect(verifyGateContext("x".repeat(40), BINDING, header, NOW)).toBeNull();
  });

  it("refuses tampered and expired contexts", () => {
    const header = signGateContext(SECRET, BINDING, context);
    const [body, signature] = header.split(".");
    const forged = Buffer.from(JSON.stringify({ ...context, mode: "canary" }), "utf8")
      .toString("base64url");
    expect(verifyGateContext(SECRET, BINDING, `${forged}.${signature}`, NOW)).toBeNull();
    expect(verifyGateContext(SECRET, BINDING, `${body}.${signature}`,
      new Date("2026-12-13T14:15:00.000Z"))).toBeNull();
    expect(verifyGateContext(SECRET, BINDING, "not-a-header", NOW)).toBeNull();
  });

  it("refuses a short secret", () => {
    expect(() => signGateContext("short", BINDING, context)).toThrow(RangeError);
  });
});

const RECEIPT: GateReceiptRow = {
  workspace_key: WS, document_id: "doc-1", version_key: null,
  operation_key: "doc-1-attempt-1", page_index0: 0, stage: "ocr_routing",
  mode: "shadow", verdict: "V_CLEAN", top1_probability: 0.91, margin: 0.4,
  recommended_action: "native", executed_action: "native", reason_code: null,
  divergence: false, provider: "jev", model_id: "jev-omni",
  model_revision: null, model_fingerprint: "fp-1", question_set: "CORE-8",
  config_hash: "37504d42", input_render_sha256: "b".repeat(64),
  input_state_sha256: null, render_profile: { dpi: 144 },
  probabilities: { native_insufficient: 0.03 }, policy_version: "tdil-1",
  thresholds: { top1: 0.6 }, hard_constraints: { admission: "pass" },
  input_tokens: 462, spend_micro: 6,
};

describe("parseGateReceipts", () => {
  it("accepts a well-formed receipt and fills absent optionals with null", () => {
    expect(parseGateReceipts([RECEIPT])).toEqual([RECEIPT]);
    const minimal = {
      workspace_key: WS, document_id: "doc-1", operation_key: "op-1",
      page_index0: 3, stage: "ocr_routing", mode: "canary", provider: "mistral",
    };
    const parsed = parseGateReceipts([minimal]);
    expect(parsed?.[0]?.verdict).toBeNull();
    expect(parsed?.[0]?.page_index0).toBe(3);
  });

  it("refuses unknown keys, malformed fields, and non-arrays", () => {
    expect(parseGateReceipts([{ ...RECEIPT, page_text: "secret" }])).toBeNull();
    expect(parseGateReceipts([{ ...RECEIPT, top1_probability: 1.5 }])).toBeNull();
    expect(parseGateReceipts([{ ...RECEIPT, mode: "off" }])).toBeNull();
    expect(parseGateReceipts([{ ...RECEIPT, workspace_key: "other" }])).toBeNull();
    expect(parseGateReceipts("nope")).toBeNull();
    expect(parseGateReceipts(undefined)).toBeNull();
  });
});

function fakeStore(config: JevGateConfig, reserveCode = "RESERVED") {
  const calls: string[] = [];
  const store: JevGateStore = {
    async readConfig() { calls.push("readConfig"); return config; },
    async reserve(input) {
      calls.push(`reserve:${input.amountMicro}:${input.capMicro}`);
      return reserveCode === "RESERVED"
        ? { ok: true, code: reserveCode, reservationId: "res-1", reservedMicro: input.amountMicro }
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
  it("reserves and issues a verifiable context when admitted", async () => {
    const { store, calls } = fakeStore(ON);
    const plan = await prepareGateDispatch({ store, ...PREPARE });
    expect(plan.kind).toBe("gate");
    if (plan.kind === "gate") {
      expect(verifyGateContext(SECRET, BINDING, plan.headers["x-tavonel-gate-context"], NOW))
        .toEqual(plan.context);
      expect(plan.reservedMicro).toBe(
        estimateJevDocumentReserveMicro({ textBytesPerBatch: 700, pageCount: 10 }));
    }
    expect(calls[0]).toBe("readConfig");
    expect(calls[1]).toMatch(/^reserve:\d+:250000$/);
  });

  it("falls back to champion when off, over page cap, or cap-refused", async () => {
    const off = await prepareGateDispatch({ store: fakeStore(JEV_GATE_OFF).store, ...PREPARE });
    expect(off.kind).toBe("champion");

    const overCap = await prepareGateDispatch({
      store: fakeStore(ON).store, ...PREPARE, pageCount: 201,
    });
    expect(overCap).toEqual({ kind: "champion", reasonCodes: ["PAGE_COUNT_OVER_CAP"] });

    const refused = await prepareGateDispatch({
      store: fakeStore(ON, "CAP_EXCEEDED").store, ...PREPARE,
    });
    expect(refused).toEqual({ kind: "champion", reasonCodes: ["CAP_EXCEEDED"] });
  });

  it("releases the reservation when signing is unconfigured", async () => {
    const { store, calls } = fakeStore(ON);
    const plan = await prepareGateDispatch({ store, ...PREPARE, secret: "short" });
    expect(plan).toEqual({ kind: "champion", reasonCodes: ["SIGNING_UNCONFIGURED"] });
    expect(calls).toContain("release");
  });
});

describe("completeGateDispatch", () => {
  it("persists receipts and settles at usage", async () => {
    const { store, calls } = fakeStore(ON);
    const done = await completeGateDispatch({
      store, workspaceKey: WS, operationKey: "doc-1-attempt-1",
      reservedMicro: 425, gateReceipts: [RECEIPT], usageTokens: 462,
      responseSha256: "c".repeat(64), servedModel: "jev-omni",
    });
    expect(done).toMatchObject({
      settled: true, settledMicro: 6, usageMissing: false,
      receiptsRecorded: 1, receiptsRefused: false,
    });
    expect(calls).toEqual(["receipts:1", "settle:6"]);
  });

  it("refused receipts persist nothing and settle the full reserve", async () => {
    const { store, calls } = fakeStore(ON);
    const done = await completeGateDispatch({
      store, workspaceKey: WS, operationKey: "doc-1-attempt-1",
      reservedMicro: 425, gateReceipts: [{ ...RECEIPT, page_text: "x" }],
      usageTokens: null, responseSha256: null, servedModel: null,
    });
    expect(done).toMatchObject({
      settled: true, settledMicro: 425, usageMissing: true,
      receiptsRecorded: 0, receiptsRefused: true,
    });
    expect(calls).toEqual(["settle:425"]);
  });
});
