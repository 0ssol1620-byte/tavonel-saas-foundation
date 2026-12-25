import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256DigestHeader } from "./hmac";
import {
  JEV_ESCALATION_MAX_PAGES, JEV_TEXT_ESCALATION_SCHEMA, jevTextEscalationKey,
} from "./jev-text-escalation";
import { CONSUMER_WALL_MS, dispatchJevShadowLeg, type OcrDispatchEnv } from "./ocr";

/*
 * Mistral champion + page ranges in production: the only Jev call on this path is the leg. These run
 * the leg end to end (prepare, reader, complete) and read back what the escalation step stored.
 */

const READER_URL = "https://tavonel-foundation-ocr.example/v1/ocr";
const GATE_URL = "https://foundation.example/api/internal/jev-gate/dispatch";
const BASE = "immutable/pilot-jevtest1/pilot-jevtest1/doc_1/abcdabcdabcdabcdabcdabcdabcdabcd";
const IMMUTABLE = `${BASE}/sanitized.pdf`;
const SHADOW_RECEIPT = `${BASE}/text-layer-shadow.json`;
const OCR_JSON = `${BASE}/ocr.json`;
const SIDECAR = `${BASE}/jev-escalation.json`;
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4 sanitized-fixture");
const OCR_JSON_BYTES = new TextEncoder().encode('{"champion":"mistral"}');
const WALL_LEFT_MS = CONSUMER_WALL_MS - 60_000;
const RESERVATION = "resv-1";

class FakeR2 {
  readonly objects = new Map<string, Uint8Array>();
  readonly reads: string[] = [];
  async get(key: string) {
    this.reads.push(key);
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    return { size: bytes.byteLength, arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer };
  }
  async put(key: string, value: ArrayBuffer | Uint8Array, options?: { onlyIf?: unknown }) {
    if (options?.onlyIf && this.objects.has(key)) return null;
    this.objects.set(key, value instanceof Uint8Array ? value : new Uint8Array(value));
    return { etag: "new" };
  }
}

type Page = { layer?: boolean; ocrChars?: number; verdict?: string; marginState?: string; pYes?: number };

/** Default page: native text, SURE, native extraction insufficient -> escalates. */
const receipt = (page: Page, index: number) => ({
  schemaVersion: "tavonel.jev_gate_receipt.v1", pageIndex0: index, capReservationId: RESERVATION, state: "SCORED",
  verdict: page.verdict ?? "V_CLEAN", marginState: page.marginState ?? "SURE",
  answers: { native_insufficient: { pYes: page.pYes ?? 0.9 } },
});

const shadowPage = (page: Page, index: number) => {
  const layer = page.layer ?? true;
  return {
    pageNumber1: index + 1, path: layer ? "textlayer" : "ocr:no-text-layer",
    layerChars: layer ? 100 : null, ocrChars: page.ocrChars ?? 90, charDice: layer ? 0.9 : null,
  };
};

type Options = {
  flag?: string; capRefused?: boolean; readerStatus?: number; refused?: boolean; reservation?: string;
  shadowStatus?: string; noShadow?: boolean;
};

async function run(pages: Page[], options: Options = {}) {
  const bucket = new FakeR2();
  bucket.objects.set(IMMUTABLE, PDF_BYTES);
  bucket.objects.set(OCR_JSON, OCR_JSON_BYTES);
  if (!options.noShadow) {
    bucket.objects.set(SHADOW_RECEIPT, new TextEncoder().encode(JSON.stringify({
      status: options.shadowStatus ?? "compared", ocrJsonSha256: "sha256:ocr", textLayerSha256: "sha256:layer",
      pages: pages.map(shadowPage),
    })));
  }
  const inputSha256 = await sha256DigestHeader(PDF_BYTES);
  const calls: string[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === GATE_URL) {
      const body = JSON.parse(init?.body as string) as { action: string; gateReceipts?: unknown[] };
      calls.push(body.action);
      if (body.action === "prepare") {
        return Response.json(options.capRefused ? { kind: "champion", reasonCodes: ["CAP_EXCEEDED"] } : {
          kind: "gate", capReservationId: RESERVATION, reservedMicro: 1000,
          headers: { "x-tavonel-ocr-gate-context": "Y29udGV4dA", "x-tavonel-ocr-gate-signature": "c2ln" },
        });
      }
      const count = body.gateReceipts?.length ?? 0;
      return Response.json({ ok: true, receiptsRecorded: options.refused ? 0 : count, receiptsRefused: options.refused === true });
    }
    calls.push("reader");
    if (options.readerStatus) return new Response("no", { status: options.readerStatus });
    return Response.json({
      inputSha256,
      gateReceipts: pages.map(receipt).map((item) => ({ ...item, capReservationId: options.reservation ?? RESERVATION })),
    });
  }) as typeof fetch;
  const env: OcrDispatchEnv = {
    FOUNDATION_QUARANTINE: bucket as unknown as OcrDispatchEnv["FOUNDATION_QUARANTINE"],
    FOUNDATION_R2_BUCKET: "tavonel-saas-foundation-quarantine",
    FOUNDATION_OCR_URL: READER_URL,
    TAVONEL_OCR_HMAC: "o".repeat(40),
    TAVONEL_OCR_PROVIDER: "mistral",
    FOUNDATION_OCR_PAGE_RANGE_SIZE: "8",
    FOUNDATION_JEV_GATE_URL: GATE_URL,
    FOUNDATION_JEV_GATE_HMAC: "g".repeat(40),
    ...(options.flag === undefined ? {} : { TAVONEL_JEV_TEXT_ESCALATION: options.flag }),
  } as OcrDispatchEnv;
  const outcome = await dispatchJevShadowLeg(env, IMMUTABLE, WALL_LEFT_MS, fetcher, undefined, undefined, async () => undefined);
  const stored = bucket.objects.get(SIDECAR);
  const sidecar = stored ? JSON.parse(new TextDecoder().decode(stored)) as {
    schemaVersion: string; servedPages: number; summary: Record<string, number>;
    pages: Array<{ pageNumber1: number; textSource: string; reasonCodes: string[]; charDice: number | null }>;
  } : null;
  // The champion's result is never this step's to change.
  assert.deepEqual(bucket.objects.get(OCR_JSON), OCR_JSON_BYTES);
  return { outcome, sidecar, calls, bucket };
}

