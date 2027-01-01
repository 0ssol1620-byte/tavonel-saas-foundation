import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sourceAnchorLabel } from "../../shared/sourceAnchor";
import { COLLECTION_SOURCE_MANIFEST } from "./collection-source-access";
import { compileCollectionCandidate, type CollectionOcrInput } from "./collection-compiler";
import { buildContextPacket, parseContextPacket } from "./context-packet";
import { PRODUCT_CORE_RESPONSE_SCHEMA, projectProductCoreV2Candidate } from "./core-runtime-v2";
import { answerFromContextPacket, answerGroundedQuestion, parseChunks } from "./grounded-ask";
import { prepareNativeTextCompileInput, type NativeTextCollectionInput } from "./native-text-compile-input";
import { indexNativeText } from "./native-text-segmentation";
import { createCanonicalFacade } from "./remote-mcp-facade";
import { loadUnitsByIds, persistRetrievalUnits } from "./retrieval-store";
import { compileRetrievalUnits } from "./retrieval-units";
import { resolveCitationRegion } from "./workspace-ask-copy";
import { buildWorldReadModel } from "./world-read-model";

/*
  One native text source per intake format, carried the whole read way:
  Core projection -> retrieval units -> store write and read -> context packet and Ask -> World read
  model -> remote MCP search and fetch. No page or box appears anywhere on that way.

  The database is a fake PostgREST that returns only the columns a select names, so a read that
  forgets `source_anchor` fails here.
*/

const gate = vi.hoisted(() => ({ live: true }));
vi.mock("../../shared/nativeTextInputs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/nativeTextInputs")>()),
  get NATIVE_TEXT_INPUTS_LIVE() { return gate.live; },
}));

const db = vi.hoisted(() => ({ units: [] as Array<Record<string, unknown>>, selects: [] as string[] }));
vi.mock("./supabase-admin", () => ({
  readSupabaseAdminConfig: () => ({ url: "https://db.test", serviceRoleKey: "k".repeat(40) }),
  supabaseAdminRequest: async (_config: unknown, path: string, init: RequestInit = {}) => {
    const url = new URL(path, "https://db.test");
    if (url.pathname.endsWith("quarantines")) return Response.json([]);
    if (init.method === "POST") {
      db.units.push(...JSON.parse(String(init.body)) as Array<Record<string, unknown>>);
      return new Response(null, { status: 201 });
    }
    const select = url.searchParams.get("select") ?? "";
    db.selects.push(select);
    const columns = select.split(",");
    return Response.json(db.units.map((row) => Object.fromEntries(columns.map((column) => [column, row[column] ?? null]))));
  },
}));

const id = (prefix: string, seed: string) => `${prefix}_${createHash("sha256").update(seed).digest("hex")}`;
const COLLECTION = `collection-${"7".repeat(32)}`;
const WORKSPACE = "pilot-alpha";
const RUN = `retrieval-run-${"1".repeat(32)}`;

const FORMATS = [
  { format: "md", text: "# Setup\n\n## Install\n\nRun the installer for the feedwater pump at 42 bar.\n", kind: "text_lines" },
  { format: "txt", text: "The feedwater pump runs at 42 bar.\nThe drain valve stays closed.\n", kind: "text_lines" },
  { format: "csv", text: "name,pressure\nfeedwater pump,42\n", kind: "table_rows" },
  { format: "json", text: '{\n  "equipment": "feedwater pump",\n  "pressure": 42\n}\n', kind: "json_pointer" },
] as const;

