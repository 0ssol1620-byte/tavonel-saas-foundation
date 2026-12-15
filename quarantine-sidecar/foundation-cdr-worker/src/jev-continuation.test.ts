import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleQueue, type Env } from "./index";
import { sha256DigestHeader } from "./hmac";
import {
  JEV_CONTINUATION_KIND, JEV_CONTINUATION_MAX_HOP, dispatchJevShadowLeg, parseJevContinuation,
  type JevContinuation, type JevShadowLegLimits, type OcrDispatchEnv,
} from "./ocr";
import { inspectPdf } from "./pdf-page-slicer";
import { buildFixturePdf, memorySource } from "./test-pdf-fixture";
// The REAL control plane (relative import, no copy), as in jev-chunk-contract.test.ts.
import { handleJevGateDispatch } from "../../../nextjs/lib/jev-gate-dispatch-handler";
import {
  jevChunkSetComplete,
  type AdmissionFacts, type JevChunkRow, type JevGateConfig, type JevGateStore, type WorkerGateReceipt,
} from "../../../nextjs/lib/jev-gate-control-plane";

/*
 * Chunk continuation (cand-053 real run 2026-12-15): chunks 0 and 1 finished at 265 s and 249 s, ~207 s of the 900 s consumer wall
 * were already gone, chunk 2 (210 s) could not fit. Instead of stopping with `wall`, the leg sends a continuation message to its own
 * queue; a new invocation with a fresh wall finishes the document. Everything here runs the worker's real code against the real
 * control-plane handler (only the database is an in-memory store) on the real 52 / 19 / 16 page plan.
 */

const KIB = 1024;
const READER_URL = "https://tavonel-foundation-ocr.example/v1/ocr";
const GATE_URL = "https://foundation.example/api/internal/jev-gate/dispatch";
const KEY = "immutable/pilot-jevtest1/pilot-jevtest1/doc_cont/abcdabcdabcdabcdabcdabcdabcdabcd/sanitized.pdf";
const GATE_SECRET = "g".repeat(40);
const OCR_SECRET = "o".repeat(40);
const CONFIG: JevGateConfig = { mode: "shadow", dailyCapMicro: 10_000_000, maxPagesPerDocument: 200, allowlisted: true, capMicroOverride: null };
const FACTS: AdmissionFacts = { consentGranted: true, externalTransferAllowed: true, sensitivity: "public" };
const hex = (ch: string) => ch.repeat(64);
const WALL_MS = 900_000;

type Row = { operation_key: string; page_index0: number; render_profile: Record<string, unknown> | null; document_id: string };

function memoryStore() {
  const rows: Row[] = [];
  const settled: string[] = [];
  const reservedOps = new Set<string>();
  let reservations = 0;
  let lastReservation = "";
  const store: JevGateStore = {
    async readConfig() { return CONFIG; },
    async readAdmissionFacts() { return FACTS; },
    async reserve(input) {
      // The ledger's unique(operation_key): a second prepare of the same chunk is a REPLAY, which the control plane refuses as champion.
      if (reservedOps.has(input.operationKey)) return { ok: false, code: "REPLAY" };
      reservedOps.add(input.operationKey);
      reservations += 1;
      lastReservation = `res-${reservations}`;
      return { ok: true, code: "RESERVED", reservationId: lastReservation, reservedMicro: input.amountMicro };
    },
    async settle(input) { settled.push(input.operationKey); return { ok: true, code: "SETTLED" }; },
    async release() { return { ok: true, code: "RELEASED" }; },
    async recordReceipts(input) {
      let added = 0;
      for (const row of input) {
        if (rows.some((r) => r.operation_key === row.operation_key && r.page_index0 === row.page_index0)) continue;
        rows.push({ operation_key: row.operation_key, page_index0: row.page_index0, render_profile: row.render_profile, document_id: row.document_id });
        added += 1;
      }
      return added;
    },
    async readChunkRows(_ws, documentId): Promise<JevChunkRow[] | null> {
      return rows.filter((r) => r.document_id === documentId).map((r) => ({ ...r }));
    },
  };
  return { store, rows, settled, reservation: () => lastReservation };
}

