import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { sha256DigestHeader } from "./hmac";
import {
  base64Slices,
  createMistralOcrTransport,
  MISTRAL_OCR_MODEL_DEFAULT,
  MistralOcrConfigError,
  mistralPageRangeBody,
  mistralWholeDocumentBody,
  ocrReaderProvider,
  qualifyMistralOcrResponse,
} from "./mistral-ocr";
import { parseRetryAfterSeconds } from "./errors";
import { dispatchOcrAfterSanitize, ocrFailureKind, OcrEvidenceRetryableError, type OcrDispatchEnv } from "./ocr";

const IMMUTABLE = "immutable/ws_pilot/ws_pilot/doc_1/abcdabcdabcdabcdabcdabcdabcdabcd/sanitized.pdf";
const OCR_JSON = "immutable/ws_pilot/ws_pilot/doc_1/abcdabcdabcdabcdabcdabcdabcdabcd/ocr.json";
const RANGES_PREFIX = "immutable/ws_pilot/ws_pilot/doc_1/abcdabcdabcdabcdabcdabcdabcdabcd/ocr-pages/";
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4 synthetic mistral fixture");
const API_KEY = "SYNTHETIC-MISTRAL-KEY-not-a-secret";
/** The page image Mistral reports for an A4 raster page (measured 2026-12-09). */
const PAGE = { width: 719, height: 1018 };

/** One measured Mistral page: title, list, caption, table and footer blocks, in pixel corners. */
function measuredPage(index: number, { empty = false, blocks = true } = {}) {
  const markdown = empty ? "" : `# Quarterly Operations Review - Page ${index + 1}\n\n1.1 SYNTHETIC line`;
  const rows = empty || !blocks ? [] : [
    { type: "title", top_left_x: 49, top_left_y: 53, bottom_right_x: 610, bottom_right_y: 90,
      confidence_scores: { average_content_confidence_score: 0.9711472118390532 },
      content: `# Quarterly Operations Review - Page ${index + 1}` },
    { type: "list", top_left_x: 49, top_left_y: 115, bottom_right_x: 718, bottom_right_y: 591,
      confidence_scores: { average_content_confidence_score: 0.9998294331601087 },
      content: `1.1 SYNTHETIC line on page ${index + 1}` },
    { type: "table", top_left_x: 49, top_left_y: 646, bottom_right_x: 584, bottom_right_y: 744,
      confidence_scores: { average_content_confidence_score: 0.9998129676711948 },
      content: "| Measure | Threshold |\n| --- | --- |\n| Range seconds p95 | 60 s |" },
    { type: "footer", top_left_x: 49, top_left_y: 947, bottom_right_x: 301, bottom_right_y: 965,
      confidence_scores: {},
      content: `SYNTHETIC fixture - page ${index + 1}` },
  ];
  return { index, markdown, images: [], tables: [], hyperlinks: [], header: null, footer: null,
    dimensions: { dpi: 87, ...PAGE },
    confidence_scores: { word_confidence_scores: [], average_page_confidence_score: 0.8812, minimum_page_confidence_score: 0.3098 },
    blocks: rows };
}

const answer = (pageCount: number, options: { emptyPages?: Set<number>; noBlocks?: boolean } = {}) => ({
  pages: Array.from({ length: pageCount }, (_unused, index) => measuredPage(index, {
    empty: options.emptyPages?.has(index) ?? false, blocks: !options.noBlocks,
  })),
  model: "mistral-ocr-4",
  usage_info: { pages_processed: pageCount, doc_size_bytes: PDF_BYTES.byteLength },
});

class FakeR2 {
  readonly objects = new Map<string, Uint8Array>();
  readonly puts: string[] = [];

  constructor(initial?: Record<string, Uint8Array>) {
    for (const [key, bytes] of Object.entries(initial || {})) this.objects.set(key, bytes);
  }

  async get(key: string) {
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    return { size: bytes.byteLength, arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer };
  }

  async put(key: string, value: ArrayBuffer | Uint8Array, options?: { onlyIf?: { etagDoesNotMatch: string } }) {
    if (options?.onlyIf && this.objects.has(key)) throw new Error("precondition failed");
    this.puts.push(key);
    this.objects.set(key, value instanceof Uint8Array ? value : new Uint8Array(value));
    return { etag: "new" };
  }
}

