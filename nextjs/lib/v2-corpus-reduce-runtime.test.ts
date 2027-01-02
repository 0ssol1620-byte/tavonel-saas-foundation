/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { corpusIdFor } from "./corpus-id";

const readCorpusParts = vi.fn<(...args: any[]) => any>();
const enqueueCompileJob = vi.fn<(...args: any[]) => any>();
const readCompileAuthorization = vi.fn<(...args: any[]) => any>();
const classifyCompileJobSources = vi.fn<(...args: any[]) => any>();
const listImmutableWorkspaceObjects = vi.fn<(...args: any[]) => any>();
const getWorkspaceOcrJson = vi.fn<(...args: any[]) => any>();
const getWorkspaceMembership = vi.fn<(...args: any[]) => any>();
const supabaseAdminRequest = vi.fn<(...args: any[]) => any>();

vi.mock("./compile-job-store", async (original) => ({
  ...(await original<typeof import("./compile-job-store")>()), readCorpusParts, enqueueCompileJob,
}));
vi.mock("./collection-compile-run", async (original) => ({
  ...(await original<typeof import("./collection-compile-run")>()), readCompileAuthorization,
}));
vi.mock("./compile-job-authority", async (original) => ({
  ...(await original<typeof import("./compile-job-authority")>()), classifyCompileJobSources,
}));
/** The refusal objects, by corpus. */
const refusals = new Map<string, unknown>();
vi.mock("./r2-objects", async (original) => ({
  ...(await original<typeof import("./r2-objects")>()), listImmutableWorkspaceObjects, getWorkspaceOcrJson,
  getCorpusRefusalJson: async (_env: unknown, ws: string, corpus: string) => refusals.has("unreadable")
    ? { ok: false, code: "GET_FAILED" } : refusals.has(`${ws}/${corpus}`)
      ? { ok: true, json: refusals.get(`${ws}/${corpus}`) } : { ok: false, code: "NOT_FOUND" },
  putCorpusRefusalJson: async (_env: unknown, ws: string, corpus: string, value: unknown) => {
    refusals.set(`${ws}/${corpus}`, value);
    return { ok: true };
  },
}));
const alertCorpusReduceBlocked = vi.fn<(...args: any[]) => any>();
vi.mock("./operations-alert-triggers", () => ({ alertCorpusReduceBlocked }));
vi.mock("./r2-synthetic-canary", () => ({ readR2SignerEnv: () => ({ bucket: "test" }) }));
vi.mock("./workspace-membership", () => ({ getWorkspaceMembership }));
const runCorpusRetrievalIndex = vi.fn<(...args: any[]) => any>();
vi.mock("./v2-corpus-reduce-retrieval", () => ({ runCorpusRetrievalIndex }));
// Set only by the test that needs a job outcome of its own; every other test runs the real job.
const jobAnswer = vi.fn<(...args: any[]) => any>();
vi.mock("./v2-corpus-reduce-job", async (original) => {
  const actual = await original<typeof import("./v2-corpus-reduce-job")>();
  return {
    ...actual,
    runCorpusReduceJob: async (...args: Parameters<typeof actual.runCorpusReduceJob>) =>
      jobAnswer() ?? actual.runCorpusReduceJob(...args),
  };
});
vi.mock("./supabase-admin", () => ({ readSupabaseAdminConfig: () => ({ url: "https://db.test" }), supabaseAdminRequest }));

const { readCorpusDocuments, resolveCorpusCompileActor, runCorpusReduceTick } = await import("./v2-corpus-reduce-runtime");

const WORKSPACE = "pilot-abc";
const OWNER = "11111111-1111-4111-8111-111111111111";
const DOCS = ["aaaaaaaa-0000-4000-8000-000000000001", "aaaaaaaa-0000-4000-8000-000000000002"];
const CORPUS = corpusIdFor(WORKSPACE, DOCS);
const candidate = { workspaceKey: WORKSPACE, corpusId: CORPUS };
const version = (index: number) => String(index + 1).repeat(64);
const prefix = (index: number) => `immutable/${WORKSPACE}/${WORKSPACE}/${DOCS[index]}/${version(index)}`;

