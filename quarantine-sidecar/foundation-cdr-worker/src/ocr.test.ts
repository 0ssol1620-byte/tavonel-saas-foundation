import { sha256DigestHeader } from "./hmac";
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { ocrPageRangeSiblingKey, ocrSiblingKey } from "./keys";
import {
  dispatchOcrAfterSanitize,
  OcrEvidenceRetryableError,
  isForbiddenOcrUrl,
  looksLikeFoundationOcrUrl,
  OCR_FAILURE_CATEGORY,
  OCR_REQUEST_TIMEOUT_MS,
  ocrFailureKind,
  ocrBounds,
  ocrPageRangeSize,
  qualifyOcrResult,
  shouldDispatchOcr,
  type OcrDispatchEnv,
  type OcrFailureCode,
} from "./ocr";

const FOUNDATION_OCR = "https://tavonel-foundation-ocr.example/v1/ocr";
const IMMUTABLE = "immutable/ws_pilot/ws_pilot/doc_1/abcdabcdabcdabcdabcdabcdabcdabcd/sanitized.pdf";
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4 sanitized-fixture");

function ocrPayload(inputSha256: string) {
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
  };
}

class FakeR2 {
  readonly objects = new Map<string, Uint8Array>();
  readonly puts: string[] = [];

  constructor(initial?: Record<string, Uint8Array>) {
    for (const [key, bytes] of Object.entries(initial || {})) {
      this.objects.set(key, bytes);
    }
  }

  async get(key: string) {
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    return {
      arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
    };
  }

  async put(key: string, value: ArrayBuffer | Uint8Array) {
    this.puts.push(key);
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    this.objects.set(key, bytes);
    return { etag: "new" };
  }
}

function envFor(r2: FakeR2, overrides: Partial<OcrDispatchEnv> = {}): OcrDispatchEnv {
  return {
    FOUNDATION_QUARANTINE: r2,
    FOUNDATION_R2_BUCKET: "tavonel-saas-foundation-quarantine",
    FOUNDATION_OCR_URL: "",
    ...overrides,
  };
}

describe("OCR sibling key shape", () => {
  it("replaces sanitized.pdf with ocr.json under the same immutable prefix", () => {
    assert.equal(
      ocrSiblingKey(IMMUTABLE),
      "immutable/ws_pilot/ws_pilot/doc_1/abcdabcdabcdabcdabcdabcdabcdabcd/ocr.json",
    );
  });
});

describe("fictional OCR v3 recognition conflicts", () => {
  it("qualifies the paired originals and refuses malformed or downgraded evidence", async () => {
    const digest = await sha256DigestHeader(new TextEncoder().encode("%PDF-1.4\nfictional source only"));
    const polygonA = [[10, 20], [110, 20], [110, 40], [10, 40]];
    const polygonB = [[11, 20], [111, 20], [111, 40], [11, 40]];
    const conflict = {
      sourceSha256: digest, regionId: "fictional-label-1", pageIndex0: 0,
      bbox1000: [50, 200, 550, 400], candidates: [
        { engineId: "general-ppocrv6", modelSha256: "sha256:6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884", text: "FICTIONAL-A", confidence: 0.71, polygon: polygonA },
        { engineId: "korean-ppocrv5", modelSha256: "sha256:cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b", text: "FICTIONAL-B", confidence: 0.69, polygon: polygonB },
      ],
    };
    const region = {
      regionId: "fictional-label-1", pageIndex0: 0, pageNumber1: 1, order: 0,
      blockType: "paragraph", text: "FICTIONAL-A", bbox1000: [50, 200, 550, 400],
      confidence: 0.71, authority: "informal", recognitionConflict: conflict,
    };
    const valid = {
      schemaVersion: "tavonel.ocr_result.v3", status: "ok", text: region.text,
      pageCount: 1, inputSha256: digest, regions: [region], recognitionConflictCount: 1,
    };
    assert.ok(qualifyOcrResult(valid, digest));
    const negatives: Array<(value: typeof valid) => void> = [
      (x) => { Reflect.deleteProperty(x.regions[0], "recognitionConflict"); },
      (x) => { x.recognitionConflictCount = 0; },
      (x) => { x.schemaVersion = "tavonel.ocr_result.v2"; },
      (x) => { x.inputSha256 = `sha256:${"b".repeat(64)}`; },
      (x) => { x.regions[0].recognitionConflict.sourceSha256 = `sha256:${"b".repeat(64)}`; },
      (x) => { x.regions[0].recognitionConflict.bbox1000[0] = 51; },
      (x) => { x.regions[0].recognitionConflict.candidates[0].engineId = "korean-ppocrv5"; },
      (x) => { x.regions[0].recognitionConflict.candidates[1].modelSha256 = `sha256:${"c".repeat(64)}`; },
      (x) => { Object.assign(x.regions[0].recognitionConflict.candidates[0].polygon[0], { 0: "bad" }); },
      (x) => { x.regions[0].recognitionConflict.candidates[1].polygon = [[500, 500], [600, 500], [600, 520], [500, 520]]; },
      (x) => { x.regions[0].confidence = 0.72; },
      (x) => { x.regions[0].text = "FICTIONAL-C"; x.text = "FICTIONAL-C"; },
      (x) => { Object.assign(x.regions[0], { unregistered: 1 }); },
      (x) => { Object.assign(x, { unregistered: 1 }); },
      (x) => { Object.assign(x.regions[0].recognitionConflict.candidates[0], { unregistered: 1 }); },
    ];
    for (const [index, mutate] of negatives.entries()) {
      const bad = structuredClone(valid);
      mutate(bad);
      assert.equal(Boolean(qualifyOcrResult(bad, digest)), false, `invalid case ${index}`);
    }
    const cleanV2 = structuredClone(valid);
    cleanV2.schemaVersion = "tavonel.ocr_result.v2";
    Reflect.deleteProperty(cleanV2.regions[0], "recognitionConflict");
    Reflect.deleteProperty(cleanV2, "recognitionConflictCount");
    assert.ok(qualifyOcrResult(cleanV2, digest));
    const cleanV3 = { ...cleanV2, schemaVersion: "tavonel.ocr_result.v3", recognitionConflictCount: 0 };
    assert.ok(qualifyOcrResult(cleanV3, digest));
  });
});

describe("Foundation OCR URL guards", () => {
  it("refuses production CDR and prod buckets in the URL", () => {
    assert.equal(isForbiddenOcrUrl("https://tavonel-pdf-cdr.example.run.app/v1/ocr"), true);
    assert.equal(looksLikeFoundationOcrUrl("https://tavonel-pdf-cdr.example.run.app/v1/ocr"), false);
    assert.equal(looksLikeFoundationOcrUrl("https://tavonel-prod-quarantine.example/v1/ocr"), false);
    assert.equal(looksLikeFoundationOcrUrl(FOUNDATION_OCR), true);
    assert.equal(shouldDispatchOcr(""), false);
    assert.equal(shouldDispatchOcr(undefined), false);
  });
});

