import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256DigestHeader } from "./hmac";
import {
  CONSUMER_WALL_MS, JEV_SHADOW_MAX_PDF_BYTES, JEV_SHADOW_MAX_RESPONSE_BYTES, JEV_SHADOW_MAX_TIMEOUT_MS, JEV_SHADOW_MIN_TIMEOUT_MS, JEV_SHADOW_WALL_MARGIN_MS,
  JEV_SHADOW_RETRY_DELAY_MS, JEV_SHADOW_RETRY_MAX_ELAPSED_MS, OCR_REQUEST_TIMEOUT_MS, dispatchJevShadowLeg, dispatchOcrAfterSanitize, jevShadowLegTimeoutMs,
  type OcrDispatchEnv,
} from "./ocr";
import { segmentImmutableKey } from "./keys";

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
  /** Every read, so "zero R2 reads" is something a test can assert. */
  gets = 0;
  constructor() {
    this.objects.set(IMMUTABLE, PDF_BYTES);
  }
  async get(key: string) {
    this.gets += 1;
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

type Call = { url: string; headers: Headers; body: Record<string, unknown> | null; signal: AbortSignal | null; source: Blob | null };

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
      signal: init?.signal ?? null,
      source: init?.body instanceof FormData && init.body.get("source") instanceof Blob ? init.body.get("source") as Blob : null,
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
    // This dispatch keeps the reader's answer, so foundation may sign an "active" context.
    assert.equal(prepare.body?.applyRouting, true);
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

  for (const [name, extra] of [
    ["gatePartial", { gatePartial: true }],
    ["gateSkippedPages", { gateSkippedPages: [2] }],
    ["both", { gatePartial: true, gateSkippedPages: [2] }],
    // A signed gate request over the conflict bound is answered, not refused, and marked this way (reader app.py ocr_result_body).
    ["conflicts over the gate bound", { gatePartial: true, gateConflictsOverBound: { count: 300, bound: 256 } }],
  ] as const) {
    it(`admitted, partial answer (${name}): failed OCR_RESPONSE_INVALID, nothing written, gate settled`, async () => {
      const env = envFor(GATE_ENV);
      const before = [...(env.FOUNDATION_QUARANTINE as unknown as FakeR2).objects.keys()];
      const { calls, fetcher } = router({
        gate: (body) => body.action === "prepare"
          ? Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242 })
          : Response.json({ ok: true, code: "SETTLED" }),
        reader: async () => Response.json(await ocrPayload({ ...extra, gateReceipts: [{ pageIndex0: 0 }] })),
      });
      const result = await dispatchOcrAfterSanitize(env, IMMUTABLE, fetcher);
      assert.equal(result.status, "failed");
      assert.equal(result.reasonCode, "OCR_RESPONSE_INVALID");
      assert.deepEqual([...(env.FOUNDATION_QUARANTINE as unknown as FakeR2).objects.keys()], before);
      assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete"]);
    });
  }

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

  for (const status of [500, 503]) {
    it(`complete fails (unacknowledged HTTP ${status}): release once, result still written`, async () => {
      const { calls, fetcher } = router({
        gate: (body) => body.action === "prepare"
          ? Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242 })
          : body.action === "complete" ? new Response("boom", { status })
            : Response.json({ ok: true, code: "RELEASED" }),
        reader: async () => Response.json(await ocrPayload({ gateReceipts: [{ pageIndex0: 0 }] })),
      });
      const result = await dispatchOcrAfterSanitize(envFor(GATE_ENV), IMMUTABLE, fetcher);
      assert.equal(result.status, "written");
      assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete", "release"]);
      const release = gateCalls(calls)[2];
      assert.equal(release.body?.workspaceKey, "pilot-jevtest1");
      assert.equal(release.body?.documentId, "doc_1");
    });
  }

  it("complete answers HTTP 200 ok:false: reserve held fail-closed (no release), hold logged, result written", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { calls, fetcher } = router({
      gate: (body) => body.action === "prepare"
        ? Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242 })
        : body.action === "complete" ? Response.json({ ok: false, code: "CAP_STATE" })
          : Response.json({ ok: true, code: "RELEASED" }),
      reader: async () => Response.json(await ocrPayload({ gateReceipts: [{ pageIndex0: 0 }] })),
    });
    const result = await dispatchOcrAfterSanitize(envFor(GATE_ENV), IMMUTABLE, fetcher);
    assert.equal(result.status, "written");
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete"]);
    const lines = log.mock.calls.map((call) => JSON.parse(String(call.arguments[0])) as Record<string, unknown>);
    const hold = lines.find((line) => line.log === "jev_gate" && line.outcome === "complete_hold");
    assert.ok(hold);
    assert.equal(hold.reason, "complete_not_ok");
    assert.equal(hold.status, 200);
  });

  for (const [name, respond] of [
    ["non-JSON body", () => new Response("<html>ok</html>", { status: 200 })],
    ["empty body", () => new Response("", { status: 200 })],
    ["non-object JSON", () => Response.json([true])],
    ["missing ok", () => Response.json({ code: "CAP_STATE" })],
    ["non-boolean ok", () => Response.json({ ok: "true" })],
  ] as const) {
    it(`complete answers HTTP 200 with malformed body (${name}): reserve held fail-closed (no release), hold logged, result written`, async (t) => {
      const log = t.mock.method(console, "log", () => {});
      const { calls, fetcher } = router({
        gate: (body) => body.action === "prepare"
          ? Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242 })
          : body.action === "complete" ? respond()
            : Response.json({ ok: true, code: "RELEASED" }),
        reader: async () => Response.json(await ocrPayload({ gateReceipts: [{ pageIndex0: 0 }] })),
      });
      const result = await dispatchOcrAfterSanitize(envFor(GATE_ENV), IMMUTABLE, fetcher);
      assert.equal(result.status, "written");
      assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete"]);
      const lines = log.mock.calls.map((call) => JSON.parse(String(call.arguments[0])) as Record<string, unknown>);
      const hold = lines.find((line) => line.log === "jev_gate" && line.outcome === "complete_hold");
      assert.ok(hold);
      assert.equal(hold.reason, "complete_200_malformed");
      assert.equal(hold.status, 200);
    });
  }

  it("complete answers HTTP 200 ok:true: accepted, no release, no hold", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { calls, fetcher } = router({
      gate: (body) => body.action === "prepare"
        ? Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242 })
        : Response.json({ ok: true, code: "SETTLED" }),
      reader: async () => Response.json(await ocrPayload({ gateReceipts: [{ pageIndex0: 0 }] })),
    });
    const result = await dispatchOcrAfterSanitize(envFor(GATE_ENV), IMMUTABLE, fetcher);
    assert.equal(result.status, "written");
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete"]);
    const lines = log.mock.calls.map((call) => JSON.parse(String(call.arguments[0])) as Record<string, unknown>);
    assert.equal(lines.some((line) => line.outcome === "complete_hold"), false);
  });

  for (const status of [400, 404, 408, 409, 413, 415, 422, 429, 500, 503]) {
    it(`reader answers HTTP ${status} after admission: complete settles the reserve, no release`, async () => {
      const { calls, fetcher } = router({
        gate: (body) => body.action === "prepare"
          ? Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242 })
          : Response.json({ ok: true, code: "SETTLED" }),
        reader: () => new Response("reader refused", { status }),
      });
      const result = await dispatchOcrAfterSanitize(envFor(GATE_ENV), IMMUTABLE, fetcher);
      assert.equal(result.status, "failed");
      assert.equal(result.reasonCode, [413, 415, 422].includes(status) ? "OCR_HTTP_REJECTED" : "OCR_HTTP_UNAVAILABLE");
      assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete"]);
      const complete = gateCalls(calls)[1];
      assert.equal(Object.hasOwn(complete.body as object, "gateReceipts"), false);
    });
  }

  it("complete unreachable and release unreachable: one release attempt, no double, result written", async () => {
    const { calls, fetcher } = router({
      gate: (body) => {
        if (body.action === "prepare") {
          return Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242 });
        }
        throw new Error("foundation unreachable");
      },
      reader: async () => Response.json(await ocrPayload({ gateReceipts: [{ pageIndex0: 0 }] })),
    });
    const result = await dispatchOcrAfterSanitize(envFor(GATE_ENV), IMMUTABLE, fetcher);
    assert.equal(result.status, "written");
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete", "release"]);
  });

  it("prepare malformed answer with a reservation id: release once then champion (no gate headers)", async () => {
    const { calls, fetcher } = router({
      gate: (body) => body.action === "prepare"
        ? Response.json({ kind: "gate", headers: { x: "y" }, capReservationId: "res-1", reservedMicro: 1 })
        : Response.json({ ok: true, code: "RELEASED" }),
    });
    const result = await dispatchOcrAfterSanitize(envFor(GATE_ENV), IMMUTABLE, fetcher);
    assert.equal(result.status, "written");
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "release"]);
    const [reader] = readerCalls(calls);
    assert.equal(reader.headers.get("x-tavonel-ocr-gate-context"), null);
  });

  it("prepare answers HTTP 500: champion path, only the prepare call", async () => {
    const { calls, fetcher } = router({
      gate: () => new Response("boom", { status: 500 }),
    });
    const result = await dispatchOcrAfterSanitize(envFor(GATE_ENV), IMMUTABLE, fetcher);
    assert.equal(result.status, "written");
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare"]);
    const [reader] = readerCalls(calls);
    assert.equal(reader.headers.get("x-tavonel-ocr-gate-context"), null);
  });

  it("post throws after admission: release once, error propagates", async () => {
    const binding = JSON.stringify({
      schemaVersion: "tavonel.qualified_reader_binding.v1", endpoint: READER_URL,
      readerRevision: `sha256:${"a".repeat(64)}`, qualificationSha256: `sha256:${"b".repeat(64)}`,
    });
    const { calls, fetcher } = router({
      gate: (body) => body.action === "prepare"
        ? Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242 })
        : Response.json({ ok: true, code: "RELEASED" }),
      // No response.url with binding on: postToReader refuses provenance after the response.
      reader: async () => Response.json(await ocrPayload()),
    });
    await assert.rejects(dispatchOcrAfterSanitize(envFor({
      ...GATE_ENV, FOUNDATION_COMPLETED_READ_ENABLED: "true", FOUNDATION_COMPLETED_READ_BINDING: binding,
    }), IMMUTABLE, fetcher));
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "release"]);
  });

  it("post timeout: release once, no complete", async () => {
    const { calls, fetcher } = router({
      gate: (body) => body.action === "prepare"
        ? Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242 })
        : Response.json({ ok: true, code: "RELEASED" }),
      reader: () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")),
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
      if (href.includes("/files")) throw new Error(`the Files API is outside ZDR and must not be called: ${href}`);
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

/*
 * Jev shadow leg (prep): an ADDITIONAL RunPod single dispatch after the Mistral champion wrote
 * ocr.json. Off / champion for everything except an admitted pilot key; the champion's bytes and
 * R2 keys are never touched; the reader's OCR answer is discarded.
 */
const MISTRAL_ENV: Partial<OcrDispatchEnv> = {
  TAVONEL_OCR_PROVIDER: "mistral",
  MISTRAL_API_KEY: "SYNTHETIC-MISTRAL-KEY-not-a-secret",
  FOUNDATION_OCR_PAGE_RANGE_SIZE: "8",
};
/** A fresh invocation with nothing consumed yet: the wall, not the 600 s ceiling, is not the bound. */
const WALL_LEFT_MS = CONSUMER_WALL_MS - 60_000;
const RECEIPTS = [{ schemaVersion: "tavonel.jev_gate_receipt.v1", pageIndex0: 0 }];
const ADMIT = (body: Record<string, unknown>) => body.action === "prepare"
  ? Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242 })
  : Response.json({ ok: true, code: "SETTLED" });

