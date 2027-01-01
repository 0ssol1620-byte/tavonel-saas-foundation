import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { failureClasses } from "../../../shared/uskcEnums";
import { PermanentReject, RetryableError } from "./errors";
import { PRIVATE_CDR_ORIGIN, IDENTITY_BROKER } from "./identity";
import { cdrRequestSignature, sha256DigestHeader } from "./hmac";
import { OCR_COLD_START_RETRY_DELAYS_S, coldStartRetryDelay, rateLimitRetryDelay, handleQueue, handleRequest, type Env, retryBackoffDelay } from "./index";
import { cdrReceiptSiblingKey, immutableObjectKey, ocrReviewSiblingKey, ocrSiblingKey } from "./keys";
import { OcrEvidenceRetryableError } from "./ocr";
import {
  CDR_DETAIL_FAILURE_CLASS,
  cdrRefusalFailureClass,
  asSourceRefusal,
  cdrRejectSiblingKey,
  sanitizeObject,
  type R2BucketLike,
  type R2ObjectLike,
} from "./sanitize";

const FIXTURE_SECRET = "foundation-cdr-hmac-fixture-secret-ok";
const SYNTHETIC_URL = "https://tavonel-cdr-synthetic-317850201666.asia-northeast3.run.app/v1/disarm";
const SYNTHETIC_HEALTH = "https://tavonel-cdr-synthetic-317850201666.asia-northeast3.run.app/health";
const PROD_URL = "https://tavonel-pdf-cdr.example.run.app/v1/disarm";
const FOUNDATION_OCR = "https://tavonel-foundation-ocr.example/v1/ocr";
const SETTLEMENT_URL = "https://tavonel-saas-foundation.vercel.app/api/internal/billing/settle";
const MANUAL_TRIGGER_TOKEN = "foundation-manual-trigger-fixture-token";
const SOURCE_KEY = "quarantine/ws_pilot/doc_1/source";
const SOURCE_BYTES = new TextEncoder().encode("%PDF-1.4 fixture");
const SANITIZED_BYTES = new TextEncoder().encode("%PDF-1.4 sanitized-fixture");

class FakeR2 implements R2BucketLike {
  readonly objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  readonly puts: Array<{ key: string; options: { onlyIf?: { etagDoesNotMatch?: string }; customMetadata?: { stage: string } } }> = [];
  deleted: string[] = [];

  constructor(initial?: Record<string, Uint8Array>) {
    for (const [key, bytes] of Object.entries(initial || {})) {
      this.objects.set(key, { bytes, contentType: "application/pdf" });
    }
  }

  async list({ prefix }: { prefix: string }): Promise<{ objects: Array<{ key: string }> }> {
    return { objects: [...this.objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })) };
  }

  async get(key: string): Promise<R2ObjectLike | null> {
    const found = this.objects.get(key);
    if (!found) {
      return null;
    }
    return {
      size: found.bytes.byteLength,
      httpMetadata: { contentType: found.contentType },
      arrayBuffer: async () => found.bytes.slice().buffer as ArrayBuffer,
    };
  }

  async put(
    key: string,
    value: ArrayBuffer | Uint8Array,
    options: {
      httpMetadata: { contentType: string };
      customMetadata: { stage: string };
      onlyIf?: { etagDoesNotMatch: string };
    },
  ): Promise<unknown> {
    this.puts.push({ key, options });
    if (this.objects.has(key) && options.onlyIf?.etagDoesNotMatch === "*") {
      return null;
    }
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    this.objects.set(key, { bytes, contentType: options.httpMetadata.contentType });
    return { etag: "new" };
  }
}

function envFor(r2: FakeR2, overrides: Partial<Env> = {}): Env {
  return {
    FOUNDATION_QUARANTINE: r2 as unknown as Env["FOUNDATION_QUARANTINE"],
    TAVONEL_CDR_URL: SYNTHETIC_URL,
    TAVONEL_CDR_HEALTH_URL: SYNTHETIC_HEALTH,
    TAVONEL_CDR_PROVIDER: "tavonel_pdf_raster",
    FOUNDATION_R2_BUCKET: "tavonel-saas-foundation-quarantine",
    TAVONEL_CDR_HMAC: FIXTURE_SECRET,
    FOUNDATION_OCR_URL: "",
    FOUNDATION_BILLING_SETTLEMENT_URL: SETTLEMENT_URL,
    FOUNDATION_BILLING_SETTLEMENT_HMAC: "foundation-settlement-hmac-fixture-secret-ok",
    FOUNDATION_MANUAL_TRIGGER_TOKEN: MANUAL_TRIGGER_TOKEN,
    ...overrides,
  };
}

function outputSha256(): string {
  return `sha256:${createHash("sha256").update(SANITIZED_BYTES).digest("hex")}`;
}

describe("CDR response transport bounds", () => {
  it("obtains identity then sends it only to the private CDR target", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const calls: string[] = [];
    await sanitizeObject(envFor(r2, { TAVONEL_CDR_URL: `${PRIVATE_CDR_ORIGIN}/v1/disarm`,
      FOUNDATION_CDR_IDENTITY_HMAC: "fixture-identity-broker-secret-32-chars" }), SOURCE_KEY, async (url, init) => {
      calls.push(String(url));
      if (String(url) === IDENTITY_BROKER) {
        assert.equal(init?.body, undefined);
        return Response.json({ audience: PRIVATE_CDR_ORIGIN, token: "fixture.identity.signature" });
      }
      assert.equal(String(url), `${PRIVATE_CDR_ORIGIN}/v1/disarm`);
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture.identity.signature");
      assert.ok(new Headers(init?.headers).get("x-tavonel-cdr-signature"));
      return cleanCdrFetch(url, init);
    });
    assert.deepEqual(calls, [IDENTITY_BROKER, `${PRIVATE_CDR_ORIGIN}/v1/disarm`]);
    assert.ok(r2.puts.length > 0);
  });
  it("does not send source bytes or persist output when identity is refused", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const calls: string[] = [];
    await assert.rejects(sanitizeObject(envFor(r2, { TAVONEL_CDR_URL: `${PRIVATE_CDR_ORIGIN}/v1/disarm`,
      FOUNDATION_CDR_IDENTITY_HMAC: "fixture-identity-broker-secret-32-chars" }), SOURCE_KEY, async url => {
      calls.push(String(url)); return new Response(null, { status: 429 });
    }), RetryableError);
    assert.deepEqual(calls, [IDENTITY_BROKER]); assert.equal(r2.puts.length, 0);
  });
  for (const declared of [null, "1", String(19 * 1024 * 1024)]) {
    it(`cancels oversized output before persistence (declared ${declared})`, async () => {
      const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
      let canceled = false;
      let calls = 0;
      const fetcher: typeof fetch = async (_input, init) => {
        calls += 1;
        assert.equal(init?.redirect, "manual");
        assert.ok(init?.signal);
        const headers = new Headers({ "content-type": "application/pdf", "x-tavonel-cdr-status": "clean",
          "x-tavonel-input-sha256": await sha256DigestHeader(SOURCE_BYTES), "x-tavonel-cdr-output-sha256": outputSha256() });
        if (declared !== null) headers.set("content-length", declared);
        return new Response(new ReadableStream({
          pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
          cancel() { canceled = true; },
        }), { headers });
      };
      // Review R1 M1: a bound breach is a named refusal, not a retry that pays for CDR again.
      await assert.rejects(sanitizeObject(envFor(r2), SOURCE_KEY, fetcher),
        (error: unknown) => asSourceRefusal(error)?.failureClass === "PARSER_OOM" && /18 MiB stage-0 bound/.test((error as Error).message));
      assert.equal(canceled, true);
      assert.equal(calls, 1);
      assert.equal(r2.puts.length, 0);
    });
  }
});

describe("persisted CDR trust boundary", () => {
  async function seeded() {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const result = await sanitizeObject(envFor(r2), SOURCE_KEY, cleanCdrFetch);
    const key = cdrReceiptSiblingKey(result.immutableKey);
    const receipt = JSON.parse(new TextDecoder().decode(r2.objects.get(key)!.bytes));
    return { r2, result, key, receipt };
  }

  for (const [name, mutate] of Object.entries({
    legacy: (r: Record<string, unknown>) => ({ ...r, schemaVersion: "tavonel.cdr_receipt.v1", targetSha256: undefined }),
    provider: (r: Record<string, unknown>) => ({ ...r, provider: "old-synthetic-provider" }),
    target: (r: Record<string, unknown>) => ({ ...r, targetSha256: "sha256:" + "0".repeat(64) }),
    status: (r: Record<string, unknown>) => ({ ...r, status: "rejected" }),
    source: (r: Record<string, unknown>) => ({ ...r, sourceKey: "quarantine/another/doc/source" }),
    input: (r: Record<string, unknown>) => ({ ...r, inputSha256: "sha256:" + "0".repeat(64) }),
    key: (r: Record<string, unknown>) => ({ ...r, immutableKey: "immutable/wrong/sanitized.pdf" }),
    digest: (r: Record<string, unknown>) => ({ ...r, outputSha256: "not-a-digest" }),
    null: () => null,
    array: () => [],
  })) {
    it(`blocks a same-output ${name} receipt collision before OCR`, async () => {
      const { r2, result, key, receipt } = await seeded();
      const old = new TextEncoder().encode(JSON.stringify(mutate(receipt)));
      r2.objects.set(key, { bytes: old, contentType: "application/json" });
      let cdr = 0;
      let ocr = 0;
      await assert.rejects(sanitizeObject(envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }), SOURCE_KEY,
        async (input, init) => {
          if (String(input) === FOUNDATION_OCR) ocr += 1;
          else cdr += 1;
          return cleanCdrFetch(input, init);
        }), RetryableError);
      assert.equal(cdr, 1);
      assert.equal(ocr, 0);
      assert.deepEqual(r2.objects.get(key)!.bytes, old);
      assert.deepEqual(r2.objects.get(result.immutableKey)!.bytes, SANITIZED_BYTES);
    });
  }

  it("rejects an immutable PDF whose persisted bytes do not match its receipt", async () => {
    const { r2, result } = await seeded();
    r2.objects.set(result.immutableKey, { bytes: SOURCE_BYTES, contentType: "application/pdf" });
    let ocr = 0;
    await assert.rejects(sanitizeObject(envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }), SOURCE_KEY,
      async (input, init) => {
        if (String(input) === FOUNDATION_OCR) ocr += 1;
        return cleanCdrFetch(input, init);
      }), RetryableError);
    assert.equal(ocr, 0);
    assert.deepEqual(r2.objects.get(result.immutableKey)!.bytes, SOURCE_BYTES);
  });

  it("keeps same-target valid redelivery free of repeated CDR calls", async () => {
    const { r2, result } = await seeded();
    const replay = await sanitizeObject(envFor(r2), SOURCE_KEY, async () => {
      throw new Error("valid persisted proof should not call CDR");
    });
    assert.equal(replay.immutableKey, result.immutableKey);
    assert.equal(replay.cdrReceipt.status, "exists");
  });

  for (const collision of ["null", "throw"] as const) {
    it(`validates a matching concurrent winner when conditional puts ${collision}`, async () => {
      const { r2, result } = await seeded();
      r2.list = async () => ({ objects: [] }); // Another delivery may finish after listing.
      const put = r2.put.bind(r2);
      r2.put = async (key, value, options) => {
        if (collision === "throw" && r2.objects.has(key)) throw new Error("precondition failed");
        return put(key, value, options);
      };
      const replay = await sanitizeObject(envFor(r2), SOURCE_KEY, cleanCdrFetch);
      assert.equal(replay.immutableKey, result.immutableKey);
      assert.equal(replay.cdrReceipt.status, "exists");
    });
  }

  it("fails closed when a fresh receipt cannot be persisted", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const put = r2.put.bind(r2);
    r2.put = async (key, value, options) => {
      if (key.endsWith("cdr-receipt.json")) throw new Error("storage unavailable");
      return put(key, value, options);
    };
    let ocr = 0;
    await assert.rejects(sanitizeObject(envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }), SOURCE_KEY,
      async (input, init) => {
        if (String(input) === FOUNDATION_OCR) ocr += 1;
        return cleanCdrFetch(input, init);
      }), RetryableError);
    assert.equal(ocr, 0);
  });

  it("uses fresh output under a new target while preserving the old synthetic evidence", async () => {
    const { r2, result, key } = await seeded();
    const oldReceipt = r2.objects.get(key)!.bytes.slice();
    const freshBytes = new TextEncoder().encode("%PDF-1.4 distinct-new-provider-output");
    const freshSha = await sha256DigestHeader(freshBytes);
    let cdr = 0;
    const next = await sanitizeObject(envFor(r2, { TAVONEL_CDR_URL: "https://private-validation.example/v1/disarm" }), SOURCE_KEY,
      async (_input, init) => {
        cdr += 1;
        return new Response(freshBytes, { headers: {
          "content-type": "application/pdf", "x-tavonel-cdr-status": "clean",
          "x-tavonel-input-sha256": new Headers(init?.headers).get("x-tavonel-input-sha256")!,
          "x-tavonel-cdr-output-sha256": freshSha,
        } });
      });
    assert.equal(cdr, 1);
    assert.notEqual(next.immutableKey, result.immutableKey);
    assert.equal(next.outputSha256, freshSha);
    assert.deepEqual(r2.objects.get(key)!.bytes, oldReceipt);
  });

  it("does not accept the same bytes after an endpoint change with unchanged provider name", async () => {
    const { r2 } = await seeded();
    await assert.rejects(sanitizeObject(envFor(r2, { TAVONEL_CDR_URL: "https://private-validation.example/v1/disarm" }),
      SOURCE_KEY, cleanCdrFetch), RetryableError);
  });
});

