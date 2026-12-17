import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  completeGateDispatch, estimateGatewayReserveMicro, estimateJevDocumentReserveMicro,
  estimateJevReserveMicro, gateReceiptRows, gatewaySummaryEnabled, GATEWAY_SUMMARY_SCHEMA,
  maxGatewayCalls, parseGateReceipts, parseGatewaySummary, prepareGateDispatch,
  WORKER_RECEIPT_KEYS,
  type AdmissionFacts, type GatewaySummary, type GateReceiptRow, type JevGateConfig,
  type JevGateStore, type WorkerGateReceipt,
} from "./jev-gate-control-plane";
import {
  handleJevGateDispatch, jevGateOperationKey, JEV_GATE_SIGNATURE_HEADER, JEV_GATE_TIMESTAMP_HEADER,
} from "./jev-gate-dispatch-handler";

const WS = "pilot-jevtest1";
const NOW = new Date("2026-12-17T14:00:00.000Z");
const ON: JevGateConfig = {
  mode: "shadow", dailyCapMicro: 250_000, maxPagesPerDocument: 200,
  allowlisted: true, capMicroOverride: null,
};
const FACTS: AdmissionFacts = { consentGranted: true, externalTransferAllowed: true, sensitivity: "public" };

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
  championRoute: "native", recommendedRoute: "native", executedRoute: "native", divergence: false,
  reasonCodes: ["GATE_SCORED"],
  modelId: "sionic-ai/jev-omni", servedModelId: "sionic-ai/jev-omni",
  promptSha256: "a".repeat(64), legacyCalibratedPromptSha256: "b".repeat(64),
  configSha256: "c".repeat(64), renderSpec: "page_png_144dpi_v1",
  imageSha256: "d".repeat(64), capReservationId: "res-1",
  batchIndex: 0, batchInputTokens: 462, batchSpendMicroUsd: 6,
  batchLatencyMs: 120, providerRequestId: "prov-1",
};
const SUMMARY: GatewaySummary = {
  schemaVersion: GATEWAY_SUMMARY_SCHEMA, placement: "PAGEFLAGS-12", capReservationId: "res-1",
  capReservationCoversExtraCalls: false, extraCalls: 1, extraInputTokens: 900,
  extraSpendMicroUsd: 11, extraSpendUnknownRows: 0, gatewayRows: 1, refusedBatches: 0,
  settleFailures: 0, core8: { scoredPages: 1, providerCalls: 1, spendMicroUsd: 6 },
};
const RESERVED = 5_000;

function fakeStore(): {
  store: JevGateStore; reserves: { amountMicro: number; metadata: Record<string, unknown> }[];
  settles: number[]; ledger: Map<string, number>; rows: GateReceiptRow[];
} {
  const reserves: { amountMicro: number; metadata: Record<string, unknown> }[] = [];
  const settles: number[] = [];
  const ledger = new Map<string, number>();
  const rows: GateReceiptRow[] = [];
  const store: JevGateStore = {
    async readConfig() { return ON; },
    async readAdmissionFacts() { return FACTS; },
    async reserve(input) {
      reserves.push({ amountMicro: input.amountMicro, metadata: input.metadata });
      return { ok: true, code: "RESERVED", reservationId: "res-1", reservedMicro: input.amountMicro };
    },
    async settle(input) {
      settles.push(input.settledMicro);
      // Like the ledger: the first settle of an operation wins, a repeat never adds.
      if (!ledger.has(input.operationKey)) ledger.set(input.operationKey, input.settledMicro);
      return { ok: true, code: "SETTLED" };
    },
    async release() { return { ok: true, code: "RELEASED" }; },
    async recordReceipts(batch) { rows.push(...batch); return batch.length; },
  };
  return { store, reserves, settles, ledger, rows };
}

function complete(
  store: JevGateStore,
  over: Partial<Parameters<typeof completeGateDispatch>[0]> = {},
) {
  return completeGateDispatch({
    store, workspaceKey: WS, documentId: "doc-1", operationKey: "op-1", capReservationId: "res-1",
    reservedMicro: RESERVED, gateReceipts: [RECEIPT], responseSha256: null, ...over,
  });
}
const ENABLED = { gatewaySummaryEnabled: true } as const;

