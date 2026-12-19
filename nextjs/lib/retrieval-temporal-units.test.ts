import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectionCandidateArtifact } from "./collection-compiler";
import { parseChunks } from "./grounded-ask";
import { persistRetrievalUnits } from "./retrieval-store";
import { compileRetrievalUnits, type RetrievalUnit } from "./retrieval-units";

const COLLECTION = `collection-${"a".repeat(32)}`;
const MANIFEST = `sha256:${"1".repeat(64)}`;

function chunk(overrides: Record<string, unknown> = {}) {
  return {
    chunkId: "chunk-1",
    logicalId: "doc-1#region-1",
    text: "The fee was 10% until 2025-02-01.",
    sourceId: "doc-1",
    sourceVersionId: "c".repeat(64),
    evidenceId: "evidence-1",
    pageNumber1: 1,
    bbox1000: [10, 20, 30, 40],
    authority: "official_policy",
    ...overrides,
  };
}

function artifact(rows: unknown[]): CollectionCandidateArtifact {
  return {
    collectionId: COLLECTION,
    manifestDigest: MANIFEST,
    ontology: { nodes: [], edges: [] },
    package: {
      files: [{
        path: "rag/chunks.jsonl",
        mediaType: "application/x-ndjson",
        sizeBytes: 0,
        sha256: "0".repeat(64),
        content: rows.map((row) => JSON.stringify(row)).join("\n"),
      }],
    },
  } as unknown as CollectionCandidateArtifact;
}

const WORKSPACE = "pilot-acme01";
const RUN = `retrieval-run-${"b".repeat(32)}`;

function unit(overrides: Partial<RetrievalUnit> & { unitId: string }): RetrievalUnit {
  return {
    unitType: "section",
    collectionId: COLLECTION,
    worldManifestDigest: MANIFEST,
    documentId: "doc-1",
    documentVersionKey: "c".repeat(64),
    text: `text for ${overrides.unitId}`,
    pageNumber1: 1,
    bbox1000: [10, 20, 30, 40],
    claimIds: [],
    entityIds: [],
    evidenceIds: ["evidence-1"],
    authority: "official_policy",
    authorityScore: 0.8,
    contentDigest: `sha256:${"d".repeat(64)}`,
    ...overrides,
  };
}

describe("temporal validity on grounded chunks and retrieval units", () => {
  it("parses camelCase and snake_case valid-time fields, rejecting malformed or inverted intervals", () => {
    const parsed = parseChunks(artifact([
      chunk({ chunkId: "c1", validFrom: "2023-03-05", validTo: "2024-01-01" }),
      chunk({ chunkId: "c2", valid_from: "2025-01-01", valid_to: null }),
      chunk({ chunkId: "c3", validFrom: "2023-02-30" }),
      chunk({ chunkId: "c4", validFrom: "2024-01-01", validTo: "2024-01-01" }),
    ]) as never);
    expect(parsed.map((item) => item.chunkId)).toEqual(["c1", "c2"]);
    expect(parsed[0]).toMatchObject({ validFrom: "2023-03-05", validTo: "2024-01-01" });
    expect(parsed[1]).toMatchObject({ validFrom: "2025-01-01", validTo: null });
  });

  it("propagates validity into compiled units without changing undated unit digests", () => {
    const dated = compileRetrievalUnits(
      artifact([chunk({ validFrom: "2023-03-05", validTo: "2024-01-01" })]),
      ["section"],
    ).units;
    expect(dated).toHaveLength(1);
    expect(dated[0]).toMatchObject({ validFrom: "2023-03-05", validTo: "2024-01-01" });

    const undated = compileRetrievalUnits(artifact([chunk()]), ["section"]).units;
    expect(undated).toHaveLength(1);
    expect("validFrom" in undated[0]!).toBe(false);
    expect("validTo" in undated[0]!).toBe(false);
    expect(undated[0]!.contentDigest).not.toBe(dated[0]!.contentDigest);
  });

  it("persists valid_from/valid_to when present and omits both columns when absent", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => {
      bodies.push(...(JSON.parse(String(init?.body ?? "[]")) as Array<Record<string, unknown>>));
      return { ok: true, status: 201, json: async () => [] } as unknown as Response;
    });
    try {
      const result = await persistRetrievalUnits({
        workspaceKey: WORKSPACE,
        compileRunId: RUN,
        units: [
          unit({
            unitId: `retrieval-unit-${"1".repeat(32)}`,
            validFrom: "2023-03-05",
            validTo: "2024-01-01",
          } as Partial<RetrievalUnit> & { unitId: string }),
          unit({ unitId: `retrieval-unit-${"2".repeat(32)}` }),
        ],
      });
      expect(result).toEqual({ ok: true, value: 2 });
      const byId = new Map(bodies.map((row) => [String(row.unit_id), row]));
      expect(byId.get(`retrieval-unit-${"1".repeat(32)}`)).toMatchObject({
        valid_from: "2023-03-05",
        valid_to: "2024-01-01",
      });
      const undatedRow = byId.get(`retrieval-unit-${"2".repeat(32)}`)!;
      expect("valid_from" in undatedRow).toBe(false);
      expect("valid_to" in undatedRow).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