async function cleanCdrFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  if (url.includes("tavonel-pdf-cdr")) {
    throw new Error("unit tests must not call production CDR");
  }
  if (url.includes("/health")) {
    return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
  }
  if (url === SETTLEMENT_URL) {
    return new Response(JSON.stringify({ code: "SETTLEMENT_APPLIED" }), { status: 200 });
  }
  if (url.includes("/v1/ocr")) {
    const inputSha256 = new Headers(init?.headers).get("x-tavonel-input-sha256");
    return new Response(
      JSON.stringify({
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
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  const headers = new Headers(init?.headers);
  const inputSha = headers.get("x-tavonel-input-sha256") || "";
  return new Response(SANITIZED_BYTES, {
    status: 200,
    headers: {
      "content-type": "application/pdf",
      "x-tavonel-cdr-status": "clean",
      "x-tavonel-input-sha256": inputSha,
      "x-tavonel-cdr-output-sha256": outputSha256(),
    },
  });
}

/** What a scale-to-zero GPU endpoint looks like from the worker: the request never answers. */
async function ocrTimeout(): Promise<Response> {
  throw new Error("The operation was aborted due to timeout");
}

type QueueAttempt = {
  acks: number;
  retries: Array<number | undefined>;
  settlements: Array<Record<string, unknown>>;
  cdrCalls: number;
  ocrCalls: number;
};

async function runQueueAttempt(
  r2: FakeR2,
  attempts: number,
  ocrFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  settle: (body: Record<string, unknown>) => Response | Promise<Response> = () => Response.json({ code: "SETTLEMENT_APPLIED" }),
): Promise<QueueAttempt> {
  const run: QueueAttempt = { acks: 0, retries: [], settlements: [], cdrCalls: 0, ocrCalls: 0 };
  await handleQueue(
    {
      messages: [{
        attempts,
        body: { object: { key: SOURCE_KEY } },
        ack: () => {
          run.acks += 1;
        },
        retry: (options?: { delaySeconds?: number }) => {
          run.retries.push(options?.delaySeconds);
        },
      }],
    } as never,
    envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
    async (input, init) => {
      const url = String(input);
      if (url === SETTLEMENT_URL) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        run.settlements.push(body);
        return settle(body);
      }
      if (url.includes("/v1/ocr")) {
        run.ocrCalls += 1;
        return ocrFetch(input, init);
      }
      run.cdrCalls += 1;
      return cleanCdrFetch(input, init);
    },
  );
  return run;
}

describe("sanitizeObject", () => {
  it("writes a create-once immutable PDF and leaves the source object in place", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const timestamp = "2026-08-29T00:00:00.000Z";
    const requestId = "fixture-request-01";
    let sawLiveHost = false;
    const result = await sanitizeObject(
      envFor(r2),
      SOURCE_KEY,
      async (input, init) => {
        const url = String(input);
        sawLiveHost = sawLiveHost || url.includes("asia-northeast3.run.app") === false;
        assert.equal(url, SYNTHETIC_URL);
        const headers = new Headers(init?.headers);
        const inputSha256 = await sha256DigestHeader(SOURCE_BYTES);
        assert.equal(headers.get("x-tavonel-input-sha256"), inputSha256);
        assert.equal(
          headers.get("x-tavonel-cdr-signature"),
          await cdrRequestSignature(FIXTURE_SECRET, timestamp, requestId, inputSha256),
        );
        const body = init?.body;
        assert.ok(body instanceof FormData);
        assert.ok(body.get("source"));
        return cleanCdrFetch(input, init);
      },
      () => new Date(timestamp),
      () => requestId,
    );
    const expectedImmutable = immutableObjectKey("ws_pilot", "doc_1", outputSha256());
    assert.equal(result.status, "clean");
    assert.equal(result.sourceKey, SOURCE_KEY);
    assert.equal(result.immutableKey, expectedImmutable);
    assert.equal(result.outputSha256, outputSha256());
    assert.equal(result.ocr.status, "skipped");
    assert.equal(r2.objects.has(SOURCE_KEY), true);
    assert.equal(r2.deleted.length, 0);
    assert.equal(r2.puts[0]?.key, expectedImmutable);
    assert.equal(r2.puts[0]?.options.onlyIf?.etagDoesNotMatch, "*");
    assert.equal(r2.puts[0]?.options.customMetadata?.stage, "immutable-approved");
    assert.equal(result.cdrReceipt.key, cdrReceiptSiblingKey(expectedImmutable));
    assert.equal(r2.objects.has(cdrReceiptSiblingKey(expectedImmutable)), true);
    const receipt = JSON.parse(new TextDecoder().decode(r2.objects.get(cdrReceiptSiblingKey(expectedImmutable))?.bytes));
    assert.equal(receipt.schemaVersion, "tavonel.cdr_receipt.v2");
    assert.equal(receipt.candidatePromotion, false);
    assert.equal(receipt.outputSha256, outputSha256());
    assert.equal(sawLiveHost, false);
    assert.equal(r2.objects.has(ocrSiblingKey(expectedImmutable)), false);
  });

  it("treats an already-present immutable object as success", async () => {
    const immutableKey = immutableObjectKey("ws_pilot", "doc_1", outputSha256());
    const r2 = new FakeR2({
      [SOURCE_KEY]: SOURCE_BYTES,
      [immutableKey]: SANITIZED_BYTES,
    });
    const result = await sanitizeObject(envFor(r2), SOURCE_KEY, cleanCdrFetch);
    assert.equal(result.status, "clean");
    assert.equal(result.immutableKey, immutableKey);
    assert.equal(result.ocr.status, "skipped");
  });

  it("skips OCR when FOUNDATION_OCR_URL is empty and still returns CDR clean", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const result = await sanitizeObject(envFor(r2, { FOUNDATION_OCR_URL: "" }), SOURCE_KEY, cleanCdrFetch);
    assert.equal(result.status, "clean");
    assert.equal(result.ocr.status, "skipped");
    assert.equal(r2.puts.some((entry) => entry.key.endsWith("cdr-receipt.json")), true);
    assert.equal(r2.puts.some((entry) => entry.key.endsWith("ocr.json")), false);
    assert.equal(r2.puts.some((entry) => entry.key.endsWith("ocr-review.json")), false);
  });

  it("writes sibling ocr.json after CDR when FOUNDATION_OCR_URL is a Foundation target", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const result = await sanitizeObject(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR, TAVONEL_OCR_HMAC: "foundation-ocr-hmac-fixture-secret-ok" }),
      SOURCE_KEY,
      cleanCdrFetch,
    );
    const expectedImmutable = immutableObjectKey("ws_pilot", "doc_1", outputSha256());
    const expectedOcr = ocrSiblingKey(expectedImmutable);
    assert.equal(result.status, "clean");
    assert.equal(result.ocr.status, "written");
    assert.equal(result.ocr.key, expectedOcr);
    assert.equal(r2.puts.some((entry) => entry.key === expectedOcr), true);
    assert.equal(r2.puts.find((entry) => entry.key === expectedOcr)?.options.onlyIf?.etagDoesNotMatch, "*");
  });

  it("persists OCR failure for explicit operator review without an automatic paid retry", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const result = await sanitizeObject(
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      SOURCE_KEY,
      // 422, not 503: a reader that refused this document is a verdict and earns the receipt.
      // An unavailable endpoint is covered separately, and now earns nothing.
      async (input, init) => String(input).includes("/v1/ocr")
        ? new Response("this document was refused", { status: 422 })
        : cleanCdrFetch(input, init),
      () => new Date("2026-08-29T00:00:00Z"),
      () => "fixture-review-request",
    );
    const immutableKey = immutableObjectKey("ws_pilot", "doc_1", outputSha256());
    const reviewKey = ocrReviewSiblingKey(immutableKey);
    assert.equal(result.ocr.status, "failed");
    assert.equal(result.ocr.reasonCode, "OCR_HTTP_REJECTED");
    assert.equal(result.ocrReview?.key, reviewKey);
    const review = JSON.parse(new TextDecoder().decode(r2.objects.get(reviewKey)?.bytes));
    assert.equal(review.schemaVersion, "tavonel.ocr_review_receipt.v2");
    assert.equal(review.status, "operator_review");
    assert.equal(review.retryPolicy, "explicit_operator_only");
    assert.equal(review.candidatePromotion, false);
    assert.equal(review.sourceKey, SOURCE_KEY);
    assert.equal(review.billingDisposition, "operator_review");
    assert.equal(review.computeCredits, 2);

    const message = { ackCount: 0, retryCount: 0, body: { object: { key: SOURCE_KEY } } };
    let retriedOcrCalls = 0;
    await handleQueue(
      { messages: [{
        body: message.body,
        ack: () => { message.ackCount += 1; },
        retry: () => { message.retryCount += 1; },
      }] } as never,
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      async (input, init) => {
        if (String(input).includes("/v1/ocr")) {
          retriedOcrCalls += 1;
          return new Response("this document was refused", { status: 422 });
        }
        return cleanCdrFetch(input, init);
      },
    );
    assert.equal(message.ackCount, 1);
    assert.equal(message.retryCount, 0);
    assert.equal(retriedOcrCalls, 0);
  });

  it("charges nothing and writes no review receipt when OCR is merely unavailable", async () => {
    for (const unavailable of [
      async () => { throw new TypeError("socket closed"); },
      async () => new Response("capacity unavailable", { status: 503 }),
      async () => new Response("slow down", { status: 429 }),
    ]) {
      const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
      await assert.rejects(
        () => sanitizeObject(
          envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
          SOURCE_KEY,
          async (input, init) => String(input).includes("/v1/ocr")
            ? await unavailable()
            : cleanCdrFetch(input, init),
        ),
        RetryableError,
      );
      // The CDR half is done and stays done; only the reading is unfinished.
      const immutableKey = immutableObjectKey("ws_pilot", "doc_1", outputSha256());
      assert.equal(r2.objects.has(immutableKey), true);
      assert.equal(r2.objects.has(ocrReviewSiblingKey(immutableKey)), false);
      assert.equal(r2.puts.some((entry) => entry.key.endsWith("ocr-review.json")), false);
    }
  });

  it("leaves an unavailable OCR on the queue instead of settling it", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const message = { ackCount: 0, retryCount: 0, body: { object: { key: SOURCE_KEY } } };
    const settlements: unknown[] = [];
    await handleQueue(
      { messages: [{
        body: message.body,
        ack: () => { message.ackCount += 1; },
        retry: () => { message.retryCount += 1; },
      }] } as never,
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }),
      async (input, init) => {
        if (String(input) === SETTLEMENT_URL) settlements.push(init?.body);
        if (String(input).includes("/v1/ocr")) return new Response("capacity unavailable", { status: 503 });
        return cleanCdrFetch(input, init);
      },
    );
    assert.equal(message.retryCount, 1);
    assert.equal(message.ackCount, 0);
    // Nothing was charged, released or parked: the attempt simply has not finished yet.
    assert.deepEqual(settlements, []);
  });

  it("refuses oversized objects before calling CDR", async () => {
    const r2 = new FakeR2();
    r2.objects.set(SOURCE_KEY, { bytes: SOURCE_BYTES, contentType: "application/pdf" });
    const originalGet = r2.get.bind(r2);
    r2.get = async (key: string) => {
      const object = await originalGet(key);
      if (!object) return null;
      return { ...object, size: 5 * 1024 * 1024 + 1 };
    };
    let fetched = 0;
    await assert.rejects(
      () =>
        sanitizeObject(envFor(r2), SOURCE_KEY, async () => {
          fetched += 1;
          return new Response("no", { status: 200 });
        }),
      PermanentReject,
    );
    assert.equal(fetched, 0);
  });

  it("refuses a production CDR URL without fetching it", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    let fetched = 0;
    await assert.rejects(
      () =>
        sanitizeObject(envFor(r2, { TAVONEL_CDR_URL: PROD_URL }), SOURCE_KEY, async () => {
          fetched += 1;
          return new Response("no", { status: 200 });
        }),
      PermanentReject,
    );
    assert.equal(fetched, 0);
  });

  it("surfaces only a bounded static CDR rejection detail", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    await assert.rejects(
      () => sanitizeObject(
        envFor(r2),
        SOURCE_KEY,
        async () => Response.json({ detail: "CDR Office package is invalid or encrypted" }, { status: 422 }),
      ),
      (error: unknown) => error instanceof PermanentReject
        && error.message === "synthetic CDR rejected the source (422): CDR Office package is invalid or encrypted",
    );

    await assert.rejects(
      () => sanitizeObject(
        envFor(r2),
        SOURCE_KEY,
        async () => Response.json({ detail: "customer filename and arbitrary provider output" }, { status: 422 }),
      ),
      (error: unknown) => error instanceof PermanentReject
        && error.message === "synthetic CDR rejected the source (422)",
    );
  });

  for (const status of [408, 429]) {
    it(`retries CDR HTTP ${status} with a delay instead of refusing the source`, async () => {
      const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
      await assert.rejects(
        () => sanitizeObject(envFor(r2), SOURCE_KEY, async () => new Response("later", { status })),
        (error: unknown) => error instanceof RetryableError && error.delaySeconds === 60,
      );
      assert.equal(r2.puts.length, 0);

      const retries: Array<number | undefined> = [];
      let acks = 0;
      await handleQueue(
        { messages: [{ attempts: 1, body: { object: { key: SOURCE_KEY } }, ack: () => { acks += 1; },
          retry: (options?: { delaySeconds?: number }) => { retries.push(options?.delaySeconds); } }] } as never,
        envFor(r2),
        async () => new Response("later", { status }),
      );
      assert.deepEqual(retries, [60]);
      assert.equal(acks, 0);
    });
  }

  it("backs off redelivery exponentially up to ten minutes", () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 10, 1000].map((attempt) => retryBackoffDelay(attempt)),
      [undefined, 30, 60, 120, 240, 480, 600, 600, 600]);
    assert.equal(retryBackoffDelay(2, 60), 60);
    assert.equal(retryBackoffDelay(5, 60), 240);
  });

  it("retries on CDR 5xx", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    await assert.rejects(
      () =>
        sanitizeObject(envFor(r2), SOURCE_KEY, async () => new Response("unavailable", { status: 503 })),
      RetryableError,
    );
  });
});

