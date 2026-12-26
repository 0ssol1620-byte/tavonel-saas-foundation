import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { routePage } from "./jev-ocr-skip";
import { dispatchOcrAfterSanitize, startOcrProgress, updateOcrProgress, type OcrDispatchEnv } from "./ocr";
import { prefetchTextLayer, type TextLayerShadowEnv } from "./text-layer-shadow";
import { buildFixturePdf } from "./test-pdf-fixture";

const DIR = "immutable/pilot-abc/pilot-abc/doc_1/abcdabcdabcdabcdabcdabcdabcdabcd";
const PDF_KEY = `${DIR}/sanitized.pdf`;
const SOURCE = `sha256:${"a".repeat(64)}`;
const CDR = "https://tavonel-cdr-synthetic-317850201666.asia-northeast3.run.app/v1/disarm";
const TEXT = "Total net sales 391,035 and cost of sales 210,352 for the fiscal year";
const CLEAN = { nativeChars: 58, imageCoverage: 0, garbledRatio: 0, drawnAnnotations: 0 };

class Bucket {
  readonly objects = new Map<string, Uint8Array>();
  async get(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { size: bytes.byteLength, arrayBuffer: async () => bytes.slice().buffer } : null;
  }
  async put(key: string, value: Uint8Array, options?: { onlyIf?: unknown }) {
    if (options?.onlyIf && this.objects.has(key)) return null;
    this.objects.set(key, value.slice());
    return { etag: "new" };
  }
  json(name: string) {
    const bytes = this.objects.get(`${DIR}/${name}`);
    return bytes ? JSON.parse(new TextDecoder().decode(bytes)) : null;
  }
}

const layerPage = (n: number, overrides: Record<string, unknown> = {}) => ({
  pageNumber1: n, path: "textlayer", text: `Page ${n} ${TEXT}`,
  lines: [{ text: `Page ${n} ${TEXT}`, bbox1000: [100, 100, 900, 130] }], routeMetrics: CLEAN, ...overrides,
});

const layer = (pages: unknown[], overrides: Record<string, unknown> = {}) =>
  ({ schemaVersion: "tavonel.cdr_text_layer.v1", status: "extracted", inputSha256: SOURCE, pages, ...overrides });

/** Dispatches one Mistral read; the fake provider answers exactly the pages it is asked for. */
async function dispatch(pageCount: number, stored: unknown, overrides: Partial<OcrDispatchEnv> & { TAVONEL_JEV_OCR_SKIP_ENABLED?: string } = {}) {
  const bucket = new Bucket();
  bucket.objects.set(PDF_KEY, buildFixturePdf({ imageBytes: Array.from({ length: pageCount }, () => 64) }).bytes);
  if (stored !== undefined) {
    bucket.objects.set(`${DIR}/text-layer.json`, new TextEncoder().encode(typeof stored === "string" ? stored : JSON.stringify(stored)));
  }
  const requests: Array<Record<string, unknown>> = [];
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(await (init?.body as Blob).text()) as { pages?: number[] };
    requests.push(body);
    const pages = body.pages ?? Array.from({ length: pageCount }, (_unused, index) => index);
    return new Response(JSON.stringify({
      pages: pages.map((index) => ({ index, markdown: `ocr page ${index + 1}`, dimensions: { width: 1000, height: 1000 } })),
    }));
  }) as typeof fetch;
  const env = {
    FOUNDATION_QUARANTINE: bucket, FOUNDATION_R2_BUCKET: "tavonel-saas-foundation-quarantine",
    TAVONEL_OCR_PROVIDER: "mistral", MISTRAL_API_KEY: "SYNTHETIC-MISTRAL-KEY-not-a-secret",
    TAVONEL_JEV_OCR_SKIP_ENABLED: "1", ...overrides,
  } as unknown as OcrDispatchEnv;
  const result = await dispatchOcrAfterSanitize(env, PDF_KEY, fetcher, undefined, undefined, undefined, SOURCE);
  return { bucket, requests, result, ocr: bucket.json("ocr.json"), receipt: bucket.json("jev-ocr-route.json") };
}

const texts = (ocr: { regions: Array<{ text: string }> }) => ocr.regions.map((region) => region.text);

