import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { CompileJobFailure, CompileState } from "./compile-job-store";
import { applyCorpusDelta, planCorpusReduce, type CorpusDocument } from "./v2-corpus-reduce";
import {
  countShards, runCorpusReduceTurn, SHARD_MAX_ATTEMPTS, SHARD_RETRY_BASE_MS, shardAttemptKey, shardRetryDelayMs,
  type CorpusActivation, type CorpusRunnerPorts, type CorpusTurnOptions, type ShardReviewVerdict,
} from "./v2-corpus-reduce-runner";
import type { StoredCorpusPlan } from "./v2-corpus-reduce-store";

const env = { TAVONEL_CORPUS_REDUCE: "true" } as unknown as NodeJS.ProcessEnv;
const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const document = (i: number, over: Partial<CorpusDocument> = {}): CorpusDocument => ({
  documentId: id(i), documentSha256: sha(`v1-${i}`), regionCount: 10, inputBytes: 1_000,
  sourceId: "source-a", issuer: "Issuer", fiscalPeriod: "FY2026", ...over,
});
const corpus = (shards: number) => planCorpusReduce(
  { workspaceKey: "pilot-abc", corpusId: "corpus-test", documents: Array.from({ length: shards * 12 }, (_, i) => document(i)) },
  { env },
);

type Job = { jobId: string; state: CompileState; collectionId: string | null; errorCode: string | null };

/** An in-memory plan row and compile queue that keep the two real contracts: CAS on version, one job per key. */
function harness(shards: number) {
  let row: StoredCorpusPlan = { corpusId: "corpus-test", version: 1, updatedAt: "", status: "planned", plan: corpus(shards) };
  const jobs = new Map<string, Job>();
  const activations: CorpusActivation[] = [];
  const enqueueKeys: string[] = [];
  const state = { clock: 1_000, saves: 0, failSaves: 0, capacity: 22, enqueueCode: null as CompileJobFailure | null, activateOk: true,
    /** Whether the table has migration 20261231010000; and what the review gate answers, by job id. */
    reviewStatusAllowed: true, verdicts: new Map<string, ShardReviewVerdict>(), gateReads: [] as string[] };
  const ports: CorpusRunnerPorts = {
    load: async () => ({ ok: true, value: structuredClone(row) }),
    save: async ({ plan, status, expectedVersion }) => {
      if (state.failSaves > 0) {
        state.failSaves -= 1;
        throw new Error("crash");
      }
      if (expectedVersion !== row.version) return { ok: false, code: "V2_STORE_CONFLICT" };
      if (status === "review_blocked" && !state.reviewStatusAllowed) return { ok: false, code: "V2_STORE_FAILED" };
      state.saves += 1;
      row = { ...row, version: row.version + 1, status, plan: structuredClone(plan) };
      return { ok: true, value: { version: row.version } };
    },
    countRunnable: async () => [...jobs.values()].filter((job) => !["ready", "failed", "cancelled", "review_required"].includes(job.state)).length
      + (22 - state.capacity),
    enqueue: async ({ buildKey }) => {
      enqueueKeys.push(buildKey);
      if (state.enqueueCode) return { ok: false, code: state.enqueueCode };
      let job = jobs.get(buildKey);
      if (!job) jobs.set(buildKey, (job = { jobId: `job:${buildKey}`, state: "preflight", collectionId: null, errorCode: null }));
      return { ok: true, value: { jobId: job.jobId } };
    },
    readJob: async (jobId) => {
      const job = jobs.get(jobId.slice("job:".length));
      return job ? { ok: true, value: { ...job } } : { ok: false, code: "COMPILE_JOB_NOT_FOUND" };
    },
    reviewGate: async ({ jobId }) => {
      state.gateReads.push(jobId);
      return state.verdicts.get(jobId) ?? "open";
    },
    activate: async (input) => {
      if (!state.activateOk) return { ok: false, code: "ACTIVATE_DOWN" };
      // The port's contract, as the RPC keeps it: CAS on planVersion, then run.active and `ready` in one write.
      if (input.planVersion !== row.version) return { ok: false, code: "V2_STORE_CONFLICT" };
      activations.push(input);
      const { revision, projection } = input;
      const active = { revision, worldSetIds: projection.worldSets.map((set) => set.worldSetId),
        collectionIds: projection.catalog.map((entry) => entry.collectionId) };
      row = { ...row, version: row.version + 1, status: "ready", plan: { ...row.plan!, run: { ...row.plan!.run!, active } } };
      return { ok: true, version: row.version };
    },
    now: () => state.clock,
  };
  const turn = (options: CorpusTurnOptions = {}) => runCorpusReduceTurn(ports, { env, ...options });
  const settle = (to: CompileState = "ready", only: (key: string) => boolean = () => true) => {
    for (const [key, job] of jobs) {
      if (job.state !== "preflight" || !only(key)) continue;
      job.state = to;
      if (to === "ready" || to === "review_required") job.collectionId = `collection-${sha(key).slice(0, 32)}`;
      if (to === "failed") job.errorCode = "CORE_DOWN";
    }
  };
  const plan = () => row.plan!;
  return { ports, turn, settle, jobs, activations, enqueueKeys, state, plan, row: () => row, setRow: (next: StoredCorpusPlan) => { row = next; } };
}

