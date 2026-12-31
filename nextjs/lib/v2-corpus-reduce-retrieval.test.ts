import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmbedderAdapter } from "./embedder-adapter";
import { buildBgeM3BaselineProfile } from "./retrieval-profile";
import { corpusIndexRunId, runCorpusRetrievalIndex } from "./v2-corpus-reduce-retrieval";

const WORKSPACE = "pilot-acme01";
const collection = (hex: string) => `collection-${hex.repeat(32)}`;
const COLLECTION = collection("a");
const MANIFEST = `sha256:${"1".repeat(64)}`;
const PROFILE = buildBgeM3BaselineProfile(WORKSPACE, "rev-embed-fixture", "rev-rerank-fixture");
const UNITS = 5;

const world = vi.hoisted(() => ({
  active: new Map<string, string>(),
  activatedAt: "2026-01-01T00:00:00.000Z",
  admitted: true,
  units: 5,
  embedder: null as unknown,
}));
vi.mock("./world-store", () => ({
  getFoundationActiveWorld: async (_workspace: string, collectionId: string) => {
    const manifestDigest = world.active.get(collectionId);
    return manifestDigest
      ? { ok: true, world: { manifestDigest, updatedAt: world.activatedAt, candidateObjectKey: collectionId } }
      : { ok: false, code: "ACTIVE_WORLD_NOT_FOUND" };
  },
}));
vi.mock("./connector-source-access", () => ({ checkConnectorSourceAccessForViewer: async () => ({ ok: true }) }));
vi.mock("./derived-data-admission", () => ({
  derivedCustomerDataRefusal: async () => null,
  admitsDerivedCustomerData: async () => world.admitted,
}));
vi.mock("./r2-synthetic-canary", () => ({ readR2SignerEnv: () => ({ bucket: "test" }) }));
vi.mock("./r2-objects", () => ({
  getWorkspaceCollectionCandidate: async (_env: unknown, _workspace: string, collectionId: string) => ({
    ok: true,
    json: {
      collectionId, manifestDigest: MANIFEST, ontology: { nodes: [], edges: [] },
      package: { files: [{
        path: "rag/chunks.jsonl", mediaType: "application/x-ndjson", sizeBytes: 0, sha256: "0".repeat(64),
        content: Array.from({ length: world.units }, (_item, i) => JSON.stringify({
          chunkId: `chunk-${i}`, logicalId: `doc-1#region-${i}`, sourceId: "doc-1", sourceVersionId: "c".repeat(64),
          text: `Clause ${i}: the notice period is ${40 + i} days.`, pageNumber1: 1, bbox1000: [10, 20, 30, 40],
          claimIds: [], entityIds: [], evidenceId: `evidence-${i}`,
          authority: "signed_contract", authorityTier: "contract", authorityScore: 0.9,
        })).join("\n"),
      }] },
    },
  }),
}));
vi.mock("./retrieval-runtime-config", () => ({
  buildProductionRetrievalProfile: () => PROFILE,
  selectProductionRetrievalRuntime: () => ({ embedder: world.embedder }),
}));

const embedder = {
  identity: () => ({
    provider: PROFILE.embedding.provider, model: PROFILE.embedding.model, revision: PROFILE.embedding.revision,
    dimension: PROFILE.embedding.dimension, normalize: PROFILE.embedding.normalize,
  }),
  embedDocuments: async (texts: string[]) => ({
    status: "ok", vectors: texts.map(() => new Array(PROFILE.embedding.dimension).fill(0.5)), receipt: {},
  }),
  embedQuery: async () => ({ status: "error", reason: "unused", receipt: null }),
} as unknown as EmbedderAdapter;

type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;
let writes: string[];

