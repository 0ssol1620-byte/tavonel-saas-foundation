import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollectionCandidateArtifact } from "./collection-compiler";
import type { EmbedderAdapter } from "./embedder-adapter";
import { buildBgeM3BaselineProfile } from "./retrieval-profile";
import { reclaimAbandonedCompileRuns } from "./retrieval-store";
import { BUILD_IDLE_ABANDON_MS } from "./v2-retrieval-index-resumer";
import { createRetrievalBuild } from "./v2-retrieval-index-ports";

const access = vi.hoisted(() => ({ manifest: "" }));
vi.mock("./world-store", () => ({
  getFoundationActiveWorld: async () => ({ ok: true, world: { manifestDigest: access.manifest } }),
}));
vi.mock("./connector-source-access", () => ({ checkConnectorSourceAccessForViewer: async () => ({ ok: true }) }));
vi.mock("./derived-data-admission", () => ({ derivedCustomerDataRefusal: async () => null }));

/* The adapter against a PostgREST stand-in that applies the filters and keys the migrations declare. */

const WORKSPACE = "pilot-acme01";
const COLLECTION = `collection-${"a".repeat(32)}`;
const MANIFEST = `sha256:${"1".repeat(64)}`;
const ACTOR = "11111111-2222-3333-4444-555555555555";
const PROFILE = buildBgeM3BaselineProfile(WORKSPACE, "rev-embed-fixture", "rev-rerank-fixture");
const UNITS = 5;

const artifact = {
  collectionId: COLLECTION,
  manifestDigest: MANIFEST,
  ontology: { nodes: [], edges: [] },
  package: {
    files: [{
      path: "rag/chunks.jsonl", mediaType: "application/x-ndjson", sizeBytes: 0, sha256: "0".repeat(64),
      content: Array.from({ length: UNITS }, (_item, i) => JSON.stringify({
        chunkId: `chunk-${i}`, logicalId: `doc-1#region-${i}`, sourceId: "doc-1", sourceVersionId: "c".repeat(64),
        text: `Clause ${i}: the notice period is ${40 + i} days.`, pageNumber1: 1, bbox1000: [10, 20, 30, 40],
        claimIds: [], entityIds: [], evidenceId: `evidence-${i}`,
        authority: "signed_contract", authorityTier: "contract", authorityScore: 0.9,
      })).join("\n"),
    }],
  },
} as unknown as CollectionCandidateArtifact;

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

function database() {
  const tables: Record<string, Row[]> = {
    foundation_retrieval_compile_runs: [], foundation_retrieval_units: [], foundation_retrieval_embeddings: [],
    retrieval_index_build_state: [],
  };
  const reads: string[] = [];
  const matches = (table: string, row: Row, query: URLSearchParams) => [...query].every(([column, filter]) => {
    if (["select", "limit", "order", "on_conflict"].includes(column)) return true;
    const value = filter.slice(filter.indexOf(".") + 1);
    let held = row[column];
    if (column === "foundation_retrieval_units.compile_run_id") {
      held = tables.foundation_retrieval_units.find((unit) => unit.unit_id === row.unit_id)?.compile_run_id;
    }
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
      ok: status < 300, status, json: async () => payload, headers: new Headers({ "content-range": range }),
    }) as unknown as Response;
    if (table === "foundation_retrieval_profiles") return reply(200, [{ id: PROFILE.id }]);
    if (table === "foundation_world_versions") return reply(200, []);
    if (table === "foundation_retrieval_unit_quarantines") return reply(200, []);
    const rows = tables[table];
    if (method === "GET") {
      reads.push(table);
      const found = rows.filter((row) => matches(table, row, at.searchParams));
      return reply(200, found, `0-0/${found.length}`);
    }
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (method === "PATCH") {
      const found = rows.filter((row) => matches(table, row, at.searchParams));
      found.forEach((row) => Object.assign(row, body));
      return reply(200, found);
    }
    if (method === "DELETE") {
      tables[table] = rows.filter((row) => !matches(table, row, at.searchParams));
      return reply(200);
    }
    const added = [body].flat() as Row[];
    const keys = table === "foundation_retrieval_embeddings" ? ["unit_id", "retrieval_profile_id"]
      : table === "foundation_retrieval_units" ? ["unit_id"] : ["run_id"];
    const held = (row: Row) => rows.some((other) => keys.every((key) => other[key] === row[key]));
    const ignore = String(new Headers(init?.headers).get("prefer")).includes("ignore-duplicates");
    if (!ignore && added.some(held)) return reply(409);
    const inserted = added.filter((row) => !held(row));
    rows.push(...inserted.map((row) => ({ started_at: new Date().toISOString(), ...row })));
    return reply(201, inserted);
  });
  return { tables, reads };
}

