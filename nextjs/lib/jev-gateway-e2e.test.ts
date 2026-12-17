import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256DigestHeader } from "../../quarantine-sidecar/foundation-cdr-worker/src/hmac";
import {
  dispatchJevShadowLeg, dispatchOcrAfterSanitize, JEV_GATEWAY_CORE8_KEYS, JEV_GATEWAY_SUMMARY_KEYS,
  type OcrDispatchEnv,
} from "../../quarantine-sidecar/foundation-cdr-worker/src/ocr";
import {
  GATEWAY_SUMMARY_SCHEMA, type AdmissionFacts, type GateReceiptRow, type GatewaySummary, type JevGateConfig,
  type JevGateStore, type WorkerGateReceipt,
} from "./jev-gate-control-plane";
import { handleJevGateDispatch } from "./jev-gate-dispatch-handler";

/*
 * JEVRESP end to end, all fakes: worker answer -> CDR ocr.ts parse -> `complete` -> control plane settle -> render_profile.
 * The reader is a fake that answers exactly what workers/foundation-ocr-gpu/app.py builds (gateReceipts + gatewayMode +
 * gatewaySummary beside the OCR body); the control plane is the real handler over an in-memory store. No network, no DB.
 * Two independent switches (CDR forward, control plane) are walked through all four combinations.
 */

const READER_URL = "https://tavonel-foundation-ocr.example/v1/ocr";
const GATE_URL = "https://foundation.example/api/internal/jev-gate/dispatch";
const IMMUTABLE = "immutable/pilot-jevtest1/pilot-jevtest1/doc_1/abcdabcdabcdabcdabcdabcdabcdabcd/sanitized.pdf";
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4 sanitized-fixture");
const GATE_SECRET = "g".repeat(40);
const OCR_SECRET = "o".repeat(40);
const CONFIG: JevGateConfig = { mode: "shadow", dailyCapMicro: 250_000, maxPagesPerDocument: 200, allowlisted: true, capMicroOverride: null };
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
/** The shape and values workers/foundation-ocr-gpu/jev_pageflags_gateway.py summary() produces for one extra call. */
const SUMMARY: GatewaySummary = {
  schemaVersion: GATEWAY_SUMMARY_SCHEMA, placement: "PAGEFLAGS-12", capReservationId: "res-1",
  capReservationCoversExtraCalls: false, extraCalls: 1, extraInputTokens: 500, extraSpendMicroUsd: 7,
  extraSpendUnknownRows: 0, gatewayRows: 1, refusedBatches: 0, settleFailures: 0,
  core8: { scoredPages: 1, providerCalls: 1, spendMicroUsd: 6 },
};

type Fixture = {
  store: JevGateStore;
  reserves: number[];
  settles: number[];
  rows: GateReceiptRow[];
  completeBodies: Record<string, unknown>[];
  completeAnswers: { status: number; body: Record<string, unknown> }[];
  fetcher: typeof fetch;
};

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

async function ocrBody(extra: Record<string, unknown>) {
  return {
    schemaVersion: "tavonel.ocr_result.v2", status: "ok", text: "TAVONEL OCR", pageCount: 1,
    inputSha256: await sha256DigestHeader(PDF_BYTES),
    regions: [{ regionId: "native-p0001", pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph", text: "TAVONEL OCR", bbox1000: [100, 100, 900, 200], confidence: 1, authority: "informal" }],
    ...extra,
  };
}

/** `worker` = the fields the fake reader adds beside the OCR body; `cpOn` = the control plane's own flag. */
function fixture(worker: Record<string, unknown>, cpOn: boolean): Fixture {
  const reserves: number[] = [];
  const settles: number[] = [];
  const rows: GateReceiptRow[] = [];
  const completeBodies: Record<string, unknown>[] = [];
  const completeAnswers: { status: number; body: Record<string, unknown> }[] = [];
  const store: JevGateStore = {
    async readConfig() { return CONFIG; },
    async readAdmissionFacts() { return FACTS; },
    async reserve(input) {
      reserves.push(input.amountMicro);
      return { ok: true, code: "RESERVED", reservationId: "res-1", reservedMicro: input.amountMicro };
    },
    async settle(input) { settles.push(input.settledMicro); return { ok: true, code: "SETTLED" }; },
    async release() { return { ok: true, code: "RELEASED" }; },
    async recordReceipts(batch) { rows.push(...batch); return batch.length; },
  };
  const env = {
    FOUNDATION_JEV_GATE_HMAC: GATE_SECRET, TAVONEL_OCR_HMAC: OCR_SECRET,
    ...(cpOn ? { TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED: "true" } : {}),
  };
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === GATE_URL) {
      const request = new Request(GATE_URL, init);
      const text = await request.clone().text();
      const response = await handleJevGateDispatch(request, { env, store });
      if ((JSON.parse(text) as { action?: string }).action === "complete") {
        completeBodies.push(JSON.parse(text) as Record<string, unknown>);
        completeAnswers.push({ status: response.status, body: await response.clone().json() as Record<string, unknown> });
      }
      return response;
    }
    return Response.json(await ocrBody({ gateReceipts: [RECEIPT], ...worker }));
  }) as typeof fetch;
  return { store, reserves, settles, rows, completeBodies, completeAnswers, fetcher };
}

