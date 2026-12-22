import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256DigestHeader } from "./hmac";
import {
  CONSUMER_WALL_MS, JEV_GATEWAY_CORE8_KEYS, JEV_GATEWAY_SUMMARY_KEYS, dispatchJevShadowLeg, dispatchOcrAfterSanitize, jevGatewayExtra,
  type OcrDispatchEnv,
} from "./ocr";

/*
 * JEVRESP: the reader answer's `gatewayMode` / `gatewaySummary` are lifted out of the OCR result (so it still qualifies) and,
 * only with TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED === "true", forwarded to the control plane's `complete`. Switch off = the
 * `complete` body is exactly what it was before.
 */

const READER_URL = "https://tavonel-foundation-ocr.example/v1/ocr";
const GATE_URL = "https://foundation.example/api/internal/jev-gate/dispatch";
const IMMUTABLE = "immutable/pilot-jevtest1/pilot-jevtest1/doc_1/abcdabcdabcdabcdabcdabcdabcdabcd/sanitized.pdf";
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4 sanitized-fixture");
const GATE_HEADERS = { "x-tavonel-ocr-gate-context": "Y29udGV4dA", "x-tavonel-ocr-gate-signature": "c2lnbmF0dXJl" };
const RECEIPTS = [{ schemaVersion: "tavonel.jev_gate_receipt.v1", pageIndex0: 0 }];
const SUMMARY = {
  schemaVersion: "tavonel.jev_gateway_run_summary.v1", placement: "PAGEFLAGS-12", capReservationId: "res-1",
  capReservationCoversExtraCalls: false, extraCalls: 1, extraInputTokens: 500, extraSpendMicroUsd: 7,
  extraSpendUnknownRows: 0, gatewayRows: 1, refusedBatches: 0, settleFailures: 0,
  core8: { scoredPages: 1, providerCalls: 1, spendMicroUsd: 6 },
};
const ON = { TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED: "true" } as const;
const GATE_ENV = { FOUNDATION_JEV_GATE_URL: GATE_URL, FOUNDATION_JEV_GATE_HMAC: "g".repeat(40) };
const MISTRAL_ENV = { TAVONEL_OCR_PROVIDER: "mistral", MISTRAL_API_KEY: "SYNTHETIC-MISTRAL-KEY-not-a-secret", FOUNDATION_OCR_PAGE_RANGE_SIZE: "8" };

class FakeR2 {
  readonly objects = new Map<string, Uint8Array>([[IMMUTABLE, PDF_BYTES]]);
  async get(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { size: bytes.byteLength, arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer } : null;
  }
  async put(key: string, value: ArrayBuffer | Uint8Array) {
    this.objects.set(key, value instanceof Uint8Array ? value : new Uint8Array(value));
    return { etag: "new" };
  }
}

const envFor = (overrides: Partial<OcrDispatchEnv> = {}): OcrDispatchEnv => ({
  FOUNDATION_QUARANTINE: new FakeR2() as unknown as OcrDispatchEnv["FOUNDATION_QUARANTINE"],
  FOUNDATION_R2_BUCKET: "tavonel-saas-foundation-quarantine",
  FOUNDATION_OCR_URL: READER_URL,
  TAVONEL_OCR_HMAC: "o".repeat(40),
  ...GATE_ENV,
  ...overrides,
});

async function ocrPayload(extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: "tavonel.ocr_result.v2", status: "ok", text: "TAVONEL OCR", pageCount: 1,
    inputSha256: await sha256DigestHeader(PDF_BYTES),
    regions: [{ regionId: "native-p0001", pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph", text: "TAVONEL OCR", bbox1000: [100, 100, 900, 200], confidence: 1, authority: "informal" }],
    ...extra,
  };
}

/** A fake reader that answers with `extra` fields, and a fake control plane that records every complete body. */
function world(extra: Record<string, unknown>) {
  const completes: Record<string, unknown>[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === GATE_URL) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.action === "prepare") return Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242 });
      if (body.action === "complete") completes.push(body);
      return Response.json({ ok: true, code: "SETTLED" });
    }
    return Response.json(await ocrPayload({ gateReceipts: RECEIPTS, ...extra }));
  }) as typeof fetch;
  return { completes, fetcher };
}