function envFor(r2: FakeR2, overrides: Partial<OcrDispatchEnv> = {}): OcrDispatchEnv {
  return {
    FOUNDATION_QUARANTINE: r2 as unknown as OcrDispatchEnv["FOUNDATION_QUARANTINE"],
    FOUNDATION_R2_BUCKET: "tavonel-saas-foundation-quarantine",
    FOUNDATION_OCR_URL: "",
    TAVONEL_OCR_PROVIDER: "mistral",
    MISTRAL_API_KEY: API_KEY,
    ...overrides,
  };
}

type MistralCalls = {
  /** Every request, as `METHOD url`: the regression below asserts that only `POST .../ocr` appears. */
  requests: string[];
  /** Requests whose URL touches the Files API (upload, delete or fetch). Must stay 0. */
  files: number;
  ocr: number;
  headers: Headers[];
  bodies: Array<Record<string, unknown>>;
};

/**
 * A stand-in for api.mistral.ai that serves `POST /ocr` only, answering `pageCount` pages. It
 * records every header and request, and counts (then 404s) any request that touches `/files`, so a
 * regression to the Files API shows both in the count and as a failed read.
 */
function mistralApi(pageCount: number, options: { emptyPages?: Set<number>; noBlocks?: boolean; status?: number; calls?: MistralCalls } = {}) {
  const calls = options.calls ?? { requests: [], files: 0, ocr: 0, headers: [], bodies: [] };
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.headers.push(new Headers(init?.headers));
    const href = String(url);
    calls.requests.push(`${init?.method ?? "GET"} ${href}`);
    if (href.includes("/files")) {
      calls.files += 1;
      return new Response("the Files API is outside ZDR", { status: 404 });
    }
    if (href.endsWith("/ocr") && init?.method === "POST") {
      calls.ocr += 1;
      if (options.status && options.status !== 200) {
        return new Response(JSON.stringify({ detail: "synthetic refusal" }), { status: options.status });
      }
      const body = init.body;
      assert.ok(body instanceof Blob || typeof body === "string", "the OCR body is JSON text, never a multipart upload");
      calls.bodies.push(JSON.parse(typeof body === "string" ? body : await body.text()) as Record<string, unknown>);
      return Response.json(answer(pageCount, options));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetcher, calls };
}

/** The document bytes a recorded OCR body carries inline, or null when it is not a PDF data URI. */
function inlinePdf(body: Record<string, unknown> | undefined): Uint8Array | null {
  const document = body?.document as { type?: string; document_url?: string } | undefined;
  const prefix = "data:application/pdf;base64,";
  if (document?.type !== "document_url" || !document.document_url?.startsWith(prefix)) return null;
  return new Uint8Array(Buffer.from(document.document_url.slice(prefix.length), "base64"));
}

const decode = (bytes: Uint8Array | undefined) => JSON.parse(new TextDecoder().decode(bytes));

describe("OCR reader provider switch", () => {
  it("defaults to the RunPod reader and accepts only reader or mistral", () => {
    assert.equal(ocrReaderProvider({}), "reader");
    assert.equal(ocrReaderProvider({ TAVONEL_OCR_PROVIDER: "  " }), "reader");
    assert.equal(ocrReaderProvider({ TAVONEL_OCR_PROVIDER: " Mistral " }), "mistral");
    for (const value of ["rapidocr", "runpod", "mistral-ocr-4", "1"]) {
      assert.throws(() => ocrReaderProvider({ TAVONEL_OCR_PROVIDER: value }), MistralOcrConfigError, value);
    }
  });
});