const ocr = (index: number) => ({
  schemaVersion: "tavonel.ocr_result.v2", text: "hello", pageCount: 1,
  inputSha256: `sha256:${version(index)}`, sourceImmutableKey: `${prefix(index)}/sanitized.pdf`,
  regions: [{
    regionId: "r1", pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph", text: "hello",
    bbox1000: [0, 0, 10, 10], confidence: 0.9, authority: "unknown",
  }],
});

/** PostgREST by table: `rows` answers the first page, then the empty page that ends a walk. */
let tables: Record<string, unknown[]>;

beforeEach(() => {
  vi.clearAllMocks();
  refusals.clear();
  vi.stubEnv("TAVONEL_CORPUS_REDUCE", "true");
  vi.spyOn(console, "error").mockImplementation(() => {});
  tables = { foundation_workspace_members: [{ user_id: OWNER }] };
  supabaseAdminRequest.mockImplementation(async (_config: unknown, path: string) => {
    const table = /\/rest\/v1\/([a-z0-9_]+)/.exec(path)![1]!;
    const offset = Number(new URL(path, "https://db.test").searchParams.get("offset") ?? "0");
    return new Response(JSON.stringify(offset > 0 ? [] : tables[table] ?? []));
  });
  getWorkspaceMembership.mockResolvedValue({ ok: true, membership: { role: "owner", state: "active", authorizationRevision: 7 } });
  readCorpusParts.mockResolvedValue({ ok: true, value: [{ documentIds: DOCS }] });
  classifyCompileJobSources.mockResolvedValue({ ok: true, scope: "direct_upload" });
  readCompileAuthorization.mockResolvedValue({ ok: true });
  listImmutableWorkspaceObjects.mockResolvedValue({
    ok: true,
    objects: DOCS.flatMap((_, index) => ["sanitized.pdf", "ocr.json"].map((name) => ({ key: `${prefix(index)}/${name}`, size: 10 }))),
  });
  getWorkspaceOcrJson.mockImplementation(async (_env: unknown, _ws: string, key: string) =>
    ({ ok: true, json: ocr(key.includes(DOCS[0]!) ? 0 : 1), byteLength: 1 }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("corpus_reduce compile actor", () => {
  it("is the active owner at the membership's current revision", async () => {
    expect(await resolveCorpusCompileActor(WORKSPACE))
      .toEqual({ createdByUserId: OWNER, authorizationRevision: 7, connectorViewerEnabled: false });
    expect(supabaseAdminRequest.mock.calls[0]![1]).toContain("role=eq.owner&state=eq.active");
  });

  it("is nobody without exactly one valid active owner", async () => {
    for (const owners of [[], [{ user_id: OWNER }, { user_id: OWNER }], [{ user_id: "nope" }]]) {
      tables.foundation_workspace_members = owners;
      expect(await resolveCorpusCompileActor(WORKSPACE)).toBeNull();
    }
    tables.foundation_workspace_members = [{ user_id: OWNER }];
    for (const answer of [
      { ok: false, code: "WORKSPACE_MEMBERSHIP_READ_FAILED" },
      { ok: true, membership: null },
      { ok: true, membership: { role: "owner", state: "revoked", authorizationRevision: 8 } },
      { ok: true, membership: { role: "member", state: "active", authorizationRevision: 8 } },
    ]) {
      getWorkspaceMembership.mockResolvedValueOnce(answer);
      expect(await resolveCorpusCompileActor(WORKSPACE)).toBeNull();
    }
  });
});

describe("corpus_reduce documents", () => {
  it("measures each document from its stored reading", async () => {
    const result = await readCorpusDocuments(candidate);
    if (!result.ok) throw new Error(result.code);
    expect(result.value).toEqual(DOCS.map((documentId, index) => ({
      documentId, documentSha256: version(index), regionCount: 1, inputBytes: expect.any(Number),
    })));
    expect(result.value[0]!.inputBytes).toBeGreaterThan(200);
  });

  it("drops a tombstoned document before reading anything of it", async () => {
    tables.source_deletion_tombstones = [{ source_id: DOCS[1]!.toUpperCase(), document_id: DOCS[1] }];
    const result = await readCorpusDocuments(candidate);
    expect(result).toMatchObject({ ok: true, value: [{ documentId: DOCS[0] }] });
    expect(getWorkspaceOcrJson).toHaveBeenCalledTimes(1);
    expect(classifyCompileJobSources).toHaveBeenCalledWith({ workspaceKey: WORKSPACE, documentIds: [DOCS[0]] });

    tables.source_deletion_tombstones = DOCS.map((id) => ({ source_id: id, document_id: id }));
    getWorkspaceOcrJson.mockClear();
    expect(await readCorpusDocuments(candidate)).toEqual({ ok: true, value: [] });
    expect(getWorkspaceOcrJson).not.toHaveBeenCalled();
  });

  it("refuses rather than answering with part of the corpus", async () => {
    const refused = { ok: false, code: "V2_STORE_FAILED" };
    // A part that was never written: what is left does not hash back to the corpus id.
    readCorpusParts.mockResolvedValueOnce({ ok: true, value: [{ documentIds: [DOCS[0]] }] });
    expect(await readCorpusDocuments(candidate)).toEqual(refused);
    readCorpusParts.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_NOT_FOUND" });
    expect(await readCorpusDocuments(candidate)).toEqual(refused);
    classifyCompileJobSources.mockResolvedValueOnce({ ok: true, scope: "connector" });
    expect(await readCorpusDocuments(candidate)).toEqual(refused);
    readCompileAuthorization.mockResolvedValueOnce({ ok: false, code: "CUSTOMER_DATA_NOT_ENABLED" });
    expect(await readCorpusDocuments(candidate)).toEqual(refused);
    getWorkspaceOcrJson.mockResolvedValueOnce({ ok: false, code: "GET_FAILED" });
    expect(await readCorpusDocuments(candidate)).toEqual(refused);
    expect(await readCorpusDocuments(candidate, { deadline: 0 })).toEqual(refused);
  });

  it("reads nothing while the flag is off", async () => {
    vi.stubEnv("TAVONEL_CORPUS_REDUCE", "");
    expect(await readCorpusDocuments(candidate)).toEqual({ ok: false, code: "V2_STORE_DISABLED" });
    expect(await runCorpusReduceTick()).toEqual({ outcome: "disabled" });
    expect(readCorpusParts).not.toHaveBeenCalled();
    expect(supabaseAdminRequest).not.toHaveBeenCalled();
  });
});

describe("corpus_reduce tick", () => {
  it("leaves a corpus alone when no owner can be named", async () => {
    tables.foundation_workspace_members = [];
    const result = await runCorpusReduceTick({ mode: "sync", only: candidate });
    expect(result).toEqual({ outcome: "ran", corpora: [{ ...candidate, turns: 0, outcome: "skipped" }] });
    expect(readCorpusParts).not.toHaveBeenCalled();
    expect(enqueueCompileJob).not.toHaveBeenCalled();
  });

  it("hands a corpus it has just activated to the retrieval index step, on a plain tick only", async () => {
    const activated = { ...candidate, turns: 1, outcome: "active" };
    jobAnswer.mockReturnValueOnce({ outcome: "ran", corpora: [activated] });
    runCorpusRetrievalIndex.mockResolvedValueOnce({ outcome: "ran", counts: { progress: 1 } });
    expect(await runCorpusReduceTick({ deadline: Date.now() + 30_000 }))
      .toMatchObject({ retrievalIndex: { outcome: "ran", counts: { progress: 1 } } });
    expect(runCorpusRetrievalIndex).toHaveBeenCalledWith(expect.objectContaining({
      prefer: [activated], resolveActor: resolveCorpusCompileActor,
    }));
    runCorpusRetrievalIndex.mockClear();
    await runCorpusReduceTick({ mode: "sync", only: candidate });
    expect(runCorpusRetrievalIndex).not.toHaveBeenCalled();
  });

  it.each([
    ["takes the part's job for its shard", "preflight", 0],
    ["enqueues the shard as the owner when the part failed", "failed", 1],
  ])("plans a named corpus and %s", async (_name, state, enqueues) => {
    const jobId = `cjob-${"b".repeat(32)}`;
    readCorpusParts.mockResolvedValue({ ok: true,
      value: [{ jobId, state, compilationMode: "document_batch", batchIndex: 0, documentIds: DOCS }] });
    // What the runner reads back for whichever job it holds: still on its way.
    tables.foundation_compile_jobs = [{ state: "preflight", document_ids: DOCS }];
    let saved: any = null;
    const answer = supabaseAdminRequest.getMockImplementation()!;
    supabaseAdminRequest.mockImplementation(async (config: unknown, path: string, init?: RequestInit) => {
      if (!path.includes("v2_corpus_reduce_plans")) return answer(config, path, init);
      if (init?.method === "POST" || init?.method === "PATCH") {
        saved = { corpus_id: CORPUS, ...saved, ...JSON.parse(String(init.body)) };
        return new Response(JSON.stringify([saved]));
      }
      const offset = Number(new URL(path, "https://db.test").searchParams.get("offset") ?? "0");
      return new Response(JSON.stringify(saved && offset === 0 ? [saved] : []));
    });
    enqueueCompileJob.mockResolvedValue({ ok: true, value: { jobId: `cjob-${"a".repeat(32)}`, state: "draft", created: true } });

    const result = await runCorpusReduceTick({ mode: "sync", only: candidate });
    expect(result).toMatchObject({ outcome: "ran", corpora: [{ sync: "planned" }] });
    expect(enqueueCompileJob).toHaveBeenCalledTimes(enqueues);
    const runs = Object.values(saved.plan.run.shards) as { jobId: string }[];
    expect(runs.map((run) => run.jobId)).toEqual([enqueues ? `cjob-${"a".repeat(32)}` : jobId]);
    if (enqueues) expect(enqueueCompileJob).toHaveBeenCalledWith(expect.objectContaining({
      workspaceKey: WORKSPACE, createdByUserId: OWNER, authorizationRevision: 7, documentIds: DOCS,
      buildKey: expect.stringMatching(/^build-/),
    }));
  });
});

describe("corpus_reduce plain tick auto-sync", () => {
  type Plan = { corpus_id: string; workspace_key: string; status: string; version: number; [column: string]: unknown };
  let plans: Plan[];
  let writes: string[];

  beforeEach(() => {
    plans = [];
    writes = [];
    // Enough of PostgREST for the filters these reads use. Part 0 of the one corpus compile is always there.
    supabaseAdminRequest.mockImplementation(async (_config: unknown, path: string, init?: RequestInit) => {
      const url = new URL(path, "https://db.test");
      const table = url.pathname.split("/").at(-1)!;
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const matches = (row: Record<string, unknown>) => [...url.searchParams].every(([column, filter]) => {
        if (["select", "order", "limit", "offset", "on_conflict"].includes(column)) return true;
        const value = String(row[column]);
        if (filter.startsWith("eq.")) return value === filter.slice(3);
        if (filter.startsWith("gte.")) return value >= filter.slice(4);
        if (filter.startsWith("in.(")) return filter.slice(4, -1).split(",").includes(value);
        return true;
      });
      if (table === "v2_corpus_reduce_plans" && (init?.method === "POST" || init?.method === "PATCH")) {
        writes.push(init.method);
        const written = JSON.parse(String(init.body));
        if (init.method === "POST") plans.push(written);
        else Object.assign(plans.find(matches)!, written);
        return new Response(JSON.stringify([written]));
      }
      const rows = table === "v2_corpus_reduce_plans" ? plans.filter(matches)
        : table === "foundation_compile_jobs" && url.searchParams.has("batch_index")
          ? [{ workspace_key: WORKSPACE, corpus_id: CORPUS, batch_index: 0 }].filter(matches)
          : tables[table] ?? [];
      return new Response(JSON.stringify(offset > 0 ? [] : rows));
    });
  });

  const autoSync = async () => {
    const result = await runCorpusReduceTick();
    if (result.outcome !== "ran" || result.autoSync?.outcome !== "ran") throw new Error(JSON.stringify(result));
    return result.autoSync.corpora;
  };

  it("writes the first plan of an unplanned corpus and enqueues nothing yet", async () => {
    expect(await autoSync()).toEqual([{ ...candidate, reason: "enroll", sync: "planned" }]);
    expect(plans).toMatchObject([{ corpus_id: CORPUS, status: "planned", version: 1 }]);
    expect(enqueueCompileJob).not.toHaveBeenCalled();
  });

  it("re-plans an invalidated row, and a ready or failed one only when its documents changed", async () => {
    plans = [{ workspace_key: WORKSPACE, corpus_id: CORPUS, status: "invalidated", version: 4, plan: null }];
    expect(await autoSync()).toEqual([{ ...candidate, reason: "resync", sync: "planned" }]);
    expect(plans[0]).toMatchObject({ status: "planned", version: 5 });

    for (const status of ["ready", "failed"]) {
      plans[0]!.status = status;
      tables.source_deletion_tombstones = [];
      writes = [];
      expect(await autoSync()).toEqual([{ ...candidate, reason: "resync", sync: "unchanged" }]);
      expect(writes).toEqual([]);
    }

    tables.source_deletion_tombstones = [{ source_id: DOCS[1], document_id: DOCS[1] }];
    expect(await autoSync()).toEqual([{ ...candidate, reason: "resync", sync: "planned" }]);
    expect(plans[0]).toMatchObject({ status: "planned", version: 6 });
  });

  it("plans a new corpus before old plans can use up the budget", async () => {
    const order: string[] = [];
    jobAnswer.mockImplementationOnce(() => {
      order.push(`build after ${plans.length} plan`);
      return { outcome: "ran", corpora: [] };
    });
    expect(await autoSync()).toEqual([{ ...candidate, reason: "enroll", sync: "planned" }]);
    expect(order).toEqual(["build after 1 plan"]);
  });

  it("tries a first plan that did not fit its share again after the builds", async () => {
    getWorkspaceOcrJson.mockResolvedValueOnce({ ok: false, code: "GET_FAILED" });
    expect(await autoSync()).toEqual([{ ...candidate, reason: "enroll", sync: "planned" }]);
    expect(writes).toEqual(["POST"]);
  });

  it("writes nothing without an owner", async () => {
    tables.foundation_workspace_members = [];
    expect(await autoSync()).toEqual([{ ...candidate, reason: "enroll", sync: "skipped" }]);
    expect(readCorpusParts).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("writes nothing when the tombstones cannot be read", async () => {
    const answer = supabaseAdminRequest.getMockImplementation()!;
    supabaseAdminRequest.mockImplementation(async (config: unknown, path: string, init?: RequestInit) =>
      path.includes("source_deletion_tombstones") ? new Response("no", { status: 500 }) : answer(config, path, init));
    expect(await autoSync()).toEqual([{ ...candidate, reason: "enroll", sync: "store_error" }]);
    expect(writes).toEqual([]);
    expect(enqueueCompileJob).not.toHaveBeenCalled();
  });

  it("does not look for corpora in a sync tick or past the deadline", async () => {
    expect(await runCorpusReduceTick({ mode: "sync" })).toEqual({ outcome: "ran", corpora: [] });
    expect(await runCorpusReduceTick({ mode: "sync", only: candidate })).not.toHaveProperty("autoSync");
    supabaseAdminRequest.mockClear();
    expect(await runCorpusReduceTick({ deadline: 0 }))
      .toEqual({ outcome: "ran", corpora: [], autoSync: { outcome: "ran", corpora: [] } });
    expect(supabaseAdminRequest.mock.calls.some(([, path]) => String(path).includes("foundation_compile_jobs"))).toBe(false);
  });
});

describe("corpus_reduce refusal loop", () => {
  const TICK = 5 * 60_000;
  const start = Date.parse("2027-01-01T00:00:00Z");
  const stored = () => refusals.get(`${WORKSPACE}/${CORPUS}`) as
    { code: string; count: number; blockedAt?: string } | undefined;
  const events = (name: string) => vi.mocked(console.error).mock.calls
    .filter(([line]) => String(line).includes(`"event":"${name}"`)).length;
  /** One unplanned corpus, as the enrollment of every plain tick finds it. */
  const ticks = async (from: number, count: number) => {
    let last: unknown;
    for (let i = from; i < from + count; i += 1) {
      vi.setSystemTime(start + i * TICK);
      const result = await runCorpusReduceTick();
      if (result.outcome !== "ran" || result.autoSync?.outcome !== "ran") throw new Error(JSON.stringify(result));
      last = result.autoSync.corpora;
    }
    return last;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const answer = supabaseAdminRequest.getMockImplementation()!;
    supabaseAdminRequest.mockImplementation(async (config: unknown, path: string, init?: RequestInit) => {
      if (path.includes("v2_corpus_reduce_plans")) {
        return new Response(JSON.stringify(init?.method === "POST" ? [JSON.parse(String(init.body))] : []));
      }
      if (path.includes("foundation_compile_jobs") && path.includes("batch_index")) {
        return new Response(JSON.stringify([{ workspace_key: WORKSPACE, corpus_id: CORPUS }]));
      }
      return answer(config, path, init);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["a release row that is not there", 12, "SCOPED_RELEASE_NOT_FOUND",
      () => readCompileAuthorization.mockResolvedValue({ ok: false, code: "SCOPED_RELEASE_NOT_FOUND" })],
    ["a reading that never arrives", 12, "OCR_NOT_READY",
      () => listImmutableWorkspaceObjects.mockResolvedValue({ ok: true, objects: [] })],
    ["a stored reading that cannot bind, sooner", 3, "OCR_BINDING_INVALID",
      () => getWorkspaceOcrJson.mockResolvedValue({ ok: false, code: "NOT_JSON" })],
    ["a workspace with no owner", 12, "CORPUS_ACTOR_UNRESOLVED",
      () => { tables.foundation_workspace_members = []; }],
  ])("stops asking about %s after %i ticks, and says so once", async (_name, limit, code, arrange) => {
    arrange();
    await ticks(0, limit - 1);
    expect(stored()).toMatchObject({ code, count: limit - 1 });
    expect(stored()).not.toHaveProperty("blockedAt");
    expect(alertCorpusReduceBlocked).not.toHaveBeenCalled();

    await ticks(limit - 1, 1);
    expect(stored()).toMatchObject({ code, count: limit, blockedAt: expect.any(String) });
    expect(alertCorpusReduceBlocked).toHaveBeenCalledTimes(1);
    expect(events("corpus_reduce_blocked")).toBe(1);
    expect(events("corpus_reduce_supply_refused")).toBe(limit);

    readCorpusParts.mockClear();
    // Nothing is read or logged while the block holds.
    expect(await ticks(limit, 20)).toEqual([]);
    expect(readCorpusParts).not.toHaveBeenCalled();
    expect(events("corpus_reduce_supply_refused")).toBe(limit);

    // Six hours on it is asked once more, and refused without a second log line or page.
    await ticks(limit + 72, 1);
    expect(stored()).toMatchObject({ count: limit + 1 });
    await ticks(limit + 73, 5);
    expect(stored()).toMatchObject({ count: limit + 1 });
    expect(alertCorpusReduceBlocked).toHaveBeenCalledTimes(1);
    expect(events("corpus_reduce_supply_refused")).toBe(limit);
  });

  it("plans a blocked corpus at its re-check once the cause is gone, and starts the count again", async () => {
    readCompileAuthorization.mockResolvedValue({ ok: false, code: "SCOPED_RELEASE_NOT_FOUND" });
    await ticks(0, 12);
    readCompileAuthorization.mockResolvedValue({ ok: true });
    expect(await ticks(12 + 72, 1)).toEqual([{ ...candidate, reason: "enroll", sync: "planned" }]);
    expect(stored()).toEqual({ count: 0 });

    readCompileAuthorization.mockResolvedValue({ ok: false, code: "SCOPED_RELEASE_NOT_FOUND" });
    await ticks(12 + 73, 1);
    expect(stored()).toMatchObject({ count: 1 });
  });

  it("never writes over a count it could not read", async () => {
    readCompileAuthorization.mockResolvedValue({ ok: false, code: "SCOPED_RELEASE_NOT_FOUND" });
    await ticks(0, 12);
    const blocked = stored();
    refusals.set("unreadable", true);
    await ticks(12, 2);
    expect(stored()).toEqual(blocked);
    expect(alertCorpusReduceBlocked).toHaveBeenCalledTimes(1);
  });

  it("reads a blocked corpus the operator names", async () => {
    readCompileAuthorization.mockResolvedValue({ ok: false, code: "SCOPED_RELEASE_NOT_FOUND" });
    await ticks(0, 12);
    readCompileAuthorization.mockResolvedValue({ ok: true });
    readCorpusParts.mockClear();
    expect(await runCorpusReduceTick({ mode: "sync", only: candidate }))
      .toMatchObject({ corpora: [{ sync: "planned" }] });
    expect(readCorpusParts).toHaveBeenCalled();
    expect(stored()).toEqual({ count: 0 });
  });

  it("counts a corpus once a tick, running out of time included", async () => {
    getWorkspaceOcrJson.mockResolvedValue({ ok: false, code: "GET_FAILED" });
    await ticks(0, 1);
    expect(stored()).toMatchObject({ code: "OCR_READ_FAILED", count: 1 });
    refusals.clear();
    // The first plan runs out of its share of the budget; so does the second try.
    getWorkspaceOcrJson.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 60_000);
      return { ok: true, json: ocr(0), byteLength: 1 };
    });
    readCorpusParts.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 60_000);
      return { ok: true, value: [{ documentIds: DOCS }] };
    });
    await runCorpusReduceTick({ deadline: Date.now() + 30_000 });
    expect(stored()).toMatchObject({ code: "CORPUS_READ_DEADLINE", count: 1 });
  });

  it("stops asking about a corpus whose read never fits a tick", async () => {
    readCorpusParts.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 60_000);
      return { ok: true, value: [{ documentIds: DOCS }] };
    });
    const slowTick = async (index: number) => {
      vi.setSystemTime(start + index * TICK);
      await runCorpusReduceTick({ deadline: Date.now() + 30_000 });
    };
    for (let i = 0; i < 12; i += 1) await slowTick(i);
    expect(stored()).toMatchObject({ code: "CORPUS_READ_DEADLINE", count: 12, blockedAt: expect.any(String) });
    expect(alertCorpusReduceBlocked).toHaveBeenCalledTimes(1);

    readCorpusParts.mockClear();
    await slowTick(12);
    expect(readCorpusParts).not.toHaveBeenCalled();
  });
});