describe("parseGatewaySummary (strict typed schema)", () => {
  it("accepts the worker run summary shape", () => {
    expect(parseGatewaySummary(SUMMARY)).toEqual(SUMMARY);
  });

  it("rejects an unknown or missing key, top level and in core8", () => {
    expect(parseGatewaySummary({ ...SUMMARY, pageText: "secret" })).toBeNull();
    const { extraCalls: _d, ...missing } = SUMMARY;
    expect(parseGatewaySummary(missing)).toBeNull();
    expect(parseGatewaySummary({ ...SUMMARY, core8: { ...SUMMARY.core8, extra: 1 } })).toBeNull();
    expect(parseGatewaySummary({ ...SUMMARY, core8: { scoredPages: 1, providerCalls: 1 } })).toBeNull();
  });

  it("rejects negative, NaN, infinite, fractional, huge and non-number counts and spend", () => {
    for (const bad of [-1, Number.NaN, Infinity, 1.5, 2 ** 53, 1e15, "11", null]) {
      expect(parseGatewaySummary({ ...SUMMARY, extraSpendMicroUsd: bad })).toBeNull();
      expect(parseGatewaySummary({ ...SUMMARY, extraCalls: bad })).toBeNull();
    }
    expect(parseGatewaySummary({ ...SUMMARY, core8: { ...SUMMARY.core8, spendMicroUsd: -2 } })).toBeNull();
  });

  it("rejects a wrong schema, placement, reservation id and inconsistent row counts", () => {
    expect(parseGatewaySummary({ ...SUMMARY, schemaVersion: "v2" })).toBeNull();
    expect(parseGatewaySummary({ ...SUMMARY, placement: "CORE-8" })).toBeNull();
    expect(parseGatewaySummary({ ...SUMMARY, capReservationId: "bad id!" })).toBeNull();
    expect(parseGatewaySummary({ ...SUMMARY, extraSpendUnknownRows: 2 })).toBeNull();
    expect(parseGatewaySummary({ ...SUMMARY, refusedBatches: 2 })).toBeNull();
  });

  it("rejects non-objects", () => {
    for (const bad of [null, undefined, "x", 3, [], [SUMMARY]]) expect(parseGatewaySummary(bad)).toBeNull();
  });
});

describe("flag and reserve arithmetic", () => {
  it("is ON only for the exact string true", () => {
    expect(gatewaySummaryEnabled({ TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED: "true" })).toBe(true);
    for (const v of ["TRUE", "1", "yes", "true ", "", undefined]) {
      expect(gatewaySummaryEnabled({ TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED: v })).toBe(false);
    }
    expect(gatewaySummaryEnabled({})).toBe(false);
  });

  it("max extra calls is ceil(pages / 5) and the reserve sums per-call token estimates", () => {
    expect([1, 5, 6, 10, 11].map(maxGatewayCalls)).toEqual([1, 1, 2, 2, 3]);
    expect(estimateGatewayReserveMicro({ textBytesPerBatch: 700, pageCount: 11 })).toBe(
      2 * estimateJevReserveMicro({ textBytes: 700, imageCount: 5 })
      + estimateJevReserveMicro({ textBytes: 700, imageCount: 1 }));
    expect(() => estimateGatewayReserveMicro({ textBytesPerBatch: 0, pageCount: 0 })).toThrow(RangeError);
  });
});

