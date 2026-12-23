import type { CompileBlocker, CompileState } from "./compile-job-store";
import { compileRetryOffer, type CompileRetryOffer } from "./compile-job-retry";
import { publishSourceStages } from "./compile-source-stages";

/*
  Watching a durable compile from the browser.

  This is a hand-rolled event-stream reader rather than `EventSource`, for one reason:
  `EventSource` cannot send an Authorization header, and the workspace authenticates with a
  Supabase bearer token. Doing it over `fetch` costs a parser and buys back the two things
  that actually matter here -- the token, and explicit control of the resume cursor.

  Nothing in this file is load-bearing for correctness. The compile runs on the server whether
  or not anyone is reading; if every line here failed the job would still finish, and a
  reader that reconnects an hour later still gets the whole history. That is the property the
  old design lacked, where closing the tab abandoned the run.
*/

export type CompileJobFrame = {
  sequence: number;
  eventType: string;
  state: CompileState;
  documentsTotal: number;
  documentsReady: number;
  errorCode: string | null;
  blocked: CompileBlocker[];
  collectionId: string | null;
  /** The size refusal a JSON_TOO_LARGE / CORE_OUTPUT_TOO_LARGE event carried; numbers and package paths only. */
  sizeLimit: CompileSizeLimit | null;
};

export type CompileSizeLimit = {
  /** Which object the refusal named (`core-package` vs `core-candidate` included), or null. */
  object: string | null;
  bytes: number | null;
  bound: number | null;
  largestPackageFiles: Array<{ path: string; sizeBytes: number }>;
  /** `validationCounts` from a candidate refusal, or Core's own `counts`. */
  counts: Record<string, number>;
};

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** The only object names a size refusal may carry to the panel; anything else is dropped. */
const SIZE_LIMIT_OBJECTS = new Set([
  "ocr.json", "ocr-review.json", "candidate-world.json", "compile-input",
  "core-request", "core-response", "core-output", "core-package", "core-candidate",
]);

/** Only what the panel may show: numbers, and at most five package paths. Anything else is dropped. */
export function sizeLimitFromDetail(value: unknown): CompileSizeLimit | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const files = Array.isArray(raw.largestPackageFiles) ? raw.largestPackageFiles : [];
  const source = raw.validationCounts ?? raw.counts;
  const counts = source && typeof source === "object"
    ? Object.fromEntries(Object.entries(source).filter((entry): entry is [string, number] => count(entry[1])).slice(0, 16))
    : {};
  const parsed: CompileSizeLimit = {
    object: typeof raw.object === "string" && SIZE_LIMIT_OBJECTS.has(raw.object) ? raw.object : null,
    bytes: count(raw.bytes) ? raw.bytes : null,
    bound: count(raw.bound) ? raw.bound : null,
    largestPackageFiles: files.flatMap((file) => {
      const entry = file as { path?: unknown; sizeBytes?: unknown } | null;
      return typeof entry?.path === "string" && count(entry.sizeBytes) ? [{ path: entry.path.slice(0, 256), sizeBytes: entry.sizeBytes }] : [];
    }).slice(0, 5),
    counts,
  };
  const empty = parsed.bytes === null && parsed.bound === null && parsed.largestPackageFiles.length === 0
    && Object.keys(counts).length === 0;
  return empty ? null : parsed;
}

export type SseFrame = { id: number | null; event: string; data: string };

/**
 * Split a stream buffer into complete frames, returning the unconsumed tail.
 *
 * Frames are separated by a blank line; anything after the last one is a partial frame and
 * has to survive until the next chunk arrives. Getting that wrong is the classic bug in a
 * hand-written SSE reader -- a frame split across a TCP boundary is silently dropped, which
 * shows up as a compile that "sometimes" misses its completion event.
 */
export function drainSseFrames(buffer: string): { frames: SseFrame[]; rest: string } {
  const frames: SseFrame[] = [];
  let rest = buffer.replace(/\r\n/g, "\n");
  for (;;) {
    const boundary = rest.indexOf("\n\n");
    if (boundary === -1) break;
    const block = rest.slice(0, boundary);
    rest = rest.slice(boundary + 2);
    let id: number | null = null;
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      // A line starting with ':' is a comment -- the keepalive ping. It carries no id and must
      // not disturb the cursor, or a reconnect would replay from the wrong place.
      if (line.startsWith(":") || line.length === 0) continue;
      const separator = line.indexOf(":");
      const field = separator === -1 ? line : line.slice(0, separator);
      const value = separator === -1 ? "" : line.slice(separator + 1).replace(/^ /, "");
      if (field === "id") {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) id = parsed;
      } else if (field === "event") {
        event = value;
      } else if (field === "data") {
        data.push(value);
      }
    }
    if (data.length > 0 || event !== "message") frames.push({ id, event, data: data.join("\n") });
  }
  return { frames, rest };
}

