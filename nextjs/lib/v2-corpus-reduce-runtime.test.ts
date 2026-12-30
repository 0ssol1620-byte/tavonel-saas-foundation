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
vi.mock("./r2-objects", async (original) => ({
  ...(await original<typeof import("./r2-objects")>()), listImmutableWorkspaceObjects, getWorkspaceOcrJson,
}));
vi.mock("./r2-synthetic-canary", () => ({ readR2SignerEnv: () => ({ bucket: "test" }) }));
vi.mock("./workspace-membership", () => ({ getWorkspaceMembership }));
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

  it("plans a named corpus and enqueues its shard as the owner", async () => {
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
    expect(enqueueCompileJob).toHaveBeenCalledWith(expect.objectContaining({
      workspaceKey: WORKSPACE, createdByUserId: OWNER, authorizationRevision: 7, documentIds: DOCS,
      buildKey: expect.stringMatching(/^build-/),
    }));
  });
});
