import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GENERIC_MIXED_CORPUS_BLUEPRINT,
  advertisedOntologyRelations,
  type CollectionOcrInput,
} from "./collection-compiler";
import { validateDownloadableCollectionArtifact, validatePromotableCollectionArtifact } from "./collection-download";
import { CONTRACT_CLAUSES, clause } from "./compiler-contract";
import {
  CORE_V2_MAX_REQUEST_BYTES,
  CORE_V2_MAX_RESPONSE_BYTES,
  CORE_V2_REVISION_COMPILE_FLAG,
  PRODUCT_CORE_RESPONSE_SCHEMA,
  buildProductCoreV2Request,
  describeCoreReason,
  dispatchProductCoreV2,
  productCoreV2CollectionId,
  productCoreV2RevisionId,
  legacyProductCoreV2CollectionId,
  projectProductCoreV2Candidate,
  readProductCoreV2Env,
  readRevisionCompileSnapshot,
  revisionCompileEnabled,
} from "./core-runtime-v2";

/** One reader for the source files these tests assert against, rather than four inline URLs. */
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const sha = (value: string) => `sha256:${value.repeat(64).slice(0, 64)}`;

function inputs(): CollectionOcrInput[] {
  return ["a", "b"].map((letter, index) => {
    const versionKey = letter.repeat(64);
    const documentId = `doc-${index + 1}`;
    const sanitizedKey = `immutable/pilot/pilot/${documentId}/${versionKey}/sanitized.pdf`;
    const text = `Document ${index + 1} evidence is complete.`;
    return {
      documentId,
      versionKey,
      sanitizedKey,
      ocrJsonKey: sanitizedKey.replace("sanitized.pdf", "ocr.json"),
      pageCount: 1,
      text,
      inputSha256: `sha256:${versionKey}`,
      sourceImmutableKey: sanitizedKey,
      regions: [{
        regionId: `native-${documentId}`,
        pageIndex0: 0,
        pageNumber1: 1,
        order: 0,
        blockType: "paragraph" as const,
        text,
        bbox1000: [100, 120, 900, 240] as [number, number, number, number],
        confidence: 1,
        authority: "informal" as const,
      }],
    };
  });
}

it("keeps connector collection and Core native identity stable while immutable upload revisions change", () => {
  const first = { ...inputs()[0], logicalSourceId: `src-${"a".repeat(64)}` };
  const next = { ...first, documentId: "replacement-upload", versionKey: "b".repeat(64), inputSha256: sha("b"),
    sourceImmutableKey: "immutable/new-upload/sanitized.pdf", sanitizedKey: "immutable/new-upload/sanitized.pdf", ocrJsonKey: "immutable/new-upload/ocr.json" };
  expect(productCoreV2CollectionId("pilot-acme01", [first])).toBe(productCoreV2CollectionId("pilot-acme01", [next]));
  expect(productCoreV2RevisionId("pilot-acme01", [first])).not.toBe(productCoreV2RevisionId("pilot-acme01", [next]));
  expect(buildProductCoreV2Request("pilot-acme01", [next]).documents[0]).toMatchObject({ nativeId: first.logicalSourceId,
    immutableObjectKey: next.sourceImmutableKey, sourceFilename: "replacement-upload.pdf" });
  expect(() => buildProductCoreV2Request("pilot-acme01", [first,next])).toThrow("COLLECTION_SOURCE_IDENTITY_INVALID");
});

/** The validation record the Core sends and the projection now has to read rather than replace. */
const CORE_CHECKS = {
  deterministicMaterialization: true,
  sourceCoverage: true,
  evidenceCoverage: true,
  immutableInputsOnly: true,
};

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalize(item)}`)
    .join(",")}}`;
}