export function frameFromEvent(raw: unknown): CompileJobFrame | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.sequence !== "number" || typeof row.state !== "string") return null;
  const detail = (row.detail && typeof row.detail === "object" ? row.detail : {}) as Record<string, unknown>;
  return {
    sequence: row.sequence,
    eventType: typeof row.eventType === "string" ? row.eventType : "state_changed",
    state: row.state as CompileState,
    documentsTotal: Number(row.documentsTotal ?? 0),
    documentsReady: Number(row.documentsReady ?? 0),
    errorCode: typeof row.errorCode === "string" ? row.errorCode : null,
    blocked: Array.isArray(detail.blocked) ? (detail.blocked as CompileBlocker[]) : [],
    collectionId: typeof detail.collectionId === "string" ? detail.collectionId : null,
    sizeLimit: sizeLimitFromDetail(detail.sizeLimit),
  };
}

/*
 * Where the observer stops.
 *
 * Three of these are terminal. `review_required` is not -- the job is waiting for a person
 * to look at a package -- but nothing further will happen on its own, so a reader that kept
 * reconnecting would hold a connection open for hours to watch nothing change.
 */
const RESTING: readonly string[] = ["ready", "failed", "cancelled", "review_required"];
const TERMINAL: readonly string[] = ["ready", "failed", "cancelled"];

/** Reached, and nothing moves it again. `review_required` is resting but not terminal: a person still decides. */
export function isCompileJobTerminal(state: string): boolean {
  return TERMINAL.includes(state);
}

/** Nothing further happens to this job on its own, so nothing on screen may call it compiling. */
export function isCompileJobResting(state: CompileState): boolean {
  return RESTING.includes(state);
}

/*
  D0 2026-11-09 R2: a job settled review_required and the Activity line still read "Compiling 1
  source". That line is written once when a compile starts and was replaced only when a World
  loaded, so a stop with no World, or a slow load, left it claiming work that had ended. Every
  follow of a job settles through `observeCompileJob`, and the workspace says this when it does.
*/
const RESTING_NOTICE: Partial<Record<CompileState, string>> = {
  ready: "Compilation finished.",
  review_required: "A review package is ready for a person to inspect. Nothing is active yet.",
  failed: "This compile stopped. The compile panel says why.",
  cancelled: "Compile cancelled.",
};

/** The Activity line for a job that has come to rest, or null while it is still running. */
export function compileJobRestingNotice(state: CompileState): string | null {
  return RESTING_NOTICE[state] ?? null;
}

export type ObserveOptions = {
  jobId: string;
  /** Read afresh each attempt: a stream that lives across a token refresh must not pin one. */
  authToken: () => Promise<string | null>;
  onFrame: (frame: CompileJobFrame) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Overridable so a test does not spend real seconds on the backoff. */
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Follow one job to its end, reconnecting as often as it takes.
 *
 * The server closes the stream at its own wall clock rather than holding it open forever, so
 * a reconnect is the normal case and not an error path -- it happens roughly once a minute
 * during a long compile, which means the resume is exercised continuously instead of only
 * during the outage it was written for.
 */
export async function observeCompileJob(options: ObserveOptions): Promise<CompileState | null> {
  const doFetch = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let cursor = 0;
  let settled: CompileState | null = null;
  let failures = 0;

  while (!settled && !options.signal?.aborted) {
    const token = await options.authToken();
    if (!token) return null;
    try {
      const response = await doFetch(`/api/compile-jobs/${options.jobId}/events?after=${cursor}`, {
        headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
        signal: options.signal,
        cache: "no-store",
      });
      if (!response.ok || !response.body) {
        // 4xx is terminal for this observer: the job is gone or not ours, and retrying an
        // authorization failure in a loop helps nobody.
        if (response.status >= 400 && response.status < 500) return null;
        throw new Error(String(response.status));
      }
      failures = 0;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const drained = drainSseFrames(buffer);
        buffer = drained.rest;
        for (const raw of drained.frames) {
          if (raw.id !== null) cursor = Math.max(cursor, raw.id);
          if (raw.event === "done" || raw.event === "idle" || raw.event === "error") continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw.data);
          } catch {
            continue;
          }
          if (raw.event === "sources") { publishSourceStages(options.jobId, parsed); continue; }
          const frame = frameFromEvent(parsed);
          if (!frame) continue;
          // Terminal is sticky: a row after it (cjob-157f2f23 seq 159, `structuring` after
          // `failed`) must not repaint a settled job as still working.
          if (settled && TERMINAL.includes(settled)) continue;
          options.onFrame(frame);
          if (RESTING.includes(frame.state)) settled = frame.state;
        }
      }
    } catch {
      if (options.signal?.aborted) break;
      failures += 1;
      // Bounded backoff. A server that is down does not get hammered, and a customer watching
      // a live compile does not wait a minute for the connection to come back.
      await sleep(Math.min(1_000 * 2 ** Math.min(failures, 4), 15_000));
      continue;
    }
    if (!settled && !options.signal?.aborted) await sleep(300);
  }
  return settled;
}

