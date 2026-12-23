import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  estimateJevDocumentReserveMicro,
  verifyGateContext,
  JEV_GATE_OFF,
  type AdmissionFacts,
  type JevGateConfig,
  createSupabaseJevGateStore,
  jevChunkRefusal,
  jevChunkSetComplete,
  parseJevChunk,
  type JevChunk,
  type JevChunkRow,
  type JevGateStore,
  type WorkerGateReceipt,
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

  it("refuses a bad signature without parsing the body", async () => {
    const { store, calls } = fakeStore(ON, FACTS);
    const parse = vi.spyOn(JSON, "parse");
    let response: Response;
    try {
      response = await handleJevGateDispatch(
        new Request("https://foundation.example/api/internal/jev-gate/dispatch", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [JEV_GATE_TIMESTAMP_HEADER]: NOW.toISOString(),
            [JEV_GATE_SIGNATURE_HEADER]: "wrong-signature",
          },
          body: JSON.stringify(PREPARE_BODY),
        }),
        { env: ENV, store, now: () => NOW },
      );
      expect(response.status).toBe(401);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
    expect(await response.json()).toEqual({ ok: false, code: "UNAUTHORIZED" });
    expect(calls).toEqual([]);
  });

  it("answers UNAUTHORIZED for a malformed body when the signature is wrong", async () => {
    const { store, calls } = fakeStore(ON, FACTS);
    const response = await handleJevGateDispatch(
      new Request("https://foundation.example/api/internal/jev-gate/dispatch", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [JEV_GATE_TIMESTAMP_HEADER]: NOW.toISOString(),
          [JEV_GATE_SIGNATURE_HEADER]: "wrong-signature",
        },
        body: "{not-json",
      }),
      { env: ENV, store, now: () => NOW },
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, code: "UNAUTHORIZED" });
    expect(calls).toEqual([]);
  });

  it("answers ACTION_INVALID for a validly signed body that is not JSON", async () => {
    const { store, calls } = fakeStore(ON, FACTS);
    const bodyText = "{not-json";
    const timestamp = NOW.toISOString();
    const bodyDigest = createHash("sha256").update(bodyText, "utf8").digest("hex");
    const signature = createHmac("sha256", GATE_SECRET)
      .update(`jev-gate.${timestamp}.${bodyDigest}`, "utf8")
      .digest("base64")
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
    const response = await handleJevGateDispatch(
      new Request("https://foundation.example/api/internal/jev-gate/dispatch", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [JEV_GATE_TIMESTAMP_HEADER]: timestamp,
          [JEV_GATE_SIGNATURE_HEADER]: signature,
        },
        body: bodyText,
      }),
      { env: ENV, store, now: () => NOW },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, code: "ACTION_INVALID" });
    expect(calls).toEqual([]);
  });

  it("stays champion for an unconfigured secret even when the body is not JSON", async () => {
    const { store, calls } = fakeStore(ON, FACTS);
    const response = await handleJevGateDispatch(
      new Request("https://foundation.example/api/internal/jev-gate/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not-json",
      }),
      { env: {}, store, now: () => NOW },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: "champion", reasonCodes: ["GATE_UNCONFIGURED"] });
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

/* Split transmission (cand-053): page-range chunk receipts. */
const PARENT = "9".repeat(64);
const DOC = "doc-big";
const hex = (ch: string) => ch.repeat(64);

type Row = {
  operation_key: string; page_index0: number;
  render_profile: Record<string, unknown> | null; document_id: string;
};

