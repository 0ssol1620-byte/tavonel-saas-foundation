import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256DigestHeader } from "./hmac";
import {
  CONSUMER_WALL_MS, JEV_SHADOW_CHUNK_BYTES, JEV_SHADOW_MAX_PDF_BYTES, JEV_SHADOW_MIN_TIMEOUT_MS, JEV_SHADOW_WALL_MARGIN_MS,
  dispatchJevShadowLeg, type JevShadowLegLimits, type OcrDispatchEnv,
} from "./ocr";
import { inspectPdf } from "./pdf-page-slicer";
import { buildFixturePdf, memorySource, type Fixture } from "./test-pdf-fixture";

/*
 * Split-transmission Jev leg: a sanitized PDF over JEV_SHADOW_MAX_PDF_BYTES is cut at page boundaries and the
 * existing leg runs once per chunk. Mocked fetch and a range-aware R2 fake; synthetic PDFs only.
 */

const MIB = 1024 * 1024;
const KIB = 1024;
const READER_URL = "https://tavonel-foundation-ocr.example/v1/ocr";
const GATE_URL = "https://foundation.example/api/internal/jev-gate/dispatch";
const KEY = "immutable/pilot-jevtest1/pilot-jevtest1/doc_cand/abcdabcdabcdabcdabcdabcdabcdabcd/sanitized.pdf";
const WALL = CONSUMER_WALL_MS - 60_000;
const GATE_HEADERS = { "x-tavonel-ocr-gate-context": "Y29udGV4dA", "x-tavonel-ocr-gate-signature": "c2lnbmF0dXJl" };
const RECEIPTS = [{ schemaVersion: "tavonel.jev_gate_receipt.v1", pageIndex0: 0 }];

/** R2 as the worker uses it: a whole-object get with a body stream, and ranged gets. Counts what was materialised. */
class RangeR2 {
  readonly objects = new Map<string, Uint8Array>();
  wholeArrayBuffers = 0;
  ranged: Array<{ offset: number; length: number }> = [];
  bodyChunks = 0;
  constructor(key: string, bytes: Uint8Array) { this.objects.set(key, bytes); }
  async get(key: string, options?: { range?: { offset: number; length: number } }) {
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    const range = options?.range;
    if (range) {
      this.ranged.push(range);
      const part = bytes.slice(range.offset, range.offset + range.length);
      return { size: bytes.byteLength, arrayBuffer: async () => part.buffer as ArrayBuffer };
    }
    const self = this;
    let offset = 0;
    return {
      size: bytes.byteLength,
      arrayBuffer: async () => { self.wholeArrayBuffers += 1; return bytes.slice().buffer as ArrayBuffer; },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= bytes.byteLength) { controller.close(); return; }
          self.bodyChunks += 1;
          controller.enqueue(bytes.subarray(offset, offset + 1 * MIB));
          offset += 1 * MIB;
        },
      }),
    };
  }
  async put() { return { etag: "x" }; }
}

function envFor(r2: RangeR2, chunked: string | null = "1"): OcrDispatchEnv {
  return {
    FOUNDATION_QUARANTINE: r2 as unknown as OcrDispatchEnv["FOUNDATION_QUARANTINE"],
    FOUNDATION_R2_BUCKET: "tavonel-saas-foundation-quarantine",
    FOUNDATION_OCR_URL: READER_URL,
    TAVONEL_OCR_HMAC: "o".repeat(40),
    TAVONEL_OCR_PROVIDER: "mistral",
    MISTRAL_API_KEY: "SYNTHETIC-MISTRAL-KEY-not-a-secret",
    FOUNDATION_OCR_PAGE_RANGE_SIZE: "8",
    FOUNDATION_JEV_GATE_URL: GATE_URL,
    FOUNDATION_JEV_GATE_HMAC: "g".repeat(40),
    ...(chunked === null ? {} : { TAVONEL_JEV_CHUNKED: chunked }),
  };
}

type Event =
  | { kind: "gate"; body: Record<string, unknown> }
  | { kind: "reader"; headers: Headers; blob: Blob };

interface Harness {
  events: Event[];
  fetcher: typeof fetch;
  gates: () => Array<Record<string, unknown>>;
  readers: () => Array<Extract<Event, { kind: "reader" }>>;
  actions: () => string[];
}