async function nativeWorld({ format, text }: (typeof FORMATS)[number]) {
  const bytes = new TextEncoder().encode(text);
  const versionKey = createHash("sha256").update(bytes).digest("hex");
  const documentId = `doc-${format}`;
  const prepared = await prepareNativeTextCompileInput({ documentId, versionKey, format, bytes });
  if (!prepared.ok) throw new Error(prepared.code);
  const segmented = indexNativeText(prepared.input).segment();
  if (!segmented.ok) throw new Error(segmented.code);
  const input: NativeTextCollectionInput = {
    ...prepared.input,
    sourceKind: "native_text",
    textKey: `immutable/${WORKSPACE}/${WORKSPACE}/${documentId}/${versionKey}/sanitized.utf8`,
    regions: segmented.regions,
  };

  const src = id("src", format);
  const dv = id("dv", format);
  const located = segmented.regions.map((region) => ({ region, evidenceId: id("ev", `${format}-${region.regionId}`) }));
  const chunks = located.map(({ region, evidenceId }) => ({
    chunkId: id("chunk", `${format}-${region.regionId}`),
    logicalId: id("ku", region.regionId),
    text: region.text,
    sourceId: src,
    sourceVersionId: dv,
    evidenceId,
    evidenceIds: [evidenceId],
    evidenceRefs: [{ documentId: src, documentVersionId: dv, sourceAnchor: region.anchor }],
    authority: "official",
    claimIds: [],
    entityIds: [],
  }));
  const objects = located.map(({ evidenceId }) => ({
    stableId: id("ko_evidence", evidenceId), kind: "evidence", links: [], sourceRefs: [], payload: { evidenceId },
  }));
  const files = Object.entries({
    ...Object.fromEntries(["ontology/knowledge.jsonld", "ontology/knowledge.ttl", "graph/nodes.csv", "graph/relationships.csv",
      "rag/documents.jsonl", "provenance/activities.jsonl"].map((path) => [path, "{}\n"])),
    "validation/report.json": `${JSON.stringify({ status: "passed", reviewReasons: [] })}\n`,
    [COLLECTION_SOURCE_MANIFEST]: `${JSON.stringify([{ documentId: src, documentVersionId: dv, sourceSha256: input.inputSha256 }])}\n`,
    "canonical/model.json": `${JSON.stringify({ schemaVersion: "canonical-knowledge-1.0.0", collectionId: COLLECTION, objects })}\n`,
    "rag/chunks.jsonl": chunks.map((chunk) => `${JSON.stringify(chunk)}\n`).join(""),
  }).map(([path, content]) => ({
    path, mediaType: "application/json", sizeBytes: Buffer.byteLength(content), content,
    sha256: `sha256:${createHash("sha256").update(content).digest("hex")}`,
  }));
  const projected = projectProductCoreV2Candidate({
    schemaVersion: PRODUCT_CORE_RESPONSE_SCHEMA,
    status: "completed",
    runtime: "tavonel-python-core-v2",
    candidate: {
      worldStateId: id("ws", format),
      manifestDigest: `sha256:${"b".repeat(64)}`,
      lifecycle: "candidate",
      canonicalDocuments: [],
      canonicalKnowledgeModel: { collectionId: COLLECTION, objects },
      units: located.map(({ region, evidenceId }) => ({
        sourceContentSha256: input.inputSha256, sourceAnchor: region.anchor, text: region.text, evidenceId,
      })),
      artifactHashes: {},
      diff: {}, impact: {}, recompilation: {},
      directoryPlan: [{ path: "Sources", kind: "root", sourceIds: [] }],
      package: { roots: ["source"], files, signatureStatus: "external_signer_required" },
      validation: {
        status: "passed", deterministicMaterialization: true, sourceCoverage: true,
        evidenceCoverage: true, immutableInputsOnly: true,
      },
      reviewReasons: [],
    },
    artifacts: [],
    receipt: {
      requestId: `native-${format}`, inputSha256: input.inputSha256, outputSha256: `sha256:${"e".repeat(64)}`,
      coreReleaseDigest: `sha256:${"f".repeat(64)}`, matchingPolicy: "legacy", candidatePromotion: false,
      equivalence: "not_run", totalArtifacts: 1, rebuiltArtifacts: 1, workAvoidedArtifacts: 0,
    },
  } as unknown as Parameters<typeof projectProductCoreV2Candidate>[0], [input]);
  if (!projected) throw new Error("the Core V2 projection refused the fixture");
  const artifact = {
    ...projected,
    coreExecution: {
      status: "completed" as const,
      runtime: "tavonel-python-core-v2",
      worldStateId: id("ws", format),
      receipt: { requestId: `native-${format}`, outputSha256: `sha256:${"e".repeat(64)}`, candidatePromotion: false as const, equivalence: "not_run" as const },
    },
  };
  return { artifact, input, documentId, versionKey, regions: segmented.regions };
}

beforeEach(() => { gate.live = true; db.units = []; db.selects = []; });

it("declares fetch anchors only while the native route is live", async () => {
  const schema = async () => {
    vi.resetModules();
    const { CANONICAL_TOOL_DEFINITIONS } = await import("./remote-mcp-facade");
    return CANONICAL_TOOL_DEFINITIONS[1]!.outputSchema as { properties: { metadata: { properties: Record<string, unknown> } } };
  };
  expect((await schema()).properties.metadata.properties).toHaveProperty("anchors");
  gate.live = false;
  expect((await schema()).properties.metadata.properties).not.toHaveProperty("anchors");
});

