import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertWorkspaceLargeIntakeSourceKey, presignWorkspaceLargeIntakeSourceGet } from "../r2-presign";
import { FOUNDATION_R2_BUCKET, type R2SignerEnv } from "../r2-synthetic-canary";
import { LARGE_INTAKE_ADVISORY_QUOTE_FLAG, LARGE_INTAKE_PLAN_FLAG, LARGE_INTAKE_SPLIT_FLAG, SPLITTER_IMPLEMENTED, largeIntakeAdvisoryQuoteOk, largeIntakePlanEnabled, splitterAvailable } from "./flags";
import { probePdf } from "./pdf-probe";
import { buildPdf } from "./pdf-fixtures";
import { openWorkspaceSource } from "./range-reader";
import { parseRunRecord, supabaseRunStore } from "./run-store";

describe("flags", () => {
  it("turn on only for the exact string true", () => {
    for (const value of [undefined, "", "1", "TRUE", "True", " true", "true ", "yes", "on"]) {
      expect(largeIntakePlanEnabled({ [LARGE_INTAKE_PLAN_FLAG]: value }), String(value)).toBe(false);
    }
    expect(largeIntakePlanEnabled({ [LARGE_INTAKE_PLAN_FLAG]: "true" })).toBe(true);
    expect(largeIntakePlanEnabled({})).toBe(false);
  });

  it("keep the advisory-quote switch separate from the plan flag: each is off without its own exact string true", () => {
    for (const value of [undefined, "", "1", "TRUE", " true", "yes"]) {
      expect(largeIntakeAdvisoryQuoteOk({ [LARGE_INTAKE_ADVISORY_QUOTE_FLAG]: value }), String(value)).toBe(false);
    }
    // The plan flag alone does not turn it on, and it alone does not turn the plan on.
    expect(largeIntakeAdvisoryQuoteOk({ [LARGE_INTAKE_PLAN_FLAG]: "true" })).toBe(false);
    expect(largeIntakePlanEnabled({ [LARGE_INTAKE_ADVISORY_QUOTE_FLAG]: "true" })).toBe(false);
    expect(largeIntakeAdvisoryQuoteOk({ [LARGE_INTAKE_ADVISORY_QUOTE_FLAG]: "true" })).toBe(true);
    expect(largeIntakeAdvisoryQuoteOk({})).toBe(false);
  });

  it("report no splitter until one is implemented, whatever the environment says", () => {
    expect(SPLITTER_IMPLEMENTED).toBe(false);
    expect(splitterAvailable({ [LARGE_INTAKE_SPLIT_FLAG]: "true" })).toBe(false);
    expect(splitterAvailable({})).toBe(false);
  });
});

const ENV: R2SignerEnv = { accountId: "acct", bucket: FOUNDATION_R2_BUCKET, accessKeyId: "AKIDEXAMPLE0000", secretAccessKey: "secret-secret-secret-secret-0000" };
const WS = "pilot-li1";
const KEY = `staging/${WS}/doc-aaaa0001/source`;

