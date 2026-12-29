import { describe, expect, it } from "vitest";
import { COMPILE_STATES, SCHEDULER_EXCLUDED_STATES } from "./compile-job-store";
import { REMOTE_MCP_LIMIT_WINDOW_SECONDS, REMOTE_MCP_TOOL_LIMITS } from "./remote-mcp-limits";
import {
  COMPILE_JOB_LIST_DEFAULT,
  COMPILE_JOB_LIST_MAX,
  COMPILE_POLL_ASSUMED_WIDGETS,
  COMPILE_POLL_CALLS_PER_MINUTE,
  COMPILE_POLL_ERROR_CEILING_MS,
  computeAdaptivePollIntervalMs,
  formatCompileJobSummary,
  sortAndFilterCompileJobs,
  type CompileJobRow,
  type CompilePollInput,
} from "./v2-compile-jobs-ux";

const poll = (extra: Partial<CompilePollInput> = {}) =>
  computeAdaptivePollIntervalMs({ elapsedMs: 0, state: "reading", activeWidgets: 1, ...extra });

/** Calls `widgets` views make, started together, in each full minute of `minutes`. */
function callsPerMinute(widgets: number, minutes: number): number[] {
  const calls = Array<number>(minutes).fill(0);
  for (let at = 0; at < minutes * 60_000; at += computeAdaptivePollIntervalMs({ elapsedMs: at, state: "reading", activeWidgets: widgets })!) {
    calls[Math.floor(at / 60_000)] += widgets;
  }
  return calls;
}

describe("computeAdaptivePollIntervalMs", () => {
  it.each([
    [0, 2_000], [9_999, 2_000], [10_000, 4_000], [29_999, 4_000],
    [30_000, 8_000], [119_999, 8_000], [120_000, 15_000], [86_400_000, 15_000],
  ])("waits, at %i ms, %i ms", (elapsedMs, interval) => {
    expect(poll({ elapsedMs })).toBe(interval);
  });

  it("stops exactly where the store says no worker will move the job", () => {
    for (const state of COMPILE_STATES) {
      const stops = SCHEDULER_EXCLUDED_STATES.includes(state);
      expect(poll({ state, consecutiveErrors: 3, activeWidgets: 100 }) === null, state).toBe(stops);
    }
  });

  it("keeps polling a state it does not know", () => {
    expect(poll({ state: "indexing" })).toBe(2_000);
  });

  it("doubles with each consecutive error, up to a ceiling", () => {
    expect([1, 2, 3].map((consecutiveErrors) => poll({ consecutiveErrors }))).toEqual([4_000, 8_000, 16_000]);
    expect(poll({ consecutiveErrors: 5_000 })).toBe(COMPILE_POLL_ERROR_CEILING_MS);
  });

  it("assumes four views when the count is not stated", () => {
    expect(COMPILE_POLL_ASSUMED_WIDGETS).toBe(4);
    for (const activeWidgets of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(poll({ activeWidgets })).toBe(5_000);
    }
  });

  it("never divides the budget among fewer than one view", () => {
    for (const activeWidgets of [0, -3, 0.2]) expect(poll({ activeWidgets })).toBe(2_000);
  });

  it("keeps the budget ahead of both ceilings when there are many views", () => {
    expect(poll({ elapsedMs: 600_000, activeWidgets: 40 })).toBe(60_000);
    expect(poll({ consecutiveErrors: 9, activeWidgets: 60 })).toBe(75_000);
  });

  it("stays under the get_compile_status limit for any number of views", () => {
    const limit = REMOTE_MCP_TOOL_LIMITS.get_compile_status;
    expect(REMOTE_MCP_LIMIT_WINDOW_SECONDS).toBe(60);
    expect(COMPILE_POLL_CALLS_PER_MINUTE).toBeLessThan(limit);
    for (let widgets = 1; widgets <= COMPILE_POLL_CALLS_PER_MINUTE; widgets += 1) {
      expect(Math.max(...callsPerMinute(widgets, 10)), `${widgets} views`).toBeLessThanOrEqual(COMPILE_POLL_CALLS_PER_MINUTE);
    }
  });

  it("reads an unusable age as old and a negative one as new", () => {
    expect(poll({ elapsedMs: Number.NaN })).toBe(15_000);
    expect(poll({ elapsedMs: -5_000 })).toBe(2_000);
    expect(poll({ consecutiveErrors: Number.NaN })).toBe(2_000);
    expect(poll({ consecutiveErrors: -2 })).toBe(2_000);
  });
});