describe.each(FORMATS)("a .$format source, read back end to end", (fixture) => {
  it("keeps its anchor from the store to the Ask citation and the read model", async () => {
    const { artifact, documentId, versionKey, regions } = await nativeWorld(fixture);

    const parsed = parseChunks(artifact);
    expect(parsed).toHaveLength(regions.length);
    expect(parsed.every((chunk) => chunk.pageNumber1 === null && chunk.sourceAnchor?.kind === fixture.kind)).toBe(true);

    const compiled = compileRetrievalUnits(artifact, ["section"]);
    expect(compiled.units).toHaveLength(regions.length);
    expect(compiled.units[0]).toMatchObject({ documentId, pageNumber1: null, bbox1000: null, sourceAnchor: regions[0]!.anchor });

    expect(await persistRetrievalUnits({ workspaceKey: WORKSPACE, compileRunId: RUN, units: compiled.units })).toMatchObject({ ok: true });
    const loaded = await loadUnitsByIds(WORKSPACE, RUN, compiled.units.map((unit) => unit.unitId));
    if (!loaded.ok) throw new Error(loaded.code);
    expect(db.selects.at(-1)!.split(",")).toContain("source_anchor");
    expect(loaded.value.map((unit) => unit.sourceAnchor)).toEqual(compiled.units.map((unit) => unit.sourceAnchor));

    const model = buildWorldReadModel(artifact, COLLECTION);
    expect(model).not.toBeNull();
    expect(model!.evidence).toHaveLength(regions.length);
    expect(model!.evidence[0]).toMatchObject({ sourceId: documentId, page: null, bbox: null, sourceAnchor: regions[0]!.anchor });

    // Ask, artifact path.
    const answer = answerGroundedQuestion(artifact, "feedwater pump")!;
    expect(answer.status).toBe("grounded");
    expect(answer.citations[0]).toMatchObject({ pageNumber1: null, bbox1000: null, sourceAnchor: { kind: fixture.kind } });
    // The artifact path cites the Core's own ids, as it does for a Core PDF; with the product's, the anchor resolves.
    expect(resolveCitationRegion({ ...answer.citations[0]!, sourceId: documentId, sourceVersionId: versionKey }, model!.evidence))
      .toMatch(new RegExp(`^${answer.citations[0]!.evidenceId}:`));

    // Ask, compiled path: the stored unit through the context packet.
    const packet = buildContextPacket(loaded.value.map((unit) => ({
      unitId: unit.unitId, text: unit.text, claimIds: unit.claimIds, entityIds: unit.entityIds,
      sourceVersionId: unit.documentVersionKey, evidenceIds: unit.evidenceIds,
      pageNumber1: unit.pageNumber1, bbox1000: unit.bbox1000, authority: unit.authority!, sourceAnchor: unit.sourceAnchor,
    })), { worldId: COLLECTION, worldVersion: artifact.manifestDigest, retrievalProfile: "p", question: "feedwater pump" });
    expect(parseContextPacket(JSON.parse(JSON.stringify(packet)))).not.toBeNull();
    const compiledAnswer = answerFromContextPacket(packet, { collectionId: COLLECTION, manifestDigest: artifact.manifestDigest });
    expect(compiledAnswer.citations[0]!.sourceAnchor).toEqual(loaded.value[0]!.sourceAnchor);
    expect(resolveCitationRegion(compiledAnswer.citations[0]!, model!.evidence)).not.toBeNull();
  });

  it("is cited by remote MCP search and fetch with anchors and empty page lists", async () => {
    const { artifact } = await nativeWorld(fixture);
    const model = buildWorldReadModel(artifact, COLLECTION)!;
    const first = model.evidence[0]!;
    const label = sourceAnchorLabel(first.sourceAnchor!);
    const evidenceId = first.id.slice(0, first.id.indexOf(":"));
    const facade = createCanonicalFacade({
      handle: async () => null,
      origin: "https://tavonel.test",
      principal: { workspaceKey: WORKSPACE, authorizationRevision: 1 },
      key: Buffer.alloc(32, 7),
      call: async ({ path }) => path.endsWith("/search")
        ? {
          code: "SEARCH_RESULTS", retrievalPath: "compiled-retrieval-v1", degradations: [],
          activeWorld: { manifestDigest: artifact.manifestDigest },
          contextPacket: { heldConflicts: [], abstentionReasons: [], items: [{
            unitId: "u1", text: first.excerpt, sourceVersionId: first.sourceVersionId, evidenceIds: [evidenceId],
            pageNumber1: null, bbox1000: null, sourceAnchor: first.sourceAnchor,
          }] },
        }
        : { code: "OK", world: { manifestDigest: artifact.manifestDigest }, evidence: model.evidence },
    });
    const call = async (name: string, args: Record<string, unknown>) => (await facade({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    }) as { result: { isError: boolean; content: Array<{ text: string }>; structuredContent: Record<string, unknown> } }).result;

    const found = await call("search", { query: "feedwater pump", world_id: COLLECTION });
    expect(found.isError, found.content[0]!.text).toBe(false);
    const [result] = found.structuredContent.results as Array<{ id: string; title: string }>;
    expect(result!.title).toBe(`Source ${first.sourceVersionId}, ${label}`);

    const fetched = await call("fetch", { id: result!.id });
    expect(fetched.isError, fetched.content[0]!.text).toBe(false);
    const output = fetched.structuredContent as { text: string; metadata: Record<string, unknown> };
    expect(output.metadata).toMatchObject({ pages: [], bboxes: [] });
    expect(output.metadata.anchors).toEqual([{ evidence_id: first.id, source_version_id: first.sourceVersionId, ...first.sourceAnchor }]);
    expect(output.text).toContain(`Cited ${label} in source`);
    expect(output.text).not.toContain("Open the cited");
  });
});

