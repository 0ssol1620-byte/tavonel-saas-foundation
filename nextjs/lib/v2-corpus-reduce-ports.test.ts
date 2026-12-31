import { beforeEach, describe, expect, it, vi } from "vitest";

const queue = vi.hoisted(() => ({ enqueue: vi.fn(), read: vi.fn(), parts: vi.fn() }));
vi.mock("./compile-job-store", async (original) => ({
  ...await original<typeof import("./compile-job-store")>(),
  enqueueCompileJob: queue.enqueue,
  readCompileJob: queue.read,
  readCorpusParts: queue.parts,
}));

const review = vi.hoisted(() => ({ load: vi.fn(), gate: vi.fn() }));
vi.mock("./r2-objects", async (original) => ({
  ...await original<typeof import("./r2-objects")>(), getWorkspaceCollectionCandidate: review.load,
}));
vi.mock("./r2-synthetic-canary", () => ({ readR2SignerEnv: () => ({ bucket: "test" }) }));
vi.mock("./review-clearance-store", () => ({ gateStoredCandidate: review.gate }));

import { WORKSPACE_RUNNABLE_COMPILE_LIMIT } from "./compile-job-store";
import { planCorpusReduce } from "./v2-corpus-reduce";
import {
  countRunnable, createCorpusReducePorts, freeCompileSlots, readCorpusTombstones, readShardReviewGate, RESERVE_INTERACTIVE_SLOTS,
} from "./v2-corpus-reduce-ports";
import { runCorpusReduceTurn } from "./v2-corpus-reduce-runner";

const env = { TAVONEL_CORPUS_REDUCE: "true" };
const actor = { createdByUserId: "11111111-1111-4111-8111-111111111111", authorizationRevision: 3, connectorViewerEnabled: false };

/** PostgREST that serves `tables` one page at a time and records the queries. */
function rest(tables: Record<string, unknown[]>) {
  const paths: string[] = [];
  const request = async (path: string) => {
    paths.push(path);
    const url = new URL(path, "http://db");
    const rows = tables[url.pathname.split("/").pop()!];
    if (!rows) return new Response("down", { status: 500 });
    return new Response(JSON.stringify(rows.slice(Number(url.searchParams.get("offset")))));
  };
  return { request, paths, options: { env, request } };
}
const jobs = (n: number) => Array.from({ length: n }, (_, i) => ({ job_id: `cjob-${i}` }));

beforeEach(() => {
  queue.enqueue.mockReset().mockResolvedValue({ ok: true, value: { jobId: "cjob-new", state: "preflight", created: true } });
  queue.read.mockReset();
  queue.parts.mockReset().mockResolvedValue({ ok: false, code: "COMPILE_JOB_NOT_FOUND" });
});