/** In-memory ledger + receipt table honouring unique(operation_key, page_index0). */
function memoryStore(withRead = true) {
  const rows: Row[] = [];
  const reserved: string[] = [];
  const settled: Array<{ op: string; micro: number }> = [];
  const store: JevGateStore = {
    async readConfig() { return ON; },
    async readAdmissionFacts() { return FACTS; },
    async reserve(input) {
      reserved.push(input.operationKey);
      return { ok: true, code: "RESERVED", reservationId: "res-1", reservedMicro: input.amountMicro };
    },
    async settle(input) {
      settled.push({ op: input.operationKey, micro: input.settledMicro });
      return { ok: true, code: "SETTLED" };
    },
    async release() { return { ok: true, code: "RELEASED" }; },
    async recordReceipts(input) {
      let added = 0;
      for (const row of input) {
        if (rows.some((r) => r.operation_key === row.operation_key && r.page_index0 === row.page_index0)) continue;
        rows.push({
          operation_key: row.operation_key, page_index0: row.page_index0,
          render_profile: row.render_profile, document_id: row.document_id,
        });
        added += 1;
      }
      return added;
    },
  };
  if (withRead) {
    store.readChunkRows = async (_ws, documentId) =>
      rows.filter((r) => r.document_id === documentId).map((r) => ({ ...r }));
  }
  return { store, rows, reserved, settled };
}

function receipts(count: number, local: number[] = Array.from({ length: count }, (_, i) => i)): WorkerGateReceipt[] {
  return local.map((pageIndex0, i) => ({
    schemaVersion: "tavonel.jev_gate_receipt.v1",
    pageIndex0, pageNumber1: pageIndex0 + 1, mode: "shadow", profile: "CORE-8",
    authority: "R1_SHADOW", calibration: "UNCALIBRATED", state: "SCORED",
    verdict: "V_CLEAN", marginState: "SURE", top1: 0.91, margin: 0.82,
    probabilities: { V_CLEAN: 0.91, V_TABLE_DENSE: 0.09 },
    answers: {
      native_insufficient: { pYes: 0.03 },
      visual_category: { choice: "V_CLEAN", probabilities: { V_CLEAN: 0.91 } },
    },
    championRoute: "native", recommendedRoute: "native", executedRoute: "native",
    divergence: false, reasonCodes: ["GATE_SCORED", "GATE_SURE", "W36_NATIVE_TEXT_LAYER", "W36_V_CLEAN"],
    modelId: "sionic-ai/jev-omni", servedModelId: "sionic-ai/jev-omni",
    promptSha256: hex("a"), legacyCalibratedPromptSha256: hex("b"),
    configSha256: hex("c"), renderSpec: "page_png_144dpi_v1", imageSha256: hex("d"),
    capReservationId: "res-1",
    batchIndex: Math.floor(i / 8), batchInputTokens: 462, batchSpendMicroUsd: 6,
    batchLatencyMs: 120, providerRequestId: `prov-${Math.floor(i / 8)}`,
  }));
}

function chunkOf(index: number, offset: number, over: Partial<JevChunk> = {}): JevChunk {
  return {
    index, count: 3, pageOffset: offset, parentSha256: PARENT,
    chunkSha256: hex(String(index + 1)), parentPageCount: 87, ...over,
  };
}