describe("page rule", () => {
  const cases: Array<[string, Record<string, unknown>, string, "textlayer" | "ocr"]> = [
    ["clean native page", {}, "NATIVE_CLEAN", "textlayer"],
    ["49 native chars", { routeMetrics: { ...CLEAN, nativeChars: 49 } }, "NATIVE_CHARS_LOW", "ocr"],
    ["50 native chars", { routeMetrics: { ...CLEAN, nativeChars: 50 } }, "NATIVE_CLEAN", "textlayer"],
    ["image at 5%", { routeMetrics: { ...CLEAN, imageCoverage: 0.05 } }, "IMAGE_COVERAGE", "ocr"],
    ["image under 5%", { routeMetrics: { ...CLEAN, imageCoverage: 0.0499 } }, "NATIVE_CLEAN", "textlayer"],
    ["garbled at 2%", { routeMetrics: { ...CLEAN, garbledRatio: 0.02 } }, "GARBLED_TEXT", "ocr"],
    ["no metrics", { routeMetrics: undefined }, "METRIC_MISSING", "ocr"],
    ["one metric missing", { routeMetrics: { nativeChars: 58, imageCoverage: 0 } }, "METRIC_MISSING", "ocr"],
    ["NaN metric", { routeMetrics: { ...CLEAN, imageCoverage: Number.NaN } }, "METRIC_MISSING", "ocr"],
    ["string metric", { routeMetrics: { ...CLEAN, garbledRatio: "0" } }, "METRIC_MISSING", "ocr"],
    ["drawn annotation", { routeMetrics: { ...CLEAN, drawnAnnotations: 1 } }, "DRAWN_ANNOTATIONS", "ocr"],
    ["hidden-text path", { path: "ocr:hidden-text-suspect" }, "LAYER_NOT_TEXTLAYER", "ocr"],
    ["lines missing", { lines: [] }, "TEXT_LINES_UNUSABLE", "ocr"],
    ["lines drop text", { lines: [{ text: "Page 1", bbox1000: [0, 0, 10, 10] }] }, "TEXT_LINES_UNUSABLE", "ocr"],
  ];
  for (const [name, overrides, reason, path] of cases) {
    it(name, () => {
      const decision = routePage(layerPage(1, overrides), 1);
      assert.deepEqual([decision.reason, decision.path, decision.blocks !== null], [reason, path, path === "textlayer"]);
    });
  }
});