describe("dispatchOcrAfterSanitize", () => {
  it("allows a cold start while staying below the approved execution ceiling", () => {
    assert.equal(OCR_REQUEST_TIMEOUT_MS, 85_000);
    assert.ok(OCR_REQUEST_TIMEOUT_MS < 90_000);
  });

  it("skips OCR when FOUNDATION_OCR_URL is unset and does not PUT ocr.json", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    let fetched = 0;
    const result = await dispatchOcrAfterSanitize(envFor(r2), IMMUTABLE, async () => {
      fetched += 1;
      return new Response("no");
    });
    assert.equal(result.status, "skipped");
    assert.equal(fetched, 0);
    assert.equal(r2.puts.length, 0);
    assert.equal(r2.objects.has(ocrSiblingKey(IMMUTABLE)), false);
  });

  it("refuses a production OCR URL without fetching it", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    let fetched = 0;
    const result = await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: "https://tavonel-pdf-cdr.example/v1/ocr" }),
      IMMUTABLE,
      async () => {
        fetched += 1;
        return new Response("no");
      },
    );
    assert.equal(result.status, "skipped");
    assert.equal(fetched, 0);
  });

  it("POSTs the immutable PDF and writes sibling ocr.json create-once", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const result = await dispatchOcrAfterSanitize(
      envFor(r2, {
        FOUNDATION_OCR_URL: FOUNDATION_OCR,
        TAVONEL_OCR_HMAC: "foundation-ocr-hmac-fixture-secret-ok",
      }),
      IMMUTABLE,
      async (input, init) => {
        assert.equal(String(input), FOUNDATION_OCR);
        assert.equal(init?.method, "POST");
        assert.ok(init?.signal instanceof AbortSignal);
        const body = init?.body;
        assert.ok(body instanceof FormData);
        assert.ok(body.get("source"));
        const inputSha256 = new Headers(init?.headers).get("x-tavonel-input-sha256")!;
        return new Response(
          JSON.stringify(ocrPayload(inputSha256)),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );
    const expectedKey = ocrSiblingKey(IMMUTABLE);
    assert.equal(result.status, "written");
    assert.equal(result.key, expectedKey);
    assert.equal(r2.puts[0], expectedKey);
    const stored = JSON.parse(new TextDecoder().decode(r2.objects.get(expectedKey)));
    assert.equal(stored.status, "ok");
    assert.equal(stored.schemaVersion, "tavonel.ocr_result.v2");
    assert.equal(stored.text, "TAVONEL OCR");
    assert.equal(stored.pageCount, 1);
    assert.equal(stored.sourceImmutableKey, IMMUTABLE);
    assert.equal(typeof stored.inputSha256, "string");
    assert.deepEqual(stored.regions[0].bbox1000, [100, 100, 900, 200]);
    assert.equal(Object.prototype.hasOwnProperty.call(stored, "pdf"), false);
  });

  it("fails closed on a forged OCR digest and does not write ocr.json", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const payload = ocrPayload(`sha256:${"0".repeat(64)}`);
    const result = await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async () => Response.json(payload),
    );
    assert.equal(result.status, "failed");
    assert.equal(result.reasonCode, "OCR_RESPONSE_INVALID");
    assert.equal(r2.puts.length, 0);
  });

  it("bounds an unavailable GPU request and returns an operator-review code", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    // Asserting inside the fetcher would be swallowed by the transport catch, so the reason is checked after.
    let abortReason: unknown;
    const result = await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      (_input, init) => new Promise<Response>((_resolve, reject) => {
        const socket = setTimeout(() => reject(new Error("the request timeout never fired")), 1_000);
        init?.signal?.addEventListener("abort", () => { clearTimeout(socket); abortReason = init.signal?.reason; reject(abortReason); });
      }),
      () => new Date("2026-08-29T00:00:00Z"),
      () => "fixture-timeout-request",
      5,
    );
    assert.equal((abortReason as Error | undefined)?.name, "TimeoutError");
    assert.equal(result.status, "failed");
    assert.equal(result.reasonCode, "OCR_TIMEOUT_OR_NETWORK");
    assert.equal(result.requestId, "fixture-timeout-request");
    assert.equal(r2.puts.length, 0);
  });
});

describe("OCR result contract", () => {
  it("rejects fabricated or degenerate region coordinates", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const valid = ocrPayload(digest);
    assert.ok(qualifyOcrResult(valid, digest));
    assert.equal(qualifyOcrResult({
      ...valid,
      regions: [{ ...valid.regions[0], bbox1000: [100, 100, 100, 200] }],
    }, digest), null);
  });
});

/*
 * The streamed read.
 *
 * The risk the stream introduces is that it becomes a second, weaker way into the same write: a
 * path where a partial or unqualified answer reaches `ocr.json`, or where the progress object --
 * which is mutable and is not evidence -- starts being treated as if it were. These tests hold
 * the boundary: the result still goes through the same qualifier, `ocr.json` is still written
 * create-once, and a stream that never delivers a result writes nothing at all.
 */
describe("dispatchOcrAfterSanitize · streamed reading", () => {
  const PROGRESS = "immutable/ws_pilot/ws_pilot/doc_1/abcdabcdabcdabcdabcdabcdabcdabcd/ocr-progress.json";
  const OCR_JSON = ocrSiblingKey(IMMUTABLE);
  const NL = String.fromCharCode(10);

  function page(pageNumber1: number, pageCount: number, regionCount = 2) {
    return {
      schemaVersion: "tavonel.ocr_progress.v1",
      type: "page",
      pageNumber1,
      pageCount,
      path: "raster",
      regionCount,
      meanConfidence: 0.82,
      boxes: Array.from({ length: regionCount }, (_unused, index) => ({
        bbox1000: [100, 100 + index * 40, 900, 130 + index * 40],
        confidence: 0.8,
        text: `line ${index + 1} on page ${pageNumber1}`,
        regionId: `ocr-p${String(pageNumber1).padStart(4, "0")}-l${String(index + 1).padStart(5, "0")}`,
      })),
    };
  }

  function ndjson(lines: unknown[]) {
    return new Response(lines.map((line) => JSON.stringify(line)).join(NL) + NL, {
      headers: { "content-type": "application/x-ndjson" },
    });
  }

  function readProgress(r2: FakeR2) {
    const bytes = r2.objects.get(PROGRESS);
    return bytes ? JSON.parse(new TextDecoder().decode(bytes)) : null;
  }

  it("asks for the stream and still writes ocr.json from the final line", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    let sentAccept = "";
    const result = await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async (_url, init) => {
        sentAccept = String((init?.headers as Record<string, string>)?.accept ?? "");
        const digest = String((init?.headers as Record<string, string>)["x-tavonel-input-sha256"]);
        return ndjson([page(1, 3), page(2, 3), page(3, 3), ocrPayload(digest)]);
      },
    );
    assert.ok(sentAccept.includes("application/x-ndjson"));
    assert.equal(result.status, "written");
    assert.equal(result.key, OCR_JSON);
    const written = JSON.parse(new TextDecoder().decode(r2.objects.get(OCR_JSON)!));
    assert.equal(written.schemaVersion, "tavonel.ocr_result.v2");
    assert.equal(written.pageCount, 1);
    assert.equal(written.sourceImmutableKey, IMMUTABLE);
  });

  it("reports the read as it happens, and marks it read only at the end", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async (_url, init) => {
        const digest = String((init?.headers as Record<string, string>)["x-tavonel-input-sha256"]);
        return ndjson([page(1, 3, 2), page(2, 3, 4), page(3, 3, 1), ocrPayload(digest)]);
      },
    );
    // One write per page, plus the final one.
    assert.equal(r2.puts.filter((key) => key === PROGRESS).length, 4);
    const progress = readProgress(r2);
    assert.equal(progress.state, "read");
    assert.equal(progress.pagesRead, 3);
    assert.equal(progress.pageCount, 3);
    assert.equal(progress.regionsFound, 7);
    assert.equal(progress.sourceImmutableKey, IMMUTABLE);
  });

  /*
   * This test replaces one that asserted the opposite.
   *
   * The first version of the progress object deliberately carried no text, on the reasoning that
   * showing the document body anywhere new was a risk. That was too broad: the object is written
   * by this worker to the bucket and read by the browser from the bucket with a signed URL, so
   * the text goes from the customer's storage to the customer's screen and the application server
   * is not on that path. The promise the product makes is about the application server, and it
   * still holds.
   *
   * So the guard moved rather than disappeared. What must stay true is that the object remains a
   * bounded view and not a second copy of the document: only a rolling window of pages is kept.
   */
  it("keeps the read text, but only a bounded window of it", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async (_url, init) => {
        const digest = String((init?.headers as Record<string, string>)["x-tavonel-input-sha256"]);
        const pages = Array.from({ length: 40 }, (_unused, index) => page(index + 1, 40, 2));
        return ndjson([...pages, ocrPayload(digest)]);
      },
    );
    const progress = readProgress(r2);
    // Every page was counted...
    assert.equal(progress.pagesRead, 40);
    assert.equal(progress.regionsFound, 80);
    // ...but the object holds only the recent window, so it cannot become the document.
    assert.ok(progress.pages.length <= 12, `retained ${progress.pages.length} pages`);
    assert.equal(progress.pages.at(-1).pageNumber1, 40);
    // The text that is retained is the text that was read.
    assert.equal(progress.pages.at(-1).boxes[0].text, "line 1 on page 40");
    assert.ok(progress.pages.at(-1).boxes[0].regionId.startsWith("ocr-p0040"));
  });

  it("truncates an unreasonably long line rather than storing it whole", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async (_url, init) => {
        const digest = String((init?.headers as Record<string, string>)["x-tavonel-input-sha256"]);
        const long = { ...page(1, 1, 1) };
        long.boxes = [{ bbox1000: [1, 1, 999, 50], confidence: 0.9, text: "x".repeat(5000), regionId: "r1" }];
        return ndjson([long, ocrPayload(digest)]);
      },
    );
    assert.equal(readProgress(r2).pages[0].boxes[0].text.length, 400);
  });

  it("writes nothing when the stream ends without a result", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const result = await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async () => ndjson([page(1, 2), page(2, 2)]),
    );
    assert.equal(result.status, "failed");
    assert.equal(result.reasonCode, "OCR_RESPONSE_INVALID");
    assert.equal(r2.objects.has(OCR_JSON), false);
  });

  it("writes nothing when the final line is for a different document", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const result = await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async () => ndjson([page(1, 1), ocrPayload(`sha256:${"c".repeat(64)}`)]),
    );
    assert.equal(result.status, "failed");
    assert.equal(result.reasonCode, "OCR_RESPONSE_INVALID");
    assert.equal(r2.objects.has(OCR_JSON), false);
  });

  it("ignores malformed progress lines rather than failing the read", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const result = await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async (_url, init) => {
        const digest = String((init?.headers as Record<string, string>)["x-tavonel-input-sha256"]);
        const body = [
          JSON.stringify(page(1, 2)),
          "{ not json",
          JSON.stringify({ schemaVersion: "tavonel.ocr_progress.v1", type: "page", pageNumber1: 9, pageCount: 2 }),
          JSON.stringify(page(2, 2)),
          JSON.stringify(ocrPayload(digest)),
        ].join(NL);
        return new Response(body + NL, { headers: { "content-type": "application/x-ndjson" } });
      },
    );
    assert.equal(result.status, "written");
    assert.equal(readProgress(r2).pagesRead, 2);
  });

  it("still reads a worker that answers with plain JSON", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const result = await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async (_url, init) => {
        const digest = String((init?.headers as Record<string, string>)["x-tavonel-input-sha256"]);
        return Response.json(ocrPayload(digest));
      },
    );
    assert.equal(result.status, "written");
    // No stream, so nothing claimed a live read.
    assert.equal(r2.objects.has(PROGRESS), false);
  });

  /*
   * The dangerous ordering. A page line arriving after the result must not become the answer --
   * and a page line must never be able to *be* an answer. Without this, a worker that flushed one
   * more page after its result would silently write nothing, or worse, write a page as a result.
   */
  it("refuses a page line as the result, whatever order it arrives in", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const result = await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async (_url, init) => {
        const digest = String((init?.headers as Record<string, string>)["x-tavonel-input-sha256"]);
        return ndjson([page(1, 2), ocrPayload(digest), page(2, 2)]);
      },
    );
    // The result still stands: a page is a report, never an answer.
    assert.equal(result.status, "written");
    const written = JSON.parse(new TextDecoder().decode(r2.objects.get(OCR_JSON)!));
    assert.equal(written.schemaVersion, "tavonel.ocr_result.v2");
  });

  it("refuses an invalid existing ocr.json without a provider call or overwrite", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES, [OCR_JSON]: new TextEncoder().encode("{}") });
    let fetched = 0;
    const result = await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async () => { fetched += 1; return ndjson([]); },
    );
    assert.equal(result.status, "failed");
    assert.equal(result.reasonCode, "OCR_PERSISTED_RESULT_INVALID");
    assert.equal(fetched, 0);
    assert.equal(r2.puts.length, 0);
  });
});