describe("jevGatewayExtra (the forwarded fields)", () => {
  const answer = { gatewayMode: "SHADOW", gatewaySummary: SUMMARY };

  it("pins the summary key sets to the reader's summary() and the control plane's", () => {
    assert.deepEqual([...JEV_GATEWAY_SUMMARY_KEYS], Object.keys(SUMMARY).sort());
    assert.deepEqual([...JEV_GATEWAY_CORE8_KEYS], Object.keys(SUMMARY.core8).sort());
  });
  it("switch off: nothing is forwarded, whatever the answer carries", () => {
    assert.equal(jevGatewayExtra(answer, envFor()), undefined);
    for (const value of ["TRUE", "1", "yes", "true ", "", "false"]) {
      assert.equal(jevGatewayExtra(answer, envFor({ TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED: value })), undefined, value);
    }
  });
  it("switch on: a well-formed answer is forwarded unchanged", () => {
    assert.deepEqual(jevGatewayExtra(answer, envFor(ON)), answer);
  });
  it("switch on, answer without the fields: nothing", () => {
    assert.equal(jevGatewayExtra({}, envFor(ON)), undefined);
  });
  it("switch on: mode DISABLED is forwarded alone", () => {
    assert.deepEqual(jevGatewayExtra({ gatewayMode: "DISABLED" }, envFor(ON)), { gatewayMode: "DISABLED" });
  });
  it("switch on: an unknown mode is dropped, the valid summary stays", () => {
    assert.deepEqual(jevGatewayExtra({ gatewayMode: "LIVE", gatewaySummary: SUMMARY }, envFor(ON)), { gatewaySummary: SUMMARY });
    assert.equal(jevGatewayExtra({ gatewayMode: 1 }, envFor(ON)), undefined);
  });
  const bad: Array<[string, unknown]> = [
    ["extra key", { ...SUMMARY, pageText: "x" }],
    ["missing key", (({ extraCalls: _drop, ...rest }) => rest)(SUMMARY)],
    ["negative counter", { ...SUMMARY, extraSpendMicroUsd: -1 }],
    ["fractional counter", { ...SUMMARY, extraCalls: 1.5 }],
    ["string counter", { ...SUMMARY, extraCalls: "1" }],
    ["non-boolean cover flag", { ...SUMMARY, capReservationCoversExtraCalls: "no" }],
    ["wrong schema", { ...SUMMARY, schemaVersion: "v2" }],
    ["wrong placement", { ...SUMMARY, placement: "CORE-8" }],
    ["empty reservation id", { ...SUMMARY, capReservationId: "" }],
    ["core8 extra key", { ...SUMMARY, core8: { ...SUMMARY.core8, rows: [] } }],
    ["core8 negative", { ...SUMMARY, core8: { ...SUMMARY.core8, spendMicroUsd: -2 } }],
    ["array", [SUMMARY]],
    ["string", "summary"],
    ["null", null],
  ];
  for (const [name, summary] of bad) {
    it(`switch on, malformed summary (${name}): mode is forwarded, the summary is not`, () => {
      assert.deepEqual(jevGatewayExtra({ gatewayMode: "SHADOW", gatewaySummary: summary }, envFor(ON)), { gatewayMode: "SHADOW" });
    });
  }
});

