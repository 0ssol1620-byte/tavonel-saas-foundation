import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CollectionOcrInput } from "./collection-compiler";
import { buildPackageDelivery, validateDownloadableCollectionArtifact } from "./collection-download";
import {
  buildProductCoreV2Request,
  projectProductCoreV2Candidate,
  readRevisionCompileSnapshot,
  type ProductCoreCompileInput,
  type ProductCoreV2CompileResponse,
} from "./core-runtime-v2";
import { parseChunks } from "./grounded-ask";
import { buildNativeTextCoreDocument, prepareNativeTextCompileInput, type NativeTextCollectionInput } from "./native-text-compile-input";
import { indexNativeText } from "./native-text-segmentation";
import { persistRetrievalUnits } from "./retrieval-store";
import { compileRetrievalUnits } from "./retrieval-units";

const encode = (text: string) => new TextEncoder().encode(text);
const hex = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

async function native(text: string, format: string, documentId = "doc-text"): Promise<NativeTextCollectionInput> {
  const prepared = await prepareNativeTextCompileInput(
    { documentId, versionKey: hex(text), format, bytes: encode(text) }, { nativeTextLive: true });
  if (!prepared.ok) throw new Error(prepared.code);
  const segmented = indexNativeText(prepared.input).segment();
  if (!segmented.ok) throw new Error(segmented.code);
  return { ...prepared.input, sourceKind: "native_text", regions: segmented.regions,
    textKey: `immutable/pilot/pilot/${documentId}/${prepared.input.versionKey}/sanitized.utf8` };
}