/** `reader(chunkNumber, attempt, blob)` answers a reader request; the default is an honest, receipt-bearing answer about that chunk. */
function harness(options: {
  reader?: (n: { reader: number }, blob: Blob) => Response | Promise<Response>;
  prepare?: (prepareNumber: number) => Response;
  /** Answer to a chunk's complete (`n` counts chunk completes, retries included); the default is the new control plane's success. */
  complete?: (n: number, body: Record<string, unknown>) => Response;
} = {}): Harness {
  const events: Event[] = [];
  let prepares = 0;
  let readers = 0;
  let completes = 0;
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href === GATE_URL) {
      const body = JSON.parse(init?.body as string) as Record<string, unknown>;
      events.push({ kind: "gate", body });
      if (body.action === "prepare") {
        prepares += 1;
        return options.prepare?.(prepares - 1) ?? Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: `res-${prepares}`, reservedMicro: 1000 });
      }
      if (body.action === "complete" && body.chunk) {
        const answered = options.complete?.(completes, body);
        completes += 1;
        if (answered) return answered;
        return Response.json({ ok: true, code: "SETTLED", chunkCode: null });
      }
      return Response.json({ ok: true, code: "SETTLED" });
    }
    const blob = (init?.body as FormData).get("source") as Blob;
    events.push({ kind: "reader", headers: new Headers(init?.headers), blob });
    const n = { reader: readers++ };
    if (options.reader) return options.reader(n, blob);
    return Response.json({
      schemaVersion: "tavonel.ocr_result.v2", status: "ok", text: "t", pageCount: 1,
      inputSha256: await sha256DigestHeader(await blob.arrayBuffer()), regions: [], gateReceipts: RECEIPTS,
    });
  }) as typeof fetch;
  return {
    events, fetcher,
    gates: () => events.filter((e): e is Extract<Event, { kind: "gate" }> => e.kind === "gate").map((e) => e.body),
    readers: () => events.filter((e): e is Extract<Event, { kind: "reader" }> => e.kind === "reader"),
    actions: () => events.map((e) => (e.kind === "gate" ? String(e.body.action) : "reader")),
  };
}

const noSleep = async () => undefined;
const run = (r2: RangeR2, h: Harness, wall = WALL, limits?: JevShadowLegLimits, chunked: string | null = "1") =>
  dispatchJevShadowLeg(envFor(r2, chunked), KEY, wall, h.fetcher, undefined, undefined, noSleep, limits);

/** 30 pages of 6-16 KiB images; limits chosen so the plan is 3 chunks. */
const small = buildFixturePdf({ imageBytes: Array.from({ length: 30 }, (_, page) => 6 * KIB + ((page * 7919) % 11) * KIB) });
const SMALL_LIMITS: JevShadowLegLimits = { maxPdfBytes: Math.floor(small.bytes.byteLength / 2), chunkBytes: Math.ceil(small.bytes.byteLength / 3) + 6 * KIB };

const lines = (t: { mock: { method: typeof import("node:test").mock.method } }) => {
  const log = t.mock.method(console, "log", () => {});
  return () => log.mock.calls.map((call) => JSON.parse(String(call.arguments[0])) as Record<string, unknown>);
};