function receiptFor(pageIndex0: number, capReservationId: string): WorkerGateReceipt {
  return {
    schemaVersion: "tavonel.jev_gate_receipt.v1",
    pageIndex0, pageNumber1: pageIndex0 + 1, mode: "shadow", profile: "CORE-8",
    authority: "R1_SHADOW", calibration: "UNCALIBRATED", state: "SCORED",
    verdict: "V_CLEAN", marginState: "SURE", top1: 0.91, margin: 0.82,
    probabilities: { V_CLEAN: 0.91, V_TABLE_DENSE: 0.09 },
    answers: { native_insufficient: { pYes: 0.03 }, visual_category: { choice: "V_CLEAN", probabilities: { V_CLEAN: 0.91 } } },
    championRoute: "native", recommendedRoute: "native", executedRoute: "native",
    divergence: false, reasonCodes: ["GATE_SCORED", "GATE_SURE", "W36_NATIVE_TEXT_LAYER", "W36_V_CLEAN"],
    modelId: "sionic-ai/jev-omni", servedModelId: "sionic-ai/jev-omni",
    promptSha256: hex("a"), legacyCalibratedPromptSha256: hex("b"),
    configSha256: hex("c"), renderSpec: "page_png_144dpi_v1", imageSha256: hex("d"),
    capReservationId,
    batchIndex: Math.floor(pageIndex0 / 8), batchInputTokens: 462, batchSpendMicroUsd: 6,
    batchLatencyMs: 120, providerRequestId: `prov-${Math.floor(pageIndex0 / 8)}`,
  } as WorkerGateReceipt;
}

/** 87 pages the planner cuts 52 / 19 / 16, like the real cand-053 plan (found by search, asserted below). */
const pdf = buildFixturePdf({ imageBytes: [...Array(52).fill(19_562), ...Array(19).fill(55_162), ...Array(16).fill(61_682)] });
const LIMITS: JevShadowLegLimits = { maxPdfBytes: Math.floor(pdf.bytes.byteLength / 2), chunkBytes: Math.ceil(pdf.bytes.byteLength / 2.5) };

interface World {
  mem: ReturnType<typeof memoryStore>;
  sent: unknown[];
  readerPages: number[];
  gateActions: string[];
  clock: { now: number };
  /** Seconds each reader call takes, by call order across the whole world. */
  readerSeconds: number[];
  producer: { send(body: unknown, options?: unknown): Promise<unknown> } | undefined;
  env: (overrides?: Partial<OcrDispatchEnv>) => OcrDispatchEnv;
  fetcher: typeof fetch;
}

function world(options: { readerSeconds?: number[]; producer?: "ok" | "throws" | "absent"; bytes?: Uint8Array } = {}): World {
  const mem = memoryStore();
  const sent: unknown[] = [];
  const readerPages: number[] = [];
  const gateActions: string[] = [];
  const clock = { now: 50_000_000 };
  const readerSeconds = options.readerSeconds ?? [];
  const bytes = options.bytes ?? pdf.bytes;
  let readerCalls = 0;
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === GATE_URL) {
      gateActions.push(String((JSON.parse(init?.body as string) as Record<string, unknown>).action));
      return handleJevGateDispatch(
        new Request(GATE_URL, { method: "POST", headers: init?.headers as HeadersInit, body: init?.body as string }),
        { env: { FOUNDATION_JEV_GATE_HMAC: GATE_SECRET, TAVONEL_OCR_HMAC: OCR_SECRET }, store: mem.store },
      );
    }
    const blob = (init?.body as FormData).get("source") as Blob;
    const chunkBytes = new Uint8Array(await blob.arrayBuffer());
    const pages = (await inspectPdf(memorySource(chunkBytes))).parentPageCount;
    readerPages.push(pages);
    clock.now += (readerSeconds[readerCalls] ?? 1) * 1000;
    readerCalls += 1;
    return Response.json({
      schemaVersion: "tavonel.ocr_result.v2", status: "ok", text: "t", pageCount: pages, regions: [],
      inputSha256: await sha256DigestHeader(chunkBytes as Uint8Array<ArrayBuffer>),
      gateReceipts: Array.from({ length: pages }, (_, local) => receiptFor(local, mem.reservation())),
    });
  }) as typeof fetch;
  const producer = options.producer === "absent" ? undefined : {
    async send(body: unknown) {
      if (options.producer === "throws") throw new Error("queue unavailable");
      sent.push(JSON.parse(JSON.stringify(body)));
      return undefined;
    },
  };
  const r2 = {
    async get(key: string, getOptions?: { range?: { offset: number; length: number } }) {
      if (key !== KEY) return null;
      const range = getOptions?.range;
      const part = range ? bytes.slice(range.offset, range.offset + range.length) : bytes;
      let done = false;
      return {
        size: bytes.byteLength,
        arrayBuffer: async () => part.slice().buffer as ArrayBuffer,
        body: new ReadableStream<Uint8Array>({ pull(c) { if (done) { c.close(); return; } done = true; c.enqueue(part); } }),
      };
    },
    async put() { return { etag: "x" }; },
  };
  return {
    mem, sent, readerPages, gateActions, clock, readerSeconds, producer, fetcher,
    env: (overrides = {}) => ({
      FOUNDATION_QUARANTINE: r2,
      FOUNDATION_R2_BUCKET: "tavonel-saas-foundation-quarantine",
      FOUNDATION_OCR_URL: READER_URL,
      TAVONEL_OCR_HMAC: OCR_SECRET,
      TAVONEL_OCR_PROVIDER: "mistral",
      MISTRAL_API_KEY: "SYNTHETIC-MISTRAL-KEY-not-a-secret",
      FOUNDATION_OCR_PAGE_RANGE_SIZE: "8",
      FOUNDATION_JEV_GATE_URL: GATE_URL,
      FOUNDATION_JEV_GATE_HMAC: GATE_SECRET,
      TAVONEL_JEV_CHUNKED: "1",
      ...(producer ? { FOUNDATION_SEGMENT_CONTINUATION: producer } : {}),
      ...overrides,
    } as unknown as OcrDispatchEnv),
  };
}

