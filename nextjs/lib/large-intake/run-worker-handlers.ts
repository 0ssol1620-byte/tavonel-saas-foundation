import {
  advanceRun, pauseRun, readProgress, resumeRun, runWorkerEnabled,
  type BatchExecutor, type Failure, type RunProgressView, type TurnOutcome, type WorkerDeps, type WorkerStore,
} from "./run-worker";
import { getRun, type Deps, type Principal } from "./service";
import type { RunStatusView } from "./run-state";

/*
  WO-LI-6: the HTTP side of the worker, kept out of handlers.ts so LI-1's handlers change by a few lines.

    POST /api/intake/runs/{id}   { action: "pause" | "resume", requestId? }   the owner's controls
    POST /api/intake/runs/{id}   { action: "advance" }                          one worker turn, for the owner who is watching
    GET  /api/intake/runs/{id}                                                  gains a `progress` block

  All of it answers 404 LARGE_INTAKE_DISABLED unless TAVONEL_LARGE_INTAKE_RUN_WORKER is exactly "true" (and the
  LI-1 plan switch, which gates the routes themselves, is on). With the worker switch off GET answers what LI-1
  answered, with no `progress` member. "advance" is the interim trigger: the cron or queue that would call
  `advanceRun` on a schedule is not part of this work order (it is a vercel.json / queue change, owned elsewhere).
*/

export type WorkerRouteDeps = {
  store: WorkerStore;
  /** Null until a processor binding exists: a turn then answers 503 EXECUTOR_UNAVAILABLE and changes nothing. */
  executor: BatchExecutor | null;
  readCredits: WorkerDeps["readCredits"];
  holder: string;
};

type RouteDepsWithWorker = Deps & { worker?: WorkerRouteDeps };

export type ControlRequest = { action: "pause" | "resume"; requestId: string | null } | { action: "advance" } | { action: "invalid" };

const REQUEST_ID = /^[A-Za-z0-9_-]{8,80}$/;

/** Null when the body is not one of the worker's actions (LI-1's parser then reads it). */
export function parseControlRequest(body: unknown): ControlRequest | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (record.action === "advance") return { action: "advance" };
  if (record.action !== "pause" && record.action !== "resume") return null;
  if (record.requestId === undefined) return { action: record.action, requestId: null };
  return typeof record.requestId === "string" && REQUEST_ID.test(record.requestId) ? { action: record.action, requestId: record.requestId } : { action: "invalid" };
}

export type ControlResponse = { status: number; body: Record<string, unknown>; retryAfterSeconds?: number };

const failure = (value: Failure | { code: string; status: number; detail?: Record<string, unknown> }): ControlResponse => ({
  status: value.status, body: { code: value.code, ...(value.detail ?? {}) },
});

const workerOf = (deps: RouteDepsWithWorker) => (runWorkerEnabled() && deps.worker ? deps.worker : null);

const workerDeps = (deps: RouteDepsWithWorker, worker: WorkerRouteDeps): WorkerDeps => ({
  runs: deps.store, store: worker.store, executor: worker.executor, readCredits: worker.readCredits, pricingFingerprint: deps.pricingFingerprint, holder: worker.holder,
});

const turnBody = (turn: TurnOutcome): ControlResponse =>
  turn.kind === "blocked" ? { status: 503, body: { code: turn.code } }
  : turn.kind === "error" ? { status: turn.status, body: { code: turn.code } }
  : { status: 200, body: { code: "LARGE_INTAKE_TURN", turn } };

/** GET: the progress block, or null when the worker switch is off (the response is then LI-1's, unchanged). */
export async function progressFor(principal: Principal, runId: string, deps: RouteDepsWithWorker): Promise<{ ok: true; progress: RunProgressView | null } | Failure> {
  const worker = workerOf(deps);
  if (!worker) return { ok: true, progress: null };
  const read = await readProgress(principal.workspaceKey, runId, workerDeps(deps, worker));
  return read.ok ? { ok: true, progress: read.progress } : read;
}

/** POST pause / resume / advance. The caller has authenticated; this checks the worker switch and who may see the run. */
export async function handleControl(principal: Principal, runId: string, request: ControlRequest, deps: RouteDepsWithWorker): Promise<ControlResponse> {
  const worker = workerOf(deps);
  if (!worker) return { status: 404, body: { code: "LARGE_INTAKE_DISABLED" } };
  if (request.action === "invalid") return { status: 400, body: { code: "LARGE_INTAKE_REQUEST_INVALID" } };
  const visible = await getRun(principal, runId, deps);
  if (!visible.ok) return failure(visible);
  const wd = workerDeps(deps, worker);
  if (request.action === "advance") {
    const turn = await advanceRun(principal.workspaceKey, runId, wd);
    const after = await getRun(principal, runId, deps);
    const response = turnBody(turn);
    return after.ok ? { ...response, body: { ...response.body, run: after.view } } : response;
  }
  const done = request.action === "pause"
    ? await pauseRun(principal.workspaceKey, runId, request.requestId, wd)
    : await resumeRun(principal.workspaceKey, runId, request.requestId, wd);
  if (!done.ok) return failure(done);
  return { status: 200, body: { code: "LARGE_INTAKE_RUN", replayed: done.replayed, run: visible.view as RunStatusView, progress: done.progress } };
}

/** After a cancel: close any batch the run left open from what the executor knows. Best effort; the next turn does it again. */
export async function afterCancel(principal: Principal, runId: string, deps: RouteDepsWithWorker): Promise<void> {
  const worker = workerOf(deps);
  if (!worker) return;
  await advanceRun(principal.workspaceKey, runId, workerDeps(deps, worker)).catch(() => undefined);
}
