import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  estimateJevDocumentReserveMicro,
  verifyGateContext,
  JEV_GATE_OFF,
  type AdmissionFacts,
  type JevGateConfig,
  type JevGateStore,
} from "./jev-gate-control-plane";
import {
  handleJevGateDispatch,
  jevGateOperationKey,
  JEV_GATE_SIGNATURE_HEADER,
  JEV_GATE_TIMESTAMP_HEADER,
} from "./jev-gate-dispatch-handler";

const WS = "pilot-jevtest1";
const GATE_SECRET = "g".repeat(40);
const OCR_SECRET = "o".repeat(40);
const NOW = new Date("2026-12-13T14:00:00.000Z");
const INPUT_SHA256 = `sha256:${"a".repeat(64)}`;
const ON: JevGateConfig = {
  mode: "shadow", dailyCapMicro: 250_000, maxPagesPerDocument: 200,
  allowlisted: true, capMicroOverride: null,
};
const FACTS: AdmissionFacts = {
  consentGranted: true, externalTransferAllowed: true, sensitivity: "public",
};
const ENV = {
  FOUNDATION_JEV_GATE_HMAC: GATE_SECRET,
  TAVONEL_OCR_HMAC: OCR_SECRET,
};

function fakeStore(config: JevGateConfig, facts: AdmissionFacts | null) {
  const calls: string[] = [];
  const store: JevGateStore = {
    async readConfig() { calls.push("readConfig"); return config; },
    async readAdmissionFacts() { calls.push("readAdmissionFacts"); return facts; },
    async reserve(input) {
      calls.push(`reserve:${input.operationKey}:${input.amountMicro}:${input.capMicro}`);
      return { ok: true, code: "RESERVED", reservationId: "res-1", reservedMicro: input.amountMicro };
    },
    async settle(input) {
      calls.push(`settle:${input.operationKey}:${input.settledMicro}`);
      return { ok: true, code: "SETTLED" };
    },
    async release(input) {
      calls.push(`release:${input.operationKey}`);
      return { ok: true, code: "RELEASED" };
    },
    async recordReceipts(rows) { calls.push(`receipts:${rows.length}`); return rows.length; },
  };
  return { store, calls };
}

function signedRequest(body: Record<string, unknown>, secret = GATE_SECRET): Request {
  const bodyText = JSON.stringify(body);
  const timestamp = NOW.toISOString();
  const bodyDigest = createHash("sha256").update(bodyText, "utf8").digest("hex");
  const signature = createHmac("sha256", secret)
    .update(`jev-gate.${timestamp}.${bodyDigest}`, "utf8")
    .digest("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  return new Request("https://foundation.example/api/internal/jev-gate/dispatch", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [JEV_GATE_TIMESTAMP_HEADER]: timestamp,
      [JEV_GATE_SIGNATURE_HEADER]: signature,
    },
    body: bodyText,
  });
}

const PREPARE_BODY = {
  action: "prepare",
  workspaceKey: WS,
  documentId: "doc-1",
  inputSha256: INPUT_SHA256,
  timestamp: NOW.toISOString(),
  requestId: "req-jev-gate-0001",
};

