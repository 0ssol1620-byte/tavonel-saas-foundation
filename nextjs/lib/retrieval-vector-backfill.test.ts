import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectionCandidateArtifact } from "./collection-compiler";
import type { EmbedderAdapter, EmbedderResult } from "./embedder-adapter";
import { compileRetrievalArtifacts } from "./retrieval-compile";
import {
  buildHostedRetrievalProfile, computeRetrievalProfileDigest, type RetrievalProfile,
} from "./retrieval-profile";
import { backfillProfileVectors } from "./retrieval-vector-backfill";

/*
  s62 plan PR-5. The real compiler, orchestrator, store and backfill run here; only PostgREST and the
  embedding provider are stood in for, with both primary keys of migration 0020 enforced.
*/

const WORKSPACE = "pilot-acme01";
const COLLECTION = `collection-${"a".repeat(32)}`;
const MANIFEST = `sha256:${"1".repeat(64)}`;
const ACTOR = "11111111-2222-3333-4444-555555555555";

// @cf/baai/bge-m3, the profile production runs.
const BGE = buildHostedRetrievalProfile(WORKSPACE);
// @cf/qwen/qwen3-embedding-0.6b. Test-only: there is no production builder or gateway route for it.
const QWEN: RetrievalProfile = (() => {
  const { profileDigest: _, ...base } = BGE;
  const profile = {
    ...base,
    id: "qwen3-0p6b-cloudflare-v1",
    embedding: { ...BGE.embedding, model: "Qwen/Qwen3-Embedding-0.6B", revision: "fixture" },
  };
  return { ...profile, profileDigest: computeRetrievalProfileDigest(profile) };
})();

function embedder(profile: RetrievalProfile, sent: string[] = []): EmbedderAdapter {
  const { provider, model, revision, dimension, normalize } = profile.embedding;
  const identity = { provider, model, revision, dimension, normalize };
  const embed = async (texts: string[]): Promise<EmbedderResult> => {
    sent.push(...texts);
    return {
      status: "ok",
      vectors: texts.map(() => new Array<number>(dimension).fill(0.5)),
      receipt: { ...identity, inputDigest: "", outputDigest: null, durationMs: 0, timedOut: false },
    };
  };
  return { identity: () => identity, embedDocuments: embed, embedQuery: (text) => embed([text]) };
}

function artifact(): CollectionCandidateArtifact {
  const chunks = [1, 2, 3].map((n) => ({
    chunkId: `chunk-${n}`, logicalId: `doc-1#region-${n}`, sourceId: "doc-1", sourceVersionId: "c".repeat(64),
    text: `Clause ${n}: the notice period is ${n * 15} days.`, pageNumber1: n, bbox1000: [10, 20, 30, 40],
    claimIds: [], entityIds: [], evidenceId: `evidence-${n}`,
    authority: "signed_contract", authorityTier: "contract", authorityScore: 0.9,
  }));
  const content = chunks.map((chunk) => JSON.stringify(chunk)).join("\n");
  return {
    collectionId: COLLECTION,
    manifestDigest: MANIFEST,
    ontology: { nodes: [], edges: [] },
    package: {
      files: [{ path: "rag/chunks.jsonl", mediaType: "application/x-ndjson", sizeBytes: 0, sha256: "0".repeat(64), content }],
    },
  } as unknown as CollectionCandidateArtifact;
}

type Row = Record<string, string>;

function database() {
  const profiles: Row[] = [];
  const runs: Row[] = [];
  const units: Row[] = [];
  const embeddings: Row[] = [];
  const writes: string[] = [];
  const vectorKey = (row: Row) => `${row.workspace_key}/${row.unit_id}/${row.retrieval_profile_id}`;
  const matches = (row: Row, query: URLSearchParams) => [...query].every(([column, filter]) => {
    if (["select", "order", "limit", "on_conflict"].includes(column)) return true;
    const at = column === "foundation_retrieval_units.compile_run_id"
      ? units.find((unit) => unit.unit_id === row.unit_id)?.compile_run_id ?? ""
      : row[column];
    const value = filter.slice(filter.indexOf(".") + 1);
    if (filter.startsWith("eq.")) return at === value;
    if (filter.startsWith("neq.")) return at !== value;
    if (filter.startsWith("gt.")) return at > value;
    if (filter.startsWith("in.")) return value.slice(1, -1).split(",").includes(at);
    throw new Error(`unhandled filter ${column}=${filter}`);
  });
  const reply = (status: number, payload: unknown = [], range = "") =>
    ({ ok: status < 300, status, json: async () => payload, headers: new Headers({ "content-range": range }) }) as unknown as Response;

  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const at = new URL(String(url));
    const query = at.searchParams;
    const method = init?.method ?? "GET";
    const table = at.pathname.split("/").pop()!;
    const tables: Record<string, Row[]> = {
      foundation_retrieval_profiles: profiles, foundation_retrieval_compile_runs: runs,
      foundation_retrieval_units: units, foundation_retrieval_embeddings: embeddings,
    };
    const rows = tables[table];
    if (!rows) return reply(200);
    if (method === "GET") {
      const found = rows.filter((row) => matches(row, query));
      if (query.get("order") === "unit_id.asc") found.sort((a, b) => a.unit_id.localeCompare(b.unit_id));
      return reply(200, found.slice(0, Number(query.get("limit") ?? found.length)), `0-0/${found.length}`);
    }
    writes.push(`${method} ${table}`);
    if (method === "PATCH") {
      rows.filter((row) => matches(row, query)).forEach((row) => Object.assign(row, JSON.parse(String(init!.body))));
      return reply(200);
    }
    if (method !== "POST") throw new Error(`unhandled ${method} ${table}`);
    const body = [JSON.parse(String(init!.body))].flat() as Row[];
    const ignore = String(new Headers(init!.headers).get("prefer")).includes("resolution=ignore-duplicates");
    if (rows === units && body.some((row) => units.some((u) => u.unit_id === row.unit_id && u.workspace_key === row.workspace_key))) {
      return reply(409);
    }
    for (const row of body) {
      const duplicate = (rows === embeddings && rows.some((r) => vectorKey(r) === vectorKey(row)))
        || (rows === profiles && rows.some((r) => r.id === row.id));
      if (duplicate && !ignore) return reply(409);
      if (!duplicate) rows.push({ ...row });
    }
    return reply(201);
  });
  return { runs, units, embeddings, writes, vectorsOf: (id: string) => embeddings.filter((row) => row.retrieval_profile_id === id) };
}

