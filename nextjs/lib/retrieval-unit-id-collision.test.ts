import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectionCandidateArtifact } from "./collection-compiler";
import { compileRetrievalArtifacts } from "./retrieval-compile";
import { buildBgeM3BaselineProfile } from "./retrieval-profile";
import { reclaimAbandonedCompileRuns } from "./retrieval-store";
import { compileRetrievalUnits } from "./retrieval-units";

/*
  Regression for ADR-incremental-multi-doc-world-compile §3. unit_id is stableId(collection, view,
  discriminator): the manifest digest is not in it, so that a quarantine keyed by unit_id survives a
  new World version, while the units table's primary key is (workspace_key, unit_id). A second
  version of one collection that repeats a chunk id used to collide with the first version's
  completed run, permanently. The real compiler, orchestrator and reclaim run here; only PostgREST is
  stood in for, with the primary key enforced.
*/

const WORKSPACE = "pilot-acme01";
const COLLECTION = `collection-${"a".repeat(32)}`;
const FIRST = `sha256:${"1".repeat(64)}`;
const SECOND = `sha256:${"2".repeat(64)}`;
const ACTOR = "11111111-2222-3333-4444-555555555555";
const PROFILE = buildBgeM3BaselineProfile(WORKSPACE, "rev-embed-fixture", "rev-rerank-fixture");

function artifact(manifestDigest: string): CollectionCandidateArtifact {
  const chunk = {
    chunkId: "chunk-1", logicalId: "doc-1#region-1", sourceId: "doc-1", sourceVersionId: "c".repeat(64),
    text: "The notice period is 45 days.", pageNumber1: 1, bbox1000: [10, 20, 30, 40],
    claimIds: [], entityIds: [], evidenceId: "evidence-1",
    authority: "signed_contract", authorityTier: "contract", authorityScore: 0.9,
  };
  return {
    collectionId: COLLECTION,
    manifestDigest,
    ontology: { nodes: [], edges: [] },
    package: {
      files: [{ path: "rag/chunks.jsonl", mediaType: "application/x-ndjson", sizeBytes: 0, sha256: "0".repeat(64), content: JSON.stringify(chunk) }],
    },
  } as unknown as CollectionCandidateArtifact;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

type Row = Record<string, string>;

/** PostgREST reduced to the filters this path sends: eq, neq and in. */
function database() {
  const runs: Row[] = [];
  let units: Row[] = [];
  const versions = new Map<string, string>();
  const matches = (row: Row, query: URLSearchParams) => [...query].every(([column, filter]) => {
    if (column === "select") return true;
    const value = filter.slice(filter.indexOf(".") + 1);
    if (filter.startsWith("eq.")) return row[column] === value;
    if (filter.startsWith("neq.")) return row[column] !== value;
    if (filter.startsWith("in.")) return value.slice(1, -1).split(",").includes(row[column]);
    return true;
  });
  const reply = (status: number, payload: unknown = []) =>
    ({ ok: status < 300, status, json: async () => payload }) as unknown as Response;
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const at = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const table = at.pathname.split("/").pop();
    if (table === "foundation_retrieval_profiles") return reply(200, [{ id: PROFILE.id }]);
    if (table === "foundation_world_versions") {
      return reply(200, [...versions].map(([manifest_digest, lifecycle_status]) => ({
        workspace_key: WORKSPACE, collection_id: COLLECTION, manifest_digest, lifecycle_status,
      })).filter((row) => matches(row, at.searchParams)));
    }
    if (table === "foundation_retrieval_compile_runs") {
      if (method === "POST") runs.push(...[body].flat());
      else if (method === "PATCH") runs.filter((run) => matches(run, at.searchParams)).forEach((run) => Object.assign(run, body));
      else return reply(200, runs.filter((run) => matches(run, at.searchParams)));
      return reply(200);
    }
    if (table === "foundation_retrieval_units") {
      if (method === "GET") return reply(200, units.filter((row) => matches(row, at.searchParams)));
      if (method === "DELETE") {
        units = units.filter((row) => !matches(row, at.searchParams));
        return reply(200);
      }
      const rows = [body].flat() as Row[];
      if (rows.some((row) => units.some((held) => held.workspace_key === row.workspace_key && held.unit_id === row.unit_id))) {
        return reply(409);
      }
      units.push(...rows);
      return reply(201);
    }
    return reply(200);
  });
  return {
    runs,
    units: () => units,
    activate(manifestDigest: string) {
      for (const key of versions.keys()) versions.set(key, "superseded");
      versions.set(manifestDigest, "active");
    },
  };
}

const build = (manifestDigest: string) => compileRetrievalArtifacts({
  workspaceKey: WORKSPACE, collectionId: COLLECTION, worldManifestDigest: manifestDigest,
  artifact: artifact(manifestDigest), profile: PROFILE, actorUserId: ACTOR, embedder: null,
});

describe("unit_id across World versions of one collection", () => {
  it("stays the same id for different manifests, so a quarantine keeps applying", () => {
    const [first] = compileRetrievalUnits(artifact(FIRST), PROFILE.views).units;
    const [second] = compileRetrievalUnits(artifact(SECOND), PROFILE.views).units;
    expect(second.unitId).toBe(first.unitId);
    expect(second.contentDigest).not.toBe(first.contentDigest);
  });

  it("indexes the second version, then the first again after a rollback", async () => {
    const db = database();
    const states = () => db.runs.map((run) => [run.status, run.error_reason ?? null]);
    const owners = () => [...new Set(db.units().map((row) => row.compile_run_id))];

    db.activate(FIRST);
    expect((await build(FIRST)).ok).toBe(true);
    const ids = db.units().map((row) => row.unit_id);
    expect(await reclaimAbandonedCompileRuns({ workspaceKey: WORKSPACE, collectionId: COLLECTION }))
      .toEqual({ ok: true, value: 0 });

    db.activate(SECOND);
    expect((await build(SECOND)).ok).toBe(true);
    expect(states()).toEqual([["failed", "RETRIEVAL_COMPILE_RUN_SUPERSEDED"], ["completed", null]]);
    expect(owners()).toEqual([db.runs[1].run_id]);
    expect(db.units().map((row) => row.unit_id)).toEqual(ids);

    db.activate(FIRST);
    expect((await build(FIRST)).ok).toBe(true);
    expect(db.runs.map((run) => run.status)).toEqual(["failed", "failed", "completed"]);
    expect(owners()).toEqual([db.runs[2].run_id]);
  });

  it("releases nothing when the caller's manifest is not the active World", async () => {
    const db = database();
    db.activate(FIRST);
    expect((await build(FIRST)).ok).toBe(true);
    // A stale build of another manifest must not remove the active World's index.
    expect(await build(SECOND)).toMatchObject({ ok: false, code: "RETRIEVAL_COMPILE_UNIT_WRITE_FAILED" });
    expect(db.runs.map((run) => run.status)).toEqual(["completed", "failed"]);
    expect(db.units().every((row) => row.compile_run_id === db.runs[0].run_id)).toBe(true);
  });
});
