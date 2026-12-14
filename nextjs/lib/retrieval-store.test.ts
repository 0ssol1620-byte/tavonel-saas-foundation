import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { persistRetrievalEmbeddings, persistRetrievalUnits } from "./retrieval-store";
import type { RetrievalUnit } from "./retrieval-units";

// Drives the REAL persist functions; only the network boundary (fetch -> PostgREST)
// is stubbed, as in retrieval-compile.test.ts. The behaviour under test is the
// FinanceBench 10-K failure of 2026-12-13: 200 heavy section units in one insert
// body exceeded the 15s per-request timeout and failed the whole index write, even
// though every chunk was far under the 20,000-char storage cap. Batches must be
// bounded by serialized bytes, a timeout must halve rather than fail outright, and
// the ambiguous commit-after-abort case must be proven, never assumed.

const WORKSPACE = "pilot-acme01";
const RUN = "retrieval-run-" + "a".repeat(32);
const MAX_BATCH_BYTES = 256 * 1024;

function unit(index: number, text: string): RetrievalUnit {
  return {
    unitId: "retrieval-unit-" + index.toString(16).padStart(32, "0"),
    unitType: "section",
    collectionId: "collection-" + "b".repeat(32),
    worldManifestDigest: "sha256:" + "1".repeat(64),
    documentId: "doc-1",
    documentVersionKey: "c".repeat(64),
    text,
    pageNumber1: 1,
    bbox1000: [10, 20, 30, 40],
    claimIds: [],
    entityIds: [],
    evidenceIds: ["evidence-1"],
    authority: "official_policy",
    authorityScore: 0.8,
    contentDigest: "sha256:" + index.toString(16).padStart(64, "0"),
  };
}

// ~7.7k+ characters of distinct tokens, the 10-K section shape: text plus expanded
// search_tokens makes each serialized row well over 10KB, so 200 rows are megabytes.
function heavyText(index: number): string {
  return Array.from({ length: 1100 }, (_, j) => "w" + index + "x" + j).join(" ");
}

type Call = { url: string; method: string; body: unknown; bodyBytes: number };
let calls: Call[];
let handler: (call: Call) => Promise<Response> | Response;

function respond(status: number, payload: unknown = []): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response;
}