const quoted = (input: NativeTextCollectionInput) => input.regions.map((region) => [region.text, region.anchor]);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("segmentation", () => {
  it("cuts Markdown into paragraphs under their headings, ignoring a hash inside a fence", async () => {
    const input = await native("# Setup\n\nFirst paragraph\nstill first.\n\n## Install\n\n```\n# not a heading\n```\n", "md");
    expect(quoted(input)).toEqual([
      ["# Setup\n\nFirst paragraph\nstill first.",
        { kind: "text_lines", lineStart: 1, lineEnd: 4, headingPath: ["Setup"] }],
      ["## Install\n\n```\n# not a heading\n```",
        { kind: "text_lines", lineStart: 6, lineEnd: 10, headingPath: ["Setup", "Install"] }],
    ]);
  });

  it("cuts a line too long for one region by code points, and every piece quotes its offsets", async () => {
    const line = "😀 pump ".repeat(700);
    const input = await native(`${line}\n`, "txt");
    expect(input.regions.length).toBeGreaterThan(1);
    const index = indexNativeText(input);
    let joined = "";
    for (const { text, anchor } of input.regions) {
      if (anchor.kind !== "text_lines") throw new Error("kind");
      expect(anchor.charStart).toBe(Array.from(joined).length);
      expect(Array.from(line).slice(anchor.charStart, anchor.charEnd).join("")).toBe(text);
      expect(index.matches(anchor, text)).toBe(true);
      joined += text;
    }
    expect(joined).toBe(line);
  });

  it("cuts CSV into records, quoted newlines included, with the header as row 1", async () => {
    const input = await native('name,note\npump,"two\nlines, ""quoted"""\n\nfan,ok\n', "csv");
    const anchor = (row: number) => ({ kind: "table_rows", sheetOrFile: "doc-text.csv", rowStart: row, rowEnd: row,
      headers: ["name", "note"] });
    expect(quoted(input)).toEqual([
      ["name,note", anchor(1)],
      ['pump,"two\nlines, ""quoted"""', anchor(2)],
      ["fan,ok", anchor(4)],
    ]);
  });

  it("cuts JSON by pointer, quoting the source so a large number keeps its digits", async () => {
    const filler = "x".repeat(800);
    const input = await native(`{\n  "a/b~c": 12345678901234567890,\n  "items": [\n    "${filler}",\n    {"price": 3}\n  ]\n}\n`, "json");
    expect(quoted(input)).toEqual([
      ['"a/b~c": 12345678901234567890', { kind: "json_pointer", pointer: "/a~1b~0c", lineStart: 2, lineEnd: 2 }],
      [`"${filler}"`, { kind: "json_pointer", pointer: "/items/0", lineStart: 4, lineEnd: 4 }],
      ['{"price": 3}', { kind: "json_pointer", pointer: "/items/1", lineStart: 5, lineEnd: 5 }],
    ]);
    const index = indexNativeText(input);
    expect(index.anchoredText({ kind: "json_pointer", pointer: "/items/1/price" })).toBe('"price": 3');
  });

  it("names regions by their text, so an inserted paragraph renames nothing after it", async () => {
    const before = await native("same\n\nsame\n\nlast\n", "txt");
    const after = await native("new\n\nsame\n\nsame\n\nlast\n", "txt");
    expect(new Set(before.regions.map((region) => region.regionId)).size).toBe(3);
    expect(after.regions.slice(1).map((region) => region.regionId)).toEqual(before.regions.map((region) => region.regionId));
  });

  it.each([
    ["md", "# A\n\nbody\n", { kind: "text_lines", lineStart: 3, lineEnd: 4 }],
    ["md", "# A\n\nbody\n", { kind: "text_lines", lineStart: 3, lineEnd: 3, headingPath: ["B"] }],
    ["txt", "body\n", { kind: "text_lines", lineStart: 1, lineEnd: 1, charStart: 0, charEnd: 5 }],
    ["txt", "body\n", { kind: "json_pointer", pointer: "" }],
    ["csv", "a,b\n1,2\n", { kind: "table_rows", sheetOrFile: "other.csv", rowStart: 2, rowEnd: 2 }],
    ["csv", "a,b\n1,2\n", { kind: "table_rows", sheetOrFile: "doc-text.csv", rowStart: 2, rowEnd: 3 }],
    ["csv", "a,b\n1,2\n", { kind: "table_rows", sheetOrFile: "doc-text.csv", rowStart: 2, rowEnd: 2, headers: ["a"] }],
    ["json", '{"a":[1]}\n', { kind: "json_pointer", pointer: "/b" }],
    ["json", '{"a":[1]}\n', { kind: "json_pointer", pointer: "/a/01" }],
    ["json", '{"a":[1]}\n', { kind: "json_pointer", pointer: "/__proto__" }],
    ["json", '{"a":[1]}\n', { kind: "json_pointer", pointer: "/a", lineStart: 2, lineEnd: 2 }],
  ] as const)("resolves nothing for a %s anchor that points elsewhere (%#)", async (format, text, anchor) => {
    const input = await native(text, format);
    expect(indexNativeText(input).anchoredText(anchor as never)).toBeNull();
  });

  it("refuses a region that does not quote its anchor before anything is sent", async () => {
    const input = await native("a,b\n1,2\n", "csv");
    const regions = [{ ...input.regions[1]!, text: "1,3" }];
    expect(buildNativeTextCoreDocument(input, { textObjectKey: input.textKey }, regions))
      .toEqual({ ok: false, code: "REGION_TEXT_MISMATCH" });
    expect(() => buildProductCoreV2Request("pilot", [{ ...input, regions }])).toThrow("NATIVE_TEXT_DOCUMENT_INVALID");
  });
});

const PDF_TEXT = "The pump was inspected.";

function pdfInput(): CollectionOcrInput {
  const versionKey = "b".repeat(64);
  const sanitizedKey = `immutable/pilot/pilot/doc-pdf/${versionKey}/sanitized.pdf`;
  return { documentId: "doc-pdf", versionKey, sanitizedKey, ocrJsonKey: sanitizedKey.replace("sanitized.pdf", "ocr.json"),
    pageCount: 1, text: PDF_TEXT, inputSha256: `sha256:${versionKey}`, sourceImmutableKey: sanitizedKey,
    regions: [{ regionId: "p1", pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph", text: PDF_TEXT,
      bbox1000: [1, 1, 999, 999], confidence: 1, authority: "informal" }] };
}