const lines = (t: { mock: { method: typeof import("node:test").mock.method } }) => {
  const log = t.mock.method(console, "log", () => {});
  return () => log.mock.calls.map((call) => JSON.parse(String(call.arguments[0])) as Record<string, unknown>);
};
const noSleep = async () => undefined;
const leg = (w: World, wallMs: number, continuation?: JevContinuation, env = w.env()) =>
  dispatchJevShadowLeg(env, KEY, wallMs, w.fetcher, undefined, undefined, noSleep, LIMITS, continuation);

describe("chunk continuation (real 52/19/16 plan, real control-plane handler)", () => {
  it("the fixture is cut 52 / 19 / 16", async () => {
    const w = world();
    assert.equal(await leg(w, WALL_MS), "completed");
    assert.deepEqual(w.readerPages, [52, 19, 16]);
  });

  it("real numbers: leg starts 207 s in, chunks take 265 s and 249 s: ONE continuation (fromChunk 2, hop 1); the new invocation (fresh clock) completes chunk 2; 87 pages end complete", async (t) => {
    const seen = lines(t);
    const w = world({ readerSeconds: [265, 249, 210] });
    t.mock.method(Date, "now", () => w.clock.now);
    // Invocation 1: 900 - 207 s of wall left when the leg starts.
    const first = await leg(w, WALL_MS - 207_000);
    assert.equal(first, "continued");
    assert.deepEqual(w.readerPages, [52, 19], "chunk 2 was not started in invocation 1");
    assert.equal(w.sent.length, 1, "exactly one continuation");
    const message = parseJevContinuation(w.sent[0]);
    assert.notEqual(message, null);
    assert.equal(message?.fromChunk, 2);
    assert.equal(message?.hop, 1);
    assert.equal(message?.kind, JEV_CONTINUATION_KIND);
    assert.deepEqual(message?.layout, [[0, 52], [52, 19], [71, 16]]);
    assert.equal(w.mem.rows.length, 71, "chunks 0 and 1 are stored");
    assert.equal(jevChunkSetComplete(w.mem.rows), false);
    // Invocation 2: a new queue delivery, a fresh 900 s wall (the clock moves on, the wall does not carry over).
    w.clock.now += 3_000;
    const second = await leg(w, WALL_MS, message as JevContinuation);
    assert.equal(second, "completed");
    assert.deepEqual(w.readerPages, [52, 19, 16]);
    assert.equal(w.sent.length, 1, "no second continuation");
    assert.deepEqual(w.mem.rows.map((r) => r.page_index0).sort((a, b) => a - b), Array.from({ length: 87 }, (_, i) => i));
    assert.equal(jevChunkSetComplete(w.mem.rows), true);
    assert.equal(w.mem.settled.length, 3);
    const logs = seen();
    assert.deepEqual(logs.filter((l) => l.log === "jev_shadow_continuation").map((l) => [l.outcome, l.fromChunk, l.hop]),
      [["enqueued", 2, 1], ["started", 2, 1], ["completed", 2, 1]]);
    assert.equal(logs.filter((l) => l.log === "jev_shadow_leg" && l.outcome === "completed").length, 1, "one document-level completed");
    for (const line of logs) assert.equal(JSON.stringify(line).includes("immutable/"), false, "no object key in logs");
  });

  it("redelivery of the same continuation: the control plane answers REPLAY for the prepared chunk, nothing is billed twice, it ends", async (t) => {
    const seen = lines(t);
    const w = world({ readerSeconds: [265, 249, 210] });
    t.mock.method(Date, "now", () => w.clock.now);
    assert.equal(await leg(w, WALL_MS - 207_000), "continued");
    const message = parseJevContinuation(w.sent[0]) as JevContinuation;
    assert.equal(await leg(w, WALL_MS, message), "completed");
    const settledBefore = w.mem.settled.length;
    const rowsBefore = w.mem.rows.length;
    const readersBefore = w.readerPages.length;
    assert.equal(await leg(w, WALL_MS, message), "incomplete", "the duplicate delivery");
    assert.equal(w.mem.settled.length, settledBefore);
    assert.equal(w.mem.rows.length, rowsBefore);
    assert.equal(w.readerPages.length, readersBefore, "no reader request");
    assert.equal(w.sent.length, 1, "and no further continuation");
    assert.equal(seen().filter((l) => l.outcome === "incomplete").at(-1)?.reason, "prepare_refused");
  });

  it("hop cap: a continuation at hop 3 that still does not fit stops with `hop_cap` and sends nothing; hop 2 sends hop 3", async (t) => {
    const seen = lines(t);
    const w = world({ readerSeconds: [265, 249, 210] });
    t.mock.method(Date, "now", () => w.clock.now);
    assert.equal(JEV_CONTINUATION_MAX_HOP, 3);
    assert.equal(await leg(w, WALL_MS - 207_000), "continued");
    const base = parseJevContinuation(w.sent[0]) as JevContinuation;
    // Wall for chunk 2 gone again: 200 s left (140 s after the margin, 168 s needed).
    assert.equal(await leg(w, 200_000, { ...base, hop: 2 }), "continued");
    assert.equal(parseJevContinuation(w.sent[1])?.hop, 3);
    assert.equal(await leg(w, 200_000, { ...base, hop: 3 }), "incomplete");
    assert.equal(w.sent.length, 2, "nothing sent at the cap");
    assert.equal(seen().filter((l) => l.log === "jev_shadow_leg" && l.outcome === "incomplete").at(-1)?.reason, "hop_cap");
    assert.equal(parseJevContinuation({ ...base, hop: 4 }), null, "a hop-4 message is not accepted");
  });

  it("producer failure: the leg ends incomplete with `continuation_enqueue_failed`; no producer: `continuation_unavailable`", async (t) => {
    for (const [producer, reason] of [["throws", "continuation_enqueue_failed"], ["absent", "continuation_unavailable"]] as const) {
      const seen = lines(t);
      const w = world({ readerSeconds: [265, 249, 210], producer });
      const nowMock = t.mock.method(Date, "now", () => w.clock.now);
      assert.equal(await leg(w, WALL_MS - 207_000), "incomplete");
      assert.equal(seen().filter((l) => l.log === "jev_shadow_leg" && l.outcome === "incomplete").at(-1)?.reason, reason);
      assert.equal(w.mem.rows.length, 71, "what was done stays done");
      nowMock.mock.restore();
    }
  });

  it("the re-sliced chunk set differs from the message (other layout, other parent digest): stop with `continuation_plan_mismatch`, no gate or reader call", async (t) => {
    const w = world({ readerSeconds: [265, 249, 210] });
    t.mock.method(Date, "now", () => w.clock.now);
    assert.equal(await leg(w, WALL_MS - 207_000), "continued");
    const message = parseJevContinuation(w.sent[0]) as JevContinuation;
    for (const changed of [
      { ...message, layout: [[0, 51], [51, 20], [71, 16]] as Array<[number, number]> },
      { ...message, parentSha256: hex("e") },
      { ...message, parentPageCount: 88 },
    ]) {
      const seen = lines(t);
      const gateBefore = w.gateActions.length;
      const readersBefore = w.readerPages.length;
      assert.equal(await leg(w, WALL_MS, changed), "incomplete");
      assert.equal(w.gateActions.length, gateBefore);
      assert.equal(w.readerPages.length, readersBefore);
      assert.equal(seen().find((l) => l.log === "jev_shadow_continuation" && l.outcome === "incomplete")?.reason, "continuation_plan_mismatch");
    }
  });

  it("only the wall continues: a reader that gives no receipts, or the flag off, never enqueues", async (t) => {
    const noReceipts = world({ readerSeconds: [10, 10, 10] });
    const base = noReceipts.fetcher;
    const failing = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === READER_URL) return new Response("bad gateway", { status: 502 });
      return base(url, init);
    }) as typeof fetch;
    lines(t);
    assert.equal(await dispatchJevShadowLeg(noReceipts.env(), KEY, WALL_MS, failing, undefined, undefined, noSleep, LIMITS), "incomplete");
    assert.equal(noReceipts.sent.length, 0);
    const off = world();
    assert.equal(await leg(off, WALL_MS - 207_000, undefined, off.env({ TAVONEL_JEV_CHUNKED: "0" })), "skipped");
    assert.equal(off.sent.length, 0);
    assert.equal(off.gateActions.length, 0);
  });

  it("the message parser is strict", () => {
    const good: JevContinuation = {
      kind: JEV_CONTINUATION_KIND, v: 1, immutableKey: KEY, fromChunk: 2, hop: 1, parentSha256: hex("a"), parentPageCount: 87,
      layout: [[0, 52], [52, 19], [71, 16]],
    };
    assert.deepEqual(parseJevContinuation(good), good);
    assert.deepEqual(parseJevContinuation(JSON.stringify(good)), good);
    for (const bad of [
      null, "x", [], { ...good, kind: "other" }, { ...good, hop: 0 }, { ...good, hop: 4 }, { ...good, fromChunk: 3 }, { ...good, fromChunk: -1 },
      { ...good, parentSha256: `sha256:${hex("a")}` }, { ...good, immutableKey: "immutable/x/y/z" }, { ...good, layout: [[0, 87]] },
      { ...good, immutableKey: KEY.replace("doc_cont", "synthetic") }, { ...good, layout: [[0, 0], [0, 1], [1, 1]] }, { ...good, extra: 1 }, { ...good, v: 2 },
    ]) {
      assert.equal(parseJevContinuation(bad), null, JSON.stringify(bad));
    }
  });
});