describe("corpus_reduce runner", () => {
  it("does nothing at all while the flag is off", async () => {
    const h = harness(2);
    const untouchable = new Proxy({} as CorpusRunnerPorts, { get: () => { throw new Error("port used"); } });
    for (const off of [{}, { TAVONEL_CORPUS_REDUCE: "1" }]) {
      expect(await runCorpusReduceTurn(untouchable, { env: off as unknown as NodeJS.ProcessEnv })).toEqual({ outcome: "disabled" });
    }
    expect(h.row().version).toBe(1);
  });

  it("advances over several bounded turns and activates once, only when every shard is compiled", async () => {
    const h = harness(20);
    expect(await h.turn()).toMatchObject({ outcome: "progress", enqueued: 8 });
    expect(await h.turn()).toMatchObject({ outcome: "progress", enqueued: 8 });
    // 18 of the 22 slots: the rest is the interactive reserve.
    expect(await h.turn()).toMatchObject({ outcome: "progress", enqueued: 2, counts: { pending: 2, enqueued: 18 } });
    h.settle();
    expect(await h.turn()).toMatchObject({ outcome: "progress", enqueued: 2, counts: { pending: 0, compiled: 18 } });
    const last = h.plan().shards.at(-1)!.buildKey;
    h.settle("ready", (key) => key !== last);
    h.jobs.get(last)!.state = "reading";
    expect(await h.turn()).toMatchObject({ outcome: "progress", counts: { compiled: 19, running: 1 } });
    expect(h.activations).toEqual([]);
    expect(h.row().status).toBe("building");

    Object.assign(h.jobs.get(last)!, { state: "ready", collectionId: `collection-${"a".repeat(32)}` });
    const revision = h.plan().root.digest;
    const { saves, clock } = h.state;
    const before = h.row().version;
    expect(await h.turn()).toEqual({ outcome: "active", revision, version: before + 2 });
    // One save for the last shard seen compiled; the activation is its own write and nothing is saved after it.
    expect([h.state.saves - saves, h.row().version, h.state.clock]).toEqual([1, before + 2, clock]);
    expect(h.activations).toHaveLength(1);
    expect(h.activations[0]!.projection.unboundShardKeys).toEqual([]);
    expect(h.activations[0]!.projection.catalog).toHaveLength(20);
    expect(h.row().status).toBe("ready");
    const version = h.row().version;
    expect(await h.turn()).toEqual({ outcome: "active", revision, version });
    expect([h.activations.length, h.row().version, h.jobs.size]).toEqual([1, version, 20]);
  });

  it("does not write when a turn saw nothing new", async () => {
    const h = harness(2);
    await h.turn();
    const { saves } = h.state;
    expect(await h.turn()).toMatchObject({ outcome: "progress", enqueued: 0 });
    expect(h.state.saves).toBe(saves);
  });

  it("resumes after a crash before the save without a second job", async () => {
    const h = harness(3);
    h.state.failSaves = 1;
    await expect(h.turn()).rejects.toThrow("crash");
    expect([h.jobs.size, h.plan().run]).toEqual([3, undefined]);
    expect(await h.turn()).toMatchObject({ outcome: "progress", counts: { enqueued: 3 } });
    expect(h.jobs.size).toBe(3);
    expect(h.enqueueKeys.slice(3)).toEqual(h.enqueueKeys.slice(0, 3));
  });

  it("gives up the save to a concurrent writer and repeats safely", async () => {
    const h = harness(3);
    const { load } = h.ports;
    h.ports.load = async () => {
      const seen = await load();
      h.setRow({ ...h.row(), version: h.row().version + 1 } as StoredCorpusPlan);
      return seen;
    };
    expect(await h.turn()).toEqual({ outcome: "conflict" });
    h.ports.load = load;
    expect(await h.turn()).toMatchObject({ outcome: "progress" });
    expect(h.jobs.size).toBe(3);
  });

  it("backs off, retries under a new key and then succeeds", async () => {
    const h = harness(2);
    await h.turn();
    const bad = h.plan().shards[0]!.buildKey;
    h.settle("failed", (key) => key === bad);
    h.settle("ready");
    expect(await h.turn()).toMatchObject({ outcome: "progress", enqueued: 0, counts: { compiled: 1, retryable_failed: 1 } });
    h.state.clock += SHARD_RETRY_BASE_MS - 1;
    expect(await h.turn()).toMatchObject({ enqueued: 0 });
    h.state.clock += 1;
    expect(await h.turn()).toMatchObject({ enqueued: 1 });
    expect(h.enqueueKeys.at(-1)).toBe(shardAttemptKey(bad, 2));
    expect(shardAttemptKey(bad, 2)).toMatch(/^build-[a-f0-9]{32}$/);
    h.settle();
    expect(await h.turn()).toMatchObject({ outcome: "active" });
    expect(h.plan().run!.shards[bad]).toMatchObject({ status: "compiled", attempts: 2 });
  });

  it("grows the delay and caps it", () => {
    expect([1, 2, 3, 30].map(shardRetryDelayMs)).toEqual([60_000, 120_000, 240_000, 900_000]);
  });

  it("dead-letters after the last attempt and never activates", async () => {
    const h = harness(2);
    await h.turn();
    const bad = h.plan().shards[0]!.buildKey;
    for (let attempt = 1; attempt <= SHARD_MAX_ATTEMPTS; attempt += 1) {
      h.settle("failed", (key) => key === shardAttemptKey(bad, attempt));
      h.settle("ready", (key) => key === h.plan().shards[1]!.buildKey);
      await h.turn();
      h.state.clock += shardRetryDelayMs(attempt);
      await h.turn();
    }
    expect(await h.turn()).toMatchObject({ outcome: "blocked", counts: { compiled: 1, dead_letter: 1 } });
    expect(h.jobs.size).toBe(1 + SHARD_MAX_ATTEMPTS);
    expect([h.row().status, h.activations.length]).toEqual(["failed", 0]);
  });

  it.each(["cancelled", "ready-without-world"] as const)("blocks on a %s job without retrying it", async (kind) => {
    const h = harness(1);
    await h.turn();
    h.jobs.get(h.plan().shards[0]!.buildKey)!.state = kind === "cancelled" ? "cancelled" : "ready";
    expect(await h.turn()).toMatchObject({ outcome: "blocked" });
    expect([h.jobs.size, h.activations.length]).toEqual([1, 0]);
  });

  it("surfaces a review stall as review_blocked, writes it once, and never counts it as running", async () => {
    const h = harness(2);
    await h.turn();
    const [held, other] = h.plan().shards;
    h.settle("review_required", (key) => key === held!.buildKey);
    // Another shard still compiles: the plan is building, and already says which shard waits.
    expect(await h.turn()).toMatchObject({ outcome: "progress", counts: { waiting_review: 1, enqueued: 1, running: 0 } });
    expect([h.row().status, h.plan().run!.review]).toEqual(["building",
      { since: new Date(1_000).toISOString(), shardKeys: [held!.shardKey], defectShardKeys: [] }]);

    h.state.clock += 60_000;
    h.settle("ready", (key) => key === other!.buildKey);
    expect(await h.turn()).toEqual({ outcome: "review_blocked", shardKeys: [held!.shardKey], defectShardKeys: [],
      counts: expect.objectContaining({ compiled: 1, waiting_review: 1, running: 0, dead_letter: 0 }) });
    expect(h.row().status).toBe("review_blocked");
    // Since the first time it was seen, not the latest tick.
    expect(h.plan().run!.review!.since).toBe(new Date(1_000).toISOString());

    const { version } = h.row();
    h.state.clock += 60_000;
    expect(await h.turn()).toMatchObject({ outcome: "review_blocked" });
    expect([h.row().version, h.jobs.size, h.activations.length]).toEqual([version, 2, 0]);
  });

  it("resumes and activates once the review decisions are recorded, though the job stays review_required", async () => {
    const h = harness(2);
    await h.turn();
    h.settle("review_required", (key) => key === h.plan().shards[0]!.buildKey);
    h.settle();
    expect(await h.turn()).toMatchObject({ outcome: "review_blocked" });
    const job = h.jobs.get(h.plan().shards[0]!.buildKey)!;
    h.state.verdicts.set(job.jobId, "unreadable");
    expect(await h.turn()).toMatchObject({ outcome: "review_blocked" });
    h.state.verdicts.set(job.jobId, "cleared");
    expect(await h.turn()).toMatchObject({ outcome: "active" });
    expect(job.state).toBe("review_required");
    expect(h.plan().run!.shards[h.plan().shards[0]!.buildKey]).toMatchObject({ status: "compiled", collectionId: job.collectionId });
    expect(h.plan().run!.review).toBeUndefined();
    expect([h.row().status, h.jobs.size, h.activations[0]!.projection.catalog.length]).toEqual(["ready", 2, 2]);
  });

  it("moves a shard stored as running before this change, and does not ask about a defect again", async () => {
    const h = harness(1);
    await h.turn();
    const [buildKey] = [h.plan().shards[0]!.buildKey];
    h.settle("review_required");
    const stored = h.row();
    h.setRow({ ...stored, status: "building", plan: { ...stored.plan!, run: { shards: {
      [buildKey]: { ...stored.plan!.run!.shards[buildKey]!, status: "running" } } } } } as StoredCorpusPlan);
    h.state.verdicts.set(h.jobs.get(buildKey)!.jobId, "defect");
    expect(await h.turn()).toMatchObject({ outcome: "review_blocked", defectShardKeys: [h.plan().shards[0]!.shardKey] });
    await h.turn();
    expect(h.state.gateReads).toHaveLength(1);
    expect(h.row().status).toBe("review_blocked");
  });

  it("asks the gate about a bounded number of shards a turn, taking turns", async () => {
    const h = harness(3);
    await h.turn();
    h.settle("review_required");
    for (let i = 0; i < 3; i += 1) {
      h.state.clock += 1;
      await h.turn({ maxReviewChecks: 1 });
    }
    expect(new Set(h.state.gateReads).size).toBe(3);
  });

  it("keeps the wait visible without rewriting the row while the table has no review_blocked status", async () => {
    const h = harness(1);
    h.state.reviewStatusAllowed = false;
    await h.turn();
    h.settle("review_required");
    expect(await h.turn()).toMatchObject({ outcome: "review_blocked" });
    expect([h.row().status, h.plan().run!.review!.shardKeys.length]).toEqual(["building", 1]);
    const { version } = h.row();
    expect(await h.turn()).toMatchObject({ outcome: "review_blocked" });
    expect(h.row().version).toBe(version);
  });

  it("spends no attempt on a full queue, and dead-letters a refused shard", async () => {
    const h = harness(2);
    h.state.enqueueCode = "COMPILE_JOB_WORKSPACE_LIMIT_REACHED";
    expect(await h.turn()).toMatchObject({ outcome: "progress", counts: { pending: 2 } });
    expect(h.enqueueKeys).toHaveLength(1);
    h.state.enqueueCode = null;
    h.state.capacity = 0;
    expect(await h.turn()).toMatchObject({ enqueued: 0 });
    h.state.capacity = 22;
    h.state.enqueueCode = "COMPILE_JOB_SCOPE_INVALID";
    expect(await h.turn()).toMatchObject({ outcome: "blocked", counts: { dead_letter: 2 } });
  });

  it("dead-letters an over-budget shard", async () => {
    const h = harness(0);
    const plan = planCorpusReduce(
      { workspaceKey: "pilot-abc", corpusId: "corpus-test", documents: [document(1, { regionCount: 9_999 })] },
      { env },
    );
    h.setRow({ ...h.row(), plan } as StoredCorpusPlan);
    expect(await h.turn()).toMatchObject({ outcome: "blocked" });
    expect(h.jobs.size).toBe(0);
  });

  it("starts nothing past the deadline and limits job reads, oldest checked first", async () => {
    const h = harness(4);
    expect(await h.turn({ deadline: h.state.clock })).toMatchObject({ outcome: "progress", enqueued: 0 });
    expect([h.jobs.size, h.state.saves]).toEqual([0, 1]);
    await h.turn();
    h.settle();
    for (const compiled of [1, 2, 3]) {
      h.state.clock += 1;
      await h.turn({ maxJobReads: 1 });
      expect(countShards(h.plan()).compiled).toBe(compiled);
    }
    expect(h.activations).toEqual([]);
  });

  it("repeats a failed activation without recompiling", async () => {
    const h = harness(2);
    await h.turn();
    h.settle();
    h.state.activateOk = false;
    expect(await h.turn()).toEqual({ outcome: "activation_failed", errorCode: "ACTIVATE_DOWN" });
    expect(h.row().status).toBe("building");
    h.state.activateOk = true;
    expect(await h.turn()).toMatchObject({ outcome: "active" });
    expect([h.jobs.size, h.activations.length]).toEqual([2, 1]);
    expect(h.activations[0]!.planVersion).toBe(h.row().version - 1);
  });

  it("keeps the published revision until the changed one is whole, then retires what left", async () => {
    const h = harness(9); // two level-1 nodes
    await h.turn({ maxEnqueues: 22 });
    h.settle();
    await h.turn();
    const [first] = h.activations;
    const gone = h.plan().shards[8]!.documents.map((doc) => doc.documentId);
    const edited = document(0, { documentSha256: sha("v2") });
    const { plan } = applyCorpusDelta(h.plan(), { upsert: [edited], remove: gone }, { env });
    h.setRow({ ...h.row(), status: "planned", plan } as StoredCorpusPlan);

    expect(await h.turn()).toMatchObject({ outcome: "progress", enqueued: 1, counts: { compiled: 7, enqueued: 1 } });
    expect(h.activations).toHaveLength(1);
    h.settle();
    expect(await h.turn()).toMatchObject({ outcome: "active" });
    const second = h.activations[1]!;
    expect(second.retiredWorldSetIds).toEqual([first!.projection.worldSets[1]!.worldSetId]);
    expect(second.retiredCollectionIds).toHaveLength(2);
    expect(Object.keys(h.plan().run!.shards)).toHaveLength(8);
  });

  it.each([["invalidated"], ["not_found"]] as const)("reports %s and writes nothing", async (outcome) => {
    const h = harness(1);
    h.ports.load = async () => ({
      ok: true,
      value: outcome === "not_found" ? null : { corpusId: "c", version: 2, updatedAt: "", status: "invalidated", plan: null },
    });
    expect(await h.turn()).toEqual({ outcome });
    expect([h.state.saves, h.jobs.size]).toEqual([0, 0]);
  });
});