describe("prepareGateDispatch", () => {
  const base = {
    secret: "s".repeat(40), workspaceKey: WS, facts: FACTS, operationKey: "op-1", pageCount: 10,
    textBytesPerBatch: 700, now: NOW,
    binding: { timestamp: NOW.toISOString(), requestId: "req-jev-1", inputSha256: `sha256:${"a".repeat(64)}` },
  };

  it("flag OFF reserves CORE-8 only with the metadata it always had", async () => {
    const { store, reserves } = fakeStore();
    await prepareGateDispatch({ store, ...base });
    expect(reserves).toEqual([{
      amountMicro: estimateJevDocumentReserveMicro({ textBytesPerBatch: 700, pageCount: 10 }),
      metadata: { page_count: 10, mode: "shadow" },
    }]);
  });

  it("flag ON adds the extra calls to the reservation and records max_calls", async () => {
    const { store, reserves } = fakeStore();
    const plan = await prepareGateDispatch({ store, ...base, gatewaySummaryEnabled: true });
    const total = estimateJevDocumentReserveMicro({ textBytesPerBatch: 700, pageCount: 10 })
      + estimateGatewayReserveMicro({ textBytesPerBatch: 700, pageCount: 10 });
    expect(reserves[0].amountMicro).toBe(total);
    expect(reserves[0].metadata).toEqual({ page_count: 10, mode: "shadow", gateway_max_calls: 2 });
    expect(plan.kind === "gate" && plan.reservedMicro).toBe(total);
  });
});

