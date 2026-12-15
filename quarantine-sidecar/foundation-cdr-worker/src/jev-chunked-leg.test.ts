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

function envFor(r2: RangeR2): OcrDispatchEnv {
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
} = {}): Harness {
  const events: Event[] = [];
  let prepares = 0;
  let readers = 0;
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href === GATE_URL) {
      const body = JSON.parse(init?.body as string) as Record<string, unknown>;
      events.push({ kind: "gate", body });
      if (body.action === "prepare") {
        prepares += 1;
        return options.prepare?.(prepares - 1) ?? Response.json({ kind: "gate", headers: GATE_HEADERS, capReservationId: `res-${prepares}`, reservedMicro: 1000 });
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
const run = (r2: RangeR2, h: Harness, wall = WALL, limits?: JevShadowLegLimits) =>
  dispatchJevShadowLeg(envFor(r2), KEY, wall, h.fetcher, undefined, undefined, noSleep, limits);

/** 30 pages of 6-16 KiB images; limits chosen so the plan is 3 chunks. */
const small = buildFixturePdf({ imageBytes: Array.from({ length: 30 }, (_, page) => 6 * KIB + ((page * 7919) % 11) * KIB) });
const SMALL_LIMITS: JevShadowLegLimits = { maxPdfBytes: Math.floor(small.bytes.byteLength / 2), chunkBytes: Math.ceil(small.bytes.byteLength / 3) + 6 * KIB };

const lines = (t: { mock: { method: typeof import("node:test").mock.method } }) => {
  const log = t.mock.method(console, "log", () => {});
  return () => log.mock.calls.map((call) => JSON.parse(String(call.arguments[0])) as Record<string, unknown>);
};

describe("Jev split-transmission leg (small-cap override)", () => {
  it("3 chunks: exactly three prepare/post/complete rounds, in order, with the contract's chunk metadata", async () => {
    const r2 = new RangeR2(KEY, small.bytes);
    const h = harness();
    const parentSha256 = await sha256DigestHeader(small.bytes as Uint8Array<ArrayBuffer>);
    const outcome = await run(r2, h, WALL, SMALL_LIMITS);
    assert.equal(outcome, "completed");
    assert.deepEqual(h.actions(), ["prepare", "reader", "complete", "prepare", "reader", "complete", "prepare", "reader", "complete"]);
    const prepares = h.gates().filter((g) => g.action === "prepare");
    const completes = h.gates().filter((g) => g.action === "complete");
    assert.equal(completes.length, 3);
    let pageOffset = 0;
    const requestIds = new Set<string>();
    const reservations = new Set<unknown>();
    for (const [index, complete] of completes.entries()) {
      const chunk = complete.chunk as Record<string, unknown>;
      assert.deepEqual(Object.keys(chunk).sort(), ["chunkSha256", "count", "index", "pageOffset", "parentPageCount", "parentSha256"]);
      assert.equal(chunk.index, index);
      assert.equal(chunk.count, 3);
      assert.equal(chunk.pageOffset, pageOffset);
      assert.equal(chunk.parentSha256, parentSha256, "streamed parent digest equals the digest of the whole file");
      assert.equal(chunk.parentPageCount, 30);
      // chunkSha256 == the digest sent as inputSha256 == what the reader was bound to == the bytes it actually got.
      assert.equal(chunk.chunkSha256, complete.inputSha256);
      assert.equal(prepares[index].inputSha256, chunk.chunkSha256);
      const reader = h.readers()[index];
      assert.equal(reader.headers.get("x-tavonel-input-sha256"), chunk.chunkSha256);
      assert.equal(await sha256DigestHeader(await reader.blob.arrayBuffer()), chunk.chunkSha256);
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
    assert.equal(await run(r2, h, wall, SMALL_LIMITS), "skipped");
    assert.equal(h.events.length, 0);
    assert.equal(seen().find((l) => l.outcome === "skipped")?.reason, "wall_insufficient_for_chunks");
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
    assert.equal(seen().find((l) => l.outcome === "incomplete")?.reason, "wall_exhausted");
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