beforeEach(() => {
  calls = [];
  handler = () => respond(201);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const call: Call = {
      url: typeof url === "string" ? url : url.toString(),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : null,
      bodyBytes: init?.body ? new TextEncoder().encode(String(init.body)).length : 0,
    };
    calls.push(call);
    return handler(call);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const posts = () => calls.filter((call) => call.method === "POST");
const postedIds = () =>
  posts().flatMap((call) =>
    (call.body as Array<Record<string, unknown>>).map((row) => String(row.unit_id)),
  );

describe("persistRetrievalUnits batching", () => {
  it("packs heavy 10-K section units by byte budget, not 200 to a body", async () => {
    const units = Array.from({ length: 200 }, (_, i) => unit(i, heavyText(i)));
    const result = await persistRetrievalUnits({
      workspaceKey: WORKSPACE,
      compileRunId: RUN,
      units,
    });
    expect(result).toEqual({ ok: true, value: 200 });
    expect(posts().length).toBeGreaterThan(5);
    for (const call of posts()) expect(call.bodyBytes).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(postedIds().sort()).toEqual(units.map((u) => u.unitId).sort());
  });

  it("still sends 200 small units in a single batch", async () => {
    const units = Array.from({ length: 200 }, (_, i) => unit(i, "termination notice period"));
    const result = await persistRetrievalUnits({
      workspaceKey: WORKSPACE,
      compileRunId: RUN,
      units,
    });
    expect(result).toEqual({ ok: true, value: 200 });
    expect(posts()).toHaveLength(1);
  });

  it("halves a timed-out batch instead of failing the write", async () => {
    const written: string[] = [];
    handler = (call) => {
      const rows = call.body as Array<Record<string, unknown>>;
      if (rows.length > 10) throw new DOMException("timed out", "TimeoutError");
      written.push(...rows.map((row) => String(row.unit_id)));
      return respond(201);
    };
    const units = Array.from({ length: 40 }, (_, i) => unit(i, "termination notice period"));
    const result = await persistRetrievalUnits({
      workspaceKey: WORKSPACE,
      compileRunId: RUN,
      units,
    });
    expect(result).toEqual({ ok: true, value: 40 });
    expect(written.sort()).toEqual(units.map((u) => u.unitId).sort());
  });

  it("accepts a 409 on a halved retry only when the stored rows are this run's", async () => {
    let first = true;
    let captured: Array<Record<string, unknown>> = [];
    handler = (call) => {
      if (call.method === "POST") {
        if (first) {
          first = false;
          captured = call.body as Array<Record<string, unknown>>;
          // The statement committed just after the client aborted.
          throw new DOMException("timed out", "TimeoutError");
        }
        return respond(409);
      }
      const ids = decodeURIComponent(call.url).match(/in\.\(([^)]*)\)/)?.[1].split(",") ?? [];
      return respond(
        200,
        captured
          .filter((row) => ids.includes(String(row.unit_id)))
          .map((row) => ({
            unit_id: row.unit_id,
            compile_run_id: row.compile_run_id,
            content_digest: row.content_digest,
          })),
      );
    };
    const units = Array.from({ length: 4 }, (_, i) => unit(i, "termination notice period"));
    const result = await persistRetrievalUnits({
      workspaceKey: WORKSPACE,
      compileRunId: RUN,
      units,
    });
    expect(result).toEqual({ ok: true, value: 4 });
  });

  it("rejects a 409 whose stored rows belong to an earlier run", async () => {
    let first = true;
    let captured: Array<Record<string, unknown>> = [];
    handler = (call) => {
      if (call.method === "POST") {
        if (first) {
          first = false;
          captured = call.body as Array<Record<string, unknown>>;
          throw new DOMException("timed out", "TimeoutError");
        }
        return respond(409);
      }
      const ids = decodeURIComponent(call.url).match(/in\.\(([^)]*)\)/)?.[1].split(",") ?? [];
      return respond(
        200,
        captured
          .filter((row) => ids.includes(String(row.unit_id)))
          .map((row) => ({
            unit_id: row.unit_id,
            compile_run_id: "retrieval-run-" + "f".repeat(32),
            content_digest: row.content_digest,
          })),
      );
    };
    const units = Array.from({ length: 4 }, (_, i) => unit(i, "termination notice period"));
    const result = await persistRetrievalUnits({
      workspaceKey: WORKSPACE,
      compileRunId: RUN,
      units,
    });
    expect(result).toEqual({ ok: false, code: "RETRIEVAL_STORE_WRITE_FAILED" });
  });

  it("fails closed without retrying an HTTP error", async () => {
    handler = () => respond(500);
    const units = Array.from({ length: 4 }, (_, i) => unit(i, "termination notice period"));
    const result = await persistRetrievalUnits({
      workspaceKey: WORKSPACE,
      compileRunId: RUN,
      units,
    });
    expect(result).toEqual({ ok: false, code: "RETRIEVAL_STORE_WRITE_FAILED" });
    expect(posts()).toHaveLength(1);
  });

  it("fails closed when a single timed-out unit never committed", async () => {
    handler = (call) => {
      if (call.method === "POST") throw new DOMException("timed out", "TimeoutError");
      return respond(200, []);
    };
    const result = await persistRetrievalUnits({
      workspaceKey: WORKSPACE,
      compileRunId: RUN,
      units: [unit(0, "termination notice period")],
    });
    expect(result).toEqual({ ok: false, code: "RETRIEVAL_STORE_WRITE_FAILED" });
    expect(posts()).toHaveLength(1);
  });
});

describe("persistRetrievalEmbeddings batching", () => {
  it("packs vectors by byte budget instead of 200 to a body", async () => {
    const vectors = Array.from({ length: 100 }, (_, i) => ({
      unitId: "retrieval-unit-" + i.toString(16).padStart(32, "0"),
      embedding: new Array(1024).fill(0.123456),
    }));
    const result = await persistRetrievalEmbeddings({
      workspaceKey: WORKSPACE,
      retrievalProfileId: "profile-fixture",
      dimension: 1024,
      vectors,
    });
    expect(result).toEqual({ ok: true, value: 100 });
    expect(posts().length).toBeGreaterThan(1);
    for (const call of posts()) expect(call.bodyBytes).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(postedIds()).toHaveLength(100);
  });
});
