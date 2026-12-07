import { readBoundedJson } from "../enterprise-http";
import { largeIntakePlanEnabled } from "./flags";
import { afterCancel, handleControl, parseControlRequest, progressFor, type WorkerRouteDeps } from "./run-worker-handlers";
import { PLAN_LIMITS, actOnRun, createRun, dryRun, getRun, parseAction, type Deps, type Failure, type Principal } from "./service";

/*
  WO-LI-1: the request/response layer for /api/intake/{plan,runs,runs/[id]}, with authentication
  injected so every branch can be exercised without a session. The route files are three-line
  wrappers; everything that can go wrong is here.

  Flag OFF (TAVONEL_LARGE_INTAKE_PLAN_ENABLED unset or anything but "true"): every handler answers
  404 LARGE_INTAKE_DISABLED before it authenticates, reads a body or touches storage, the same shape
  the other gated routes answer, so a probe cannot tell the route from one that does not exist and the
  old upload flow is bit-for-bit what it was.
*/

export type Authorize = (request: Request) => Promise<{ ok: true; principal: Principal } | { ok: false; code: string; status: number }>;
export type RouteDeps = Deps & { authorize: Authorize; /** WO-LI-6: the batch worker. Read only when TAVONEL_LARGE_INTAKE_RUN_WORKER is "true". */ worker?: WorkerRouteDeps };

const NO_STORE = { "Cache-Control": "no-store" };
/** The plan request is metadata only: document ids, a type, an optional claimed page count. */
export const MAX_REQUEST_BYTES = 64 * 1024;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function respond(body: Record<string, unknown>, status = 200, retryAfterSeconds?: number) {
  const headers = status === 503 ? { ...NO_STORE, "Retry-After": "5" }
    : status === 429 && retryAfterSeconds !== undefined ? { ...NO_STORE, "Retry-After": String(Math.max(1, Math.ceil(retryAfterSeconds))) } : NO_STORE;
  return Response.json(body, { status, headers });
}
const failed = (failure: Failure | { ok: false; code: string; status: number; detail?: Record<string, unknown> }) =>
  respond({ code: failure.code, ...("detail" in failure && failure.detail ? failure.detail : {}) }, failure.status,
    "detail" in failure && typeof failure.detail?.retryAfterSeconds === "number" ? failure.detail.retryAfterSeconds : undefined);

const disabled = () => respond({ code: "LARGE_INTAKE_DISABLED" }, 404);

async function gate(request: Request, deps: RouteDeps): Promise<{ ok: true; principal: Principal } | { ok: false; response: Response }> {
  if (!largeIntakePlanEnabled()) return { ok: false, response: disabled() };
  const auth = await deps.authorize(request);
  return auth.ok ? auth : { ok: false, response: respond({ code: auth.code }, auth.status) };
}

async function readBody(request: Request): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) return { ok: false, response: respond({ code: "METADATA_ONLY_ENDPOINT" }, 415) };
  const parsed = await readBoundedJson(request, MAX_REQUEST_BYTES);
  if (!parsed.ok) {
    return { ok: false, response: parsed.code === "REQUEST_TOO_LARGE" ? respond({ code: "METADATA_ONLY_ENDPOINT", metadataLimitBytes: MAX_REQUEST_BYTES }, 413) : respond({ code: "LARGE_INTAKE_REQUEST_INVALID" }, 400) };
  }
  return { ok: true, body: parsed.value };
}

/** POST /api/intake/plan: counts, plans and quotes; persists nothing. */
export async function handlePlan(request: Request, deps: RouteDeps) {
  const gated = await gate(request, deps);
  if (!gated.ok) return gated.response;
  const body = await readBody(request);
  if (!body.ok) return body.response;
  const made = await dryRun(gated.principal, body.body, deps);
  if (!made.ok) return failed(made);
  return respond({ code: "LARGE_INTAKE_PLAN", plan: made.value.plan, quote: made.value.quote, limits: PLAN_LIMITS });
}

/** POST /api/intake/runs: the plan and quote, persisted as a run. Idempotent on `clientRequestId`. */
export async function handleCreateRun(request: Request, deps: RouteDeps) {
  const gated = await gate(request, deps);
  if (!gated.ok) return gated.response;
  const body = await readBody(request);
  if (!body.ok) return body.response;
  const created = await createRun(gated.principal, body.body, deps);
  if (!created.ok) return failed(created);
  return respond({ code: created.created ? "LARGE_INTAKE_RUN_CREATED" : "LARGE_INTAKE_RUN_EXISTS", run: created.view }, created.created ? 201 : 200);
}

/** GET /api/intake/runs/{id}: the owner's status view. */
export async function handleGetRun(request: Request, runId: string, deps: RouteDeps) {
  const gated = await gate(request, deps);
  if (!gated.ok) return gated.response;
  if (!RUN_ID.test(runId)) return respond({ code: "RUN_NOT_FOUND" }, 404);
  const found = await getRun(gated.principal, runId, deps);
  if (!found.ok) return failed(found);
  // WO-LI-6: with the worker switch off there is no `progress` member and the answer is LI-1's, unchanged.
  const progress = await progressFor(gated.principal, runId, deps);
  if (!progress.ok) return failed(progress);
  return respond({ code: "LARGE_INTAKE_RUN", run: found.view, ...(progress.progress ? { progress: progress.progress } : {}) });
}

/** POST /api/intake/runs/{id}: approve, cancel or retry. Each is idempotent: the same request twice is the same result. */
export async function handleRunAction(request: Request, runId: string, deps: RouteDeps) {
  const gated = await gate(request, deps);
  if (!gated.ok) return gated.response;
  if (!RUN_ID.test(runId)) return respond({ code: "RUN_NOT_FOUND" }, 404);
  const body = await readBody(request);
  if (!body.ok) return body.response;
  const control = parseControlRequest(body.body);
  if (control) {
    const controlled = await handleControl(gated.principal, runId, control, deps);
    return respond(controlled.body, controlled.status, controlled.retryAfterSeconds);
  }
  const action = parseAction(body.body);
  if (!action) return respond({ code: "LARGE_INTAKE_REQUEST_INVALID" }, 400);
  const done = await actOnRun(gated.principal, runId, action, deps);
  if (done.ok && action.action === "cancel") await afterCancel(gated.principal, runId, deps);
  return done.ok ? respond({ code: "LARGE_INTAKE_RUN", replayed: done.replayed, run: done.view }) : failed(done);
}
