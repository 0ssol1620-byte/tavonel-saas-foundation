import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { RetryableError } from "./errors";
import { IDENTITY_BROKER, PRIVATE_CDR_ORIGIN } from "./identity";
import { handleQueue, type Env } from "./index";
import { sanitizeObject, type R2BucketLike, type R2ObjectLike } from "./sanitize";

const SOURCE_KEY = "quarantine/ws_pilot/doc_1/source";
const DISARM = `${PRIVATE_CDR_ORIGIN}/v1/disarm`;
const SANITIZE_TEXT = `${PRIVATE_CDR_ORIGIN}/v1/sanitize-text`;
const SETTLEMENT_URL = "https://tavonel-saas-foundation.vercel.app/api/internal/billing/settle";

const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const encode = (text: string) => new TextEncoder().encode(text);

class FakeR2 implements R2BucketLike {
  readonly objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  constructor(source: Uint8Array, contentType: string) {
    this.objects.set(SOURCE_KEY, { bytes: source, contentType });
  }
  async list({ prefix }: { prefix: string }) {
    return { objects: [...this.objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })) };
  }
  async get(key: string): Promise<R2ObjectLike | null> {
    const found = this.objects.get(key);
    return found ? {
      size: found.bytes.byteLength,
      httpMetadata: { contentType: found.contentType },
      arrayBuffer: async () => found.bytes.slice().buffer as ArrayBuffer,
    } : null;
  }
  async put(key: string, value: ArrayBuffer | Uint8Array, options: { httpMetadata: { contentType: string } }) {
    if (this.objects.has(key)) return null;
    this.objects.set(key, { bytes: new Uint8Array(value), contentType: options.httpMetadata.contentType });
    return { etag: "new" };
  }
}

function envFor(r2: FakeR2, overrides: Partial<Env> = {}): Env {
  return {
    FOUNDATION_QUARANTINE: r2 as unknown as Env["FOUNDATION_QUARANTINE"],
    TAVONEL_CDR_URL: DISARM,
    TAVONEL_CDR_HEALTH_URL: `${PRIVATE_CDR_ORIGIN}/health`,
    TAVONEL_CDR_PROVIDER: "tavonel_pdfium_clamav_v1",
    FOUNDATION_R2_BUCKET: "tavonel-saas-foundation-quarantine",
    TAVONEL_CDR_HMAC: "foundation-cdr-hmac-fixture-secret-ok",
    FOUNDATION_CDR_IDENTITY_HMAC: "fixture-identity-broker-secret-32-chars",
    FOUNDATION_OCR_URL: "",
    FOUNDATION_BILLING_SETTLEMENT_URL: SETTLEMENT_URL,
    FOUNDATION_BILLING_SETTLEMENT_HMAC: "foundation-settlement-hmac-fixture-secret-ok",
    TAVONEL_CDR_NATIVE_TEXT: "1",
    ...overrides,
  };
}

/** The identity broker, the two CDR routes and the settlement endpoint. */
function services(canonical: string, { textStatus = 200, sha }: { textStatus?: number; sha?: string } = {}) {
  const calls: string[] = [];
  const settlements: Array<Record<string, unknown>> = [];
  const filenames: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url === IDENTITY_BROKER) return Response.json({ audience: PRIVATE_CDR_ORIGIN, token: "fixture.identity.signature" });
    if (url === SETTLEMENT_URL) {
      settlements.push(JSON.parse(String(init?.body)));
      return Response.json({ code: "SETTLEMENT_APPLIED" });
    }
    const inputSha = new Headers(init?.headers).get("x-tavonel-input-sha256")!;
    if (url === SANITIZE_TEXT) {
      filenames.push(((init?.body as FormData).get("source") as File).name);
      if (textStatus !== 200) return Response.json({ detail: "CDR text source is not valid JSON" }, { status: textStatus });
      const body = encode(canonical);
      return new Response(body, { headers: {
        "content-type": "text/plain; charset=utf-8",
        "x-tavonel-cdr-status": "clean",
        "x-tavonel-input-sha256": inputSha,
        "x-tavonel-cdr-output-sha256": sha ?? digest(body),
        "x-tavonel-text-manifest": JSON.stringify({
          schema: "tavonel.sanitized_text.v1", sha256: digest(body), sourceSha256: inputSha, byteLength: body.byteLength,
        }),
      } });
    }
    assert.equal(url, DISARM);
    const pdf = encode("%PDF-1.4 sanitized");
    return new Response(pdf, { headers: { "content-type": "application/pdf", "x-tavonel-cdr-status": "clean",
      "x-tavonel-input-sha256": inputSha, "x-tavonel-cdr-output-sha256": digest(pdf) } });
  };
  return { fetcher, calls, settlements, filenames };
}

const artifacts = (r2: FakeR2) => [...r2.objects.keys()].filter((key) => key.startsWith("immutable/"))
  .map((key) => key.split("/").pop()).sort();

async function deliver(env: Env, fetcher: typeof fetch) {
  const outcome = { acked: 0, retried: 0 };
  await handleQueue({ queue: "foundation-quarantine-created", messages: [{
    body: { object: { key: SOURCE_KEY } }, attempts: 2,
    ack: () => { outcome.acked += 1; }, retry: () => { outcome.retried += 1; },
  }] } as unknown as MessageBatch<unknown>, env, fetcher);
  return outcome;
}

