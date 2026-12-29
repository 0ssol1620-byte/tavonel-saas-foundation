/*
  Pure helpers for a compile-job discovery tool (`list_compile_jobs`) and for the polling of the compile
  progress view. The list half serves lib/remote-mcp-v2-tools.ts; the polling half is not wired yet. It reads no environment, clock or store, and it imports types
  only, so it can be used on either side of the server boundary.

  It is not an access check. A caller that hands rows to a member must first drop the jobs over sources outside
  that member's scope, as GET /api/compile-jobs/[jobId] does with `memberSourcesRefusal`.
*/
import type { CompileJob, CompileState } from "./compile-job-store";

/* ------------------------------------------------------------------ polling */

/** No next poll: the job is settled, or it is waiting for a person. Equal to the store's lists (pinned by test). */
const NO_POLL_STATES: ReadonlySet<string> = new Set<CompileState>(["ready", "failed", "cancelled", "review_required"]);

/** The interval used while the job's age is under `untilMs`. */
const POLL_STEPS = [
  { untilMs: 10_000, intervalMs: 2_000 },
  { untilMs: 30_000, intervalMs: 4_000 },
  { untilMs: 120_000, intervalMs: 8_000 },
] as const;
export const COMPILE_POLL_SLOWEST_STEP_MS = 15_000;
/** The most that errors stretch an interval. */
export const COMPILE_POLL_ERROR_CEILING_MS = 60_000;
/**
  Calls per workspace per minute the views may use together: 80% of the `get_compile_status` limit
  (REMOTE_MCP_TOOL_LIMITS, 60), which leaves room for the model's own calls and a manual Refresh.
*/
export const COMPILE_POLL_CALLS_PER_MINUTE = 48;
/** A sandboxed view cannot see the others, so an unstated count is taken to be this many. */
export const COMPILE_POLL_ASSUMED_WIDGETS = 4;

export type CompilePollInput = {
  /** Time since polling of this job began. */
  elapsedMs: number;
  state: string;
  consecutiveErrors?: number;
  /** Views polling the same workspace, this one included. */
  activeWidgets?: number;
};

/**
  Milliseconds to wait before the next status read, or null when there should be none.

  The step grows with elapsed time and doubles with each consecutive error. It is never shorter than the share of
  COMPILE_POLL_CALLS_PER_MINUTE one view has among `activeWidgets`, even when that share is longer than the
  ceilings. A server's Retry-After is the caller's to honor: wait the longer of the two.
*/
export function computeAdaptivePollIntervalMs({ elapsedMs, state, consecutiveErrors = 0, activeWidgets }: CompilePollInput): number | null {
  if (NO_POLL_STATES.has(state)) return null;
  // An unreadable age takes the slowest step; a negative one is clock skew and counts as new.
  const step = Number.isFinite(elapsedMs)
    ? POLL_STEPS.find((entry) => elapsedMs < entry.untilMs)?.intervalMs ?? COMPILE_POLL_SLOWEST_STEP_MS
    : COMPILE_POLL_SLOWEST_STEP_MS;
  const errors = Number.isFinite(consecutiveErrors) ? Math.max(0, Math.floor(consecutiveErrors)) : 0;
  const backedOff = errors === 0 ? step : Math.min(COMPILE_POLL_ERROR_CEILING_MS, step * 2 ** errors);
  const widgets = activeWidgets !== undefined && Number.isFinite(activeWidgets)
    ? Math.max(1, Math.ceil(activeWidgets))
    : COMPILE_POLL_ASSUMED_WIDGETS;
  // Whole calls per view: an averaged share would let 7 views fit 49 calls into one limiter window.
  const share = Math.floor(COMPILE_POLL_CALLS_PER_MINUTE / widgets);
  const floorMs = share > 0 ? Math.ceil(60_000 / share) : Math.ceil((widgets * 60_000) / COMPILE_POLL_CALLS_PER_MINUTE);
  return Math.max(backedOff, floorMs);
}

/* ------------------------------------------------------------------ listing */

export type CompileJobRow = Pick<CompileJob,
  "jobId" | "state" | "documentsReady" | "documentsTotal" | "blocked" | "collectionId" | "createdAt" | "updatedAt"
> & {
  /** The job store records no index state. Set it only from something that was actually read. */
  indexState?: string | null;
};

export type CompileJobSummary = {
  job_id: string;
  state: string;
  documents_ready: number | null;
  documents_total: number | null;
  blocked_count: number | null;
  collection_id: string | null;
  updated_at: string;
  index_state: string;
};

// The same shapes remote-mcp-stage3 accepts for a job id and a state.
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOKEN = /^[a-z_]{1,32}$/;
const TEXT_MAX = 128;

const count = (value: unknown): number | null => (Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null);

/**
  The fields of one job that may leave: no document id, member id, workspace key or blocker detail.
  A value that was not recorded is null, never zero. A row without a usable id, state or update time is null.
*/
export function formatCompileJobSummary(row: CompileJobRow): CompileJobSummary | null {
  const { jobId, state, updatedAt, collectionId, indexState } = row;
  if (typeof jobId !== "string" || !JOB_ID.test(jobId) || typeof state !== "string" || !TOKEN.test(state)
    || typeof updatedAt !== "string" || updatedAt.length > TEXT_MAX || !Number.isFinite(Date.parse(updatedAt))) {
    return null;
  }
  return {
    job_id: jobId,
    state,
    documents_ready: count(row.documentsReady),
    documents_total: count(row.documentsTotal),
    blocked_count: Array.isArray(row.blocked) ? row.blocked.length : null,
    collection_id: typeof collectionId === "string" && collectionId.length <= TEXT_MAX ? collectionId : null,
    updated_at: updatedAt,
    index_state: typeof indexState === "string" && TOKEN.test(indexState) ? indexState : "not_reported",
  };
}

export const COMPILE_JOB_LIST_DEFAULT = 10;
export const COMPILE_JOB_LIST_MAX = 50;

const time = (value: string): number => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : -Infinity;
};
const compare = <T,>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);

/**
  Newest created first, as `listWorkspaceCompileJobs` orders them; ties by latest update, then job id. Returns a
  new array. It only sees the rows it is given: filtering a page the store already cut can miss older matches.
*/
export function sortAndFilterCompileJobs<Row extends Pick<CompileJobRow, "jobId" | "state" | "createdAt" | "updatedAt">>(
  rows: readonly Row[],
  { state, limit }: { state?: CompileState; limit?: number } = {},
): Row[] {
  const size = limit !== undefined && Number.isFinite(limit)
    ? Math.min(COMPILE_JOB_LIST_MAX, Math.max(1, Math.floor(limit)))
    : COMPILE_JOB_LIST_DEFAULT;
  return rows
    .filter((row) => state === undefined || row.state === state)
    .sort((a, b) => compare(time(b.createdAt), time(a.createdAt))
      || compare(time(b.updatedAt), time(a.updatedAt))
      || compare(a.jobId, b.jobId))
    .slice(0, size);
}