/** A response in the shape Core `89449bd2` emits: native units, refs and chunks carry an anchor and no page. */
function coreResponse(documents: ProductCoreCompileInput[]) {
  const units = documents.flatMap((document) => (document.regions ?? []).map((region, order) => ({
    logicalId: `ku-${document.documentId}-${order}`, sourceId: document.documentId, sourceVersionId: document.versionKey,
    sourceContentSha256: document.inputSha256, text: region.text.trim(), documentPath: ["t"], anchor: region.regionId,
    evidenceId: `ev-${document.documentId}-${order}`, identityState: "new",
    ..."anchor" in region ? { sourceAnchor: region.anchor as unknown } : { pageNumber1: 1 },
  })));
  const chunks = documents.map((document) => {
    const own = units.filter((unit) => unit.sourceId === document.documentId);
    return {
      chunkId: `chunk-${document.documentId}`, logicalId: own[0]!.logicalId, text: own.map((unit) => unit.text).join("\n"),
      sourceId: document.documentId, sourceVersionId: document.versionKey, authority: "informal",
      evidenceId: own[0]!.evidenceId, evidenceIds: own.map((unit) => unit.evidenceId),
      evidenceRefs: own.map((unit) => ({ documentId: document.documentId,
        ..."sourceAnchor" in unit ? { sourceAnchor: unit.sourceAnchor } : { pageNumber1: 1 } })),
      ..."sourceAnchor" in own[0]! ? {} : { pageNumber1: 1, bbox1000: [1, 1, 999, 999] },
    } as Record<string, unknown>;
  });
  return { units, chunks };
}

function candidate(documents: ProductCoreCompileInput[], { units, chunks }: ReturnType<typeof coreResponse>) {
  const content: Record<string, string> = {
    "source/collection-files.json": JSON.stringify(documents.map((document) => ({
      documentId: document.documentId, documentVersionId: document.versionKey, sourceSha256: document.inputSha256 }))),
    "rag/chunks.jsonl": chunks.map((chunk) => JSON.stringify(chunk)).join("\n") + "\n",
    "validation/report.json": JSON.stringify({ status: "passed", reviewReasons: [] }),
  };
  for (const path of ["ontology/knowledge.jsonld", "ontology/knowledge.ttl", "graph/nodes.csv", "graph/relationships.csv",
    "rag/documents.jsonl", "provenance/activities.jsonl"]) content[path] = `${path}\n`;
  return {
    status: "completed", runtime: "tavonel-python-core-v2", schemaVersion: "tavonel.product_core.compile_response.v2",
    candidate: {
      worldStateId: "ws_1", manifestDigest: `sha256:${"a".repeat(64)}`, lifecycle: "candidate", canonicalDocuments: [{}],
      canonicalKnowledgeModel: { collectionId: `collection-${"c".repeat(32)}`,
        objects: [{ stableId: "document-1", kind: "document", payload: { title: "t" }, sourceRefs: [], links: [] }] },
      units, artifactHashes: { "canonical/model": `sha256:${"b".repeat(64)}` }, directoryPlan: [],
      package: { roots: ["rag"], signatureStatus: "external_signer_required", files: Object.entries(content).map(([path, body]) => ({
        path, mediaType: "application/json", sizeBytes: Buffer.byteLength(body), sha256: `sha256:${hex(body)}`, content: body })) },
      validation: { status: "passed", deterministicMaterialization: true, sourceCoverage: true, evidenceCoverage: true,
        immutableInputsOnly: true },
      diff: {}, impact: {}, recompilation: {}, reviewReasons: [],
    },
    artifacts: [],
    receipt: { requestId: "r", equivalence: "not_run" },
  } as unknown as ProductCoreV2CompileResponse;
}

async function mixed() {
  const documents: ProductCoreCompileInput[] = [pdfInput(), await native("# T\n\nalpha\n\nbeta\n", "md")];
  return { documents, response: coreResponse(documents) };
}

function projected(documents: ProductCoreCompileInput[], response: ReturnType<typeof coreResponse>) {
  return projectProductCoreV2Candidate(candidate(documents, response), documents, true, "pilot");
}