describe("Jev split-transmission leg (small-cap override)", () => {
  it("3 chunks: exactly three prepare/post/complete rounds, in order, with the contract's chunk metadata", async (t) => {
    const seen = lines(t);
    const r2 = new RangeR2(KEY, small.bytes);
    const h = harness();
    const parentSha256 = await sha256DigestHeader(small.bytes as Uint8Array<ArrayBuffer>);
    const outcome = await run(r2, h, WALL, SMALL_LIMITS);
    assert.equal(outcome, "completed");
    assert.deepEqual(h.actions(), ["prepare", "reader", "complete", "prepare", "reader", "complete", "prepare", "reader", "complete"]);
    const prepares = h.gates().filter((g) => g.action === "prepare");
    const completes = h.gates().filter((g) => g.action === "complete");
    assert.equal(completes.length, 3);
    // The shadow leg discards the reader's answer: it never asks for "active".
    assert.ok(prepares.every((g) => !Object.hasOwn(g, "applyRouting")));
    let pageOffset = 0;
    const requestIds = new Set<string>();
    const reservations = new Set<unknown>();
    for (const [index, complete] of completes.entries()) {
      const chunk = complete.chunk as Record<string, unknown>;
      assert.deepEqual(Object.keys(chunk).sort(), ["chunkSha256", "count", "index", "pageOffset", "parentPageCount", "parentSha256"]);
      assert.equal(chunk.index, index);
      assert.equal(chunk.count, 3);
      assert.equal(chunk.pageOffset, pageOffset);
      assert.equal(chunk.parentSha256, parentSha256.replace(/^sha256:/u, ""), "streamed parent digest equals the digest of the whole file, as bare hex");
      assert.match(String(chunk.parentSha256), /^[a-f0-9]{64}$/u);
      assert.match(String(chunk.chunkSha256), /^[a-f0-9]{64}$/u);
      assert.equal(chunk.parentPageCount, 30);
      // chunkSha256 (bare hex) == the digest sent as inputSha256 ("sha256:" form) == what the reader was bound to == the bytes it actually got.
      assert.equal(`sha256:${chunk.chunkSha256}`, complete.inputSha256);
      assert.equal(prepares[index].inputSha256, complete.inputSha256);
      const reader = h.readers()[index];
      assert.equal(reader.headers.get("x-tavonel-input-sha256"), complete.inputSha256);
      assert.equal(await sha256DigestHeader(await reader.blob.arrayBuffer()), complete.inputSha256);
      assert.ok(reader.blob.size <= (SMALL_LIMITS.chunkBytes as number));
      const parsed = await inspectPdf(memorySource(new Uint8Array(await reader.blob.arrayBuffer())));
      assert.ok(parsed.parentPageCount > 0);
      pageOffset += parsed.parentPageCount;
      assert.deepEqual(complete.gateReceipts, RECEIPTS);
      assert.equal(complete.documentId, "doc_cand");
      requestIds.add(String(reader.headers.get("x-tavonel-ocr-request-id")));
      reservations.add(complete.capReservationId);
    }
    assert.equal(pageOffset, 30, "chunk page counts sum to the parent");
    // Distinct logs: three chunk-level `chunk_completed`, exactly one document-level `completed`, and that one has no chunkIndex.
    const all = seen();
    assert.equal(all.filter((l) => l.log === "jev_shadow_chunk" && l.outcome === "chunk_completed").length, 3);
    const docLevel = all.filter((l) => l.log === "jev_shadow_leg" && l.outcome === "completed");
    assert.equal(docLevel.length, 1);
    assert.equal(docLevel[0].chunksCompleted, 3);
    assert.equal(docLevel[0].chunkCount, 3);
    assert.equal(Object.hasOwn(docLevel[0], "chunkIndex"), false);
    assert.equal(requestIds.size, 3, "own requestId per chunk");
    assert.equal(reservations.size, 3);
  });

  it("the parent is never materialised whole: its digest streams from the body, chunks come from ranged reads", async () => {
    const r2 = new RangeR2(KEY, small.bytes);
    assert.equal(await run(r2, harness(), WALL, SMALL_LIMITS), "completed");
    assert.equal(r2.wholeArrayBuffers, 0);
    assert.ok(r2.ranged.length > 0);
    assert.ok(r2.ranged.every((r) => r.length <= 4 * MIB));
  });

  it("middle chunk answers 502 twice: later chunks not started, document marked incomplete, the chunk's reserve settled like the single path", async (t) => {
    const seen = lines(t);
    const r2 = new RangeR2(KEY, small.bytes);
    const honest = harness({
      reader: async (n, blob) => (n.reader === 1 || n.reader === 2
        ? new Response("bad gateway", { status: 502 })
        : Response.json({ inputSha256: await sha256DigestHeader(await blob.arrayBuffer()), gateReceipts: RECEIPTS })),
    });
    assert.equal(await run(r2, honest, WALL, SMALL_LIMITS), "incomplete");
    assert.deepEqual(honest.actions(), ["prepare", "reader", "complete", "prepare", "reader", "reader", "complete"]);
    assert.equal(honest.readers().length, 3, "chunk 2 was never sent");
    const last = honest.gates().filter((g) => g.action === "complete")[1];
    assert.equal(Object.hasOwn(last, "gateReceipts"), false, "no receipts claimed for a chunk the reader did not answer");
    assert.equal((last.chunk as Record<string, unknown>).index, 1);
    const line = seen().find((l) => l.log === "jev_shadow_leg" && l.outcome === "incomplete");
    assert.ok(line, "an incomplete outcome line is logged");
    assert.equal(line.chunkIndex, 1);
    assert.equal(line.chunkCount, 3);
    assert.equal(line.chunksCompleted, 1);
    assert.equal(line.reason, "no_receipts");
  });

  it("middle chunk unreachable (network error twice): its reserve is released, nothing later is started, incomplete", async (t) => {
    const seen = lines(t);
    const r2 = new RangeR2(KEY, small.bytes);
    const h = harness({
      reader: async (n, blob) => {
        if (n.reader === 1 || n.reader === 2) throw new Error("socket closed");
        return Response.json({ inputSha256: await sha256DigestHeader(await blob.arrayBuffer()), gateReceipts: RECEIPTS });
      },
    });
    assert.equal(await run(r2, h, WALL, SMALL_LIMITS), "incomplete");
    assert.deepEqual(h.actions(), ["prepare", "reader", "complete", "prepare", "reader", "reader", "release"]);
    const reasons = seen().filter((l) => l.outcome === "incomplete").map((l) => l.reason);
    assert.deepEqual(reasons, ["released"]);
  });

  it("an answer that is about another document gives no receipts: that chunk settles in full and the document is incomplete", async () => {
    const r2 = new RangeR2(KEY, small.bytes);
    const h = harness({ reader: async () => Response.json({ inputSha256: "sha256:" + "0".repeat(64), gateReceipts: RECEIPTS }) });
    assert.equal(await run(r2, h, WALL, SMALL_LIMITS), "incomplete");
    assert.deepEqual(h.actions(), ["prepare", "reader", "complete"]);
    assert.equal(Object.hasOwn(h.gates()[1], "gateReceipts"), false);
  });

  it("chunk 0 not admitted by the control plane: champion, zero reader requests, one gate call (as the single path)", async () => {
    const r2 = new RangeR2(KEY, small.bytes);
    const h = harness({ prepare: () => Response.json({ kind: "champion", reasonCodes: ["GATE_MODE_OFF"] }) });
    assert.equal(await run(r2, h, WALL, SMALL_LIMITS), "champion");
    assert.deepEqual(h.actions(), ["prepare"]);
  });

  it("chunk 1 refused (cap used up): chunk 0's receipts stand at the control plane, the document is incomplete, nothing later starts", async (t) => {
    const seen = lines(t);
    const r2 = new RangeR2(KEY, small.bytes);
    const h = harness({ prepare: (n) => (n === 1 ? Response.json({ kind: "champion", reasonCodes: ["CAP_EXCEEDED"] }) : Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: "res-0", reservedMicro: 1 })) });
    assert.equal(await run(r2, h, WALL, SMALL_LIMITS), "incomplete");
    assert.deepEqual(h.actions(), ["prepare", "reader", "complete", "prepare"]);
    assert.equal(seen().find((l) => l.outcome === "incomplete")?.reason, "prepare_refused");
  });

  it("wall too short for the chunk count: skipped before anything is reserved, with a reason", async (t) => {
    const seen = lines(t);
    const r2 = new RangeR2(KEY, small.bytes);
    const h = harness();
    const wall = JEV_SHADOW_WALL_MARGIN_MS + 3 * JEV_SHADOW_MIN_TIMEOUT_MS - 1;
    // With no continuation producer bound (these tests have none) a wall stop ends the leg; with one it would continue (jev-continuation.test.ts).
    assert.equal(await run(r2, h, wall, SMALL_LIMITS), "incomplete");
    assert.equal(h.events.length, 0);
    assert.equal(seen().find((l) => l.outcome === "incomplete")?.reason, "continuation_unavailable");
  });

  it("wall runs out between chunks: the next chunk is never prepared, document incomplete", async (t) => {
    const seen = lines(t);
    let clock = 1_000_000;
    t.mock.method(Date, "now", () => clock);
    const r2 = new RangeR2(KEY, small.bytes);
    const h = harness({
      reader: async (_n, blob) => {
        clock += 800_000; // the first chunk "took" almost the whole wall
        return Response.json({ inputSha256: await sha256DigestHeader(await blob.arrayBuffer()), gateReceipts: RECEIPTS });
      },
    });
    assert.equal(await run(r2, h, WALL, SMALL_LIMITS), "incomplete");
    assert.deepEqual(h.actions(), ["prepare", "reader", "complete"]);
    assert.equal(seen().find((l) => l.outcome === "incomplete")?.reason, "continuation_unavailable");
  });

  it("a structure the slicer refuses (encrypted marker) is skipped with the reason, before any reserve or reader call", async (t) => {
    const seen = lines(t);
    const enc = buildFixturePdf({ imageBytes: Array.from({ length: 12 }, () => 5 * KIB), trailerExtra: "/Encrypt 99 0 R" });
    const r2 = new RangeR2(KEY, enc.bytes);
    const h = harness();
    assert.equal(await run(r2, h, WALL, { maxPdfBytes: 20 * KIB, chunkBytes: 30 * KIB }), "skipped");
    assert.equal(h.events.length, 0);
    const line = seen().find((l) => l.outcome === "skipped");
    assert.equal(line?.reason, "ENCRYPTED");
    assert.equal(line?.byteSize, enc.bytes.byteLength);
  });

  it("garbage over the cap (zeros): skipped with NOT_A_PDF, zero network", async (t) => {
    const seen = lines(t);
    const r2 = new RangeR2(KEY, new Uint8Array(64 * KIB));
    const h = harness();
    assert.equal(await run(r2, h, WALL, { maxPdfBytes: 20 * KIB, chunkBytes: 30 * KIB }), "skipped");
    assert.equal(h.events.length, 0);
    assert.equal(seen().find((l) => l.outcome === "skipped")?.reason, "NOT_A_PDF");
  });

  it("a PDF within the cap is still the single request: one prepare, one reader request with the whole file, complete has no chunk field", async () => {
    const r2 = new RangeR2(KEY, small.bytes);
    const h = harness();
    assert.equal(await run(r2, h, WALL, { maxPdfBytes: small.bytes.byteLength, chunkBytes: 20 * KIB }), "completed");
    assert.deepEqual(h.actions(), ["prepare", "reader", "complete"]);
    assert.equal(h.readers()[0].blob.size, small.bytes.byteLength);
    assert.equal(Object.hasOwn(h.gates()[1], "chunk"), false);
    assert.equal(r2.ranged.length, 0);
  });
});