describe("corpus_reduce capacity", () => {
  it("counts every holding job of the workspace, whatever created it", async () => {
    const db = rest({ foundation_compile_jobs: jobs(20) });
    expect(await countRunnable("pilot-abc", db.options)).toBe(20);
    const query = new URL(db.paths[0], "http://db").searchParams;
    expect(query.get("workspace_key")).toBe("eq.pilot-abc");
    expect(query.get("state")).toMatch(/^not\.in\.\(.*review_required.*\)$/);
    expect(query.get("corpus_id")).toBeNull();
    expect(await freeCompileSlots("pilot-abc", db.options)).toBe(0);
  });

  it.each([[0, 18], [17, 1], [18, 0], [22, 0]])(
    "keeps the interactive reserve free of corpus builds with %i running", async (running, free) => {
      expect([WORKSPACE_RUNNABLE_COMPILE_LIMIT, RESERVE_INTERACTIVE_SLOTS]).toEqual([22, 4]);
      const db = rest({ foundation_compile_jobs: jobs(running) });
      expect(await freeCompileSlots("pilot-abc", db.options)).toBe(free);
    });

  it("answers null and no free slot when unreadable or off", async () => {
    const db = rest({});
    expect(await countRunnable("pilot-abc", db.options)).toBeNull();
    expect(await freeCompileSlots("pilot-abc", db.options)).toBe(0);
    const off = rest({ foundation_compile_jobs: [] });
    expect(await countRunnable("pilot-abc", { env: {}, request: off.request })).toBeNull();
    expect(off.paths).toEqual([]);
  });

  it.each([[16, 2], [18, 0], [30, 0]])("enqueues only up to 18 of the 22 slots with %i already running", async (running, expected) => {
    expect(WORKSPACE_RUNNABLE_COMPILE_LIMIT).toBe(22);
    const plan = planCorpusReduce({
      workspaceKey: "pilot-abc", corpusId: "corpus-test",
      documents: Array.from({ length: 60 }, (_, i) => ({
        documentId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, documentSha256: "a".repeat(64),
        regionCount: 1, inputBytes: 10,
      })),
    }, { env: env as unknown as NodeJS.ProcessEnv });
    const row = { corpus_id: "corpus-test", version: 1, plan, digest: plan.root.digest, shard_count: plan.shards.length, status: "planned", updated_at: "" };
    const db = rest({ foundation_compile_jobs: jobs(running), v2_corpus_reduce_plans: [row] });
    const ports = createCorpusReducePorts({
      workspaceKey: "pilot-abc", corpusId: "corpus-test", actor, options: db.options,
      activate: async () => ({ ok: true, version: 2 }),
    });
    // The save is not what is under test.
    ports.save = async () => ({ ok: true, value: { version: 2 } });
    expect(await runCorpusReduceTurn(ports, { env: env as unknown as NodeJS.ProcessEnv }))
      .toMatchObject({ outcome: "progress", enqueued: expected });
    expect(queue.enqueue).toHaveBeenCalledTimes(expected);
    if (expected) {
      expect(queue.enqueue.mock.calls[0][0]).toMatchObject({ ...actor, workspaceKey: "pilot-abc", buildKey: plan.shards[0].buildKey });
    }
  });

  it("refuses to save another corpus's plan through bound ports", async () => {
    const db = rest({ v2_corpus_reduce_plans: [] });
    const ports = createCorpusReducePorts({
      workspaceKey: "pilot-abc", corpusId: "corpus-test", actor, options: db.options, activate: async () => ({ ok: true, version: 1 }),
    });
    const plan = planCorpusReduce({ workspaceKey: "pilot-abc", corpusId: "corpus-other", documents: [] },
      { env: env as unknown as NodeJS.ProcessEnv });
    expect(await ports.save({ plan, status: "planned", expectedVersion: 0 })).toEqual({ ok: false, code: "V2_STORE_INPUT_INVALID" });
    expect(db.paths).toEqual([]);
  });
});

describe("corpus_reduce tombstones", () => {
  it("names upload documents, connector sources and the documents bound to them", async () => {
    const db = rest({
      source_deletion_tombstones: [{ source_id: "doc-upload", document_id: "doc-upload" }, { source_id: "src-gone", document_id: null }],
      connector_document_bindings: [{ source_id: "src-gone", document_id: "doc-bound" }, { source_id: "src-live", document_id: "doc-live" }],
    });
    const result = await readCorpusTombstones("pilot-abc", db.options);
    expect(result.ok && [...result.value].sort()).toEqual(["doc-bound", "doc-upload", "src-gone"]);
  });

  it("refuses rather than answering a partial set", async () => {
    const db = rest({ source_deletion_tombstones: [{ source_id: "src-gone", document_id: null }] });
    expect(await readCorpusTombstones("pilot-abc", db.options)).toEqual({ ok: false, code: "V2_STORE_FAILED" });
  });
});