/** PostgREST for the filters and keys these reads and writes use. */
function database(collections: string[]) {
  writes = [];
  tables = {
    v2_corpus_reduce_plans: [{ workspace_key: WORKSPACE, corpus_id: "corpus-test", active: { collectionIds: collections } }],
    foundation_retrieval_compile_runs: [], foundation_retrieval_units: [], foundation_retrieval_embeddings: [],
    retrieval_index_build_state: [], foundation_world_versions: [], foundation_retrieval_unit_quarantines: [],
  };
  const matches = (row: Row, query: URLSearchParams) => [...query].every(([column, filter]) => {
    if (["select", "limit", "offset", "order", "on_conflict", "plan->run->active"].includes(column)) return true;
    const value = filter.slice(filter.indexOf(".") + 1);
    // The vector count joins each embedding to its unit.
    const held = column === "foundation_retrieval_units.compile_run_id"
      ? tables.foundation_retrieval_units!.find((unit) => unit.unit_id === row.unit_id)?.compile_run_id
      : row[column];
    if (filter === "is.null") return held === null;
    if (filter.startsWith("eq.")) return String(held) === value;
    if (filter.startsWith("neq.")) return String(held) !== value;
    if (filter.startsWith("in.")) return value.slice(1, -1).split(",").includes(String(held));
    throw new Error(`unsupported filter ${column}=${filter}`);
  });
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const at = new URL(String(url));
    const table = at.pathname.split("/").pop()!;
    const method = init?.method ?? "GET";
    const reply = (status: number, payload: unknown = [], range = "") => ({
      ok: status < 300, status, json: async () => payload, text: async () => JSON.stringify(payload),
      headers: new Headers({ "content-range": range }),
    }) as unknown as Response;
    if (table === "foundation_retrieval_profiles") return reply(200, [{ id: PROFILE.id }]);
    const rows = tables[table];
    if (!rows) throw new Error(`unexpected table ${table}`);
    if (method === "GET") {
      const offset = Number(at.searchParams.get("offset") ?? "0");
      const found = rows.filter((row) => matches(row, at.searchParams));
      return reply(200, found.slice(offset), `0-0/${found.length}`);
    }
    writes.push(`${method} ${table}`);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (method === "PATCH") {
      const found = rows.filter((row) => matches(row, at.searchParams));
      found.forEach((row) => Object.assign(row, body));
      return reply(200, found);
    }
    if (method === "DELETE") {
      tables[table] = rows.filter((row) => !matches(row, at.searchParams));
      return reply(200);
    }
    const added = [body].flat() as Row[];
    const keys = table === "foundation_retrieval_embeddings" ? ["unit_id", "retrieval_profile_id"]
      : table === "foundation_retrieval_units" ? ["unit_id"] : ["run_id"];
    const held = (row: Row) => rows.some((other) => keys.every((key) => other[key] === row[key]));
    const ignore = String(new Headers(init?.headers).get("prefer")).includes("ignore-duplicates");
    if (!ignore && added.some(held)) return reply(409);
    const inserted = added.filter((row) => !held(row));
    rows.push(...inserted.map((row) => ({ started_at: new Date().toISOString(), error_reason: null, ...row })));
    return reply(201, inserted);
  });
}

const resolveActor = vi.fn(async () => ({ createdByUserId: "11111111-2222-3333-4444-555555555555" }));
const run = (extra: { deadline?: number } = {}) => runCorpusRetrievalIndex({ resolveActor, ...extra });
const runs = () => tables.foundation_retrieval_compile_runs!;
const runId = (attempt = 1) => corpusIndexRunId(WORKSPACE, COLLECTION, MANIFEST, PROFILE.profileDigest, attempt);