async function digest(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return `sha256:${[...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

const requiredPaths = [
  // The Core always emits its source manifest, and the signed download refuses a package without one.
  "source/collection-files.json",
  "ontology/knowledge.jsonld",
  "ontology/knowledge.ttl",
  "graph/nodes.csv",
  "graph/relationships.csv",
  "rag/documents.jsonl",
  "rag/chunks.jsonl",
  "provenance/activities.jsonl",
  "validation/report.json",
];

async function candidateFixture() {
  const collectionId = productCoreV2CollectionId("pilot", inputs());
  const files = await Promise.all(requiredPaths.map(async (path) => {
    const content = path === "validation/report.json"
      ? `${JSON.stringify({ status: "passed", reviewReasons: [] })}\n`
      : path === "source/collection-files.json"
        // A v2 Core manifest row: no OCR v3 reader metadata.
        ? `${JSON.stringify(inputs().map((input) => ({
          documentId: input.documentId, documentVersionId: input.versionKey, sourceSha256: input.inputSha256,
        })))}\n`
        : `${path}\n`;
    return {
      path,
      mediaType: path.endsWith(".csv") ? "text/csv" : "application/json",
      sizeBytes: Buffer.byteLength(content, "utf8"),
      sha256: await digest(content),
      content,
    };
  }));
  return {
    worldStateId: "ws_candidate_1",
    manifestDigest: sha("a"),
    lifecycle: "candidate" as const,
    canonicalDocuments: [{}],
    canonicalKnowledgeModel: {
      collectionId,
      objects: [
        { stableId: "document-1", kind: "document", payload: { title: "Source one" }, sourceRefs: [{ documentId: "doc-1" }], links: [] },
        { stableId: "evidence-1", kind: "evidence", payload: { evidenceId: "evidence-1" }, sourceRefs: [{ documentId: "doc-1" }], links: [] },
        { stableId: "claim-1", kind: "claim", payload: { text: "Grounded claim" }, sourceRefs: [{ documentId: "doc-1" }], links: ["evidence-1"] },
      ],
    },
    units: [],
    artifactHashes: { "canonical/model": sha("b") },
    directoryPlan: [{ path: "Sources", kind: "root", sourceIds: [] }],
    package: { roots: ["ontology", "graph", "rag", "provenance", "validation"], files, signatureStatus: "external_signer_required" as const },
    validation: { status: "passed", ...CORE_CHECKS },
    diff: {},
    impact: {},
    recompilation: {},
    reviewReasons: [],
  };
}

const sha256Hex = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

describe("Python Product-Core v2 dispatch", () => {
  it("refuses a request over the platform's body bound by name, without calling the Core", async () => {
    const fetchCore = vi.fn();
    vi.stubGlobal("fetch", fetchCore);
    const [first] = inputs();
    const region = first!.regions![0]!;
    // 30,000 regions of 120 characters: about 9 MB of request, twice the bound.
    const regions = Array.from({ length: 30_000 }, (_, index) => ({ ...region, regionId: `native-${index}`, order: index,
      text: "x".repeat(120) }));
    const result = await dispatchProductCoreV2({ url: "https://core-v2.example", hmac: "x".repeat(32) }, "pilot",
      [{ ...first!, regions }]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("COMPILE_INPUT_TOO_LARGE");
      expect(result.sizeLimit).toMatchObject({ object: "core-request", bound: CORE_V2_MAX_REQUEST_BYTES });
      expect(result.sizeLimit!.bytes).toBeGreaterThan(CORE_V2_MAX_REQUEST_BYTES);
    }
    expect(fetchCore).not.toHaveBeenCalled();
  });

  it("reads the Core response no further than the largest response a storable candidate implies", async () => {
    // Core gates the serialised candidate at its budget (= the stored bound), so the response is that
    // plus the envelope: a 12-document part (176.2 MB measured, 2026-11-10) is read whole.
    const { MAX_COLLECTION_JSON_BYTES } = await import("./r2-objects");
    expect(MAX_COLLECTION_JSON_BYTES).toBe(192 * 1024 * 1024);
    expect(CORE_V2_MAX_RESPONSE_BYTES).toBe(MAX_COLLECTION_JSON_BYTES + 1024 * 1024);
    expect(CORE_V2_MAX_RESPONSE_BYTES).toBeGreaterThan(176_212_746);
    const env = { url: "https://core-v2.example", hmac: "x".repeat(32) };
    const declared = CORE_V2_MAX_RESPONSE_BYTES + 1;
    vi.stubGlobal("fetch", async () => new Response("{}", { headers: { "content-length": String(declared) } }));
    const byLength = await dispatchProductCoreV2(env, "pilot", inputs());
    expect(byLength).toMatchObject({ ok: false, code: "CORE_OUTPUT_TOO_LARGE",
      sizeLimit: { object: "core-response", bytes: declared, bound: CORE_V2_MAX_RESPONSE_BYTES } });
    expect(byLength.ok === false && byLength.sizeLimit && "coreRequestId" in byLength.sizeLimit
      && byLength.sizeLimit.coreRequestId).toMatch(/^core-/);

    // No length, streamed past the bound: cut off there, bytes null (the panel says "exceeded the bound"), never guessed.
    const chunk = new Uint8Array(4 * 1024 * 1024);
    let sent = 0;
    vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
      pull(controller) { sent += chunk.byteLength; controller.enqueue(chunk); },
    })));
    const streamed = await dispatchProductCoreV2(env, "pilot", inputs());
    expect(streamed).toMatchObject({ ok: false, code: "CORE_OUTPUT_TOO_LARGE",
      sizeLimit: { object: "core-response", bytes: null, bound: CORE_V2_MAX_RESPONSE_BYTES } });
    expect(sent).toBeLessThanOrEqual(CORE_V2_MAX_RESPONSE_BYTES + 4 * chunk.byteLength);
  });

  it("carries Core's own CORE_OUTPUT_TOO_LARGE numbers into the refusal, and nothing else", async () => {
    const env = { url: "https://core-v2.example", hmac: "x".repeat(32) };
    vi.stubGlobal("fetch", async () => Response.json({ code: "CORE_OUTPUT_TOO_LARGE", object: "core-candidate",
      bytes: 52_600_000, budget: 33_554_432,
      counts: { regions: 3_600, claims: 1_200, contradictionPairs: 719_400, files: 31, note: "x" }, message: "region text here" },
    { status: 422 }));
    const refused = await dispatchProductCoreV2(env, "pilot", inputs());
    expect(refused).toEqual({ ok: false, code: "CORE_OUTPUT_TOO_LARGE", sizeLimit: { object: "core-candidate", bytes: 52_600_000,
      bound: 33_554_432, counts: { regions: 3_600, claims: 1_200, contradictionPairs: 719_400, files: 31 } } });

    // The package check names itself the same way; an object Core never uses, or none at all
    // (an older Core), falls back to `core-output` rather than echoing the body.
    for (const [named, kept] of [["core-package", "core-package"], ["region-text", "core-output"], [undefined, "core-output"]] as const) {
      vi.stubGlobal("fetch", async () => Response.json({ code: "CORE_OUTPUT_TOO_LARGE", object: named,
        bytes: 52_600_000, budget: 33_554_432, counts: {} }, { status: 422 }));
      expect(await dispatchProductCoreV2(env, "pilot", inputs())).toMatchObject({
        ok: false, code: "CORE_OUTPUT_TOO_LARGE", sizeLimit: { object: kept } });
    }

    // A malformed body keeps the code and loses the detail rather than inventing numbers.
    vi.stubGlobal("fetch", async () => Response.json({ code: "CORE_OUTPUT_TOO_LARGE", bytes: "52MB" }, { status: 422 }));
    expect(await dispatchProductCoreV2(env, "pilot", inputs())).toEqual({ ok: false, code: "CORE_OUTPUT_TOO_LARGE" });

    // An error body over the bound (or with a broken length) is the platform's failure, not an output size.
    vi.stubGlobal("fetch", async () => new Response("x", { status: 502, headers: { "content-length": "not-a-number" } }));
    expect(await dispatchProductCoreV2(env, "pilot", inputs())).toEqual({ ok: false, code: "CORE_V2_HTTP_502" });
  });

  it("carries what is kept of Core's refusal reason out of a 422 CORE_COMPILE_REJECTED, and nothing when Core gave none", async () => {
    const env = { url: "https://core-v2.example", hmac: "x".repeat(32) };
    const refuse = (body: unknown, status = 422) => vi.stubGlobal("fetch", async () => Response.json(body, { status }));
    refuse({ code: "CORE_COMPILE_REJECTED", reason: "initial compile produced no knowledge units" });
    expect(await dispatchProductCoreV2(env, "pilot", inputs())).toEqual({ ok: false, code: "CORE_COMPILE_REJECTED",
      coreReason: { class: "initial compile produced no knowledge units", chars: 43, sha256: sha256Hex("initial compile produced no knowledge units").slice(0, 12) } });

    for (const body of [{ code: "CORE_COMPILE_REJECTED" }, { code: "CORE_COMPILE_REJECTED", reason: 7 }, { code: "CORE_COMPILE_REJECTED", reason: " \n " }]) {
      refuse(body);
      expect(await dispatchProductCoreV2(env, "pilot", inputs())).toEqual({ ok: false, code: "CORE_COMPILE_REJECTED" });
    }
    // Another code, or a platform error, is not Core's own refusal of a compile.
    refuse({ code: "CORE_REQUEST_INVALID", reason: "something" });
    expect(await dispatchProductCoreV2(env, "pilot", inputs())).toEqual({ ok: false, code: "CORE_REQUEST_INVALID" });
    refuse({ reason: "x" }, 502);
    expect(await dispatchProductCoreV2(env, "pilot", inputs())).toEqual({ ok: false, code: "CORE_V2_HTTP_502" });
  });

  it("never lets document-derived text through describeCoreReason: only an exact fixed string, a literal prefix or a model name", () => {
    const secret = "Q3 payroll for Jane Doe, ssn 123-45-6789";
    const turtle = describeCoreReason(`unreadable turtle line: <urn:doc:${secret}> a tav:Node`)!;
    expect(turtle).toEqual({ class: "unreadable turtle line", chars: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{12}$/) });
    const pydantic = describeCoreReason(`1 validation error for ProductCoreCompileResponse\nfoo\n  Value error, bad [type=value_error, input_value='${secret}', input_type=str]`)!;
    expect(pydantic.class).toBe("validation error for ProductCoreCompileResponse");
    const free = describeCoreReason(`conflicting digests supplied for input '${secret}'`)!;
    expect(free.class).toBe("unclassified");
    // A fixed string that merely contains an interpolation is not "fixed": it falls to the class path.
    expect(describeCoreReason("initial compile produced no knowledge units for " + secret)!.class).toBe("unclassified");
    for (const result of [turtle, pydantic, free]) {
      expect(JSON.stringify(result)).not.toContain("Jane");
      expect(JSON.stringify(result)).not.toContain("123-45");
    }
    // The hash is of the whole normalised text, so a local reproduction can be matched.
    expect(free.sha256).toBe(sha256Hex(`conflicting digests supplied for input '${secret}'`).slice(0, 12));
    expect(free.chars).toBe(`conflicting digests supplied for input '${secret}'`.length);
  });

  describe("the five CanonicalKnowledgeModel.validate_graph errors", () => {
    // pydantic's wrapper around the ValueError, with input_value being truncated document-derived data.
    const secret = "Jane Doe ssn 123-45-6789";
    const wrap = (message: string, input = `{'tenant_id': '${secret}'...}`) =>
      `1 validation error for CanonicalKnowledgeModel\n  Value error, ${message} [type=value_error, input_value=${input}, input_type=dict]\n    For further information visit https://errors.pydantic.dev/2.13/v/value_error`;
    const FIVE: Array<[string, string]> = [
      ["canonical knowledge model cannot be empty", "GRAPH_EMPTY"],
      ["canonical knowledge object IDs must be unique", "GRAPH_OBJECT_IDS_NOT_UNIQUE"],
      ["canonical knowledge object scope mismatch", "GRAPH_SCOPE_MISMATCH"],
      ["canonical knowledge links reference unknown objects: ['ko_claim_ab12', 'ko_entity_cd34']", "GRAPH_UNKNOWN_OBJECT_LINK"],
      ["canonical knowledge model requires a collection root", "GRAPH_COLLECTION_ROOT_MISSING"],
    ];

    it("maps each fixed string to its token, keeps the class, hash and length of the whole text, and stores no input_value", () => {
      for (const [message, token] of FIVE) {
        const raw = wrap(message);
        const result = describeCoreReason(raw)!;
        const normalised = raw.replace(/\s+/g, " ").trim();
        expect(result).toEqual({ class: "validation error for CanonicalKnowledgeModel", chars: normalised.length, sha256: sha256Hex(normalised).slice(0, 12), token });
        expect(JSON.stringify(result)).not.toContain("Jane");
        expect(JSON.stringify(result)).not.toContain("123-45");
      }
      // A reason that is only the message with no pydantic input part is not a pydantic error: no token.
      expect(describeCoreReason("1 validation error for CanonicalKnowledgeModel\n  Value error, canonical knowledge model cannot be empty")!.token).toBeUndefined();
    });

    it("maps a look-alike to no token: one character off, trailing document-like text, another model, plural errors", () => {
      const lookAlikes = [
        wrap("canonical knowledge object IDs must be unique."),
        wrap("canonical knowledge object ids must be unique"),
        wrap("canonical knowledge object IDs must be uniqu"),
        wrap(`canonical knowledge object IDs must be unique for ${secret}`),
        wrap(`canonical knowledge model cannot be empty: ${secret}`),
        wrap(`${secret} canonical knowledge model cannot be empty`),
        wrap("canonical knowledge links reference unknown objects: []"),
        wrap(`canonical knowledge links reference unknown objects: ['${secret}']`),
        wrap("canonical knowledge links reference unknown objects: ['ko_a'] and more"),
        wrap("canonical knowledge links reference unknown objects: 'ko_a'"),
        wrap("canonical knowledge model requires a collection root", "x").replace("CanonicalKnowledgeModel", "CanonicalKnowledgeObject"),
        wrap("canonical knowledge model requires a collection root").replace("1 validation error", "2 validation errors"),
        wrap("canonical knowledge model requires a collection root").replace(" [type=value_error", " [type=other"),
        wrap("canonical knowledge model requires a collection root").replace("Value error, ", "Assertion error, "),
      ];
      for (const raw of lookAlikes) {
        const result = describeCoreReason(raw)!;
        expect(result.token).toBeUndefined();
        expect(Object.keys(result)).not.toContain("token");
        expect(JSON.stringify(result)).not.toContain("Jane");
      }
      // The fixed text appearing only after the pydantic marker (i.e. inside input_value) never counts.
      expect(describeCoreReason(wrap("something else", "canonical knowledge model cannot be empty [type=value_error"))!.token).toBeUndefined();
    });

    it("never lets input_value text become the token or reach the digest, whatever it contains", () => {
      const hostile = wrap("canonical knowledge model cannot be empty", `'GRAPH_SCOPE_MISMATCH ${secret}'`);
      const result = describeCoreReason(hostile)!;
      expect(result.token).toBe("GRAPH_EMPTY");
      expect(JSON.stringify(result)).not.toContain("GRAPH_SCOPE_MISMATCH");
      expect(JSON.stringify(result)).not.toContain("Jane");
    });

    it("carries the token out of a 422 CORE_COMPILE_REJECTED", async () => {
      const env = { url: "https://core-v2.example", hmac: "x".repeat(32) };
      vi.stubGlobal("fetch", async () => Response.json({ code: "CORE_COMPILE_REJECTED", reason: wrap("canonical knowledge object IDs must be unique") }, { status: 422 }));
      expect(await dispatchProductCoreV2(env, "pilot", inputs())).toMatchObject({ ok: false, code: "CORE_COMPILE_REJECTED",
        coreReason: { class: "validation error for CanonicalKnowledgeModel", token: "GRAPH_OBJECT_IDS_NOT_UNIQUE" } });
    });
  });

  it("describes nothing for a missing reason, and normalises control characters and whitespace before it matches", () => {
    for (const raw of [undefined, null, 7, {}, [], "", "  \n\t "]) expect(describeCoreReason(raw)).toBeNull();
    expect(describeCoreReason("  region page\u0000 exceeds \r\n pageCount  ")!.class).toBe("region page exceeds pageCount");
    expect(describeCoreReason("region\u2028page   exceeds\tpageCount")!.class).toBe("region page exceeds pageCount");
    expect(describeCoreReason("x".repeat(5_000))).toEqual({ class: "unclassified", chars: 5_000, sha256: sha256Hex("x".repeat(5_000)).slice(0, 12) });
  });

  it("uses a dedicated v2 HMAC so the v1 fallback can rotate independently", () => {
    vi.stubEnv("FOUNDATION_CORE_V2_URL", "https://core-v2.example");
    vi.stubEnv("FOUNDATION_CORE_HMAC", "v1-secret-that-must-not-be-reused".repeat(2));
    vi.stubEnv("FOUNDATION_CORE_V2_HMAC", "v2-secret-that-is-independently-rotatable".repeat(2));

    expect(readProductCoreV2Env()).toEqual({
      url: "https://core-v2.example",
      hmac: "v2-secret-that-is-independently-rotatable".repeat(2),
    });
  });

  /*
    D7-03. The request carries the regions the input carried, and no others.

    This assertion used to be the opposite: it required `regions[0].regionId` to contain
    "ocr-full-document" and to have no bbox -- the invented page-1 region the wire synthesised so
    a legacy-OCR document would satisfy the Core's mandatory `regions`. Every citation from such a
    document then pointed at the cover page, and because the bbox was omitted rather than invented
    the UI drew a page with no highlight, which reads as a rendering bug rather than as the
    misattribution it was.
  */
  it("leaves Core-derived identities absent and emits no region the input did not contain", () => {
    const documents = inputs();
    const request = buildProductCoreV2Request("pilot", documents, new Date("2026-08-29T00:00:00Z"), "request-1");

    // The one reading of "absent", imported by both compile paths so they cannot drift again.
    expect(readFileSync(fileURLToPath(new URL("./core-runtime-v2.ts", import.meta.url)), "utf8"))
      .toContain("regions: regionsOrNone(document).map(");
    expect(request.documents[0]).not.toHaveProperty("sourceId");
    expect(request.documents[0]).not.toHaveProperty("sourceVersionId");
    expect(request.documents[0]?.regions).toHaveLength(documents[0].regions?.length ?? 0);
    expect(request.documents.flatMap((document) => document.regions).map((item) => item.regionId))
      .toEqual(documents.flatMap((document) => document.regions ?? []).map((item) => item.regionId));

    // The contract check: given a document with no regions, the wire produces none.
    const empty = buildProductCoreV2Request(
      "pilot",
      documents.map((document) => ({ ...document, regions: [] })),
      new Date("2026-08-29T00:00:00Z"),
      "request-empty",
    );
    expect(empty.documents.flatMap((document) => document.regions)).toEqual([]);
  });

  /*
    The published clause and the production code are checked against each other.

    `compiler-contract.ts` publishes "a document read without regions emits no retrieval unit
    rather than a guessed page or box" as a `demonstrated` clause, on a page a customer reads. It
    was false on the path production uses. Asserting the sentence alone would have passed the
    whole time it was false, so this asserts the sentence *and* the absence of a synthesised
    locator in both compile paths.
  */
  it("publishes the abstention clause only while no compile path fabricates a locator", () => {
    const clause = CONTRACT_CLAUSES.find((item) => item.id === "evidence-preserving")!;
    expect(clause.state).toBe("demonstrated");
    expect(clause.body).toContain("emits no retrieval unit rather than a guessed page or box");

    // Comments quote the defect they describe; the code is what the claim is about.
    const withoutComments = (source: string) => source
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/^[ \t]*\/\/.*$/gm, " ");
    for (const path of ["./core-runtime-v2.ts", "./collection-compiler.ts"]) {
      const source = withoutComments(readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8"));
      expect(source, path).not.toContain("ocr-full-document");
      expect(source, path).not.toMatch(/pageNumber1:\s*1\b/);
    }
  });

  it("keeps one idempotency scope across attempts at the same compile", () => {
    const first = buildProductCoreV2Request(
      "pilot",
      inputs(),
      new Date("2026-08-29T00:00:00Z"),
      "request-1",
    );
    const second = buildProductCoreV2Request(
      "pilot",
      inputs(),
      new Date("2026-08-29T00:00:01Z"),
      "request-2",
    );

    /*
      This assertion used to require the opposite: a different key per requestId, which defaults
      to a fresh UUID. That made the key an attempt id, so a retry after a timeout was a compile
      Core had never seen -- a second World and a second charge. The key is the document binding;
      requestId identifies the attempt and is what the receipt binds to.
    */
    expect(first.collectionId).toBe(second.collectionId);
    expect(first.idempotencyKey).toBe(second.idempotencyKey);
    expect(first.requestId).not.toBe(second.requestId);

    const otherDocuments = buildProductCoreV2Request(
      "pilot-other",
      inputs(),
      new Date("2026-08-29T00:00:00Z"),
      "request-1",
    );
    expect(first.idempotencyKey).not.toBe(otherDocuments.idempotencyKey);
  });

  it("preserves qualified OCR page regions and evidence coordinates", () => {
    const qualified = inputs().map((input) => ({
      ...input,
      regions: [{
        regionId: `native-${input.documentId}`,
        pageIndex0: 0,
        pageNumber1: 1,
        order: 0,
        blockType: "paragraph" as const,
        text: input.text,
        bbox1000: [100, 120, 900, 240] as [number, number, number, number],
        confidence: 1,
        authority: "informal" as const,
      }],
    }));
    const request = buildProductCoreV2Request("pilot", qualified, new Date("2026-08-29T00:00:00Z"), "request-2");

    expect(request.documents[0]?.regions[0]).toEqual(expect.objectContaining({
      bbox1000: [100, 120, 900, 240],
      confidence: 1,
      authority: "informal",
    }));
  });

  it("accepts only a digest-bound legacy-policy candidate receipt", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const envelope = JSON.parse(String(init?.body));
      const headers = new Headers(init?.headers);
      const candidate = await candidateFixture();
      return Response.json({
        schemaVersion: PRODUCT_CORE_RESPONSE_SCHEMA,
        status: "completed",
        runtime: "tavonel-python-core-v2",
        candidate,
        artifacts: ["cir", "knowledge", "dependency", "retrieval", "candidate"].map((kind, index) => ({
          artifactId: `artifact-${index}`,
          kind,
          contentSha256: sha("c"),
          byteLength: 1,
        })),
        receipt: {
          requestId: envelope.requestId,
          inputSha256: headers.get("x-tavonel-input-sha256"),
          outputSha256: await digest(canonicalize(candidate)),
          coreReleaseDigest: sha("d"),
          matchingPolicy: "legacy",
          candidatePromotion: false,
          equivalence: "not_run",
          totalArtifacts: 5,
          rebuiltArtifacts: 5,
          workAvoidedArtifacts: 0,
        },
      });
    }));

    const result = await dispatchProductCoreV2(
      { url: "https://core-v2.example", hmac: "x".repeat(32) },
      "pilot",
      inputs(),
      new Date("2026-08-29T00:00:00Z"),
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.receipt.matchingPolicy).toBe("legacy");
      const projected = projectProductCoreV2Candidate(result.result, inputs());
      expect(projected?.ontology.edges).toContainEqual(expect.objectContaining({ type: "supported_by" }));
      expect(validateDownloadableCollectionArtifact({
        ...projected,
        coreExecution: {
          status: "completed",
          runtime: result.result.runtime,
          receipt: result.result.receipt,
        },
      }, projected?.collectionId ?? "")).not.toBeNull();
    }
  });

  it("fails closed when the candidate output digest is forged", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const envelope = JSON.parse(String(init?.body));
      const headers = new Headers(init?.headers);
      const candidate = await candidateFixture();
      return Response.json({
        schemaVersion: PRODUCT_CORE_RESPONSE_SCHEMA,
        status: "completed",
        runtime: "tavonel-python-core-v2",
        candidate,
        artifacts: Array.from({ length: 5 }, (_, index) => ({ artifactId: `artifact-${index}`, kind: "candidate", contentSha256: sha("b"), byteLength: 1 })),
        receipt: { requestId: envelope.requestId, inputSha256: headers.get("x-tavonel-input-sha256"), outputSha256: sha("0"), coreReleaseDigest: sha("d"), matchingPolicy: "legacy", candidatePromotion: false, equivalence: "not_run", totalArtifacts: 5, rebuiltArtifacts: 5, workAvoidedArtifacts: 0 },
      });
    }));

    await expect(dispatchProductCoreV2(
      { url: "https://core-v2.example", hmac: "x".repeat(32) },
      "pilot",
      inputs(),
    )).resolves.toEqual({ ok: false, code: "CORE_V2_RECEIPT_INVALID" });
  });

  it("projects review-required Core output for signed inspection without making it promotable", async () => {
    const baseCandidate = await candidateFixture();
    const reviewReasons = ["CONTRADICTION_CANDIDATE:claim-a:claim-b"];
    const validationContent = `${JSON.stringify({ status: "review_required", reviewReasons })}\n`;
    const candidate = {
      ...baseCandidate,
      lifecycle: "review_required" as const,
      validation: { status: "review_required", ...CORE_CHECKS },
      reviewReasons,
      package: {
        ...baseCandidate.package,
        files: await Promise.all(baseCandidate.package.files.map(async (file) => file.path === "validation/report.json" ? {
          ...file,
          content: validationContent,
          sizeBytes: Buffer.byteLength(validationContent, "utf8"),
          sha256: await digest(validationContent),
        } : file)),
      },
    };
    const result = {
      schemaVersion: PRODUCT_CORE_RESPONSE_SCHEMA,
      status: "review_required" as const,
      runtime: "tavonel-python-core-v2" as const,
      candidate,
      artifacts: [],
      receipt: {
        requestId: "request-review",
        inputSha256: sha("1"),
        outputSha256: sha("2"),
        coreReleaseDigest: sha("3"),
        matchingPolicy: "legacy" as const,
        candidatePromotion: false as const,
        equivalence: "not_run" as const,
        totalArtifacts: 0,
        rebuiltArtifacts: 0,
        workAvoidedArtifacts: 0,
      },
    };

    const projected = projectProductCoreV2Candidate(result, inputs());
    expect(projected).toEqual(expect.objectContaining({
      lifecycle: "review_required",
      reviewReasons: candidate.reviewReasons,
      validation: expect.objectContaining({ status: "review_required" }),
    }));
    const stored = {
      ...projected,
      coreExecution: {
        status: "review_required",
        runtime: result.runtime,
        receipt: result.receipt,
      },
    };
    expect(validateDownloadableCollectionArtifact(stored, projected?.collectionId ?? "")).not.toBeNull();
    expect(validatePromotableCollectionArtifact(stored, projected?.collectionId ?? "")).toBeNull();
  });
});