describe("Jev split-transmission leg: control plane sender guard, sequencing, wall, exceptions", () => {
  const completeStops = async (complete: (n: number) => Response, t: Parameters<typeof lines>[0]) => {
    const seen = lines(t);
    const h = harness({ complete });
    const outcome = await run(new RangeR2(KEY, small.bytes), h, WALL, SMALL_LIMITS);
    return { h, outcome, incomplete: () => seen().find((l) => l.log === "jev_shadow_leg" && l.outcome === "incomplete") };
  };

  it("200 WITH chunkCode null is success: all three chunks complete (the new control plane)", async (t) => {
    const seen = lines(t);
    const h = harness({ complete: () => Response.json({ ok: true, code: "SETTLED", chunkCode: null }) });
    assert.equal(await run(new RangeR2(KEY, small.bytes), h, WALL, SMALL_LIMITS), "completed");
    assert.equal(h.gates().filter((g) => g.action === "complete").length, 3);
    assert.equal(seen().filter((l) => l.log === "jev_gate_call" && l.action === "complete").every((l) => l.chunkCode === null), true);
  });

  it("200 WITHOUT chunkCode (an old Foundation silently ignoring `chunk`): unsupported, incomplete, no later chunk, nothing released (it settled)", async (t) => {
    const r = await completeStops(() => Response.json({ ok: true, code: "SETTLED" }), t);
    assert.equal(r.outcome, "incomplete");
    assert.deepEqual(r.h.actions(), ["prepare", "reader", "complete"]);
    assert.equal(r.incomplete()?.reason, "chunk_unsupported_by_control_plane");
    assert.equal(r.incomplete()?.chunkIndex, 0);
    assert.equal(r.incomplete()?.chunksCompleted, 0);
  });

  it("200 with a chunkCode string (the control plane refused the chunk metadata): incomplete with that code", async (t) => {
    const r = await completeStops(() => Response.json({ ok: true, chunkCode: "CHUNK_OFFSET_MISMATCH" }), t);
    assert.equal(r.outcome, "incomplete");
    assert.deepEqual(r.h.actions(), ["prepare", "reader", "complete"]);
    assert.equal(r.incomplete()?.reason, "chunk_code_CHUNK_OFFSET_MISMATCH");
  });

  const bodyOf = (h: Harness, index: number) => h.gates().filter((g) => g.action === "complete")[index];

  it("422 is final: no retry, and NO release (the control plane already settled the full reserve)", async (t) => {
    const r = await completeStops(() => Response.json({ code: "CHUNK_REJECTED", chunkCode: "CHUNK_PARENT_MISMATCH" }, { status: 422 }), t);
    assert.equal(r.outcome, "incomplete");
    assert.deepEqual(r.h.actions(), ["prepare", "reader", "complete"]);
    assert.equal(r.incomplete()?.reason, "complete_422");
  });

  it("400 WITH a chunkCode (CHUNK_INVALID: refused, settled in full): no release, no fallback", async (t) => {
    const r = await completeStops(() => Response.json({ ok: false, code: "CHUNK_INVALID", chunkCode: "CHUNK_INVALID" }, { status: 400 }), t);
    assert.equal(r.outcome, "incomplete");
    assert.deepEqual(r.h.actions(), ["prepare", "reader", "complete"]);
    assert.equal(r.incomplete()?.reason, "chunk_code_CHUNK_INVALID");
  });

  it("400 WITHOUT a chunkCode (IDENTITY_INVALID / COMPLETE_INVALID: refused before any settle): release, no fallback, no retry", async (t) => {
    const r = await completeStops(() => Response.json({ ok: false, code: "COMPLETE_INVALID" }, { status: 400 }), t);
    assert.equal(r.outcome, "incomplete");
    assert.deepEqual(r.h.actions(), ["prepare", "reader", "complete", "release"]);
    assert.equal(r.incomplete()?.reason, "complete_400_sender_bug");
  });

  it("other 4xx (413): refused before any settle, so release", async (t) => {
    const r = await completeStops(() => new Response("big", { status: 413 }), t);
    assert.deepEqual(r.h.actions(), ["prepare", "reader", "complete", "release"]);
    assert.equal(r.incomplete()?.reason, "complete_http_413");
  });

  it("503 once then success: the complete is retried exactly once for that chunk, and the document completes", async (t) => {
    const seen = lines(t);
    const h = harness({ complete: (n) => (n === 1 ? new Response("busy", { status: 503 }) : Response.json({ ok: true, chunkCode: null })) });
    assert.equal(await run(new RangeR2(KEY, small.bytes), h, WALL, SMALL_LIMITS), "completed");
    const completes = h.gates().filter((g) => g.action === "complete");
    assert.equal(completes.length, 4, "3 chunks + exactly one retry");
    assert.equal(completes[1].inputSha256, completes[2].inputSha256, "the retry is the same chunk");
    assert.equal(seen().filter((l) => l.outcome === "incomplete").length, 0);
  });

  it("503 twice: one retry only, then the full reserve is SETTLED (complete without chunk or receipts, same reservation), never released", async (t) => {
    const r = await completeStops((n) => (n < 2 ? new Response("busy", { status: 503 }) : Response.json({ ok: true })), t);
    assert.equal(r.outcome, "incomplete");
    assert.deepEqual(r.h.actions(), ["prepare", "reader", "complete", "complete", "complete"]);
    const [first, retry, fallback] = [0, 1, 2].map((k) => bodyOf(r.h, k));
    assert.deepEqual(retry, first, "the retry is the same body");
    assert.ok(first.chunk && Object.hasOwn(first, "gateReceipts"));
    assert.equal(Object.hasOwn(fallback, "chunk"), false);
    assert.equal(Object.hasOwn(fallback, "gateReceipts"), false);
    assert.equal(fallback.capReservationId, first.capReservationId);
    assert.equal(fallback.reservedMicro, first.reservedMicro);
    assert.equal(fallback.inputSha256, first.inputSha256);
    assert.equal(r.incomplete()?.reason, "complete_http_503");
  });

  it("500: no retry, settle fallback, no release", async (t) => {
    const r = await completeStops((n) => (n === 0 ? new Response("boom", { status: 500 }) : Response.json({ ok: true })), t);
    assert.deepEqual(r.h.actions(), ["prepare", "reader", "complete", "complete"]);
    assert.equal(Object.hasOwn(bodyOf(r.h, 1), "chunk"), false);
    assert.equal(r.incomplete()?.reason, "complete_http_500");
  });

  it("complete unreachable: settle fallback attempted once, no release; if that fails too the reservation is left to the sweep", async (t) => {
    const seen = lines(t);
    const h = harness({ complete: () => { throw new Error("socket closed"); } });
    assert.equal(await run(new RangeR2(KEY, small.bytes), h, WALL, SMALL_LIMITS), "incomplete");
    assert.deepEqual(h.actions(), ["prepare", "reader", "complete", "complete"]);
    assert.equal(seen().find((l) => l.outcome === "incomplete")?.reason, "complete_unreachable");
  });

  it("receipts the control plane refused (receiptsRefused true) are not a completed chunk: incomplete `receipts_refused`, nothing released", async (t) => {
    const r = await completeStops(() => Response.json({ ok: true, chunkCode: null, receiptsRefused: true, receiptsRecorded: 0 }), t);
    assert.equal(r.outcome, "incomplete");
    assert.deepEqual(r.h.actions(), ["prepare", "reader", "complete"]);
    assert.equal(r.incomplete()?.reason, "receipts_refused");
  });

  it("fewer receipts recorded than were sent: `receipts_refused`; the full count recorded is success", async (t) => {
    const short = await completeStops(() => Response.json({ ok: true, chunkCode: null, receiptsRefused: false, receiptsRecorded: 0 }), t);
    assert.equal(short.incomplete()?.reason, "receipts_refused");
    const fine = harness({ complete: () => Response.json({ ok: true, chunkCode: null, receiptsRefused: false, receiptsRecorded: RECEIPTS.length }) });
    assert.equal(await run(new RangeR2(KEY, small.bytes), fine, WALL, SMALL_LIMITS), "completed");
  });

  it("a 200 with ok:false (the control plane could not settle) is not a completed chunk", async (t) => {
    const r = await completeStops(() => Response.json({ ok: false, chunkCode: null, code: "CAP_STATE" }), t);
    assert.equal(r.incomplete()?.reason, "complete_not_ok");
  });

  it("TAVONEL_JEV_CHUNKED: off (unset, '0', anything but '1') keeps today's skip with reason chunked_disabled and touches nothing; '1' chunks", async (t) => {
    for (const flag of [null, "", "0", "true", "yes"]) {
      const seen = lines(t);
      const r2 = new RangeR2(KEY, small.bytes);
      const h = harness();
      assert.equal(await run(r2, h, WALL, SMALL_LIMITS, flag), "skipped", String(flag));
      assert.equal(h.events.length, 0);
      assert.equal(r2.ranged.length, 0);
      const line = seen().find((l) => l.outcome === "skipped");
      assert.equal(line?.reason, "chunked_disabled");
      assert.equal(line?.byteCap, SMALL_LIMITS.maxPdfBytes);
    }
    const on = harness();
    assert.equal(await run(new RangeR2(KEY, small.bytes), on, WALL, SMALL_LIMITS, "1"), "completed");
    assert.equal(on.readers().length, 3);
  });

  it("chunks are strictly sequential: never two requests in flight, and chunk k+1 is prepared only after chunk k's complete", async () => {
    let inFlight = 0;
    let peak = 0;
    const h = harness();
    const wrapped = (async (url: string | URL | Request, init?: RequestInit) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      try { return await h.fetcher(url, init); } finally { inFlight -= 1; }
    }) as typeof fetch;
    assert.equal(await dispatchJevShadowLeg(envFor(new RangeR2(KEY, small.bytes)), KEY, WALL, wrapped, undefined, undefined, noSleep, SMALL_LIMITS), "completed");
    assert.equal(peak, 1);
    assert.deepEqual(h.actions().filter((a) => a !== "reader"), ["prepare", "complete", "prepare", "complete", "prepare", "complete"]);
  });

  it("wall: a chunk is not started unless the wall left covers 1.5x the slowest finished chunk; reason is `wall`", async (t) => {
    for (const [tookMs, expected] of [[340_000, "incomplete"], [100_000, "completed"]] as const) {
      const seen = lines(t);
      let clock = 5_000_000;
      const nowMock = t.mock.method(Date, "now", () => clock);
      const h = harness({
        reader: async (_n, blob) => {
          clock += tookMs;
          return Response.json({ inputSha256: await sha256DigestHeader(await blob.arrayBuffer()), gateReceipts: RECEIPTS });
        },
      });
      assert.equal(await run(new RangeR2(KEY, small.bytes), h, WALL, SMALL_LIMITS), expected, String(tookMs));
      if (expected === "incomplete") {
        const line = seen().find((l) => l.outcome === "incomplete");
        assert.equal(line?.reason, "continuation_unavailable");
        assert.equal(h.actions().filter((a) => a === "prepare").length, 1);
      }
      nowMock.mock.restore();
    }
  });

  it("an exception while building chunk 1 (digest throws) is an incomplete outcome with a reason, never a silent 'off'", async (t) => {
    const seen = lines(t);
    const real = crypto.subtle.digest.bind(crypto.subtle);
    let large = 0;
    t.mock.method(crypto.subtle, "digest", async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
      if (data instanceof Uint8Array && data.byteLength > 50_000 && ++large === 2) throw new Error("digest exploded");
      return real(algorithm, data);
    });
    const h = harness();
    assert.equal(await run(new RangeR2(KEY, small.bytes), h, WALL, SMALL_LIMITS), "incomplete");
    assert.deepEqual(h.actions(), ["prepare", "reader", "complete"]);
    const line = seen().find((l) => l.log === "jev_shadow_leg" && l.outcome === "incomplete");
    assert.equal(line?.reason, "chunk_build_failed");
    assert.equal(line?.chunkIndex, 1);
    assert.equal(line?.chunksCompleted, 1);
  });

  it("an exception while building chunk 0 is a skip with the reason, before anything is reserved", async (t) => {
    const seen = lines(t);
    const real = crypto.subtle.digest.bind(crypto.subtle);
    t.mock.method(crypto.subtle, "digest", async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
      if (data instanceof Uint8Array && data.byteLength > 50_000) throw new Error("digest exploded");
      return real(algorithm, data);
    });
    const h = harness();
    assert.equal(await run(new RangeR2(KEY, small.bytes), h, WALL, SMALL_LIMITS), "skipped");
    assert.equal(h.events.length, 0);
    assert.equal(seen().find((l) => l.outcome === "skipped")?.reason, "chunk_build_failed");
  });
});