describe("Worker HTTP and queue surface", () => {
  it("POST /v1/sanitize accepts metadata only and returns JSON without a PDF body", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const response = await handleRequest(
      new Request("https://worker.example/v1/sanitize", {
        method: "POST",
        headers: {
          authorization: `Bearer ${MANUAL_TRIGGER_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ objectKey: SOURCE_KEY }),
      }),
      envFor(r2),
      cleanCdrFetch,
    );
    assert.equal(response.status, 200);
    const payload = (await response.json()) as Record<string, string>;
    assert.equal(payload.status, "clean");
    assert.equal(payload.sourceKey, SOURCE_KEY);
    assert.equal(payload.immutableKey, immutableObjectKey("ws_pilot", "doc_1", outputSha256()));
    assert.equal(response.headers.get("content-type")?.includes("application/json"), true);
  });

  it("keeps settlement failure terminal while returning bounded persisted-result diagnostics", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const response = await handleRequest(new Request("https://worker.example/v1/sanitize", {
      method: "POST", headers: { authorization: `Bearer ${MANUAL_TRIGGER_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ objectKey: SOURCE_KEY }),
    }), envFor(r2), async (input, init) => String(input) === SETTLEMENT_URL
      ? Response.json({ code: "COMPUTE_SETTLEMENT_INVALID", detail: "must not escape" }, { status: 503 })
      : cleanCdrFetch(input, init));
    assert.equal(response.status, 503);
    const payload = await response.json() as Record<string, string>;
    assert.equal(payload.error, "compute settlement returned HTTP 503 (COMPUTE_SETTLEMENT_INVALID)");
    assert.equal(payload.sourceKey, SOURCE_KEY);
    assert.equal(payload.immutableKey, immutableObjectKey("ws_pilot", "doc_1", outputSha256()));
    assert.equal(payload.status, "clean");
    assert.equal(payload.cdrReceiptStatus, "written");
    assert.equal(payload.ocrStatus, "skipped");
    assert.equal(JSON.stringify(payload).includes("must not escape"), false);
  });

  it("blocks unauthenticated federated health before consuming identity budget", async () => {
    for (const path of ["/health", "/health?probe=1", "/ignored/../health"]) {
      for (const authorization of [undefined, "Bearer invalid", `Basic ${MANUAL_TRIGGER_TOKEN}`]) {
        const calls: string[] = [];
        const env = envFor(new FakeR2({}), {
          FOUNDATION_CDR_IDENTITY_HMAC: FIXTURE_SECRET,
          TAVONEL_CDR_URL: `${PRIVATE_CDR_ORIGIN}/v1/disarm`,
          TAVONEL_CDR_HEALTH_URL: `${PRIVATE_CDR_ORIGIN}/health`,
          TAVONEL_CDR_PROVIDER: "tavonel_pdfium_clamav_v1",
        });
        const response = await handleRequest(new Request(`https://worker.example${path}`, {
          headers: authorization ? { authorization } : {},
        }), env, async (url) => { calls.push(String(url)); return Response.json({}); });
        assert.equal(response.status, 401);
        assert.deepEqual(calls, []);
      }
    }
  });

  it("requires a configured operator token for federated health and preserves authorized probes", async () => {
    for (const configured of [false, true]) {
      const calls: string[] = [];
      const env = envFor(new FakeR2({}), {
        FOUNDATION_CDR_IDENTITY_HMAC: FIXTURE_SECRET,
        FOUNDATION_MANUAL_TRIGGER_TOKEN: configured ? MANUAL_TRIGGER_TOKEN : undefined,
        TAVONEL_CDR_URL: `${PRIVATE_CDR_ORIGIN}/v1/disarm`,
        TAVONEL_CDR_HEALTH_URL: `${PRIVATE_CDR_ORIGIN}/health`,
        TAVONEL_CDR_PROVIDER: "tavonel_pdfium_clamav_v1",
      });
      const response = await handleRequest(new Request("https://worker.example/health", {
        headers: { authorization: `Bearer ${MANUAL_TRIGGER_TOKEN}` },
      }), env, async (url, init) => {
        calls.push(String(url));
        if (String(url) === IDENTITY_BROKER) return Response.json({ audience: PRIVATE_CDR_ORIGIN, token: "fixture.identity.signature" });
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture.identity.signature");
        return Response.json({ status: "ok" });
      });
      assert.equal(response.status, configured ? 200 : 404);
      assert.deepEqual(calls, configured ? [IDENTITY_BROKER, `${PRIVATE_CDR_ORIGIN}/health`] : []);
    }
  });

  it("preserves public synthetic health without federation", async () => {
    const calls: string[] = [];
    const response = await handleRequest(new Request("https://worker.example/health"),
      envFor(new FakeR2({}), { FOUNDATION_MANUAL_TRIGGER_TOKEN: undefined }), async (url) => {
        calls.push(String(url)); return Response.json({ status: "ok" });
      });
    assert.equal(response.status, 200);
    assert.deepEqual(calls, [SYNTHETIC_HEALTH]);
  });

  it("keeps the manual sanitize endpoint disabled or authenticated", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const request = (authorization?: string) => new Request("https://worker.example/v1/sanitize", {
      method: "POST",
      headers: {
        ...(authorization ? { authorization } : {}),
        "content-type": "application/json",
      },
      body: JSON.stringify({ objectKey: SOURCE_KEY }),
    });

    const disabled = await handleRequest(
      request(`Bearer ${MANUAL_TRIGGER_TOKEN}`),
      envFor(r2, { FOUNDATION_MANUAL_TRIGGER_TOKEN: undefined }),
      cleanCdrFetch,
    );
    assert.equal(disabled.status, 404);

    const missing = await handleRequest(request(), envFor(r2), cleanCdrFetch);
    assert.equal(missing.status, 401);

    const invalid = await handleRequest(request("Bearer invalid"), envFor(r2), cleanCdrFetch);
    assert.equal(invalid.status, 401);
    assert.equal(r2.puts.length, 0);
  });

  it("retries a cold-start OCR timeout instead of settling the document for review", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const run = await runQueueAttempt(r2, 1, ocrTimeout);
    const reviewKey = ocrReviewSiblingKey(immutableObjectKey("ws_pilot", "doc_1", outputSha256()));
    assert.deepEqual(run.retries, [15]);
    assert.equal(run.acks, 0);
    assert.deepEqual(run.settlements, []);
    assert.equal(r2.objects.has(reviewKey), false);

    const second = await runQueueAttempt(r2, 2, ocrTimeout);
    assert.deepEqual(second.retries, [30]);
    assert.equal(r2.objects.has(reviewKey), false);
  });

  it("walks the cold-start ladder 15, 30, 60, 60 s and then records the failure on attempt 5", async () => {
    assert.deepEqual([...OCR_COLD_START_RETRY_DELAYS_S], [15, 30, 60, 60]);
    // An unknown or malformed attempt counter starts at the first rung; past the ladder is terminal.
    assert.equal(coldStartRetryDelay(undefined), 15);
    assert.equal(coldStartRetryDelay(0), 15);
    assert.equal(coldStartRetryDelay(5), undefined);
    assert.equal(coldStartRetryDelay(10), undefined);
    const delays: Array<number | undefined> = [];
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
      const run = await runQueueAttempt(r2, attempt, ocrTimeout);
      assert.equal(run.acks, 0, `attempt ${attempt} waits instead of acknowledging`);
      assert.deepEqual(run.settlements, [], `attempt ${attempt} settles nothing`);
      delays.push(run.retries[0]);
    }
    assert.deepEqual(delays, [15, 30, 60, 60]);
    const terminal = await runQueueAttempt(new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES }), 5, ocrTimeout);
    assert.deepEqual(terminal.retries, []);
    assert.equal(terminal.acks, 1);
    assert.equal(terminal.settlements[0]?.outcome, "released");
    assert.equal(terminal.settlements[0]?.actualCredits, 0);
  });

  it("waits out a 429 past the cold-start ladder, by Retry-After when that is longer, then records it at no charge", async () => {
    assert.deepEqual(Array.from({ length: 5 }, (_, i) => rateLimitRetryDelay(i + 1)), [30, 60, 120, 240, undefined]);
    assert.equal(rateLimitRetryDelay(1, 200), 200);
    assert.equal(rateLimitRetryDelay(4, 5), 240);
    assert.equal(rateLimitRetryDelay(1, 86_400), 300);

    const throttled = (retryAfter?: string) => async () =>
      new Response("slow down", { status: 429, headers: retryAfter ? { "retry-after": retryAfter } : {} });
    for (const [attempt, header, delay] of [[1, undefined, 30], [1, "280", 280], [4, "7", 240]] as const) {
      const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
      const run = await runQueueAttempt(r2, attempt, throttled(header));
      assert.deepEqual(run.retries, [delay], `attempt ${attempt}`);
      assert.equal(run.acks, 0);
      assert.deepEqual(run.settlements, []);
    }

    const terminal = await runQueueAttempt(new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES }), 5, throttled("30"));
    assert.deepEqual(terminal.retries, []);
    assert.equal(terminal.acks, 1);
    assert.equal(terminal.settlements[0]?.outcome, "released");
    assert.equal(terminal.settlements[0]?.actualCredits, 0);
  });

  it("does not shorten the wait for a failure that is not a cold or unavailable endpoint", async () => {
    // A reader's rejection is semantic: it is never re-queued on the cold-start ladder.
    const run = await runQueueAttempt(new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES }), 1,
      async () => new Response("this document was refused", { status: 422 }));
    assert.deepEqual(run.retries, []);
    assert.equal(run.acks, 1);
  });

  for (const stage of ["review-get", "existence-get", "source-get", "source-body", "persisted-get", "persisted-body"] as const) {
    it(`attempt 5 retries ${stage} storage evidence failure without review receipt or settlement`, async () => {
      const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
      const immutableKey = immutableObjectKey("ws_pilot", "doc_1", outputSha256());
      const ocrKey = ocrSiblingKey(immutableKey);
      const reviewKey = ocrReviewSiblingKey(immutableKey);
      const get = r2.get.bind(r2);
      let ocrGets = 0;
      r2.get = async key => {
        if (stage === "review-get" && key === reviewKey) throw new Error("synthetic review evidence GET failure");
        if (key === ocrKey) {
          ocrGets += 1;
          if (stage === "existence-get" && ocrGets === 1 || stage === "persisted-get" && ocrGets === 2) {
            throw new Error("synthetic storage GET failure");
          }
        }
        if (key === immutableKey && ocrGets > 0 && stage === "source-get") throw new Error("synthetic source GET failure");
        const object = await get(key);
        if (object && (key === immutableKey && ocrGets > 0 && stage === "source-body"
          || key === ocrKey && ocrGets === 2 && stage === "persisted-body")) {
          return { ...object, arrayBuffer: async () => { throw new Error("synthetic storage body failure"); } };
        }
        return object;
      };
      let acknowledgements = 0; let retries = 0; const settlements: unknown[] = []; let providerCalls = 0;
      await handleQueue({ messages: [{ body: { object: { key: SOURCE_KEY } }, attempts: 5,
        ack: () => { acknowledgements++; }, retry: () => { retries++; } }] },
      envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }), async (url, init) => {
        if (String(url) === SETTLEMENT_URL) { settlements.push(init?.body); return Response.json({ code: "SETTLEMENT_APPLIED" }); }
        if (String(url) === FOUNDATION_OCR) {
          providerCalls++;
          const inputSha256 = new Headers(init?.headers).get("x-tavonel-input-sha256");
          return Response.json({ schemaVersion: "tavonel.ocr_result.v2", status: "ok", text: "synthetic", pageCount: 1,
            inputSha256, regions: [{ regionId: "p1", pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph",
              text: "synthetic", bbox1000: [0, 0, 100, 100], confidence: 1, authority: "unknown" }] });
        }
        return cleanCdrFetch(url, init);
      });
      assert.equal(acknowledgements, 0); assert.equal(retries, 1);
      assert.deepEqual(settlements, []); assert.equal(r2.objects.has(reviewKey), false);
      assert.equal(providerCalls, stage.startsWith("persisted-") ? 1 : 0);
    });
  }

  for (const invalid of ["malformed", "wrong-source"] as const) {
    it(`attempt 5 preserves terminal operator review for ${invalid} persisted evidence`, async () => {
      const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
      const immutableKey = immutableObjectKey("ws_pilot", "doc_1", outputSha256());
      const payload = invalid === "malformed" ? {} : {
        schemaVersion: "tavonel.ocr_result.v2", status: "ok", text: "synthetic", pageCount: 1,
        inputSha256: outputSha256(), sourceImmutableKey: "foreign/source/sanitized.pdf",
        regions: [{ regionId: "p1", pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph",
          text: "synthetic", bbox1000: [0, 0, 100, 100], confidence: 1, authority: "unknown" }],
      };
      r2.objects.set(ocrSiblingKey(immutableKey), { bytes: new TextEncoder().encode(JSON.stringify(payload)), contentType: "application/json" });
      const run = await runQueueAttempt(r2, 5, async () => { throw new Error("provider must not run"); });
      assert.equal(run.acks, 1); assert.deepEqual(run.retries, []); assert.equal(run.ocrCalls, 0);
      assert.equal(run.settlements.length, 1); assert.equal(run.settlements[0]?.outcome, "operator_review");
      assert.equal(run.settlements[0]?.actualCredits, 2);
      assert.equal(run.settlements[0]?.reasonCode, "OCR_PERSISTED_RESULT_INVALID");
      assert.equal(r2.objects.has(ocrReviewSiblingKey(immutableKey)), true);
    });
  }

  it("records the failure when the OCR timeout outlives the retry bound, still charging nothing", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const run = await runQueueAttempt(r2, 5, ocrTimeout);
    const reviewKey = ocrReviewSiblingKey(immutableObjectKey("ws_pilot", "doc_1", outputSha256()));
    assert.deepEqual(run.retries, []);
    assert.equal(run.acks, 1);
    assert.equal(run.settlements.length, 1);
    // Three minutes of unreachable endpoint is no longer a cold start, so an operator gets to see
    // the document -- but a transport failure carries no credits, so the reservation is released.
    assert.equal(run.settlements[0]?.outcome, "released");
    assert.equal(run.settlements[0]?.actualCredits, 0);
    assert.equal(run.settlements[0]?.reasonCode, "OCR_TIMEOUT_OR_NETWORK");
    const review = JSON.parse(new TextDecoder().decode(r2.objects.get(reviewKey)?.bytes));
    assert.equal(review.schemaVersion, "tavonel.ocr_review_receipt.v2");
    assert.equal(review.status, "operator_review");
    assert.equal(review.reasonCode, "OCR_TIMEOUT_OR_NETWORK");
    // The disposition is written down, so a replay never has to infer it from the receipt existing.
    assert.equal(review.billingDisposition, "released");
    assert.equal(review.computeCredits, 0);
  });

  it("retries an unavailable endpoint but sends a reader's rejection straight to review", async () => {
    const unavailable = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const held = await runQueueAttempt(unavailable, 1, async () => new Response("capacity unavailable", { status: 503 }));
    assert.deepEqual(held.retries, [15], "a 503 is the endpoint being unavailable, not a verdict");
    assert.deepEqual(held.settlements, []);

    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const run = await runQueueAttempt(r2, 1, async () => new Response("this document was refused", { status: 422 }));
    const reviewKey = ocrReviewSiblingKey(immutableObjectKey("ws_pilot", "doc_1", outputSha256()));
    assert.deepEqual(run.retries, []);
    assert.equal(run.acks, 1);
    assert.equal(run.settlements[0]?.outcome, "operator_review");
    assert.equal(run.settlements[0]?.actualCredits, 2);
    assert.equal(run.settlements[0]?.reasonCode, "OCR_HTTP_REJECTED");
    // A read that produced nothing carries no page count, and the metered site charges it nothing.
    assert.equal(run.settlements[0]?.pages, null);
    assert.equal(r2.objects.has(reviewKey), true);
  });

  it("settles once when the retried attempt succeeds, without redoing the disarm", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const immutableKey = immutableObjectKey("ws_pilot", "doc_1", outputSha256());
    const first = await runQueueAttempt(r2, 1, ocrTimeout);
    assert.deepEqual(first.retries, [15]);

    const second = await runQueueAttempt(r2, 2, cleanCdrFetch);
    assert.equal(second.acks, 1);
    assert.deepEqual(second.retries, []);
    assert.equal(second.cdrCalls, 0, "the immutable PDF already exists, so the CDR must not run again");
    assert.equal(second.settlements.length, 1);
    assert.equal(second.settlements[0]?.outcome, "settled");
    assert.equal(second.settlements[0]?.actualCredits, 2);
    // The page meter: the reader's own count of the sanitized PDF it read.
    assert.equal(second.settlements[0]?.pages, 1);
    assert.equal(r2.objects.has(ocrReviewSiblingKey(immutableKey)), false);
    assert.equal(r2.objects.has(ocrSiblingKey(immutableKey)), true);
    assert.equal(r2.puts.filter((entry) => entry.key === immutableKey).length, 1);
    assert.equal(r2.puts.filter((entry) => entry.key === cdrReceiptSiblingKey(immutableKey)).length, 1);
  });

  it("queue skips non-source keys and retries CDR 5xx", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const skipped = { ackCount: 0, retryCount: 0, body: { object: { key: "immutable/ws/ws/doc/abc/sanitized.pdf" } } };
    await handleQueue(
      {
        messages: [
          {
            body: skipped.body,
            ack: () => {
              skipped.ackCount += 1;
            },
            retry: () => {
              skipped.retryCount += 1;
            },
          },
        ],
      } as never,
      envFor(r2),
      cleanCdrFetch,
    );
    assert.equal(skipped.ackCount, 1);
    assert.equal(skipped.retryCount, 0);

    const failed = { ackCount: 0, retryCount: 0, body: { object: { key: SOURCE_KEY } } };
    await handleQueue(
      {
        messages: [
          {
            body: failed.body,
            ack: () => {
              failed.ackCount += 1;
            },
            retry: () => {
              failed.retryCount += 1;
            },
          },
        ],
      } as never,
      envFor(r2),
      async () => new Response("no", { status: 502 }),
    );
    assert.equal(failed.retryCount, 1);
    assert.equal(failed.ackCount, 0);
  });
});