const decisions = (sidecar: Awaited<ReturnType<typeof run>>["sidecar"]) =>
  sidecar?.pages.map((page) => `${page.textSource}:${page.reasonCodes.join(",")}`);

describe("Jev text escalation on the Mistral path", () => {
  it("records a per-page receipt and escalates only SURE ocr native pages", async () => {
    const { outcome, sidecar, calls } = await run([
      {},
      { pYes: 0.1 },
      { pYes: 0.1, verdict: "V_TABLE_DENSE" },
      { marginState: "UNSURE" },
      { verdict: "V_UNREADABLE" },
      { layer: false },
    ], { flag: "1" });
    assert.equal(outcome, "completed");
    assert.deepEqual(calls, ["prepare", "reader", "complete"]);
    assert.equal(sidecar?.schemaVersion, JEV_TEXT_ESCALATION_SCHEMA);
    assert.equal(sidecar?.servedPages, 0);
    assert.equal(jevTextEscalationKey(IMMUTABLE), SIDECAR);
    assert.deepEqual(decisions(sidecar), [
      "ocr:ESCALATION_OCR_SELECTED",
      "textlayer:NATIVE_SUFFICIENT",
      "ocr:ESCALATION_OCR_SELECTED",
      "textlayer:JEV_UNSURE",
      "textlayer:JEV_HOLD",
      "ocr:NOT_NATIVE_TEXT",
    ]);
    assert.deepEqual(sidecar?.summary, { pages: 6, nativePages: 5, escalatedPages: 2, boundedPages: 0, ocrUnavailablePages: 0 });
    assert.equal(sidecar?.pages[0].charDice, 0.9);
  });

  it("keeps the native text when OCR read nothing on an escalated page", async () => {
    const { sidecar } = await run([{ ocrChars: 0 }, {}], { flag: "1" });
    assert.deepEqual(decisions(sidecar), ["textlayer:ESCALATION_OCR_UNAVAILABLE", "ocr:ESCALATION_OCR_SELECTED"]);
  });

  it("stops at the page bound", async () => {
    const { sidecar } = await run(Array.from({ length: JEV_ESCALATION_MAX_PAGES + 2 }, () => ({})), { flag: "1" });
    assert.equal(sidecar?.summary.escalatedPages, JEV_ESCALATION_MAX_PAGES);
    assert.equal(sidecar?.summary.boundedPages, 2);
    assert.deepEqual(decisions(sidecar)?.slice(-2), ["textlayer:ESCALATION_PAGE_BOUND", "textlayer:ESCALATION_PAGE_BOUND"]);
  });

  it("cap exceeded: fail-closed, no reader call and nothing recorded", async () => {
    const { outcome, sidecar, calls } = await run([{}], { flag: "1", capRefused: true });
    assert.equal(outcome, "champion");
    assert.deepEqual(calls, ["prepare"]);
    assert.equal(sidecar, null);
  });

  it("records nothing when the reader fails or the evidence does not hold", async () => {
    for (const options of [
      { readerStatus: 500 },
      { refused: true },
      { reservation: "resv-other" },
      { shadowStatus: "unusable" },
      { noShadow: true },
    ]) {
      const { sidecar } = await run([{}], { flag: "1", ...options });
      assert.equal(sidecar, null, JSON.stringify(options));
    }
  });

  it("flag off (unset or anything but 1): same calls as before, no extra read, no write", async () => {
    for (const flag of [undefined, "0", "true"]) {
      const { outcome, sidecar, calls, bucket } = await run([{}], { flag });
      assert.equal(outcome, "completed");
      assert.deepEqual(calls, ["prepare", "reader", "complete"]);
      assert.equal(sidecar, null);
      assert.deepEqual(bucket.reads, [IMMUTABLE]);
    }
  });
});