describe("handleQueue continuation branch", () => {
  const batchOf = (body: unknown) => {
    const events: string[] = [];
    const message = { body, attempts: 1, ack: () => events.push("ack"), retry: () => events.push("retry") };
    return { events, batch: { messages: [message] } as unknown as MessageBatch<unknown> };
  };

  it("runs the leg first and ACKs after it (the work is durable before the ACK); a continuation is never silently dropped", async (t) => {
    lines(t);
    const w = world({ readerSeconds: [265, 249, 210] });
    t.mock.method(Date, "now", () => w.clock.now);
    assert.equal(await leg(w, WALL_MS - 207_000), "continued");
    const events: string[] = [];
    const env = w.env();
    const original = env.FOUNDATION_QUARANTINE.get.bind(env.FOUNDATION_QUARANTINE);
    (env as { FOUNDATION_QUARANTINE: unknown }).FOUNDATION_QUARANTINE = { ...env.FOUNDATION_QUARANTINE, get: async (k: string, o?: unknown) => { events.push("r2.get"); return original(k, o as never); }, put: async () => ({}) };
    const { events: queueEvents, batch } = batchOf(w.sent[0]);
    // handleQueue uses the production caps (31 MiB / 17 MiB): the small fixture is below them, so the leg ends "not chunked" (logged), still before the ACK.
    await handleQueue(batch, env as unknown as Env, w.fetcher);
    const order = [...events, ...queueEvents];
    assert.deepEqual(order, ["r2.get", "ack"]);
  });

  it("a malformed continuation is logged and ACKed, not retried", async (t) => {
    const seen = lines(t);
    const w = world();
    const { events, batch } = batchOf({ kind: JEV_CONTINUATION_KIND, v: 1, hop: 9 });
    await handleQueue(batch, w.env() as unknown as Env, w.fetcher);
    assert.deepEqual(events, ["ack"]);
    assert.equal(seen().find((l) => l.log === "jev_shadow_continuation")?.reason, "continuation_message_invalid");
  });
});