describe("Mistral OCR 4 answer qualification", () => {
  it("keeps the measured page, block geometry and confidence", () => {
    const document = qualifyMistralOcrResponse(answer(3));
    assert.ok(document);
    assert.equal(document.pages.length, 3);
    const [title, list, table, footer] = document.pages[0].blocks;
    assert.equal(title.type, "title");
    assert.deepEqual(title.bbox1000, [68, 52, 848, 88]);
    assert.equal(list.bbox1000[2], 999);
    assert.equal(table.confidence, 0.9998129676711948);
    // An unscored block takes the page's average score, not a made-up 1.
    assert.equal(footer.confidence, 0.8812);
    assert.equal(document.pages[0].confidence, 0.8812);
  });

  it("refuses an answer whose page indexes are not the document's own", () => {
    const gapped = answer(3);
    gapped.pages[1].index = 2;
    assert.equal(qualifyMistralOcrResponse(gapped), null);
    const noDimensions = answer(1);
    Reflect.set(noDimensions.pages[0], "dimensions", null);
    assert.equal(qualifyMistralOcrResponse(noDimensions), null);
    assert.equal(qualifyMistralOcrResponse({ pages: [] }), null);
    assert.equal(qualifyMistralOcrResponse({ pages: "three" }), null);
  });

  it("builds one range with every page listed exactly once, and clamps the last range", () => {
    const document = qualifyMistralOcrResponse(answer(3, { emptyPages: new Set([1]) }));
    assert.ok(document);
    const last = mistralPageRangeBody(document, 2, 8, `sha256:${"a".repeat(64)}`);
    assert.ok(last);
    assert.deepEqual(last.pageRange, { start0: 2, end0: 3 });
    assert.deepEqual(last.pages, [{ pageNumber1: 3, pageStatus: "ok" }]);
    assert.deepEqual(last.regions.map((region) => region.order), [0, 1, 2, 3]);

    const middle = mistralPageRangeBody(document, 0, 2, `sha256:${"a".repeat(64)}`);
    assert.ok(middle);
    assert.deepEqual(middle.pages.map((page) => page.pageStatus), ["ok", "no_text"]);
    assert.equal(mistralPageRangeBody(document, 3, 8, `sha256:${"a".repeat(64)}`), null);
  });

  it("writes the schema's one block type for every region, block-derived or not", () => {
    const measured = qualifyMistralOcrResponse(answer(1));
    assert.ok(measured);
    const blocks = mistralPageRangeBody(measured, 0, 1, `sha256:${"a".repeat(64)}`);
    assert.ok(blocks);
    // The reader keeps the kind it measured ...
    assert.deepEqual(measured.pages[0].blocks.map((block) => block.type), ["title", "list", "table", "footer"]);
    // ... and the region the compiler reads carries only the type it accepts.
    assert.deepEqual(blocks.regions.map((region) => region.blockType),
      ["paragraph", "paragraph", "paragraph", "paragraph"]);
  });

  it("falls back to page markdown when the reader returned no blocks", () => {
    const document = qualifyMistralOcrResponse(answer(2, { noBlocks: true }));
    assert.ok(document);
    const body = mistralPageRangeBody(document, 0, 2, `sha256:${"a".repeat(64)}`);
    assert.ok(body);
    assert.deepEqual(body.regions.map((region) => region.blockType), ["paragraph", "paragraph"]);
    assert.deepEqual(body.regions[0].bbox1000, [0, 0, 1000, 1000]);
    const whole = mistralWholeDocumentBody(document, `sha256:${"a".repeat(64)}`);
    assert.ok(whole);
    assert.equal(whole.text, body.regions.map((region) => region.text).join("\n").trim());
  });

  it("answers null for a document with no text at all", () => {
    const document = qualifyMistralOcrResponse(answer(2, { emptyPages: new Set([0, 1]) }));
    assert.ok(document);
    assert.equal(mistralWholeDocumentBody(document, `sha256:${"a".repeat(64)}`), null);
  });
});