describe("handleJevGateDispatch", () => {
  it("is champion and touches no store when the HMAC env is unset", async () => {
    const { store, calls } = fakeStore(ON, FACTS);
    const response = await handleJevGateDispatch(signedRequest(PREPARE_BODY), {
      env: {}, store, now: () => NOW,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      kind: "champion", reasonCodes: ["GATE_UNCONFIGURED"],
    });
    const release = await handleJevGateDispatch(
      signedRequest({ ...PREPARE_BODY, action: "release" }),
      { env: {}, store, now: () => NOW },
    );
    expect(await release.json()).toEqual({ ok: true, code: "GATE_UNCONFIGURED" });
    expect(calls).toEqual([]);
  });

  it("refuses a bad signature before touching the store", async () => {
    const { store, calls } = fakeStore(ON, FACTS);
    const response = await handleJevGateDispatch(
      signedRequest(PREPARE_BODY, "x".repeat(40)),
      { env: ENV, store, now: () => NOW },
    );
    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("admits from DB facts only, reserves at the page cap, and signs worker headers", async () => {
    const { store, calls } = fakeStore(ON, FACTS);
    const response = await handleJevGateDispatch(signedRequest(PREPARE_BODY), {
      env: ENV, store, now: () => NOW,
    });
    const payload = await response.json() as Record<string, unknown>;
    expect(payload.kind).toBe("gate");
    expect(payload.capReservationId).toBe("res-1");
    const expectedReserve = estimateJevDocumentReserveMicro({
      textBytesPerBatch: 0, pageCount: ON.maxPagesPerDocument,
    });
    expect(payload.reservedMicro).toBe(expectedReserve);
    expect(payload.operationKey).toBe(jevGateOperationKey("doc-1", INPUT_SHA256));
    expect(calls).toContain(
      `reserve:${jevGateOperationKey("doc-1", INPUT_SHA256)}:${expectedReserve}:250000`,
    );
    const context = verifyGateContext(OCR_SECRET, {
      timestamp: PREPARE_BODY.timestamp,
      requestId: PREPARE_BODY.requestId,
      inputSha256: INPUT_SHA256,
    }, payload.headers as Record<string, string>, NOW);
    expect(context).toMatchObject({
      mode: "shadow", maxPages: ON.maxPagesPerDocument, capReservationId: "res-1",
    });
  });

  it("ignores facts asserted by the CDR: absent DB facts stay champion", async () => {
    const { store, calls } = fakeStore(ON, null);
    const response = await handleJevGateDispatch(signedRequest({
      ...PREPARE_BODY,
      consentGranted: true,
      externalTransferAllowed: true,
      sensitivity: "public",
      facts: FACTS,
    }), { env: ENV, store, now: () => NOW });
    expect(await response.json()).toEqual({
      kind: "champion", reasonCodes: ["ADMISSION_FACTS_ABSENT"],
    });
    expect(calls).toEqual(["readAdmissionFacts"]);
  });

  it("stays champion when the gate config is off, without reserving", async () => {
    const { store, calls } = fakeStore(JEV_GATE_OFF, FACTS);
    const response = await handleJevGateDispatch(signedRequest(PREPARE_BODY), {
      env: ENV, store, now: () => NOW,
    });
    const payload = await response.json() as { kind: string; reasonCodes: string[] };
    expect(payload.kind).toBe("champion");
    expect(payload.reasonCodes).toContain("PAGE_CAP_ZERO");
    expect(calls.some((call) => call.startsWith("reserve:"))).toBe(false);
  });

  it("complete settles the full reserve when receipts are absent", async () => {
    const { store, calls } = fakeStore(ON, FACTS);
    const response = await handleJevGateDispatch(signedRequest({
      action: "complete",
      workspaceKey: WS,
      documentId: "doc-1",
      inputSha256: INPUT_SHA256,
      capReservationId: "res-1",
      reservedMicro: 1234,
    }), { env: ENV, store, now: () => NOW });
    const payload = await response.json() as Record<string, unknown>;
    expect(payload).toMatchObject({ ok: true, settledMicro: 1234, receiptsRefused: true });
    expect(calls).toEqual([`settle:${jevGateOperationKey("doc-1", INPUT_SHA256)}:1234`]);
  });

  it("release releases the same operationKey prepare reserved", async () => {
    const { store, calls } = fakeStore(ON, FACTS);
    const response = await handleJevGateDispatch(signedRequest({
      action: "release",
      workspaceKey: WS,
      documentId: "doc-1",
      inputSha256: INPUT_SHA256,
    }), { env: ENV, store, now: () => NOW });
    expect(await response.json()).toEqual({ ok: true, code: "RELEASED" });
    expect(calls).toEqual([`release:${jevGateOperationKey("doc-1", INPUT_SHA256)}`]);
  });
});