describe("Jev split-transmission leg: wall rule is per page (cand-053 real numbers)", () => {
  /** 87 pages that the planner cuts 52 / 19 / 16 (the real cand-053 plan), found by search; see the plan assertion below. */
  const pages = [...Array(52).fill(19_562), ...Array(19).fill(55_162), ...Array(16).fill(61_682)];
  const real = buildFixturePdf({ imageBytes: pages });
  const limits: JevShadowLegLimits = { maxPdfBytes: Math.floor(real.bytes.byteLength / 2), chunkBytes: Math.ceil(real.bytes.byteLength / 2.5) };

  /** A reader that "takes" `secPerPage` per page of the chunk it is sent, on the mocked clock. */
  const slowReader = (advance: (ms: number) => void, secPerPage: number) => async (_n: { reader: number }, blob: Blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const chunkPages = (await inspectPdf(memorySource(bytes))).parentPageCount;
    advance(Math.round(chunkPages * secPerPage * 1000));
    return Response.json({ inputSha256: await sha256DigestHeader(bytes as Uint8Array<ArrayBuffer>), gateReceipts: RECEIPTS });
  };

  it("the fixture is cut 52 / 19 / 16 like the real run", async () => {
    const h = harness();
    assert.equal(await run(new RangeR2(KEY, real.bytes), h, WALL, limits), "completed");
    const sizes = await Promise.all(h.readers().map(async (r) => (await inspectPdf(memorySource(new Uint8Array(await r.blob.arrayBuffer())))).parentPageCount));
    assert.deepEqual(sizes, [52, 19, 16]);
  });

  it("real run: chunk 0 (52 pages) took 272 s, the leg began 140 s into the 900 s wall: chunks 1 and 2 DO start and the document completes", async (t) => {
    const seen = lines(t);
    let clock = 9_000_000;
    t.mock.method(Date, "now", () => clock);
    const h = harness({ reader: slowReader((ms) => { clock += ms; }, 272 / 52) });
    const wallLeft = 900_000 - 140_000;
    assert.equal(await run(new RangeR2(KEY, real.bytes), h, wallLeft, limits), "completed");
    assert.equal(h.readers().length, 3);
    assert.equal(seen().filter((l) => l.outcome === "incomplete").length, 0);
    // The arithmetic the comment in ocr.ts documents: the default 7 s/page does not by itself refuse chunk 0 (546 s <= 700 s).
    assert.ok(7 * 52 * 1.5 <= wallLeft - JEV_SHADOW_WALL_MARGIN_MS);
  });

  it("a slow reader (12 s/page) stops the leg with `wall` before a chunk it cannot finish; nothing of that chunk is prepared", async (t) => {
    const seen = lines(t);
    let clock = 9_000_000;
    t.mock.method(Date, "now", () => clock);
    const h = harness({ reader: slowReader((ms) => { clock += ms; }, 12) });
    assert.equal(await run(new RangeR2(KEY, real.bytes), h, 840_000, limits), "incomplete");
    assert.equal(h.readers().length, 1, "only chunk 0 ran (624 s)");
    assert.equal(h.actions().filter((a) => a === "prepare").length, 1);
    const line = seen().find((l) => l.outcome === "incomplete");
    assert.equal(line?.reason, "continuation_unavailable");
    assert.equal(line?.chunkIndex, 1);
    assert.equal(line?.chunksCompleted, 1);
  });

  it("before anything is measured, the default rate refuses chunk 0 only when even 7 s/page x 1.5 cannot fit: nothing is started (no continuation producer here: incomplete, continuation_unavailable)", async (t) => {
    const seen = lines(t);
    const h = harness();
    // 52 pages x 7 s x 1.5 = 546 s needed after the 60 s margin: 600 s of wall left is not enough.
    assert.equal(await run(new RangeR2(KEY, real.bytes), h, 600_000, limits), "incomplete");
    assert.equal(h.events.length, 0);
    assert.equal(seen().find((l) => l.outcome === "incomplete")?.reason, "continuation_unavailable");
  });
});