const cdrEnv = (cdrOn: boolean, extra: Partial<OcrDispatchEnv> = {}): OcrDispatchEnv => ({
  FOUNDATION_QUARANTINE: new FakeR2() as unknown as OcrDispatchEnv["FOUNDATION_QUARANTINE"],
  FOUNDATION_R2_BUCKET: "tavonel-saas-foundation-quarantine",
  FOUNDATION_OCR_URL: READER_URL,
  TAVONEL_OCR_HMAC: OCR_SECRET,
  FOUNDATION_JEV_GATE_URL: GATE_URL,
  FOUNDATION_JEV_GATE_HMAC: GATE_SECRET,
  ...(cdrOn ? { TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED: "true" } : {}),
  ...extra,
});

const SHADOW = { gatewayMode: "SHADOW", gatewaySummary: SUMMARY };
async function run(worker: Record<string, unknown>, cdrOn: boolean, cpOn: boolean) {
  const f = fixture(worker, cpOn);
  const result = await dispatchOcrAfterSanitize(cdrEnv(cdrOn), IMMUTABLE, f.fetcher);
  return { f, result };
}

describe("chain: worker -> ocr.ts -> complete -> control plane -> render_profile", () => {
  it("both switches on: the extra spend is added and the summary is stored with the receipt", async () => {
    const { f, result } = await run(SHADOW, true, true);
    expect(result.status).toBe("written");
    expect(f.completeBodies[0]).toMatchObject({ gatewayMode: "SHADOW", gatewaySummary: SUMMARY });
    expect(f.completeAnswers[0].status).toBe(200);
    expect(f.completeAnswers[0].body).toMatchObject({ ok: true, settledMicro: 13, gatewaySpendMicro: 7 });
    expect(f.settles).toEqual([13]);
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0].render_profile).toEqual({ gatewaySummary: SUMMARY });
  });

  it("both switches on, the reader's shadow leg (Mistral champion): the same settle and the same stored summary", async () => {
    const f = fixture(SHADOW, true);
    const env = cdrEnv(true, { TAVONEL_OCR_PROVIDER: "mistral", MISTRAL_API_KEY: "SYNTHETIC-KEY", FOUNDATION_OCR_PAGE_RANGE_SIZE: "8" });
    expect(await dispatchJevShadowLeg(env, IMMUTABLE, 800_000, f.fetcher)).toBe("completed");
    expect(f.settles).toEqual([13]);
    expect(f.rows[0].render_profile).toEqual({ gatewaySummary: SUMMARY });
  });

  it("the extra calls cost spend even when they exceed the CORE-8 cost: settled = CORE-8 + extra", async () => {
    const big = { ...SUMMARY, extraSpendMicroUsd: 4_000, core8: { ...SUMMARY.core8 } };
    const { f } = await run({ gatewayMode: "SHADOW", gatewaySummary: big }, true, true);
    expect(f.settles).toEqual([4_006]);
    expect(f.completeAnswers[0].body).toMatchObject({ gatewaySpendMicro: 4_000 });
  });

  it("over-calls are refused: more extra calls than the reservation covers books the full reserve and stores nothing", async () => {
    const { f } = await run({ gatewayMode: "SHADOW", gatewaySummary: { ...SUMMARY, extraCalls: 9 } }, true, true);
    expect(f.completeAnswers[0].status).toBe(422);
    expect(f.completeAnswers[0].body).toMatchObject({ ok: false, code: "GATEWAY_CALLS_EXCEED_RESERVATION" });
    expect(f.settles).toEqual(f.reserves);
    expect(f.rows).toHaveLength(0);
  });

  it("a summary for another reservation is refused", async () => {
    const { f } = await run({ gatewayMode: "SHADOW", gatewaySummary: { ...SUMMARY, capReservationId: "res-other" } }, true, true);
    expect(f.completeAnswers[0].body).toMatchObject({ ok: false, code: "GATEWAY_RESERVATION_MISMATCH" });
    expect(f.settles).toEqual(f.reserves);
    expect(f.rows).toHaveLength(0);
  });

  it("SHADOW without a summary is refused (missing)", async () => {
    const { f } = await run({ gatewayMode: "SHADOW" }, true, true);
    expect(f.completeAnswers[0].status).toBe(422);
    expect(f.completeAnswers[0].body).toMatchObject({ ok: false, code: "GATEWAY_SUMMARY_MISSING" });
    expect(f.settles).toEqual(f.reserves);
    expect(f.rows).toHaveLength(0);
  });

  it("SHADOW with a malformed summary: the CDR does not forward it, so it is refused as missing, never guessed", async () => {
    const { f } = await run({ gatewayMode: "SHADOW", gatewaySummary: { ...SUMMARY, extraSpendMicroUsd: -5 } }, true, true);
    expect(f.completeBodies[0]).not.toHaveProperty("gatewaySummary");
    expect(f.completeAnswers[0].body).toMatchObject({ ok: false, code: "GATEWAY_SUMMARY_MISSING" });
    expect(f.settles).toEqual(f.reserves);
  });

  it("SHADOW with an unknown-spend row: the full reserve is booked and the summary is stored", async () => {
    const unknown = { ...SUMMARY, extraSpendUnknownRows: 1, extraSpendMicroUsd: 0 };
    const { f } = await run({ gatewayMode: "SHADOW", gatewaySummary: unknown }, true, true);
    expect(f.settles).toEqual(f.reserves);
    expect(f.rows[0].render_profile).toEqual({ gatewaySummary: unknown });
  });

  it("mode DISABLED (the reader said the gateway did not run) without a summary: settles CORE-8 only, no refusal", async () => {
    const { f } = await run({ gatewayMode: "DISABLED" }, true, true);
    expect(f.completeAnswers[0].status).toBe(200);
    expect(f.settles).toEqual([6]);
    expect(f.rows[0].render_profile).toBeNull();
  });

  it("a reader answer with no gateway fields (gateway off on the pod) settles exactly CORE-8, nothing refused", async () => {
    const { f } = await run({}, true, true);
    expect(f.completeBodies[0]).not.toHaveProperty("gatewayMode");
    expect(f.settles).toEqual([6]);
    expect(f.rows[0].render_profile).toBeNull();
  });
});