/*
  D7-05. The Core's verdict survives the projection.

  `projectProductCoreV2Candidate` used to write four `true` literals here and never read
  `result.candidate.validation` at all -- so if the Core had detected incomplete source coverage
  or non-deterministic materialisation, the customer's downloadable package still asserted four
  green checks. The projection was structurally incapable of reporting a Core-detected integrity
  problem; the only signals that survived were the coarse status and the review-reason list.
*/
describe("the Core's validation record is projected rather than replaced", () => {
  async function reviewRequiredResponse(validation: Record<string, unknown>) {
    const baseCandidate = await candidateFixture();
    const reviewReasons = ["SOURCE_COVERAGE_INCOMPLETE"];
    const validationContent = `${JSON.stringify({ status: "review_required", reviewReasons })}\n`;
    return {
      schemaVersion: PRODUCT_CORE_RESPONSE_SCHEMA,
      status: "review_required" as const,
      runtime: "tavonel-python-core-v2" as const,
      candidate: {
        ...baseCandidate,
        lifecycle: "review_required" as const,
        validation,
        reviewReasons,
        package: {
          ...baseCandidate.package,
          files: await Promise.all(baseCandidate.package.files.map(async (file) => file.path === "validation/report.json" ? {
            ...file,
            content: validationContent,
            sizeBytes: Buffer.byteLength(validationContent, "utf8"),
            sha256: await digest(validationContent),
          } : file)),
        },
      },
      artifacts: [],
      receipt: {
        requestId: "request-projection",
        inputSha256: sha("1"),
        outputSha256: sha("2"),
        coreReleaseDigest: sha("3"),
        matchingPolicy: "legacy" as const,
        candidatePromotion: false as const,
        equivalence: "not_run" as const,
        totalArtifacts: 0,
        rebuiltArtifacts: 0,
        workAvoidedArtifacts: 0,
      },
    };
  }

  it("carries a false check through to the artifact and refuses to promote it", async () => {
    const result = await reviewRequiredResponse({ status: "review_required", ...CORE_CHECKS, sourceCoverage: false });
    const projected = projectProductCoreV2Candidate(result, inputs());

    expect(projected?.validation.sourceCoverage).toBe(false);
    expect(projected?.validation.evidenceCoverage).toBe(true);
    const stored = {
      ...projected,
      coreExecution: { status: "review_required", runtime: result.runtime, receipt: result.receipt },
    };
    expect(validatePromotableCollectionArtifact(stored, projected?.collectionId ?? "")).toBeNull();
  });

  it("refuses the projection when a check is missing instead of defaulting it true", async () => {
    const { evidenceCoverage: _absent, ...incomplete } = CORE_CHECKS;
    const result = await reviewRequiredResponse({ status: "review_required", ...incomplete });
    expect(projectProductCoreV2Candidate(result, inputs())).toBeNull();
  });

  it("refuses the projection when a check is not a boolean", async () => {
    const result = await reviewRequiredResponse({ status: "review_required", ...CORE_CHECKS, evidenceCoverage: "true" });
    expect(projectProductCoreV2Candidate(result, inputs())).toBeNull();
  });

  it("refuses a completed compile whose own record says a check failed", async () => {
    const base = await reviewRequiredResponse({ status: "passed", ...CORE_CHECKS, evidenceCoverage: false });
    const contradictory = {
      ...base,
      status: "completed" as const,
      candidate: { ...base.candidate, lifecycle: "candidate" as const, reviewReasons: [] },
    };
    expect(projectProductCoreV2Candidate(contradictory, inputs())).toBeNull();
  });
});