describe("Mistral reader through the Foundation OCR dispatch", () => {
  it("pins the same version-explicit model in code and in the deployed vars", () => {
    const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    assert.equal(MISTRAL_OCR_MODEL_DEFAULT, "mistral-ocr-4-1");
    assert.equal(/^\s*"MISTRAL_OCR_MODEL":\s*"([^"]*)"/mu.exec(config)?.[1], MISTRAL_OCR_MODEL_DEFAULT);
  });

  it("reads once, inline, and assembles the same ocr.json ranges produce", async () => {
    const ranged = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const reader = mistralApi(20);
    const assembled = await dispatchOcrAfterSanitize(envFor(ranged, { FOUNDATION_OCR_PAGE_RANGE_SIZE: "8" }), IMMUTABLE, reader.fetcher);
    assert.equal(assembled.status, "written");
    assert.equal(reader.calls.ocr, 1);
    assert.equal(reader.calls.files, 0);
    assert.equal(reader.calls.bodies[0].model, "mistral-ocr-4-1");
    assert.equal(reader.calls.bodies[0].include_blocks, true);
    assert.equal(reader.calls.bodies[0].confidence_scores_granularity, "block");
    assert.equal(reader.calls.bodies[0].table_format, "markdown");
    assert.deepEqual(assembled.pageRanges?.map((range) => [range.start0, range.end0]),
      [[0, 8], [8, 16], [16, 20]]);

    const whole = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const single = await dispatchOcrAfterSanitize(envFor(whole), IMMUTABLE, mistralApi(20).fetcher);
    assert.equal(single.status, "written");
    assert.deepEqual(ranged.objects.get(OCR_JSON), whole.objects.get(OCR_JSON));

    const stored = decode(ranged.objects.get(OCR_JSON));
    assert.equal(stored.schemaVersion, "tavonel.ocr_result.v2");
    assert.equal(stored.pageCount, 20);
    assert.equal(stored.inputSha256, await sha256DigestHeader(PDF_BYTES));
    assert.equal(stored.text, stored.regions.map((region: { text: string }) => region.text).join("\n").trim());
    assert.equal(stored.regions[0].authority, "unknown");
  });

  it("never forwards the RunPod key, the RunPod HMAC or a RunPod header to Mistral", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const reader = mistralApi(4);
    await dispatchOcrAfterSanitize(envFor(r2, {
      FOUNDATION_OCR_PAGE_RANGE_SIZE: "4", RUNPOD_API_KEY: "SYNTHETIC-RUNPOD", TAVONEL_OCR_HMAC: "SYNTHETIC-HMAC",
      FOUNDATION_OCR_URL: "https://tavonel-foundation-ocr.example/v1/ocr",
    }), IMMUTABLE, reader.fetcher);
    for (const headers of reader.calls.headers) {
      assert.equal(headers.get("authorization"), `Bearer ${API_KEY}`);
      assert.equal(headers.get("x-tavonel-ocr-signature"), null);
      assert.equal(headers.get("x-tavonel-ocr-page-range"), null);
    }
  });

  it("refuses a document with no text instead of writing an empty ocr.json", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const result = await dispatchOcrAfterSanitize(envFor(r2, { FOUNDATION_OCR_PAGE_RANGE_SIZE: "8" }), IMMUTABLE,
      mistralApi(3, { emptyPages: new Set([0, 1, 2]) }).fetcher);
    assert.equal(result.status, "failed");
    assert.equal(result.reasonCode, "OCR_HTTP_REJECTED");
    assert.equal(r2.objects.has(OCR_JSON), false);
  });

  it("keeps a provider refusal retryable only when the provider was unavailable", async () => {
    const unavailable = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const retryable = await dispatchOcrAfterSanitize(envFor(unavailable), IMMUTABLE, mistralApi(2, { status: 503 }).fetcher);
    assert.equal(retryable.reasonCode, "OCR_HTTP_UNAVAILABLE");
    assert.equal(retryable.computeCredits, 0);

    const rejected = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const semantic = await dispatchOcrAfterSanitize(envFor(rejected), IMMUTABLE, mistralApi(2, { status: 422 }).fetcher);
    assert.equal(semantic.reasonCode, "OCR_HTTP_REJECTED");
    assert.equal(semantic.computeCredits, 2);
  });

  for (const ranges of [undefined, "8"]) {
    it(`keeps a Mistral 429 and its Retry-After apart from a 5xx (page ranges ${ranges ?? "off"})`, async () => {
      const dispatch = (fetcher: typeof fetch) => dispatchOcrAfterSanitize(
        envFor(new FakeR2({ [IMMUTABLE]: PDF_BYTES }), ranges ? { FOUNDATION_OCR_PAGE_RANGE_SIZE: ranges } : {}), IMMUTABLE, fetcher);

      const throttled = await dispatch(async () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }));
      assert.equal(throttled.rateLimited, true);
      assert.equal(throttled.retryAfterSeconds, 120);
      assert.equal(throttled.computeCredits, 0);
      assert.equal(ocrFailureKind(throttled.reasonCode), "transport");

      const bare = await dispatch(async () => new Response("slow down", { status: 429 }));
      assert.equal(bare.rateLimited, true);
      assert.equal(bare.retryAfterSeconds, undefined);

      const down = await dispatch(async () => new Response("down", { status: 503, headers: { "retry-after": "120" } }));
      assert.equal(down.rateLimited, undefined);
      assert.equal(down.retryAfterSeconds, undefined);
    });
  }

  it("reads Retry-After as seconds or an HTTP-date, capped, and nothing else", () => {
    const now = Date.parse("Fri, 01 Jan 2027 00:00:00 GMT");
    assert.equal(parseRetryAfterSeconds("45", now), 45);
    assert.equal(parseRetryAfterSeconds("Fri, 01 Jan 2027 00:02:00 GMT", now), 120);
    assert.equal(parseRetryAfterSeconds("999999", now), 300);
    assert.equal(parseRetryAfterSeconds("Sat, 02 Jan 2027 00:00:00 GMT", now), 300);
    for (const value of [null, "", "0", "-5", "1.5", "soon", "Thu, 31 Dec 2026 23:59:00 GMT"]) {
      assert.equal(parseRetryAfterSeconds(value, now), undefined, String(value));
    }
  });

  for (const status of [400, 404, 408, 409, 413, 415, 422]) {
    const documentCaused = status === 413 || status === 415 || status === 422;
    it(`Mistral HTTP ${status} is ${documentCaused ? "a refusal of the document" : "retryable and free"}`, async () => {
      const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
      const result = await dispatchOcrAfterSanitize(envFor(r2), IMMUTABLE, mistralApi(2, { status }).fetcher);
      assert.equal(result.reasonCode, documentCaused ? "OCR_HTTP_REJECTED" : "OCR_HTTP_UNAVAILABLE");
      assert.equal(result.computeCredits, documentCaused ? 2 : 0);
    });
  }

  it("refuses to run without its key, without touching the document", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const reader = mistralApi(2);
    await assert.rejects(
      dispatchOcrAfterSanitize(envFor(r2, { MISTRAL_API_KEY: " " }), IMMUTABLE, reader.fetcher),
      OcrEvidenceRetryableError,
    );
    await assert.rejects(
      dispatchOcrAfterSanitize(envFor(r2, { TAVONEL_OCR_PROVIDER: "rapidocr" }), IMMUTABLE, reader.fetcher),
      MistralOcrConfigError,
    );
    assert.equal(reader.calls.ocr, 0);
    assert.deepEqual(r2.puts, []);
  });
});