/*
 * A recorded OCR failure is replayed, never re-read and never re-priced.
 *
 * The receipt existing says nothing about money: a timeout recorded on the last attempt carries
 * zero credits, a reader's refusal carries two. A redelivery after a settlement that did not
 * commit, or whose reply was lost, must settle exactly what the first delivery tried to.
 */
describe("recorded OCR review replay", () => {
  const immutableKey = immutableObjectKey("ws_pilot", "doc_1", outputSha256());
  const reviewKey = ocrReviewSiblingKey(immutableKey);
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const readReview = (r2: FakeR2) => JSON.parse(new TextDecoder().decode(r2.objects.get(reviewKey)!.bytes)) as Record<string, unknown>;
  const writeReview = (r2: FakeR2, bytes: Uint8Array) => r2.objects.set(reviewKey, { bytes, contentType: "application/json" });
  const without = (record: Record<string, unknown>, ...keys: string[]) =>
    Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
  const providerMustNotRun = async (): Promise<Response> => { throw new Error("a recorded failure must not re-dispatch OCR"); };
  const settlementDown = () => Response.json({ code: "INTAKE_STATE_WRITE_FAILED" }, { status: 503 });
  const refused = async () => new Response("this document was refused", { status: 422 });

  function legacyReview(reasonCode: string): Record<string, unknown> {
    return {
      schemaVersion: "tavonel.ocr_review_receipt.v1", status: "operator_review", immutableKey,
      inputSha256: outputSha256(), reasonCode, reason: "OCR failed after CDR", requestId: "fixture-review-request",
      occurredAt: "2026-08-29T00:00:00.000Z", retryPolicy: "explicit_operator_only", candidatePromotion: false,
    };
  }

  /** CDR done, OCR never attempted: the state a legacy receipt is planted into. */
  async function disarmed(): Promise<FakeR2> {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const result = await sanitizeObject(envFor(r2), SOURCE_KEY, cleanCdrFetch);
    assert.equal(result.immutableKey, immutableKey);
    return r2;
  }

  it("replays a zero-charge timeout receipt after a settlement 503 that never committed", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const first = await runQueueAttempt(r2, 5, ocrTimeout, settlementDown);
    assert.equal(first.acks, 0);
    assert.deepEqual(first.retries, [retryBackoffDelay(5)]);
    assert.equal(first.ocrCalls, 1);
    const review = readReview(r2);
    assert.equal(review.billingDisposition, "released");
    assert.equal(review.computeCredits, 0);

    const replay = await runQueueAttempt(r2, 6, providerMustNotRun);
    assert.equal(replay.ocrCalls, 0);
    assert.equal(replay.cdrCalls, 0);
    assert.equal(replay.acks, 1);
    assert.deepEqual(replay.retries, []);
    assert.equal(replay.settlements.length, 1);
    assert.equal(replay.settlements[0]?.outcome, "released");
    assert.equal(replay.settlements[0]?.actualCredits, 0);
    assert.equal(replay.settlements[0]?.reasonCode, "OCR_TIMEOUT_OR_NETWORK");
    assert.deepEqual(replay.settlements[0], first.settlements[0], "the replay settles exactly what the first attempt tried");
    assert.deepEqual(readReview(r2), review);
    assert.equal(r2.puts.filter((entry) => entry.key === reviewKey).length, 1);
  });

  it("keeps a committed release idempotent when its reply was lost and the message is redelivered", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const ledger = new Map<string, string>();
    const commit = (body: Record<string, unknown>) => {
      const facts = JSON.stringify([body.outcome, body.actualCredits, body.reasonCode, body.sourceSha256]);
      const committed = ledger.get(String(body.documentId));
      if (committed !== undefined && committed !== facts) return Response.json({ code: "SETTLEMENT_CONFLICT" }, { status: 409 });
      ledger.set(String(body.documentId), facts);
      return Response.json({ code: committed === undefined ? "SETTLEMENT_APPLIED" : "SETTLEMENT_DUPLICATE" });
    };

    const first = await runQueueAttempt(r2, 5, ocrTimeout, (body) => {
      commit(body);
      throw new Error("connection reset after the release committed");
    });
    assert.equal(first.acks, 0);
    assert.deepEqual(first.retries, [retryBackoffDelay(5)]);
    assert.equal(ledger.size, 1);

    const duplicate = await runQueueAttempt(r2, 6, providerMustNotRun, commit);
    assert.equal(duplicate.ocrCalls, 0);
    assert.equal(duplicate.acks, 1);
    assert.deepEqual(duplicate.retries, []);
    assert.equal(duplicate.settlements[0]?.outcome, "released");
    assert.equal(duplicate.settlements[0]?.actualCredits, 0);
    assert.deepEqual(duplicate.settlements[0], first.settlements[0]);
    assert.equal(ledger.size, 1);
    assert.equal(readReview(r2).billingDisposition, "released");

    // The manual trigger raises fresh transport failures; a recorded one is settled as recorded.
    let manualOcrCalls = 0;
    const response = await handleRequest(new Request("https://worker.example/v1/sanitize", {
      method: "POST", headers: { authorization: `Bearer ${MANUAL_TRIGGER_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ objectKey: SOURCE_KEY }),
    }), envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR }), async (input, init) => {
      if (String(input) === SETTLEMENT_URL) return commit(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (String(input).includes("/v1/ocr")) manualOcrCalls += 1;
      return cleanCdrFetch(input, init);
    });
    assert.equal(response.status, 200);
    assert.equal(manualOcrCalls, 0);
    assert.equal(ledger.size, 1);
  });

  it("replays a semantic 422 review at two credits without asking the reader again", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const first = await runQueueAttempt(r2, 1, refused, settlementDown);
    assert.equal(first.ocrCalls, 1);
    assert.deepEqual(first.retries, [undefined]);
    assert.equal(readReview(r2).billingDisposition, "operator_review");
    assert.equal(readReview(r2).computeCredits, 2);

    const replay = await runQueueAttempt(r2, 2, providerMustNotRun);
    assert.equal(replay.ocrCalls, 0);
    assert.equal(replay.acks, 1);
    assert.deepEqual(replay.retries, []);
    assert.equal(replay.settlements[0]?.outcome, "operator_review");
    assert.equal(replay.settlements[0]?.actualCredits, 2);
    assert.equal(replay.settlements[0]?.reasonCode, "OCR_HTTP_REJECTED");
    assert.deepEqual(replay.settlements[0], first.settlements[0]);
  });

  for (const [reasonCode, outcome, credits] of [
    ["OCR_TIMEOUT_OR_NETWORK", "released", 0],
    ["OCR_HTTP_UNAVAILABLE", "released", 0],
    // Semantic, but `ocr.ts` always dispatched it at zero credits: the reader never ran.
    ["OCR_SOURCE_EMPTY", "released", 0],
    ["OCR_HTTP_REJECTED", "operator_review", 2],
    ["OCR_RESPONSE_INVALID", "operator_review", 2],
  ] as const) {
    it(`derives ${outcome}/${credits} for a legacy v1 ${reasonCode} receipt from the taxonomy alone`, async () => {
      const r2 = await disarmed();
      writeReview(r2, encode(legacyReview(reasonCode)));
      const run = await runQueueAttempt(r2, 6, providerMustNotRun);
      assert.equal(run.ocrCalls, 0);
      assert.equal(run.acks, 1);
      assert.equal(run.settlements[0]?.outcome, outcome);
      assert.equal(run.settlements[0]?.actualCredits, credits);
      assert.equal(run.settlements[0]?.reasonCode, reasonCode);
    });
  }

  it("settles the concurrent winner's receipt, not this attempt's answer", async () => {
    const r2 = await disarmed();
    const put = r2.put.bind(r2);
    r2.put = async (key, value, options) => {
      if (key === reviewKey) {
        writeReview(r2, encode({ ...legacyReview("OCR_TIMEOUT_OR_NETWORK"), schemaVersion: "tavonel.ocr_review_receipt.v2",
          sourceKey: SOURCE_KEY, billingDisposition: "released", computeCredits: 0 }));
      }
      return put(key, value, options);
    };
    const run = await runQueueAttempt(r2, 6, refused);
    assert.equal(run.ocrCalls, 1);
    assert.equal(run.acks, 1);
    assert.equal(run.settlements[0]?.outcome, "released");
    assert.equal(run.settlements[0]?.actualCredits, 0);
    assert.equal(run.settlements[0]?.reasonCode, "OCR_TIMEOUT_OR_NETWORK");
  });

  type Mutation = (base: Record<string, unknown>) => Uint8Array;
  const transportMutations: Record<string, Mutation> = {
    "malformed JSON": () => new TextEncoder().encode("{\"schemaVersion\":"),
    empty: () => new Uint8Array(0),
    oversized: (base) => encode({ ...base, reason: "x".repeat(20 * 1024) }),
    "invalid UTF-8": () => new Uint8Array([0x7b, 0xff, 0x7d]),
    array: () => encode([]),
    "unknown schema": (base) => encode({ ...base, schemaVersion: "tavonel.ocr_review_receipt.v9" }),
    "unknown status": (base) => encode({ ...base, status: "released" }),
    "source mismatch": (base) => encode({ ...base, sourceKey: "quarantine/ws_pilot/doc_2/source" }),
    "immutable mismatch": (base) => encode({ ...base, immutableKey: "immutable/wrong/sanitized.pdf" }),
    "digest mismatch": (base) => encode({ ...base, inputSha256: `sha256:${"0".repeat(64)}` }),
    "unknown reason": (base) => encode({ ...base, reasonCode: "OCR_SOMETHING_NEW" }),
    "replay-marker reason": (base) => encode({ ...base, reasonCode: "OCR_REVIEW_ALREADY_EXISTS",
      billingDisposition: "operator_review", computeCredits: 2 }),
    "transport reason billed for review": (base) => encode({ ...base, billingDisposition: "operator_review", computeCredits: 2 }),
    "unknown disposition": (base) => encode({ ...base, billingDisposition: "refunded" }),
    "disposition/credits disagree": (base) => encode({ ...base, computeCredits: 2 }),
    "missing disposition": (base) => encode(without(base, "billingDisposition", "computeCredits")),
    "missing reason": (base) => encode(without(base, "reason")),
    "unexpected field": (base) => encode({ ...base, actualCredits: 2 }),
    "legacy carrying a disposition": (base) => encode({ ...base, schemaVersion: "tavonel.ocr_review_receipt.v1" }),
    "legacy unknown reason": () => encode(legacyReview("OCR_SOMETHING_NEW")),
  };
  const semanticMutations: Record<string, Mutation> = {
    "source mismatch": (base) => encode({ ...base, sourceKey: "quarantine/ws_pilot/doc_2/source" }),
    "immutable mismatch": (base) => encode({ ...base, immutableKey: "immutable/wrong/sanitized.pdf" }),
    "digest mismatch": (base) => encode({ ...base, inputSha256: `sha256:${"0".repeat(64)}` }),
    "semantic reason released": (base) => encode({ ...base, billingDisposition: "released", computeCredits: 0 }),
    "legacy digest mismatch": () => encode({ ...legacyReview("OCR_HTTP_REJECTED"), inputSha256: `sha256:${"0".repeat(64)}` }),
  };

  for (const [seed, mutations] of [["timeout", transportMutations], ["422", semanticMutations]] as const) {
    for (const [name, mutate] of Object.entries(mutations)) {
      it(`retries a ${seed} receipt with ${name} before OCR and before settlement`, async () => {
        const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
        const seeded = await runQueueAttempt(r2, seed === "timeout" ? 5 : 1, seed === "timeout" ? ocrTimeout : refused);
        assert.equal(seeded.acks, 1);
        const planted = mutate(readReview(r2));
        writeReview(r2, planted);

        const run = await runQueueAttempt(r2, 6, providerMustNotRun);
        assert.equal(run.ocrCalls, 0);
        assert.equal(run.acks, 0);
        assert.deepEqual(run.retries, [retryBackoffDelay(6)]);
        assert.deepEqual(run.settlements, []);
        assert.deepEqual(r2.objects.get(reviewKey)!.bytes, planted, "the evidence is left for an operator, not rewritten");
      });
    }
  }

  for (const failure of ["get", "body", "size-lie"] as const) {
    it(`retries an unreadable receipt (${failure}) before OCR and before settlement`, async () => {
      const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
      await runQueueAttempt(r2, 5, ocrTimeout);
      const get = r2.get.bind(r2);
      r2.get = async (key) => {
        if (key !== reviewKey) return get(key);
        if (failure === "get") throw new Error("synthetic review GET failure");
        const object = (await get(key))!;
        return failure === "body"
          ? { ...object, arrayBuffer: async () => { throw new Error("synthetic review body failure"); } }
          : { ...object, size: object.size - 1 };
      };
      const run = await runQueueAttempt(r2, 6, providerMustNotRun);
      assert.equal(run.ocrCalls, 0);
      assert.equal(run.acks, 0);
      assert.deepEqual(run.retries, [retryBackoffDelay(6)]);
      assert.deepEqual(run.settlements, []);
    });
  }
});

/*
 * A review receipt is settled only once it reads back.
 *
 * The PUT's own answer is not the record: `written` can come back with nothing valid behind it, a
 * generic error can arrive after the write committed, and a concurrent delivery can win. Only the
 * validated durable receipt is settled; without one the message stays on the queue.
 */
describe("OCR review receipt persistence", () => {
  const immutableKey = immutableObjectKey("ws_pilot", "doc_1", outputSha256());
  const reviewKey = ocrReviewSiblingKey(immutableKey);
  const readReview = (r2: FakeR2) => JSON.parse(new TextDecoder().decode(r2.objects.get(reviewKey)!.bytes)) as Record<string, unknown>;
  const refused = async () => new Response("this document was refused", { status: 422 });
  const providerMustNotRun = async (): Promise<Response> => { throw new Error("a durable receipt must not re-dispatch OCR"); };
  const receipt = (overrides: Record<string, unknown> = {}) => new TextEncoder().encode(JSON.stringify({
    schemaVersion: "tavonel.ocr_review_receipt.v2", status: "operator_review", sourceKey: SOURCE_KEY, immutableKey,
    inputSha256: outputSha256(), reasonCode: "OCR_HTTP_REJECTED", reason: "OCR failed after CDR", requestId: null,
    occurredAt: "2026-08-29T00:00:00.000Z", retryPolicy: "explicit_operator_only", candidatePromotion: false,
    billingDisposition: "operator_review", computeCredits: 2, ...overrides,
  }));

  /** Replaces only the review receipt PUT; `commit` performs the real create-once write. */
  function onReviewPut(r2: FakeR2, write: (commit: () => Promise<unknown>) => Promise<unknown>): () => void {
    const put = r2.put.bind(r2);
    r2.put = async (key, value, options) => key === reviewKey ? write(() => put(key, value, options)) : put(key, value, options);
    return () => { r2.put = put; };
  }

  it("retries with no settlement when the PUT definitely failed, and the next delivery reads again", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const restore = onReviewPut(r2, async () => { throw new Error("storage unavailable"); });
    const first = await runQueueAttempt(r2, 1, refused);
    assert.equal(first.ocrCalls, 1);
    assert.equal(first.acks, 0);
    assert.deepEqual(first.retries, [undefined]);
    assert.deepEqual(first.settlements, []);
    assert.equal(r2.objects.has(reviewKey), false);

    restore();
    const later = await runQueueAttempt(r2, 2, refused);
    // The known gap, pinned rather than hidden: nothing durable records the first reading, so the
    // redelivery asks the reader again. Removing this second call needs a durable pre-dispatch
    // intent or provider idempotency, which this worker does not have.
    assert.equal(later.ocrCalls, 1);
    assert.equal(later.cdrCalls, 0);
    assert.equal(later.acks, 1);
    assert.equal(later.settlements.length, 1);
    assert.equal(later.settlements[0]?.outcome, "operator_review");
    assert.equal(later.settlements[0]?.actualCredits, 2);
    assert.equal(readReview(r2).reasonCode, "OCR_HTTP_REJECTED");
  });

  for (const [seed, attempts, ocrFetch, outcome, credits, reasonCode] of [
    ["semantic 422", 1, refused, "operator_review", 2, "OCR_HTTP_REJECTED"],
    ["last-attempt timeout", 5, ocrTimeout, "released", 0, "OCR_TIMEOUT_OR_NETWORK"],
  ] as const) {
    it(`recovers a ${seed} receipt whose PUT committed and then threw`, async () => {
      const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
      onReviewPut(r2, async (commit) => { await commit(); throw new Error("connection reset after commit"); });
      const first = await runQueueAttempt(r2, attempts, ocrFetch);
      const review = readReview(r2);
      assert.equal(first.ocrCalls, 1);
      assert.equal(first.acks, 1);
      assert.deepEqual(first.retries, []);
      assert.equal(first.settlements.length, 1);
      assert.equal(first.settlements[0]?.outcome, outcome);
      assert.equal(first.settlements[0]?.actualCredits, credits);
      assert.equal(first.settlements[0]?.reasonCode, reasonCode);
      assert.equal(review.billingDisposition, outcome);
      assert.equal(review.computeCredits, credits);

      const replay = await runQueueAttempt(r2, 6, providerMustNotRun);
      assert.equal(replay.ocrCalls, 0);
      assert.equal(replay.acks, 1);
      assert.deepEqual(replay.settlements[0], first.settlements[0]);
      assert.deepEqual(readReview(r2), review);
    });
  }

  it("settles a concurrent winner when the losing PUT throws a generic error", async () => {
    // The null-return conflict is covered in "recorded OCR review replay"; this is the same race
    // surfacing as an error the precondition pattern does not recognise.
    const winner = receipt({ reasonCode: "OCR_TIMEOUT_OR_NETWORK", billingDisposition: "released", computeCredits: 0 });
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    onReviewPut(r2, async () => {
      r2.objects.set(reviewKey, { bytes: winner, contentType: "application/json" });
      throw new Error("internal error");
    });
    const run = await runQueueAttempt(r2, 6, refused);
    assert.equal(run.ocrCalls, 1);
    assert.equal(run.acks, 1);
    assert.equal(run.settlements[0]?.outcome, "released");
    assert.equal(run.settlements[0]?.actualCredits, 0);
    assert.equal(run.settlements[0]?.reasonCode, "OCR_TIMEOUT_OR_NETWORK");
    assert.deepEqual(r2.objects.get(reviewKey)!.bytes, winner);
  });

  for (const [name, stored] of [
    ["missing", null],
    ["corrupt", new TextEncoder().encode("{\"schemaVersion\":")],
    ["bound to another source", receipt({ sourceKey: "quarantine/ws_pilot/doc_2/source" })],
  ] as const) {
    it(`fails closed when the PUT reports written but the receipt is ${name}`, async () => {
      const install = (r2: FakeR2) => onReviewPut(r2, async () => {
        if (stored) r2.objects.set(reviewKey, { bytes: stored, contentType: "application/json" });
        return { etag: "new" };
      });
      const direct = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
      install(direct);
      await assert.rejects(sanitizeObject(envFor(direct, { FOUNDATION_OCR_URL: FOUNDATION_OCR }), SOURCE_KEY,
        async (input, init) => String(input).includes("/v1/ocr") ? refused() : cleanCdrFetch(input, init)),
      OcrEvidenceRetryableError);

      const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
      install(r2);
      const run = await runQueueAttempt(r2, 1, refused);
      assert.equal(run.ocrCalls, 1);
      assert.equal(run.acks, 0);
      assert.deepEqual(run.retries, [undefined]);
      assert.deepEqual(run.settlements, []);
      if (stored) assert.deepEqual(r2.objects.get(reviewKey)!.bytes, stored, "the evidence is left for an operator");
    });
  }

  for (const failure of ["get", "body"] as const) {
    it(`fails closed when the written receipt cannot be read back (${failure}), then replays it`, async () => {
      const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
      const get = r2.get.bind(r2);
      r2.get = async (key) => {
        // Absent before the PUT, so the pre-dispatch check passes and only the readback fails.
        if (key !== reviewKey || !r2.objects.has(reviewKey)) return get(key);
        if (failure === "get") throw new Error("synthetic review GET failure");
        const object = (await get(key))!;
        return { ...object, arrayBuffer: async () => { throw new Error("synthetic review body failure"); } };
      };
      const first = await runQueueAttempt(r2, 1, refused);
      assert.equal(first.ocrCalls, 1);
      assert.equal(first.acks, 0);
      assert.deepEqual(first.retries, [undefined]);
      assert.deepEqual(first.settlements, []);
      assert.equal(readReview(r2).reasonCode, "OCR_HTTP_REJECTED");

      r2.get = get;
      const replay = await runQueueAttempt(r2, 2, providerMustNotRun);
      assert.equal(replay.ocrCalls, 0);
      assert.equal(replay.acks, 1);
      assert.equal(replay.settlements[0]?.outcome, "operator_review");
      assert.equal(replay.settlements[0]?.actualCredits, 2);
    });
  }
});

/*
 * A refusal is evidence, and evidence has to exist.
 *
 * Everything below is one rule seen from four sides: a source the CDR will never process ends in
 * a durable, typed, single record -- or the message stays on the queue. Never an acknowledgement
 * with nothing written, never a second receipt, never a class somebody guessed.
 */
describe("permanent refusals leave a receipt", () => {
  it("preserves the safe malware code without exposing the scanner signature", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    await assert.rejects(
      () => sanitizeObject(envFor(r2), SOURCE_KEY, async () => new Response(JSON.stringify({
        detail: {
          code: "MALWARE_DETECTED",
          signature: "Win.Test.EICAR_HDB-1",
          scannedSha256: "sha256:private",
          message: "CDR source was rejected by the malware scanner",
        },
      }), { status: 422, headers: { "content-type": "application/json" } })),
      (error: unknown) => {
        assert.equal(error instanceof PermanentReject, true);
        assert.equal((error as PermanentReject & { failureClass?: string }).failureClass, "MALWARE_QUARANTINED");
        assert.equal((error as Error).message.includes("Win.Test.EICAR_HDB-1"), false);
        assert.equal((error as Error).message.includes("sha256:private"), false);
        return true;
      },
    );
  });

  function oversizedR2() {
    const r2 = new FakeR2();
    r2.objects.set(SOURCE_KEY, { bytes: SOURCE_BYTES, contentType: "application/pdf" });
    const originalGet = r2.get.bind(r2);
    r2.get = async (key: string) => {
      const object = await originalGet(key);
      return object ? { ...object, size: 6 * 1024 * 1024 } : null;
    };
    return r2;
  }

  function queueMessage() {
    const counters = { ackCount: 0, retryCount: 0 };
    return {
      counters,
      batch: { messages: [{
        body: { object: { key: SOURCE_KEY } },
        ack: () => { counters.ackCount += 1; },
        retry: () => { counters.retryCount += 1; },
      }] } as never,
    };
  }

  function readReceipt(r2: FakeR2) {
    const key = cdrRejectSiblingKey(SOURCE_KEY);
    assert.ok(key);
    const stored = r2.objects.get(key);
    return stored ? JSON.parse(new TextDecoder().decode(stored.bytes)) : null;
  }

  it("writes exactly one create-once receipt, carrying no filename and no content", async () => {
    const r2 = oversizedR2();
    const first = queueMessage();
    await handleQueue(first.batch, envFor(r2), cleanCdrFetch);
    assert.equal(first.counters.ackCount, 1);
    assert.equal(first.counters.retryCount, 0);

    const receipt = readReceipt(r2);
    assert.equal(receipt.schemaVersion, "tavonel.cdr_reject_receipt.v1");
    assert.equal(receipt.sourceKey, SOURCE_KEY);
    assert.equal(receipt.reasonCode, "PARSER_OOM");
    assert.equal(receipt.observedBytes, 6 * 1024 * 1024);
    assert.equal(receipt.declaredBytes, null);
    assert.equal(receipt.provider, "tavonel_pdf_raster");
    assert.ok(Number.isFinite(Date.parse(receipt.occurredAt)));
    assert.deepEqual(
      Object.keys(receipt).sort(),
      ["declaredBytes", "observedBytes", "occurredAt", "provider", "reasonCode", "schemaVersion", "sourceKey"],
    );
  });

  it("does not write a second receipt or change the first when the message is redelivered", async () => {
    const r2 = oversizedR2();
    await handleQueue(queueMessage().batch, envFor(r2), cleanCdrFetch);
    const first = readReceipt(r2);

    const redelivered = queueMessage();
    const settlements: string[] = [];
    await handleQueue(redelivered.batch, envFor(r2), async (input, init) => {
      if (String(input) === SETTLEMENT_URL) settlements.push(String(init?.body));
      return cleanCdrFetch(input, init);
    });
    assert.equal(redelivered.counters.ackCount, 1);
    // Byte-identical, timestamp included: the second delivery did not overwrite the first.
    assert.deepEqual(readReceipt(r2), first);
    const rejectKey = cdrRejectSiblingKey(SOURCE_KEY);
    const attempts = r2.puts.filter((entry) => entry.key === rejectKey);
    assert.equal(attempts.length, 2, "both deliveries attempt the write");
    // Create-once is what turns the second attempt into a no-op rather than a second receipt.
    assert.ok(attempts.every((entry) => entry.options.onlyIf?.etagDoesNotMatch === "*"));
    // The redelivery still settles, because the first delivery may have died between the receipt
    // and the settlement. It settles identically -- released, nothing charged -- so the ledger's
    // own idempotency has the same facts to recognise.
    const body = JSON.parse(settlements[0]);
    assert.equal(body.outcome, "released");
    assert.equal(body.actualCredits, 0);
    assert.equal(body.reasonCode, "CDR_PERMANENT_REJECT");
    assert.equal(body.failureClass, "PARSER_OOM");
    assert.equal(body.terminalReason, "quarantine source exceeds the 5 MiB Foundation CDR cap");
  });

  it("keeps the message retryable when the settlement cannot record the refusal", async () => {
    const r2 = oversizedR2();
    const message = queueMessage();
    await handleQueue(message.batch, envFor(r2), async (input, init) => String(input) === SETTLEMENT_URL
      ? new Response(JSON.stringify({ code: "INTAKE_STATE_WRITE_FAILED" }), { status: 503 })
      : cleanCdrFetch(input, init));
    assert.equal(message.counters.retryCount, 1);
    assert.equal(message.counters.ackCount, 0);
    // The receipt is still written first: it is the record, and it is create-once, so the retry
    // that follows re-uses it rather than writing a second one.
    assert.equal(readReceipt(r2)?.reasonCode, "PARSER_OOM");
  });

  it("never acknowledges a refusal it could not record", async () => {
    const r2 = oversizedR2();
    r2.put = async () => { throw new Error("r2 unavailable"); };
    const message = queueMessage();
    const settlements: string[] = [];
    await handleQueue(message.batch, envFor(r2), async (input, init) => {
      if (String(input) === SETTLEMENT_URL) settlements.push(String(init?.body));
      return cleanCdrFetch(input, init);
    });
    assert.equal(message.counters.retryCount, 1);
    assert.equal(message.counters.ackCount, 0);
    assert.deepEqual(settlements, []);
  });

  it("gives every refusal the CDR service can raise exactly one frozen failure class", () => {
    const app = readFileSync(new URL("../../cdr-cloudrun/app.py", import.meta.url), "utf8");
    const raised = [...app.matchAll(/HTTPException\(\s*(\d{3})\s*,\s*"([^"]+)"/g)]
      .map(([, status, detail]) => ({ status: Number(status), detail }));
    assert.ok(raised.length >= 15, "the CDR service raises fewer refusals than expected");

    for (const { status, detail } of raised) {
      // 401/403 is our own credential problem and 5xx is the service being down. Neither is a
      // statement about the customer's document, so neither may be recorded as one.
      if (status < 400 || status === 401 || status === 403 || status >= 500) {
        assert.equal(
          detail in CDR_DETAIL_FAILURE_CLASS,
          false,
          `${detail} is an operational failure and must not carry a source failure class`,
        );
        continue;
      }
      assert.equal(
        detail in CDR_DETAIL_FAILURE_CLASS,
        true,
        `app.py raises "${detail}" and no frozen failure class is mapped to it`,
      );
    }

    for (const value of Object.values(CDR_DETAIL_FAILURE_CLASS)) {
      assert.equal((failureClasses as readonly string[]).includes(value), true, `${value} is not a frozen FailureClass`);
    }
  });

  it("does not invent a class for a refusal it has never seen", () => {
    assert.equal(cdrRefusalFailureClass(422, "MALWARE_DETECTED"), "MALWARE_QUARANTINED");
    assert.equal(cdrRefusalFailureClass(422, "CDR something nobody has written yet"), "CORRUPT_SOURCE");
    assert.equal(cdrRefusalFailureClass(422, null), "CORRUPT_SOURCE");
    assert.equal(cdrRefusalFailureClass(413, null), "PARSER_OOM");
    assert.equal(cdrRefusalFailureClass(415, null), "UNSUPPORTED_FORMAT");
  });

  it("retries rather than refusing the source when the CDR rejects this worker's credentials", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    await assert.rejects(
      () => sanitizeObject(envFor(r2), SOURCE_KEY, async () => new Response("nope", { status: 401 })),
      RetryableError,
    );
    assert.equal(r2.objects.has(cdrRejectSiblingKey(SOURCE_KEY) as string), false);
  });
});

describe("source byte cap per intake ceiling stage (D1, PROGRAM-2026-11-04 §4.D)", () => {
  const sized = (size: number) => {
    const r2 = new FakeR2();
    r2.objects.set(SOURCE_KEY, { bytes: SOURCE_BYTES, contentType: "application/pdf" });
    const originalGet = r2.get.bind(r2);
    r2.get = async (key: string) => {
      const object = await originalGet(key);
      return object ? { ...object, size } : null;
    };
    return r2;
  };

  it("refuses 25 MiB + 1 at stage 1 before calling CDR, and reaches CDR at exactly 25 MiB", async () => {
    let fetched = 0;
    const fetcher = async () => { fetched += 1; return new Response("unavailable", { status: 503 }); };
    await assert.rejects(
      () => sanitizeObject(envFor(sized(25 * 1024 * 1024 + 1), { TAVONEL_INTAKE_CEILING_STAGE: "1" }), SOURCE_KEY, fetcher),
      (error: unknown) => error instanceof PermanentReject && /exceeds the 25 MiB Foundation CDR cap/.test(error.message),
    );
    assert.equal(fetched, 0);
    await sanitizeObject(envFor(sized(25 * 1024 * 1024), { TAVONEL_INTAKE_CEILING_STAGE: "1" }), SOURCE_KEY, fetcher).catch(() => undefined);
    assert.equal(fetched > 0, true, "a source at the stage-1 cap is not refused for size");
  });

  it("refuses 25 MiB + 1 at stage 1b before calling CDR, and reaches CDR at exactly 25 MiB", async () => {
    let fetched = 0;
    const fetcher = async () => { fetched += 1; return new Response("unavailable", { status: 503 }); };
    await assert.rejects(
      () => sanitizeObject(envFor(sized(25 * 1024 * 1024 + 1), { TAVONEL_INTAKE_CEILING_STAGE: "1b" }), SOURCE_KEY, fetcher),
      (error: unknown) => error instanceof PermanentReject && /exceeds the 25 MiB Foundation CDR cap/.test(error.message),
    );
    assert.equal(fetched, 0);
    await sanitizeObject(envFor(sized(25 * 1024 * 1024), { TAVONEL_INTAKE_CEILING_STAGE: "1b" }), SOURCE_KEY, fetcher).catch(() => undefined);
    assert.equal(fetched > 0, true, "a source at the stage-1b cap is not refused for size");
  });

  // index.ts answers a PermanentReject with 413 when its message includes "5 MiB", else 400. "25 MiB" includes it by
  // substring, so the size refusal is a 413 at every stage; this pins that coincidence rather than relying on it.
  it("words the source-size refusal so index.ts classifies it as 413 at every stage", async () => {
    for (const [stage, bytes] of [["0", 5 * 1024 * 1024], ["1", 25 * 1024 * 1024], ["1b", 25 * 1024 * 1024]] as const) {
      await assert.rejects(
        () => sanitizeObject(envFor(sized(bytes + 1), { TAVONEL_INTAKE_CEILING_STAGE: stage }), SOURCE_KEY, async () => new Response("no")),
        (error: unknown) => error instanceof PermanentReject && error.message.includes("5 MiB"),
        stage,
      );
    }
  });

  it("keeps the 5 MiB cap at stage 0 for a source stage 1 would admit", async () => {
    let fetched = 0;
    await assert.rejects(
      () => sanitizeObject(envFor(sized(5 * 1024 * 1024 + 1)), SOURCE_KEY, async () => { fetched += 1; return new Response("no"); }),
      (error: unknown) => error instanceof PermanentReject && /exceeds the 5 MiB Foundation CDR cap/.test(error.message),
    );
    assert.equal(fetched, 0);
  });

  it("refuses to read with a stage it cannot name, retryably and before CDR", async () => {
    let fetched = 0;
    await assert.rejects(
      () => sanitizeObject(envFor(sized(1024), { TAVONEL_INTAKE_CEILING_STAGE: "2" }), SOURCE_KEY, async () => { fetched += 1; return new Response("no"); }),
      (error: unknown) => error instanceof RetryableError && !(error instanceof PermanentReject),
    );
    assert.equal(fetched, 0);
  });

  // Review R1 M1: the worker's sanitized bound moves with the stage, or a 200-page stage-1 PDF
  // above 18 MiB would retry the paid CDR run into the DLQ instead of failing by name.
  const cdrReturning = (sanitized: Uint8Array<ArrayBuffer>) => async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).includes("/v1/disarm")) return cleanCdrFetch(input, init);
    return new Response(sanitized, {
      status: 200,
      headers: {
        "content-type": "application/pdf",
        "x-tavonel-cdr-status": "clean",
        "x-tavonel-input-sha256": new Headers(init?.headers).get("x-tavonel-input-sha256") || "",
        "x-tavonel-cdr-output-sha256": `sha256:${createHash("sha256").update(sanitized).digest("hex")}`,
      },
    });
  };
  const pdfOf = (size: number): Uint8Array<ArrayBuffer> => { const bytes = new Uint8Array(size); bytes.set(SANITIZED_BYTES); return bytes; };

  it("stores an 18 MiB + 1 sanitized PDF at stage 1 and refuses it by name at stage 0", async () => {
    const between = pdfOf(18 * 1024 * 1024 + 1);
    const stageOne = new FakeR2();
    stageOne.objects.set(SOURCE_KEY, { bytes: SOURCE_BYTES, contentType: "application/pdf" });
    const stored = await sanitizeObject(envFor(stageOne, { TAVONEL_INTAKE_CEILING_STAGE: "1" }), SOURCE_KEY, cdrReturning(between));
    assert.equal(stageOne.objects.get(stored.immutableKey)!.bytes.byteLength, between.byteLength);

    const stageZero = new FakeR2();
    stageZero.objects.set(SOURCE_KEY, { bytes: SOURCE_BYTES, contentType: "application/pdf" });
    await assert.rejects(
      () => sanitizeObject(envFor(stageZero), SOURCE_KEY, cdrReturning(between)),
      (error: unknown) => asSourceRefusal(error)?.failureClass === "PARSER_OOM"
        && /sanitized PDF exceeds the 18 MiB stage-0 bound/.test((error as Error).message),
    );
  });

  it("keeps the 18 MiB sanitized bound at stage 1b: 1b moves the source bytes, not the sanitized bound", async () => {
    const r2 = new FakeR2();
    r2.objects.set(SOURCE_KEY, { bytes: SOURCE_BYTES, contentType: "application/pdf" });
    await assert.rejects(
      () => sanitizeObject(envFor(r2, { TAVONEL_INTAKE_CEILING_STAGE: "1b" }), SOURCE_KEY, cdrReturning(pdfOf(18 * 1024 * 1024 + 1))),
      (error: unknown) => asSourceRefusal(error)?.failureClass === "PARSER_OOM"
        && /sanitized PDF exceeds the 18 MiB stage-1b bound/.test((error as Error).message),
    );
  });

  it("refuses a sanitized PDF above 45 MiB at stage 1 by name, not by retry", async () => {
    const r2 = new FakeR2();
    r2.objects.set(SOURCE_KEY, { bytes: SOURCE_BYTES, contentType: "application/pdf" });
    await assert.rejects(
      () => sanitizeObject(envFor(r2, { TAVONEL_INTAKE_CEILING_STAGE: "1" }), SOURCE_KEY, cdrReturning(pdfOf(45 * 1024 * 1024 + 1))),
      (error: unknown) => asSourceRefusal(error)?.failureClass === "PARSER_OOM"
        && /sanitized PDF exceeds the 45 MiB stage-1 bound/.test((error as Error).message),
    );
  });
});

describe("streamed CDR answer (chunked, length in x-tavonel-cdr-output-bytes)", () => {
  const MIB = 1024 * 1024;
  const sha = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const pdfOf = (size: number): Uint8Array<ArrayBuffer> => { const bytes = new Uint8Array(size); bytes.set(SANITIZED_BYTES); bytes[size - 1] = 7; return bytes; };
  const seeded = () => { const r2 = new FakeR2(); r2.objects.set(SOURCE_KEY, { bytes: SOURCE_BYTES, contentType: "application/pdf" }); return r2; };

  /** A CDR that streams `body` in 1 MiB chunks with no content-length, as cdr-cloudrun/app.py now does. */
  const streaming = (body: Uint8Array, extra: Record<string, string> = {}, probe: { pulled: number; canceled: boolean } = { pulled: 0, canceled: false },
    hooks: { onPull?: () => void; failAfterChunks?: number } = {}) =>
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes("/v1/disarm")) return cleanCdrFetch(input, init);
      let offset = 0;
      return new Response(new ReadableStream({
        pull(controller) {
          if (offset >= body.byteLength) { controller.close(); return; }
          probe.pulled += 1;
          hooks.onPull?.();
          if (hooks.failAfterChunks !== undefined && probe.pulled > hooks.failAfterChunks) { controller.error(new Error("connection reset")); return; }
          controller.enqueue(body.slice(offset, offset + MIB));
          offset += MIB;
        },
        cancel() { probe.canceled = true; },
      }, { highWaterMark: 0 }), {  // pull only when the worker reads, so "pulled" counts real reads
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "x-tavonel-cdr-status": "clean",
          "x-tavonel-input-sha256": new Headers(init?.headers).get("x-tavonel-input-sha256") || "",
          "x-tavonel-cdr-output-sha256": sha(body),
          "x-tavonel-cdr-output-bytes": String(body.byteLength),
          ...extra,
        },
      });
    };
  const retryable = (error: unknown) => error instanceof RetryableError && !(error instanceof PermanentReject);

  it("stores a 40 MiB streamed answer at stage 1 byte for byte, with no content-length on the wire", async () => {
    const body = pdfOf(40 * MIB);
    const r2 = seeded();
    let sawContentLength = true;
    const cdr = streaming(body);
    const result = await sanitizeObject(envFor(r2, { TAVONEL_INTAKE_CEILING_STAGE: "1" }), SOURCE_KEY, async (input, init) => {
      const response = await cdr(input, init);
      if (String(input).includes("/v1/disarm")) sawContentLength = response.headers.has("content-length");
      return response;
    });
    assert.equal(sawContentLength, false);
    const stored = r2.objects.get(result.immutableKey)!.bytes;
    assert.equal(stored.byteLength, 40 * MIB);
    assert.equal(sha(stored), sha(body));
    assert.equal(result.outputSha256, sha(body));
  });

  it("holds exactly the 44 MiB the CDR now budgets, and the 45 MiB stage-1 bound by name above it", async () => {
    const at = seeded();
    const stored = await sanitizeObject(envFor(at, { TAVONEL_INTAKE_CEILING_STAGE: "1" }), SOURCE_KEY, streaming(pdfOf(44 * MIB)));
    assert.equal(at.objects.get(stored.immutableKey)!.bytes.byteLength, 44 * MIB);

    const probe = { pulled: 0, canceled: false };
    await assert.rejects(
      () => sanitizeObject(envFor(seeded(), { TAVONEL_INTAKE_CEILING_STAGE: "1" }), SOURCE_KEY, streaming(pdfOf(45 * MIB + 1), {}, probe)),
      (error: unknown) => asSourceRefusal(error)?.failureClass === "PARSER_OOM" && /45 MiB stage-1 bound/.test((error as Error).message),
    );
    // The stated length is over the bound, so not one chunk is read.
    assert.deepEqual(probe, { pulled: 0, canceled: true });
  });

  it("refuses a 40 MiB streamed answer at stage 1b (18 MiB) by name without reading it", async () => {
    const probe = { pulled: 0, canceled: false };
    const r2 = seeded();
    await assert.rejects(
      () => sanitizeObject(envFor(r2, { TAVONEL_INTAKE_CEILING_STAGE: "1b" }), SOURCE_KEY, streaming(pdfOf(40 * MIB), {}, probe)),
      (error: unknown) => asSourceRefusal(error)?.failureClass === "PARSER_OOM" && /18 MiB stage-1b bound/.test((error as Error).message),
    );
    assert.deepEqual(probe, { pulled: 0, canceled: true });
    assert.equal(r2.puts.length, 0);
  });

  it("fails closed when the streamed body does not match its output digest: nothing is stored", async () => {
    const body = pdfOf(36 * MIB);
    const tampered = body.slice();
    tampered[20 * MIB] ^= 0xff;
    const r2 = seeded();
    await assert.rejects(
      () => sanitizeObject(envFor(r2, { TAVONEL_INTAKE_CEILING_STAGE: "1" }), SOURCE_KEY,
        streaming(tampered, { "x-tavonel-cdr-output-sha256": sha(body) })),
      (error: unknown) => asSourceRefusal(error)?.failureClass === "RECEIPT_MISMATCH",
    );
    assert.equal(r2.puts.length, 0);
  });

  for (const [name, bodySize, extra] of [
    ["shorter than the length it stated", 36 * MIB, { "x-tavonel-cdr-output-bytes": String(36 * MIB + 1) }],
    ["longer than the length it stated", 36 * MIB, { "x-tavonel-cdr-output-bytes": String(36 * MIB - 1) }],
    ["stating two different lengths", 36 * MIB, { "content-length": String(36 * MIB + 5) }],
    ["stating a length that is not a number", 36 * MIB, { "x-tavonel-cdr-output-bytes": "36x" }],
  ] as const) {
    it(`never accepts an answer ${name}`, async () => {
      const r2 = seeded();
      let failure: unknown;
      try {
        await sanitizeObject(envFor(r2, { TAVONEL_INTAKE_CEILING_STAGE: "1" }), SOURCE_KEY, streaming(pdfOf(bodySize), extra));
      } catch (error) { failure = error; }
      assert.ok(failure, "the answer was accepted");
      // Length disagreements retry (they are the transport's fault); an unreadable length is over the bound by name.
      assert.ok(retryable(failure) || asSourceRefusal(failure)?.failureClass === "PARSER_OOM");
      assert.equal(r2.puts.length, 0);
    });
  }

  it("allocates the whole buffer from the stated length BEFORE the first chunk is read (no chunk list, no join)", async () => {
    const body = pdfOf(36 * MIB);
    const original = globalThis.Uint8Array;
    const sizes: number[] = [];
    let allocatedAtFirstPull: boolean | null = null;
    const counting = new Proxy(original, {
      construct(target, args, newTarget) {
        if (typeof args[0] === "number") sizes.push(args[0]);
        return Reflect.construct(target, args, newTarget);
      },
    });
    const r2 = seeded();
    const cdr = streaming(body, {}, { pulled: 0, canceled: false }, {
      onPull: () => { if (allocatedAtFirstPull === null) allocatedAtFirstPull = sizes.includes(36 * MIB); },
    });
    (globalThis as { Uint8Array: unknown }).Uint8Array = counting;
    try {
      await sanitizeObject(envFor(r2, { TAVONEL_INTAKE_CEILING_STAGE: "1" }), SOURCE_KEY, cdr);
    } finally {
      (globalThis as { Uint8Array: unknown }).Uint8Array = original;
    }
    assert.equal(allocatedAtFirstPull, true, "the 36 MiB buffer was not allocated before the first read");
    // The old path allocated the joined buffer once more after reading the chunk list; here the only 36 MiB allocation is the pre-sized one
    // (the digest and the R2 write take views or copies the runtime makes, which Node does not model).
    assert.equal(sizes.filter((size) => size === 36 * MIB).length, 1);
  });

  it("a connection that breaks mid-body is a retry and stores nothing", async () => {
    const r2 = seeded();
    await assert.rejects(
      () => sanitizeObject(envFor(r2, { TAVONEL_INTAKE_CEILING_STAGE: "1" }), SOURCE_KEY,
        streaming(pdfOf(36 * MIB), {}, { pulled: 0, canceled: false }, { failAfterChunks: 3 })),
      retryable,
    );
    assert.equal(r2.puts.length, 0);
  });

  it("accepts a leading-zero length that equals the other stated length", async () => {
    const body = pdfOf(2 * MIB);
    const r2 = seeded();
    const stream = streaming(body, { "x-tavonel-cdr-output-bytes": String(body.byteLength) });
    const result = await sanitizeObject(envFor(r2, { TAVONEL_INTAKE_CEILING_STAGE: "1" }), SOURCE_KEY, async (input, init) => {
      const response = await stream(input, init);
      if (!String(input).includes("/v1/disarm")) return response;
      const headers = new Headers(response.headers);
      headers.set("content-length", `0${body.byteLength}`);
      return new Response(response.body, { status: 200, headers });
    });
    assert.equal(sha(r2.objects.get(result.immutableKey)!.bytes), sha(body));
  });

  it("still joins a legacy answer that states no length (a CDR revision before streaming, or an error page)", async () => {
    const body = pdfOf(3 * MIB);
    const r2 = seeded();
    const stream = streaming(body);
    const result = await sanitizeObject(envFor(r2, { TAVONEL_INTAKE_CEILING_STAGE: "1" }), SOURCE_KEY, async (input, init) => {
      const response = await stream(input, init);
      if (!String(input).includes("/v1/disarm")) return response;
      const headers = new Headers(response.headers);
      headers.delete("x-tavonel-cdr-output-bytes");
      return new Response(response.body, { status: 200, headers });
    });
    assert.equal(sha(r2.objects.get(result.immutableKey)!.bytes), sha(body));
  });

  it("aborts its CDR request after 280 s, 20 s inside Cloud Run's 300 s timeout", async () => {
    const timeouts: number[] = [];
    const original = AbortSignal.timeout;
    AbortSignal.timeout = (ms: number) => { timeouts.push(ms); return original.call(AbortSignal, ms); };
    try {
      await sanitizeObject(envFor(seeded()), SOURCE_KEY, cleanCdrFetch);
    } finally {
      AbortSignal.timeout = original;
    }
    assert.deepEqual(timeouts, [280_000]);
  });
});

describe("D2 text-layer shadow beside OCR (PROGRAM-2026-11-04 §4.D, ADR-2026-11-02 §5)", () => {
  const ocrEnv = (r2: FakeR2, flag?: string) => envFor(r2, {
    FOUNDATION_OCR_URL: FOUNDATION_OCR, TAVONEL_OCR_HMAC: "foundation-ocr-hmac-fixture-secret-ok",
    ...(flag === undefined ? {} : { FOUNDATION_CDR_TEXT_LAYER_FIRST: flag }),
  });

  it("asks nothing more when off", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const urls: string[] = [];
    await sanitizeObject(ocrEnv(r2), SOURCE_KEY, async (input, init) => { urls.push(String(input)); return cleanCdrFetch(input, init); });
    assert.equal(urls.some((url) => url.endsWith("/v1/text-layer")), false);
    assert.equal(r2.puts.some((entry) => entry.key.includes("text-layer")), false);
  });

  it("records a failed layer read and leaves the OCR result exactly as it was", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const result = await sanitizeObject(ocrEnv(r2, "1"), SOURCE_KEY, async (input, init) => {
      if (String(input).endsWith("/v1/text-layer")) throw new TypeError("network down");
      return cleanCdrFetch(input, init);
    });
    assert.equal(result.status, "clean");
    assert.equal(result.ocr.status, "written");
    const shadowKey = (result.ocr.key as string).replace("ocr.json", "text-layer-shadow.json");
    const shadow = JSON.parse(new TextDecoder().decode(r2.objects.get(shadowKey)?.bytes));
    assert.deepEqual([shadow.status, shadow.reason, shadow.servedPages], ["unavailable", "cdr_text_layer_transport: TypeError: network down", 0]);
    assert.equal(r2.objects.has((result.ocr.key as string).replace("ocr.json", "text-layer.json")), false);
  });
});

describe("OCR skip and progress around a whole document", () => {
  const sibling = (r2: FakeR2, key: string, name: string) =>
    JSON.parse(new TextDecoder().decode(r2.objects.get(key.replace("ocr.json", name))?.bytes));

  it("has ocr-progress.json in the bucket before the reader is asked, and marks it read after", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    let during: string | undefined;
    const result = await sanitizeObject(envFor(r2, { FOUNDATION_OCR_URL: FOUNDATION_OCR, TAVONEL_OCR_HMAC: "foundation-ocr-hmac-fixture-secret-ok" }),
      SOURCE_KEY, async (input, init) => {
        if (String(input) === FOUNDATION_OCR) {
          const key = [...r2.objects.keys()].find((name) => name.endsWith("/ocr-progress.json"));
          during = key && JSON.parse(new TextDecoder().decode(r2.objects.get(key)!.bytes)).state;
        }
        return cleanCdrFetch(input, init);
      });
    assert.equal(during, "reading");
    assert.equal(sibling(r2, result.ocr.key as string, "ocr-progress.json").state, "read");
  });

  /** R2's limit of one write a second per key: a second progress write inside it throws 429. */
  class RateLimitedProgressR2 extends FakeR2 {
    private lastProgressWrite = 0;
    override async put(...args: Parameters<FakeR2["put"]>): Promise<unknown> {
      if (args[0].endsWith("/ocr-progress.json")) {
        if (Date.now() - this.lastProgressWrite < 1_000) {
          throw new Error("put: Reduce your concurrent request rate for the same object. (10058)");
        }
        this.lastProgressWrite = Date.now();
      }
      return super.put(...args);
    }
  }

  for (const [path, overrides] of [["single request", {}], ["page ranges", { FOUNDATION_OCR_PAGE_RANGE_SIZE: "8" }]] as const) {
    it(`closes ocr-progress.json as read when Mistral answers inside R2's write limit (${path})`, async () => {
      const r2 = new RateLimitedProgressR2({ [SOURCE_KEY]: SOURCE_BYTES });
      const env = envFor(r2, {
        TAVONEL_OCR_PROVIDER: "mistral", MISTRAL_API_KEY: "SYNTHETIC-MISTRAL-KEY-not-a-secret", ...overrides,
      } as Partial<Env>);
      const result = await sanitizeObject(env, SOURCE_KEY, async (input, init) => String(input).endsWith("/ocr")
        ? new Response(JSON.stringify({ pages: [{ index: 0, markdown: "read by ocr", dimensions: { width: 1000, height: 1000 } }] }))
        : cleanCdrFetch(input, init));
      assert.equal(result.ocr.status, "written");
      const progress = sibling(r2, result.ocr.key as string, "ocr-progress.json");
      assert.deepEqual([progress.state, progress.pagesRead, progress.pageCount], ["read", 1, 1]);
    });
  }

  it("keeps the CDR's refusal of the text layer in jev-ocr-route.json", async () => {
    const r2 = new FakeR2({ [SOURCE_KEY]: SOURCE_BYTES });
    const env = envFor(r2, {
      TAVONEL_OCR_PROVIDER: "mistral", MISTRAL_API_KEY: "SYNTHETIC-MISTRAL-KEY-not-a-secret",
      TAVONEL_JEV_OCR_SKIP_ENABLED: "1",
    } as Partial<Env>);
    const result = await sanitizeObject(env, SOURCE_KEY, async (input, init) => {
      if (String(input).endsWith("/v1/text-layer")) return new Response("{}", { status: 503 });
      if (String(input).endsWith("/ocr")) {
        return new Response(JSON.stringify({ pages: [{ index: 0, markdown: "read by ocr", dimensions: { width: 1000, height: 1000 } }] }));
      }
      return cleanCdrFetch(input, init);
    });
    assert.equal(result.ocr.status, "written");
    const receipt = sibling(r2, result.ocr.key as string, "jev-ocr-route.json");
    assert.deepEqual([receipt.status, receipt.reason, receipt.textLayerFailure], ["full_ocr", "text_layer_missing", "cdr_text_layer_disabled"]);
  });
});

/*
 * Jev shadow leg hook in handleQueue: after settlement and ACK, only for a fresh champion write,
 * never able to delay, fail or alter either. Mistral champion + a pilot-* workspace + the gate env.
 */
describe("handleQueue Jev shadow leg hook (post-settle, post-ACK)", () => {
  const JEV_GATE_URL = "https://foundation.example/api/internal/jev-gate/dispatch";
  const PILOT_SOURCE = "quarantine/pilot-jevtest1/doc_1/source";
  const MISTRAL_PAGE = {
    index: 0, markdown: "# Quarterly Operations Review - Page 1", images: [], tables: [], hyperlinks: [],
    header: null, footer: null, dimensions: { dpi: 87, width: 719, height: 1018 },
    confidence_scores: { word_confidence_scores: [], average_page_confidence_score: 0.88, minimum_page_confidence_score: 0.3 },
    blocks: [{ type: "title", top_left_x: 49, top_left_y: 53, bottom_right_x: 610, bottom_right_y: 90,
      confidence_scores: { average_content_confidence_score: 0.97 }, content: "# Quarterly Operations Review - Page 1" }],
  };
  type GateMode = "admit" | "hang" | "throw";

  function harness(options: { gate?: GateMode | null; mistralOcrStatus?: number; deferSettlement?: boolean } = {}) {
    const events: string[] = [];
    // With deferSettlement the settlement fetch stays pending until the test calls releaseSettlement(): "settlement has
    // not resolved yet" is then a state the test holds, not a scheduling race between instant fakes.
    let releaseSettlement: () => void = () => undefined;
    const settlementGate = new Promise<void>((resolve) => { releaseSettlement = resolve; });
    const pending: Array<Promise<unknown>> = [];
    const r2 = new FakeR2({ [PILOT_SOURCE]: SOURCE_BYTES });
    const gateOn = options.gate !== null;
    const mode: GateMode = options.gate ?? "admit";
    const env = envFor(r2, {
      TAVONEL_OCR_PROVIDER: "mistral", MISTRAL_API_KEY: "SYNTHETIC-MISTRAL-KEY-not-a-secret",
      FOUNDATION_OCR_URL: FOUNDATION_OCR, TAVONEL_OCR_HMAC: "o".repeat(40),
      ...(gateOn ? { FOUNDATION_JEV_GATE_URL: JEV_GATE_URL, FOUNDATION_JEV_GATE_HMAC: "g".repeat(40) } : {}),
    } as Partial<Env>);
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (href === SETTLEMENT_URL) {
        events.push("settle");
        if (options.deferSettlement) await settlementGate;
        return Response.json({ code: "SETTLEMENT_APPLIED" });
      }
      if (href === JEV_GATE_URL) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        events.push(`gate:${String(body.action)}`);
        if (mode === "hang") return new Promise<Response>(() => undefined);
        if (mode === "throw") throw new Error("foundation unreachable");
        return body.action === "prepare"
          ? Response.json({ kind: "gate", headers: { "x-tavonel-ocr-gate-context": "Y29udGV4dA", "x-tavonel-ocr-gate-signature": "c2ln" },
            capReservationId: "res-1", reservedMicro: 1 })
          : Response.json({ ok: true, code: "SETTLED" });
      }
      if (href === FOUNDATION_OCR) {
        events.push("reader");
        return Response.json({ inputSha256: await sha256DigestHeader(SANITIZED_BYTES), gateReceipts: [{ pageIndex0: 0 }] });
      }
      if (href.startsWith("https://api.mistral.ai/")) {
        if (href.includes("/files")) throw new Error(`the Files API is outside ZDR and must not be called: ${href}`);
        if (href.endsWith("/ocr")) {
          return options.mistralOcrStatus
            ? new Response("unavailable", { status: options.mistralOcrStatus })
            : Response.json({ pages: [MISTRAL_PAGE], model: "mistral-ocr-4", usage_info: { pages_processed: 1, doc_size_bytes: SANITIZED_BYTES.byteLength } });
        }
        return new Response("not found", { status: 404 });
      }
      return cleanCdrFetch(input, init);
    }) as typeof fetch;
    const registerLeg = (work: Promise<unknown>) => { events.push("waitUntil"); pending.push(work); };
    const deliver = async (attempts = 1, extra: { waitUntil?: false | ((work: Promise<unknown>) => void); clock?: () => number } = {}) => {
      await handleQueue({ messages: [{
        attempts, body: { object: { key: PILOT_SOURCE } },
        ack: () => { events.push("ack"); },
        retry: () => { events.push("retry"); },
      }] } as never, env, fetcher, extra.waitUntil === false ? undefined : (extra.waitUntil ?? registerLeg), extra.clock);
    };
    const gateEvents = () => events.filter((event) => event.startsWith("gate:") || event === "reader");
    const snapshot = () => Object.fromEntries([...r2.objects].map(([key, value]) => [key, Buffer.from(value.bytes).toString("base64")]));
    return { events, pending, r2, deliver, gateEvents, snapshot, releaseSettlement: () => releaseSettlement() };
  }
  // Real timers. Waits until the handler is parked inside the held settlement fetch, then gives anything that wrongly
  // started early (hashing, R2 reads, the leg's gate call) real time to show itself before the test looks.
  const parkedInSettlement = async (h: { events: string[] }) => {
    for (let i = 0; i < 2_000 && !h.events.includes("settle"); i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 5));
    assert.ok(h.events.includes("settle"), `never reached the settlement: ${h.events.join(",")}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
  };
  const macrotasks = async (rounds = 8) => { for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); };

  it("runs only after the settlement and the ACK, then prepare -> reader -> complete", async () => {
    const h = harness();
    await h.deliver();
    await Promise.all(h.pending);
    const at = (event: string) => h.events.indexOf(event);
    assert.ok(at("settle") >= 0 && at("ack") > at("settle"), h.events.join(","));
    assert.ok(at("gate:prepare") > at("ack"), h.events.join(","));
    assert.ok(at("reader") > at("gate:prepare") && at("gate:complete") > at("reader"), h.events.join(","));
    assert.equal(h.events.filter((event) => event === "retry").length, 0);
  });

  /*
   * Deferred-settlement ordering (review MAJOR-1). Attempt 2 has no pre-warm, so the only waitUntil is the leg's.
   * The test above uses instant fakes, so a leg started too early still logs after "ack" by luck; here the settlement
   * is held open. Mutations pinned: leg started before settleSanitized (M1b), between settle and ack (M1c).
   */
  it("while the settlement is still pending the leg is neither registered nor dispatched, and nothing is ACKed", async () => {
    const h = harness({ deferSettlement: true });
    const delivery = h.deliver(2);
    await parkedInSettlement(h);
    assert.deepEqual(h.events.filter((event) => event === "ack" || event === "retry" || event === "waitUntil"), [], h.events.join(","));
    assert.deepEqual(h.gateEvents(), [], h.events.join(","));
    assert.equal(h.pending.length, 0);
    h.releaseSettlement();
    await delivery;
    await Promise.all(h.pending);
    assert.equal(h.events.filter((event) => event === "gate:prepare").length, 1, h.events.join(","));
  });

  it("once the settlement resolves: settle, then ACK, then the leg is registered, then its first gate call", async () => {
    const h = harness({ deferSettlement: true });
    const delivery = h.deliver(2);
    await parkedInSettlement(h);
    h.releaseSettlement();
    await delivery; // returns without awaiting the leg
    await Promise.all(h.pending);
    const order = h.events.filter((event) => ["settle", "ack", "waitUntil", "gate:prepare"].includes(event));
    assert.deepEqual(order.slice(0, 4), ["settle", "ack", "waitUntil", "gate:prepare"], h.events.join(","));
    assert.equal(h.events.filter((event) => event === "waitUntil").length, 1);
    assert.equal(h.events.filter((event) => event === "retry").length, 0);
  });

  const brokenWaitUntil = (h: { events: string[] }) => () => { h.events.push("waitUntil"); throw new Error("waitUntil unavailable"); };
  const registrationFailedLines = (lines: Record<string, unknown>[]) =>
    lines.filter((line) => line.log === "jev_shadow_leg" && line.outcome === "registration_failed");
  const parsedLogLines = (calls: { arguments: unknown[] }[]) => calls.flatMap((call) => {
    try { return [JSON.parse(String(call.arguments[0])) as Record<string, unknown>]; } catch { return []; }
  });

  it("a waitUntil that throws after the ACK neither retries nor ACKs a second time, and logs exactly one registration_failed line", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const h = harness();
    await h.deliver(2, { waitUntil: brokenWaitUntil(h) });
    await macrotasks(); // the unregistered leg may still run to its end; it must not matter
    assert.deepEqual(h.events.filter((event) => event === "settle" || event === "ack" || event === "retry"), ["settle", "ack"], h.events.join(","));
    // Fields are exactly log + outcome: the leg never began, so there is no elapsedMs or digest to report.
    assert.deepEqual(registrationFailedLines(parsedLogLines(log.mock.calls)), [{ log: "jev_shadow_leg", outcome: "registration_failed" }]);
  });

  it("a logger that itself throws inside that catch still neither retries nor ACKs a second time", async (t) => {
    let attempted = 0;
    t.mock.method(console, "log", (...args: unknown[]) => {
      if (String(args[0]).includes("registration_failed")) { attempted += 1; throw new Error("logger unavailable"); }
    });
    const h = harness();
    await h.deliver(2, { waitUntil: brokenWaitUntil(h) });
    await macrotasks();
    assert.equal(attempted, 1, "the registration_failed line was attempted exactly once");
    assert.deepEqual(h.events.filter((event) => event === "settle" || event === "ack" || event === "retry"), ["settle", "ack"], h.events.join(","));
  });

  it("a never-resolving leg delays and fails neither settlement nor ACK", async () => {
    const h = harness({ gate: "hang" });
    await h.deliver(); // would never return if the leg were awaited
    assert.deepEqual(h.events.filter((event) => event === "settle" || event === "ack" || event === "retry"), ["settle", "ack"]);
  });

  it("a leg that throws leaves the champion, settlement and ACK exactly as without the gate env", async () => {
    const baseline = harness({ gate: null });
    await baseline.deliver();
    await Promise.all(baseline.pending);
    const thrown = harness({ gate: "throw" });
    await thrown.deliver();
    await Promise.all(thrown.pending); // resolves: the leg's failure is swallowed, never a rejection
    // The CDR receipt carries a fresh request id and timestamp each run; every other object is compared byte for byte.
    const stable = (snapshot: Record<string, string>) => Object.fromEntries(
      Object.entries(snapshot).filter(([key]) => !key.endsWith("/cdr-receipt.json")));
    assert.deepEqual(Object.keys(thrown.snapshot()).sort(), Object.keys(baseline.snapshot()).sort());
    assert.deepEqual(stable(thrown.snapshot()), stable(baseline.snapshot()));
    assert.deepEqual(thrown.events.filter((event) => !event.startsWith("gate:")), baseline.events);
    assert.equal(baseline.gateEvents().length, 0);
    assert.deepEqual(thrown.gateEvents(), ["gate:prepare"]);
  });

  it("no gate env: the leg makes no gate or reader call at all", async () => {
    const h = harness({ gate: null });
    await h.deliver();
    await Promise.all(h.pending);
    assert.equal(h.gateEvents().length, 0);
  });

  it("a redelivery that finds the champion already written (exists) does not run the leg again", async () => {
    const h = harness();
    await h.deliver(1);
    await Promise.all(h.pending);
    assert.equal(h.events.filter((event) => event === "gate:prepare").length, 1);
    h.pending.length = 0;
    await h.deliver(2);
    await Promise.all(h.pending);
    assert.equal(h.events.filter((event) => event === "gate:prepare").length, 1, h.events.join(","));
    assert.equal(h.events.filter((event) => event === "reader").length, 1);
    assert.equal(h.events.filter((event) => event === "ack").length, 2);
  });

  it("without a waitUntil (tests, local) there is no leg", async () => {
    const h = harness();
    await h.deliver(1, { waitUntil: false });
    assert.equal(h.gateEvents().length, 0);
    assert.deepEqual(h.events.filter((event) => event === "settle" || event === "ack"), ["settle", "ack"]);
  });

  it("a champion that did not write (OCR unavailable -> retry) never reaches the leg", async () => {
    const h = harness({ mistralOcrStatus: 503 });
    await h.deliver();
    await Promise.all(h.pending);
    assert.equal(h.gateEvents().length, 0);
    assert.ok(!h.events.includes("ack"), h.events.join(","));
  });

  it("the wall the champion used is taken from the leg's: too little left skips it, enough runs it", async () => {
    // Invocation start at t=0; the hook reads the clock after the ACK.
    for (const [elapsed, runs] of [[850_000, false], [755_001, false], [755_000, true], [300_000, true]] as const) {
      const h = harness();
      let first = true;
      await h.deliver(1, { clock: () => { if (first) { first = false; return 0; } return elapsed; } });
      await Promise.all(h.pending);
      assert.deepEqual(h.events.filter((event) => event === "settle" || event === "ack"), ["settle", "ack"]);
      assert.equal(h.gateEvents().length > 0, runs, `elapsed ${elapsed}: ${h.events.join(",")}`);
    }
  });
});

describe("native text refusals", () => {
  it("maps every detail text_source.py can answer with", () => {
    const source = readFileSync(new URL("../../cdr-cloudrun/text_source.py", import.meta.url), "utf8");
    const table = /REFUSAL_DETAIL: Final = \{([\s\S]*?)\n\}/.exec(source)![1]!;
    const details = [...table.matchAll(/:\s*"([^"]+)"/g)].map((match) => match[1]!);
    assert.equal(details.length, 10);
    for (const detail of details) {
      assert.match(detail, /^CDR [A-Za-z0-9 ._()-]{1,156}$/);
      assert.equal(detail in CDR_DETAIL_FAILURE_CLASS, true, `"${detail}" has no failure class`);
    }
  });
});