/*
  R3-K09. The relation and contradiction objects the Core computes now reach the artifact.

  `compiler.py` builds a KnowledgeObjectKind.RELATION object per claim-to-entity mention and a
  VALIDATION_RECORD per contradiction candidate, both with evidence-bound source refs, and this
  projection filtered every object whose kind was not one of four into nothing. Concretely
  computed, evidence-bound data was discarded between the Core and the customer's World, its
  exports and its retrieval index -- the same class of defect as the four `true` literals above,
  found a second time. The fixture is built from the shapes in
  `packages/product-core/src/akc_product_core/{compiler,semantics}.py`:
  `SemanticRelation.as_record()` carries predicate and evidenceId,
  `ContradictionCandidate.as_record()` carries reason and claimIds, and an evidence object's
  `payload.evidenceId` is a different string from its own `stableId` -- which is why the two
  differ here rather than being the same convenient literal.
*/
describe("Core-computed relations and contradictions survive the projection", () => {
  const COLLECTION = "collection-00000000000000000000000000000001";
  const CONTRADICTION = "contradiction-1";

  function object(kind: string, stableId: string, links: string[], payload: Record<string, unknown>) {
    return { stableId, kind, payload, sourceRefs: [{ documentId: "doc-1" }], links };
  }

  const SEMANTIC_OBJECTS = [
    object("document", "document-1", [], { title: "Source one" }),
    object("evidence", "evidence-1", [], { evidenceId: "ev-1" }),
    object("evidence", "evidence-2", [], { evidenceId: "ev-2" }),
    object("claim", "claim-1", ["evidence-1", "entity-1"], { text: "The pump ran at 42 bar." }),
    object("claim", "claim-2", ["evidence-2", "entity-1"], { text: "The pump ran at 51 bar." }),
    object("entity", "entity-1", [], { canonicalName: "Feedwater Pump 200" }),
    object("relation", "relation-object-1", ["claim-1", "entity-1"], {
      relationId: "relation-object-1",
      subjectId: "claim-1",
      predicate: "mentions",
      objectId: "entity-1",
      evidenceId: "ev-1",
    }),
    object("validation_record", CONTRADICTION, ["claim-1", "claim-2"], {
      contradictionId: CONTRADICTION,
      claimIds: ["claim-1", "claim-2"],
      reason: "numeric_disagreement",
      topicKey: "pump",
      temporalRefs: [],
      adjudication: "human_review_required",
    }),
    // Kinds the Core emits that this artifact shape has no place for: skipped, never refused.
    object("block", "block-1", [], { text: "The pump ran at 42 bar.", blockType: "paragraph" }),
    object("ontology_term", "ontology-term-1", [], { term: "Equipment" }),
  ];

  async function response(objects: unknown[], reviewReasons = [`CONTRADICTION_CANDIDATE:${CONTRADICTION}`]) {
    const base = await candidateFixture();
    const validationContent = `${JSON.stringify({ status: "review_required", reviewReasons })}\n`;
    return {
      schemaVersion: PRODUCT_CORE_RESPONSE_SCHEMA,
      status: "review_required" as const,
      runtime: "tavonel-python-core-v2" as const,
      candidate: {
        ...base,
        lifecycle: "review_required" as const,
        canonicalKnowledgeModel: { collectionId: COLLECTION, objects },
        validation: { status: "review_required", ...CORE_CHECKS },
        reviewReasons,
        package: {
          ...base.package,
          files: await Promise.all(base.package.files.map(async (file) => file.path === "validation/report.json" ? {
            ...file,
            content: validationContent,
            sizeBytes: Buffer.byteLength(validationContent, "utf8"),
            sha256: await digest(validationContent),
          } : file)),
        },
      },
      artifacts: [],
      receipt: {
        requestId: "request-semantics",
        inputSha256: sha("1"),
        outputSha256: sha("2"),
        coreReleaseDigest: sha("3"),
        matchingPolicy: "legacy" as const,
        candidatePromotion: false as const,
        equivalence: "not_run" as const,
        totalArtifacts: 0,
        rebuiltArtifacts: 0,
        workAvoidedArtifacts: 0,
      },
    };
  }

  it("emits a mentions edge and a contradicts edge, each carrying its own evidence", async () => {
    const projected = projectProductCoreV2Candidate(await response(SEMANTIC_OBJECTS), inputs());

    expect(projected).not.toBeNull();
    expect(projected!.ontology.edges).toContainEqual({
      id: expect.stringMatching(/^relation-[0-9a-f]{32}$/),
      type: "mentions",
      from: "claim-1",
      to: "entity-1",
      // The relation's own evidence ref, in the namespace the supported_by edges already use.
      evidenceIds: ["ev-1"],
    });
    expect(projected!.ontology.edges).toContainEqual({
      id: expect.stringMatching(/^relation-[0-9a-f]{32}$/),
      type: "contradicts",
      from: "claim-1",
      to: "claim-2",
      evidenceIds: ["ev-1", "ev-2"],
      reason: "numeric_disagreement",
    });
    // The supported_by edges this projection already emitted are unchanged.
    expect(projected!.ontology.edges.filter((edge) => edge.type === "supported_by")).toHaveLength(2);
    // A contradiction that reached the graph also reached review, and is counted separately.
    expect(projected!.reviewReasons).toContain(`CONTRADICTION_CANDIDATE:${CONTRADICTION}`);
    expect(projected!.validation.reviewReasons).toContain(`CONTRADICTION_CANDIDATE:${CONTRADICTION}`);
    expect(projected!.validation.counts.contradictions).toBe(1);
    expect(projected!.lifecycle).toBe("review_required");
    // Block and ontology_term are not nodes, and their absence is a decision, not a refusal.
    expect(projected!.ontology.nodes.map((node) => node.id).sort())
      .toEqual(["claim-1", "claim-2", "document-1", "entity-1", "evidence-1", "evidence-2"]);

    const stored = {
      ...projected,
      coreExecution: {
        status: "review_required",
        runtime: "tavonel-python-core-v2",
        receipt: { requestId: "request-semantics", outputSha256: sha("2"), candidatePromotion: false },
      },
    };
    expect(validateDownloadableCollectionArtifact(stored, COLLECTION)).not.toBeNull();
  });

  /*
    K01. The artifact advertises the predicates it contains, and nothing else.

    `GENERIC_MIXED_CORPUS_BLUEPRINT.ontologyRelations` was attached verbatim to Core V2
    candidates, so an artifact from an engine with no Topic object anywhere in its model
    advertised `discusses_topic` in its own blueprint metadata -- a capability claim the compile
    that produced it could not keep.
  */
  it("advertises exactly the predicates the compile emitted", async () => {
    const projected = projectProductCoreV2Candidate(await response(SEMANTIC_OBJECTS), inputs());

    expect(projected!.blueprint.ontologyRelations).toEqual(["contradicts", "mentions", "supported_by"]);
    expect(projected!.blueprint.ontologyRelations)
      .toEqual(advertisedOntologyRelations(projected!.ontology.edges));
    expect(projected!.blueprint.ontologyRelations, "the live engine has no Topic object at all")
      .not.toContain("discusses_topic");
    expect(projected!.blueprint.id).toBe(GENERIC_MIXED_CORPUS_BLUEPRINT.id);

    /*
      And the other half of the same inconsistency, which the blueprint fix leaves standing on its
      own: the engine has no Topic concept, so `counts.topics` is absent (null) with
      `topicConcept: "not_in_engine"` rather than a literal 0 (WO-ENT-UX-1: a 0 reads as "looked,
      found none"). Re-pointed from `toBe(0)`, not loosened: the pair (no Topic node / no topic
      count) must still move together, so either half changing fails.
    */
    expect(projected!.validation.counts.topics, "no topic concept: absent, never a number").toBeNull();
    expect(projected!.validation.counts.topicConcept).toBe("not_in_engine");
    expect(projected!.ontology.nodes.some((node) => node.kind === "Topic")).toBe(false);
  });

  /*
    WO-ENT-UX-1. An entity was rendered as its stable id (`entity_0c48...`) because the label chain
    stopped at `title ?? text ?? evidenceId`, and the Core entity payload carries only
    `canonicalName` (semantics.py `SemanticEntity.as_record`).
  */
  it("labels an entity by its canonicalName, not by its stable id", async () => {
    const projected = projectProductCoreV2Candidate(await response(SEMANTIC_OBJECTS), inputs());
    const label = (id: string) => projected!.ontology.nodes.find((node) => node.id === id)!.label;

    expect(label("entity-1")).toBe("Feedwater Pump 200");
    // The other kinds keep the field the Core writes for them.
    expect(label("document-1")).toBe("Source one");
    expect(label("claim-1")).toBe("The pump ran at 42 bar.");
    expect(label("evidence-1")).toBe("ev-1");
    expect(projected!.ontology.nodes.every((node) => node.label.trim().length > 0 && node.label.length <= 2_000)).toBe(true);
  });

  it("falls back to the stable id only when no label field carries text, never to an empty label", async () => {
    const blank = SEMANTIC_OBJECTS.map((item) => item.stableId === "entity-1"
      ? object("entity", "entity-1", [], { canonicalName: "   " })
      : item);
    const projected = projectProductCoreV2Candidate(await response(blank), inputs());

    expect(projected).not.toBeNull();
    expect(projected!.ontology.nodes.find((node) => node.id === "entity-1")!.label).toBe("entity-1");
    expect(projected!.ontology.nodes.every((node) => node.label.trim().length > 0)).toBe(true);
  });

  it("a title still wins over a canonicalName on the same payload", async () => {
    const both = SEMANTIC_OBJECTS.map((item) => item.stableId === "entity-1"
      ? object("entity", "entity-1", [], { title: "Pump (title)", canonicalName: "Feedwater Pump 200" })
      : item);
    const projected = projectProductCoreV2Candidate(await response(both), inputs());

    expect(projected!.ontology.nodes.find((node) => node.id === "entity-1")!.label).toBe("Pump (title)");
  });

  it("refuses an object kind it has never been taught instead of dropping it", async () => {
    const invented = [...SEMANTIC_OBJECTS, object("statement", "statement-1", [], { text: "invented" })];
    expect(projectProductCoreV2Candidate(await response(invented), inputs())).toBeNull();
  });

  it("refuses a relation whose endpoint or evidence does not resolve", async () => {
    const dangling = SEMANTIC_OBJECTS.map((item) => item.stableId === "relation-object-1"
      ? object("relation", "relation-object-1", ["claim-1", "entity-missing"], { predicate: "mentions", evidenceId: "ev-1" })
      : item);
    expect(projectProductCoreV2Candidate(await response(dangling), inputs())).toBeNull();

    const unknownEvidence = SEMANTIC_OBJECTS.map((item) => item.stableId === "relation-object-1"
      ? object("relation", "relation-object-1", ["claim-1", "entity-1"], { predicate: "mentions", evidenceId: "ev-nowhere" })
      : item);
    expect(projectProductCoreV2Candidate(await response(unknownEvidence), inputs())).toBeNull();
  });

  it("refuses a predicate the Core is not known to emit rather than publishing it as a capability", async () => {
    const invented = SEMANTIC_OBJECTS.map((item) => item.stableId === "relation-object-1"
      ? object("relation", "relation-object-1", ["claim-1", "entity-1"], { predicate: "supersedes", evidenceId: "ev-1" })
      : item);
    expect(projectProductCoreV2Candidate(await response(invented), inputs())).toBeNull();
  });

  /*
    ai-knowledge-compiler#193 (ADR-009): entity-to-entity supply-chain relations. The payload
    carries more than the projection reads (claimId, rule, authority, publisherEvidenceId); what
    is read is the same four things as for `mentions` -- predicate, both endpoints, the evidence.
  */
  const supplyRelation = (predicate: string, links: string[], evidenceId: string | undefined) =>
    object("relation", `relation-${predicate}`, links, {
      predicate,
      evidenceId,
      claimId: "claim-1",
      rule: "buyer_voice_first_person",
      authority: "source_explicit",
      publisherEvidenceId: "ev-2",
    });
  const WITH_ENTITIES = [...SEMANTIC_OBJECTS, object("entity", "entity-2", [], { canonicalName: "TSMC" })];

  it("projects supplies and purchases_from as entity-to-entity edges carrying their evidence", async () => {
    const projected = projectProductCoreV2Candidate(await response([
      ...WITH_ENTITIES,
      supplyRelation("purchases_from", ["entity-1", "entity-2"], "ev-1"),
      supplyRelation("supplies", ["entity-2", "entity-1"], "ev-2"),
    ]), inputs());

    expect(projected).not.toBeNull();
    // Direction is the Core's subject -> object, never swapped and never mirrored into an inverse.
    expect(projected!.ontology.edges).toContainEqual({
      id: expect.stringMatching(/^relation-[0-9a-f]{32}$/),
      type: "purchases_from", from: "entity-1", to: "entity-2", evidenceIds: ["ev-1"],
    });
    expect(projected!.ontology.edges).toContainEqual({
      id: expect.stringMatching(/^relation-[0-9a-f]{32}$/),
      type: "supplies", from: "entity-2", to: "entity-1", evidenceIds: ["ev-2"],
    });
    // The three edge kinds the projection already produced are unchanged beside them.
    const types = (kind: string) => projected!.ontology.edges.filter((edge) => edge.type === kind).length;
    expect([types("supported_by"), types("mentions"), types("contradicts")]).toEqual([2, 1, 1]);
    expect(projected!.validation.counts.relations).toBe(6);
    expect(projected!.blueprint.ontologyRelations)
      .toEqual(["contradicts", "mentions", "purchases_from", "supplies", "supported_by"]);

    const stored = {
      ...projected,
      coreExecution: {
        status: "review_required",
        runtime: "tavonel-python-core-v2",
        receipt: { requestId: "request-semantics", outputSha256: sha("2"), candidatePromotion: false },
      },
    };
    expect(validateDownloadableCollectionArtifact(stored, COLLECTION)).not.toBeNull();
  });

  it("refuses a supply-chain relation with no evidence, an unknown evidence id, or a missing endpoint", async () => {
    for (const predicate of ["supplies", "purchases_from"]) {
      for (const relation of [
        supplyRelation(predicate, ["entity-1", "entity-2"], undefined),
        supplyRelation(predicate, ["entity-1", "entity-2"], ""),
        supplyRelation(predicate, ["entity-1", "entity-2"], "ev-nowhere"),
        supplyRelation(predicate, ["entity-1", "entity-missing"], "ev-1"),
        supplyRelation(predicate, ["entity-1"], "ev-1"),
      ]) {
        expect(projectProductCoreV2Candidate(await response([...WITH_ENTITIES, relation]), inputs()), predicate)
          .toBeNull();
      }
    }
  });

  it("still refuses a predicate outside the allowlist beside a valid supply-chain edge", async () => {
    for (const unknown of ["supplied_by", "SUPPLIES", "supplies ", "competes_with", ""]) {
      expect(projectProductCoreV2Candidate(await response([
        ...WITH_ENTITIES,
        supplyRelation("supplies", ["entity-2", "entity-1"], "ev-1"),
        supplyRelation(unknown, ["entity-1", "entity-2"], "ev-1"),
      ]), inputs()), JSON.stringify(unknown)).toBeNull();
    }
  });

  it("refuses a contradiction that never reached review, and one with no reason", async () => {
    expect(projectProductCoreV2Candidate(await response(SEMANTIC_OBJECTS, ["SEMANTIC_CLAIMS_EMPTY"]), inputs()))
      .toBeNull();

    const reasonless = SEMANTIC_OBJECTS.map((item) => item.stableId === CONTRADICTION
      ? object("validation_record", CONTRADICTION, ["claim-1", "claim-2"], { claimIds: ["claim-1", "claim-2"] })
      : item);
    expect(projectProductCoreV2Candidate(await response(reasonless), inputs())).toBeNull();
  });
});