/*
 * Operational failure and semantic failure are different problems.
 *
 * The rule under test is one sentence: a request that never produced an answer costs nothing and
 * decides nothing. Everything else here is that sentence applied to each way a request can fail.
 */
describe("OCR failure taxonomy", () => {
  it("classifies every failure code, and borrows the scheduler's category names", () => {
    const codes: OcrFailureCode[] = [
      "OCR_REVIEW_ALREADY_EXISTS",
      "OCR_SOURCE_MISSING",
      "OCR_SOURCE_EMPTY",
      "OCR_TIMEOUT_OR_NETWORK",
      "OCR_HTTP_UNAVAILABLE",
      "OCR_HTTP_REJECTED",
      "OCR_RESPONSE_NOT_JSON",
      "OCR_RESPONSE_INVALID",
      "OCR_PERSISTED_RESULT_INVALID",
      "OCR_RESULT_WRITE_FAILED",
      "OCR_PAGES_INCOMPLETE",
    ];
    assert.deepEqual(Object.keys(OCR_FAILURE_CATEGORY).sort(), [...codes].sort());

    /*
     * The category names are not ours to invent.
     *
     * 'core-integration/services/scheduler/src/akc_scheduler/retry_policy.py:8-24' already names
     * every category a provider or worker failure can fall into, with a strategy and a bounded
     * backoff for each. They are transliterated here rather than read from that tree, the same
     * way 'shared/uskcEnums.ts' transliterates the frozen contract: the two repositories deploy
     * separately and this test has to run in a checkout of one of them.
     */
    const SCHEDULER_RETRY_CATEGORIES = [
      "provider_429", "provider_5xx", "download_timeout", "gpu_oom", "invalid_output",
      "unsupported_file", "default",
    ];
    for (const { retryCategory } of Object.values(OCR_FAILURE_CATEGORY)) {
      assert.equal(
        SCHEDULER_RETRY_CATEGORIES.includes(retryCategory),
        true,
        String(retryCategory) + " is not a category retry_policy.py defines",
      );
    }
  });

  it("treats an unavailable endpoint as transport: nothing charged, nothing decided", async () => {
    for (const [status, code] of [[503, "OCR_HTTP_UNAVAILABLE"], [429, "OCR_HTTP_UNAVAILABLE"], [500, "OCR_HTTP_UNAVAILABLE"]] as const) {
      const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
      const result = await dispatchOcrAfterSanitize(
        envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
        IMMUTABLE,
        async () => new Response("no", { status }),
      );
      assert.equal(result.reasonCode, code);
      assert.equal(result.computeCredits, 0);
      assert.equal(ocrFailureKind(result.reasonCode), "transport");
    }
  });

  it("charges nothing when the request never reached the reader", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const result = await dispatchOcrAfterSanitize(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async () => { throw new DOMException("The operation was aborted.", "TimeoutError"); },
    );
    assert.equal(result.reasonCode, "OCR_TIMEOUT_OR_NETWORK");
    assert.equal(result.computeCredits, 0);
    assert.equal(ocrFailureKind(result.reasonCode), "transport");
  });

  it("still charges, and still stops, when the reader answered and the answer did not hold", async () => {
    const refused = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const rejected = await dispatchOcrAfterSanitize(
      envFor(refused, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async () => new Response("this document was refused", { status: 422 }),
    );
    assert.equal(rejected.reasonCode, "OCR_HTTP_REJECTED");
    assert.equal(rejected.computeCredits, 2);
    assert.equal(ocrFailureKind(rejected.reasonCode), "semantic");

    const malformed = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const invalid = await dispatchOcrAfterSanitize(
      envFor(malformed, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      IMMUTABLE,
      async () => Response.json({ schemaVersion: "tavonel.ocr_result.v2", status: "ok" }),
    );
    assert.equal(invalid.reasonCode, "OCR_RESPONSE_INVALID");
    assert.equal(invalid.computeCredits, 2);
    assert.equal(ocrFailureKind(invalid.reasonCode), "semantic");
  });
});

const encodePersistedFixture = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
async function persistedOcrFixture() {
  const pdf = new TextEncoder().encode("synthetic PDF bytes");
  const inputSha256 = await sha256DigestHeader(pdf);
  const key = `immutable/pilot-safe/pilot-safe/doc/${inputSha256.slice(7)}/sanitized.pdf`;
  const ocrKey = key.replace("sanitized.pdf", "ocr.json");
  const payload = { schemaVersion: "tavonel.ocr_result.v2", status: "ok", text: "synthetic", pageCount: 1,
    inputSha256, sourceImmutableKey: key, regions: [{ regionId: "p1", pageIndex0: 0, pageNumber1: 1,
      order: 0, blockType: "paragraph", text: "synthetic", bbox1000: [0, 0, 100, 100], confidence: 1, authority: "unknown" }] };
  const objects = new Map([[key,pdf]]); let calls=0;
  const env: OcrDispatchEnv = { FOUNDATION_OCR_URL: "https://foundation-ocr.example/v1/ocr",
    FOUNDATION_R2_BUCKET: "foundation-quarantine", FOUNDATION_QUARANTINE: {
      get: async key => { const bytes = objects.get(key); return bytes ? { size: bytes.length, arrayBuffer: async () => bytes.slice().buffer } : null; },
      put: async (key,value) => { objects.set(key,new Uint8Array(value));return {}; },
    } };
  const run = () => dispatchOcrAfterSanitize(env,key,async () => { calls++; return Response.json(payload); });
  return {env,objects,key,ocrKey,payload,run,calls:()=>calls};
}
describe("persisted OCR source validation", () => {
  for (const stage of ["existence-get", "source-get", "source-body"] as const) {
    it(`keeps ${stage} storage failure retryable before provider dispatch`, async () => {
      const f = await persistedOcrFixture();
      const get = f.env.FOUNDATION_QUARANTINE.get;
      f.env.FOUNDATION_QUARANTINE.get = async key => {
        if (stage === "existence-get" && key === f.ocrKey) throw new Error("synthetic R2 GET failure");
        if (stage === "source-get" && key === f.key) throw new Error("synthetic source GET failure");
        const object = await get(key);
        return stage === "source-body" && key === f.key && object
          ? { ...object, arrayBuffer: async () => { throw new Error("synthetic body-read failure"); } } : object;
      };
      await assert.rejects(f.run, OcrEvidenceRetryableError);
      assert.equal(f.calls(), 0);
    });
  }
  it("reads and digests the persisted bytes on fresh and crash replay paths", async () => {
    const f=await persistedOcrFixture(); const first=await f.run(); const replay=await f.run();
    assert.equal(first.status,"written"); assert.equal(replay.status,"exists");
    assert.equal(first.outputSha256,await sha256DigestHeader(f.objects.get(f.ocrKey)!));
    assert.equal(replay.outputSha256,first.outputSha256); assert.equal(replay.observedPageCount,1);
    assert.equal(f.calls(),1);
  });
  it("rejects malformed, wrong-key and wrong-input existing objects without paying a provider", async () => {
    for(const patch of [{},{sourceImmutableKey:"foreign"},{inputSha256:`sha256:${"f".repeat(64)}`}]) {
      const f=await persistedOcrFixture();f.objects.set(f.ocrKey,encodePersistedFixture(Object.keys(patch).length ? {...f.payload,...patch}:patch));
      assert.equal((await f.run()).reasonCode,"OCR_PERSISTED_RESULT_INVALID");assert.equal(f.calls(),0);
    }
  });
  it("validates the actual winner for both thrown and null conditional-write conflicts", async () => {
    for(const thrown of [false,true]) {
      const f=await persistedOcrFixture();f.env.FOUNDATION_QUARANTINE.put=async key=>{
        f.objects.set(key,encodePersistedFixture({...f.payload,sourceImmutableKey:"foreign"}));
        if(thrown)throw new Error("precondition conflict");return null;
      };
      assert.equal((await f.run()).reasonCode,"OCR_PERSISTED_RESULT_INVALID");
    }
  });
  it("uses a valid winner's digest rather than the candidate serialization", async () => {
    const f=await persistedOcrFixture();const winner=new TextEncoder().encode(JSON.stringify(f.payload,null,2));
    f.env.FOUNDATION_QUARANTINE.put=async key=>{f.objects.set(key,winner);throw new Error("already exists");};
    const result=await f.run();assert.equal(result.status,"exists");
    assert.equal(result.outputSha256,await sha256DigestHeader(winner));
  });
  it("keeps unavailable post-write evidence retryable", async () => {
    const f=await persistedOcrFixture();f.env.FOUNDATION_QUARANTINE.put=async()=>null;
    await assert.rejects(f.run,OcrEvidenceRetryableError);
    assert.equal(f.calls(),1);
  });
  it("rejects oversized persisted evidence before loading its bytes", async () => {
    const f=await persistedOcrFixture();let loaded=0;const get=f.env.FOUNDATION_QUARANTINE.get;
    f.env.FOUNDATION_QUARANTINE.get=async key=>key===f.ocrKey
      ? {size:24*1024*1024+1,arrayBuffer:async()=>{loaded++;return new ArrayBuffer(0);}} : get(key);
    assert.equal((await f.run()).reasonCode,"OCR_PERSISTED_RESULT_INVALID");
    assert.equal(loaded,0);assert.equal(f.calls(),0);
  });
});

/*
 * Page-range reading (table/limits design 2026-10-17, A4.1, lane T5).
 *
 * SYNTHETIC documents and a fake reader only. The fake answers a whole-document request and a
 * range request from one page list, the way `workers/foundation-ocr-gpu` does; that side of the
 * equivalence is proven against the real reader code in its test_app.py. Nothing here says
 * anything about OCR quality or timing.
 */
describe("page-range reading", () => {
  const OCR_JSON = ocrSiblingKey(IMMUTABLE);
  const RANGES_PREFIX = OCR_JSON.replace("ocr.json", "ocr-pages/");
  const NO_TEXT = new Set([2, 7, 8, 13, 15]);
  const POLYGON_A = [[10, 20], [110, 20], [110, 40], [10, 40]];
  const POLYGON_B = [[11, 20], [111, 20], [111, 40], [11, 40]];

  /** Page index -> regions, page-major with a running order, like the reader. */
  function syntheticRegions(pageCount: number, digest: string, v3: boolean) {
    const regions: Array<Record<string, unknown>> = [];
    for (let index = 0; index < pageCount; index += 1) {
      if (NO_TEXT.has(index % 20)) continue;
      const page = String(index + 1).padStart(4, "0");
      const native = index % 3 === 0;
      for (let line = 0; line < (native ? 1 : 2); line += 1) {
        const regionId = native ? `native-p${page}` : `ocr-p${page}-l${String(line + 1).padStart(5, "0")}`;
        const text = `SYNTHETIC page ${index + 1} line ${line + 1}`;
        const bbox1000 = [100, 100 + line * 60, 900, 150 + line * 60];
        const confidence = native ? 1 : 0.8123;
        regions.push({
          regionId, pageIndex0: index, pageNumber1: index + 1, order: regions.length, blockType: "paragraph",
          text, bbox1000, confidence, authority: "informal",
          ...(v3 && index % 10 === 1 && line === 0 ? { recognitionConflict: {
            regionId, pageIndex0: index, bbox1000, candidates: [
              { engineId: "general-ppocrv6", modelSha256: "sha256:6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884", text, confidence, polygon: POLYGON_A },
              { engineId: "korean-ppocrv5", modelSha256: "sha256:cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b", text: `${text} ALT`, confidence: 0.69, polygon: POLYGON_B },
            ], sourceSha256: digest,
          } } : {}),
        });
      }
    }
    return regions;
  }

  type ReaderOptions = {
    v3?: boolean;
    /** Replaces the answer for one range, or throws for it. */
    range?: (start0: number, answer: Record<string, unknown>) => Response | Record<string, unknown> | undefined;
  };

  /** A SYNTHETIC reader for a `pageCount`-page document. `calls` records what was asked. */
  function syntheticReader(pageCount: number, options: ReaderOptions = {}) {
    const calls: string[] = [];
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const digest = headers.get("x-tavonel-input-sha256") ?? "";
      const asked = headers.get("x-tavonel-ocr-page-range");
      calls.push(asked ?? "whole");
      const v3 = options.v3 === true;
      const schemaVersion = v3 ? "tavonel.ocr_result.v3" : "tavonel.ocr_result.v2";
      const regions = syntheticRegions(pageCount, digest, v3);
      const conflicts = (rows: Array<Record<string, unknown>>) =>
        v3 ? { recognitionConflictCount: rows.filter((row) => row.recognitionConflict).length } : {};
      let answer: Record<string, unknown>;
      if (asked === null) {
        answer = { schemaVersion, status: "ok", text: regions.map((row) => row.text).join("\n").trim(),
          pageCount, inputSha256: digest, regions, ...conflicts(regions) };
      } else {
        const [start0, askedEnd] = asked.split("-").map(Number);
        const end0 = Math.min(askedEnd, pageCount);
        const part: Array<Record<string, unknown>> = regions.filter((row) => Number(row.pageIndex0) >= start0 && Number(row.pageIndex0) < end0)
          .map((row, order) => ({ ...row, order }));
        answer = {
          schemaVersion: "tavonel.ocr_page_range.v1", status: "ok", resultSchemaVersion: schemaVersion,
          inputSha256: digest, pageCount, pageRange: { start0, end0 },
          pages: Array.from({ length: end0 - start0 }, (_unused, offset) => ({
            pageNumber1: start0 + offset + 1,
            pageStatus: part.some((row) => row.pageIndex0 === start0 + offset) ? "ok" : "no_text",
          })),
          regions: part, ...conflicts(part),
        };
        const replaced = options.range?.(start0, answer);
        if (replaced instanceof Response) return replaced;
        if (replaced) answer = replaced;
      }
      const response = Response.json(answer);
      Object.defineProperty(response, "url", { value: String(url) });
      return response;
    }) as typeof fetch;
    return { fetcher, calls };
  }

  /** R2 that honours `onlyIf: etagDoesNotMatch "*"` the way create-once needs. */
  class CreateOnceR2 extends FakeR2 {
    override async put(key: string, value: ArrayBuffer | Uint8Array, options?: { onlyIf?: { etagDoesNotMatch: string } }) {
      if (options?.onlyIf && this.objects.has(key)) throw new Error("precondition failed");
      return super.put(key, value);
    }
  }

  const BINDING = JSON.stringify({ schemaVersion: "tavonel.qualified_reader_binding.v1", endpoint: FOUNDATION_OCR,
    readerRevision: `sha256:${"a".repeat(64)}`, qualificationSha256: `sha256:${"b".repeat(64)}` });

  function rangeEnv(r2: FakeR2, size: string | undefined, v3 = false): OcrDispatchEnv {
    return envFor(r2, {
      FOUNDATION_OCR_URL: FOUNDATION_OCR,
      ...(size === undefined ? {} : { FOUNDATION_OCR_PAGE_RANGE_SIZE: size }),
      ...(v3 ? { FOUNDATION_COMPLETED_READ_ENABLED: "true", FOUNDATION_COMPLETED_READ_BINDING: BINDING,
        FOUNDATION_OCR_CONFLICT_V3_REQUIRED: "true" } : {}),
    });
  }

  const rangeKeys = (r2: FakeR2) => [...r2.objects.keys()].filter((key) => key.startsWith(RANGES_PREFIX)).sort();
  const decode = (bytes: Uint8Array | undefined) => JSON.parse(new TextDecoder().decode(bytes));

  /** The receipt entries `ranges` should produce: [start0, end0] read back from their stored keys. */
  const storedRanges = (r2: FakeR2, ranges: Array<[number, number]>, size: number) => Promise.all(ranges.map(
    async ([start0, end0]) => ({ start0, end0,
      sha256: await sha256DigestHeader(new Uint8Array(r2.objects.get(`${RANGES_PREFIX}${start0}-${start0 + size}.json`)!)) })));

  /** The same range read differently: every region's text changes, so the answer's bytes do too. */
  const reread = (answer: Record<string, unknown>) => ({ ...answer,
    regions: (answer.regions as Array<Record<string, unknown>>).map((row) => ({ ...row, text: `${row.text} REREAD` })) });

  /** `count` SYNTHETIC regions on one page, each `textLength` long, and optionally each in conflict. */
  function denseRegions(pageIndex0: number, count: number, digest: string, { conflict = false, textLength = 0 } = {}) {
    const page = String(pageIndex0 + 1).padStart(4, "0");
    return Array.from({ length: count }, (_unused, line): Record<string, unknown> => {
      const regionId = `ocr-p${page}-l${String(line + 1).padStart(5, "0")}`;
      const text = `SYNTHETIC ${regionId}`.padEnd(textLength, ".");
      const bbox1000 = [100, 100, 900, 150];
      return {
        regionId, pageIndex0, pageNumber1: pageIndex0 + 1, order: line, blockType: "paragraph", text, bbox1000,
        confidence: 0.8123, authority: "informal",
        ...(conflict ? { recognitionConflict: { regionId, pageIndex0, bbox1000, sourceSha256: digest, candidates: [
          { engineId: "general-ppocrv6", modelSha256: "sha256:6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884", text, confidence: 0.8123, polygon: POLYGON_A },
          { engineId: "korean-ppocrv5", modelSha256: "sha256:cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b", text: `${text} ALT`, confidence: 0.69, polygon: POLYGON_B },
        ] } } : {}),
      };
    });
  }

  /** A range answer rebuilt around `regions`: page statuses, order and conflict count follow them. */
  const withRegions = (answer: Record<string, unknown>, regions: Array<Record<string, unknown>>) => ({ ...answer,
    pages: (answer.pages as Array<{ pageNumber1: number }>).map((page) => ({ ...page,
      pageStatus: regions.some((row) => row.pageIndex0 === page.pageNumber1 - 1) ? "ok" : "no_text" })),
    regions: regions.map((row, order) => ({ ...row, order })),
    ...("recognitionConflictCount" in answer
      ? { recognitionConflictCount: regions.filter((row) => row.recognitionConflict).length } : {}),
  });

  it("names a range by the pages asked for, beside ocr.json", () => {
    assert.equal(ocrPageRangeSiblingKey(IMMUTABLE, 8, 16),
      "immutable/ws_pilot/ws_pilot/doc_1/abcdabcdabcdabcdabcdabcdabcdabcd/ocr-pages/8-16.json");
    for (const [start0, end0] of [[-1, 8], [8, 8], [9, 8], [0.5, 8], [0, Number.NaN]]) {
      assert.throws(() => ocrPageRangeSiblingKey(IMMUTABLE, start0, end0), /page range is invalid/);
    }
    assert.throws(() => ocrPageRangeSiblingKey("immutable/x/ocr.json", 0, 8), /sanitized\.pdf/);
  });

  it("stays one whole-document request unless the range size is set", async () => {
    assert.equal(ocrPageRangeSize({}), null);
    assert.equal(ocrPageRangeSize({ FOUNDATION_OCR_PAGE_RANGE_SIZE: " " }), null);
    const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    const reader = syntheticReader(12);
    const result = await dispatchOcrAfterSanitize(rangeEnv(r2, undefined), IMMUTABLE, reader.fetcher);
    assert.equal(result.status, "written");
    assert.deepEqual(reader.calls, ["whole"]);
    assert.deepEqual(rangeKeys(r2), []);
  });

  it("refuses a malformed range size before reading anything, rather than ignoring it", async () => {
    for (const size of ["0", "eight", "8 pages", "1000", "-8", "8.5"]) {
      const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
      const reader = syntheticReader(12);
      await assert.rejects(dispatchOcrAfterSanitize(rangeEnv(r2, size), IMMUTABLE, reader.fetcher), OcrEvidenceRetryableError, size);
      assert.deepEqual(reader.calls, [], size);
      assert.equal(r2.puts.length, 0, size);
    }
  });

  for (const v3 of [false, true]) {
    it(`assembles ocr.json byte for byte as the whole-document request writes it (${v3 ? "v3, qualified binding" : "v2"})`, async () => {
      const whole = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
      const single = await dispatchOcrAfterSanitize(rangeEnv(whole, undefined, v3), IMMUTABLE, syntheticReader(20, { v3 }).fetcher);
      const ranged = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
      const reader = syntheticReader(20, { v3 });
      const assembled = await dispatchOcrAfterSanitize(rangeEnv(ranged, "6", v3), IMMUTABLE, reader.fetcher);

      assert.equal(single.status, "written");
      assert.equal(assembled.status, "written");
      assert.deepEqual(reader.calls, ["0-6", "6-12", "12-18", "18-24"]);
      // The same bytes, so the same digest, page count and provenance in the receipt facts.
      assert.deepEqual(ranged.objects.get(OCR_JSON), whole.objects.get(OCR_JSON));
      const { pageRanges, ...facts } = assembled;
      assert.deepEqual(facts, single);
      assert.equal(single.pageRanges, undefined);
      // The range receipt lists every range in page order, each by the digest of its stored bytes.
      assert.deepEqual(pageRanges, await storedRanges(ranged, [[0, 6], [6, 12], [12, 18], [18, 20]], 6));
      const written = decode(ranged.objects.get(OCR_JSON));
      assert.equal(written.schemaVersion, v3 ? "tavonel.ocr_result.v3" : "tavonel.ocr_result.v2");
      if (v3) assert.equal(written.recognitionConflictCount, 2);
      assert.deepEqual(rangeKeys(ranged), ["0-6", "12-18", "18-24", "6-12"].map((range) => `${RANGES_PREFIX}${range}.json`));
      const last = decode(ranged.objects.get(`${RANGES_PREFIX}18-24.json`));
      assert.deepEqual(last.pageRange, { start0: 18, end0: 20 });
      assert.equal(last.sourceImmutableKey, IMMUTABLE);
    });
  }

  it("reads a 120-page SYNTHETIC document range by range and completes", async () => {
    const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    const reader = syntheticReader(120);
    const result = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, reader.fetcher);

    assert.equal(result.status, "written");
    assert.equal(result.observedPageCount, 120);
    assert.equal(result.computeCredits, 2);
    assert.equal(result.outputSha256, await sha256DigestHeader(new Uint8Array(r2.objects.get(OCR_JSON)!)));
    assert.deepEqual(reader.calls, Array.from({ length: 15 }, (_unused, index) => `${index * 8}-${index * 8 + 8}`));
    assert.equal(rangeKeys(r2).length, 15);
    const written = decode(r2.objects.get(OCR_JSON));
    const expected = syntheticRegions(120, written.inputSha256, false);
    assert.equal(written.pageCount, 120);
    assert.deepEqual(written.regions, expected);
    assert.equal(written.text, expected.map((row) => row.text).join("\n"));
    // The blank pages are recorded as read and empty, never as missing.
    const third = decode(r2.objects.get(`${RANGES_PREFIX}0-8.json`));
    assert.deepEqual(third.pages.map((page: { pageStatus: string }) => page.pageStatus),
      ["ok", "ok", "no_text", "ok", "ok", "ok", "ok", "no_text"]);
  });

  it("resends idempotently: same keys, same bytes, and no second read of a stored range", async () => {
    const clean = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    await dispatchOcrAfterSanitize(rangeEnv(clean, "8"), IMMUTABLE, syntheticReader(40).fetcher);

    const crashed = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    const dropped = syntheticReader(40, { range: (start0) => { if (start0 === 16) throw new TypeError("connection reset"); return undefined; } });
    const first = await dispatchOcrAfterSanitize(rangeEnv(crashed, "8"), IMMUTABLE, dropped.fetcher);
    assert.equal(first.status, "failed");
    assert.equal(first.reasonCode, "OCR_PAGES_INCOMPLETE");
    assert.match(first.reason ?? "", /pages from 17 were not read \(OCR_TIMEOUT_OR_NETWORK\)/);
    assert.equal(first.computeCredits, 0);
    assert.equal(ocrFailureKind(first.reasonCode), "transport");
    assert.equal(crashed.objects.has(OCR_JSON), false);
    assert.deepEqual(rangeKeys(crashed), [`${RANGES_PREFIX}0-8.json`, `${RANGES_PREFIX}8-16.json`]);

    const redelivered = syntheticReader(40);
    const second = await dispatchOcrAfterSanitize(rangeEnv(crashed, "8"), IMMUTABLE, redelivered.fetcher);
    assert.equal(second.status, "written");
    assert.deepEqual(redelivered.calls, ["16-24", "24-32", "32-40"]);
    assert.deepEqual([...crashed.objects.keys()].sort(), [...clean.objects.keys()].sort());
    for (const [key, bytes] of clean.objects) assert.deepEqual(crashed.objects.get(key), bytes, key);

    const putsBefore = crashed.puts.length;
    const again = syntheticReader(40);
    const third = await dispatchOcrAfterSanitize(rangeEnv(crashed, "8"), IMMUTABLE, again.fetcher);
    assert.equal(third.status, "exists");
    assert.equal(third.outputSha256, second.outputSha256);
    assert.deepEqual(again.calls, []);
    assert.equal(crashed.puts.length, putsBefore);
  });

  it("proves an existing ocr.json longer than one answer from its stored ranges, without the reader", async () => {
    const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    const written = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, syntheticReader(120).fetcher);
    const replay = syntheticReader(120);
    const exists = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, replay.fetcher);
    assert.deepEqual(exists, { ...written, status: "exists" });
    assert.deepEqual(replay.calls, []);

    r2.objects.delete(`${RANGES_PREFIX}64-72.json`);
    const unproven = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, replay.fetcher);
    assert.equal(unproven.reasonCode, "OCR_PERSISTED_RESULT_INVALID");
    assert.deepEqual(replay.calls, []);
    assert.equal(r2.objects.has(`${RANGES_PREFIX}64-72.json`), false);
  });

  it("reads back a concurrent winner for a range instead of overwriting it", async () => {
    const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    const reference = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    await dispatchOcrAfterSanitize(rangeEnv(reference, "8"), IMMUTABLE, syntheticReader(16).fetcher);
    const put = r2.put.bind(r2);
    r2.put = async (key, value, options) => {
      // Another delivery stored this range between our read and our write.
      if (key.endsWith("/8-16.json") && !r2.objects.has(key)) r2.objects.set(key, reference.objects.get(key)!);
      return put(key, value, options);
    };
    const result = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, syntheticReader(16).fetcher);
    assert.equal(result.status, "written");
    assert.deepEqual(r2.objects.get(OCR_JSON), reference.objects.get(OCR_JSON));
  });

  it("keeps a concurrent winner whose answer differs from ours, and assembles from the winner", async () => {
    // The other delivery read pages 9-16 differently, so an overwrite would change the stored bytes.
    const reference = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    await dispatchOcrAfterSanitize(rangeEnv(reference, "8"), IMMUTABLE,
      syntheticReader(16, { range: (start0, answer) => (start0 === 8 ? reread(answer) : undefined) }).fetcher);
    const winner = reference.objects.get(`${RANGES_PREFIX}8-16.json`)!;
    const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    const put = r2.put.bind(r2);
    r2.put = async (key, value, options) => {
      if (key.endsWith("/8-16.json") && !r2.objects.has(key)) r2.objects.set(key, winner);
      return put(key, value, options);
    };
    const result = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, syntheticReader(16).fetcher);
    assert.equal(result.status, "written");
    assert.deepEqual(r2.objects.get(`${RANGES_PREFIX}8-16.json`), winner);
    assert.deepEqual(r2.objects.get(OCR_JSON), reference.objects.get(OCR_JSON));
    assert.match(decode(r2.objects.get(OCR_JSON)).text, /page 10 line 1 REREAD/);
  });

  it("never assembles from a missing range, however it went missing", async () => {
    const cases: Array<[string, ReaderOptions, ((r2: CreateOnceR2) => void)?]> = [
      ["unavailable", { range: (start0) => (start0 === 8 ? new Response("busy", { status: 503 }) : undefined) }],
      ["reader without ranges", { range: (start0) => (start0 === 8 ? new Response("off", { status: 501 }) : undefined) }],
      ["lost write", {}, (r2) => {
        const put = r2.put.bind(r2);
        r2.put = async (key, value, options) => (key.endsWith("/8-16.json") ? { etag: "lost" } : put(key, value, options));
      }],
      ["failed write", {}, (r2) => {
        const put = r2.put.bind(r2);
        r2.put = async (key, value, options) => {
          if (key.endsWith("/8-16.json")) throw new Error("synthetic R2 outage");
          return put(key, value, options);
        };
      }],
    ];
    for (const [name, options, sabotage] of cases) {
      const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
      sabotage?.(r2);
      const result = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, syntheticReader(24, options).fetcher);
      assert.equal(result.status, "failed", name);
      assert.equal(result.reasonCode, "OCR_PAGES_INCOMPLETE", name);
      assert.equal(result.computeCredits, 0, name);
      assert.equal(r2.objects.has(OCR_JSON), false, name);
      // No document digest and no page count for a partial read; the receipt names only what is stored.
      assert.equal(result.outputSha256, undefined, name);
      assert.equal(result.observedPageCount, undefined, name);
      assert.deepEqual(result.pageRanges, await storedRanges(r2, [[0, 8]], 8), name);
    }
  });

  it("treats a range that times out as a missing range, and finishes it on the next delivery", async () => {
    const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    const healthy = syntheticReader(24);
    // The reader holds pages 9-16; only the request's own timeout ends the wait.
    let abortReason: unknown;
    const stalled = (async (url: string | URL | Request, init?: RequestInit) => {
      if (new Headers(init?.headers).get("x-tavonel-ocr-page-range") !== "8-16") return healthy.fetcher(url, init);
      healthy.calls.push("8-16 (no answer)");
      return new Promise<Response>((resolve, reject) => {
        // AbortSignal.timeout does not hold the event loop open; this timer stands in for the socket.
        // If the timeout never fires, the reader answers late and correctly, and the read is written, so the test fails.
        const socket = setTimeout(() => resolve(healthy.fetcher(url, init)), 1_000);
        init?.signal?.addEventListener("abort", () => { clearTimeout(socket); abortReason = init.signal?.reason; reject(abortReason); });
      });
    }) as typeof fetch;
    const startedAt = Date.now();
    const first = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, stalled, undefined, undefined, 25);

    assert.equal((abortReason as Error | undefined)?.name, "TimeoutError");
    assert.ok(Date.now() - startedAt < 1_000, "the 25 ms request timeout, not the stand-in socket, ended the wait");
    assert.equal(first.status, "failed");
    assert.equal(first.reasonCode, "OCR_PAGES_INCOMPLETE");
    assert.match(first.reason ?? "", /pages from 9 were not read \(OCR_TIMEOUT_OR_NETWORK\)/);
    assert.equal(first.computeCredits, 0);
    assert.equal(ocrFailureKind(first.reasonCode), "transport");
    assert.equal(first.outputSha256, undefined);
    assert.equal(r2.objects.has(OCR_JSON), false);
    assert.deepEqual(healthy.calls, ["0-8", "8-16 (no answer)"]);
    assert.deepEqual(first.pageRanges, await storedRanges(r2, [[0, 8]], 8));

    const redelivered = syntheticReader(24);
    const second = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, redelivered.fetcher);
    assert.equal(second.status, "written");
    assert.deepEqual(redelivered.calls, ["8-16", "16-24"]);
    assert.equal(second.observedPageCount, 24);
    assert.equal(second.outputSha256, await sha256DigestHeader(new Uint8Array(r2.objects.get(OCR_JSON)!)));
    assert.deepEqual(second.pageRanges, await storedRanges(r2, [[0, 8], [8, 16], [16, 24]], 8));
  });

  it("refuses a range that answers fewer pages than it was asked for, though the pages it lists agree", async () => {
    const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    // Asked for pages 9-16 of 24, the reader stops after page 12 and describes exactly what it read.
    const short = syntheticReader(24, { range: (start0, answer) => (start0 !== 8 ? undefined : withRegions(
      { ...answer, pageRange: { start0: 8, end0: 12 }, pages: (answer.pages as unknown[]).slice(0, 4) },
      (answer.regions as Array<Record<string, unknown>>).filter((row) => Number(row.pageIndex0) < 12))) });
    const result = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, short.fetcher);

    assert.equal(result.status, "failed");
    assert.equal(result.reasonCode, "OCR_RESPONSE_INVALID");
    assert.equal(result.outputSha256, undefined);
    assert.equal(r2.objects.has(OCR_JSON), false);
    assert.deepEqual(rangeKeys(r2), [`${RANGES_PREFIX}0-8.json`]);
    assert.deepEqual(result.pageRanges, await storedRanges(r2, [[0, 8]], 8));
  });

  it("assembles ranges stored out of order in page order, and asks only for the one missing", async () => {
    const reference = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    await dispatchOcrAfterSanitize(rangeEnv(reference, "8"), IMMUTABLE, syntheticReader(24).fetcher);
    // Other deliveries stored the last range, then the middle one, before anyone read pages 1-8.
    const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    for (const range of ["16-24", "8-16"]) {
      r2.objects.set(`${RANGES_PREFIX}${range}.json`, reference.objects.get(`${RANGES_PREFIX}${range}.json`)!);
    }
    const reader = syntheticReader(24);
    const result = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, reader.fetcher);

    assert.equal(result.status, "written");
    assert.deepEqual(reader.calls, ["0-8"]);
    assert.deepEqual(r2.objects.get(OCR_JSON), reference.objects.get(OCR_JSON));
    assert.deepEqual(result.pageRanges, await storedRanges(r2, [[0, 8], [8, 16], [16, 24]], 8));
    const regions = decode(r2.objects.get(OCR_JSON)).regions as Array<{ pageIndex0: number; order: number }>;
    assert.ok(regions.every((row, index) => row.order === index && (index === 0 || row.pageIndex0 >= regions[index - 1].pageIndex0)));
  });

  it("treats a range answer that does not hold as that answer, and stores nothing for it", async () => {
    type Rows = Array<Record<string, unknown>>;
    const wrong: Array<[string, number, (answer: Record<string, unknown>) => Response | Record<string, unknown>, OcrFailureCode]> = [
      ["another range", 8, (answer) => ({ ...answer, pageRange: { start0: 0, end0: 8 } }), "OCR_RESPONSE_INVALID"],
      ["an old reader's whole-document answer", 8, (answer) => ({ schemaVersion: "tavonel.ocr_result.v2", status: "ok",
        text: (answer.regions as Rows).map((row) => row.text).join("\n"), pageCount: 24,
        inputSha256: answer.inputSha256, regions: answer.regions }), "OCR_RESPONSE_INVALID"],
      ["text on a no_text page", 0, (answer) => ({ ...answer,
        pages: (answer.pages as Rows).map((page) => ({ ...page, pageStatus: "no_text" })) }), "OCR_RESPONSE_INVALID"],
      ["a page left out", 8, (answer) => ({ ...answer, pages: (answer.pages as Rows).slice(1) }), "OCR_RESPONSE_INVALID"],
      ["a region outside the range", 8, (answer) => ({ ...answer, regions: [...(answer.regions as Rows),
        { ...(answer.regions as Rows)[0], regionId: "ocr-p0017-l00009", pageIndex0: 16, pageNumber1: 17, order: 99 }] }), "OCR_RESPONSE_INVALID"],
      ["a region that breaks the whole-document rules", 8, (answer) => ({ ...answer, regions: (answer.regions as Rows)
        .map((row, index) => (index === 0 ? { ...row, bbox1000: [500, 100, 400, 150] } : row)) }), "OCR_RESPONSE_INVALID"],
      ["a different document length", 8, (answer) => ({ ...answer, pageCount: 23 }), "OCR_RESPONSE_INVALID"],
      ["an unbounded document", 0, (answer) => ({ ...answer, pageCount: 501 }), "OCR_RESPONSE_INVALID"],
      ["a refused range", 8, () => new Response("refused", { status: 422 }), "OCR_HTTP_REJECTED"],
      ["a body that is not JSON", 8, () => new Response("{ not json"), "OCR_RESPONSE_NOT_JSON"],
    ];
    for (const [name, failAt, mutate, code] of wrong) {
      const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
      const reader = syntheticReader(24, { range: (start0, answer) => (start0 === failAt ? mutate(answer) : undefined) });
      const result = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, reader.fetcher);
      assert.equal(result.reasonCode, code, name);
      assert.equal(result.computeCredits, 2, name);
      assert.equal(ocrFailureKind(result.reasonCode), "semantic", name);
      assert.equal(r2.objects.has(OCR_JSON), false, name);
      // Only the ranges before the bad one are stored; reading stops at the first answer that fails.
      assert.deepEqual(rangeKeys(r2), failAt === 0 ? [] : [`${RANGES_PREFIX}0-8.json`], name);
      assert.equal(reader.calls.at(-1), `${failAt}-${failAt + 8}`, name);
    }
  });

  it("refuses a document with no text on any page the way the whole-document request does", async () => {
    const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    const blank = syntheticReader(16, { range: (_start0, answer) => ({ ...answer, regions: [],
      pages: (answer.pages as Array<Record<string, unknown>>).map((page) => ({ ...page, pageStatus: "no_text" })) }) });
    const result = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, blank.fetcher);
    assert.equal(result.reasonCode, "OCR_HTTP_REJECTED");
    assert.equal(result.computeCredits, 2);
    assert.equal(r2.objects.has(OCR_JSON), false);
    assert.equal(rangeKeys(r2).length, 2);
  });

  it("refuses a corrupted stored range without asking the reader again or overwriting it", async () => {
    const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    const corrupted = new TextEncoder().encode("{\"schemaVersion\":\"tavonel.ocr_page_range.v1\"}");
    r2.objects.set(`${RANGES_PREFIX}8-16.json`, corrupted);
    const reader = syntheticReader(24);
    const result = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, reader.fetcher);
    assert.equal(result.reasonCode, "OCR_PERSISTED_RESULT_INVALID");
    assert.deepEqual(reader.calls, ["0-8"]);
    assert.deepEqual(r2.objects.get(`${RANGES_PREFIX}8-16.json`), corrupted);
    assert.equal(r2.objects.has(OCR_JSON), false);
  });

  // Each range is held to the whole-document rules on its own, so these bounds can only be crossed
  // by the ranges together. At the bound the document is written; one past it, nothing is.
  const WHOLE_DOCUMENT_BOUNDS: Array<[string, boolean, (start0: number, digest: string, extra: number) => Array<Record<string, unknown>>]> = [
    ["128 recognition conflicts", true, (start0, digest, extra) =>
      denseRegions(start0, 64 + (start0 === 8 ? extra : 0), digest, { conflict: true })],
    ["a regionId used once", false, (start0, digest, extra) => denseRegions(start0, 2, digest)
      .map((row, index) => (extra && start0 === 8 && index === 0 ? { ...row, regionId: "ocr-p0001-l00001" } : row))],
    ["50,000 regions", false, (start0, digest, extra) => denseRegions(start0, 25_000 + (start0 === 8 ? extra : 0), digest)],
    // 19 regions of 200,000 characters, one of 199,981, and 19 newlines: 4,000,000 exactly.
    ["4,000,000 characters of text", false, (start0, digest, extra) => denseRegions(start0, 10, digest, { textLength: 200_000 })
      .map((row, index) => (start0 === 8 && index === 9 ? { ...row, text: String(row.text).slice(0, 199_981 + extra) } : row))],
  ];
  for (const [bound, v3, regionsFor] of WHOLE_DOCUMENT_BOUNDS) {
    it(`refuses an assembled document past the whole-document bound of ${bound}, though every range holds`, async () => {
      for (const extra of [0, 1]) {
        const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
        const reader = syntheticReader(16, { v3,
          range: (start0, answer) => withRegions(answer, regionsFor(start0, String(answer.inputSha256), extra)) });
        const result = await dispatchOcrAfterSanitize(rangeEnv(r2, "8", v3), IMMUTABLE, reader.fetcher);
        const label = `${bound} +${extra}`;
        assert.equal(rangeKeys(r2).length, 2, label);
        if (extra === 0) {
          assert.equal(result.status, "written", label);
          continue;
        }
        assert.equal(result.status, "failed", label);
        assert.equal(result.reasonCode, "OCR_RESPONSE_INVALID", label);
        assert.equal(result.reason, "assembled OCR exceeds the whole-document bounds", label);
        assert.equal(result.computeCredits, 2, label);
        assert.equal(r2.objects.has(OCR_JSON), false, label);
      }
    });
  }

  it("refuses an ocr.json that is not byte for byte the assembly of its ranges, and leaves it alone", async () => {
    const whole = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
    await dispatchOcrAfterSanitize(rangeEnv(whole, undefined), IMMUTABLE, syntheticReader(16).fetcher);
    const single = whole.objects.get(OCR_JSON)!;
    for (const differs of [false, true]) {
      const r2 = new CreateOnceR2({ [IMMUTABLE]: PDF_BYTES });
      const put = r2.put.bind(r2);
      r2.put = async (key, value, options) => {
        // A whole-document request for the same source finished between our lookup and our write.
        if (key === OCR_JSON && !r2.objects.has(key)) r2.objects.set(key, single);
        return put(key, value, options);
      };
      // Read range by range, pages 9-16 come back differently from the whole-document answer.
      const reader = syntheticReader(16, { range: (start0, answer) => (differs && start0 === 8 ? reread(answer) : undefined) });
      const result = await dispatchOcrAfterSanitize(rangeEnv(r2, "8"), IMMUTABLE, reader.fetcher);
      assert.deepEqual(r2.objects.get(OCR_JSON), single, String(differs));
      assert.equal(rangeKeys(r2).length, 2, String(differs));
      if (!differs) {
        assert.equal(result.status, "exists");
        assert.equal(result.outputSha256, await sha256DigestHeader(new Uint8Array(single)));
        continue;
      }
      assert.equal(result.status, "failed");
      assert.equal(result.reasonCode, "OCR_PERSISTED_RESULT_INVALID");
      assert.equal(result.reason, "persisted OCR is not the assembly of its page ranges");
      assert.equal(result.computeCredits, 2);
      assert.equal(result.outputSha256, undefined);
    }
  });
});