describe("switch matrix: nothing changes until both sides are on", () => {
  it("control plane off, CDR on: the summary is ignored, CORE-8 only is settled and stored", async () => {
    const { f } = await run(SHADOW, true, false);
    expect(f.completeBodies[0]).toMatchObject({ gatewayMode: "SHADOW" });
    expect(f.completeAnswers[0].body).not.toHaveProperty("gatewayCode");
    expect(f.settles).toEqual([6]);
    expect(f.rows[0].render_profile).toBeNull();
  });

  it("CDR off, control plane on: the CDR drops the fields, CORE-8 only is settled (the order rule: CDR before the reader)", async () => {
    const { f } = await run(SHADOW, false, true);
    expect(f.completeBodies[0]).not.toHaveProperty("gatewayMode");
    expect(f.settles).toEqual([6]);
    expect(f.rows[0].render_profile).toBeNull();
  });

  it("both off: the complete body, the settle and the stored row are those of a reader that never heard of the gateway", async () => {
    const withFields = await run(SHADOW, false, false);
    const without = await run({}, false, false);
    expect(JSON.stringify(withFields.f.completeBodies[0])).toBe(JSON.stringify(without.f.completeBodies[0]));
    expect(withFields.f.settles).toEqual(without.f.settles);
    expect(withFields.f.rows).toEqual(without.f.rows);
    expect(withFields.f.settles).toEqual([6]);
  });

  it("both off: the gateway fields never reach the stored OCR result", async () => {
    const f = fixture(SHADOW, false);
    const env = cdrEnv(false);
    await dispatchOcrAfterSanitize(env, IMMUTABLE, f.fetcher);
    const stored = [...(env.FOUNDATION_QUARANTINE as unknown as FakeR2).objects.entries()].filter(([key]) => key !== IMMUTABLE);
    expect(stored.length).toBeGreaterThan(0);
    for (const [, bytes] of stored) expect(new TextDecoder().decode(bytes)).not.toMatch(/gateway|gateReceipts/u);
  });

  it("only the exact string true turns the CDR side on", async () => {
    for (const value of ["TRUE", "1", "yes", ""]) {
      const f = fixture(SHADOW, true);
      await dispatchOcrAfterSanitize(cdrEnv(false, { TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED: value }), IMMUTABLE, f.fetcher);
      expect(f.completeBodies[0]).not.toHaveProperty("gatewaySummary");
      expect(f.settles).toEqual([6]);
    }
  });
});

describe("cross-tree pins", () => {
  const python = readFileSync(resolve(__dirname, "../../workers/foundation-ocr-gpu/jev_pageflags_gateway.py"), "utf8");
  const app = readFileSync(resolve(__dirname, "../../workers/foundation-ocr-gpu/app.py"), "utf8");

  it("every key the CDR checks is a key the reader's summary() writes, and the top-level sets are equal", () => {
    const body = python.slice(python.indexOf("def summary"), python.indexOf("def write_summary"));
    for (const key of [...JEV_GATEWAY_SUMMARY_KEYS, ...JEV_GATEWAY_CORE8_KEYS]) expect(body).toContain(`"${key}"`);
    const written = [...body.matchAll(/^\s+"(\w+)":/gm)].map((m) => m[1]);
    expect(new Set(written)).toEqual(new Set(JEV_GATEWAY_SUMMARY_KEYS)); // core8 sub-keys sit on one line, checked above
  });

  it("the worker names the same two body fields the CDR lifts", () => {
    const shadow = readFileSync(resolve(__dirname, "../../workers/foundation-ocr-gpu/jev_pageflags_shadow.py"), "utf8");
    expect(shadow).toContain('gatewayMode="SHADOW", gatewaySummary=');
    expect(app).toContain("body.update(gateway)");
  });

  it("the worker summary schema string equals the control plane's", () => {
    expect(python).toContain(`"${GATEWAY_SUMMARY_SCHEMA}"`);
  });
});
