import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectionCandidateArtifact } from "./collection-compiler";
import { compileRetrievalArtifacts } from "./retrieval-compile";
import { buildBgeM3BaselineProfile } from "./retrieval-profile";
import { reclaimAbandonedCompileRuns } from "./retrieval-store";
import { compileRetrievalUnits } from "./retrieval-units";

/*
  REPRODUCTION OF A KNOWN DEFECT, NOT A SPECIFICATION (ADR-incremental-multi-doc-world-compile §3).

  unit_id is stableId(collection, view, discriminator): the manifest digest is not in it, while the
  units table's primary key is (workspace_key, unit_id). A second World version of one collection that
  repeats a chunk id therefore collides with the completed run of the first. Reclaim does not help: it
  never touches a completed run. The real compiler, orchestrator and reclaim run here; only PostgREST
  is stood in for, with the primary key enforced.

  When this is fixed, these expectations should flip. Change them with the fix; do not preserve them.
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

describe("unit_id across World versions of one collection (known defect)", () => {
  it("is the same id for different manifests, with different content digests", () => {
    const [first] = compileRetrievalUnits(artifact(FIRST), PROFILE.views).units;
    const [second] = compileRetrievalUnits(artifact(SECOND), PROFILE.views).units;
    expect(second.unitId).toBe(first.unitId);
    expect(second.contentDigest).not.toBe(first.contentDigest);
  });

  it("makes the second version's index build fail while the first run stays completed", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));
    const runs = new Map<string, Record<string, unknown>>();
    const unitKeys = new Map<string, string>();
    const reply = (status: number, payload: unknown = []) =>
      ({ ok: status < 300, status, json: async () => payload }) as unknown as Response;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const at = new URL(String(url));
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (at.pathname.endsWith("foundation_retrieval_profiles")) return reply(200, [{ id: PROFILE.id }]);
      if (at.pathname.endsWith("foundation_retrieval_compile_runs")) {
        if (method === "POST") {
          for (const row of [body].flat()) runs.set(row.run_id, { ...row });
        } else if (method === "PATCH") {
          Object.assign(runs.get(at.searchParams.get("run_id")!.slice(3))!, body);
        } else {
          return reply(200, [...runs.values()].filter((run) => run.status !== "completed"));
        }
        return reply(200);
      }
      if (at.pathname.endsWith("foundation_retrieval_units")) {
        if (method === "DELETE") {
          const run = at.searchParams.get("compile_run_id")!.slice(3);
          for (const [key, owner] of unitKeys) if (owner === run) unitKeys.delete(key);
          return reply(200);
        }
        const rows = [body].flat() as Array<Record<string, string>>;
        if (rows.some((row) => unitKeys.has(`${row.workspace_key}/${row.unit_id}`))) return reply(409);
        for (const row of rows) unitKeys.set(`${row.workspace_key}/${row.unit_id}`, row.compile_run_id);
        return reply(201);
      }
      return reply(200);
    });

    const build = (manifestDigest: string) => compileRetrievalArtifacts({
      workspaceKey: WORKSPACE, collectionId: COLLECTION, worldManifestDigest: manifestDigest,
      artifact: artifact(manifestDigest), profile: PROFILE, actorUserId: ACTOR, embedder: null,
    });

    expect((await build(FIRST)).ok).toBe(true);
    expect(await reclaimAbandonedCompileRuns({ workspaceKey: WORKSPACE, collectionId: COLLECTION }))
      .toEqual({ ok: true, value: 0 });
    expect(await build(SECOND)).toMatchObject({ ok: false, code: "RETRIEVAL_COMPILE_UNIT_WRITE_FAILED" });
    expect([...runs.values()].map((run) => run.status)).toEqual(["completed", "failed"]);
  });
});