describe("the source key and its presign", () => {
  it("accepts the two areas in the caller's own workspace, and nothing else", () => {
    expect(assertWorkspaceLargeIntakeSourceKey(FOUNDATION_R2_BUCKET, WS, KEY)).toBeNull();
    expect(assertWorkspaceLargeIntakeSourceKey(FOUNDATION_R2_BUCKET, WS, `quarantine/${WS}/doc-aaaa0001/source`)).toBeNull();
    const refused: Array<[string, string, string]> = [
      ["other tenant", WS, `staging/pilot-li2/doc-aaaa0001/source`],
      ["other area", WS, `immutable/${WS}/doc-aaaa0001/source`],
      ["other leaf", WS, `staging/${WS}/doc-aaaa0001/sanitized.pdf`],
      ["traversal", WS, `staging/${WS}/../pilot-li2/source`],
      ["extra segment", WS, `staging/${WS}/doc-aaaa0001/x/source`],
      ["empty document", WS, `staging/${WS}//source`],
      ["bad document", WS, `staging/${WS}/doc aaaa/source`],
    ];
    for (const [name, workspace, key] of refused) expect(assertWorkspaceLargeIntakeSourceKey(FOUNDATION_R2_BUCKET, workspace, key), name).not.toBeNull();
    expect(assertWorkspaceLargeIntakeSourceKey("another-bucket", WS, KEY)).toBe("BUCKET_NOT_FOUNDATION");
  });

  it("presigns a short-lived GET for that key only", () => {
    const signed = presignWorkspaceLargeIntakeSourceGet(ENV, { workspaceId: WS, key: KEY, expiresInSeconds: 120 });
    expect(signed.ok && signed.readUrl).toContain("X-Amz-Expires=120");
    expect(presignWorkspaceLargeIntakeSourceGet(ENV, { workspaceId: "pilot-li2", key: KEY, expiresInSeconds: 120 })).toEqual({ ok: false, code: "KEY_OUTSIDE_WORKSPACE" });
  });
});

/** A fake R2 that serves ranges of a buffer the way the real one does, and counts what it served. */
function fakeR2(object: Buffer | null, mode: "range" | "ignores_range" = "range") {
  const log: Array<{ range: string | null; served: number }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const range = new Headers(init.headers).get("range");
    const match = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
    if (object === null) { log.push({ range, served: 0 }); return new Response("<Error/>", { status: 404 }); }
    if (mode === "ignores_range" || !match) { log.push({ range, served: object.length }); return new Response(new Uint8Array(object), { status: 200 }); }
    const start = Number(match[1]);
    if (start >= object.length) { log.push({ range, served: 0 }); return new Response(null, { status: 416, headers: { "content-range": `bytes */${object.length}` } }); }
    const end = Math.min(Number(match[2]), object.length - 1);
    log.push({ range, served: end - start + 1 });
    return new Response(new Uint8Array(object.subarray(start, end + 1)), { status: 206, headers: { "content-range": `bytes ${start}-${end}/${object.length}` } });
  }) as unknown as typeof fetch;
  return { fetchImpl, log };
}