/*
  TM01. The revision-compile wire, and the flag that keeps it off.

  `operationClass` was the literal "initial_compile" on every call and `previousActiveWorld` was
  never populated, so `plan_recompilation` and `verify_equivalence` -- both present and
  unit-tested in `akc_cir`, both branched on in `compiler.py` -- were never executed in
  production and `receipt.equivalence` was always "not_run". What these tests pin is the wire:
  the non-initial literal `contracts.py` accepts, the pairing rule it enforces, and the
  idempotency key, which has to change with the prior World or the Core answers
  CORE_IDEMPOTENCY_CONFLICT to every revision compile of a binding it has already seen.
*/
describe("the revision-compile request", () => {
  const snapshot = {
    worldStateId: "ws_previous_1",
    manifestDigest: sha("e"),
    artifactHashes: { "canonical/model": sha("f") },
    units: [{
      logicalId: "unit-1",
      sourceId: "src-1",
      sourceVersionId: "srcv-1",
      sourceContentSha256: sha("a"),
      text: "The pump ran at 42 bar.",
      documentPath: ["Sources", "doc-1"],
      anchor: "doc-1#p1",
      neighbourAnchors: [],
      evidenceId: "ev-1",
      pageNumber1: 1,
      authority: "informal",
      identityState: "matched",
    }],
  };

  it("asks for an initial compile with no previous world by default", () => {
    const request = buildProductCoreV2Request("pilot", inputs(), new Date("2026-09-11T00:00:00Z"), "request-initial");

    expect(request.route.operationClass).toBe("initial_compile");
    expect(request).not.toHaveProperty("previousActiveWorld");
  });

  it("sends the non-initial operation class contracts.py requires, with the prior world beside it", () => {
    const initial = buildProductCoreV2Request("pilot", inputs(), new Date("2026-09-11T00:00:00Z"), "request-initial");
    const revision = buildProductCoreV2Request("pilot", inputs(), new Date("2026-09-11T00:00:00Z"), "request-revision", snapshot);

    expect(revision.route.operationClass).toBe("incremental_recompile");
    expect(revision.previousActiveWorld).toEqual(snapshot);
    // Same documents, so the same collection: a revision of this World, not a second one.
    expect(revision.collectionId).toBe(initial.collectionId);
    /*
      And a different idempotency key, which is not cosmetic. The Core caches on
      (tenant, workspace, idempotencyKey) and returns CORE_IDEMPOTENCY_CONFLICT when a cached
      entry's inputSha256 differs (api.py), so a revision compile that reused the initial
      compile's key would be refused every time.
    */
    expect(revision.idempotencyKey).not.toBe(initial.idempotencyKey);
  });

  it("reads a prior snapshot back only when it is complete and bound to the active world", () => {
    const stored = { revisionCompile: snapshot };
    const active = { worldStateId: snapshot.worldStateId, manifestDigest: snapshot.manifestDigest };

    expect(readRevisionCompileSnapshot(stored, active)).toEqual(snapshot);
    // A candidate stored before the flag existed carries no snapshot: not usable, not invented.
    expect(readRevisionCompileSnapshot({}, active)).toBeNull();
    expect(readRevisionCompileSnapshot({ revisionCompile: { ...snapshot, units: [] } }, active)).toBeNull();
    expect(readRevisionCompileSnapshot(stored, { ...active, manifestDigest: sha("0") })).toBeNull();
    expect(readRevisionCompileSnapshot(
      { revisionCompile: { ...snapshot, units: [{ ...snapshot.units[0], anchor: undefined }] } },
      active,
    )).toBeNull();
    expect(readRevisionCompileSnapshot(
      { revisionCompile: { ...snapshot, artifactHashes: { "canonical/model": "not-a-digest" } } },
      active,
    )).toBeNull();
    // `PreviousUnit` declares both of these as tuples of strings, so the elements are checked.
    expect(readRevisionCompileSnapshot(
      { revisionCompile: { ...snapshot, units: [{ ...snapshot.units[0], documentPath: ["Sources", 7] }] } },
      active,
    )).toBeNull();
    expect(readRevisionCompileSnapshot(
      { revisionCompile: { ...snapshot, units: [{ ...snapshot.units[0], neighbourAnchors: [null] }] } },
      active,
    )).toBeNull();
    // Absent is legal: the contract gives `neighbourAnchors` a default.
    const { neighbourAnchors: _dropped, ...withoutAnchors } = snapshot.units[0];
    expect(readRevisionCompileSnapshot(
      { revisionCompile: { ...snapshot, units: [withoutAnchors] } },
      active,
    )).toEqual({ ...snapshot, units: [withoutAnchors] });
  });

  it("persists the Core's units only when the flag asked it to", async () => {
    const base = await candidateFixture();
    const result = {
      schemaVersion: PRODUCT_CORE_RESPONSE_SCHEMA,
      status: "completed" as const,
      runtime: "tavonel-python-core-v2" as const,
      candidate: { ...base, units: snapshot.units },
      artifacts: [],
      receipt: {
        requestId: "request-units",
        inputSha256: sha("1"),
        outputSha256: sha("2"),
        coreReleaseDigest: sha("3"),
        matchingPolicy: "legacy" as const,
        candidatePromotion: false as const,
        equivalence: "not_run" as const,
        totalArtifacts: 1,
        rebuiltArtifacts: 1,
        workAvoidedArtifacts: 0,
      },
    };

    // The flag is off: the artifact is exactly what it is today, with no extra copy of the text.
    expect(projectProductCoreV2Candidate(result, inputs())).not.toHaveProperty("revisionCompile");
    expect(projectProductCoreV2Candidate(result, inputs(), true)?.revisionCompile).toEqual({
      worldStateId: base.worldStateId,
      manifestDigest: base.manifestDigest,
      artifactHashes: base.artifactHashes,
      units: snapshot.units,
    });
  });

  it("is off unless the flag is exactly 1", () => {
    expect(revisionCompileEnabled({ NODE_ENV: "test" })).toBe(false);
    expect(revisionCompileEnabled({ NODE_ENV: "test", [CORE_V2_REVISION_COMPILE_FLAG]: "0" })).toBe(false);
    expect(revisionCompileEnabled({ NODE_ENV: "test", [CORE_V2_REVISION_COMPILE_FLAG]: "true" })).toBe(false);
    expect(revisionCompileEnabled({ NODE_ENV: "test", [CORE_V2_REVISION_COMPILE_FLAG]: "1" })).toBe(true);
  });
});