describe("Jev split-transmission leg at cand-053 scale (41.9 MiB, 87 pages, production constants)", () => {
  let big: Fixture | undefined;
  const bigPdf = () => (big ??= buildFixturePdf({ imageBytes: Array.from({ length: 87 }, () => 505_000) }));

  it("constants: the single-request cap stays 31 MiB; chunks are at most 17 MiB", () => {
    assert.equal(JEV_SHADOW_MAX_PDF_BYTES, 31 * MIB);
    assert.equal(JEV_SHADOW_CHUNK_BYTES, 17 * MIB);
  });

  it("a ~41.9 MiB parent is NOT skipped any more: three rounds, each <= 17 MiB, offsets contiguous over 87 pages", async () => {
    const fixture = bigPdf();
    assert.ok(fixture.bytes.byteLength > 41 * MIB && fixture.bytes.byteLength < 43 * MIB, String(fixture.bytes.byteLength));
    const r2 = new RangeR2(KEY, fixture.bytes);
    const h = harness();
    // Defaults: no limits override. The old code returned "skipped" for this input with zero gate and zero reader calls.
    assert.equal(await run(r2, h), "completed");
    assert.equal(h.readers().length, 3);
    const completes = h.gates().filter((g) => g.action === "complete");
    assert.deepEqual(completes.map((c) => (c.chunk as Record<string, number>).index), [0, 1, 2]);
    let pages = 0;
    for (const [index, complete] of completes.entries()) {
      const chunk = complete.chunk as Record<string, unknown>;
      assert.equal(chunk.count, 3);
      assert.equal(chunk.pageOffset, pages);
      assert.equal(chunk.parentPageCount, 87);
      const size = h.readers()[index].blob.size;
      assert.ok(size <= 17 * MIB, `chunk ${index} is ${size}`);
      pages += (await inspectPdf(memorySource(new Uint8Array(await h.readers()[index].blob.arrayBuffer())))).parentPageCount;
    }
    assert.equal(pages, 87);
    assert.equal(r2.wholeArrayBuffers, 0);
  });
});