describe("completeGateDispatch with a gateway summary", () => {
  it("flag OFF: a summary is ignored, result and bookings are identical to no summary", async () => {
    const a = fakeStore();
    const b = fakeStore();
    const withSummary = await complete(a.store, { gatewaySummary: SUMMARY, gatewayMode: "SHADOW" });
    const without = await complete(b.store);
    expect(withSummary).toEqual(without);
    expect(withSummary.settledMicro).toBe(6);
    expect(Object.keys(withSummary)).not.toContain("gatewayCode");
    expect(a.settles).toEqual(b.settles);
    expect(a.rows).toEqual(b.rows);
    expect(a.rows[0].render_profile).toBeNull();
  });

  it("flag ON: settles CORE-8 + extra spend once and stores the summary in render_profile", async () => {
    const { store, settles, rows } = fakeStore();
    const out = await complete(store, { ...ENABLED, gatewaySummary: SUMMARY, gatewayMode: "SHADOW" });
    expect(out).toMatchObject({
      settled: true, settledMicro: 6 + 11, gatewayCode: null, gatewaySpendMicro: 11,
      usageMissing: false, reserveUnderrun: false, receiptsRecorded: 1, receiptsRefused: false,
    });
    expect(settles).toEqual([17]);
    expect(rows[0].render_profile).toEqual({ gatewaySummary: SUMMARY });
    expect(rows[0].spend_micro).toBe(6); // the 32-key CORE-8 columns stay CORE-8 only
  });

  it("flag ON, no summary and no reported mode: behaves like today (CORE-8 only)", async () => {
    const { store, settles } = fakeStore();
    const out = await complete(store, ENABLED);
    expect(out).toMatchObject({ settled: true, settledMicro: 6, gatewayCode: null, gatewaySpendMicro: 0 });
    expect(settles).toEqual([6]);
  });

  it("flag ON, more calls than max_calls: typed fail-closed, nothing stored, not settled", async () => {
    const { store, settles, rows } = fakeStore();
    const out = await complete(store, { ...ENABLED, gatewaySummary: { ...SUMMARY, extraCalls: 2 } });
    expect(out).toMatchObject({
      settled: false, gatewayCode: "GATEWAY_CALLS_EXCEED_RESERVATION", receiptsRecorded: 0,
      receiptsRefused: true, settledMicro: RESERVED, usageMissing: true,
    });
    expect(rows).toEqual([]);
    expect(settles).toEqual([RESERVED]); // the full reserve is booked, never the claimed lower spend
  });

  it("flag ON: a tampered or unknown-key summary is refused", async () => {
    const tampered = await complete(fakeStore().store, { ...ENABLED, gatewaySummary: { ...SUMMARY, evil: 1 } });
    expect(tampered).toMatchObject({ settled: false, gatewayCode: "GATEWAY_SUMMARY_INVALID" });
    const negative = await complete(fakeStore().store, {
      ...ENABLED, gatewaySummary: { ...SUMMARY, extraSpendMicroUsd: -5 },
    });
    expect(negative).toMatchObject({ settled: false, gatewayCode: "GATEWAY_SUMMARY_INVALID", settledMicro: RESERVED });
  });

  it("flag ON: a summary for another reservation id is refused", async () => {
    const { store, rows } = fakeStore();
    const out = await complete(store, { ...ENABLED, gatewaySummary: { ...SUMMARY, capReservationId: "res-other" } });
    expect(out).toMatchObject({ settled: false, gatewayCode: "GATEWAY_RESERVATION_MISMATCH" });
    expect(rows).toEqual([]);
  });

  it("flag ON: SHADOW reported with a missing or invalid summary is a typed refusal", async () => {
    const missing = await complete(fakeStore().store, { ...ENABLED, gatewayMode: "SHADOW" });
    expect(missing).toMatchObject({ settled: false, gatewayCode: "GATEWAY_SUMMARY_MISSING", settledMicro: RESERVED });
    const invalid = await complete(fakeStore().store, {
      ...ENABLED, gatewayMode: "SHADOW", gatewaySummary: "nope",
    });
    expect(invalid).toMatchObject({ settled: false, gatewayCode: "GATEWAY_SUMMARY_INVALID" });
    const disabled = await complete(fakeStore().store, { ...ENABLED, gatewayMode: "DISABLED" });
    expect(disabled).toMatchObject({ settled: true, gatewayCode: null, settledMicro: 6 });
  });

  it("re-settling the same completion does not double count", async () => {
    const { store, ledger, settles } = fakeStore();
    const first = await complete(store, { ...ENABLED, gatewaySummary: SUMMARY, gatewayMode: "SHADOW" });
    const second = await complete(store, { ...ENABLED, gatewaySummary: SUMMARY, gatewayMode: "SHADOW" });
    expect(second.settledMicro).toBe(first.settledMicro);
    expect(settles).toEqual([17, 17]);
    expect([...ledger.values()]).toEqual([17]);
  });

  it("an unknown extra spend row keeps the full reserve (never estimated down)", async () => {
    const out = await complete(fakeStore().store, {
      ...ENABLED, gatewaySummary: { ...SUMMARY, extraSpendUnknownRows: 1 },
    });
    expect(out).toMatchObject({ settled: true, settledMicro: RESERVED, usageMissing: true, gatewayCode: null });
  });

  it("CORE-8 spend unknown (foreign receipts) leaves the full reserve, summary not added", async () => {
    const out = await complete(fakeStore().store, {
      ...ENABLED, gateReceipts: [{ ...RECEIPT, capReservationId: "res-x" }],
      gatewaySummary: SUMMARY,
    });
    expect(out).toMatchObject({ settledMicro: RESERVED, receiptsRefused: true, gatewayCode: null });
  });

  it("a CORE-8 receipt with null batch spend keeps the full reserve", async () => {
    const out = await complete(fakeStore().store, {
      ...ENABLED, gateReceipts: [{ ...RECEIPT, batchSpendMicroUsd: null }], gatewaySummary: SUMMARY,
    });
    expect(out).toMatchObject({ settledMicro: RESERVED, usageMissing: true, settled: true });
  });

  it("spend above the reservation settles in full and flags the underrun", async () => {
    const out = await complete(fakeStore().store, {
      ...ENABLED, reservedMicro: 10, gatewaySummary: SUMMARY,
    });
    expect(out).toMatchObject({ settledMicro: 17, reserveUnderrun: true, settled: true });
  });

  it("a chunked complete keeps its chunk beside the summary", () => {
    const chunk = {
      index: 0, count: 2, pageOffset: 0, parentSha256: "e".repeat(64), chunkSha256: "f".repeat(64),
      parentPageCount: 2,
    };
    const rows = gateReceiptRows([RECEIPT, { ...RECEIPT, pageIndex0: 1, pageNumber1: 2 }], {
      workspaceKey: WS, documentId: "d", operationKey: "o", chunk, gatewaySummary: SUMMARY,
    });
    expect(rows[0].render_profile).toEqual({ chunk, gatewaySummary: SUMMARY });
    expect(rows[1].render_profile).toEqual({ chunk });
  });
});

