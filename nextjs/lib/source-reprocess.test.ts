import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPILE_STATES, compileIdempotencyKey, compileRerunIdempotencyKey, enqueueCompileJob, isTerminalCompileState, type CompileState } from "./compile-job-store";
import {
  lastRunOf, planSourceReprocess, reprocessFit, sourceReprocessEnabled, startSourceReprocess,
  type ReprocessDeps, type RunView, type Who,
} from "./source-reprocess";

/*
  W-E2E-11. Every guard of the person's act is asserted here by what it prevents: the enqueue spy is the only thing that can
  spend, and each refusal is checked to have happened with it untouched. A mutant of each guard is killed by one of these names
  (receipts/WO-E2E-11/mutants.txt).
*/

const WS = "pilot-reprocess01";
const USER = "77777777-7777-4777-8777-777777777777";
const DOC = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const JOB = (n: number) => `cjob-${n.toString(16).padStart(32, "0")}`;
const who: Who = { workspaceKey: WS, userId: USER, authorizationRevision: 3, trial: false };

const run = (over: Partial<RunView> = {}): RunView => ({ jobId: JOB(1), state: "ready", documentIds: [DOC, OTHER], corpusId: null, compilationMode: "document_batch", ...over });

type Over = Partial<ReprocessDeps> & { state?: string; runList?: RunView[] };
function make(over: Over = {}) {
  const enqueue = vi.fn(async (_input: Parameters<ReprocessDeps["enqueue"]>[0]) => ({ ok: true as const, jobId: JOB(9), state: "preflight" as CompileState, created: true }));
  const preflight = vi.fn(async (_input: Parameters<ReprocessDeps["preflight"]>[0]) => ({ ok: true as const }));
  const deps: ReprocessDeps = {
    listDocuments: async () => ({ ok: true, documents: [{ documentId: DOC, state: over.state ?? "ocr_ready" }] }),
    access: async () => "ok",
    deletion: async () => "none",
    legalHold: async () => "inactive",
    runs: async () => ({ ok: true, runs: over.runList ?? [run()] }),
    stillAuthorized: async () => ({ ok: true }),
    preflight,
    enqueue,
    ...Object.fromEntries(Object.entries(over).filter(([key]) => key !== "state" && key !== "runList")),
  };
  return { deps, enqueue, preflight };
}

const refusal = async (deps: ReprocessDeps, action: "reprocess" | "recover" = "reprocess", id = DOC) => {
  const result = await startSourceReprocess(deps, who, id, action);
  if (result.ok) throw new Error("expected a refusal");
  return result;
};

describe("the flag", () => {
  it("is on only for exactly \"true\"", () => {
    expect(sourceReprocessEnabled({ TAVONEL_SOURCE_REPROCESS_ENABLED: "true" })).toBe(true);
    for (const value of [undefined, "", "TRUE", "True", "1", "yes", " true", "true ", "on"]) {
      expect(sourceReprocessEnabled({ TAVONEL_SOURCE_REPROCESS_ENABLED: value })).toBe(false);
    }
  });
});