describe("a selection of a PDF and a native text", () => {
  it("sends each document on its own route", async () => {
    const { documents } = await mixed();
    const [pdf, text] = buildProductCoreV2Request("pilot", documents).documents;
    expect(pdf).toMatchObject({ ocrObjectKey: expect.any(String), pageCount: 1 });
    expect(text).toMatchObject({ textManifestObjectKey: expect.stringContaining("text-manifest.json"), lineCount: 5 });
    expect(text).not.toHaveProperty("ocrObjectKey");
    expect(text).not.toHaveProperty("pageCount");
    expect(text!.regions[0]).not.toHaveProperty("pageNumber1");
  });

  it("projects anchored evidence into a World package with no invented page", async () => {
    const { documents, response } = await mixed();
    const artifact = projected(documents, response)!;
    expect(artifact.sourceDocuments).toEqual([
      expect.objectContaining({ documentId: "doc-pdf", pageCount: 1 }),
      expect.objectContaining({ sourceKind: "native_text", documentId: "doc-text", lineCount: 5, recordCount: null }),
    ]);
    expect(artifact.sourceDocuments[1]).not.toHaveProperty("pageCount");
    // Ask and the read model read both: the PDF chunk by page, the text chunk by anchor.
    expect(parseChunks(artifact).map((chunk) => [chunk.sourceId, chunk.pageNumber1, chunk.sourceAnchor?.kind]))
      .toEqual([["doc-pdf", 1, undefined], ["doc-text", null, "text_lines"]]);

    const stored = { ...artifact, coreExecution: { status: "completed" as const, runtime: "tavonel-python-core-v2",
      receipt: { requestId: "r", outputSha256: `sha256:${"f".repeat(64)}`, candidatePromotion: false as const } } };
    const valid = validateDownloadableCollectionArtifact(stored, artifact.collectionId)!;
    expect(valid).not.toBeNull();
    expect(buildPackageDelivery(valid).map((file) => file.text).join("")).toContain("[p?.u");
  });

  it("indexes native units by anchor and leaves PDF units as they were", async () => {
    const { documents, response } = await mixed();
    const { units } = compileRetrievalUnits(projected(documents, response)!, ["section"]);
    const [pdf, text] = units;
    expect(pdf).toMatchObject({ documentId: "doc-pdf", pageNumber1: 1 });
    expect(pdf).not.toHaveProperty("sourceAnchor");
    // One chunk joins two regions, so the anchor covers both.
    expect(text).toMatchObject({ documentId: "doc-text", pageNumber1: null, bbox1000: null,
      sourceAnchor: { kind: "text_lines", lineStart: 1, lineEnd: 5 } });

    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://db.example.test");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "k".repeat(32));
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Response(null, { status: 201 });
    }));
    const persist = (list: typeof units) => persistRetrievalUnits({ workspaceKey: "pilot-acme01",
      compileRunId: `retrieval-run-${"1".repeat(32)}`, units: list });
    await persist(units);
    // One column set for the whole insert.
    expect(JSON.parse(bodies[0]!).map((row: Record<string, unknown>) => row.source_anchor))
      .toEqual([null, text!.sourceAnchor]);
    await persist([pdf!]);
    expect(JSON.parse(bodies[1]!)[0]).not.toHaveProperty("source_anchor");
  });

  it.each([
    ["a unit that quotes something else", (r) => { r.units[1]!.text = "gamma"; }],
    ["a unit with a page on a native source", (r) => { Object.assign(r.units[1]!, { pageNumber1: 1 }); }],
    ["a native unit with no anchor", (r) => { delete (r.units[1] as { sourceAnchor?: unknown }).sourceAnchor; }],
    ["an anchor on a PDF unit", (r) => { Object.assign(r.units[0]!, { sourceAnchor: { kind: "text_lines", lineStart: 1, lineEnd: 1 } }); }],
    ["a native source with no unit", (r) => { r.units.splice(1); }],
    ["a native chunk with a page", (r) => { r.chunks[1]!.pageNumber1 = 1; }],
    ["a chunk whose ref names another anchor", (r) => {
      (r.chunks[1]!.evidenceRefs as Array<Record<string, unknown>>)[0] = { sourceAnchor: { kind: "text_lines", lineStart: 5, lineEnd: 5 } };
    }],
  ] as Array<[string, (r: ReturnType<typeof coreResponse>) => void]>)("refuses %s", async (_name, tamper) => {
    const { documents, response } = await mixed();
    const broken = structuredClone(response);
    tamper(broken);
    expect(projected(documents, broken)).toBeNull();
  });

  it("carries sourceAnchor units into a revision compile", async () => {
    const { documents, response } = await mixed();
    const artifact = projected(documents, response)!;
    const expected = { worldStateId: "ws_1", manifestDigest: artifact.manifestDigest };
    const snapshot = readRevisionCompileSnapshot(artifact, expected)!;
    expect(snapshot.units[1]).toMatchObject({ sourceAnchor: { kind: "text_lines" } });
    const request = buildProductCoreV2Request("pilot", documents, new Date(), "core-1", snapshot);
    expect(request.previousActiveWorld!.units).toEqual(response.units);

    const both = structuredClone(artifact);
    Object.assign(both.revisionCompile!.units[1]!, { pageNumber1: 1 });
    expect(readRevisionCompileSnapshot(both, expected)).toBeNull();
  });
});