describe("Jev shadow leg (additional dispatch, champion untouched)", () => {
  const noCalls = async (env: OcrDispatchEnv, key = IMMUTABLE) => {
    const { calls, fetcher } = router({});
    const outcome = await dispatchJevShadowLeg(env, key, WALL_LEFT_MS, fetcher);
    assert.equal(outcome, "off");
    assert.equal(calls.length, 0);
    assert.equal((env.FOUNDATION_QUARANTINE as unknown as FakeR2).gets, 0);
  };

  it("off, zero network: gate env unset (today's production env)", async () => {
    await noCalls(envFor(MISTRAL_ENV));
  });
  it("off, zero network: only one of URL/HMAC set", async () => {
    await noCalls(envFor({ ...MISTRAL_ENV, FOUNDATION_JEV_GATE_URL: GATE_URL }));
    await noCalls(envFor({ ...MISTRAL_ENV, FOUNDATION_JEV_GATE_HMAC: GATE_HMAC }));
  });
  it("off, zero network: non-pilot workspace key", async () => {
    await noCalls(envFor({ ...MISTRAL_ENV, ...GATE_ENV }),
      "immutable/ws-other/ws-other/doc_1/abcdabcdabcdabcdabcdabcdabcdabcd/sanitized.pdf");
  });
  it("off, zero network: RunPod reader is the champion (in-line gate owns it)", async () => {
    await noCalls(envFor({ ...GATE_ENV, FOUNDATION_OCR_PAGE_RANGE_SIZE: "8" }));
  });
  it("off, zero network: OCR url unset/not a Foundation target, or OCR HMAC unset", async () => {
    await noCalls(envFor({ ...MISTRAL_ENV, ...GATE_ENV, FOUNDATION_OCR_URL: "" }));
    await noCalls(envFor({ ...MISTRAL_ENV, ...GATE_ENV, FOUNDATION_OCR_URL: "https://tavonel-pdf-cdr.example/v1/ocr" }));
    await noCalls(envFor({ ...MISTRAL_ENV, ...GATE_ENV, TAVONEL_OCR_HMAC: "" }));
  });

  const championCases: Array<[string, () => Response | Promise<Response>]> = [
    ["non-allowlisted workspace", () => Response.json({ kind: "champion", reasonCodes: ["WORKSPACE_NOT_ALLOWLISTED"] })],
    ["mode off", () => Response.json({ kind: "champion", reasonCodes: ["GATE_MODE_OFF"] })],
    ["cap 0", () => Response.json({ kind: "champion", reasonCodes: ["CAP_ZERO"] })],
    ["cap exhausted", () => Response.json({ kind: "champion", reasonCodes: ["CAP_EXCEEDED"] })],
    ["store failure (HTTP 500)", () => new Response("boom", { status: 500 })],
    ["store failure (throws)", () => { throw new Error("foundation unreachable"); }],
    ["malformed gate answer", () => Response.json({ kind: "gate", headers: { x: "y" }, capReservationId: "r-1", reservedMicro: 1 })],
  ];
  for (const [name, answer] of championCases) {
    it(`prepare says champion (${name}): only the prepare call, no RunPod dispatch`, async () => {
      const { calls, fetcher } = router({ gate: answer });
      const outcome = await dispatchJevShadowLeg(envFor({ ...MISTRAL_ENV, ...GATE_ENV }), IMMUTABLE, WALL_LEFT_MS, fetcher);
      assert.equal(outcome, "champion");
      assert.equal(readerCalls(calls).length, 0);
      const actions = gateCalls(calls).map((call) => call.body?.action);
      // A malformed answer frees any reservation it may hide; nothing else is ever sent.
      assert.deepEqual(actions, name === "malformed gate answer" ? ["prepare", "release"] : ["prepare"]);
    });
  }

  it("admitted: one whole-document RunPod dispatch (no page range), receipts settled, R2 untouched", async () => {
    const env = envFor({ ...MISTRAL_ENV, ...GATE_ENV });
    const before = [...(env.FOUNDATION_QUARANTINE as unknown as FakeR2).objects.keys()];
    const { calls, fetcher } = router({
      gate: ADMIT,
      reader: async () => Response.json(await ocrPayload({ gateReceipts: RECEIPTS })),
    });
    const outcome = await dispatchJevShadowLeg(env, IMMUTABLE, WALL_LEFT_MS, fetcher);
    assert.equal(outcome, "completed");
    const [prepare, complete] = gateCalls(calls);
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete"]);
    assert.equal(readerCalls(calls).length, 1);
    const [reader] = readerCalls(calls);
    assert.equal(reader.headers.get("x-tavonel-ocr-page-range"), null);
    assert.equal(reader.headers.get("x-tavonel-ocr-gate-context"), GATE_HEADERS["x-tavonel-ocr-gate-context"]);
    assert.equal(reader.headers.get("x-tavonel-ocr-request-id"), prepare.body?.requestId);
    assert.deepEqual(complete.body?.gateReceipts, RECEIPTS);
    assert.equal(complete.body?.capReservationId, "res-1");
    // Nothing from the discarded RunPod answer is persisted.
    assert.deepEqual([...(env.FOUNDATION_QUARANTINE as unknown as FakeR2).objects.keys()], before);
  });

  it("admitted, answer marked gatePartial (conflicts over the gate bound): receipts are still settled, nothing is kept", async () => {
    const env = envFor({ ...MISTRAL_ENV, ...GATE_ENV });
    const before = [...(env.FOUNDATION_QUARANTINE as unknown as FakeR2).objects.keys()];
    const { calls, fetcher } = router({
      gate: ADMIT,
      reader: async () => Response.json(await ocrPayload({
        gatePartial: true, gateConflictsOverBound: { count: 319, bound: 256 }, gateReceipts: RECEIPTS,
      })),
    });
    const outcome = await dispatchJevShadowLeg(env, IMMUTABLE, WALL_LEFT_MS, fetcher);
    assert.equal(outcome, "completed");
    assert.deepEqual(gateCalls(calls)[1].body?.gateReceipts, RECEIPTS);
    assert.deepEqual([...(env.FOUNDATION_QUARANTINE as unknown as FakeR2).objects.keys()], before);
  });

  it("admitted, NDJSON answer: final line receipts are settled", async () => {
    const { calls, fetcher } = router({
      gate: ADMIT,
      reader: async () => new Response(JSON.stringify(await ocrPayload({ gateReceipts: RECEIPTS })) + "\n", {
        headers: { "content-type": "application/x-ndjson" },
      }),
    });
    const outcome = await dispatchJevShadowLeg(envFor({ ...MISTRAL_ENV, ...GATE_ENV }), IMMUTABLE, WALL_LEFT_MS, fetcher);
    assert.equal(outcome, "completed");
    assert.deepEqual(gateCalls(calls)[1].body?.gateReceipts, RECEIPTS);
  });

  it("admitted, receipts about another document are ignored: settle in full without receipts", async () => {
    const { calls, fetcher } = router({
      gate: ADMIT,
      reader: async () => Response.json(await ocrPayload({ inputSha256: "sha256:" + "0".repeat(64), gateReceipts: RECEIPTS })),
    });
    const outcome = await dispatchJevShadowLeg(envFor({ ...MISTRAL_ENV, ...GATE_ENV }), IMMUTABLE, WALL_LEFT_MS, fetcher);
    assert.equal(outcome, "completed");
    assert.equal(Object.hasOwn(gateCalls(calls)[1].body as object, "gateReceipts"), false);
  });

  it("admitted, reader answers HTTP 500: settle in full, no throw", async () => {
    const { calls, fetcher } = router({ gate: ADMIT, reader: () => new Response("x", { status: 500 }) });
    const outcome = await dispatchJevShadowLeg(envFor({ ...MISTRAL_ENV, ...GATE_ENV }), IMMUTABLE, WALL_LEFT_MS, fetcher);
    assert.equal(outcome, "completed");
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete"]);
  });

  it("admitted, complete answers HTTP 200 ok:false: reserve held fail-closed (no release), no throw", async () => {
    const { calls, fetcher } = router({
      gate: (body) => body.action === "prepare"
        ? Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242 })
        : Response.json({ ok: false, code: "CAP_STATE" }),
      reader: async () => Response.json(await ocrPayload({ gateReceipts: RECEIPTS })),
    });
    const outcome = await dispatchJevShadowLeg(envFor({ ...MISTRAL_ENV, ...GATE_ENV }), IMMUTABLE, WALL_LEFT_MS, fetcher);
    assert.equal(outcome, "completed");
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete"]);
  });

  it("admitted, reader unreachable (twice): one bounded retry, then release, never complete, no throw", async () => {
    const { calls, fetcher } = router({ gate: ADMIT, reader: () => { throw new Error("socket closed"); } });
    const outcome = await dispatchJevShadowLeg(envFor({ ...MISTRAL_ENV, ...GATE_ENV }), IMMUTABLE, WALL_LEFT_MS, fetcher, undefined, undefined, noSleep);
    assert.equal(outcome, "released");
    assert.equal(readerCalls(calls).length, 2);
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "release"]);
  });

  /* One bounded retry of the leg's reader request (cand-052: a recycled reader container answered one 502 and lost every receipt). */
  const slept: number[] = [];
  const noSleep = async (ms: number) => { slept.push(ms); };
  const legWith = async (reader: (call: Call, n: number) => Response | Promise<Response>, wall = WALL_LEFT_MS) => {
    slept.length = 0;
    let n = 0;
    const { calls, fetcher } = router({ gate: ADMIT, reader: (call) => reader(call, n++) });
    const outcome = await dispatchJevShadowLeg(envFor({ ...MISTRAL_ENV, ...GATE_ENV }), IMMUTABLE, wall, fetcher, undefined, undefined, noSleep);
    return { outcome, calls };
  };
  const okReceipts = async () => Response.json(await ocrPayload({ gateReceipts: RECEIPTS }));

  for (const status of [502, 503, 504]) {
    it(`reader HTTP ${status} then 200: retried once with the same signed headers, receipts settled`, async () => {
      const { outcome, calls } = await legWith((_, n) => n === 0 ? new Response("bad gateway", { status, headers: { "content-type": "text/plain" } }) : okReceipts());
      assert.equal(outcome, "completed");
      const readers = readerCalls(calls);
      assert.equal(readers.length, 2);
      for (const name of ["x-tavonel-ocr-request-id", "x-tavonel-ocr-timestamp", "x-tavonel-ocr-signature", "x-tavonel-ocr-gate-context", "x-tavonel-ocr-gate-signature"]) {
        assert.ok(readers[0].headers.get(name), name);
        assert.equal(readers[1].headers.get(name), readers[0].headers.get(name), name);
      }
      assert.deepEqual(slept, [JEV_SHADOW_RETRY_DELAY_MS]);
      assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete"]);
      assert.deepEqual(gateCalls(calls)[1].body?.gateReceipts, RECEIPTS);
    });
  }

  it("reader network error then 200: retried once, receipts settled", async () => {
    const { outcome, calls } = await legWith((_, n) => { if (n === 0) throw new Error("socket closed"); return okReceipts(); });
    assert.equal(outcome, "completed");
    assert.equal(readerCalls(calls).length, 2);
    assert.deepEqual(gateCalls(calls)[1].body?.gateReceipts, RECEIPTS);
  });

  it("reader HTTP 502 twice: exactly two requests (never a third), settled in full without receipts", async () => {
    const { outcome, calls } = await legWith(() => new Response("bad gateway", { status: 502 }));
    assert.equal(outcome, "completed");
    assert.equal(readerCalls(calls).length, 2);
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete"]);
    assert.equal(Object.hasOwn(gateCalls(calls)[1].body as object, "gateReceipts"), false);
  });

  for (const status of [400, 401, 409, 413, 422, 429, 500, 501]) {
    it(`reader HTTP ${status}: never retried`, async () => {
      const { outcome, calls } = await legWith(() => new Response("no", { status }));
      assert.equal(outcome, "completed");
      assert.equal(readerCalls(calls).length, 1);
      assert.deepEqual(slept, []);
    });
  }

  it("no retry when the wall left cannot fit a second request after the pause", async () => {
    // First request fits (budget = MIN + 1 s); minus the retry pause it would fall under the minimum.
    const wall = JEV_SHADOW_WALL_MARGIN_MS + JEV_SHADOW_MIN_TIMEOUT_MS + 1_000;
    assert.notEqual(jevShadowLegTimeoutMs(wall), null);
    assert.equal(jevShadowLegTimeoutMs(wall - JEV_SHADOW_RETRY_DELAY_MS), null);
    const { outcome, calls } = await legWith(() => new Response("bad gateway", { status: 502 }), wall);
    assert.equal(outcome, "completed");
    assert.equal(readerCalls(calls).length, 1);
    assert.deepEqual(slept, []);
  });

  it("the retry window is inside the reader's 300 s signature TTL", () => {
    assert.ok(JEV_SHADOW_RETRY_MAX_ELAPSED_MS + JEV_SHADOW_RETRY_DELAY_MS < 300_000);
  });

  it("champion path is byte-for-byte unchanged by the gate env, and the leg leaves its ocr.json alone", async () => {
    const page = {
      index: 0, markdown: "# Quarterly Operations Review - Page 1\n\n1.1 SYNTHETIC line", images: [], tables: [],
      hyperlinks: [], header: null, footer: null, dimensions: { dpi: 87, width: 719, height: 1018 },
      confidence_scores: { word_confidence_scores: [], average_page_confidence_score: 0.8812, minimum_page_confidence_score: 0.3098 },
      blocks: [{ type: "title", top_left_x: 49, top_left_y: 53, bottom_right_x: 610, bottom_right_y: 90,
        confidence_scores: { average_content_confidence_score: 0.97 }, content: "# Quarterly Operations Review - Page 1" }],
    };
    const mistralFetcher = (seen: string[]) => (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      seen.push(`${init?.method ?? "GET"} ${href}`);
      if (href === GATE_URL) return ADMIT(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (href === READER_URL) return Response.json(await ocrPayload({ gateReceipts: RECEIPTS }));
      if (href.includes("/files")) throw new Error(`the Files API is outside ZDR and must not be called: ${href}`);
      if (href.endsWith("/ocr")) return Response.json({ pages: [page], model: "mistral-ocr-4", usage_info: { pages_processed: 1, doc_size_bytes: PDF_BYTES.byteLength } });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const run = async (gate: boolean) => {
      const seen: string[] = [];
      const env = envFor({ ...MISTRAL_ENV, ...(gate ? GATE_ENV : {}), FOUNDATION_OCR_PAGE_RANGE_SIZE: undefined });
      const fixed = () => new Date("2026-12-14T00:00:00Z");
      const result = await dispatchOcrAfterSanitize(env, IMMUTABLE, mistralFetcher(seen), fixed, () => "req-fixed-0000000001");
      const r2 = env.FOUNDATION_QUARANTINE as unknown as FakeR2;
      const snapshot = Object.fromEntries([...r2.objects].map(([k, v]) => [k, Buffer.from(v).toString("base64")]));
      return { env, seen, result, snapshot, fetcher: mistralFetcher(seen) };
    };
    const plain = await run(false);
    const gated = await run(true);
    // Golden: the champion's decision, calls and persisted bytes do not depend on the gate env.
    assert.deepEqual(gated.result, plain.result);
    assert.deepEqual(gated.seen, plain.seen);
    assert.deepEqual(gated.snapshot, plain.snapshot);
    assert.equal(plain.result.status, "written");
    // Then the additional leg: it adds RunPod + gate calls only and writes nothing.
    const seenAfter: string[] = [];
    const outcome = await dispatchJevShadowLeg(gated.env, IMMUTABLE, WALL_LEFT_MS, mistralFetcher(seenAfter),
      () => new Date("2026-12-14T00:00:00Z"), () => "req-fixed-0000000002");
    assert.equal(outcome, "completed");
    assert.ok(seenAfter.every((call) => call.endsWith(GATE_URL) || call.endsWith(READER_URL)), seenAfter.join("|"));
    const r2 = gated.env.FOUNDATION_QUARANTINE as unknown as FakeR2;
    assert.deepEqual(
      Object.fromEntries([...r2.objects].map(([k, v]) => [k, Buffer.from(v).toString("base64")])),
      gated.snapshot,
    );
  });
});

