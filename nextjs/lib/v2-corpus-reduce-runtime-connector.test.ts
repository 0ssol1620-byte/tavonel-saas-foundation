/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectorSourceIdentity } from "./connector-source-identity";
import { corpusIdFor } from "./corpus-id";

const readCorpusParts = vi.fn<(...args: any[]) => any>();
const enqueueCompileJob = vi.fn<(...args: any[]) => any>();
const readCompileAuthorization = vi.fn<(...args: any[]) => any>();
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
vi.mock("./r2-objects", async (original) => ({
  ...(await original<typeof import("./r2-objects")>()), listImmutableWorkspaceObjects, getWorkspaceOcrJson,
}));
vi.mock("./r2-synthetic-canary", () => ({ readR2SignerEnv: () => ({ bucket: "test" }) }));
// Refusal counts are v2-corpus-reduce-runtime.test's subject: here nothing is ever counted.
vi.mock("./v2-corpus-reduce-refusals", () => ({
  readCorpusRefusal: async () => null, noteCorpusRefusal: async () => {}, clearCorpusRefusal: async () => {}, refusalHeld: () => false,
}));
vi.mock("./workspace-membership", () => ({ getWorkspaceMembership }));
vi.mock("./supabase-admin", () => ({ readSupabaseAdminConfig: () => ({ url: "https://db.test" }), supabaseAdminRequest }));

const { readCorpusDocuments, runCorpusReduceTick } = await import("./v2-corpus-reduce-runtime");

const WORKSPACE = "pilot-abc";
const OWNER = "11111111-1111-4111-8111-111111111111";
const CONNECTION = "22222222-2222-4222-8222-222222222222";

type Identity = Awaited<ReturnType<typeof connectorSourceIdentity>> & { nativeId: string };
let identities: Identity[];
let docs: string[];
let corpus: { workspaceKey: string; corpusId: string };

beforeAll(async () => {
  identities = await Promise.all(["file-a", "file-b"].map(async (nativeId) => ({
    nativeId,
    ...await connectorSourceIdentity({
      workspaceKey: WORKSPACE, connectionId: CONNECTION, provider: "google_drive", nativeId, revision: "1",
    }),
  })));
  identities.sort((a, b) => a.documentId.localeCompare(b.documentId));
  docs = identities.map((identity) => identity.documentId);
  corpus = { workspaceKey: WORKSPACE, corpusId: corpusIdFor(WORKSPACE, docs) };
});

const version = (index: number) => String(index + 1).repeat(64);
const prefix = (index: number) => `immutable/${WORKSPACE}/${WORKSPACE}/${docs[index]}/${version(index)}`;
const ocr = (index: number) => ({
  schemaVersion: "tavonel.ocr_result.v2", text: "hello", pageCount: 1,
  inputSha256: `sha256:${version(index)}`, sourceImmutableKey: `${prefix(index)}/sanitized.pdf`,
  regions: [{
    regionId: "r1", pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph", text: "hello",
    bbox1000: [0, 0, 10, 10], confidence: 0.9, authority: "unknown",
  }],
});

