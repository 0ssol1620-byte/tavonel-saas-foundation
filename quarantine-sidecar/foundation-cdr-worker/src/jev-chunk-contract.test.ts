import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256DigestHeader } from "./hmac";
import { dispatchJevShadowLeg, type OcrDispatchEnv } from "./ocr";
import { inspectPdf } from "./pdf-page-slicer";
import { buildFixturePdf, memorySource } from "./test-pdf-fixture";
// The REAL control plane, imported from this repo's source (relative path, no copy): both its parseJevChunk and the
// dispatch handler run on exactly the bytes this worker's leg puts on the wire.
import { handleJevGateDispatch } from "../../../nextjs/lib/jev-gate-dispatch-handler";
import {
  jevChunkSetComplete, parseJevChunk,
  type AdmissionFacts, type JevChunkRow, type JevGateConfig, type JevGateStore, type WorkerGateReceipt,
} from "../../../nextjs/lib/jev-gate-control-plane";

/*
 * Contract test (cand-053, 2026-12-15). The first real chunked run failed with CHUNK_INVALID because the worker sent
 * chunk.parentSha256 / chunk.chunkSha256 as "sha256:<hex>" and the control plane's parseJevChunk accepts only bare 64-char
 * hex; the two sides' tests each pinned their own idea of the shape. This test binds them: the worker's real leg is run over
 * a 3-chunk plan and every gate call it makes goes into the real handleJevGateDispatch (real HMAC check, real identity and
 * chunk validation, real receipt normaliser, real chunk-set rules) backed by an in-memory store. Nothing is mocked on the
 * control-plane side except the database.
 */

const KIB = 1024;
const READER_URL = "https://tavonel-foundation-ocr.example/v1/ocr";
const GATE_URL = "https://foundation.example/api/internal/jev-gate/dispatch";
const KEY = "immutable/pilot-jevtest1/pilot-jevtest1/doc_contract/abcdabcdabcdabcdabcdabcdabcdabcd/sanitized.pdf";
const GATE_SECRET = "g".repeat(40);
const OCR_SECRET = "o".repeat(40);
const CONFIG: JevGateConfig = { mode: "shadow", dailyCapMicro: 10_000_000, maxPagesPerDocument: 200, allowlisted: true, capMicroOverride: null };
const FACTS: AdmissionFacts = { consentGranted: true, externalTransferAllowed: true, sensitivity: "public" };
const hex = (ch: string) => ch.repeat(64);

type Row = { operation_key: string; page_index0: number; render_profile: Record<string, unknown> | null; document_id: string };

function memoryStore() {
  const rows: Row[] = [];
  const settled: Array<{ op: string; micro: number }> = [];
  let reservations = 0;
  let lastReservation = "";
  const store: JevGateStore = {
    async readConfig() { return CONFIG; },
    async readAdmissionFacts() { return FACTS; },
    async reserve(input) {
      reservations += 1;
      lastReservation = `res-${reservations}`;
      return { ok: true, code: "RESERVED", reservationId: lastReservation, reservedMicro: input.amountMicro };
    },
    async settle(input) { settled.push({ op: input.operationKey, micro: input.settledMicro }); return { ok: true, code: "SETTLED" }; },
    async release() { return { ok: true, code: "RELEASED" }; },
    async recordReceipts(input) {
      let added = 0;
      for (const row of input) {
        if (rows.some((r) => r.operation_key === row.operation_key && r.page_index0 === row.page_index0)) continue;
        rows.push({ operation_key: row.operation_key, page_index0: row.page_index0, render_profile: row.render_profile, document_id: row.document_id });
        added += 1;
      }
      return added;
    },
    async readChunkRows(_ws, documentId): Promise<JevChunkRow[] | null> {
      return rows.filter((r) => r.document_id === documentId).map((r) => ({ ...r }));
    },
  };
  return { store, rows, settled, reservation: () => lastReservation };
}

/** A receipt the reader would return for local page `pageIndex0` of a chunk (same shape the control plane's normaliser takes). */
function receiptFor(pageIndex0: number, capReservationId: string): WorkerGateReceipt {
  return {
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
    capReservationId,
    batchIndex: Math.floor(pageIndex0 / 8), batchInputTokens: 462, batchSpendMicroUsd: 6,
    batchLatencyMs: 120, providerRequestId: `prov-${Math.floor(pageIndex0 / 8)}`,
  } as WorkerGateReceipt;
}