describe("what fits, from the state and the last run (the one rule the route and the agent share)", () => {
  it("fits reprocess to a read source whose last run succeeded, and recover to one whose last run failed or was cancelled", () => {
    expect(reprocessFit("ocr_ready", "ready", true)).toEqual({ reprocess: true, recover: false });
    expect(reprocessFit("ocr_ready", "failed", true)).toEqual({ reprocess: false, recover: true });
    expect(reprocessFit("ocr_ready", "cancelled", true)).toEqual({ reprocess: false, recover: true });
  });
  it("fits neither while the last run is going, waiting for a person, or absent", () => {
    for (const state of COMPILE_STATES.filter((value) => !isTerminalCompileState(value))) {
      expect(reprocessFit("ocr_ready", state, true), state).toEqual({ reprocess: false, recover: false });
    }
    expect(reprocessFit("ocr_ready", "none", true)).toEqual({ reprocess: false, recover: false });
  });
  it("fits nothing for a source that is not read, and nothing at all with the flag off", () => {
    for (const state of ["stored", "refused", "sanitized", "operator_review"]) {
      expect(reprocessFit(state, "ready", true), state).toEqual({ reprocess: false, recover: false });
      expect(reprocessFit(state, "failed", true), state).toEqual({ reprocess: false, recover: false });
    }
    expect(reprocessFit("ocr_ready", "ready", false)).toEqual({ reprocess: false, recover: false });
    expect(reprocessFit("ocr_ready", "failed", false)).toEqual({ reprocess: false, recover: false });
  });
  it("finds the newest run that names the source, case-insensitively, and none for a stranger", () => {
    const newer = run({ jobId: JOB(2), documentIds: [DOC.toUpperCase()] });
    expect(lastRunOf([newer, run()], DOC)?.jobId).toBe(JOB(2));
    expect(lastRunOf([run({ documentIds: [OTHER] })], DOC)).toBeNull();
  });
});

describe("the act", () => {
  it("starts exactly one new job over the last run's whole set, following that run", async () => {
    const { deps, enqueue, preflight } = make();
    const result = await startSourceReprocess(deps, who, DOC, "reprocess");
    expect(result).toEqual({ ok: true, started: { documentId: DOC, action: "reprocess", jobId: JOB(9), state: "preflight", created: true, sources: 2 } });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith({ workspaceKey: WS, userId: USER, authorizationRevision: 3, documentIds: [DOC, OTHER], followsJobId: JOB(1) });
    // The checks that can refuse for money ran, over the same set, before the one thing that can spend.
    expect(preflight).toHaveBeenCalledWith({ workspaceKey: WS, userId: USER, documentIds: [DOC, OTHER], followsJobId: JOB(1), trial: false });
    expect(preflight.mock.invocationCallOrder[0]!).toBeLessThan(enqueue.mock.invocationCallOrder[0]!);
  });

  it("recovers a failed run and a cancelled one, and says which act it did", async () => {
    for (const state of ["failed", "cancelled"] as const) {
      const { deps, enqueue } = make({ runList: [run({ state })] });
      const result = await startSourceReprocess(deps, who, DOC, "recover");
      expect(result.ok && result.started.action).toBe("recover");
      expect(enqueue).toHaveBeenCalledTimes(1);
    }
  });

  it("is one job for a double click: the second answer is the first job and says it was not created", async () => {
    const { deps, enqueue } = make();
    enqueue.mockResolvedValueOnce({ ok: true, jobId: JOB(9), state: "preflight", created: true });
    enqueue.mockResolvedValueOnce({ ok: true, jobId: JOB(9), state: "reading", created: false });
    const first = await startSourceReprocess(deps, who, DOC, "reprocess");
    const second = await startSourceReprocess(deps, who, DOC, "reprocess");
    expect(first.ok && second.ok && [first.started.jobId, second.started.jobId, second.started.created]).toEqual([JOB(9), JOB(9), false]);
    // Both clicks asked under the same key: the same run to follow.
    expect(enqueue.mock.calls[0]![0].followsJobId).toBe(enqueue.mock.calls[1]![0].followsJobId);
  });

  it("matches the id regardless of case and answers the stored id", async () => {
    // An id with hex letters: the all-digit ids above are their own upper case.
    const lettered = "0a0b0c0d-0e0f-4a0b-8c0d-0e0f0a0b0c0d";
    const { deps } = make({ listDocuments: async () => ({ ok: true, documents: [{ documentId: lettered, state: "ocr_ready" }] }), runList: [run({ documentIds: [lettered, OTHER] })] });
    const result = await startSourceReprocess(deps, who, lettered.toUpperCase(), "reprocess");
    expect(result.ok && result.started.documentId).toBe(lettered);
  });
});