describe("the 32-key CORE-8 receipt check is unchanged", () => {
  it("still demands exactly 32 keys, with or without the flag, and rejects a smuggled summary", () => {
    expect(WORKER_RECEIPT_KEYS).toHaveLength(32);
    expect(parseGateReceipts([RECEIPT])).toEqual([RECEIPT]);
    expect(parseGateReceipts([{ ...RECEIPT, gatewaySummary: SUMMARY }])).toBeNull();
    const { batchLatencyMs: _d, ...short } = RECEIPT;
    expect(parseGateReceipts([short])).toBeNull();
  });
});

describe("handleJevGateDispatch complete", () => {
  const GATE_SECRET = "g".repeat(40);
  const INPUT_SHA256 = `sha256:${"a".repeat(64)}`;
  function signed(body: Record<string, unknown>): Request {
    const text = JSON.stringify(body);
    const ts = NOW.toISOString();
    const digest = createHash("sha256").update(text, "utf8").digest("hex");
    const sig = createHmac("sha256", GATE_SECRET).update(`jev-gate.${ts}.${digest}`, "utf8")
      .digest("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    return new Request("https://foundation.example/api/internal/jev-gate/dispatch", {
      method: "POST",
      headers: { "content-type": "application/json", [JEV_GATE_TIMESTAMP_HEADER]: ts, [JEV_GATE_SIGNATURE_HEADER]: sig },
      body: text,
    });
  }
  const BODY = {
    action: "complete", workspaceKey: WS, documentId: "doc-1", inputSha256: INPUT_SHA256,
    capReservationId: "res-1", reservedMicro: RESERVED, gateReceipts: [RECEIPT],
    gatewaySummary: SUMMARY, gatewayMode: "SHADOW",
  };
  const env = (on: boolean) => ({
    FOUNDATION_JEV_GATE_HMAC: GATE_SECRET, TAVONEL_OCR_HMAC: "o".repeat(40),
    ...(on ? { TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED: "true" } : {}),
  });

  it("flag unset: summary fields are ignored, response has no gateway keys", async () => {
    const { store, settles } = fakeStore();
    const res = await handleJevGateDispatch(signed(BODY), { env: env(false), store, now: () => NOW });
    const payload = await res.json() as Record<string, unknown>;
    expect(res.status).toBe(200);
    expect(payload).toMatchObject({ ok: true, settledMicro: 6 });
    expect(Object.keys(payload)).not.toContain("gatewayCode");
    expect(settles).toEqual([6]);
  });

  it("flag ON: settles CORE-8 + extra; over-calls answers 422 with the typed code", async () => {
    const { store, settles } = fakeStore();
    const ok = await handleJevGateDispatch(signed(BODY), { env: env(true), store, now: () => NOW });
    expect(await ok.json()).toMatchObject({ ok: true, settledMicro: 17, gatewaySpendMicro: 11 });
    const over = await handleJevGateDispatch(
      signed({ ...BODY, gatewaySummary: { ...SUMMARY, extraCalls: 9 } }),
      { env: env(true), store, now: () => NOW },
    );
    expect(over.status).toBe(422);
    expect(await over.json()).toMatchObject({ ok: false, code: "GATEWAY_CALLS_EXCEED_RESERVATION" });
    expect(settles).toEqual([17, RESERVED]);
    expect(jevGateOperationKey("doc-1", INPUT_SHA256)).toMatch(/./);
  });

  it("flag ON: only the exact string true switches it on", async () => {
    const { store, settles } = fakeStore();
    const res = await handleJevGateDispatch(signed(BODY), {
      env: { ...env(false), TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED: "TRUE" }, store, now: () => NOW,
    });
    expect(await res.json()).toMatchObject({ ok: true, settledMicro: 6 });
    expect(settles).toEqual([6]);
  });
});