describe("chunked Jev leg against the REAL control plane handler (contract)", () => {
  const pdf = buildFixturePdf({ imageBytes: Array.from({ length: 30 }, (_, page) => 6 * KIB + ((page * 7919) % 11) * KIB) });
  const limits = { maxPdfBytes: Math.floor(pdf.bytes.byteLength / 2), chunkBytes: Math.ceil(pdf.bytes.byteLength / 3) + 6 * KIB };

  async function run() {
    const mem = memoryStore();
    const completes: Array<Record<string, unknown>> = [];
    const answers: Array<{ status: number; body: Record<string, unknown> }> = [];
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === GATE_URL) {
        const body = JSON.parse(init?.body as string) as Record<string, unknown>;
        const response = await handleJevGateDispatch(
          new Request(GATE_URL, { method: "POST", headers: init?.headers as HeadersInit, body: init?.body as string }),
          { env: { FOUNDATION_JEV_GATE_HMAC: GATE_SECRET, TAVONEL_OCR_HMAC: OCR_SECRET }, store: mem.store },
        );
        const copy = response.clone();
        if (body.action === "complete") {
          completes.push(body);
          answers.push({ status: response.status, body: await copy.json() as Record<string, unknown> });
        }
        return response;
      }
      // The reader: one receipt per page of the chunk it was sent, bound to this chunk's digest and the reservation prepare made.
      const blob = (init?.body as FormData).get("source") as Blob;
      const pages = (await inspectPdf(memorySource(new Uint8Array(await blob.arrayBuffer())))).parentPageCount;
      return Response.json({
        schemaVersion: "tavonel.ocr_result.v2", status: "ok", text: "t", pageCount: pages, regions: [],
        inputSha256: await sha256DigestHeader(await blob.arrayBuffer()),
        gateReceipts: Array.from({ length: pages }, (_, local) => receiptFor(local, mem.reservation())),
      });
    }) as typeof fetch;
    const env = {
      FOUNDATION_QUARANTINE: {
        async get(key: string, options?: { range?: { offset: number; length: number } }) {
          if (key !== KEY) return null;
          const range = options?.range;
          const part = range ? pdf.bytes.slice(range.offset, range.offset + range.length) : pdf.bytes;
          let sent = false;
          return {
            size: pdf.bytes.byteLength,
            arrayBuffer: async () => part.slice().buffer as ArrayBuffer,
            body: new ReadableStream<Uint8Array>({ pull(c) { if (sent) { c.close(); return; } sent = true; c.enqueue(part); } }),
          };
        },
        async put() { return { etag: "x" }; },
      },
      FOUNDATION_R2_BUCKET: "tavonel-saas-foundation-quarantine",
      FOUNDATION_OCR_URL: READER_URL,
      TAVONEL_OCR_HMAC: OCR_SECRET,
      TAVONEL_OCR_PROVIDER: "mistral",
      MISTRAL_API_KEY: "SYNTHETIC-MISTRAL-KEY-not-a-secret",
      FOUNDATION_OCR_PAGE_RANGE_SIZE: "8",
      FOUNDATION_JEV_GATE_URL: GATE_URL,
      FOUNDATION_JEV_GATE_HMAC: GATE_SECRET,
      TAVONEL_JEV_CHUNKED: "1",
    } as unknown as OcrDispatchEnv;
    const outcome = await dispatchJevShadowLeg(env, KEY, 840_000, fetcher, undefined, undefined, async () => undefined, limits);
    return { outcome, mem, completes, answers };
  }

  it("every chunk's complete body passes the control plane's own parseJevChunk and handler: 3 chunks, 30 global pages, set complete", async () => {
    const { outcome, mem, completes, answers } = await run();
    assert.deepEqual(answers.map((a) => a.status), [200, 200, 200], JSON.stringify(answers));
    for (const answer of answers) {
      assert.equal(answer.body.chunkCode, null, JSON.stringify(answer.body));
      assert.equal(answer.body.receiptsRefused, false);
    }
    assert.equal(outcome, "completed");
    assert.equal(completes.length, 3);
    for (const body of completes) {
      const chunk = parseJevChunk(body.chunk);
      assert.notEqual(chunk, null, `parseJevChunk refused ${JSON.stringify(body.chunk)}`);
      // The handler's identity rule: inputSha256 keeps its prefix, the chunk's digest is the same value bare.
      assert.equal(body.inputSha256, `sha256:${chunk?.chunkSha256}`);
      assert.match(String(body.inputSha256), /^sha256:[a-f0-9]{64}$/u);
    }
    assert.equal(mem.settled.length, 3);
    assert.deepEqual(mem.rows.map((r) => r.page_index0).sort((a, b) => a - b), Array.from({ length: 30 }, (_, i) => i));
    assert.equal(new Set(mem.rows.map((r) => r.operation_key)).size, 3);
    assert.equal(jevChunkSetComplete(mem.rows), true);
    assert.equal(new Set(completes.map((b) => (b.chunk as { parentSha256: string }).parentSha256)).size, 1);
  });

  it("the old wire format (sha256:-prefixed chunk digests) is refused by the same control plane: this test would have failed the cand-053 run", async () => {
    const { completes } = await run();
    const good = completes[0].chunk as Record<string, unknown>;
    assert.notEqual(parseJevChunk(good), null);
    assert.equal(parseJevChunk({ ...good, chunkSha256: `sha256:${String(good.chunkSha256)}` }), null);
    assert.equal(parseJevChunk({ ...good, parentSha256: `sha256:${String(good.parentSha256)}` }), null);
  });
});