describe("OCR skip on the Mistral path", () => {
  it("serves a clean document from the layer without calling Mistral", async () => {
    const run = await dispatch(2, layer([layerPage(1), layerPage(2)]));
    assert.equal(run.result.status, "written");
    assert.equal(run.requests.length, 0);
    assert.equal(run.ocr.pageCount, 2);
    assert.deepEqual(texts(run.ocr), [`Page 1 ${TEXT}`, `Page 2 ${TEXT}`]);
    assert.equal(run.receipt.servedPages, 2);
  });

  for (const ranges of [undefined, "2"]) {
    it(`asks only for escalated pages and merges in page order (range size ${ranges ?? "unset"})`, async () => {
      const low = layerPage(2, { routeMetrics: { ...CLEAN, nativeChars: 3 } });
      const run = await dispatch(3, layer([layerPage(1), low, layerPage(3)]), { FOUNDATION_OCR_PAGE_RANGE_SIZE: ranges });
      assert.equal(run.result.status, "written");
      assert.equal(run.requests.length, 1);
      assert.deepEqual(run.requests[0].pages, [1]);
      assert.deepEqual(texts(run.ocr), [`Page 1 ${TEXT}`, "ocr page 2", `Page 3 ${TEXT}`]);
      assert.deepEqual(run.ocr.regions.map((r: { pageNumber1: number; order: number }) => [r.pageNumber1, r.order]), [[1, 0], [2, 1], [3, 2]]);
      assert.deepEqual([run.receipt.servedPages, run.receipt.ocrPages], [2, 1]);
      assert.deepEqual(run.receipt.pages.map((p: { path: string; reason: string }) => [p.path, p.reason]),
        [["textlayer", "NATIVE_CLEAN"], ["ocr", "NATIVE_CHARS_LOW"], ["textlayer", "NATIVE_CLEAN"]]);
      assert.equal(run.receipt.ocrJsonSha256, `sha256:${createHash("sha256").update(run.bucket.objects.get(`${DIR}/ocr.json`)!).digest("hex")}`);
    });
  }

  for (const flag of ["", "0", "true"]) {
    it(`flag "${flag}" reads every page as before and writes no route receipt`, async () => {
      const run = await dispatch(2, layer([layerPage(1), layerPage(2)]), { TAVONEL_JEV_OCR_SKIP_ENABLED: flag });
      assert.equal(run.requests.length, 1);
      assert.equal("pages" in run.requests[0], false);
      assert.deepEqual(texts(run.ocr), ["ocr page 1", "ocr page 2"]);
      assert.equal(run.receipt, null);
    });
  }

  const unusable: Array<[string, unknown]> = [
    ["missing", undefined],
    ["not JSON", "{"],
    ["refused", layer([layerPage(1), layerPage(2)], { status: "refused" })],
    ["about another source", layer([layerPage(1), layerPage(2)], { inputSha256: `sha256:${"b".repeat(64)}` })],
    ["short of a page", layer([layerPage(1)])],
    ["misnumbered", layer([layerPage(2), layerPage(1)])],
  ];
  for (const [name, stored] of unusable) {
    it(`reads every page when the layer is ${name}`, async () => {
      const run = await dispatch(2, stored);
      assert.equal(run.requests.length, 1);
      assert.equal("pages" in run.requests[0], false);
      assert.deepEqual(texts(run.ocr), ["ocr page 1", "ocr page 2"]);
    });
  }

  it("says in the bucket why a flag that is on routed nothing", async () => {
    const run = await dispatch(2, undefined, { FOUNDATION_OCR_PAGE_RANGE_SIZE: "8" });
    assert.deepEqual([run.receipt.status, run.receipt.reason, run.receipt.servedPages, run.receipt.sourceSha256],
      ["full_ocr", "text_layer_missing", 0, SOURCE]);
  });
});

describe("OCR progress", () => {
  const PDF_SHA = `sha256:${"c".repeat(64)}`;

  it("is create-once, moves on, and is never invented for a document that has none", async () => {
    const bucket = new Bucket();
    await updateOcrProgress(bucket, PDF_KEY, { state: "read" });
    assert.equal(bucket.json("ocr-progress.json"), null);
    await startOcrProgress(bucket, PDF_KEY, PDF_SHA);
    await updateOcrProgress(bucket, PDF_KEY, { pagesRead: 8, pageCount: 10, regionsFound: 4 });
    await startOcrProgress(bucket, PDF_KEY, PDF_SHA);
    const progress = bucket.json("ocr-progress.json");
    assert.deepEqual([progress.state, progress.pagesRead, progress.pageCount, progress.inputSha256], ["reading", 8, 10, PDF_SHA]);
  });
});

describe("text layer prefetch", () => {
  const env = (bucket: Bucket): TextLayerShadowEnv => ({
    FOUNDATION_QUARANTINE: bucket, TAVONEL_CDR_URL: CDR, TAVONEL_CDR_HMAC: "foundation-cdr-hmac-fixture-secret-ok",
  });
  const run = async (status: number) => {
    const bucket = new Bucket();
    const body = JSON.stringify(layer([layerPage(1)]));
    const fetcher = (async () => new Response(body, { status, headers: {
      "x-tavonel-input-sha256": SOURCE, "x-tavonel-text-layer-sha256": `sha256:${createHash("sha256").update(body).digest("hex")}`,
    } })) as typeof fetch;
    const failure = await prefetchTextLayer({
      env: env(bucket), immutablePdfKey: PDF_KEY, inputSha256: SOURCE, fetcher, now: () => new Date(),
      newRequestId: () => "request-id-000000000001",
      source: { bytes: new TextEncoder().encode("source").buffer, filename: "a.pdf", contentType: "application/pdf" },
    });
    return { failure, stored: bucket.json("text-layer.json") };
  };
  it("stores a verified layer before OCR", async () => assert.equal((await run(200)).stored.pages.length, 1));
  it("stores nothing and names the reason when the CDR does not answer with one", async () =>
    assert.deepEqual(await run(503), { failure: "cdr_text_layer_disabled", stored: null }));
});