describe("OCR request logs", () => {
  const HMAC = "foundation-ocr-hmac-fixture-secret-ok";
  const RUNPOD_KEY = "rp_fixture_runpod_key_never_logged";
  const secretEnv = (r2: FakeR2, size?: string) => envFor(r2, {
    FOUNDATION_OCR_URL: FOUNDATION_OCR, TAVONEL_OCR_HMAC: HMAC, RUNPOD_API_KEY: RUNPOD_KEY,
    ...(size ? { FOUNDATION_OCR_PAGE_RANGE_SIZE: size } : {}),
  });

  /** Runs `fetcher` with console.log captured; returns the parsed lines and every header the reader was sent. */
  async function logged(t: TestContext, env: OcrDispatchEnv, fetcher: typeof fetch) {
    const sent: Headers[] = [];
    const log = t.mock.method(console, "log", () => {});
    const result = await dispatchOcrAfterSanitize(env, IMMUTABLE, (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push(new Headers(init?.headers));
      return fetcher(url, init);
    }) as typeof fetch, () => new Date("2026-11-04T00:00:00Z"), () => "fixture-log-request-0001");
    const raw = log.mock.calls.map((call) => String(call.arguments[0]));
    return { result, raw, lines: raw.map((line) => JSON.parse(line) as Record<string, unknown>), sent };
  }

  /** Logged by design: accept, the request id and the asked range. Every other header value, and the document, never. */
  function assertNoSecrets(raw: string[], sent: Headers[]) {
    assert.ok(sent.length > 0);
    const text = raw.join("\n");
    for (const headers of sent) {
      assert.ok(headers.get("authorization") && headers.get("x-tavonel-ocr-signature"), "the fixture sends the secret headers");
      headers.forEach((value, name) => {
        if (["accept", "x-tavonel-ocr-request-id", "x-tavonel-ocr-page-range"].includes(name)) return;
        assert.equal(text.includes(value), false, `header ${name} leaked into the log`);
      });
    }
    for (const secret of [HMAC, RUNPOD_KEY, "sanitized-fixture", "TAVONEL OCR", "%PDF"]) {
      assert.equal(text.includes(secret), false, `${secret} leaked into the log`);
    }
  }

  it("logs the dispatch, the post and the stored range on success", async (t) => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const digest = await sha256DigestHeader(PDF_BYTES);
    const { result, raw, lines, sent } = await logged(t, secretEnv(r2, "8"), async () => Response.json({
      schemaVersion: "tavonel.ocr_page_range.v1", status: "ok", resultSchemaVersion: "tavonel.ocr_result.v2",
      inputSha256: digest, pageCount: 1, pageRange: { start0: 0, end0: 1 },
      pages: [{ pageNumber1: 1, pageStatus: "ok" }], regions: ocrPayload(digest).regions,
    }));
    assert.equal(result.status, "written");
    const prefix = digest.slice("sha256:".length, "sha256:".length + 12);
    assert.deepEqual(lines[0], { log: "ocr_dispatch", provider: "reader", mode: "ranges", rangeSize: 8, pageCountKnown: false,
      readOnly: false, inputSha256: prefix, bytes: PDF_BYTES.byteLength });
    const { ms, ...post } = lines[1];
    assert.equal(typeof ms, "number");
    assert.deepEqual(post, { log: "ocr_post", requestId: "fixture-log-request-0001", inputSha256: prefix,
      bytes: PDF_BYTES.byteLength, pageRange: "0-8", accept: "application/json", outcome: "response", status: 200,
      contentType: "application/json", responseUrlMatches: null });
    assert.deepEqual(lines[2], { log: "ocr_range", start0: 0, end0: 1, outcome: "stored", reasonCode: null, requestId: null });
    assert.equal(lines.length, 3);
    assertNoSecrets(raw, sent);
  });

  it("logs a thrown fetch by name and a bounded message, and the range it left missing", async (t) => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const { result, raw, lines, sent } = await logged(t, secretEnv(r2, "8"), async () => {
      throw new TypeError(`Illegal invocation ${"x".repeat(500)}`);
    });
    assert.equal(result.reasonCode, "OCR_PAGES_INCOMPLETE");
    assert.equal(lines[0].mode, "ranges");
    assert.equal(lines[1].outcome, "threw");
    assert.equal(lines[1].pageRange, "0-8");
    assert.equal("status" in lines[1], false);
    const error = lines[1].error as { name: string; message: string };
    assert.equal(error.name, "TypeError");
    assert.equal(error.message.length, 200);
    assert.ok(error.message.startsWith("Illegal invocation"));
    assert.deepEqual(lines[2], { log: "ocr_range", start0: 0, end0: 8, outcome: "failed",
      reasonCode: "OCR_PAGES_INCOMPLETE", requestId: "fixture-log-request-0001" });
    assertNoSecrets(raw, sent);
  });

  it("logs a 5xx answer with its status on the single-request path", async (t) => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const { result, raw, lines, sent } = await logged(t, secretEnv(r2),
      async () => new Response("upstream down", { status: 503, headers: { "content-type": "text/plain" } }));
    assert.equal(result.reasonCode, "OCR_HTTP_UNAVAILABLE");
    assert.equal(lines[0].mode, "single");
    assert.equal(lines[0].rangeSize, null);
    assert.equal(lines[1].outcome, "response");
    assert.equal(lines[1].status, 503);
    assert.equal(lines[1].pageRange, null);
    assert.equal(lines[1].contentType, "text/plain");
    assert.equal(lines.length, 2);
    assert.equal(raw.join("\n").includes("upstream down"), false);
    assertNoSecrets(raw, sent);
  });
});