/*
  The three clauses this lane owns, against what the code now does.

  Clause 03 graded DEMONSTRATED while naming three predicates, which was true of the fallback
  and wrong about the engine production runs -- and R3-K09 is why: the live engine's two extra
  predicates were computed and thrown away, so the clause described the artifact accurately by
  accident. Now that they reach the artifact the clause has to name them. Clauses 05 and 06 stay
  DIRECTION: the revision-compile wire exists and is off, and a switch nobody has thrown is not
  a shipped capability.
*/
describe("the compiler contract clauses this projection has to keep", () => {
  it("names the predicates the live engine emits, not only the fallback's three", () => {
    const body = clause("typed-dependencies").body;
    for (const predicate of ["discusses_topic", "mentions_entity", "supported_by", "mentions", "contradicts"]) {
      expect(body, `clause 03 does not name the emitted predicate ${predicate}`).toContain(predicate);
    }
    // The two engines are told apart, because they do not emit the same set.
    expect(body).toContain("Core V2");
    // And the emitted set is computed rather than asserted, which is what makes the clause hold.
    expect(read("./core-runtime-v2.ts")).toContain("advertisedOntologyRelations(edges)");
  });

  it("keeps selective recompilation and equivalence out of the shipped column while the flag is off", () => {
    expect(clause("selective-recompilation").state).toBe("direction");
    expect(clause("full-rebuild-equivalence").state).toBe("direction");
    /*
      The clause may say the gate is written; it may not say a compile here is gated by it.

      The 2026-09-22 copy cleanup took the receipt field name and the environment-variable name
      out of the customer-facing clause, so the same fact is pinned in the clause's own words --
      the gate has nothing to compare, the capability is not available today -- and the flag name
      is now pinned as something the copy may not contain rather than something it must.
    */
    expect(clause("full-rebuild-equivalence").body)
      .toContain("nothing to compare until selective rebuilds ship");
    expect(clause("selective-recompilation").body).toContain("is not available today");
    expect(
      clause("selective-recompilation").body,
      "customer copy may not name an internal flag",
    ).not.toContain(CORE_V2_REVISION_COMPILE_FLAG);
  });
});