describe("single dispatch: complete carries the gateway fields only with the switch on", () => {
  it("switch off: the fields are lifted out (the OCR result still writes) and complete has no gateway key", async () => {
    const { completes, fetcher } = world({ gatewayMode: "SHADOW", gatewaySummary: SUMMARY });
    const result = await dispatchOcrAfterSanitize(envFor(), IMMUTABLE, fetcher);
    assert.equal(result.status, "written");
    assert.equal(completes.length, 1);
    assert.deepEqual(Object.keys(completes[0]).sort(), ["action", "capReservationId", "documentId", "gateReceipts", "inputSha256", "reservedMicro", "workspaceKey"]);
  });
  it("switch off and no gateway fields: the same complete body (byte for byte)", async () => {
    const withFields = world({ gatewayMode: "SHADOW", gatewaySummary: SUMMARY });
    const without = world({});
    await dispatchOcrAfterSanitize(envFor(), IMMUTABLE, withFields.fetcher);
    await dispatchOcrAfterSanitize(envFor(), IMMUTABLE, without.fetcher);
    assert.equal(JSON.stringify(withFields.completes[0]), JSON.stringify(without.completes[0]));
  });
  it("switch on: complete carries gatewayMode and gatewaySummary beside the receipts", async () => {
    const { completes, fetcher } = world({ gatewayMode: "SHADOW", gatewaySummary: SUMMARY });
    assert.equal((await dispatchOcrAfterSanitize(envFor(ON), IMMUTABLE, fetcher)).status, "written");
    assert.deepEqual(completes[0].gateReceipts, RECEIPTS);
    assert.equal(completes[0].gatewayMode, "SHADOW");
    assert.deepEqual(completes[0].gatewaySummary, SUMMARY);
  });
  it("switch on, no gateway fields in the answer: complete is the pre-JEVRESP body", async () => {
    const { completes, fetcher } = world({});
    await dispatchOcrAfterSanitize(envFor(ON), IMMUTABLE, fetcher);
    assert.equal(Object.hasOwn(completes[0], "gatewayMode") || Object.hasOwn(completes[0], "gatewaySummary"), false);
  });
  it("switch on, malformed summary under SHADOW: only the mode is sent, so the control plane refuses it as missing", async () => {
    const { completes, fetcher } = world({ gatewayMode: "SHADOW", gatewaySummary: { ...SUMMARY, extraCalls: -3 } });
    await dispatchOcrAfterSanitize(envFor(ON), IMMUTABLE, fetcher);
    assert.equal(completes[0].gatewayMode, "SHADOW");
    assert.equal(Object.hasOwn(completes[0], "gatewaySummary"), false);
  });
  it("the gateway fields never reach the stored OCR result", async () => {
    const env = envFor(ON);
    const { fetcher } = world({ gatewayMode: "SHADOW", gatewaySummary: SUMMARY });
    await dispatchOcrAfterSanitize(env, IMMUTABLE, fetcher);
    const stored = [...(env.FOUNDATION_QUARANTINE as unknown as FakeR2).objects.entries()].filter(([key]) => key !== IMMUTABLE);
    assert.ok(stored.length >= 1);
    for (const [, bytes] of stored) assert.equal(/gateway|gateReceipts/u.test(new TextDecoder().decode(bytes)), false);
  });
});

describe("shadow leg: complete carries the gateway fields only with the switch on", () => {
  const WALL_LEFT_MS = CONSUMER_WALL_MS - 60_000;
  it("switch on: the leg's complete carries both fields", async () => {
    const { completes, fetcher } = world({ gatewayMode: "SHADOW", gatewaySummary: SUMMARY });
    const outcome = await dispatchJevShadowLeg(envFor({ ...MISTRAL_ENV, ...ON }), IMMUTABLE, WALL_LEFT_MS, fetcher);
    assert.equal(outcome, "completed");
    assert.equal(completes[0].gatewayMode, "SHADOW");
    assert.deepEqual(completes[0].gatewaySummary, SUMMARY);
    assert.deepEqual(completes[0].gateReceipts, RECEIPTS);
  });
  it("switch off: the leg's complete has no gateway key", async () => {
    const { completes, fetcher } = world({ gatewayMode: "SHADOW", gatewaySummary: SUMMARY });
    assert.equal(await dispatchJevShadowLeg(envFor(MISTRAL_ENV), IMMUTABLE, WALL_LEFT_MS, fetcher), "completed");
    assert.equal(Object.hasOwn(completes[0], "gatewayMode") || Object.hasOwn(completes[0], "gatewaySummary"), false);
  });
  it("switch on, the answer is about another document: neither receipts nor gateway fields are sent", async () => {
    const { completes, fetcher } = world({ gatewayMode: "SHADOW", gatewaySummary: SUMMARY, inputSha256: `sha256:${"f".repeat(64)}` });
    await dispatchJevShadowLeg(envFor({ ...MISTRAL_ENV, ...ON }), IMMUTABLE, WALL_LEFT_MS, fetcher);
    assert.equal(Object.hasOwn(completes[0], "gateReceipts"), false);
    assert.equal(Object.hasOwn(completes[0], "gatewaySummary"), false);
  });
});
