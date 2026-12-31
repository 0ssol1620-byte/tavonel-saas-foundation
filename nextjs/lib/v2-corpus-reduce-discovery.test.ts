import { describe, expect, it, vi } from "vitest";
import {
  DISCOVERY_PAGE, MAX_ENROLLMENTS_PER_TICK, MAX_RESYNCS_PER_TICK, listCorpusAutoSyncCandidates,
} from "./v2-corpus-reduce-discovery";

const env = { TAVONEL_CORPUS_REDUCE: "true" };
const corpus = (index: number) => ({ workspace_key: "pilot-abc", corpus_id: `corpus-${String(index).padStart(32, "0")}` });
const many = Array.from({ length: 200 }, (_, index) => corpus(index));

/** PostgREST that would return far more than a page if a caller did not bound it itself. */
function database(rows: { jobs?: object[]; plans?: object[]; settled?: object[]; invalidated?: object[] }) {
  return vi.fn(async (path: string) => {
    const url = new URL(path, "https://db.test");
    const status = url.searchParams.get("status");
    const answer = url.pathname.endsWith("foundation_compile_jobs") ? rows.jobs
      : status === "in.(invalidated)" ? rows.invalidated
        : status ? rows.settled : rows.plans;
    return new Response(JSON.stringify(answer ?? []));
  });
}

describe("corpus_reduce auto-sync discovery", () => {
  it("reads nothing while the flag is off", async () => {
    const request = database({ jobs: many });
    expect(await listCorpusAutoSyncCandidates({ env: {}, request })).toEqual({ ok: false, code: "V2_STORE_DISABLED" });
    expect(request).not.toHaveBeenCalled();
  });

  it("names a corpus compile that has no plan row, and not one that has", async () => {
    const request = database({ jobs: [corpus(1), corpus(2)], plans: [corpus(1)] });
    expect(await listCorpusAutoSyncCandidates({ env, request }))
      .toEqual({ ok: true, value: [{ workspaceKey: "pilot-abc", corpusId: corpus(2).corpus_id, reason: "enroll" }] });
  });

  it("does not enroll a planned corpus again on any later tick", async () => {
    for (let minute = 0; minute < 5; minute += 1) {
      const request = database({ jobs: [corpus(1)], plans: [corpus(1)] });
      expect(await listCorpusAutoSyncCandidates({ env, request, now: minute * 60_000 })).toEqual({ ok: true, value: [] });
    }
  });

  it("sees every plan row when the two pages name more corpora than one page holds", async () => {
    const newest = many.slice(0, DISCOVERY_PAGE);
    const rotating = many.slice(DISCOVERY_PAGE, DISCOVERY_PAGE * 2);
    const request = vi.fn(async (path: string) => {
      const url = new URL(path, "https://db.test");
      const rows = url.searchParams.has("status") ? []
        : url.pathname.endsWith("v2_corpus_reduce_plans") ? [...newest, ...rotating]
          : url.searchParams.get("order")!.startsWith("created_at") ? newest : rotating;
      return new Response(JSON.stringify(rows));
    });
    expect(await listCorpusAutoSyncCandidates({ env, request })).toEqual({ ok: true, value: [] });
  });

  it("asks for one page at a time and takes only the allowance", async () => {
    const request = database({ jobs: many, settled: many, invalidated: many });
    const result = await listCorpusAutoSyncCandidates({ env, request });
    if (!result.ok) throw new Error(result.code);
    expect(result.value.filter((c) => c.reason === "enroll")).toHaveLength(MAX_ENROLLMENTS_PER_TICK);
    expect(result.value.filter((c) => c.reason === "resync")).toHaveLength(MAX_RESYNCS_PER_TICK);
    expect(request.mock.calls.length).toBeLessThanOrEqual(7);
    for (const [path] of request.mock.calls) {
      const query = new URL(path, "https://db.test").searchParams;
      expect(Number(query.get("limit"))).toBeLessThanOrEqual(DISCOVERY_PAGE * 2);
      expect(query.has("offset")).toBe(false);
    }
  });

  it("moves its window and its choice with the clock", async () => {
    const seen = new Set<string>();
    const pivots = new Set<string>();
    for (let minute = 0; minute < 40; minute += 1) {
      const request = database({ jobs: many.slice(0, 10) });
      const result = await listCorpusAutoSyncCandidates({ env, request, now: minute * 60_000 });
      if (result.ok) for (const found of result.value) seen.add(found.corpusId);
      for (const [path] of request.mock.calls) {
        const from = new URL(path, "https://db.test").searchParams.get("corpus_id");
        if (from?.startsWith("gte.")) pivots.add(from);
      }
    }
    expect(seen.size).toBe(10);
    expect(pivots.size).toBeGreaterThan(30);
  });

  it("offers failed and invalidated rows for resync, invalidated first", async () => {
    const request = database({ settled: [corpus(1)], invalidated: [corpus(2)] });
    expect(await listCorpusAutoSyncCandidates({ env, request })).toMatchObject({
      ok: true,
      value: [{ corpusId: corpus(2).corpus_id, reason: "resync" }, { corpusId: corpus(1).corpus_id, reason: "resync" }],
    });
    const statuses = request.mock.calls.map(([path]) => new URL(path, "https://db.test").searchParams.get("status"));
    expect(statuses).toContain("in.(ready,failed,review_blocked)");
    expect(statuses).toContain("in.(invalidated)");
  });

  it("refuses the whole answer when a read fails", async () => {
    for (const broken of [new Response("no", { status: 500 }), new Response("{}"), new Response("not json")]) {
      const request = vi.fn(async () => broken.clone());
      expect(await listCorpusAutoSyncCandidates({ env, request })).toEqual({ ok: false, code: "V2_STORE_FAILED" });
    }
  });
});