/*
 * The leg now runs AFTER the champion's settlement and ACK (index.ts, ctx.waitUntil) and is bounded
 * by the wall time the invocation has left, not by a fixed 600 s: min(remaining - 60 s, 600 s),
 * skipped (nothing read, nothing reserved) when that is under one ordinary OCR request (85 s).
 */
describe("Jev shadow leg: request ceiling from the remaining wall", () => {
  const admitted = () => envFor({ ...MISTRAL_ENV, ...GATE_ENV });
  const GATE_CALL_TIMEOUT_MS = 10_000; // JEV_GATE_TIMEOUT_MS in ocr.ts

  /** AbortSignal.timeout without a real wait: records the ceiling asked for; anything but a gate call fires at once. */
  async function withTimeoutStub<T>(run: (asked: number[]) => Promise<T>): Promise<T> {
    const original = AbortSignal.timeout;
    const asked: number[] = [];
    AbortSignal.timeout = ((ms: number) => {
      asked.push(ms);
      if (ms === GATE_CALL_TIMEOUT_MS) return original.call(AbortSignal, ms);
      const controller = new AbortController();
      queueMicrotask(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")));
      return controller.signal;
    }) as typeof AbortSignal.timeout;
    try { return await run(asked); } finally { AbortSignal.timeout = original; }
  }

  it("min(remaining - margin, ceiling); null when it cannot fit", () => {
    assert.equal(jevShadowLegTimeoutMs(CONSUMER_WALL_MS), JEV_SHADOW_MAX_TIMEOUT_MS);
    assert.equal(jevShadowLegTimeoutMs(400_000), 340_000);
    const floorWall = JEV_SHADOW_WALL_MARGIN_MS + JEV_SHADOW_MIN_TIMEOUT_MS;
    assert.equal(jevShadowLegTimeoutMs(floorWall), JEV_SHADOW_MIN_TIMEOUT_MS);
    assert.equal(jevShadowLegTimeoutMs(floorWall - 1), null);
    for (const bad of [0, -1, JEV_SHADOW_WALL_MARGIN_MS, Number.NaN, Number.NEGATIVE_INFINITY]) {
      assert.equal(jevShadowLegTimeoutMs(bad), null, String(bad));
    }
  });

  it("constants: ceiling 600 s, floor = one champion request, margin covers prepare + complete", () => {
    assert.equal(JEV_SHADOW_MAX_TIMEOUT_MS, 600_000);
    assert.equal(JEV_SHADOW_MIN_TIMEOUT_MS, OCR_REQUEST_TIMEOUT_MS);
    assert.ok(JEV_SHADOW_WALL_MARGIN_MS >= 2 * GATE_CALL_TIMEOUT_MS + 10_000);
    // Worst case of one leg, all ceilings hit, still ends inside the wall it was given.
    for (const remaining of [145_000, 400_000, CONSUMER_WALL_MS]) {
      const ceiling = jevShadowLegTimeoutMs(remaining) as number;
      assert.ok(GATE_CALL_TIMEOUT_MS + ceiling + GATE_CALL_TIMEOUT_MS <= remaining, String(remaining));
    }
  });

  it("skipped before anything is read or reserved when the wall cannot fit a leg", async () => {
    for (const remaining of [JEV_SHADOW_WALL_MARGIN_MS + JEV_SHADOW_MIN_TIMEOUT_MS - 1, 50_000, 0, -30_000]) {
      const env = admitted();
      const { calls, fetcher } = router({});
      assert.equal(await dispatchJevShadowLeg(env, IMMUTABLE, remaining, fetcher), "skipped", String(remaining));
      assert.equal(calls.length, 0);
      assert.equal((env.FOUNDATION_QUARANTINE as unknown as FakeR2).gets, 0);
    }
  });

  it("each leg outcome log line carries elapsedMs, a non-negative integer", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { fetcher } = router({ gate: ADMIT, reader: async () => Response.json(await ocrPayload({ gateReceipts: RECEIPTS })) });
    assert.equal(await dispatchJevShadowLeg(admitted(), IMMUTABLE, 50_000, fetcher), "skipped");
    assert.equal(await dispatchJevShadowLeg(admitted(), IMMUTABLE, WALL_LEFT_MS, fetcher), "completed");
    const lines = log.mock.calls.map((call) => JSON.parse(String(call.arguments[0])) as Record<string, unknown>)
      .filter((line) => line.log === "jev_shadow_leg");
    assert.deepEqual(lines.map((line) => line.outcome), ["skipped", "completed"]);
    for (const line of lines) assert.ok(Number.isInteger(line.elapsedMs) && (line.elapsedMs as number) >= 0, JSON.stringify(line));
  });

  it("off still wins over skipped: no gate env and too little wall is 'off', zero reads", async () => {
    const env = envFor(MISTRAL_ENV);
    const { calls, fetcher } = router({});
    assert.equal(await dispatchJevShadowLeg(env, IMMUTABLE, 0, fetcher), "off");
    assert.equal(calls.length, 0);
    assert.equal((env.FOUNDATION_QUARANTINE as unknown as FakeR2).gets, 0);
  });

  it("the request ceiling the reader sees is the formula's value", async () => {
    const { calls, fetcher } = router({
      gate: ADMIT, reader: async () => Response.json(await ocrPayload({ gateReceipts: RECEIPTS })),
    });
    const asked = await withTimeoutStub(async (seen) => {
      assert.equal(await dispatchJevShadowLeg(admitted(), IMMUTABLE, 400_000, fetcher), "completed");
      return seen;
    });
    assert.deepEqual(asked.filter((ms) => ms !== GATE_CALL_TIMEOUT_MS), [340_000]);
    assert.equal(readerCalls(calls).length, 1);
  });

  it("a hung reader is abandoned at its ceiling: release, no complete, no throw, R2 untouched", async () => {
    const env = admitted();
    const before = [...(env.FOUNDATION_QUARANTINE as unknown as FakeR2).objects.keys()];
    const { calls, fetcher } = router({
      gate: ADMIT,
      reader: ({ signal }) => new Promise<Response>((_resolve, reject) => {
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason));
      }),
    });
    let asked: number[] = [];
    const outcome = await withTimeoutStub(async (seen) => {
      asked = seen;
      return dispatchJevShadowLeg(env, IMMUTABLE, 200_000, fetcher);
    });
    // Abandoned at the computed ceiling: min(200 s - 60 s, 600 s) = 140 s.
    assert.deepEqual(asked.filter((ms) => ms !== GATE_CALL_TIMEOUT_MS), [140_000]);
    // Unchanged semantics: no reach answered = release (same as the in-line gate). A request that
    // timed out may still be running on the GPU; the ledger cannot see that. Recorded as a residual risk.
    assert.equal(outcome, "released");
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "release"]);
    assert.deepEqual([...(env.FOUNDATION_QUARANTINE as unknown as FakeR2).objects.keys()], before);
  });

  it("chunked (segmented) key is off: zero network, zero R2 reads", async () => {
    const chunked = segmentImmutableKey("pilot-jevtest1", "doc_1", 0, 80, `sha256:${"a".repeat(64)}`);
    assert.equal(chunked.split("/").length, 8);
    const env = admitted();
    const { calls, fetcher } = router({});
    assert.equal(await dispatchJevShadowLeg(env, chunked, WALL_LEFT_MS, fetcher), "off");
    assert.equal(calls.length, 0);
    assert.equal((env.FOUNDATION_QUARANTINE as unknown as FakeR2).gets, 0);
  });

  it("duplicate execution: one document attempt reaches RunPod once (server answers a REPLAY as champion)", async () => {
    // Models the control plane's rule (nextjs/lib/jev-gate-control-plane.ts prepareGateDispatch,
    // tested there): the same documentId + inputSha256 is gated once; any replay is champion.
    const attempts = new Set<string>();
    const gate = (body: Record<string, unknown>) => {
      if (body.action !== "prepare") return Response.json({ ok: true, code: "SETTLED" });
      const attempt = `${String(body.documentId)}\n${String(body.inputSha256)}`;
      if (attempts.has(attempt)) return Response.json({ kind: "champion", reasonCodes: ["OPERATION_REPLAY"] });
      attempts.add(attempt);
      return Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-1", reservedMicro: 4242 });
    };
    const { calls, fetcher } = router({
      gate, reader: async () => Response.json(await ocrPayload({ gateReceipts: RECEIPTS })),
    });
    const first = await dispatchJevShadowLeg(admitted(), IMMUTABLE, WALL_LEFT_MS, fetcher);
    const second = await dispatchJevShadowLeg(admitted(), IMMUTABLE, WALL_LEFT_MS, fetcher);
    assert.deepEqual([first, second], ["completed", "champion"]);
    assert.equal(readerCalls(calls).length, 1);
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete", "prepare"]);
  });
});