const row = (extra: Partial<CompileJobRow> = {}): CompileJobRow => ({
  jobId: "job-1", state: "reading", documentsReady: 1, documentsTotal: 2, blocked: [], collectionId: "col-1",
  createdAt: "2026-07-01T00:00:00.000Z", updatedAt: "2026-07-01T00:01:00.000Z", ...extra,
});

describe("formatCompileJobSummary", () => {
  it("lets out only the summary fields", () => {
    const stored = {
      ...row({ blocked: [{ documentId: "doc-secret", kind: "security", reason: "ENCRYPTED_ARCHIVE" }] }),
      workspaceKey: "workspace-secret", createdByUserId: "user-secret", documentIds: ["doc-secret"], errorCode: "OCR_FAILED",
    };
    const summary = formatCompileJobSummary(stored);
    expect(summary).toEqual({
      job_id: "job-1", state: "reading", documents_ready: 1, documents_total: 2, blocked_count: 1,
      collection_id: "col-1", updated_at: "2026-07-01T00:01:00.000Z", index_state: "not_reported",
    });
    expect(JSON.stringify(summary)).not.toMatch(/secret|percent|%/);
  });

  it("reports an index state only when one was read", () => {
    expect(formatCompileJobSummary(row({ indexState: "ready" }))!.index_state).toBe("ready");
    for (const indexState of [null, "", "50%", "x".repeat(33)]) {
      expect(formatCompileJobSummary(row({ indexState }))!.index_state).toBe("not_reported");
    }
  });

  it("says null, not zero, for what was not recorded", () => {
    const summary = formatCompileJobSummary(row({
      documentsReady: -1, documentsTotal: Number.NaN, blocked: undefined as never, collectionId: null,
    }));
    expect(summary).toMatchObject({ documents_ready: null, documents_total: null, blocked_count: null, collection_id: null });
    expect(formatCompileJobSummary(row({ collectionId: "c".repeat(129) }))!.collection_id).toBeNull();
  });

  it.each<[string, Partial<CompileJobRow>]>([
    ["an id with a space", { jobId: "job 1" }],
    ["an overlong id", { jobId: "j".repeat(129) }],
    ["a state that is not a token", { state: "Reading now" as never }],
    ["no update time", { updatedAt: "" }],
  ])("drops a row with %s", (_name, extra) => {
    expect(formatCompileJobSummary(row(extra))).toBeNull();
  });
});

describe("sortAndFilterCompileJobs", () => {
  const at = (minute: number) => `2026-07-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
  const rows = [
    row({ jobId: "old", state: "ready", createdAt: at(1), updatedAt: at(50) }),
    row({ jobId: "tie-b", createdAt: at(5), updatedAt: at(6) }),
    row({ jobId: "undated", createdAt: "" }),
    row({ jobId: "tie-a", createdAt: at(5), updatedAt: at(6) }),
    row({ jobId: "new", state: "ready", createdAt: at(9), updatedAt: at(9) }),
    row({ jobId: "tie-touched", createdAt: at(5), updatedAt: at(7) }),
  ];
  const ids = (list: readonly CompileJobRow[]) => list.map((entry) => entry.jobId);

  it("orders newest created first, the same way for any input order, without touching the input", () => {
    const before = ids(rows);
    const expected = ["new", "tie-touched", "tie-a", "tie-b", "old", "undated"];
    expect(ids(sortAndFilterCompileJobs(rows))).toEqual(expected);
    expect(ids(sortAndFilterCompileJobs([...rows].reverse()))).toEqual(expected);
    expect(ids(rows)).toEqual(before);
  });

  it("filters by state before it cuts to the limit", () => {
    expect(ids(sortAndFilterCompileJobs(rows, { state: "ready", limit: 2 }))).toEqual(["new", "old"]);
    expect(sortAndFilterCompileJobs(rows, { state: "failed" })).toEqual([]);
  });

  it("bounds the limit", () => {
    const many = Array.from({ length: 80 }, (_, index) => row({ jobId: `job-${index}` }));
    expect(sortAndFilterCompileJobs(many)).toHaveLength(COMPILE_JOB_LIST_DEFAULT);
    expect(sortAndFilterCompileJobs(many, { limit: Number.NaN })).toHaveLength(COMPILE_JOB_LIST_DEFAULT);
    expect(sortAndFilterCompileJobs(many, { limit: 0 })).toHaveLength(1);
    expect(sortAndFilterCompileJobs(many, { limit: 1_000 })).toHaveLength(COMPILE_JOB_LIST_MAX);
  });
});