describe("refusals, none of which may reach the enqueue", () => {
  const cases: Array<[string, Over, "reprocess" | "recover", string, number]> = [
    ["a source that is absent", { listDocuments: async () => ({ ok: true, documents: [] }) }, "reprocess", "SOURCE_REPROCESS_NOT_FOUND", 404],
    ["a source the viewer may not read", { access: async () => "denied" }, "reprocess", "SOURCE_REPROCESS_NOT_FOUND", 404],
    ["a listing that fails", { listDocuments: async () => ({ ok: false }) }, "reprocess", "SOURCE_REPROCESS_UNAVAILABLE", 503],
    // Only the first, single-source check cannot answer: the later one over the run's set would answer, so a guard that let this through would start a job.
    ["an access check that cannot answer", { access: async (_w: string, ids: readonly string[]) => (ids.length === 1 ? "unavailable" : "ok") }, "reprocess", "SOURCE_REPROCESS_UNAVAILABLE", 503],
    ["a deletion that is pending", { deletion: async () => "pending" }, "reprocess", "SOURCE_REPROCESS_DELETION_PENDING", 409],
    ["a deletion ledger that cannot answer", { deletion: async () => "unavailable" }, "reprocess", "SOURCE_REPROCESS_UNAVAILABLE", 503],
    ["a legal hold", { legalHold: async () => "active" }, "reprocess", "SOURCE_REPROCESS_LEGAL_HOLD", 409],
    ["a legal hold that cannot be read", { legalHold: async () => "unknown" }, "reprocess", "SOURCE_REPROCESS_HOLD_UNKNOWN", 503],
    ["a source stored and not yet read", { state: "stored" }, "reprocess", "SOURCE_REPROCESS_NOT_READ_YET", 409],
    ["a source sanitized and not yet read", { state: "sanitized" }, "recover", "SOURCE_REPROCESS_NOT_READ_YET", 409],
    ["a source refused at intake", { state: "refused" }, "recover", "SOURCE_REPROCESS_REPLACE_REQUIRED", 409],
    ["a source whose reading stopped for a person", { state: "operator_review" }, "reprocess", "SOURCE_REPROCESS_REPLACE_REQUIRED", 409],
    ["a source no run includes", { runList: [run({ documentIds: [OTHER] })] }, "reprocess", "SOURCE_REPROCESS_NO_PRIOR_RUN", 409],
    ["a run that is part of a corpus", { runList: [run({ corpusId: "corpus-" + "a".repeat(32) })] }, "reprocess", "SOURCE_REPROCESS_CORPUS_RUN", 409],
    ["a global-collection run", { runList: [run({ compilationMode: "global_collection" })] }, "reprocess", "SOURCE_REPROCESS_CORPUS_RUN", 409],
    ["reprocess of a failed run", { runList: [run({ state: "failed" })] }, "reprocess", "SOURCE_REPROCESS_ACTION_NOT_FITTING", 409],
    ["recover of a run that succeeded", { runList: [run({ state: "ready" })] }, "recover", "SOURCE_REPROCESS_ACTION_NOT_FITTING", 409],
    ["a viewer who may not read the rest of the run", {
      access: async (_w: string, ids: readonly string[]) => (ids.length > 1 ? "denied" : "ok"),
    }, "reprocess", "SOURCE_REPROCESS_SET_NOT_PERMITTED", 403],
    ["a viewer whose access to the rest of the run cannot be read", {
      access: async (_w: string, ids: readonly string[]) => (ids.length > 1 ? "unavailable" : "ok"),
    }, "reprocess", "SOURCE_REPROCESS_UNAVAILABLE", 503],
    ["an authority that was revoked while the decision ran", { stillAuthorized: async () => ({ ok: false, code: "AUTH_REQUIRED", status: 401 }) }, "reprocess", "AUTH_REQUIRED", 401],
    ["the compile's own pre-spend refusal (price, approval, plan, trial)", { preflight: async () => ({ ok: false, code: "INTAKE_PRICE_STALE", status: 409 }) }, "reprocess", "INTAKE_PRICE_STALE", 409],
    ["an exhausted trial", { preflight: async () => ({ ok: false, code: "TRIAL_WORLD_LIMIT_REACHED", status: 402 }) }, "reprocess", "TRIAL_WORLD_LIMIT_REACHED", 402],
    ["a workspace that is using its whole share of the worker pool", { enqueue: async () => ({ ok: false, code: "COMPILE_JOB_WORKSPACE_LIMIT_REACHED", status: 429 }) }, "reprocess", "COMPILE_JOB_WORKSPACE_LIMIT_REACHED", 429],
  ];

  it.each(cases)("refuses %s", async (_name, over, action, code, status) => {
    const { deps, enqueue } = make(over);
    const result = await refusal(deps, action);
    expect([result.code, result.status]).toEqual([code, status]);
    // The enqueue is the only call that can start a job; every refusal that is not its own failure left it untouched.
    if (code !== "COMPILE_JOB_WORKSPACE_LIMIT_REACHED") expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses when the run history cannot be read", async () => {
    const { deps, enqueue } = make();
    const broken: ReprocessDeps = { ...deps, runs: async () => ({ ok: false }) };
    expect((await refusal(broken)).code).toBe("SOURCE_REPROCESS_UNAVAILABLE");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses every run that has not settled, so a second run never starts beside one that is going", async () => {
    for (const state of COMPILE_STATES.filter((value) => !isTerminalCompileState(value))) {
      const { deps, enqueue } = make({ runList: [run({ state })] });
      expect((await refusal(deps, "reprocess")).code, state).toBe("SOURCE_REPROCESS_RUN_IN_FLIGHT");
      expect((await refusal(deps, "recover")).code, state).toBe("SOURCE_REPROCESS_RUN_IN_FLIGHT");
      expect(enqueue).not.toHaveBeenCalled();
    }
  });

  it("does not run the pre-spend checks for a refusal that comes first (nothing is reserved for a source that is refused)", async () => {
    const { deps, preflight } = make({ legalHold: async () => "active" });
    await refusal(deps);
    expect(preflight).not.toHaveBeenCalled();
  });

  it("answers an absent source and one the viewer may not read with the same bytes, so existence is not disclosed", async () => {
    const absent = await refusal(make({ listDocuments: async () => ({ ok: true, documents: [] }) }).deps);
    const foreign = await refusal(make({ access: async () => "denied" }).deps);
    const deleted = await refusal(make({ listDocuments: async () => ({ ok: true, documents: [] }), deletion: async () => "pending" }).deps);
    expect(JSON.stringify(absent)).toBe(JSON.stringify(foreign));
    expect(JSON.stringify(absent)).toBe(JSON.stringify(deleted));
  });

  it("never reads a deletion or a hold for a source the viewer cannot see", async () => {
    const deletion = vi.fn(async () => "pending" as const);
    const legalHold = vi.fn(async () => "active" as const);
    await refusal(make({ access: async () => "denied", deletion, legalHold }).deps);
    expect(deletion).not.toHaveBeenCalled();
    expect(legalHold).not.toHaveBeenCalled();
  });
});

