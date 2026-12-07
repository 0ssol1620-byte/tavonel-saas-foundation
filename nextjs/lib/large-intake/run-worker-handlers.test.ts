import { afterEach, describe, expect, it, vi } from "vitest";
import { handleGetRun, handleRunAction, type RouteDeps } from "./handlers";
import { planLargeIntake } from "./plan";
import { quoteLargeIntake } from "./quote";
import type { RunRecord, RunState } from "./run-state";
import { RUN_WORKER_FLAG } from "./run-worker";
import { memoryWorld, type World } from "./run-worker-fake";
import { handleControl, parseControlRequest, progressFor } from "./run-worker-handlers";
import type { Principal } from "./service";

const PLAN_FLAG = "TAVONEL_LARGE_INTAKE_PLAN_ENABLED";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const FP = `sha256:${"f".repeat(64)}`;
const RUN = "11111111-1111-4111-8111-111111111111";
const OWNER: Principal = { workspaceKey: "pilot-li6", userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceRole: "member" };
const STRANGER: Principal = { ...OWNER, userId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" };
const OUTSIDER: Principal = { workspaceKey: "pilot-other", userId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", workspaceRole: "owner" };

function fixtureRun(count: number, state: RunState = "running"): RunRecord {
  const sources = Array.from({ length: count }, (_, index) => ({
    id: `d${String(index).padStart(3, "0")}`, name: `file-${index + 1}.docx`, nameHash: null, mime: DOCX, bytes: 1000 + index, claimedPages: 10, probe: null,
  }));
  const plan = planLargeIntake(sources, { splitterAvailable: false });
  const quoted = quoteLargeIntake({ plan, allowance: { creditsLeft: 100_000_000, envelopeCredits: null, billingHold: false, upgradeUrl: null }, pricingFingerprint: FP, order: "listed" });
  if (!quoted.ok) throw new Error("fixture quote failed");
  return {
    runId: RUN, workspaceKey: OWNER.workspaceKey, userId: OWNER.userId, state, version: 5, failureClass: null, failureCode: null, planDigest: plan.digest,
    quoteDigest: quoted.quote.digest, priceFingerprint: FP, plan, quote: quoted.quote, quoteIssuedAtMs: 0,
    approvedItemIds: quoted.quote.fit.coveredIds, approvedMaximumCredits: quoted.quote.fit.coveredMaximumCredits, createdAt: "t", updatedAt: "t",
  };
}

type Setup = { world: World; deps: RouteDeps; progressReads: () => number };

function setup(options: { run?: RunRecord; executor?: boolean; workerWired?: boolean; principal?: Principal } = {}): Setup & { executor: ReturnType<World["executor"]> } {
  const world = memoryWorld(options.run ?? fixtureRun(40));
  const executor = world.executor();
  let reads = 0;
  const counting = { ...world.store, readProgress: async (...args: Parameters<typeof world.store.readProgress>) => { reads += 1; return world.store.readProgress(...args); } };
  const deps = {
    store: world.runs,
    pricingFingerprint: async () => FP,
    splitterAvailable: () => false,
    advisoryQuoteOk: () => false,
    now: () => 1,
    authorize: async () => ({ ok: true as const, principal: options.principal ?? OWNER }),
    ...(options.workerWired === false ? {} : {
      worker: { store: counting, executor: options.executor === false ? null : executor.impl, readCredits: world.deps().readCredits, holder: "worker-aaaa" },
    }),
  } as unknown as RouteDeps;
  return { world, deps, executor, progressReads: () => reads };
}

const post = (body: unknown) => new Request(`http://localhost/api/intake/runs/${RUN}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const get = () => new Request(`http://localhost/api/intake/runs/${RUN}`);

afterEach(() => vi.unstubAllEnvs());

describe("parseControlRequest", () => {
  it("recognises the three worker actions and leaves everything else to LI-1's parser", () => {
    expect(parseControlRequest({ action: "pause" })).toEqual({ action: "pause", requestId: null });
    expect(parseControlRequest({ action: "resume", requestId: "abcdefgh" })).toEqual({ action: "resume", requestId: "abcdefgh" });
    expect(parseControlRequest({ action: "advance" })).toEqual({ action: "advance" });
    for (const body of [{ action: "cancel" }, { action: "approve" }, { action: "retry" }, null, [], "pause", 3, {}]) expect(parseControlRequest(body), JSON.stringify(body)).toBeNull();
  });

  it("refuses a request id that is not an id, instead of ignoring it", () => {
    for (const requestId of ["short", "x".repeat(81), "has space!", 12345678, null]) expect(parseControlRequest({ action: "pause", requestId }), String(requestId)).toEqual({ action: "invalid" });
  });
});

describe("with the worker switch off", () => {
  it("answers 404 for pause, resume and advance, and touches nothing", async () => {
    for (const value of [undefined, "", "1", "TRUE", " true", "false"]) {
      if (value === undefined) vi.stubEnv(RUN_WORKER_FLAG, ""); else vi.stubEnv(RUN_WORKER_FLAG, value);
      const { world, deps, progressReads } = setup();
      for (const action of [{ action: "pause" as const, requestId: null }, { action: "resume" as const, requestId: null }, { action: "advance" as const }]) {
        expect(await handleControl(OWNER, RUN, action, deps), `${String(value)} ${action.action}`).toEqual({ status: 404, body: { code: "LARGE_INTAKE_DISABLED" } });
      }
      expect(world.log).toEqual([]);
      expect(progressReads()).toBe(0);
    }
  });

  it("gives GET the answer LI-1 gave, with no progress member and no progress read", async () => {
    vi.stubEnv(PLAN_FLAG, "true");
    const { deps, progressReads } = setup();
    const response = await handleGetRun(get(), RUN, deps);
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["code", "run"]);
    expect(progressReads()).toBe(0);
    expect(await progressFor(OWNER, RUN, deps)).toEqual({ ok: true, progress: null });
  });

  it("answers a pause over HTTP with the same 404 as a route that does not exist, and a cancel still works and reads no progress", async () => {
    vi.stubEnv(PLAN_FLAG, "true");
    const { world, deps, progressReads } = setup();
    const paused = await handleRunAction(post({ action: "pause" }), RUN, deps);
    expect(paused.status).toBe(404);
    expect(await paused.json()).toEqual({ code: "LARGE_INTAKE_DISABLED" });
    const cancelled = await handleRunAction(post({ action: "cancel" }), RUN, deps);
    expect(cancelled.status).toBe(200);
    expect(world.run.state).toBe("cancelled");
    expect(progressReads()).toBe(0);
  });

  it("is 404 too when the switch is on but no worker was wired", async () => {
    vi.stubEnv(RUN_WORKER_FLAG, "true");
    const { deps } = setup({ workerWired: false });
    expect(await handleControl(OWNER, RUN, { action: "advance" }, deps)).toEqual({ status: 404, body: { code: "LARGE_INTAKE_DISABLED" } });
  });
});

describe("with the worker switch on", () => {
  it("adds the progress block to GET and nothing else", async () => {
    vi.stubEnv(PLAN_FLAG, "true");
    vi.stubEnv(RUN_WORKER_FLAG, "true");
    const { deps } = setup();
    const body = await (await handleGetRun(get(), RUN, deps)).json() as { code: string; progress: Record<string, unknown> };
    expect(Object.keys(body).sort()).toEqual(["code", "progress", "run"]);
    expect(body.progress).toMatchObject({ stage: "waiting", files: { done: 0, total: 40 }, canPause: true });
  });

  it("pauses, replays and resumes over HTTP", async () => {
    vi.stubEnv(PLAN_FLAG, "true");
    vi.stubEnv(RUN_WORKER_FLAG, "true");
    const { world, deps } = setup();
    const first = await (await handleRunAction(post({ action: "pause", requestId: "req-00001" }), RUN, deps)).json() as { replayed: boolean; progress: { stage: string } };
    expect(first).toMatchObject({ replayed: false, progress: { stage: "paused_by_you" } });
    const again = await (await handleRunAction(post({ action: "pause", requestId: "req-00001" }), RUN, deps)).json() as { replayed: boolean };
    expect(again.replayed).toBe(true);
    const resumed = await handleRunAction(post({ action: "resume", requestId: "req-00002" }), RUN, deps);
    expect(resumed.status).toBe(200);
    expect(world.pauseReason).toBeNull();
    expect((await handleRunAction(post({ action: "pause", requestId: "x" }), RUN, deps)).status).toBe(400);
  });

  it("names a refusal with its own code and status", async () => {
    vi.stubEnv(PLAN_FLAG, "true");
    vi.stubEnv(RUN_WORKER_FLAG, "true");
    const { deps } = setup();
    const notPaused = await handleRunAction(post({ action: "resume" }), RUN, deps);
    expect(notPaused.status).toBe(409);
    expect(await notPaused.json()).toEqual({ code: "RUN_NOT_PAUSED" });
    const quoted = setup({ run: fixtureRun(5, "quoted") });
    const refused = await handleRunAction(post({ action: "pause" }), RUN, quoted.deps);
    expect([refused.status, await refused.json()]).toEqual([409, { code: "RUN_NOT_RUNNING" }]);
  });

  it("runs one turn on advance and returns the turn and the run", async () => {
    vi.stubEnv(PLAN_FLAG, "true");
    vi.stubEnv(RUN_WORKER_FLAG, "true");
    const { deps, executor } = setup();
    const response = await handleRunAction(post({ action: "advance" }), RUN, deps);
    expect(response.status).toBe(200);
    const body = await response.json() as { code: string; turn: { kind: string; files: number }; run: { state: string } };
    expect(body).toMatchObject({ code: "LARGE_INTAKE_TURN", turn: { kind: "advanced", files: 32 }, run: { state: "running" } });
    expect(executor.calls).toHaveLength(1);
  });

  it("answers 503 and changes nothing when no executor is wired", async () => {
    vi.stubEnv(PLAN_FLAG, "true");
    vi.stubEnv(RUN_WORKER_FLAG, "true");
    const { world, deps } = setup({ executor: false });
    const response = await handleRunAction(post({ action: "advance" }), RUN, deps);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "EXECUTOR_UNAVAILABLE", run: { state: "running" } });
    expect(world.batches.size).toBe(0);
    expect(world.log).toEqual([]);
  });

  it("answers 503 for an approved run with no executor and leaves it approved, uncharged and unrecorded", async () => {
    vi.stubEnv(PLAN_FLAG, "true");
    vi.stubEnv(RUN_WORKER_FLAG, "true");
    const { world, deps } = setup({ executor: false, run: fixtureRun(40, "approved") });
    const response = await handleRunAction(post({ action: "advance" }), RUN, deps);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "EXECUTOR_UNAVAILABLE", run: { state: "approved" } });
    expect(world.run.state).toBe("approved");
    expect(world.batches.size).toBe(0);
    expect(world.log).toEqual([]);
  });

  it("does not show or move a run to another workspace or another member who is not an admin", async () => {
    vi.stubEnv(RUN_WORKER_FLAG, "true");
    for (const principal of [OUTSIDER, STRANGER]) {
      const { world, deps } = setup();
      for (const action of [{ action: "pause" as const, requestId: null }, { action: "resume" as const, requestId: null }, { action: "advance" as const }]) {
        expect(await handleControl(principal, RUN, action, deps), `${principal.userId} ${action.action}`).toEqual({ status: 404, body: { code: "RUN_NOT_FOUND" } });
      }
      expect(world.log).toEqual([]);
      expect(world.pauseReason).toBeNull();
    }
    const { deps } = setup();
    expect((await handleControl({ ...STRANGER, workspaceRole: "admin" }, RUN, { action: "pause", requestId: null }, deps)).status).toBe(200);
  });

  it("closes the batch a cancelled run left open", async () => {
    vi.stubEnv(PLAN_FLAG, "true");
    vi.stubEnv(RUN_WORKER_FLAG, "true");
    const world = memoryWorld(fixtureRun(10));
    const executor = world.executor({ crashAfterSpend: () => true });
    const wired = {
      store: world.runs, pricingFingerprint: async () => FP, splitterAvailable: () => false, advisoryQuoteOk: () => false, now: () => 1,
      authorize: async () => ({ ok: true as const, principal: OWNER }),
      worker: { store: world.store, executor: executor.impl, readCredits: world.deps().readCredits, holder: "worker-aaaa" },
    } as unknown as RouteDeps;
    expect((await (await handleRunAction(post({ action: "advance" }), RUN, wired)).json() as { turn: { kind: string } }).turn.kind).toBe("unresolved");
    expect(world.batches.get(1)!.state).toBe("reserved");
    expect((await handleRunAction(post({ action: "cancel" }), RUN, wired)).status).toBe(200);
    expect(world.run.state).toBe("cancelled");
    expect(world.batches.get(1)!.state).toBe("settled");
  });
});
