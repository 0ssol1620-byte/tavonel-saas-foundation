import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compileIdempotencyKey, enqueueCompileJob, WORKSPACE_RUNNABLE_COMPILE_LIMIT } from "./compile-job-store";
import {
  applyCorpusDelta, buildCorpusManifest, corpusWorldSetId, planCorpusReduce, projectCorpusWorlds,
  removedCorpusWorldSetIds, type CorpusDocument, type CorpusPlan,
} from "./v2-corpus-reduce";
import { planShardEnqueue, RESERVE_INTERACTIVE_SLOTS } from "./v2-corpus-reduce-dispatch";

const ON = { env: { TAVONEL_CORPUS_REDUCE: "true" } as unknown as NodeJS.ProcessEnv };
const OFF = { env: {} as NodeJS.ProcessEnv };
const WORKSPACE = "pilot-abc";
const USER = "00000000-0000-4000-8000-00000000000a";
const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const document = (i: number, over: Partial<CorpusDocument> = {}): CorpusDocument => ({
  documentId: id(i), documentSha256: sha(`v1-${i}`), regionCount: 10, inputBytes: 1_000,
  sourceId: "source-a", issuer: "Issuer", fiscalPeriod: "FY2026", ...over,
});
const documents = (count: number) => Array.from({ length: count }, (_, i) => document(i));
const plan = (docs: CorpusDocument[]) => planCorpusReduce({ workspaceKey: WORKSPACE, corpusId: "corpus-test", documents: docs }, ON);
const none: ReadonlySet<string> = new Set();

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("corpus manifest", () => {
  it("is the same for any order and leaves out tombstoned documents by document or source id", () => {
    const docs = [document(3), document(1, { sourceId: "GONE-source" }), document(2), document(0)];
    const tombstonedIds = new Set([id(2).toUpperCase(), "gone-source"]);
    const built = buildCorpusManifest({ documents: docs, tombstonedIds }, ON);
    expect(built.documents.map((doc) => doc.documentId)).toEqual([id(0), id(3)]);
    expect(built.tombstonedDocumentIds).toEqual([id(1), id(2)]);
    expect(buildCorpusManifest({ documents: [...docs].reverse(), tombstonedIds }, ON)).toEqual(built);
    // A second entry of a tombstoned document does not bring it back.
    const twice = buildCorpusManifest({ documents: [...docs, document(1, { sourceId: null })], tombstonedIds }, ON);
    expect(twice.tombstonedDocumentIds).toEqual([id(1), id(2)]);
    expect(plan(built.documents).root.docCount).toBe(2);
  });

  it("refuses bad metadata, a missing tombstone set and a closed flag", () => {
    expect(() => buildCorpusManifest({ documents: [document(1, { documentSha256: "" })], tombstonedIds: none }, ON))
      .toThrow("invalid_corpus_document");
    expect(() => buildCorpusManifest({ documents: [], tombstonedIds: undefined as unknown as Set<string> }, ON))
      .toThrow("invalid_corpus_tombstones");
    expect(() => buildCorpusManifest({ documents: [], tombstonedIds: none }, OFF)).toThrow("CORPUS_REDUCE_DISABLED");
  });
});

describe("shard enqueue dispatch", () => {
  const large = plan(documents(840 * 12));

  it("hands out 840 shards in slot order without passing the workspace limit, each exactly once", () => {
    expect(WORKSPACE_RUNNABLE_COMPILE_LIMIT).toBe(22);
    expect(large.shards).toHaveLength(840);
    const submitted = new Set<string>();
    const order: string[] = [];
    for (;;) {
      const next = planShardEnqueue({ plan: large, submittedBuildKeys: submitted, runnableCount: 0 }, ON);
      if (next.batch.length === 0) break;
      expect(next.batch.length).toBeLessThanOrEqual(22 - RESERVE_INTERACTIVE_SLOTS);
      expect(next.batch.length + next.remaining.length).toBe(840 - submitted.size);
      for (const item of next.batch) {
        submitted.add(item.buildKey);
        order.push(item.shardKey);
      }
    }
    expect(order).toEqual(large.shards.map((shard) => shard.shardKey));
  });

  it("counts compiles already running", () => {
    const sizes = (runnableCount: number) =>
      planShardEnqueue({ plan: large, submittedBuildKeys: none, runnableCount }, ON).batch.length;
    expect([sizes(0), sizes(16), sizes(18), sizes(22), sizes(500)]).toEqual([18, 2, 0, 0, 0]);
    for (const bad of [-1, 1.5, Number.NaN, undefined as unknown as number]) {
      expect(() => sizes(bad)).toThrow("invalid_runnable_count");
    }
  });

  it("rejects an over-budget shard instead of queueing it", () => {
    const built = plan([document(1), document(2, { regionCount: 9_999, issuer: "Other" })]);
    const next = planShardEnqueue({ plan: built, submittedBuildKeys: none, runnableCount: 0 }, ON);
    expect(next.batch.map((item) => item.documentIds)).toEqual([[id(1)]]);
    expect(next.remaining).toEqual([]);
    expect(next.rejected).toEqual([expect.objectContaining({ reason: "over_budget" })]);
  });

  it("refuses while the flag is off", () => {
    expect(() => planShardEnqueue({ plan: large, submittedBuildKeys: none, runnableCount: 0 }, OFF))
      .toThrow("CORPUS_REDUCE_DISABLED");
  });
});