describe("Mistral reader is Zero-Data-Retention shaped: /ocr only, no /files", () => {
  it("sends the sanitized PDF as a Base64 data URI and makes exactly one request, to /ocr", async () => {
    const r2 = new FakeR2({ [IMMUTABLE]: PDF_BYTES });
    const reader = mistralApi(20);
    const result = await dispatchOcrAfterSanitize(envFor(r2, { FOUNDATION_OCR_PAGE_RANGE_SIZE: "8" }), IMMUTABLE, reader.fetcher);
    assert.equal(result.status, "written");
    // Three ranges were served from one read: no upload, no delete, no second OCR call.
    assert.deepEqual(reader.calls.requests, ["POST https://api.mistral.ai/v1/ocr"]);
    assert.equal(reader.calls.files, 0);
    const body = reader.calls.bodies[0];
    assert.deepEqual(body.document && Object.keys(body.document), ["type", "document_url"]);
    assert.equal(JSON.stringify(body).includes("file_id"), false);
    assert.deepEqual(inlinePdf(body), PDF_BYTES);
    const headers = reader.calls.headers[0];
    assert.equal(headers.get("authorization"), `Bearer ${API_KEY}`);
    assert.equal(headers.get("content-type"), "application/json");
  });

  it("makes no /files call on any path, including refusals and a custom API base", async () => {
    for (const status of [400, 401, 429, 503]) {
      const reader = mistralApi(2, { status });
      await dispatchOcrAfterSanitize(envFor(new FakeR2({ [IMMUTABLE]: PDF_BYTES })), IMMUTABLE, reader.fetcher);
      assert.equal(reader.calls.files, 0, `status ${status}`);
      assert.deepEqual(reader.calls.requests, ["POST https://api.mistral.ai/v1/ocr"], `status ${status}`);
    }
    const custom = mistralApi(2);
    const transport = createMistralOcrTransport(
      { MISTRAL_API_KEY: API_KEY, MISTRAL_OCR_API_BASE: "https://mistral.example/v1///", MISTRAL_OCR_MODEL: "mistral-ocr-override" },
      custom.fetcher,
    );
    const form = new FormData();
    form.set("source", new Blob([PDF_BYTES], { type: "application/pdf" }), "sanitized.pdf");
    const response = await transport("https://mistral.invalid/v1/ocr", {
      method: "POST", headers: { "x-tavonel-input-sha256": await sha256DigestHeader(PDF_BYTES) }, body: form,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(custom.calls.requests, ["POST https://mistral.example/v1/ocr"]);
    assert.equal(custom.calls.bodies[0].model, "mistral-ocr-override");
  });

  it("carries a multi-slice binary document through Base64 byte for byte", async () => {
    // 0x6000-byte slices: this document spans several, ends on a partial one, and holds every byte value.
    const big = Uint8Array.from({ length: 0x6000 * 3 + 1234 }, (_unused, index) => (index * 31 + (index >> 8)) & 0xff);
    const reader = mistralApi(1);
    const transport = createMistralOcrTransport({ MISTRAL_API_KEY: API_KEY }, reader.fetcher);
    const form = new FormData();
    form.set("source", new Blob([big], { type: "application/pdf" }), "sanitized.pdf");
    const response = await transport("https://mistral.invalid/v1/ocr", {
      method: "POST", headers: { "x-tavonel-input-sha256": await sha256DigestHeader(big) }, body: form,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(inlinePdf(reader.calls.bodies[0]), big);
    assert.equal(reader.calls.files, 0);
  });

  it("base64Slices joins to the standard Base64 for every length around a slice boundary", () => {
    for (const length of [0, 1, 2, 3, 0x5fff, 0x6000, 0x6001, 0x6000 * 2 + 2]) {
      const bytes = Uint8Array.from({ length }, (_unused, index) => (index * 7 + 3) & 0xff);
      assert.equal(base64Slices(bytes).join(""), Buffer.from(bytes).toString("base64"), String(length));
    }
  });
});

describe("Mistral transport contract", () => {
  const sourceForm = async () => {
    const form = new FormData();
    form.set("source", new Blob([PDF_BYTES], { type: "application/pdf" }), "sanitized.pdf");
    return form;
  };

  it("answers a digest that does not match the uploaded bytes with a refusal, not a read", async () => {
    const reader = mistralApi(2);
    const transport = createMistralOcrTransport({ MISTRAL_API_KEY: API_KEY }, reader.fetcher);
    const response = await transport("https://mistral.invalid/v1/ocr", {
      method: "POST",
      headers: { "x-tavonel-input-sha256": `sha256:${"0".repeat(64)}` },
      body: await sourceForm(),
    });
    assert.equal(response.status, 422);
    assert.equal(reader.calls.ocr, 0);
  });

  it("answers the whole-document contract when no range is asked", async () => {
    const reader = mistralApi(3);
    const transport = createMistralOcrTransport({ MISTRAL_API_KEY: API_KEY }, reader.fetcher);
    const digest = await sha256DigestHeader(PDF_BYTES);
    const response = await transport("https://mistral.invalid/v1/ocr", {
      method: "POST", headers: { "x-tavonel-input-sha256": digest }, body: await sourceForm(),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.schemaVersion, "tavonel.ocr_result.v2");
    assert.equal(body.pageCount, 3);
    assert.equal(body.inputSha256, digest);
  });

  it("reuses one read for every range and re-reads only after a refusal", async () => {
    const reader = mistralApi(10);
    const transport = createMistralOcrTransport({ MISTRAL_API_KEY: API_KEY }, reader.fetcher);
    const digest = await sha256DigestHeader(PDF_BYTES);
    const ask = async (range: string) => transport("https://mistral.invalid/v1/ocr", {
      method: "POST", headers: { "x-tavonel-input-sha256": digest, "x-tavonel-ocr-page-range": range }, body: await sourceForm(),
    });
    const first = await ask("0-8");
    assert.equal(first.status, 200);
    assert.equal((await ask("8-16")).status, 200);
    assert.equal((await ask("8-16")).status, 200);
    assert.equal(reader.calls.ocr, 1);
    assert.equal(reader.calls.files, 0);
    // A range past the last page is a refusal about this call, not a cached empty answer.
    assert.equal((await ask("16-24")).status, 422);
  });
});
