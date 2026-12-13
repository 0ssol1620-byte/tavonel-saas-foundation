import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256DigestHeader } from "./hmac";
import { dispatchOcrAfterSanitize, type OcrDispatchEnv } from "./ocr";

/*
 * Jev gate dispatch wiring (K2): single whole-document dispatch only.
 * Unconfigured/refused/failed prepare = champion (no gate headers, reader
 * request as today); admitted = gate headers merged, complete with the
 * payload gateReceipts; no-reach = release. Ranges and Mistral never call
 * the gate and never receive gate headers.
 */

const READER_URL = "https://tavonel-foundation-ocr.example/v1/ocr";
const GATE_URL = "https://foundation.example/api/internal/jev-gate/dispatch";
const IMMUTABLE = "immutable/pilot-jevtest1/pilot-jevtest1/doc_1/abcdabcdabcdabcdabcdabcdabcdabcd/sanitized.pdf";
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4 sanitized-fixture");
const OCR_HMAC = "o".repeat(40);
const GATE_HMAC = "g".repeat(40);
const GATE_HEADERS = {
  "x-tavonel-ocr-gate-context": "Y29udGV4dA",
  "x-tavonel-ocr-gate-signature": "c2lnbmF0dXJl",
};

class FakeR2 {
  readonly objects = new Map<string, Uint8Array>();
  constructor() {
    this.objects.set(IMMUTABLE, PDF_BYTES);
  }
  async get(key: string) {
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    return { size: bytes.byteLength, arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer };
  }
  async put(key: string, value: ArrayBuffer | Uint8Array) {
    this.objects.set(key, value instanceof Uint8Array ? value : new Uint8Array(value));
    return { etag: "new" };
  }
}

function envFor(overrides: Partial<OcrDispatchEnv> = {}): OcrDispatchEnv {
  return {
    FOUNDATION_QUARANTINE: new FakeR2() as unknown as OcrDispatchEnv["FOUNDATION_QUARANTINE"],
    FOUNDATION_R2_BUCKET: "tavonel-saas-foundation-quarantine",
    FOUNDATION_OCR_URL: READER_URL,
    TAVONEL_OCR_HMAC: OCR_HMAC,
    ...overrides,
  };
}

const GATE_ENV: Partial<OcrDispatchEnv> = {
  FOUNDATION_JEV_GATE_URL: GATE_URL,
  FOUNDATION_JEV_GATE_HMAC: GATE_HMAC,
};

async function ocrPayload(extra: Record<string, unknown> = {}) {
  const inputSha256 = await sha256DigestHeader(PDF_BYTES);
  return {
    schemaVersion: "tavonel.ocr_result.v2",
    status: "ok",
    text: "TAVONEL OCR",
    pageCount: 1,
    inputSha256,
    regions: [{
      regionId: "native-p0001",
      pageIndex0: 0,
      pageNumber1: 1,
      order: 0,
      blockType: "paragraph",
      text: "TAVONEL OCR",
      bbox1000: [100, 100, 900, 200],
      confidence: 1,
      authority: "informal",
    }],
    ...extra,
  };
}

type Call = { url: string; headers: Headers; body: Record<string, unknown> | null };

function router(handlers: {
  gate?: (body: Record<string, unknown>) => Response | Promise<Response>;
  reader?: (call: Call) => Response | Promise<Response>;
}) {
  const calls: Call[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const call: Call = {
      url: href,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null,
    };
    calls.push(call);
    if (href === GATE_URL) {
      if (!handlers.gate) throw new Error("gate must not be called");
      return handlers.gate(call.body as Record<string, unknown>);
    }
    if (handlers.reader) return handlers.reader(call);
    return Response.json(await ocrPayload());
  }) as typeof fetch;
  return { calls, fetcher };
}

const gateCalls = (calls: Call[]) => calls.filter((call) => call.url === GATE_URL);
const readerCalls = (calls: Call[]) => calls.filter((call) => call.url === READER_URL);