describe("the reader is fetched unbound", () => {
  // workerd's global fetch refuses any `this` but the global scope ("Illegal invocation"); Node's does not,
  // so a stub has to check it. Asserting inside the stub would be swallowed by the transport catch.
  it("calls the fetcher with no receiver, on the whole-document and the range path", async () => {
    for (const size of [undefined, "8"]) {
      const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
      const receivers: unknown[] = [];
      const fetcher = async function (this: unknown, _url: string | URL | Request, init?: RequestInit) {
        receivers.push(this);
        const digest = new Headers(init?.headers).get("x-tavonel-input-sha256")!;
        return Response.json(size === undefined ? ocrPayload(digest) : {
          schemaVersion: "tavonel.ocr_page_range.v1", status: "ok", resultSchemaVersion: "tavonel.ocr_result.v2",
          inputSha256: digest, pageCount: 1, pageRange: { start0: 0, end0: 1 },
          pages: [{ pageNumber1: 1, pageStatus: "ok" }], regions: ocrPayload(digest).regions,
        });
      } as typeof fetch;
      const result = await dispatchOcrAfterSanitize(envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR,
        ...(size ? { FOUNDATION_OCR_PAGE_RANGE_SIZE: size } : {}) }), IMMUTABLE, fetcher);
      assert.equal(receivers.length, 1);
      assert.ok(receivers.every((receiver) => receiver === undefined || receiver === globalThis),
        `range size ${size ?? "unset"}: fetch was called as a method`);
      assert.equal(result.status, "written");
    }
  });
});

