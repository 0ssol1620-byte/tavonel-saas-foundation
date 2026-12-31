import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadRetrievalEmbeddings,
  loadSectionChunksForDocument,
  loadSectionChunksOnPage,
  loadWorldHeads, wordsHeldByRun,
  persistRetrievalEmbeddings,
  persistRetrievalUnits,
} from "./retrieval-store";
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

describe("loadRetrievalEmbeddings", () => {
  it("loads profile-scoped vectors for admitted ids, parses pgvector text and arrays, and drops malformed rows", async () => {
    handler = () => respond(200, [
      { unit_id: "retrieval-unit-a", embedding: "[1, 0, 0.5]" },
      { unit_id: "retrieval-unit-b", embedding: [0, 1, 0] },
      { unit_id: "retrieval-unit-c", embedding: "[1, not-a-number, 0]" },
      { unit_id: "retrieval-unit-d", embedding: "not-a-vector" },
    ]);
    const result = await loadRetrievalEmbeddings({
      workspaceKey: WORKSPACE,
      retrievalProfileId: "profile-fixture",
      unitIds: ["retrieval-unit-a", "retrieval-unit-b", "retrieval-unit-c", "retrieval-unit-d", "retrieval-unit-a"],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect([...result.value.keys()]).toEqual(["retrieval-unit-a", "retrieval-unit-b"]);
    expect(result.value.get("retrieval-unit-a")).toEqual([1, 0, 0.5]);
    expect(result.value.get("retrieval-unit-b")).toEqual([0, 1, 0]);
    expect(calls).toHaveLength(1);
    const url = decodeURIComponent(calls[0]!.url);
    expect(url).toContain(`workspace_key=eq.${WORKSPACE}`);
    expect(url).toContain("retrieval_profile_id=eq.profile-fixture");
    expect(url).toContain("unit_id=in.(retrieval-unit-a,retrieval-unit-b,retrieval-unit-c,retrieval-unit-d)");
    expect(calls[0]!.method).toBe("GET");
  });

  it("returns an empty map without a fetch for no ids, and fails closed on a store error", async () => {
    const empty = await loadRetrievalEmbeddings({
      workspaceKey: WORKSPACE, retrievalProfileId: "profile-fixture", unitIds: [],
    });
    expect(empty).toEqual({ ok: true, value: new Map() });
    expect(calls).toHaveLength(0);

    handler = () => respond(500, null);
    const failed = await loadRetrievalEmbeddings({
      workspaceKey: WORKSPACE, retrievalProfileId: "profile-fixture", unitIds: ["retrieval-unit-a"],
    });
    expect(failed).toEqual({ ok: false, code: "RETRIEVAL_STORE_READ_FAILED" });

    const invalidProfile = await loadRetrievalEmbeddings({
      workspaceKey: WORKSPACE, retrievalProfileId: "", unitIds: ["retrieval-unit-a"],
    });
    expect(invalidProfile).toEqual({ ok: false, code: "RETRIEVAL_SCOPE_INVALID" });
  });
});

describe("loadSectionChunksForDocument", () => {
  const DOC = "doc-locomo-conv06";
  const row = (unit_id: string, page_number1: number | null, overrides: Record<string, unknown> = {}) => ({
    unit_id, unit_type: "section", document_id: DOC, text: `chunk page ${page_number1}`, page_number1,
    bbox1000: [100, 100 * (page_number1 ?? 0), 900, 100 * (page_number1 ?? 0) + 40], ...overrides,
  });
  const sectionReads = () =>
    calls.filter((call) => call.url.includes("/foundation_retrieval_units"));

  it("scopes to workspace, run and document, bounds page and rows, and drops quarantined or foreign rows", async () => {
    handler = (call) => {
      if (call.url.includes("foundation_retrieval_unit_quarantines")) return respond(200, [{ unit_id: "retrieval-unit-q" }]);
      return respond(200, [
        row("retrieval-unit-p1", 1),
        row("retrieval-unit-p4", 4),
        row("retrieval-unit-p2", 2),
        row("retrieval-unit-q", 4),
        row("retrieval-unit-p5", 5),
        row("retrieval-unit-nullpage", null),
        row("retrieval-unit-other-doc", 3, { document_id: "doc-other" }),
        row("retrieval-unit-claim", 3, { unit_type: "claim" }),
        row("retrieval-unit-p3", 3, { bbox1000: null }),
      ]);
    };
    const result = await loadSectionChunksForDocument({
      workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, upToPageNumber1: 4,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.map((chunk) => chunk.unitId)).toEqual([
      "retrieval-unit-p4", "retrieval-unit-p3", "retrieval-unit-p2", "retrieval-unit-p1",
    ]);
    expect(result.value.find((chunk) => chunk.unitId === "retrieval-unit-p3")?.bbox1000).toBeNull();
    const reads = sectionReads();
    expect(reads).toHaveLength(1);
    expect(reads[0]!.method).toBe("GET");
    const url = decodeURIComponent(reads[0]!.url);
    expect(url).toContain(`workspace_key=eq.${WORKSPACE}`);
    expect(url).toContain(`compile_run_id=eq.${RUN}`);
    expect(url).toContain(`document_id=eq.${DOC}`);
    expect(url).toContain("unit_type=eq.section");
    expect(url).toContain("page_number1=lte.4");
    expect(url).toContain("order=page_number1.desc");
    expect(url).toContain("limit=64");
    expect(url).toContain("bbox1000");
  });

  it("honours an explicit limit and fails closed on invalid scope, a store error, or a quarantine-read error", async () => {
    handler = (call) => call.url.includes("foundation_retrieval_unit_quarantines")
      ? respond(200, [])
      : respond(200, [row("retrieval-unit-p1", 1), row("retrieval-unit-p2", 2)]);
    const limited = await loadSectionChunksForDocument({
      workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, upToPageNumber1: 2, limit: 1,
    });
    expect(limited.ok && limited.value.map((chunk) => chunk.unitId)).toEqual(["retrieval-unit-p2"]);
    expect(decodeURIComponent(sectionReads()[0]!.url)).toContain("limit=1");
    calls = [];

    const invalid = [
      { workspaceKey: "bad scope", compileRunId: RUN, documentId: DOC, upToPageNumber1: 4 },
      { workspaceKey: WORKSPACE, compileRunId: "not-a-run", documentId: DOC, upToPageNumber1: 4 },
      { workspaceKey: WORKSPACE, compileRunId: RUN, documentId: "  ", upToPageNumber1: 4 },
      { workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, upToPageNumber1: 0 },
      { workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, upToPageNumber1: 1.5 },
      { workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, upToPageNumber1: 4, limit: 0 },
      { workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, upToPageNumber1: 4, limit: 65 },
    ];
    for (const input of invalid) {
      expect(await loadSectionChunksForDocument(input)).toEqual({ ok: false, code: "RETRIEVAL_SCOPE_INVALID" });
    }
    expect(calls).toHaveLength(0);

    handler = (call) => call.url.includes("foundation_retrieval_unit_quarantines")
      ? respond(200, [])
      : respond(500, null);
    expect(await loadSectionChunksForDocument({
      workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, upToPageNumber1: 4,
    })).toEqual({ ok: false, code: "RETRIEVAL_STORE_READ_FAILED" });

    handler = () => respond(500, null);
    expect(await loadSectionChunksForDocument({
      workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, upToPageNumber1: 4,
    })).toEqual({ ok: false, code: "RETRIEVAL_STORE_READ_FAILED" });
  });
});

describe("loadSectionChunksOnPage", () => {
  const DOC = "doc-jnj-10k";
  const row = (unit_id: string, overrides: Record<string, unknown> = {}) => ({
    unit_id, unit_type: "section", document_id: DOC, text: `chunk ${unit_id}`, page_number1: 34,
    bbox1000: [100, 500, 900, 540], ...overrides,
  });
  const sectionReads = () =>
    calls.filter((call) => call.url.includes("/foundation_retrieval_units"));

  it("scopes to workspace, run, document and exact page, dropping quarantined or foreign rows", async () => {
    handler = (call) => {
      if (call.url.includes("foundation_retrieval_unit_quarantines")) return respond(200, [{ unit_id: "retrieval-unit-q" }]);
      return respond(200, [
        row("retrieval-unit-bullets", { bbox1000: [100, 600, 900, 680] }),
        row("retrieval-unit-lead", { bbox1000: [100, 500, 900, 520] }),
        row("retrieval-unit-q"),
        row("retrieval-unit-other-doc", { document_id: "doc-other" }),
        row("retrieval-unit-claim", { unit_type: "claim" }),
        row("retrieval-unit-p33", { page_number1: 33 }),
        row("retrieval-unit-nullpage", { page_number1: null }),
      ]);
    };
    const result = await loadSectionChunksOnPage({
      workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, pageNumber1: 34,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.map((chunk) => chunk.unitId)).toEqual(["retrieval-unit-bullets", "retrieval-unit-lead"]);
    const reads = sectionReads();
    expect(reads).toHaveLength(1);
    const url = decodeURIComponent(reads[0]!.url);
    expect(url).toContain(`workspace_key=eq.${WORKSPACE}`);
    expect(url).toContain(`compile_run_id=eq.${RUN}`);
    expect(url).toContain(`document_id=eq.${DOC}`);
    expect(url).toContain("unit_type=eq.section");
    expect(url).toContain("page_number1=eq.34");
    expect(url).toContain("limit=32");
  });

  it("fails closed on invalid scope, a store error, or a quarantine-read error", async () => {
    handler = (call) => call.url.includes("foundation_retrieval_unit_quarantines")
      ? respond(200, [])
      : respond(200, [row("retrieval-unit-lead")]);
    const limited = await loadSectionChunksOnPage({
      workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, pageNumber1: 34, limit: 1,
    });
    expect(limited.ok && limited.value.map((chunk) => chunk.unitId)).toEqual(["retrieval-unit-lead"]);
    calls = [];
    const invalid = [
      { workspaceKey: "bad scope", compileRunId: RUN, documentId: DOC, pageNumber1: 34 },
      { workspaceKey: WORKSPACE, compileRunId: "not-a-run", documentId: DOC, pageNumber1: 34 },
      { workspaceKey: WORKSPACE, compileRunId: RUN, documentId: "  ", pageNumber1: 34 },
      { workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, pageNumber1: 0 },
      { workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, pageNumber1: 1.5 },
      { workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, pageNumber1: 34, limit: 0 },
      { workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, pageNumber1: 34, limit: 33 },
    ];
    for (const input of invalid) {
      expect(await loadSectionChunksOnPage(input)).toEqual({ ok: false, code: "RETRIEVAL_SCOPE_INVALID" });
    }
    expect(calls).toHaveLength(0);
    handler = (call) => call.url.includes("foundation_retrieval_unit_quarantines")
      ? respond(200, [])
      : respond(500, null);
    expect(await loadSectionChunksOnPage({
      workspaceKey: WORKSPACE, compileRunId: RUN, documentId: DOC, pageNumber1: 34,
    })).toEqual({ ok: false, code: "RETRIEVAL_STORE_READ_FAILED" });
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

describe("loadWorldHeads", () => {
  const collectionId = "collection-" + "b".repeat(32);
  const manifestDigest = "sha256:" + "1".repeat(64);

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", `sb_secret_${"x".repeat(40)}`);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("reads page one of the active manifest's run, in reading order, without quarantined units", async () => {
    const row = (unitId: string, text: string, y: number) => ({ unit_id: unitId, document_id: "doc-1", text, bbox1000: [0, y, 10, y + 1] });
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("quarantines")) return Response.json([{ unit_id: "u-bad" }]);
      if (url.pathname.endsWith("compile_runs")) {
        return Response.json([
          { run_id: "retrieval-run-" + "f".repeat(32), collection_id: collectionId, world_manifest_digest: "sha256:" + "2".repeat(64) },
          { run_id: RUN, collection_id: collectionId, world_manifest_digest: manifestDigest },
        ]);
      }
      expect(url.searchParams.get("compile_run_id")).toBe(`eq.${RUN}`);
      expect(url.searchParams.get("workspace_key")).toBe(`eq.${WORKSPACE}`);
      expect(url.searchParams.get("page_number1")).toBe("eq.1");
      return Response.json([row("u-2", "second", 500), row("u-bad", "withheld", 100), row("u-1", "first", 10)]);
    });
    vi.stubGlobal("fetch", fetchMock);
    const heads = await loadWorldHeads(WORKSPACE, [{ collectionId, manifestDigest }]);
    expect(heads.get(collectionId)).toEqual({ documents: [{ documentId: "doc-1", text: "first\nsecond" }], complete: true,
      runId: RUN, quarantined: new Set(["u-bad"]),
    });
  });

  it("reports a word held on any page, and not one found only in a withheld unit or a failed search", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: { body?: string }) => {
      const word = (JSON.parse(init!.body!) as { p_query_tokens: string[] }).p_query_tokens[0];
      if (word === "down") return new Response(null, { status: 500 });
      return Response.json(word === "usgs" ? [{ unit_id: "u-1" }] : word === "secret" ? [{ unit_id: "u-bad" }] : []);
    }));
    const head = { runId: RUN, quarantined: new Set(["u-bad"]) };
    expect(await wordsHeldByRun(WORKSPACE, head, ["usgs", "secret", "down", "absent"])).toEqual(["usgs"]);
    expect(await wordsHeldByRun(WORKSPACE, {}, ["usgs"])).toEqual([]);
  });

  it("answers empty, not an error, when the store fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    expect((await loadWorldHeads(WORKSPACE, [{ collectionId, manifestDigest }])).size).toBe(0);
  });
});