describe("corpus_reduce part reuse", () => {
  const part = (documentIds: string[], extra: object = {}) =>
    ({ jobId: "cjob-part", state: "preflight", compilationMode: "document_batch", documentIds, ...extra });
  const shard = { documentIds: ["a", "b"], buildKey: `build-${"a".repeat(32)}` };
  const stored = (run?: object) => ({
    corpus_id: "corpus-x", version: 1, status: "planned", updated_at: "", digest: "d", shard_count: 0,
    plan: { schemaVersion: 1, workspaceKey: "pilot-abc", corpusId: "corpus-x", root: { digest: "d" }, shards: [], run },
  });
  const ports = async (run?: object) => {
    const db = rest({ v2_corpus_reduce_plans: [stored(run)] });
    const built = createCorpusReducePorts({ workspaceKey: "pilot-abc", corpusId: "corpus-x", actor, options: db.options });
    expect((await built.load()).ok).toBe(true);
    return built;
  };
  const answer = (value: unknown[]) => queue.parts.mockResolvedValue({ ok: true, value });

  it("takes the part job holding exactly the shard's documents, every time it is asked", async () => {
    answer([part(["b", "a"])]);
    const built = await ports({ shards: {} });
    for (let i = 0; i < 2; i += 1) {
      expect(await built.enqueue(shard)).toEqual({ ok: true, value: { jobId: "cjob-part" } });
    }
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("leaves a cancelled part cancelled", async () => {
    answer([part(["a", "b"], { state: "cancelled" })]);
    expect(await (await ports()).enqueue(shard)).toEqual({ ok: true, value: { jobId: "cjob-part" } });
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ["a failed part", [part(["a", "b"], { state: "failed" })], undefined],
    ["a whole-collection job", [part(["a", "b"], { compilationMode: "global_collection" })], undefined],
    ["a part with more documents", [part(["a", "b", "c"])], undefined],
    ["a part with fewer documents", [part(["a"])], undefined],
    ["an already published corpus", [part(["a", "b"])], { shards: {}, active: { revision: "r", worldSetIds: [], collectionIds: [] } }],
  ])("compiles the shard itself beside %s", async (_name, parts, run) => {
    answer(parts);
    await (await ports(run)).enqueue(shard);
    expect(queue.enqueue).toHaveBeenCalledWith({ ...actor, workspaceKey: "pilot-abc", ...shard });
  });

  it("enqueues nothing while the parts cannot be read", async () => {
    queue.parts.mockResolvedValue({ ok: false, code: "COMPILE_JOB_STORE_READ_FAILED" });
    expect(await (await ports()).enqueue(shard)).toEqual({ ok: false, code: "COMPILE_JOB_STORE_READ_FAILED" });
    expect(queue.enqueue).not.toHaveBeenCalled();
  });
});

describe("corpus_reduce review gate", () => {
  const job = { jobId: `cjob-${"a".repeat(32)}`, collectionId: `collection-${"b".repeat(32)}` };
  const digest = `sha256:${"c".repeat(64)}`;
  const db = () => rest({ foundation_compile_jobs: [{ candidate_manifest_digest: digest }] });
  const answer = (verdict: unknown) => review.gate.mockResolvedValue({ artifact: { manifestDigest: digest }, verdict });

  beforeEach(() => {
    review.load.mockReset().mockResolvedValue({ ok: true, json: {} });
    review.gate.mockReset();
  });

  it("asks the activation gate about the job's own candidate", async () => {
    answer({ open: true, cleared: [] });
    const store = db();
    expect(await readShardReviewGate("pilot-abc", job, store.options)).toBe("cleared");
    expect(new URL(store.paths[0]!, "http://db").searchParams.get("job_id")).toBe(`eq.${job.jobId}`);
    expect(review.load.mock.calls[0]![2]).toContain(`${job.collectionId}/${"c".repeat(64)}/candidate-world.json`);
    expect(review.gate).toHaveBeenCalledWith("pilot-abc", job.collectionId, {});
  });

  it.each([
    ["WORLD_CANDIDATE_REVIEW_OPEN", "open"], ["WORLD_CANDIDATE_REVIEW_DEFECT", "defect"],
    ["WORLD_CANDIDATE_NOT_PROMOTABLE", "defect"], ["WORLD_CANDIDATE_REVIEW_UNAVAILABLE", "unreadable"],
  ])("reads %s as %s", async (code, expected) => {
    answer({ open: false, code });
    expect(await readShardReviewGate("pilot-abc", job, db().options)).toBe(expected);
  });

  it("never clears what it could not read", async () => {
    answer({ open: true, cleared: [] });
    review.load.mockResolvedValueOnce({ ok: false, code: "GET_FAILED" });
    expect(await readShardReviewGate("pilot-abc", job, db().options)).toBe("unreadable");
    expect(await readShardReviewGate("pilot-abc", job, rest({ foundation_compile_jobs: [] }).options)).toBe("unreadable");
    expect(await readShardReviewGate("pilot-abc", job, rest({}).options)).toBe("unreadable");
    review.gate.mockResolvedValueOnce({ artifact: { manifestDigest: `sha256:${"d".repeat(64)}` }, verdict: { open: true } });
    expect(await readShardReviewGate("pilot-abc", job, db().options)).toBe("unreadable");
  });
});