describe("native text route (TAVONEL_CDR_NATIVE_TEXT=1)", () => {
  // The source is "a\r\n", so the source and the canonical artifact differ.
  for (const [mime, extension] of [["text/markdown", ".md"], ["text/x-markdown", ".md"], ["text/plain", ".txt"],
    ["text/csv", ".csv"], ["application/json", ".json"]]) {
    it(`sends ${mime} to /v1/sanitize-text and never to /v1/disarm`, async () => {
      const r2 = new FakeR2(encode("a\r\n"), mime);
      const cdr = services("a\n");
      const result = await sanitizeObject(envFor(r2), SOURCE_KEY, cdr.fetcher);
      assert.deepEqual(cdr.calls, [IDENTITY_BROKER, SANITIZE_TEXT]);
      assert.deepEqual(cdr.filenames, [`source${extension}`]);
      assert.deepEqual(artifacts(r2), ["cdr-receipt.json", "sanitized.utf8", "text-manifest.json"]);
      assert.equal(result.ocr.observedPageCount, 1);
      assert.ok(result.immutableKey.endsWith("/sanitized.utf8"));
    });
  }

  // An astral character is one code point and two UTF-16 units.
  for (const [canonical, pages] of [["a".repeat(3_000), 1], ["a".repeat(3_001), 2], ["\u{1F600}".repeat(6_000), 2],
    ["\u{D55C}".repeat(6_001), 3]] as const) {
    it(`settles ${[...canonical].length} code points as ${pages} page(s)`, async () => {
      const cdr = services(canonical);
      // Completed-read proofs are about PDF + ocr.json; turning them on must not wedge a text source.
      const env = envFor(new FakeR2(encode(canonical), "text/plain"), { FOUNDATION_COMPLETED_READ_ENABLED: "true" });
      assert.deepEqual(await deliver(env, cdr.fetcher), { acked: 1, retried: 0 });
      assert.equal(cdr.settlements.length, 1);
      const [body] = cdr.settlements;
      assert.deepEqual([body.outcome, body.pages, body.actualCredits, body.reasonCode, body.completedRead],
        ["settled", pages, 2, "NATIVE_TEXT_SANITIZED", undefined]);
    });
  }

  it("reuses the stored artifact on redelivery and meters the same pages", async () => {
    const r2 = new FakeR2(encode("a".repeat(3_001)), "text/plain");
    await sanitizeObject(envFor(r2), SOURCE_KEY, services("a".repeat(3_001)).fetcher);
    const second = services("unused");
    const result = await sanitizeObject(envFor(r2), SOURCE_KEY, second.fetcher);
    assert.deepEqual(second.calls, []);
    assert.deepEqual([result.ocr.status, result.ocr.observedPageCount], ["exists", 2]);
  });

  it("refuses .jsonl without any CDR call and releases the hold", async () => {
    for (const mime of ["application/jsonl", "application/x-ndjson", "application/x-jsonlines"]) {
      const r2 = new FakeR2(encode("{}\n"), mime);
      const cdr = services("{}\n");
      await deliver(envFor(r2), cdr.fetcher);
      assert.deepEqual(cdr.calls, [SETTLEMENT_URL], mime);
      assert.deepEqual([cdr.settlements[0].outcome, cdr.settlements[0].failureClass], ["released", "UNSUPPORTED_FORMAT"]);
      assert.deepEqual(artifacts(r2), []);
    }
  });

  it("retries, and stores nothing, when the CDR has the route off", async () => {
    const r2 = new FakeR2(encode("a"), "text/plain");
    await assert.rejects(sanitizeObject(envFor(r2), SOURCE_KEY, services("a", { textStatus: 404 }).fetcher), RetryableError);
    assert.deepEqual(artifacts(r2), []);
  });

  it("refuses a CDR refusal by its class, and a body that does not match its digest", async () => {
    const refused = new FakeR2(encode("{"), "application/json");
    await assert.rejects(sanitizeObject(envFor(refused), SOURCE_KEY, services("", { textStatus: 422 }).fetcher),
      { failureClass: "CORRUPT_SOURCE" });
    const forged = new FakeR2(encode("a"), "text/plain");
    await assert.rejects(sanitizeObject(envFor(forged), SOURCE_KEY, services("a", { sha: `sha256:${"0".repeat(64)}` }).fetcher),
      { failureClass: "RECEIPT_MISMATCH" });
    assert.deepEqual([...artifacts(refused), ...artifacts(forged)], []);
  });
});

describe("native text deploy pin", () => {
  it("is pinned on in wrangler.jsonc", () => {
    const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    const values = [...config.matchAll(/^\s*"TAVONEL_CDR_NATIVE_TEXT":\s*"([^"]*)"/gmu)].map((match) => match[1]);
    assert.deepEqual(values, ["1"]);
  });
});

describe("native text route off (default)", () => {
  for (const flag of [undefined, "", "0", "true"]) {
    it(`keeps a text source on /v1/disarm when the flag is ${JSON.stringify(flag)}`, async () => {
      const r2 = new FakeR2(encode("a"), "text/plain");
      const cdr = services("a");
      const result = await sanitizeObject(envFor(r2, { TAVONEL_CDR_NATIVE_TEXT: flag }), SOURCE_KEY, cdr.fetcher,
        undefined, undefined, { onTransportFailure: "defer" });
      assert.deepEqual(cdr.calls, [IDENTITY_BROKER, DISARM]);
      assert.ok(result.immutableKey.endsWith("/sanitized.pdf"));
    });
  }
});