const compile = (profile: RetrievalProfile) => compileRetrievalArtifacts({
  workspaceKey: WORKSPACE, collectionId: COLLECTION, worldManifestDigest: MANIFEST,
  artifact: artifact(), profile, actorUserId: ACTOR, embedder: embedder(profile),
});

const backfill = (sent: string[] = [], extra: Partial<Parameters<typeof backfillProfileVectors>[0]> = {}) =>
  backfillProfileVectors({
    workspaceKey: WORKSPACE, collectionId: COLLECTION, worldManifestDigest: MANIFEST,
    sourceProfile: BGE, targetProfile: QWEN, embedder: embedder(QWEN, sent), actorUserId: ACTOR, ...extra,
  });

async function indexed() {
  const db = database();
  expect(await compile(BGE)).toMatchObject({ ok: true, unitCount: 3, embeddingCount: 3 });
  vi.stubEnv("TAVONEL_RETRIEVAL_VECTOR_BACKFILL", "true");
  return db;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("re-index of an indexed World under a new embedding profile", () => {
  it("collides on the unit primary key and leaves the first index as it was", async () => {
    const db = await indexed();
    const before = structuredClone({ units: db.units, embeddings: db.embeddings });

    expect(await compile(QWEN)).toMatchObject({
      ok: false, code: "RETRIEVAL_COMPILE_UNIT_WRITE_FAILED", reason: "RETRIEVAL_STORE_WRITE_FAILED",
    });
    expect(db.runs.map((run) => [run.retrieval_profile_id, run.status]))
      .toEqual([[BGE.id, "completed"], [QWEN.id, "failed"]]);
    expect({ units: db.units, embeddings: db.embeddings }).toEqual(before);
  });
});

describe("backfillProfileVectors", () => {
  it("adds target vectors to the stored units and touches nothing else", async () => {
    const db = await indexed();
    const before = structuredClone({ runs: db.runs, units: db.units, old: db.vectorsOf(BGE.id) });

    expect(await backfill()).toEqual({ ok: true, runId: db.runs[0].run_id, embedded: 3, complete: true });
    expect(db.vectorsOf(QWEN.id).map((row) => row.unit_id).sort()).toEqual(db.units.map((row) => row.unit_id).sort());
    expect({ runs: db.runs, units: db.units, old: db.vectorsOf(BGE.id) }).toEqual(before);
  });

  it("is bounded per call, resumes, and embeds nothing once complete", async () => {
    const db = await indexed();
    const sent: string[] = [];

    expect(await backfill(sent, { maxUnits: 2 })).toMatchObject({ embedded: 2, complete: false });
    expect(await backfill(sent, { maxUnits: 2 })).toMatchObject({ embedded: 1, complete: true });
    expect(await backfill(sent)).toMatchObject({ embedded: 0, complete: true });
    expect(new Set(sent).size).toBe(3);
    expect(sent).toHaveLength(3);
    expect(db.vectorsOf(QWEN.id)).toHaveLength(3);
  });

  it.each([undefined, "1", "TRUE", "false"])("does no I/O when the flag is %s", async (value) => {
    const db = await indexed();
    vi.stubEnv("TAVONEL_RETRIEVAL_VECTOR_BACKFILL", value);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    expect(await backfill()).toEqual({ ok: false, code: "RETRIEVAL_BACKFILL_DISABLED" });
    expect(fetch).not.toHaveBeenCalled();
    expect(db.vectorsOf(QWEN.id)).toHaveLength(0);
  });

  it("refuses the source profile as target, before any write", async () => {
    const db = await indexed();
    db.writes.length = 0;

    expect(await backfill([], { targetProfile: BGE })).toEqual({ ok: false, code: "RETRIEVAL_BACKFILL_PROFILE_INCOMPATIBLE" });
    expect(db.writes).toEqual([]);
  });

  it("writes no vector when the embedder serves another model", async () => {
    const db = await indexed();

    expect(await backfill([], { embedder: embedder(BGE) }))
      .toMatchObject({ ok: false, code: "RETRIEVAL_COMPILE_EMBEDDING_INCOMPATIBLE" });
    expect(db.vectorsOf(QWEN.id)).toHaveLength(0);
  });

  it("needs a completed source run", async () => {
    database();
    vi.stubEnv("TAVONEL_RETRIEVAL_VECTOR_BACKFILL", "true");
    // The profile check comes first and an unindexed workspace has no profile row.
    expect(await backfill()).toEqual({ ok: false, code: "RETRIEVAL_PROFILE_NOT_FOUND" });
  });
});