describe("the plan (what the person would approve; nothing started)", () => {
  it("names the source's state, its last run, how many sources the run covers, and which acts are open", async () => {
    const ready = await planSourceReprocess(make().deps, who, DOC);
    expect(ready).toEqual({ ok: true, plan: { documentId: DOC, state: "ocr_ready", lastRun: "ready", sources: 2, actions: { reprocess: true, recover: false } } });
    const failed = await planSourceReprocess(make({ runList: [run({ state: "failed" })] }).deps, who, DOC);
    expect(failed.ok && failed.plan.actions).toEqual({ reprocess: false, recover: true });
  });
  it("opens nothing under a hold, for a corpus run, for an unread source or with no run, and starts nothing", async () => {
    for (const over of [{ legalHold: async () => "active" as const }, { legalHold: async () => "unknown" as const }, { runList: [run({ corpusId: "corpus-" + "b".repeat(32) })] }, { state: "operator_review" }, { runList: [] }]) {
      const { deps, enqueue } = make(over as Over);
      const planned = await planSourceReprocess(deps, who, DOC);
      expect(planned.ok && planned.plan.actions).toEqual({ reprocess: false, recover: false });
      expect(enqueue).not.toHaveBeenCalled();
    }
  });
  it("refuses a source the viewer cannot see with the same answer as the act", async () => {
    const planned = await planSourceReprocess(make({ access: async () => "denied" }).deps, who, DOC);
    expect(planned).toEqual({ ok: false, code: "SOURCE_REPROCESS_NOT_FOUND", status: 404 });
  });
  it("carries no score, route, threshold or price word in what it says", async () => {
    const planned = await planSourceReprocess(make().deps, who, DOC);
    expect(JSON.stringify(planned)).not.toMatch(/score|route|threshold|prompt|price|cost|bucket|confidence/i);
  });
});