async function complete(
  store: JevGateStore,
  chunk: JevChunk | undefined,
  list: WorkerGateReceipt[],
  inputSha = chunk?.chunkSha256 ?? hex("1"),
) {
  const response = await handleJevGateDispatch(signedRequest({
    action: "complete", workspaceKey: WS, documentId: DOC,
    inputSha256: `sha256:${inputSha}`, capReservationId: "res-1", reservedMicro: 5000,
    gateReceipts: list, ...(chunk ? { chunk } : {}),
  }), { env: ENV, store, now: () => NOW });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

const opKey = (chunk: JevChunk) => jevGateOperationKey(DOC, `sha256:${chunk.chunkSha256}`);

describe("parseJevChunk (contract)", () => {
  it("accepts the contract shape and refuses everything else", () => {
    const ok = chunkOf(0, 0);
    expect(parseJevChunk(ok)).toEqual(ok);
    for (const bad of [
      { ...ok, count: 1 }, { ...ok, index: 3 }, { ...ok, index: -1 },
      { ...ok, pageOffset: -1 }, { ...ok, pageOffset: 87 }, { ...ok, parentPageCount: 0 },
      { ...ok, parentPageCount: 2 }, { ...ok, parentPageCount: 100_000 },
      { ...ok, parentSha256: "z".repeat(64) }, { ...ok, chunkSha256: hex("A") },
      { ...ok, index: 1.5 }, { ...ok, extra: 1 }, null, "x", [],
    ]) {
      expect(parseJevChunk(bad)).toBeNull();
    }
    const { chunkSha256: _dropped, ...missing } = ok;
    expect(parseJevChunk(missing)).toBeNull();
  });
});

describe("split transmission: complete with chunk", () => {
  it("accepts 3 chunks of 29 pages as global pages 0..86 exactly once, each settled", async () => {
    const mem = memoryStore();
    const chunks = [chunkOf(0, 0), chunkOf(1, 29), chunkOf(2, 58)];
    for (const chunk of chunks) {
      const res = await complete(mem.store, chunk, receipts(29));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, chunkCode: null, receiptsRecorded: 29, receiptsRefused: false });
    }
    expect(mem.rows.map((r) => r.page_index0).sort((a, b) => a - b))
      .toEqual(Array.from({ length: 87 }, (_, i) => i));
    expect(new Set(mem.rows.map((r) => r.operation_key)).size).toBe(3);
    expect(mem.rows.every((r) => (r.render_profile as { chunk: JevChunk }).chunk.parentSha256 === PARENT)).toBe(true);
    expect(mem.rows.find((r) => r.page_index0 === 30)!.render_profile).toEqual({ chunk: chunks[1] });
    expect(mem.settled).toHaveLength(3);
    expect(jevChunkSetComplete(mem.rows)).toBe(true);
  });

  it("three chunk prepares of one document reserve independently, then settle independently", async () => {
    const mem = memoryStore();
    for (const chunk of [chunkOf(0, 0), chunkOf(1, 29), chunkOf(2, 58)]) {
      const response = await handleJevGateDispatch(signedRequest({
        action: "prepare", workspaceKey: WS, documentId: DOC,
        inputSha256: `sha256:${chunk.chunkSha256}`,
        timestamp: NOW.toISOString(), requestId: `req-chunk-${chunk.index}-aaaaaaaa`,
      }), { env: ENV, store: mem.store, now: () => NOW });
      expect(await response.json()).toMatchObject({ kind: "gate", operationKey: opKey(chunk) });
      await complete(mem.store, chunk, receipts(29));
    }
    expect(new Set(mem.reserved).size).toBe(3);
    expect(mem.settled.map((s) => s.op)).toEqual(mem.reserved);
    expect(mem.settled.every((s) => s.micro === 24)).toBe(true); // 4 batches x 6 micro
  });

  it("a re-delivered chunk is a replay: no duplicate rows", async () => {
    const mem = memoryStore();
    const chunk = chunkOf(0, 0);
    await complete(mem.store, chunk, receipts(29));
    const again = await complete(mem.store, chunk, receipts(29));
    expect(again.status).toBe(200);
    expect(again.body.receiptsRecorded).toBe(0);
    expect(mem.rows).toHaveLength(29);
  });

  it("a chunk set is incomplete until every chunk is in, contiguous, and sums to the parent", async () => {
    const mem = memoryStore();
    await complete(mem.store, chunkOf(0, 0), receipts(29));
    await complete(mem.store, chunkOf(1, 29), receipts(29));
    expect(jevChunkSetComplete(mem.rows)).toBe(false); // 2 of 3
    expect(jevChunkSetComplete([])).toBe(false);
    // Gap: chunk 1 starts at 30, so global page 29 is never covered.
    const gap = memoryStore();
    await complete(gap.store, chunkOf(0, 0), receipts(29));
    await complete(gap.store, chunkOf(1, 30), receipts(29));
    await complete(gap.store, chunkOf(2, 59), receipts(28));
    expect(gap.rows).toHaveLength(86);
    expect(jevChunkSetComplete(gap.rows)).toBe(false);
    // A legacy (chunk-less) row in the set makes it incomplete too.
    expect(jevChunkSetComplete([
      ...mem.rows, { operation_key: "legacy", page_index0: 0, render_profile: null },
    ])).toBe(false);
  });

  const refuse = (name: string, code: string, status: number,
    run: (mem: ReturnType<typeof memoryStore>) => Promise<{ status: number; body: Record<string, unknown> }>) => {
    it(`refuses ${name} with ${code} and stores nothing`, async () => {
      const mem = memoryStore();
      await complete(mem.store, chunkOf(0, 0), receipts(29));
      const before = mem.rows.length;
      const settledBefore = mem.settled.length;
      const res = await run(mem);
      expect(res.status).toBe(status);
      expect(res.body).toMatchObject({ ok: false, code, chunkCode: code });
      expect(mem.rows).toHaveLength(before);
      // The reader was billed: the full reserve settles (400 and 422 alike), never an estimate down.
      expect(res.body).toMatchObject({ receiptsRefused: true, settledMicro: 5000, receiptsRecorded: 0 });
      expect(mem.settled).toHaveLength(settledBefore + 1);
      expect(mem.settled.at(-1)!.micro).toBe(5000);
    });
  };
  refuse("a page-range overlap", "CHUNK_RANGE_OVERLAP", 422,
    (mem) => complete(mem.store, chunkOf(1, 20), receipts(29)));
  refuse("a parentSha256 that differs from the stored set", "CHUNK_PARENT_MISMATCH", 422,
    (mem) => complete(mem.store, chunkOf(1, 29, { parentSha256: hex("8") }), receipts(29)));
  refuse("a different count or parentPageCount", "CHUNK_SET_MISMATCH", 422,
    (mem) => complete(mem.store, chunkOf(1, 29, { parentPageCount: 90 }), receipts(29)));
  refuse("a duplicate chunk index", "CHUNK_DUPLICATE_INDEX", 422,
    (mem) => complete(mem.store, chunkOf(0, 29, { chunkSha256: hex("5") }), receipts(29)));
  refuse("a local page at or past the chunk page count", "CHUNK_LOCAL_PAGE_OUT_OF_RANGE", 422,
    (mem) => complete(mem.store, chunkOf(1, 29),
      receipts(29, [...Array.from({ length: 28 }, (_, i) => i), 40])));
  refuse("pageOffset + pages beyond the parent page count", "CHUNK_PAGES_EXCEED_PARENT", 422,
    (mem) => complete(mem.store, chunkOf(2, 60), receipts(29)));
  refuse("a chunkSha256 that is not this request's inputSha256", "CHUNK_SHA_MISMATCH", 400,
    (mem) => complete(mem.store, chunkOf(1, 29), receipts(29), hex("7")));
  refuse("count < 2", "CHUNK_INVALID", 400,
    (mem) => complete(mem.store, chunkOf(1, 29, { count: 1 }), receipts(29)));
  refuse("index >= count", "CHUNK_INVALID", 400,
    (mem) => complete(mem.store, chunkOf(1, 29, { index: 3 }), receipts(29)));
  refuse("a chunk that is not an object", "CHUNK_INVALID", 400,
    (mem) => complete(mem.store, "nope" as unknown as JevChunk, receipts(29)));

  it("refuses a replay whose chunk metadata changed, and a global page already held by an unchunked row", async () => {
    const mem = memoryStore();
    await complete(mem.store, chunkOf(0, 0), receipts(29));
    const moved = await complete(mem.store, chunkOf(0, 5), receipts(29));
    expect(moved.body).toMatchObject({ ok: false, code: "CHUNK_REPLAY_MISMATCH" });
    mem.rows.push({ operation_key: "legacy-op", page_index0: 40, render_profile: null, document_id: DOC });
    const clash = await complete(mem.store, chunkOf(1, 29), receipts(29));
    expect(clash.body).toMatchObject({ ok: false, code: "CHUNK_DUPLICATE_GLOBAL_PAGE" });
    expect(mem.rows).toHaveLength(30);
  });

  it("a transient chunk-store failure is a retryable 503: nothing stored, nothing settled, retry succeeds", async () => {
    const mem = memoryStore();
    const read = mem.store.readChunkRows!;
    let down = true;
    mem.store.readChunkRows = async (ws, doc) => (down ? null : read(ws, doc));
    const chunk = chunkOf(0, 0);
    const first = await complete(mem.store, chunk, receipts(29));
    expect(first.status).toBe(503);
    expect(first.body).toMatchObject({ ok: false, code: "CHUNK_STORE_UNAVAILABLE", chunkCode: "CHUNK_STORE_UNAVAILABLE", settled: false });
    expect(mem.rows).toHaveLength(0);
    expect(mem.settled).toHaveLength(0);
    down = false;
    const retry = await complete(mem.store, chunk, receipts(29));
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ ok: true, chunkCode: null, receiptsRecorded: 29 });
    expect(mem.rows).toHaveLength(29);
    expect(mem.settled).toEqual([{ op: opKey(chunk), micro: 24 }]);
    // A store with no readChunkRows at all is the same retryable refusal, never a silent accept.
    const blind = memoryStore(false);
    expect((await complete(blind.store, chunkOf(0, 0), receipts(29))).status).toBe(503);
    expect(blind.rows).toHaveLength(0);
    expect(blind.settled).toHaveLength(0);
  });

  it("an explicit chunk:null is ignored exactly like an absent chunk (legacy path)", async () => {
    const mem = memoryStore();
    const response = await handleJevGateDispatch(signedRequest({
      action: "complete", workspaceKey: WS, documentId: DOC,
      inputSha256: `sha256:${hex("1")}`, capReservationId: "res-1", reservedMicro: 5000,
      gateReceipts: receipts(3), chunk: null,
    }), { env: ENV, store: mem.store, now: () => NOW });
    const body = await response.json() as Record<string, unknown>;
    expect(response.status).toBe(200);
    expect(body).not.toHaveProperty("chunkCode");
    expect(mem.rows.map((r) => r.page_index0)).toEqual([0, 1, 2]);
  });

  it("legacy complete without chunk is unchanged: local pages, null render_profile, no chunkCode", async () => {
    const mem = memoryStore();
    const res = await complete(mem.store, undefined, receipts(3));
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("chunkCode");
    expect(mem.rows.map((r) => r.page_index0)).toEqual([0, 1, 2]);
    expect(mem.rows.every((r) => r.render_profile === null)).toBe(true);
  });
});