describe("openWorkspaceSource", () => {
  it("learns the size from the first range and reads only the ranges it is asked for", async () => {
    const pdf = buildPdf({ pages: 20, padding: 200_000 });
    const r2 = fakeR2(pdf);
    const opened = await openWorkspaceSource({ env: ENV, workspaceKey: WS, key: KEY, fetchImpl: r2.fetchImpl });
    if (!opened.ok) throw new Error(opened.code);
    expect(opened.source.size).toBe(pdf.length);
    const probe = await probePdf(opened.source, { upperBoundPages: 80 });
    expect(probe).toMatchObject({ status: "counted", pages: 20 });
    // Every request carried a Range; nothing was served whole beyond the object's own bytes once.
    expect(r2.log.every((entry) => entry.range !== null)).toBe(true);
    // The scan, plus the cross-reference read once more before it (review LI-1 r4: the table is the authority on which objects exist).
    expect(opened.source.stats.bytes).toBeLessThanOrEqual(pdf.length + (pdf.length - pdf.indexOf("\nxref\n")) + 1024 + 4096 + 64 + 256);
  });

  it("refuses a key outside the caller's workspace before any request", async () => {
    const r2 = fakeR2(Buffer.from("x"));
    expect(await openWorkspaceSource({ env: ENV, workspaceKey: WS, key: "staging/pilot-li2/doc-aaaa0001/source", fetchImpl: r2.fetchImpl })).toEqual({ ok: false, code: "KEY_REFUSED" });
    expect(r2.log).toEqual([]);
  });

  it("reports a missing object, an empty one and a failing store", async () => {
    expect(await openWorkspaceSource({ env: ENV, workspaceKey: WS, key: KEY, fetchImpl: fakeR2(null).fetchImpl })).toEqual({ ok: false, code: "SOURCE_NOT_FOUND" });
    const empty = await openWorkspaceSource({ env: ENV, workspaceKey: WS, key: KEY, fetchImpl: fakeR2(Buffer.alloc(0)).fetchImpl });
    expect(empty.ok && empty.source.size).toBe(0);
    const boom = (async () => { throw new Error("socket"); }) as unknown as typeof fetch;
    expect(await openWorkspaceSource({ env: ENV, workspaceKey: WS, key: KEY, fetchImpl: boom })).toEqual({ ok: false, code: "SOURCE_READ_FAILED" });
    const serverError = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    expect(await openWorkspaceSource({ env: ENV, workspaceKey: WS, key: KEY, fetchImpl: serverError })).toEqual({ ok: false, code: "SOURCE_READ_FAILED" });
  });

  it("never reads a response that ignored the range", async () => {
    const opened = await openWorkspaceSource({ env: ENV, workspaceKey: WS, key: KEY, fetchImpl: fakeR2(Buffer.alloc(10_000, 1), "ignores_range").fetchImpl });
    expect(opened).toEqual({ ok: false, code: "SOURCE_READ_FAILED" });
    const half = fakeR2(Buffer.alloc(10_000, 1));
    const ok = await openWorkspaceSource({ env: ENV, workspaceKey: WS, key: KEY, fetchImpl: half.fetchImpl });
    if (!ok.ok) throw new Error("setup");
    const swapped = (async () => new Response(new Uint8Array(10_000), { status: 200 })) as unknown as typeof fetch;
    const bad = await openWorkspaceSource({ env: ENV, workspaceKey: WS, key: KEY, fetchImpl: ((url: string, init: RequestInit) => (new Headers(init.headers).get("range") === "bytes=0-0" ? half.fetchImpl(url, init) : swapped(url, init))) as unknown as typeof fetch });
    if (!bad.ok) throw new Error("setup");
    await expect(bad.source.read(0, 100)).rejects.toMatchObject({ code: "SOURCE_READ_FAILED" });
  });

  it("stops at its byte and request budgets", async () => {
    const object = Buffer.alloc(100_000, 7);
    const bytes = await openWorkspaceSource({ env: ENV, workspaceKey: WS, key: KEY, fetchImpl: fakeR2(object).fetchImpl, budget: { maxBytes: 1000 } });
    if (!bytes.ok) throw new Error("setup");
    await bytes.source.read(0, 600);
    await expect(bytes.source.read(600, 1200)).rejects.toMatchObject({ code: "RANGE_BUDGET_EXCEEDED" });
    const requests = await openWorkspaceSource({ env: ENV, workspaceKey: WS, key: KEY, fetchImpl: fakeR2(object).fetchImpl, budget: { maxRequests: 2 } });
    if (!requests.ok) throw new Error("setup");
    await requests.source.read(0, 10);
    await expect(requests.source.read(10, 20)).rejects.toMatchObject({ code: "RANGE_BUDGET_EXCEEDED" });
  });

  it("makes a probe over a budget-limited reader report read_failed, not a verdict on the file", async () => {
    const pdf = buildPdf({ pages: 3 });
    const opened = await openWorkspaceSource({ env: ENV, workspaceKey: WS, key: KEY, fetchImpl: fakeR2(pdf).fetchImpl, budget: { maxRequests: 2 } });
    if (!opened.ok) throw new Error("setup");
    expect(await probePdf(opened.source, { upperBoundPages: 80 })).toMatchObject({ status: "read_failed" });
  });
});