beforeEach(() => {
  world.active = new Map([[COLLECTION, MANIFEST]]);
  world.activatedAt = "2026-01-01T00:00:00.000Z";
  world.admitted = true;
  world.units = UNITS;
  world.embedder = embedder;
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));
  vi.stubEnv("TAVONEL_CORPUS_REDUCE", "true");
  vi.stubEnv("TAVONEL_LARGE_WORLD_COMPILE", "true");
  database([COLLECTION]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("corpus_reduce retrieval index", () => {
  it("reads nothing while either flag is off", async () => {
    vi.stubGlobal("fetch", () => { throw new Error("read"); });
    for (const flag of ["TAVONEL_CORPUS_REDUCE", "TAVONEL_LARGE_WORLD_COMPILE"]) {
      vi.stubEnv(flag, "");
      expect(await run()).toBeNull();
      vi.stubEnv(flag, "true");
    }
  });

  it("builds the index of a published active World once, however often the tick runs", async () => {
    expect(await run()).toEqual({ outcome: "ran", counts: { compiled: 1 },
      built: { workspaceKey: WORKSPACE, collectionId: COLLECTION, outcome: "ready" } });
    expect(runs()).toMatchObject([{ run_id: runId(), status: "completed", unit_count: UNITS, embedding_count: UNITS }]);
    writes = [];
    expect(await run()).toEqual({ outcome: "ran", counts: { compiled: 1 } });
    expect(writes).toEqual([]);
  });

  it("starts one run when two ticks overlap", async () => {
    await Promise.all([run(), run()]);
    expect(runs()).toHaveLength(1);
    expect(tables.foundation_retrieval_units).toHaveLength(UNITS);
  });

  it("writes nothing for a published World nobody has activated", async () => {
    world.active.clear();
    expect(await run()).toEqual({ outcome: "ran", counts: { awaiting_activation: 1 } });
    expect(writes).toEqual([]);
  });

  it("takes one build turn a tick", async () => {
    database([COLLECTION, collection("b")]);
    world.active.set(collection("b"), MANIFEST);
    // Both Worlds hold the same fixture chunk ids, so only the first build is run here.
    expect(await run()).toMatchObject({ counts: { compiled: 1, queued: 1 } });
    expect(runs()).toHaveLength(1);
  });

  it("leaves a World just activated to the promote route, and starts nothing without budget", async () => {
    world.activatedAt = new Date().toISOString();
    expect(await run()).toEqual({ outcome: "ran", counts: { settling: 1 } });
    world.activatedAt = "2026-01-01T00:00:00.000Z";
    expect(await run({ deadline: Date.now() })).toEqual({ outcome: "ran", counts: {} });
    expect(writes).toEqual([]);
  });

  it("creates no run without an owner, an embedder or admission", async () => {
    resolveActor.mockResolvedValueOnce(null as never);
    expect(await run()).toMatchObject({ counts: { unavailable: 1 } });
    world.embedder = null;
    expect(await run()).toMatchObject({ counts: { unavailable: 1 } });
    world.embedder = embedder;
    world.admitted = false;
    expect(await run()).toMatchObject({ counts: { unavailable: 1 } });
    expect(writes).toEqual([]);
  });

  const seed = (row: Row) => runs().push({
    workspace_key: WORKSPACE, collection_id: COLLECTION, world_manifest_digest: MANIFEST, retrieval_profile_id: PROFILE.id,
    run_id: `retrieval-run-${"9".repeat(32)}`, started_at: new Date().toISOString(), error_reason: null, ...row,
  });

  it("does not retry a failed build, and does not race a running inline one", async () => {
    seed({ status: "failed", error_reason: "RETRIEVAL_COMPILE_EMBEDDING_PROVIDER_FAILED" });
    expect(await run()).toEqual({ outcome: "ran", counts: { failed: 1 } });
    runs()[0]!.status = "running";
    expect(await run()).toEqual({ outcome: "ran", counts: { busy: 1 } });
    expect(runs()).toHaveLength(1);
  });

  it("starts again under the next attempt id after an abandoned run", async () => {
    seed({ run_id: runId(1), status: "failed", error_reason: "RETRIEVAL_COMPILE_RUN_ABANDONED" });
    expect(await run()).toMatchObject({ built: { outcome: "ready" } });
    expect(runs()[1]).toMatchObject({ run_id: runId(2), status: "completed" });
  });

  it("yields at the deadline and continues the same run on the next tick", async () => {
    world.units = 300; // three batches of 128
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    world.embedder = { ...embedder, embedDocuments: async (texts: string[]) => {
      clock += 4_000;
      return embedder.embedDocuments(texts);
    } } as unknown as EmbedderAdapter;
    const first = await run({ deadline: clock + 12_000 });
    expect(first).toMatchObject({ counts: { progress: 1 }, built: { outcome: "progress" } });
    expect(runs()).toMatchObject([{ status: "running" }]);
    expect(await run({ deadline: clock + 600_000 })).toMatchObject({ built: { outcome: "ready" } });
    expect(runs()).toMatchObject([{ run_id: runId(), status: "completed", unit_count: 300 }]);
  });
});