describe("OCR result bounds per intake ceiling stage (D1, PROGRAM-2026-11-04 §4.D)", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const withPages = (pageCount: number) => ({ ...ocrPayload(digest), pageCount });

  it("keeps the 80-page bounds unless the worker runs at stage 1", () => {
    assert.deepEqual(ocrBounds({}), { pages: 80, textChars: 4_000_000, regions: 50_000, persistedBytes: 24 * 1024 * 1024 });
    assert.deepEqual(ocrBounds({ TAVONEL_INTAKE_CEILING_STAGE: "1" }),
      { pages: 200, textChars: 10_000_000, regions: 125_000, persistedBytes: 60 * 1024 * 1024 });
  });

  it("keeps the 80-page bounds at stage 1b, the bytes-only stage", () => {
    assert.deepEqual(ocrBounds({ TAVONEL_INTAKE_CEILING_STAGE: "1b" }), ocrBounds({}));
    const stage1b = ocrBounds({ TAVONEL_INTAKE_CEILING_STAGE: "1b" });
    assert.ok(qualifyOcrResult(withPages(80), digest, "response", stage1b));
    assert.equal(qualifyOcrResult(withPages(81), digest, "response", stage1b), null);
  });

  it("refuses a stage it cannot name, retryably, instead of guessing a bound", () => {
    for (const value of ["2", "yes", "1.0", "1B"]) {
      assert.throws(() => ocrBounds({ TAVONEL_INTAKE_CEILING_STAGE: value }), OcrEvidenceRetryableError, value);
    }
  });

  it("admits a 200-page result at stage 1 and refuses 201, while stage 0 still refuses 81", () => {
    const stage0 = ocrBounds({});
    const stage1 = ocrBounds({ TAVONEL_INTAKE_CEILING_STAGE: "1" });
    assert.ok(qualifyOcrResult(withPages(80), digest, "response", stage0));
    assert.equal(qualifyOcrResult(withPages(81), digest, "response", stage0), null);
    assert.equal(qualifyOcrResult(withPages(200), digest), null, "the default is stage 0");
    assert.ok(qualifyOcrResult(withPages(200), digest, "response", stage1));
    assert.equal(qualifyOcrResult(withPages(201), digest, "response", stage1), null);
  });
});