describe("K02 logical collection and input revision identities", () => {
  it("keeps a collection across byte revisions but changes the input revision", () => {
    const original = inputs();
    const changed = original.map((document, index) => index ? document : {
      ...document, versionKey: "c".repeat(64), inputSha256: sha("c"),
    });
    expect(productCoreV2CollectionId("pilot", changed)).toBe(productCoreV2CollectionId("pilot", original));
    expect(productCoreV2RevisionId("pilot", changed)).not.toBe(productCoreV2RevisionId("pilot", original));
    expect(legacyProductCoreV2CollectionId("pilot", changed)).not.toBe(legacyProductCoreV2CollectionId("pilot", original));
  });

  it("is invariant to input order, isolated by tenant, and distinguishes copied documents", () => {
    const original = inputs();
    expect(productCoreV2CollectionId("pilot", [...original].reverse())).toBe(productCoreV2CollectionId("pilot", original));
    expect(productCoreV2RevisionId("pilot", [...original].reverse())).toBe(productCoreV2RevisionId("pilot", original));
    expect(productCoreV2CollectionId("other", original)).not.toBe(productCoreV2CollectionId("pilot", original));
    expect(productCoreV2CollectionId("pilot", [{ ...original[0], documentId: "copy" }])).not.toBe(productCoreV2CollectionId("pilot", [original[0]]));
  });

  it("keeps identity and revision ordering across the 12/13 transport boundary", () => {
    const base = inputs()[0];
    const thirteen = Array.from({ length: 13 }, (_, index) => ({ ...base, documentId: `source-${index}` }));
    const ordered = buildProductCoreV2Request("pilot", thirteen);
    const shuffled = buildProductCoreV2Request("pilot", [...thirteen.slice(12), ...thirteen.slice(0, 12).reverse()]);
    expect(ordered.documents).toHaveLength(13);
    expect(shuffled.documents).toEqual(ordered.documents);
    expect(shuffled.collectionId).toBe(ordered.collectionId);
    expect(shuffled.idempotencyKey).toBe(ordered.idempotencyKey);
    // This is a transport contract, not proof of a cross-shard semantic reducer.
  });

  it("preserves an explicitly named logical collection across membership edits", () => {
    expect(productCoreV2CollectionId("pilot", inputs(), "manuals")).toBe(productCoreV2CollectionId("pilot", inputs().slice(0, 1), "manuals"));
    expect(productCoreV2CollectionId("pilot", inputs(), "manuals")).not.toBe(productCoreV2CollectionId("pilot", inputs(), "contracts"));
    expect(() => productCoreV2CollectionId("pilot", inputs(), " ")).toThrow("COLLECTION_IDENTITY_INVALID");
  });

  it("invalidates work identity when unchanged source bytes receive new OCR output", () => {
    const original = inputs();
    const changed = original.map((document) => ({ ...document, regions: document.regions?.map((region) => ({ ...region, text: `${region.text} corrected` })) }));
    const first = buildProductCoreV2Request("pilot", original);
    const next = buildProductCoreV2Request("pilot", changed);
    expect(first.collectionId).toBe(next.collectionId);
    expect(first.idempotencyKey).not.toBe(next.idempotencyKey);
  });
});