const input = () => ({
  workspaceKey: WORKSPACE, collectionId: COLLECTION, worldManifestDigest: MANIFEST,
  artifact, profile: PROFILE, embedder, actorUserId: ACTOR,
});
const reclaim = () => reclaimAbandonedCompileRuns({ workspaceKey: WORKSPACE, collectionId: COLLECTION });
const longAgo = () => new Date(Date.now() - BUILD_IDLE_ABANDON_MS - 60_000).toISOString();

async function started() {
  const build = createRetrievalBuild(input())!;
  const start = await build.start(2);
  if (!start.ok) throw new Error(start.code);
  return { build, runId: start.runId };
}

beforeEach(() => {
  access.manifest = MANIFEST;
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));
  vi.stubEnv("TAVONEL_LARGE_WORLD_COMPILE", "true");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("chunked build ports", () => {
  it("builds nothing with the flag off", () => {
    vi.stubEnv("TAVONEL_LARGE_WORLD_COMPILE", "1");
    expect(createRetrievalBuild(input())).toBeNull();
  });

  it("takes a started build to a completed run with every unit and vector", async () => {
    const db = database();
    const { build, runId } = await started();
    expect(await build.turn(runId, "turn-1")).toEqual({ outcome: "ready", unitCount: UNITS });
    expect(db.tables.foundation_retrieval_units).toHaveLength(UNITS);
    expect(db.tables.foundation_retrieval_embeddings).toHaveLength(UNITS);
    expect(db.tables.foundation_retrieval_compile_runs[0]).toMatchObject({
      status: "completed", unit_count: UNITS, embedding_count: UNITS,
    });
    expect(db.tables.retrieval_index_build_state[0]).toMatchObject({ state: "ready", lease_owner: null });
  });

  it("repeats a half-written batch without a conflict", async () => {
    const db = database();
    const { build, runId } = await started();
    await build.turn(runId, "turn-1");
    // As after a crash between the last insert and the cursor move.
    Object.assign(db.tables.foundation_retrieval_compile_runs[0], { status: "running" });
    Object.assign(db.tables.retrieval_index_build_state[0], {
      state: "building", completed_units: 0,
      cursor: { ...(db.tables.retrieval_index_build_state[0].cursor as object), nextOffset: 0 },
    });
    expect(await build.turn(runId, "turn-2")).toEqual({ outcome: "ready", unitCount: UNITS });
  });

  it("fails a build whose World is no longer active", async () => {
    const db = database();
    const { build, runId } = await started();
    access.manifest = `sha256:${"2".repeat(64)}`;
    expect(await build.turn(runId, "turn-1"))
      .toEqual({ outcome: "failed", errorCode: "RETRIEVAL_BUILD_WORLD_SUPERSEDED" });
    expect(db.tables.foundation_retrieval_compile_runs[0].status).toBe("failed");
  });
});