describe("world set cleanup", () => {
  it("names exactly the level-1 sets that are gone", () => {
    const before = plan(documents(9 * 12)); // 9 shards: two level-1 nodes and a root above them
    const after = applyCorpusDelta(before, { remove: before.shards[8].documents.map((doc) => doc.documentId) }, ON).plan;
    const sets = (p: CorpusPlan) =>
      projectCorpusWorlds(p, new Map(), "2026-12-30T00:00:00Z", ON).worldSets.map((set) => set.worldSetId);
    const removed = removedCorpusWorldSetIds(before, after, ON);
    expect(removed).toEqual(sets(before).filter((setId) => !sets(after).includes(setId)));
    expect(removed).toEqual([corpusWorldSetId(before.nodes.filter((node) => node.level === 1)[1].nodeKey)]);
    expect(removedCorpusWorldSetIds(before, before, ON)).toEqual([]);
    expect(() => removedCorpusWorldSetIds(before, { ...after, corpusId: "other" }, ON)).toThrow("corpus_plan_mismatch");
    expect(() => removedCorpusWorldSetIds(before, after, OFF)).toThrow("CORPUS_REDUCE_DISABLED");
  });
});

describe("buildKey in the compile identity", () => {
  const ids = [id(1), id(2)];
  const buildKey = plan(documents(2)).shards[0].buildKey;
  const changed = plan([document(0, { documentSha256: sha("v2") }), document(1)]).shards[0].buildKey;
  const slot = { corpusId: "corpus-x", batchIndex: 0 };
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");

  it("leaves keys without a buildKey as they were, and separates content", () => {
    expect(compileIdempotencyKey(WORKSPACE, ids))
      .toBe(hash(`compile-identity/2\nstandalone\n${WORKSPACE}\n${ids.join("\n")}`));
    expect(compileIdempotencyKey(WORKSPACE, ids, slot))
      .toBe(hash(`compile-identity/2\ncorpus-part\n${WORKSPACE}\ncorpus-x\n0\n${ids.join("\n")}`));
    const keys = [undefined, buildKey, changed].flatMap((key) =>
      [compileIdempotencyKey(WORKSPACE, ids, undefined, key), compileIdempotencyKey(WORKSPACE, ids, slot, key)]);
    expect(new Set(keys).size).toBe(6);
    expect(compileIdempotencyKey(WORKSPACE, [...ids].reverse(), undefined, buildKey)).toBe(keys[2]);
  });

  function stubStore() {
    const sent: string[] = [];
    vi.stubEnv("TAVONEL_COMPILE_JOB_AUTHORITY_VERSION", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "x".repeat(64));
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes("/foundation_compile_jobs?")) return new Response("[]", { status: 200 });
      const body = JSON.parse(String(init?.body)) as { p_idempotency_key: string };
      sent.push(body.p_idempotency_key);
      return new Response(JSON.stringify([{ job_id: "cjob-1", state: "preflight", created: true }]), { status: 200 });
    });
    return sent;
  }
  const input = { workspaceKey: WORKSPACE, createdByUserId: USER, authorizationRevision: 1, connectorViewerEnabled: false, documentIds: ids };

  it("enqueues under the content key when the flag is on", async () => {
    const sent = stubStore();
    vi.stubEnv("TAVONEL_CORPUS_REDUCE", "true");
    expect((await enqueueCompileJob({ ...input, buildKey })).ok).toBe(true);
    expect(sent).toEqual([compileIdempotencyKey(WORKSPACE, ids, undefined, buildKey)]);
  });

  it("refuses a buildKey it cannot honour, writing nothing", async () => {
    const sent = stubStore();
    const refused = { ok: false, code: "COMPILE_JOB_SCOPE_INVALID" };
    expect(await enqueueCompileJob({ ...input, buildKey })).toEqual(refused); // flag off
    vi.stubEnv("TAVONEL_CORPUS_REDUCE", "true");
    for (const extra of [
      { buildKey: "" }, { buildKey: "build-xyz" }, { buildKey, approvedPlan: true as const },
      { buildKey, rerunOfJobId: `cjob-${"a".repeat(32)}` },
    ]) expect(await enqueueCompileJob({ ...input, ...extra })).toEqual(refused);
    expect(sent).toEqual([]);
  });
});