describe("supabaseRunStore", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://db.example");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "k".repeat(40));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  const row = (patch: Record<string, unknown> = {}) => ({
    run_id: "11111111-1111-4111-8111-111111111111", workspace_key: WS, user_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", state: "quoted", version: 2,
    failure_class: null, failure_code: null, plan_digest: `sha256:${"a".repeat(64)}`, quote_digest: `sha256:${"b".repeat(64)}`, price_fingerprint: "fp",
    plan: { files: [] }, quote: { items: [] }, quote_issued_at_ms: 1000, approved_item_ids: null, approved_maximum_credits: null,
    created_at: "t", updated_at: "t", ...patch,
  });

  it("calls the four functions by name and parses what they return", async () => {
    const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("read_foundation_intake_run") ? row() : { replayed: false, created: true, run: row() }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const store = supabaseRunStore();
    const input = { workspaceKey: WS, runId: "r" };
    expect(await store.read(WS, "r")).toMatchObject({ ok: true, value: { state: "quoted", version: 2 } });
    expect(await store.approve({ ...input, key: "tk", quoteDigest: "d", priceFingerprint: "fp", itemIds: ["a"], maximumCredits: 5, creditsLeft: 9 })).toMatchObject({ ok: true, value: { replayed: false } });
    expect(await store.transition({ ...input, key: "tk", to: "cancelled" })).toMatchObject({ ok: true });
    expect(fetchMock.mock.calls.map((call) => String(call[0]).replace("https://db.example/rest/v1/rpc/", ""))).toEqual([
      "read_foundation_intake_run", "approve_foundation_intake_run", "transition_foundation_intake_run",
    ]);
    const approve = JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body));
    expect(approve).toMatchObject({ p_workspace_key: WS, p_item_ids: ["a"], p_maximum_credits: 5, p_credits_left: 9 });
  });

  it("returns null for a run that is not there and refuses a row that is not the shape written", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 200 })));
    expect(await supabaseRunStore().read(WS, "r")).toEqual({ ok: true, value: null });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ run_id: "x" }), { status: 200 })));
    expect(await supabaseRunStore().read(WS, "r")).toEqual({ ok: false, code: "LARGE_INTAKE_STORE_RESPONSE_INVALID", status: 503 });
    expect(parseRunRecord(row({ state: "mystery" }))).toBeNull();
    expect(parseRunRecord(row({ approved_item_ids: [1] }))).toBeNull();
    expect(parseRunRecord(row({ plan: [] }))).toBeNull();
    expect(parseRunRecord(row())).toMatchObject({ state: "quoted", approvedItemIds: null });
  });

  it.each([
    ["the migration has not been applied", { code: "PGRST202" }, "LARGE_INTAKE_STORE_UNAVAILABLE", 503],
    ["the function is missing", { code: "42883" }, "LARGE_INTAKE_STORE_UNAVAILABLE", 503],
    ["another run's id", { message: "foundation_intake_run_conflict" }, "RUN_CONFLICT", 409],
    ["not found", { message: "foundation_intake_run_not_found" }, "RUN_NOT_FOUND", 404],
    ["an expired quote", { message: "foundation_intake_run_quote_stale" }, "QUOTE_STALE", 409],
    ["credits over the allowance", { message: "foundation_intake_run_allowance_exceeded" }, "NEEDS_ALLOWANCE", 402],
    ["a refused move", { message: "foundation_intake_run_transition_refused" }, "RUN_TRANSITION_REFUSED", 409],
    ["something unexpected", { message: "boom" }, "LARGE_INTAKE_STORE_FAILED", 503],
  ])("maps %s to a named code", async (_name, error, code, status) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(error), { status: 400 })));
    expect(await supabaseRunStore().transition({ workspaceKey: WS, runId: "r", key: "k", to: "cancelled" })).toEqual({ ok: false, code, status });
  });

  it("fails closed when the store is unreachable or not configured, with no in-memory fallback", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    expect(await supabaseRunStore().read(WS, "r")).toEqual({ ok: false, code: "LARGE_INTAKE_STORE_UNAVAILABLE", status: 503 });
    vi.unstubAllEnvs();
    expect(await supabaseRunStore().read(WS, "r")).toEqual({ ok: false, code: "LARGE_INTAKE_STORE_UNAVAILABLE", status: 503 });
  });
});