describe("turn deadline", () => {
  const T0 = Date.parse("2026-12-30T00:00:00.000Z");

  /** One unit a batch, each taking 10 s of a clock only the embedder moves. */
  async function slowBuild(limits: { runtimeLimitMs?: number } = {}) {
    const db = database();
    const clock = { now: T0 };
    const embedded: string[] = [];
    const slow = {
      ...embedder,
      embedDocuments: async (texts: string[]) => {
        clock.now += 10_000;
        embedded.push(...texts);
        return embedder.embedDocuments(texts);
      },
    } as unknown as EmbedderAdapter;
    /** A new function invocation: the build is recreated and its budget starts again. */
    const invoke = (extra: { invocationStartedAt?: number } = {}) =>
      createRetrievalBuild({ ...input(), embedder: slow, now: () => clock.now, ...limits, ...extra })!;
    const start = await invoke().start(1);
    if (!start.ok) throw new Error(start.code);
    return { db, clock, embedded, invoke, runId: start.runId };
  }

  it("yields at the cursor under the default 60 s limit and resumes without repeating a unit", async () => {
    const { db, embedded, invoke, runId } = await slowBuild();
    // 52 s of budget: a fifth batch, expected to take 12.5 s from 40 s on, is not started.
    expect(await invoke().turn(runId, "turn-1")).toEqual({ outcome: "progress", completedUnits: 4, totalUnits: UNITS });
    expect(db.tables.retrieval_index_build_state[0]).toMatchObject({
      state: "building", completed_units: 4, lease_owner: null, lease_expires_at: null, attempts: 0, error_code: null,
    });
    expect(db.tables.foundation_retrieval_compile_runs[0].status).toBe("running");
    // At once, with no lease left to wait out.
    expect(await invoke().turn(runId, "turn-2")).toEqual({ outcome: "ready", unitCount: UNITS });
    expect(new Set(embedded).size).toBe(UNITS);
    expect(embedded).toHaveLength(UNITS);
    expect(db.tables.foundation_retrieval_units).toHaveLength(UNITS);
    expect(db.tables.foundation_retrieval_embeddings).toHaveLength(UNITS);
  });

  it("gives a longer-lived caller the whole build in one turn", async () => {
    const { invoke, runId } = await slowBuild({ runtimeLimitMs: 300_000 });
    expect(await invoke().turn(runId, "turn-1")).toEqual({ outcome: "ready", unitCount: UNITS });
  });

  it("counts the time the invocation spent before the turn", async () => {
    const { clock, invoke, runId } = await slowBuild({ runtimeLimitMs: 300_000 });
    // 270 s of budget, 250 s of it already gone.
    const build = invoke({ invocationStartedAt: clock.now - 250_000 });
    expect(await build.turn(runId, "turn-1")).toEqual({ outcome: "progress", completedUnits: 1, totalUnits: UNITS });
  });
});

describe("reclaim of a chunked build", () => {
  it("leaves an old run whose build was touched recently", async () => {
    const db = database();
    await started();
    db.tables.foundation_retrieval_compile_runs[0].started_at = longAgo();
    expect(await reclaim()).toEqual({ ok: true, value: 0 });
    expect(db.tables.foundation_retrieval_compile_runs[0].status).toBe("running");
  });

  it("closes the build state before reclaiming an idle build", async () => {
    const db = database();
    const { build, runId } = await started();
    db.tables.retrieval_index_build_state[0].updated_at = longAgo();
    expect(await reclaim()).toEqual({ ok: true, value: 1 });
    expect(db.tables.retrieval_index_build_state[0].state).toBe("failed");
    expect(db.tables.foundation_retrieval_compile_runs[0].status).toBe("failed");
    expect(await build.turn(runId, "turn-late")).toMatchObject({ outcome: "failed" });
    expect(db.tables.foundation_retrieval_units).toHaveLength(0);
  });

  it("does not read the build state with the flag off", async () => {
    const db = database();
    await started();
    db.tables.foundation_retrieval_compile_runs[0].started_at = longAgo();
    vi.stubEnv("TAVONEL_LARGE_WORLD_COMPILE", "");
    db.reads.length = 0;
    expect(await reclaim()).toEqual({ ok: true, value: 1 });
    expect(db.reads).not.toContain("retrieval_index_build_state");
  });
});
