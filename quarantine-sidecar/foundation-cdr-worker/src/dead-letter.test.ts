import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEAD_LETTER_QUEUE, handleDeadLetterQueue } from "./dead-letter";
import worker, { type Env } from "./index";

const WS = "pilot-test";
const DOC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SOURCE = `quarantine/${WS}/${DOC}/source`;
const RECEIPT = `quarantine/${WS}/${DOC}/dead-letter.json`;
const READ = `immutable/${WS}/${WS}/${DOC}/`;

function setup(objects: Record<string, unknown> = { [SOURCE]: "pdf" }, answer: () => Response = () => new Response("{}")) {
  const store = new Map(Object.entries(objects).map(([key, value]) => [key, JSON.stringify(value)]));
  const sent: Array<Record<string, unknown>> = [];
  const env = {
    FOUNDATION_BILLING_SETTLEMENT_URL: "https://tavonel-saas-foundation.vercel.app/api/internal/billing/settle",
    FOUNDATION_BILLING_SETTLEMENT_HMAC: "s".repeat(40),
    FOUNDATION_QUARANTINE: {
      async list({ prefix = "" }: { prefix?: string } = {}) {
        return { objects: [...store.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })) };
      },
      async get(key: string) {
        const value = store.get(key);
        if (value === undefined) return null;
        const bytes = new TextEncoder().encode(value);
        return { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer };
      },
      async put(key: string, value: string) {
        if (!store.has(key)) store.set(key, value);
        return {};
      },
    },
  } as unknown as Env;
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return answer();
  }) as typeof fetch;
  return { env, store, sent, fetcher };
}

function batchOf(body: unknown, attempts = 1) {
  const seen = { acked: 0, retried: [] as Array<number | undefined> };
  const batch = {
    queue: DEAD_LETTER_QUEUE,
    messages: [{
      body, attempts,
      ack: () => { seen.acked += 1; },
      retry: (options?: { delaySeconds?: number }) => { seen.retried.push(options?.delaySeconds); },
    }],
  };
  return { batch, seen };
}

const event = { object: { key: SOURCE } };

async function run(objects?: Record<string, unknown>, answer?: () => Response) {
  const context = setup(objects, answer);
  const { batch, seen } = batchOf(event);
  await handleDeadLetterQueue(batch, context.env, context.fetcher);
  return { ...context, seen };
}

describe("dead-letter consumer", () => {
  it("records the failure and releases the reservation at no charge", async () => {
    const { sent, store, seen } = await run();
    assert.deepEqual(sent, [{ workspaceKey: WS, documentId: DOC, outcome: "released", actualCredits: 0, reasonCode: "QUEUE_RETRIES_EXHAUSTED" }]);
    const receipt = JSON.parse(store.get(RECEIPT)!);
    assert.equal(receipt.disposition, "released");
    assert.deepEqual(seen, { acked: 1, retried: [] });
  });

  it("is reached through the Worker's queue entry point", async () => {
    const context = setup();
    const { batch, seen } = batchOf(event);
    const original = globalThis.fetch;
    globalThis.fetch = context.fetcher;
    try {
      await worker.queue(batch, context.env);
    } finally {
      globalThis.fetch = original;
    }
    assert.equal(context.sent[0]?.reasonCode, "QUEUE_RETRIES_EXHAUSTED");
    assert.equal(seen.acked, 1);
  });

  it("holds a finished or parked reading for an operator instead of releasing it as unread", async () => {
    for (const evidence of [
      { [`${READ}abc/ocr.json`]: {} },
      { [`${READ}segments/manifest.json`]: {} },
      { [`${READ}abc/ocr-review.json`]: { billingDisposition: "operator_review" } },
    ]) {
      const { sent } = await run({ [SOURCE]: "pdf", ...evidence });
      assert.equal(sent[0]?.outcome, "operator_review");
      assert.equal(sent[0]?.actualCredits, 0);
      assert.equal(sent[0]?.pages, null);
    }
  });

  it("releases when only part of the reading exists", async () => {
    for (const evidence of [
      { [`${READ}abc/cdr-receipt.json`]: {} },
      { [`${READ}segments/0-80/abc/ocr.json`]: {} },
      { [`${READ}abc/ocr-review.json`]: { billingDisposition: "released" } },
    ]) {
      const { sent } = await run({ [SOURCE]: "pdf", ...evidence });
      assert.equal(sent[0]?.outcome, "released");
    }
  });

  it("finishes a refusal that was recorded but never settled", async () => {
    const { sent } = await run({ [SOURCE]: "pdf", [`quarantine/${WS}/${DOC}/cdr-reject.json`]: { reasonCode: "CORRUPT_SOURCE" } });
    assert.equal(sent[0]?.reasonCode, "CDR_PERMANENT_REJECT");
    assert.equal(sent[0]?.failureClass, "CORRUPT_SOURCE");
    assert.equal(sent[0]?.outcome, "released");
  });

  it("releases for a deleted source without writing anything back under it", async () => {
    const { sent, store } = await run({});
    assert.equal(sent[0]?.outcome, "released");
    assert.equal(store.size, 0);
  });

  it("keeps the message, with the receipt written, while the settlement cannot be delivered", async () => {
    const { store, seen } = await run(undefined, () => new Response('{"code":"COMPUTE_LEDGER_FAILED"}', { status: 503 }));
    assert.ok(store.has(RECEIPT));
    assert.deepEqual(seen, { acked: 0, retried: [30] });
  });

  it("keeps the message when the evidence cannot be listed", async () => {
    const context = setup();
    context.env.FOUNDATION_QUARANTINE.list = async () => { throw new Error("R2 unavailable"); };
    const { batch, seen } = batchOf(event, 9);
    await handleDeadLetterQueue(batch, context.env, context.fetcher);
    assert.equal(context.sent.length, 0);
    assert.deepEqual(seen, { acked: 0, retried: [600] });
  });

  it("acknowledges when the ledger has nothing left to settle", async () => {
    for (const code of ["COMPUTE_SETTLEMENT_CONFLICT", "COMPUTE_SETTLEMENT_EXPIRED", "COMPUTE_RESERVATION_NOT_FOUND"]) {
      const { seen } = await run(undefined, () => new Response(JSON.stringify({ code }), { status: 503 }));
      assert.deepEqual(seen, { acked: 1, retried: [] });
    }
  });

  it("acknowledges a message that names no customer source", async () => {
    const context = setup();
    const { batch, seen } = batchOf({ kind: "jev_shadow_continuation" });
    await handleDeadLetterQueue(batch, context.env, context.fetcher);
    assert.equal(context.sent.length, 0);
    assert.equal(seen.acked, 1);
  });
});