describe("Jev gate dispatch wiring", () => {
  it("unconfigured env: no gate call, reader headers champion", async () => {
    const { calls, fetcher } = router({});
    const result = await dispatchOcrAfterSanitize(envFor(), IMMUTABLE, fetcher);
    assert.equal(result.status, "written");
    assert.equal(gateCalls(calls).length, 0);
    const [reader] = readerCalls(calls);
    assert.equal(reader.headers.get("x-tavonel-ocr-gate-context"), null);
    assert.equal(reader.headers.get("x-tavonel-ocr-gate-signature"), null);
  });

  it("refused prepare: champion dispatch, no complete or release", async () => {
    const { calls, fetcher } = router({
      gate: () => Response.json({ kind: "champion", reasonCodes: ["GATE_MODE_OFF"] }),
    });
    const result = await dispatchOcrAfterSanitize(envFor(GATE_ENV), IMMUTABLE, fetcher);
    assert.equal(result.status, "written");
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare"]);
    const [reader] = readerCalls(calls);
    assert.equal(reader.headers.get("x-tavonel-ocr-gate-context"), null);
  });

  it("prepare failure: champion dispatch proceeds", async () => {
    const { calls, fetcher } = router({
      gate: () => { throw new Error("foundation unreachable"); },
    });
    const result = await dispatchOcrAfterSanitize(envFor(GATE_ENV), IMMUTABLE, fetcher);
    assert.equal(result.status, "written");
    const [reader] = readerCalls(calls);
    assert.equal(reader.headers.get("x-tavonel-ocr-gate-context"), null);
  });

  it("admitted: gate headers merged, prepare asserts no facts, complete carries receipts", async () => {
    const receipts = [{ schemaVersion: "tavonel.jev_gate_receipt.v1", pageIndex0: 0 }];
    const { calls, fetcher } = router({
      gate: (body) => body.action === "prepare"
        ? Response.json({
          kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242,
        })
        : Response.json({ ok: true, code: "SETTLED" }),
      reader: async () => Response.json(await ocrPayload({ gateReceipts: receipts })),
    });
    const result = await dispatchOcrAfterSanitize(envFor(GATE_ENV), IMMUTABLE, fetcher);
    assert.equal(result.status, "written");
    const [prepare, complete] = gateCalls(calls);
    assert.equal(prepare.body?.action, "prepare");
    assert.equal(prepare.body?.workspaceKey, "pilot-jevtest1");
    assert.equal(prepare.body?.documentId, "doc_1");
    for (const fact of ["consentGranted", "externalTransferAllowed", "sensitivity", "facts"]) {
      assert.equal(Object.hasOwn(prepare.body as object, fact), false, fact);
    }
    assert.ok(prepare.headers.get("x-tavonel-jev-gate-signature"));
    const [reader] = readerCalls(calls);
    assert.equal(reader.headers.get("x-tavonel-ocr-gate-context"), GATE_HEADERS["x-tavonel-ocr-gate-context"]);
    assert.equal(reader.headers.get("x-tavonel-ocr-gate-signature"), GATE_HEADERS["x-tavonel-ocr-gate-signature"]);
    // The gate context binds the reader request identity prepare was given.
    assert.equal(reader.headers.get("x-tavonel-ocr-request-id"), prepare.body?.requestId);
    assert.equal(reader.headers.get("x-tavonel-ocr-timestamp"), prepare.body?.timestamp);
    assert.equal(complete.body?.action, "complete");
    assert.equal(complete.body?.capReservationId, "res-1");
    assert.equal(complete.body?.reservedMicro, 4242);
    assert.deepEqual(complete.body?.gateReceipts, receipts);
  });

  it("reader unreachable after admission: release, no complete", async () => {
    const { calls, fetcher } = router({
      gate: (body) => body.action === "prepare"
        ? Response.json({
          kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242,
        })
        : Response.json({ ok: true, code: "RELEASED" }),
      reader: () => { throw new Error("socket closed"); },
    });
    const result = await dispatchOcrAfterSanitize(envFor(GATE_ENV), IMMUTABLE, fetcher);
    assert.equal(result.status, "failed");
    assert.equal(result.reasonCode, "OCR_TIMEOUT_OR_NETWORK");
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "release"]);
  });

  it("ranges path: gate never called even when configured", async () => {
    const { calls, fetcher } = router({
      reader: () => new Response("unavailable", { status: 503 }),
    });
    const result = await dispatchOcrAfterSanitize(
      envFor({ ...GATE_ENV, FOUNDATION_OCR_PAGE_RANGE_SIZE: "8" }), IMMUTABLE, fetcher);
    assert.equal(result.status, "failed");
    assert.equal(gateCalls(calls).length, 0);
    for (const reader of readerCalls(calls)) {
      assert.equal(reader.headers.get("x-tavonel-ocr-gate-context"), null);
    }
  });

  it("Mistral provider: gate never called, headers never leak to Mistral", async () => {
    const page = {
      index: 0,
      markdown: "# Quarterly Operations Review - Page 1\n\n1.1 SYNTHETIC line",
      images: [],
      tables: [],
      hyperlinks: [],
      header: null,
      footer: null,
      dimensions: { dpi: 87, width: 719, height: 1018 },
      confidence_scores: {
        word_confidence_scores: [],
        average_page_confidence_score: 0.8812,
        minimum_page_confidence_score: 0.3098,
      },
      blocks: [{
        type: "title", top_left_x: 49, top_left_y: 53, bottom_right_x: 610, bottom_right_y: 90,
        confidence_scores: { average_content_confidence_score: 0.9711472118390532 },
        content: "# Quarterly Operations Review - Page 1",
      }, {
        type: "list", top_left_x: 49, top_left_y: 115, bottom_right_x: 718, bottom_right_y: 591,
        confidence_scores: { average_content_confidence_score: 0.9998294331601087 },
        content: "1.1 SYNTHETIC line on page 1",
      }],
    };
    const seen: Array<{ url: string; headers: Headers }> = [];
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      seen.push({ url: href, headers: new Headers(init?.headers) });
      if (href === GATE_URL) throw new Error("gate must not be called for Mistral");
      if (href.endsWith("/files") && init?.method === "POST") {
        return Response.json({ id: "synthetic-file-1", purpose: "ocr", bytes: PDF_BYTES.byteLength });
      }
      if (href.includes("/files/") && init?.method === "DELETE") {
        return Response.json({ id: "synthetic-file-1", deleted: true });
      }
      if (href.endsWith("/ocr")) {
        return Response.json({
          pages: [page],
          model: "mistral-ocr-4",
          usage_info: { pages_processed: 1, doc_size_bytes: PDF_BYTES.byteLength },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const result = await dispatchOcrAfterSanitize(envFor({
      ...GATE_ENV,
      FOUNDATION_OCR_URL: "",
      TAVONEL_OCR_PROVIDER: "mistral",
      MISTRAL_API_KEY: "SYNTHETIC-MISTRAL-KEY-not-a-secret",
    }), IMMUTABLE, fetcher);
    assert.equal(result.status, "written");
    assert.ok(seen.length > 0);
    for (const call of seen) {
      assert.equal(call.headers.get("x-tavonel-ocr-gate-context"), null, call.url);
      assert.equal(call.headers.get("x-tavonel-ocr-gate-signature"), null, call.url);
    }
  });
});