const PDF_VERSION = "a".repeat(64);
/** The fallback compiler's artifact as the compile run stores it. */
function pdfArtifact() {
  const artifact = compileCollectionCandidate([pdfInput()]);
  return {
    ...artifact,
    coreExecution: {
      status: "completed" as const, runtime: "tavonel-collection-compiler-ts-v1", worldStateId: null,
      receipt: { requestId: "pdf-control", outputSha256: `sha256:${"e".repeat(64)}`, candidatePromotion: false as const, equivalence: "not_run" as const },
    },
  };
}

function pdfInput(): CollectionOcrInput {
  const sanitizedKey = `immutable/pilot/pilot/documents/doc-pdf/${PDF_VERSION}/sanitized.pdf`;
  const text = "The feedwater pump runs at 42 bar.";
  return {
    documentId: "doc-pdf", versionKey: PDF_VERSION, sanitizedKey,
    ocrJsonKey: sanitizedKey.replace("sanitized.pdf", "ocr.json"),
    pageCount: 1, text, inputSha256: `sha256:${PDF_VERSION}`, sourceImmutableKey: sanitizedKey,
    regions: [{
      regionId: "r1", pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph", text,
      bbox1000: [100, 120, 900, 240], confidence: 1, authority: "official",
    }],
  };
}

describe("page evidence is held to what it was", () => {
  const chunkRows = (artifact: { package: { files: Array<{ path: string; content: string }> } }) =>
    artifact.package.files.find((file) => file.path === "rag/chunks.jsonl")!.content
      .split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);

  it("carries no anchor on a PDF answer, unit, packet or stored row", async () => {
    const artifact = pdfArtifact();
    const answer = answerGroundedQuestion(artifact, "feedwater pump")!;
    expect(answer.citations[0]).toMatchObject({ pageNumber1: 1 });
    expect(answer.citations[0]).not.toHaveProperty("sourceAnchor");
    const { units } = compileRetrievalUnits(artifact, ["section"]);
    expect(units[0]).not.toHaveProperty("sourceAnchor");
    await persistRetrievalUnits({ workspaceKey: WORKSPACE, compileRunId: RUN, units });
    expect(db.units[0]).not.toHaveProperty("source_anchor");
  });

  it("does not name source_anchor in any read while the gate is off", async () => {
    gate.live = false;
    await loadUnitsByIds(WORKSPACE, RUN, [`retrieval-unit-${"a".repeat(32)}`]);
    expect(db.selects.at(-1)).not.toContain("source_anchor");
  });

  it("still refuses a read model for a PDF row that lost its page, anchor or no anchor", async () => {
    const artifact = pdfArtifact();
    expect(buildWorldReadModel(artifact, artifact.collectionId)).not.toBeNull();
    const stripped = chunkRows(artifact).map(({ pageNumber1: _page, bbox1000: _box, ...row }) => ({
      ...row, evidenceRefs: [{ sourceAnchor: { kind: "text_lines", lineStart: 1, lineEnd: 1 } }],
    }));
    const forged = {
      ...artifact,
      package: {
        ...artifact.package,
        files: artifact.package.files.map((file) => {
          if (file.path !== "rag/chunks.jsonl") return file;
          const content = stripped.map((row) => `${JSON.stringify(row)}\n`).join("");
          return { ...file, content, sizeBytes: Buffer.byteLength(content), sha256: `sha256:${createHash("sha256").update(content).digest("hex")}` };
        }),
      },
    };
    expect(buildWorldReadModel(forged, artifact.collectionId)).toBeNull();
  });
});