const RECENT_FAILURE_MS = 24 * 60 * 60 * 1000;

/**
 * The job the workspace opens on load when the URL names none (an explicit `?job=` always wins).
 * `jobs` is `GET /api/compile-jobs`: newest first. The newest job is shown when it is still running
 * or failed within the last 24 h, so a compile that just failed shows its failure rather than an
 * older, stuck one (D0 2026-11-09, cjob-749b behind cjob-130f). Otherwise the first unfinished job.
 */
export function pickResumableCompileJob<T extends { state: CompileState; settledAt?: string | null }>(
  jobs: readonly T[], now: number,
): T | undefined {
  const newest = jobs[0];
  const settled = Date.parse(newest?.settledAt ?? "");
  // No lower bound: a browser clock behind the server must not hide a failure that just happened.
  if (newest?.state === "failed" && now - settled <= RECENT_FAILURE_MS) return newest;
  return jobs.find((job) => !isCompileJobTerminal(job.state));
}

/** A pending review package the start-up pick did not open, with the one link that reaches it. */
export type EarlierReviewPackage = { jobId: string; collectionId: string | null; href: string; settledAt: string | null };

/**
 * Every pending `review_required` package except the one the start-up pick opened, newest first (the
 * order of `GET /api/compile-jobs`), from the same list (no request). Nothing is suppressed because a
 * newer compile exists (founder decision 2026-11-26, row 2): Home collapses these behind a count. A job in
 * the opened job's corpus is reachable through that corpus and is not listed. The link is the collection
 * (its candidate and review) when the job produced one, else the job itself. Only a future validated
 * "Superseded" state may leave a package out; none exists yet.
 */
export function earlierReviewPackages(
  jobs: readonly { jobId: string; state: CompileState; collectionId?: string | null; corpusId?: string | null; settledAt?: string | null }[],
  opened: { jobId: string; corpusId?: string | null } | undefined,
): EarlierReviewPackage[] {
  return jobs
    .filter((job) => job.state === "review_required" && job.jobId !== opened?.jobId
      && !(opened?.corpusId && job.corpusId === opened.corpusId))
    .map((job) => ({
      jobId: job.jobId,
      collectionId: job.collectionId ?? null,
      settledAt: job.settledAt ?? null,
      href: job.collectionId ? `/workspace?collection=${encodeURIComponent(job.collectionId)}` : `/workspace?job=${encodeURIComponent(job.jobId)}`,
    }));
}

/**
 * When the opened job is a `review_required` package and a newer compile exists, the time that package
 * settled (`null` if unrecorded), so Home can say how old it is; `undefined` when it is the newest
 * job or not a review package. Read from the same list; nothing is fetched.
 */
export function olderReviewOpened(
  jobs: readonly { jobId: string; settledAt?: string | null }[],
  opened: { jobId: string; state: CompileState } | undefined,
): { settledAt: string | null } | undefined {
  if (!opened || opened.state !== "review_required" || jobs[0]?.jobId === opened.jobId) return undefined;
  return { settledAt: jobs.find((job) => job.jobId === opened.jobId)?.settledAt ?? null };
}

/**
 * Whether a failed job can be retried. Read from the job row, because event frames carry neither the
 * corpus nor the compilation mode. Null when there is nothing to offer or the row could not be read.
 */
export async function readCompileRetryOffer(jobId: string, token: string, fetchImpl: typeof fetch = fetch): Promise<CompileRetryOffer | null> {
  try {
    const response = await fetchImpl(`/api/compile-jobs/${jobId}`, { headers: { authorization: `Bearer ${token}` }, cache: "no-store" });
    if (!response.ok) return null;
    const body = await response.json() as { job?: Parameters<typeof compileRetryOffer>[0] };
    return body.job ? compileRetryOffer(body.job) : null;
  } catch {
    return null;
  }
}

export type CompileRetryResult =
  | { ok: true; job: { jobId: string; state: CompileState } | null; sources: number }
  /* `status` 0: the request or its reply was lost, so a rerun may or may not exist. */
  | { ok: false; status: number; code: string | null };

/** Ask for a rerun of a failed job. Asking twice for the same job returns the same rerun. */
export async function requestCompileRetry(jobId: string, token: string, fetchImpl: typeof fetch = fetch): Promise<CompileRetryResult> {
  try {
    const response = await fetchImpl(`/api/compile-jobs/${jobId}/retry`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    const body = await response.json() as { code?: string; documentIds?: string[]; job?: { jobId: string; state: CompileState } | null };
    if (!response.ok) return { ok: false, status: response.status, code: body.code ?? null };
    return { ok: true, job: body.job ?? null, sources: body.documentIds?.length ?? 0 };
  } catch {
    return { ok: false, status: 0, code: null };
  }
}