describe("K04 verified incremental response lineage", () => {
  const prior = {
    worldStateId: "ws_parent",
    manifestDigest: sha("1"),
    units: [],
    artifactHashes: { model: sha("2") },
  };

  it.each(["valid", "wrong_collection", "wrong_parent", "unverified", "negative_count", "missing_receipt"])(
    "checks %s response even with a matching output digest", async (scenario) => {
      vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
        const envelope = JSON.parse(String(init?.body));
        const candidate = { ...await candidateFixture(), parentWorldStateId: prior.worldStateId };
        if (scenario === "wrong_collection") candidate.canonicalKnowledgeModel.collectionId = "collection-foreign";
        if (scenario === "wrong_parent") candidate.parentWorldStateId = "ws_other_parent";
        const receipt = {
          requestId: envelope.requestId,
          inputSha256: new Headers(init?.headers).get("x-tavonel-input-sha256"),
          outputSha256: await digest(canonicalize(candidate)),
          coreReleaseDigest: sha("3"), matchingPolicy: "legacy", candidatePromotion: false,
          equivalence: scenario === "unverified" ? "not_run" : "passed",
          totalArtifacts: 5, rebuiltArtifacts: scenario === "negative_count" ? -1 : 5,
          workAvoidedArtifacts: scenario === "negative_count" ? 6 : 0,
        };
        return Response.json({
          schemaVersion: PRODUCT_CORE_RESPONSE_SCHEMA, status: "completed", runtime: "tavonel-python-core-v2",
          candidate, artifacts: Array.from({ length: 5 }, (_, index) => ({ artifactId: `artifact-${index}`, kind: "candidate", contentSha256: sha("b"), byteLength: 1 })),
          ...(scenario === "missing_receipt" ? {} : { receipt }),
        });
      }));
      const result = await dispatchProductCoreV2({ url: "https://core-v2.example", hmac: "x".repeat(32) }, "pilot", inputs(), new Date("2026-09-30T00:00:00Z"), prior);
      if (scenario === "valid") expect(result.ok).toBe(true);
      else expect(result).toEqual({ ok: false, code: "CORE_V2_RECEIPT_INVALID" });
    },
  );
});