type Row = Record<string, unknown>;
let plans: Row[];
let writes: string[];
let tombstones: Row[];
let bindings: Row[];
let owners: Row[];
/** What connector_documents_blocked_for_viewer answers: revoked, stale and unreadable are all its business. */
let blocked: () => Response;
/** The newest bound version per source id. */
let newest: Map<string, string[]>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("TAVONEL_CORPUS_REDUCE", "true");
  vi.stubEnv("TAVONEL_COMPILE_JOB_AUTHORITY_VERSION", "v1");
  vi.stubEnv("TAVONEL_GOOGLE_VIEWER_LINK_ENABLED", "true");
  vi.spyOn(console, "error").mockImplementation(() => {});
  plans = [];
  writes = [];
  tombstones = [];
  owners = [{ user_id: OWNER }];
  blocked = () => new Response("false");
  newest = new Map(identities.map((identity) => [identity.sourceId, [identity.sourceVersionId]]));
  bindings = identities.map((identity) => ({
    workspace_key: WORKSPACE, document_id: identity.documentId, source_id: identity.sourceId,
    source_version_id: identity.sourceVersionId, oauth_connection_id: CONNECTION, provider: "google_drive",
    native_id: identity.nativeId, provider_revision: "1",
  }));

  supabaseAdminRequest.mockImplementation(async (_config: unknown, path: string, init?: RequestInit) => {
    const url = new URL(path, "https://db.test");
    const name = url.pathname.split("/").at(-1)!;
    if (name === "connector_documents_blocked_for_viewer") return blocked();
    if (name === "connector_source_newest_versions") {
      return new Response(JSON.stringify(newest.get(JSON.parse(String(init!.body)).p_source_id) ?? []));
    }
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const matches = (row: Row) => [...url.searchParams].every(([column, filter]) => {
      if (["select", "order", "limit", "offset", "on_conflict"].includes(column)) return true;
      const value = String(row[column]);
      if (filter.startsWith("eq.")) return value === filter.slice(3);
      if (filter.startsWith("gte.")) return value >= filter.slice(4);
      if (filter.startsWith("in.(")) return filter.slice(4, -1).split(",").includes(value);
      return true;
    });
    if (name === "v2_corpus_reduce_plans" && (init?.method === "POST" || init?.method === "PATCH")) {
      writes.push(init.method);
      const written = JSON.parse(String(init.body));
      if (init.method === "POST") plans.push(written);
      else Object.assign(plans.find(matches)!, written);
      return new Response(JSON.stringify([written]));
    }
    const tables: Record<string, Row[]> = {
      v2_corpus_reduce_plans: plans.filter(matches),
      foundation_compile_jobs: [{ workspace_key: WORKSPACE, corpus_id: corpus.corpusId, batch_index: 0 }],
      foundation_workspace_members: owners,
      source_deletion_tombstones: tombstones,
      connector_document_bindings: bindings.filter(matches),
    };
    return new Response(JSON.stringify(offset > 0 ? [] : tables[name] ?? []));
  });
  getWorkspaceMembership.mockResolvedValue({ ok: true, membership: { role: "owner", state: "active", authorizationRevision: 7 } });
  readCorpusParts.mockImplementation(async () => ({ ok: true, value: [{ documentIds: docs }] }));
  readCompileAuthorization.mockResolvedValue({ ok: true, scope: "connector" });
  listImmutableWorkspaceObjects.mockResolvedValue({
    ok: true,
    objects: docs.flatMap((_, index) => ["sanitized.pdf", "ocr.json"].map((name) => ({ key: `${prefix(index)}/${name}`, size: 10 }))),
  });
  getWorkspaceOcrJson.mockImplementation(async (_env: unknown, _ws: string, key: string) =>
    ({ ok: true, json: ocr(key.includes(docs[0]!) ? 0 : 1), byteLength: 1 }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const autoSync = async () => {
  const result = await runCorpusReduceTick();
  if (result.outcome !== "ran" || result.autoSync?.outcome !== "ran") throw new Error(JSON.stringify(result));
  return result.autoSync.corpora;
};
const refusals = () => vi.mocked(console.error).mock.calls
  .map(([line]) => JSON.parse(String(line))).filter((line) => line.event === "corpus_reduce_supply_refused")
  .map((line) => line.code);

/** Nothing read from storage, nothing written, nothing enqueued. */
async function expectRefused(code: string) {
  expect(await autoSync()).toMatchObject([{ sync: "store_error" }]);
  expect(refusals()).toContain(code);
  expect(getWorkspaceOcrJson).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
  expect(enqueueCompileJob).not.toHaveBeenCalled();
}

describe("corpus_reduce connector corpora", () => {
  it("plans an eligible one, asking the database about the owner", async () => {
    expect(await autoSync()).toEqual([{ ...corpus, reason: "enroll", sync: "planned" }]);
    expect(plans).toMatchObject([{ corpus_id: corpus.corpusId, status: "planned", version: 1 }]);
    const asked = supabaseAdminRequest.mock.calls.filter(([, path]) => String(path).endsWith("blocked_for_viewer"));
    // Before the readings are loaded and again after.
    expect(asked).toHaveLength(2);
    expect(JSON.parse(asked[0]![2].body)).toEqual({
      p_workspace_key: WORKSPACE, p_document_ids: docs, p_viewer_user_id: OWNER, p_max_age_seconds: 300,
    });
  });

  it("re-syncs without writing until something changed", async () => {
    await autoSync();
    writes = [];
    plans[0]!.status = "ready";
    for (let i = 0; i < 2; i += 1) {
      expect(await autoSync()).toEqual([{ ...corpus, reason: "resync", sync: "unchanged" }]);
    }
    expect(writes).toEqual([]);
    expect(plans[0]).toMatchObject({ version: 1 });
  });

  it("refuses a revoked or stale grant, and an answer that is not a boolean", async () => {
    for (const [answer, code] of [
      [() => new Response("true"), "CORPUS_CONNECTOR_ACCESS_DENIED"],
      [() => new Response("no", { status: 404 }), "CORPUS_CONNECTOR_ACCESS_UNAVAILABLE"],
      [() => new Response("null"), "CORPUS_CONNECTOR_ACCESS_UNAVAILABLE"],
      [() => new Response("not json"), "CORPUS_CONNECTOR_ACCESS_UNAVAILABLE"],
    ] as const) {
      blocked = answer;
      await expectRefused(code);
    }
    // Never the viewer-less check, which would admit an active connection.
    expect(supabaseAdminRequest.mock.calls.some(([, path]) => String(path).endsWith("/connector_documents_blocked"))).toBe(false);
  });

  it("leaves a stored plan as it was once the grant is revoked", async () => {
    await autoSync();
    plans[0]!.status = "ready";
    const before = structuredClone(plans[0]);
    writes = [];
    blocked = () => new Response("true");
    expect(await autoSync()).toMatchObject([{ reason: "resync", sync: "store_error" }]);
    expect(writes).toEqual([]);
    expect(plans[0]).toEqual(before);
  });

  it("refuses a superseded, tied or unbound revision", async () => {
    const [first] = identities;
    const later = `sv-${"f".repeat(64)}`;
    for (const [versions, code] of [
      [[later], "CONNECTOR_SOURCE_REVISION_SUPERSEDED"],
      [[first!.sourceVersionId, later], "CONNECTOR_SOURCE_REVISION_AMBIGUOUS"],
      [[], "CONNECTOR_IDENTITY_UNRESOLVED"],
    ] as const) {
      newest.set(first!.sourceId, [...versions]);
      await expectRefused(code);
    }
    newest.set(first!.sourceId, [first!.sourceVersionId]);
    // A corpus mixing in a document with no binding: its shard compile would be refused.
    bindings = bindings.filter((row) => row.document_id !== first!.documentId);
    await expectRefused("CONNECTOR_IDENTITY_UNRESOLVED");
  });

  it("discards the readings when the grant goes while they load", async () => {
    let asked = 0;
    blocked = () => new Response(String((asked += 1) > 1));
    expect(await autoSync()).toMatchObject([{ sync: "store_error" }]);
    expect(refusals()).toContain("CORPUS_CONNECTOR_ACCESS_DENIED");
    expect(writes).toEqual([]);
  });

  it("refuses while any switch a shard compile needs is off", async () => {
    for (const [name, value] of [
      ["TAVONEL_COMPILE_JOB_AUTHORITY_VERSION", ""],
      ["TAVONEL_GOOGLE_VIEWER_LINK_ENABLED", "false"],
      ["TAVONEL_GOOGLE_DRIVE_ACL_MAX_AGE_SECONDS", "5"],
    ] as const) {
      vi.stubEnv(name, value);
      await expectRefused("CORPUS_CONNECTOR_AUTHORITY_DISABLED");
      vi.stubEnv(name, name.endsWith("VERSION") ? "v1" : name.endsWith("ENABLED") ? "true" : "300");
    }
  });

  it("refuses a connector corpus the customer-data gate answered as a direct upload", async () => {
    readCompileAuthorization.mockResolvedValue({ ok: true });
    await expectRefused("CORPUS_CONNECTOR_GATE_UNSUPPORTED");
  });

  it("writes nothing without a single active owner", async () => {
    owners = [{ user_id: OWNER }, { user_id: OWNER }];
    expect(await autoSync()).toMatchObject([{ sync: "skipped" }]);
    expect(await readCorpusDocuments(corpus)).toEqual({ ok: false, code: "V2_STORE_FAILED" });
    expect(refusals()).toContain("CORPUS_ACTOR_UNRESOLVED");
    expect(getWorkspaceOcrJson).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("drops a tombstoned source and asks only about what is left", async () => {
    // A connector tombstone names the source; its documents come from the bindings.
    tombstones = [{ source_id: identities[1]!.sourceId, document_id: null }];
    const result = await readCorpusDocuments(corpus);
    expect(result).toMatchObject({ ok: true, value: [{ documentId: docs[0] }] });
    expect(getWorkspaceOcrJson).toHaveBeenCalledTimes(1);
    const asked = supabaseAdminRequest.mock.calls.find(([, path]) => String(path).endsWith("blocked_for_viewer"))!;
    expect(JSON.parse(asked[2].body).p_document_ids).toEqual([docs[0]]);
  });
});