/*
 * Byte caps on the leg (shadow only): a sanitized PDF over 31 MiB is skipped before any prepare/reserve or
 * reader call; an answer over 12 MiB fails the read and settles through the existing catch (full reserve).
 */
describe("Jev shadow leg: byte caps", () => {
  const admitted = () => envFor({ ...MISTRAL_ENV, ...GATE_ENV });
  const MIB = 1024 * 1024;

  /** An env whose R2 reports `size` (or none) and hands out `bytes`; counts arrayBuffer() calls. */
  function bucketEnv(size: number | undefined, bytes: () => ArrayBuffer) {
    const reads = { arrayBuffer: 0 };
    const env = admitted();
    (env as { FOUNDATION_QUARANTINE: unknown }).FOUNDATION_QUARANTINE = {
      get: async () => ({ ...(size === undefined ? {} : { size }), arrayBuffer: async () => { reads.arrayBuffer += 1; return bytes(); } }),
      put: async () => ({ etag: "new" }),
    };
    return { env, reads };
  }
  const legLines = (log: { mock: { calls: Array<{ arguments: unknown[] }> } }) =>
    log.mock.calls.map((call) => JSON.parse(String(call.arguments[0])) as Record<string, unknown>)
      .filter((line) => line.log === "jev_shadow_leg");

  it("the caps are 31 MiB (= 32505856 bytes; the cap stays although the CDR budget is now 44 MiB: RunPod LB payload cap) and 12 MiB (the PDF cap was 24 MiB: the five large bench documents, predicted 25.3-29.7 MB, got no leg)", () => {
    assert.equal(JEV_SHADOW_MAX_PDF_BYTES, 31 * MIB);
    assert.equal(JEV_SHADOW_MAX_PDF_BYTES, 32_505_856);
    assert.equal(JEV_SHADOW_MAX_RESPONSE_BYTES, 12 * MIB);
  });

  it("R2 reports a size over the PDF cap: skipped with the size logged, bytes never read, no prepare, no reader", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { env, reads } = bucketEnv(JEV_SHADOW_MAX_PDF_BYTES + 1, () => { throw new Error("must not be read"); });
    const { calls, fetcher } = router({});
    assert.equal(await dispatchJevShadowLeg(env, IMMUTABLE, WALL_LEFT_MS, fetcher), "skipped");
    assert.equal(calls.length, 0);
    assert.equal(reads.arrayBuffer, 0);
    const [line] = legLines(log);
    assert.equal(line.outcome, "skipped");
    assert.equal(line.byteSize, JEV_SHADOW_MAX_PDF_BYTES + 1);
    assert.equal(line.byteCap, JEV_SHADOW_MAX_PDF_BYTES);
  });

  it("a PDF of EXACTLY 31 MiB passes the cap: normal path (prepare, reader gets every byte, complete with receipts)", async () => {
    const big = new Uint8Array(31 * MIB);
    big.set(PDF_BYTES);
    const { env } = bucketEnv(big.byteLength, () => big.slice().buffer as ArrayBuffer);
    const inputSha256 = await sha256DigestHeader(big);
    const { calls, fetcher } = router({
      gate: ADMIT, reader: async () => Response.json(await ocrPayload({ inputSha256, gateReceipts: RECEIPTS })),
    });
    assert.equal(await dispatchJevShadowLeg(env, IMMUTABLE, WALL_LEFT_MS, fetcher), "completed");
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete"]);
    assert.equal(readerCalls(calls).length, 1);
    assert.equal(readerCalls(calls)[0].source?.size, 31 * MIB);
    assert.deepEqual(gateCalls(calls)[1].body?.gateReceipts, RECEIPTS);
  });

  it("the new boundary: 31 MiB + 1 reported by R2 is skipped, the old 24 MiB + 1 is not", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const over = bucketEnv(31 * MIB + 1, () => { throw new Error("must not be read"); });
    const first = router({});
    assert.equal(await dispatchJevShadowLeg(over.env, IMMUTABLE, WALL_LEFT_MS, first.fetcher), "skipped");
    assert.equal(first.calls.length, 0);
    assert.equal(over.reads.arrayBuffer, 0);
    assert.equal(legLines(log)[0].byteCap, 31 * MIB);
    // 24 MiB + 1 is now below the cap: it is read and dispatched (no longer skipped).
    const old = new Uint8Array(24 * MIB + 1);
    old.set(PDF_BYTES);
    const { env } = bucketEnv(old.byteLength, () => old.slice().buffer as ArrayBuffer);
    const inputSha256 = await sha256DigestHeader(old);
    const second = router({ gate: ADMIT, reader: async () => Response.json(await ocrPayload({ inputSha256, gateReceipts: RECEIPTS })) });
    assert.equal(await dispatchJevShadowLeg(env, IMMUTABLE, WALL_LEFT_MS, second.fetcher), "completed");
    assert.equal(readerCalls(second.calls).length, 1);
  });

  it("a ~30 MiB sanitized PDF (the large bench documents) takes the normal path and the reader gets all of it, hash-bound", async () => {
    const big = new Uint8Array(30 * MIB);
    big.set(PDF_BYTES);
    const { env } = bucketEnv(big.byteLength, () => big.slice().buffer as ArrayBuffer);
    const inputSha256 = await sha256DigestHeader(big);
    const { calls, fetcher } = router({
      gate: ADMIT, reader: async () => Response.json(await ocrPayload({ inputSha256, gateReceipts: RECEIPTS })),
    });
    assert.equal(await dispatchJevShadowLeg(env, IMMUTABLE, WALL_LEFT_MS, fetcher), "completed");
    assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete"]);
    const [reader] = readerCalls(calls);
    assert.equal(reader.source?.size, 30 * MIB);
    assert.equal(reader.source?.type, "application/pdf");
    assert.equal(reader.headers.get("x-tavonel-input-sha256"), inputSha256);
    assert.equal(await sha256DigestHeader(await (reader.source as Blob).arrayBuffer()), inputSha256);
    assert.deepEqual(gateCalls(calls)[1].body?.gateReceipts, RECEIPTS);
  });

  it("a ~30 MiB PDF whose first reader request 502s: the one retry re-sends the identical bytes", async () => {
    const big = new Uint8Array(30 * MIB);
    big.set(PDF_BYTES);
    const { env } = bucketEnv(big.byteLength, () => big.slice().buffer as ArrayBuffer);
    const inputSha256 = await sha256DigestHeader(big);
    let attempt = 0;
    const { calls, fetcher } = router({
      gate: ADMIT,
      reader: async () => (attempt++ === 0 ? new Response("bad gateway", { status: 502 })
        : Response.json(await ocrPayload({ inputSha256, gateReceipts: RECEIPTS }))),
    });
    assert.equal(await dispatchJevShadowLeg(env, IMMUTABLE, WALL_LEFT_MS, fetcher, undefined, undefined, async () => undefined), "completed");
    const readers = readerCalls(calls);
    assert.equal(readers.length, 2);
    for (const reader of readers) {
      assert.equal(reader.source?.size, 30 * MIB);
      assert.equal(await sha256DigestHeader(await (reader.source as Blob).arrayBuffer()), inputSha256);
    }
  });

  it("size absent but the bytes read are 31 MiB + 1: skipped after reading cap + 1, zero network", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { env, reads } = bucketEnv(undefined, () => new ArrayBuffer(31 * MIB + 1));
    const { calls, fetcher } = router({});
    assert.equal(await dispatchJevShadowLeg(env, IMMUTABLE, WALL_LEFT_MS, fetcher), "skipped");
    assert.equal(calls.length, 0);
    assert.equal(reads.arrayBuffer, 1);
    const [line] = legLines(log);
    assert.equal(line.outcome, "skipped");
    assert.equal(line.byteSize, 31 * MIB + 1);
    assert.equal(line.byteCap, 31 * MIB);
  });

  const padded = async (extra: number) => {
    const payload = await ocrPayload({ gateReceipts: RECEIPTS, pad: "x".repeat(extra) });
    return JSON.stringify(payload);
  };

  for (const [name, respond] of [
    ["JSON", (body: string) => new Response(body, { headers: { "content-type": "application/json" } })],
    ["NDJSON", (body: string) => new Response(body + "\n", { headers: { "content-type": "application/x-ndjson" } })],
  ] as const) {
    it(`${name} answer over 12 MiB: read fails, settled in full without receipts, no throw`, async () => {
      const body = await padded(JEV_SHADOW_MAX_RESPONSE_BYTES);
      const { calls, fetcher } = router({ gate: ADMIT, reader: () => respond(body) });
      assert.equal(await dispatchJevShadowLeg(admitted(), IMMUTABLE, WALL_LEFT_MS, fetcher), "completed");
      assert.deepEqual(gateCalls(calls).map((call) => call.body?.action), ["prepare", "complete"]);
      assert.equal(Object.hasOwn(gateCalls(calls)[1].body as object, "gateReceipts"), false);
    });

    it(`${name} answer just under 12 MiB: receipts still settled`, async () => {
      const body = await padded(JEV_SHADOW_MAX_RESPONSE_BYTES - 64 * 1024);
      const { calls, fetcher } = router({ gate: ADMIT, reader: () => respond(body) });
      assert.equal(await dispatchJevShadowLeg(admitted(), IMMUTABLE, WALL_LEFT_MS, fetcher), "completed");
      assert.deepEqual(gateCalls(calls)[1].body?.gateReceipts, RECEIPTS);
    });
  }
});