describe("the key a re-run is enqueued under", () => {
  it("follows the settled run: one run, one key; a later run, a later key; never the standalone or a corpus-part key", () => {
    const ids = [DOC, OTHER];
    const first = compileRerunIdempotencyKey(WS, ids, JOB(1));
    expect(first).toBe(compileRerunIdempotencyKey(WS, [OTHER, DOC, DOC], JOB(1)));
    expect(first).not.toBe(compileRerunIdempotencyKey(WS, ids, JOB(2)));
    expect(first).not.toBe(compileIdempotencyKey(WS, ids));
    expect(first).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("enqueueCompileJob with a re-run", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "x".repeat(64));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function fakeDatabase() {
    const sent: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("/foundation_compile_jobs?")) return new Response("[]", { status: 200 });
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sent.push(body);
      const existing = sent.slice(0, -1).find((row) => row.p_idempotency_key === body.p_idempotency_key);
      return new Response(JSON.stringify([{ job_id: (existing ?? body).p_job_id, state: "preflight", created: !existing, idempotency_key: body.p_idempotency_key, corpus_id: null, batch_index: null }]), { status: 200 });
    });
    return sent;
  }
  const input = { workspaceKey: WS, createdByUserId: USER, authorizationRevision: 3, connectorViewerEnabled: false, documentIds: [DOC, OTHER] };

  it("asks the database for the rerun key, so a settled set can run again; two clicks are one job, the next run another", async () => {
    const sent = fakeDatabase();
    const a = await enqueueCompileJob({ ...input, rerunOfJobId: JOB(1) });
    const b = await enqueueCompileJob({ ...input, rerunOfJobId: JOB(1) });
    const c = await enqueueCompileJob({ ...input, rerunOfJobId: JOB(2) });
    expect(a.ok && a.value.created).toBe(true);
    expect(b.ok && [b.value.created, b.value.jobId]).toEqual([false, a.ok && a.value.jobId]);
    expect(c.ok && c.value.created).toBe(true);
    expect(sent[0]!.p_idempotency_key).toBe(compileRerunIdempotencyKey(WS, [DOC, OTHER], JOB(1)));
    expect(sent[0]!.p_idempotency_key).not.toBe(compileIdempotencyKey(WS, [DOC, OTHER]));
  });

  it("refuses a re-run with a corpus slot, a global collection, or a job id that is not one, before any database call", async () => {
    const sent = fakeDatabase();
    for (const extra of [{ rerunOfJobId: "cjob-nope" }, { rerunOfJobId: JOB(1), corpus: { corpusId: "corpus-" + "c".repeat(32), batchIndex: 0, batchCount: 1 } }, { rerunOfJobId: JOB(1), globalCollection: true }]) {
      const result = await enqueueCompileJob({ ...input, ...extra });
      expect(result).toEqual({ ok: false, code: "COMPILE_JOB_SCOPE_INVALID" });
    }
    expect(sent).toEqual([]);
  });
});