describe("jevChunkRefusal (unit)", () => {
  it("passes a first chunk and ignores its own replay rows", () => {
    const chunk = chunkOf(0, 0);
    const rows: JevChunkRow[] = [];
    expect(jevChunkRefusal(chunk, receipts(29), "op-0", rows)).toBeNull();
    const own: JevChunkRow[] = [{ operation_key: "op-0", page_index0: 3, render_profile: { chunk } }];
    expect(jevChunkRefusal(chunk, receipts(29), "op-0", own)).toBeNull();
  });
});

describe("createSupabaseJevGateStore.readChunkRows (paging)", () => {
  const STORE_ENV = { NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.test", SUPABASE_SERVICE_ROLE_KEY: "k".repeat(40) };
  const dbRows = (n: number) => Array.from({ length: n }, (_, i) => ({
    operation_key: "op", page_index0: i, render_profile: null,
  }));
  async function readWith(responses: Array<unknown>) {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      urls.push(url);
      const next = responses.shift();
      return typeof next === "number"
        ? new Response("x", { status: next })
        : new Response(JSON.stringify(next), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      return { rows: await createSupabaseJevGateStore(STORE_ENV).readChunkRows!(WS, DOC), urls };
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it("reads past the 1000-row PostgREST page, and exactly 1000 rows ends on an empty page", async () => {
    const big = await readWith([dbRows(1000), dbRows(200)]);
    expect(big.rows).toHaveLength(1200);
    expect(big.urls).toHaveLength(2);
    expect(big.urls[1]).toContain("offset=1000");
    const exact = await readWith([dbRows(1000), []]);
    expect(exact.rows).toHaveLength(1000);
    expect(exact.urls).toHaveLength(2);
  });

  it("returns null (retryable) on an HTTP error, a malformed row, or a runaway row count", async () => {
    expect((await readWith([503])).rows).toBeNull();
    expect((await readWith([[{ operation_key: "op", page_index0: "0", render_profile: null }]])).rows).toBeNull();
    expect((await readWith([dbRows(1000), 500])).rows).toBeNull();
    const runaway = await readWith(Array.from({ length: 200 }, () => dbRows(1000)));
    expect(runaway.rows).toBeNull();
  });
});

describe("J03 flag on the dispatch endpoint", () => {
  const contextOf = async (env: Record<string, string>) => {
    const { store } = fakeStore(ON, FACTS);
    const response = await handleJevGateDispatch(signedRequest(PREPARE_BODY), { env, store, now: () => NOW });
    const body = await response.json() as { headers: Record<string, string>; reservedMicro: number };
    const context = JSON.parse(Buffer.from(body.headers["x-tavonel-ocr-gate-context"], "base64url").toString("utf8")) as Record<string, unknown>;
    return { context, reservedMicro: body.reservedMicro };
  };

  it("emits no new key and reserves as before unless the env var is exactly true", async () => {
    const base = await contextOf(ENV);
    expect(Object.keys(base.context)).toEqual(["mode", "profile", "maxPages", "capReservationId", "expiresAt"]);
    expect(await contextOf({ ...ENV, TAVONEL_JEV_POSTOCR_CONTEXT_ENABLED: "1" })).toEqual(base);
    const on = await contextOf({ ...ENV, TAVONEL_JEV_POSTOCR_CONTEXT_ENABLED: "true" });
    expect(on.context).toMatchObject({ private: false, sensitive: false, postocrMaxCalls: 68 });
    expect(on.reservedMicro - base.reservedMicro).toBe(2_264_692);
  });
});

describe("J01/J04 worker contract on the dispatch endpoint", () => {
  const contextOf = async (env: Record<string, string>) => {
    const { store } = fakeStore(ON, FACTS);
    store.readInjectionClearance = async () => true;
    const response = await handleJevGateDispatch(signedRequest(PREPARE_BODY), { env, store, now: () => NOW });
    const body = await response.json() as { headers: Record<string, string> };
    return JSON.parse(Buffer.from(body.headers["x-tavonel-ocr-gate-context"], "base64url").toString("utf8")) as Record<string, unknown>;
  };
  const GATEWAY = { ...ENV, TAVONEL_JEV_GATEWAY_SUMMARY_ENABLED: "true" };

  it("emits the J01/J04 keys only for contract 2 with the gateway on", async () => {
    const five = ["mode", "profile", "maxPages", "capReservationId", "expiresAt"];
    for (const env of [ENV, GATEWAY, { ...ENV, TAVONEL_JEV_GATE_WORKER_CONTRACT: "2" },
      { ...GATEWAY, TAVONEL_JEV_GATE_WORKER_CONTRACT: "true" }]) {
      expect(Object.keys(await contextOf(env))).toEqual(five);
    }
    expect(await contextOf({ ...GATEWAY, TAVONEL_JEV_GATE_WORKER_CONTRACT: "2" }))
      .toMatchObject({ injectionSuspect: false, docstructMaxCalls: 25, pagedupMaxCalls: 2 });
  });
});
