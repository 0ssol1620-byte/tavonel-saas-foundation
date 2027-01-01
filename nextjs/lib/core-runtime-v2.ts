import type { CustomerDataScope } from "../../shared/scopedCustomerDataGate";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readCompiledWorldValidationChecks, regionsOrNone } from "../../shared/compiledWorldValidation";
import { authorizationAdmitsCustomerData, type CustomerDataAuthorization } from "../../shared/customerDataAuthorization";
import {
  GENERIC_MIXED_CORPUS_BLUEPRINT,
  advertisedOntologyRelations,
  type CollectionCandidateArtifact,
  type CollectionOcrInput,
  type CoreKnowledgeEdge,
  type RevisionCompileSnapshot,
} from "./collection-compiler";
import {
  buildNativeTextCoreDocument,
  type NativeTextCollectionInput,
  type NativeTextCoreDocument,
} from "./native-text-compile-input";
import { indexNativeText, type NativeTextIndex } from "./native-text-segmentation";
import { validateSourceAnchor } from "../../shared/sourceAnchor";
import { CORE_CLIENT_TIMEOUT_MS, CORE_MAX_LATENCY_MS } from "./execution-budget";
import { canonicalJsonWireField } from "./canonical-json-wire";
import { readBoundedSourceBody } from "./bounded-source-body";

export const PRODUCT_CORE_REQUEST_SCHEMA = "tavonel.product_core.compile_request.v2" as const;
export const PRODUCT_CORE_RESPONSE_SCHEMA = "tavonel.product_core.compile_response.v2" as const;
/**
 * The largest compile request this side sends to Core V2.
 *
 * Core V2 runs as a Vercel Python function, and a Vercel function request body is bounded at
 * 4.5 MB (documented; not measured against this deployment). Above it the platform answers with
 * a body that carries no `code`, recorded as CORE_V2_HTTP_413 after the read and the work were
 * already paid for. Refusing here first names the cause. Core's own bound (32 MiB,
 * CORE_REQUEST_TOO_LARGE) is larger and so never the one that decides.
 */
export const CORE_V2_MAX_REQUEST_BYTES = 4_500_000;
/**
 * The largest Core response read: Core's own candidate budget (`OUTPUT_BUDGET_BYTES`, equal to
 * `MAX_COLLECTION_JSON_BYTES`, 192 MiB) plus 1 MiB for the envelope around it.
 *
 * Core gates the serialised candidate itself (`core-candidate`) against that budget before any
 * digest, and the response is that candidate plus `artifacts` and `receipt` (about 1.7 KB at six
 * documents). So this read is the backstop for a Core that does not hold its budget, not a second
 * estimate. It was 80 MiB, 2.35x an older 32 MiB package bound; a Core still on that bound refuses
 * first, and a Core on the new one is read whole.
 */
export const CORE_V2_MAX_RESPONSE_BYTES = 193 * 1024 * 1024;

const CORE_OUTPUT_COUNT_KEYS = ["regions", "claims", "contradictionPairs", "files"] as const;
const safeCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * Core's own pre-receipt refusal (422 `{code: CORE_OUTPUT_TOO_LARGE, object, bytes, budget,
 * counts}`), kept as numbers plus which object refused so the job event can say whether pairs or
 * regions grew, and whether the package files or the serialised candidate crossed the budget --
 * the two checks share one budget, and collapsing both to `core-output` left the AES 10-K
 * refusal (2026-12-12) indistinguishable. Only the two names Core itself uses survive; anything
 * else in the body is dropped, an older Core that names no object keeps `core-output`, and a
 * malformed body keeps the code and loses the detail.
 */
const CORE_OUTPUT_OBJECTS = ["core-package", "core-candidate"] as const;
function coreOutputBudgetRefusal(body: Record<string, unknown>) {
  if (!safeCount(body.bytes) || !safeCount(body.budget)) return undefined;
  const raw = body.counts && typeof body.counts === "object" ? body.counts as Record<string, unknown> : {};
  const counts = Object.fromEntries(CORE_OUTPUT_COUNT_KEYS.flatMap((key) => safeCount(raw[key]) ? [[key, raw[key]]] : []));
  const object = CORE_OUTPUT_OBJECTS.includes(body.object as typeof CORE_OUTPUT_OBJECTS[number])
    ? body.object as typeof CORE_OUTPUT_OBJECTS[number]
    : "core-output" as const;
  return { object, bytes: body.bytes, bound: body.budget, counts };
}

const SHA256 = /^sha256:[0-9a-f]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

/**
 * The env flag that turns a re-compile of an already-active collection into a revision compile.
 *
 * Off by default, and deliberately: the wire contract on this side is written against
 * `packages/product-core/src/akc_product_core/contracts.py` as it stands in the
 * `codex/tavonel-p0p2-productization` worktree, and nothing here verifies that the *deployed*
 * lambda is built from that revision. Sending `operationClass: "incremental_recompile"` to a
 * Core that does not accept it is a refused compile, not a wrong World -- but it is still a
 * refusal a customer would see, so the switch is an operator's to throw after the checks in
 * `CA_LANE_REPORT_knowledge.md` pass.
 */
export const CORE_V2_REVISION_COMPILE_FLAG = "TAVONEL_CORE_V2_REVISION_COMPILE" as const;

export function revisionCompileEnabled(env: NodeJS.ProcessEnv = process.env) {
  return env[CORE_V2_REVISION_COMPILE_FLAG] === "1";
}

export type ProductCoreV2Env = {
  url: string;
  hmac: string;
};

/** One selected source of a compile: a read PDF, or a native text. A selection may hold both. */
export type ProductCoreCompileInput = CollectionOcrInput | NativeTextCollectionInput;

export function isNativeTextInput(document: ProductCoreCompileInput): document is NativeTextCollectionInput {
  return (document as NativeTextCollectionInput).sourceKind === "native_text";
}

/** The default names the PDF route; a selection with a native text names both document shapes. */
export type ProductCoreV2CompileRequest<Extra extends NativeTextCoreDocument = never> = {
  schemaVersion: typeof PRODUCT_CORE_REQUEST_SCHEMA;
  requestId: string;
  idempotencyKey: string;
  tenantId: string;
  workspaceId: string;
  collectionId: string;
  requestedAt: string;
  route: {
    /*
      The two literals `contracts.py` accepts for this caller, and the rule that binds them.

      `ProductCoreCompileRequest.validate_scope_and_operation` refuses an `initial_compile`
      that carries a previous world *and* a non-initial class that does not, so the pairing is
      not a convention here -- it is the wire's own invariant. `verification_oracle` is the
      third literal the contract allows and is not sent from this caller.
    */
    operationClass: "initial_compile" | "incremental_recompile";
    qualityRequirement: "high_assurance";
    maxCostCredits: number;
    maxLatencyMs: number;
    privacyPolicy: "foundation_synthetic_only" | "approved_customer_data";
  };
  documents: Array<Extra | {
    nativeId: string;
    connectorType: "foundation-r2";
    immutableObjectKey: string;
    ocrObjectKey: string;
    contentSha256: string;
    title: string;
    sourceFilename: string;
    pageCount: number;
    readerRevision?: string;
    readerBindingSha256?: string;
    recognitionConflictCount?: number;
    regions: Array<{
      regionId: string;
      pageIndex0: number;
      pageNumber1: number;
      order: number;
      blockType: "paragraph";
      text: string;
      bbox1000?: [number, number, number, number];
      confidence?: number;
      authority: "unclassified" | "unknown" | "informal" | "official" | "contractual";
       recognitionConflict?: {
         sourceSha256: string;
         regionId: string;
         pageIndex0: number;
         bbox1000: [number, number, number, number];
         candidates: [
            { engineId: "general-ppocrv6" | "korean-ppocrv5"; modelSha256: string; text: string; confidence: number; polygon: Array<[number, number]> },
            { engineId: "general-ppocrv6" | "korean-ppocrv5"; modelSha256: string; text: string; confidence: number; polygon: Array<[number, number]> },
         ];
       };
    }>;
  }>;
  /** `PreviousWorldSnapshot` in contracts.py. Required by a non-initial operation class. */
  previousActiveWorld?: {
    worldStateId: string;
    manifestDigest: string;
    units: Array<Record<string, unknown>>;
    artifactHashes: Record<string, string>;
  };
};

type ProductCoreV2Candidate = {
  worldStateId: string;
  parentWorldStateId?: string;
  manifestDigest: string;
  lifecycle: "candidate" | "review_required" | "rejected";
  canonicalDocuments: unknown[];
  canonicalKnowledgeModel: Record<string, unknown>;
  units: unknown[];
  artifactHashes: Record<string, string>;
  directoryPlan: Array<{ path: string; kind: string; sourceIds: string[] }>;
  package: {
    roots: string[];
    files: Array<{
      path: string;
      mediaType: string;
      sizeBytes: number;
      sha256: string;
      content: string;
    }>;
    signatureStatus: "external_signer_required";
  };
  validation: Record<string, unknown>;
  diff: Record<string, unknown>;
  impact: Record<string, unknown>;
  recompilation: Record<string, unknown>;
  reviewReasons: string[];
};

export type ProductCoreV2CompileResponse = {
  schemaVersion: typeof PRODUCT_CORE_RESPONSE_SCHEMA;
  status: "completed" | "review_required" | "rejected";
  runtime: "tavonel-python-core-v2";
  candidate: ProductCoreV2Candidate;
  artifacts: Array<{
    artifactId: string;
    kind: string;
    contentSha256: string;
    byteLength: number;
  }>;
  receipt: {
    requestId: string;
    inputSha256: string;
    outputSha256: string;
    coreReleaseDigest: string;
    matchingPolicy: "legacy";
    candidatePromotion: false;
    equivalence: "passed" | "failed" | "not_run";
    totalArtifacts: number;
    rebuiltArtifacts: number;
    workAvoidedArtifacts: number;
  };
};

function sha256(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/*
  Core's refusal of a compile is HTTP 422 `{"code":"CORE_COMPILE_REJECTED","reason": str(exc)}`, and `str(exc)`
  is not always a fixed string. Read from Core (codex/tavonel-p0p2-productization 3ffe927): compiler.py:1130
  raises `unreadable turtle line: {line[:80]}` from a compiled artifact, a pydantic ValidationError is a
  ValueError whose text carries `input_value`, and akc_cir's ValueErrors interpolate ids and paths. So the
  text may hold document-derived content, and the ledger it is written to is append-only: source deletion
  and ACL revoke never redact it.

  Foundation therefore keeps the TEXT only for the exact fixed strings Core's own code raises, and for any
  other reason only a class (a known literal prefix, or the model name of a validation error, else
  "unclassified"), its length and the first 12 hex of its sha256. A local compile that reproduces the
  rejection reproduces the hash. The 2026-12-15 02:05Z rejection of cand-050 source 57db9378 left no trace
  of why; this is what the next one leaves. Operator-only: the worker writes it into the detail of its own
  `structuring` event just before the `failed` one (no new column) and logs only the class, length and hash.
*/
const CORE_FIXED_REASONS: ReadonlySet<string> = new Set([
  "initial compile produced no knowledge units",
  "sourceId does not match Core stable identity",
  "sourceVersionId does not match Core stable identity",
  "shipped package differs from the package that was checked",
  "core release digest must be sha256:",
  "pageNumber1 must equal pageIndex0 + 1",
  "object key must be a safe relative path",
  "object key contains control characters",
  "region IDs must be unique within a document",
  "region order values must be unique within a document",
  "region page exceeds pageCount",
  "requestedAt must be timezone-aware",
  "connector/native IDs must be unique within a compile request",
  "supplied source IDs must be unique within a compile request",
  "initial compile cannot carry a previous active world",
  "incremental and oracle compiles require a previous active world",
]);
const CORE_LITERAL_PREFIXES = ["unreadable turtle line"] as const;

/*
  CanonicalKnowledgeModel.validate_graph (akc_cir/knowledge_model.py) raises exactly five fixed ValueErrors, and pydantic
  wraps each as `1 validation error for CanonicalKnowledgeModel / Value error, <fixed> [type=value_error, input_value=...]`.
  The class alone ("validation error for CanonicalKnowledgeModel") cannot tell them apart, and which one fired is the
  difference between a duplicate evidence id and a broken link. So when, and only when, the text between the fixed
  `Value error, ` and the ` [type=value_error` that pydantic appends is EXACTLY one of these strings, the digest also
  carries an enumerated token. Everything from ` [type=value_error` on (input_value, input_type, the pydantic URL) is
  never read, never stored. The one interpolated string (the unknown-link id list) must match a strict id-list shape.
*/
export type CoreReasonToken = "GRAPH_EMPTY" | "GRAPH_OBJECT_IDS_NOT_UNIQUE" | "GRAPH_SCOPE_MISMATCH"
  | "GRAPH_UNKNOWN_OBJECT_LINK" | "GRAPH_COLLECTION_ROOT_MISSING";
const CORE_GRAPH_ERROR_PREFIX = "1 validation error for CanonicalKnowledgeModel Value error, ";
const CORE_GRAPH_ERROR_SUFFIX = " [type=value_error";
const CORE_GRAPH_FIXED_ERRORS: ReadonlyMap<string, CoreReasonToken> = new Map([
  ["canonical knowledge model cannot be empty", "GRAPH_EMPTY"],
  ["canonical knowledge object IDs must be unique", "GRAPH_OBJECT_IDS_NOT_UNIQUE"],
  ["canonical knowledge object scope mismatch", "GRAPH_SCOPE_MISMATCH"],
  ["canonical knowledge model requires a collection root", "GRAPH_COLLECTION_ROOT_MISSING"],
]);
const CORE_GRAPH_UNKNOWN_LINKS = /^canonical knowledge links reference unknown objects: \['[A-Za-z0-9_.:-]{1,300}'(?:, '[A-Za-z0-9_.:-]{1,300}')*\]$/;

function coreGraphToken(text: string): CoreReasonToken | undefined {
  if (!text.startsWith(CORE_GRAPH_ERROR_PREFIX)) return undefined;
  const rest = text.slice(CORE_GRAPH_ERROR_PREFIX.length);
  const end = rest.indexOf(CORE_GRAPH_ERROR_SUFFIX);
  if (end < 0) return undefined;
  const message = rest.slice(0, end);
  return CORE_GRAPH_FIXED_ERRORS.get(message) ?? (CORE_GRAPH_UNKNOWN_LINKS.test(message) ? "GRAPH_UNKNOWN_OBJECT_LINK" : undefined);
}

export type CoreReasonDigest = { class: string; chars: number; sha256: string; token?: CoreReasonToken };

/** What the operator keeps of Core's refusal reason, or null when Core gave none. Never throws, never returns document text. */
export function describeCoreReason(raw: unknown): CoreReasonDigest | null {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();
  if (text.length === 0) return null;
  const model = /^\d+ validation errors? for ([A-Za-z_][A-Za-z0-9_]{0,63})(?:\s|$)/.exec(text)?.[1];
  const prefix = CORE_LITERAL_PREFIXES.find((literal) => text.startsWith(literal));
  const kind = CORE_FIXED_REASONS.has(text) ? text
    : prefix ?? (model ? `validation error for ${model}` : "unclassified");
  const token = model === "CanonicalKnowledgeModel" ? coreGraphToken(text) : undefined;
  return { class: kind, chars: text.length, sha256: sha256(text).slice(0, 12), ...(token ? { token } : {}) };
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalize(item)}`)
    .join(",")}}`;
}

/*
  `env` is a parameter for the same reason `revisionCompileEnabled` above takes one: a caller that
  has already been handed an environment has to be able to read that one. The synthetic probe is
  the caller that proved it -- reading ambient state here made its "compiler core is not
  configured" row depend on what the host happened to export, which passed locally and failed on
  Vercel. The default leaves every other caller unchanged.
*/
export function readProductCoreV2Env(env: Partial<NodeJS.ProcessEnv> = process.env): ProductCoreV2Env | null {
  const url = env.FOUNDATION_CORE_V2_URL?.trim() ?? "";
  const hmac = env.FOUNDATION_CORE_V2_HMAC ?? "";
  if (!/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(url) || hmac.length < 32) return null;
  return { url: url.replace(/\/$/, ""), hmac };
}

type SourceIdentity = Pick<CollectionOcrInput, "documentId" | "versionKey" | "logicalSourceId">;

function documentBinding(workspaceId: string, documents: readonly SourceIdentity[]) {
  const binding = [...documents]
    .sort((left, right) => left.documentId.localeCompare(right.documentId))
    .map((document) => `${document.documentId}:${document.versionKey}`)
    .join("\n");
  return `${workspaceId}\n${binding}`;
}

/**
 * Historical identity, for explicit migration mappings only. Never use a similarity lookup
 * to manufacture a parent: an old collection must be mapped by its exact immutable binding.
 */
export function legacyProductCoreV2CollectionId(workspaceId: string, documents: readonly SourceIdentity[]) {
  return `collection-${sha256(documentBinding(workspaceId, documents)).slice(0, 32)}`;
}

/**
 * A stable logical selection survives source revisions. Explicit logical keys also survive
 * membership edits; existing document-only callers use a deterministic selection identity.
 * A copy with another document ID remains separate even when its bytes are identical.
 */
export function productCoreV2CollectionId(
  workspaceId: string,
  documents: readonly SourceIdentity[],
  logicalCollectionKey?: string,
) {
  if (logicalCollectionKey !== undefined && (!logicalCollectionKey.trim() || logicalCollectionKey.length > 256)) {
    throw new Error("COLLECTION_IDENTITY_INVALID");
  }
  const identity = logicalCollectionKey === undefined
    ? { kind: "selection", documentIds: [...new Set(documents.map((document) => document.logicalSourceId ?? document.documentId))].sort() }
    : { kind: "logical", key: logicalCollectionKey };
  return `collection-${sha256(canonicalize({ schemaVersion: "tavonel.collection_identity.v1", workspaceId, identity })).slice(0, 32)}`;
}

/** All accepted OCR inputs, including parser output, participate in revision identity. */
export function productCoreV2RevisionId(
  workspaceId: string,
  documents: readonly ProductCoreCompileInput[],
  logicalCollectionKey?: string,
) {
  const collectionId = productCoreV2CollectionId(workspaceId, documents, logicalCollectionKey);
  return `sha256:${sha256(canonicalize({
    schemaVersion: "tavonel.collection_input_revision.v1",
    workspaceId,
    collectionId,
    documents: [...documents].sort((left, right) => left.documentId < right.documentId ? -1 : left.documentId > right.documentId ? 1 : 0),
  }))}`;
}

export function buildProductCoreV2Request(
  workspaceId: string,
  documents: readonly CollectionOcrInput[],
  now?: Date,
  requestId?: string,
  previousActiveWorld?: ProductCoreV2CompileRequest["previousActiveWorld"] | null,
  customerDataGate?: CustomerDataAuthorization,
  expectedSourceScope?: CustomerDataScope,
  logicalCollectionKey?: string,
): ProductCoreV2CompileRequest;
export function buildProductCoreV2Request(
  workspaceId: string,
  documents: readonly ProductCoreCompileInput[],
  now?: Date,
  requestId?: string,
  previousActiveWorld?: ProductCoreV2CompileRequest["previousActiveWorld"] | null,
  customerDataGate?: CustomerDataAuthorization,
  expectedSourceScope?: CustomerDataScope,
  logicalCollectionKey?: string,
): ProductCoreV2CompileRequest<NativeTextCoreDocument>;
export function buildProductCoreV2Request(
  workspaceId: string,
  documents: readonly ProductCoreCompileInput[],
  now = new Date(),
  requestId = `core-${randomUUID()}`,
  previousActiveWorld: ProductCoreV2CompileRequest["previousActiveWorld"] | null = null,
  customerDataGate?: CustomerDataAuthorization,
  expectedSourceScope?: CustomerDataScope,
  logicalCollectionKey?: string,
): ProductCoreV2CompileRequest<NativeTextCoreDocument> {
  const nativeIds = documents.map(document => document.logicalSourceId ?? document.documentId);
  if (nativeIds.some(id => !IDENTIFIER.test(id)) || new Set(nativeIds).size !== nativeIds.length) {
    throw new Error("COLLECTION_SOURCE_IDENTITY_INVALID");
  }
  const binding = productCoreV2RevisionId(workspaceId, documents, logicalCollectionKey);
  const collectionId = productCoreV2CollectionId(workspaceId, documents, logicalCollectionKey);
  return {
    schemaVersion: PRODUCT_CORE_REQUEST_SCHEMA,
    requestId,
    /*
      The identity of the work, not of the attempt.

      This used to hash `requestId` as well, and `requestId` defaults to a fresh UUID -- so every
      call carried a different idempotency key and a retry after a timeout was, to Core, a compile
      it had never seen. That is a second World and a second charge for the one the caller could
      not confirm, which is exactly what an idempotency key exists to prevent. The attempt is
      still identified, by `requestId`, which is what the receipt binds to.

      The prior World joins the key when there is one, and that is not a nicety. The Core caches
      on (tenant, workspace, idempotencyKey) and answers CORE_IDEMPOTENCY_CONFLICT when a cached
      entry's `inputSha256` differs (api.py) -- so a revision compile of a binding that was
      already compiled from scratch carries the same key, a different body, and would be
      refused. A revision compile *from a named prior World* is different work than the initial
      compile of the same documents, and the key now says so.
    */
    idempotencyKey: `compile-${sha256(
      previousActiveWorld ? `${binding}\n${previousActiveWorld.worldStateId}\n${previousActiveWorld.manifestDigest}` : binding,
    ).slice(0, 40)}`,
    tenantId: workspaceId,
    workspaceId,
    collectionId,
    requestedAt: now.toISOString(),
    route: {
      operationClass: previousActiveWorld ? "incremental_recompile" : "initial_compile",
      qualityRequirement: "high_assurance",
      maxCostCredits: 10,
      // Never more than this process will wait; see lib/execution-budget.ts.
      maxLatencyMs: CORE_MAX_LATENCY_MS,
      privacyPolicy: authorizationAdmitsCustomerData(customerDataGate, workspaceId, workspaceId, now, expectedSourceScope)
        ? "approved_customer_data"
        : "foundation_synthetic_only",
    },
    documents: [...documents]
      .sort((left, right) => left.documentId.localeCompare(right.documentId))
      .map((document) => isNativeTextInput(document) ? nativeTextWireDocument(document) : ({
        nativeId: document.logicalSourceId ?? document.documentId,
        connectorType: "foundation-r2" as const,
        immutableObjectKey: document.sourceImmutableKey,
        ocrObjectKey: document.ocrJsonKey,
        contentSha256: document.inputSha256,
        title: `Document ${document.documentId.slice(0, 8)}`,
        sourceFilename: `${document.documentId}.pdf`,
        pageCount: document.pageCount,
        ...(document.ocrSchemaVersion === "tavonel.ocr_result.v3"
          ? { readerRevision: document.readerRevision, readerBindingSha256: document.readerBindingSha256,
              recognitionConflictCount: document.recognitionConflictCount } : {}),
        /*
          Regions are copied, never conjured.

          This used to end in `?? [{ regionId: "ocr-full-document-…", pageNumber1: 1, text:
          <the whole document> }]` -- a region the input did not contain, invented so a
          legacy-OCR document would satisfy the Core's "at least one region" schema. Every
          citation from such a document then pointed at page 1, and the customer who followed
          one landed on the cover page and found the fact was not there. `regionsOrNone` is the
          one reading of "absent" both compile paths take, and the compile is refused before
          dispatch anyway (OCR_REGIONS_REQUIRED in collection-compile-run.ts).
        */
        regions: regionsOrNone(document).map((region) => ({
          regionId: region.regionId,
          pageIndex0: region.pageIndex0,
          pageNumber1: region.pageNumber1,
          order: region.order,
          blockType: region.blockType,
          text: region.text,
          bbox1000: region.bbox1000,
          confidence: region.confidence,
          authority: region.authority,
           ...(region.recognitionConflict ? { recognitionConflict: region.recognitionConflict } : {}),
        })),
      })),
    ...(previousActiveWorld ? { previousActiveWorld } : {}),
  };
}

/** The compile run has already built this document once, so a refusal here is a broken invariant. */
function nativeTextWireDocument(document: NativeTextCollectionInput): NativeTextCoreDocument {
  const built = buildNativeTextCoreDocument(document,
    { textObjectKey: document.textKey, logicalSourceId: document.logicalSourceId }, document.regions);
  if (!built.ok) throw new Error(`NATIVE_TEXT_DOCUMENT_INVALID:${built.code}`);
  return built.document;
}

/*
  Core reads no text, so the anchors it returns are checked here against the text we hold.

  Every unit of a native source must carry an anchor that resolves and quotes the unit, and no page;
  every unit of a PDF source must carry none. Every retrieval chunk that cites a native unit must
  have no page and no box, and its evidence refs must repeat those units' anchors. Anything else
  refuses the projection: a citation is not published on an anchor nobody checked.
*/
function nativeEvidenceVerified(
  candidate: ProductCoreV2Candidate,
  documents: readonly ProductCoreCompileInput[],
): boolean {
  // Two uploads of the same bytes are two documents with one digest, so a digest names a list.
  const byDigest = new Map<string, NativeTextCollectionInput[]>();
  for (const item of documents.filter(isNativeTextInput)) {
    byDigest.set(item.inputSha256, [...(byDigest.get(item.inputSha256) ?? []), item]);
  }
  const indexes = new Map<string, NativeTextIndex>();
  const anchors = new Map<string, string>();
  const cited = new Set<string>();
  for (const raw of candidate.units) {
    if (!raw || typeof raw !== "object") return false;
    const unit = raw as Record<string, unknown>;
    const sources = byDigest.get(String(unit.sourceContentSha256));
    if (!sources) {
      if (unit.sourceAnchor !== undefined && unit.sourceAnchor !== null) return false;
      continue;
    }
    const checked = validateSourceAnchor(unit.sourceAnchor);
    if (!checked.valid || checked.anchor.kind === "pdf_region" || (unit.pageNumber1 ?? null) !== null
      || typeof unit.text !== "string" || typeof unit.evidenceId !== "string") return false;
    const { anchor } = checked;
    const text = unit.text;
    if (!sources.some((source) => {
      let index = indexes.get(source.documentId);
      if (!index) indexes.set(source.documentId, index = indexNativeText(source));
      return index.matches(anchor, text);
    })) return false;
    anchors.set(unit.evidenceId, canonicalize(anchor));
    cited.add(sources[0]!.inputSha256);
  }
  if (cited.size !== byDigest.size) return false;
  const chunks = candidate.package.files.find((file) => file.path === "rag/chunks.jsonl");
  if (!chunks) return false;
  for (const line of chunks.content.split("\n")) {
    if (!line) continue;
    let chunk: Record<string, unknown>;
    try { chunk = JSON.parse(line) as Record<string, unknown>; } catch { return false; }
    const ids = Array.isArray(chunk.evidenceIds) ? chunk.evidenceIds.map(String) : [String(chunk.evidenceId)];
    if (!ids.some((id) => anchors.has(id))) continue;
    const refs = Array.isArray(chunk.evidenceRefs) ? chunk.evidenceRefs as Array<Record<string, unknown>> : [];
    if (chunk.pageNumber1 !== undefined || chunk.bbox1000 !== undefined || refs.length !== ids.length) return false;
    if (!ids.every((id, position) => {
      const ref = validateSourceAnchor(refs[position]?.sourceAnchor);
      return ref.valid && canonicalize(ref.anchor) === anchors.get(id);
    })) return false;
  }
  return true;
}

function validCandidate(value: unknown): value is ProductCoreV2Candidate {
  if (!value || typeof value !== "object") return false;
  const candidate = value as ProductCoreV2Candidate;
  return (
    IDENTIFIER.test(candidate.worldStateId) &&
    SHA256.test(candidate.manifestDigest) &&
    ["candidate", "review_required", "rejected"].includes(candidate.lifecycle) &&
    Array.isArray(candidate.canonicalDocuments) &&
    Boolean(candidate.canonicalKnowledgeModel) &&
    Array.isArray(candidate.units) &&
    Object.values(candidate.artifactHashes ?? {}).every((digest) => SHA256.test(digest)) &&
    Array.isArray(candidate.directoryPlan) &&
    Array.isArray(candidate.package?.files) &&
    Array.isArray(candidate.reviewReasons)
  );
}

/*
  Every kind `akc_cir.knowledge_model.KnowledgeObjectKind` defines, sorted into what the
  projection does with it. There is no "everything else" bucket on purpose.

  Four kinds become nodes and two become edges. The rest are kinds the Core can emit that this
  artifact shape has no place for -- `block` is the region a claim was read from and reaches the
  customer through the retrieval chunk instead, `ontology_term` is the blueprint vocabulary.
  Naming them is what makes the difference between "not projected, deliberately" and "dropped
  because nobody looked": a kind outside this list refuses the whole projection
  (CORE_V2_PROJECTION_INVALID) rather than disappearing, so the day the Core grows an object
  type the compile stops instead of quietly shipping a World missing part of the model. That is
  the same defect R3-K09 found for `relation` and `validation_record`, which were silently
  filtered out here while the Core computed them with full evidence bindings.
*/
const NODE_KIND_NAME = { document: "Document", entity: "Entity", claim: "Claim", evidence: "Evidence" } as const;
const EDGE_KINDS = new Set(["relation", "validation_record"]);
const NOT_PROJECTED_KINDS = new Set([
  "collection", "document_version", "page", "region", "block", "table", "figure", "note",
  "asset", "ontology_term", "export_artifact",
]);

/*
  The relation predicates this projection accepts, read off the Core rather than trusted.

  `SemanticRelation.predicate` in semantics.py is the claim-to-entity `mentions`, plus the two
  entity-to-entity supply-chain predicates ai-knowledge-compiler#193 (ADR-009) adds, both
  `authority: source_explicit` and both read from the document publisher's own first-person
  sentence: `purchases_from` (buyer -> supplier) and `supplies` (supplier -> customer). An
  unrecognised predicate is refused rather than passed through as an edge type nobody has looked
  at: a predicate name is not evidence that the thing it names was read, and
  `advertisedOntologyRelations` publishes whatever lands here as a capability of the artifact.
  Adding a predicate is one line, next to the Core change that starts emitting it.
*/
const CORE_RELATION_PREDICATES = new Set(["mentions", "supplies", "purchases_from"]);

/*
  The label a node is shown with, read off the field the Core really writes for that kind.

  `SemanticEntity.as_record()` (semantics.py) carries `canonicalName` and nothing called `title`
  or `text`, so a chain that stopped at `title ?? text ?? evidenceId` rendered every entity as its
  stable id (`entity_0c48...`). A document has `title`, a claim and a block have `text`, an
  entity has `canonicalName`. A blank string is not a label: it is skipped, so the id is only
  the last resort and never a silently empty node (world-read-model refuses an empty label).
*/
/*
  The read model clips labels at 2,000 characters (world-read-model.ts); a claim
  whose text is a whole 10-K paragraph arrives longer than that. Clip here, at
  the source, so the artifact itself is inside the ceiling and the read-model
  clip stays a defense for artifacts compiled before this change.
*/
const MAX_PROJECTED_LABEL_LENGTH = 2_000;

function clipProjectedLabel(label: string): string {
  if (label.length <= MAX_PROJECTED_LABEL_LENGTH) return label;
  const cut = label.slice(0, MAX_PROJECTED_LABEL_LENGTH - 3);
  const boundary = Math.max(cut.lastIndexOf(" "), cut.lastIndexOf("\n"));
  const head = boundary > MAX_PROJECTED_LABEL_LENGTH / 2 ? cut.slice(0, boundary) : cut;
  return `${head.trimEnd()}...`;
}

function projectedLabel(payload: Record<string, unknown>, stableId: unknown): string {
  for (const key of ["title", "canonicalName", "text", "evidenceId"] as const) {
    const value = payload[key];
    if (value !== undefined && value !== null && String(value).trim().length > 0) {
      return clipProjectedLabel(String(value));
    }
  }
  return clipProjectedLabel(String(stableId));
}
const CONTRADICTION_REASONS = new Set(["numeric_disagreement", "polarity_disagreement"]);

export function projectProductCoreV2Candidate(
  result: ProductCoreV2CompileResponse,
  documents: readonly ProductCoreCompileInput[],
  /*
    Whether to persist the snapshot a later revision compile would need (TM01).

    A parameter rather than a `process.env` read inside a pure projection, so the test says
    which behaviour it is asserting. With it false -- the default, and what the production
    route passes while `TAVONEL_CORE_V2_REVISION_COMPILE` is unset -- the artifact is exactly
    what it is today.
  */
  keepRevisionSnapshot = false,
  workspaceId?: string,
): CollectionCandidateArtifact | null {
  if (documents.some((document) => !isNativeTextInput(document) && document.ocrSchemaVersion === "tavonel.ocr_result.v3")
    && !workspaceId) return null;
  if (result.status === "rejected" || result.candidate.lifecycle === "rejected") return null;
  if (
    (result.status === "completed" && result.candidate.lifecycle !== "candidate") ||
    (result.status === "review_required" && result.candidate.lifecycle !== "review_required")
  ) return null;
  /*
    The Core is the authority on integrity, so its verdict is read rather than replaced.

    This function used to write four `true` literals here and never touch
    `result.candidate.validation` at all. If the Core had detected incomplete source coverage or
    non-deterministic materialisation, the customer's downloadable package still asserted four
    green checks -- the projection was structurally incapable of reporting a Core-detected
    problem. A missing or non-boolean field is a refusal (`CORE_V2_PROJECTION_INVALID` at
    collection-compile-run.ts), never a default: an unreported check and a passed one must not
    look the same.
  */
  const coreChecks = readCompiledWorldValidationChecks(result.candidate.validation);
  if (!coreChecks) return null;
  if (documents.some(isNativeTextInput) && !nativeEvidenceVerified(result.candidate, documents)) return null;
  /*
    A completed compile whose own record says a check failed contradicts itself, and the site is
    not the place to decide which half to believe. Refusing keeps `passed` meaning passed: the
    alternative is an artifact the promote gate accepts because its status says `passed` while a
    boolean beside it says the source was not fully covered.
  */
  if (result.status === "completed" && Object.values(coreChecks).some((check) => !check)) return null;
  const model = result.candidate.canonicalKnowledgeModel;
  const collectionId = typeof model.collectionId === "string" ? model.collectionId : "";
  const objects = Array.isArray(model.objects) ? model.objects as Array<Record<string, unknown>> : [];
  if (!IDENTIFIER.test(collectionId) || objects.length === 0) return null;
  /*
    An object whose kind this projection has never been taught refuses the compile.

    It used to be a `filter`, so `relation` and `validation_record` -- the claim-to-entity
    mentions and the contradiction candidates, both computed with evidence bindings -- left the
    Core and reached nothing. A filter cannot tell "we chose not to project this" from "we have
    never heard of this", and only the first of those is safe to do in silence.
  */
  if (objects.some((item) =>
    typeof item.kind !== "string" ||
    !(Object.hasOwn(NODE_KIND_NAME, item.kind) || EDGE_KINDS.has(item.kind) || NOT_PROJECTED_KINDS.has(item.kind))
  )) return null;
  const nodes = objects
    .filter((item) => Object.hasOwn(NODE_KIND_NAME, item.kind as string))
    .map((item) => {
      const kind = item.kind as keyof typeof NODE_KIND_NAME;
      const payload = item.payload && typeof item.payload === "object" ? item.payload as Record<string, unknown> : {};
      const refs = Array.isArray(item.sourceRefs) ? item.sourceRefs as Array<Record<string, unknown>> : [];
      const documentId = typeof refs[0]?.documentId === "string" ? refs[0].documentId : undefined;
      return {
        id: String(item.stableId),
        kind: NODE_KIND_NAME[kind],
        label: projectedLabel(payload, item.stableId),
        ...(documentId ? { documentId } : {}),
        evidenceIds: kind === "evidence" ? [String(payload.evidenceId ?? item.stableId)] : [],
      };
    });
  const nodeKindById = new Map(nodes.map((node) => [node.id, node.kind]));
  const evidenceByObject = new Map(
    objects
      .filter((item) => item.kind === "evidence")
      .map((item) => [String(item.stableId), String((item.payload as Record<string, unknown>)?.evidenceId ?? item.stableId)]),
  );
  const edges: Array<CollectionCandidateArtifact["ontology"]["edges"][number]> = objects
    .filter((item) => item.kind === "claim" && Array.isArray(item.links))
    .flatMap((item) => (item.links as unknown[])
      .filter((link) => evidenceByObject.has(String(link)))
      .map((link) => ({
        id: `relation-${sha256(`${String(item.stableId)}\nsupported_by\n${String(link)}`).slice(0, 32)}`,
        type: "supported_by" as const,
        from: String(item.stableId),
        to: String(link),
        evidenceIds: [evidenceByObject.get(String(link))!],
      })));
  /** The evidence ids each claim reaches, so a contradiction can name the pages it rests on. */
  const claimEvidence = new Map(
    objects
      .filter((item) => item.kind === "claim" && Array.isArray(item.links))
      .map((item) => [
        String(item.stableId),
        (item.links as unknown[]).map(String).filter((link) => evidenceByObject.has(link))
          .map((link) => evidenceByObject.get(link)!),
      ]),
  );

  /*
    R3-K09, first half: the claim->entity relations the Core computed become edges.

    `compiler.py` builds one RELATION object per `semantics.relations` with
    `links=(subject_id, object_id)` and `payload=relation.as_record()`, whose `evidenceId` is
    the unit the mention was read in. Nothing is derived here that the Core did not send: the
    predicate, the two endpoints and the evidence are read, and a relation missing any of them
    -- an endpoint that is not a node, an evidence id no evidence object carries, a predicate
    outside the allowlist -- refuses the projection rather than shipping a dangling edge.
  */
  const evidenceIdSet = new Set(evidenceByObject.values());
  for (const item of objects.filter((object) => object.kind === "relation")) {
    const payload = item.payload && typeof item.payload === "object" ? item.payload as Record<string, unknown> : {};
    const links = Array.isArray(item.links) ? (item.links as unknown[]).map(String) : [];
    const predicate = typeof payload.predicate === "string" ? payload.predicate : "";
    const evidenceId = typeof payload.evidenceId === "string" ? payload.evidenceId : "";
    if (
      links.length !== 2 ||
      !nodeKindById.has(links[0]) ||
      !nodeKindById.has(links[1]) ||
      !CORE_RELATION_PREDICATES.has(predicate) ||
      !evidenceIdSet.has(evidenceId)
    ) return null;
    edges.push({
      id: `relation-${sha256(`${links[0]}\n${predicate}\n${links[1]}`).slice(0, 32)}`,
      type: predicate as CoreKnowledgeEdge["type"],
      from: links[0],
      to: links[1],
      evidenceIds: [evidenceId],
    });
  }

  /*
    R3-K09, second half: a contradiction candidate becomes a `contradicts` edge between the two
    claims, and it has to be in review before it is in the graph.

    `semantics.py` flags a pair only on a numeric or a polarity disagreement inside one
    topic-and-time group, and `compiler.py` puts every one of them into `review_reasons` as
    `CONTRADICTION_CANDIDATE:<id>`, which is what makes the candidate `review_required` instead
    of promotable. So the review reason is required here, not assumed: a contradiction that
    reached the graph without reaching review would be a conflict drawn on a World a person was
    never asked to look at, and this projection is not the place to decide that is fine.
  */
  const reviewReasons = new Set(result.candidate.reviewReasons);
  const contradictions = objects.filter((object) => object.kind === "validation_record");
  for (const item of contradictions) {
    const payload = item.payload && typeof item.payload === "object" ? item.payload as Record<string, unknown> : {};
    const links = Array.isArray(item.links) ? (item.links as unknown[]).map(String) : [];
    const reason = typeof payload.reason === "string" ? payload.reason : "";
    const evidenceIds = [...new Set(links.flatMap((link) => claimEvidence.get(link) ?? []))];
    if (
      links.length !== 2 ||
      nodeKindById.get(links[0]) !== "Claim" ||
      nodeKindById.get(links[1]) !== "Claim" ||
      !CONTRADICTION_REASONS.has(reason) ||
      evidenceIds.length === 0 ||
      !reviewReasons.has(`CONTRADICTION_CANDIDATE:${String(item.stableId)}`)
    ) return null;
    edges.push({
      id: `relation-${sha256(`${links[0]}\ncontradicts\n${links[1]}`).slice(0, 32)}`,
      type: "contradicts",
      from: links[0],
      to: links[1],
      evidenceIds,
      reason: reason as CoreKnowledgeEdge["reason"],
    });
  }

  const counts = {
    documents: documents.length,
    /*
      Absent, not zero. The Core has no Topic concept, so "0" would read as "looked, found none".
      `topicConcept` says why the number is missing; every consumer omits the topic line on null.
    */
    topics: null,
    topicConcept: "not_in_engine" as const,
    entities: nodes.filter((item) => item.kind === "Entity").length,
    claims: nodes.filter((item) => item.kind === "Claim").length,
    evidence: nodes.filter((item) => item.kind === "Evidence").length,
    relations: edges.length,
    contradictions: contradictions.length,
    packageFiles: result.candidate.package.files.length,
  };
  return {
    schemaVersion: "tavonel.collection_candidate.v1",
    executionAuthority: "tavonel-foundation-core-runtime-v1",
    lifecycle: result.candidate.lifecycle,
    candidatePromotion: false,
    collectionId,
    manifestDigest: result.candidate.manifestDigest,
    /*
      K01: the artifact advertises the predicates this compile emitted, not the ones the
      blueprint permits.

      `GENERIC_MIXED_CORPUS_BLUEPRINT.ontologyRelations` was attached verbatim, so a Core V2
      artifact -- from an engine with no Topic object anywhere in its model -- advertised
      `discusses_topic` in its own metadata. Reading the list off the edges makes the claim and
      the artifact one thing: publish a predicate here and there is a row in
      graph/relationships.csv that used it.
    */
    blueprint: { ...GENERIC_MIXED_CORPUS_BLUEPRINT, ontologyRelations: advertisedOntologyRelations(edges) },
    sourceDocuments: [...documents]
      .sort((left, right) => left.documentId.localeCompare(right.documentId))
      .map((document) => isNativeTextInput(document) ? {
        sourceKind: "native_text" as const,
        documentId: document.documentId,
        versionKey: document.versionKey,
        textKey: document.textKey,
        textManifestKey: document.textKey.replace(/sanitized\.utf8$/, "text-manifest.json"),
        lineCount: document.lineCount,
        recordCount: document.recordCount,
        textCharacters: document.text.length,
        inputSha256: document.inputSha256,
      } : ({
        documentId: document.documentId,
        versionKey: document.versionKey,
        sanitizedKey: document.sanitizedKey,
        ocrJsonKey: document.ocrJsonKey,
        pageCount: document.pageCount,
        textCharacters: document.text.length,
        inputSha256: document.inputSha256,
        ...(document.ocrSchemaVersion === "tavonel.ocr_result.v3" ? {
          // akc_cir.identity.source_id v1: length-delimited ASCII identifiers.
          // This names the exact Core review reason/source-manifest row.
          coreSourceId: `src_${sha256(`akc.identity.v1\x1esrc\x1e${[
            workspaceId!.trim(), "foundation-r2", (document.logicalSourceId ?? document.documentId).trim(),
          ].map((part) => `${part.length}:${part}`).join("\x1f")}`)}`,
          readerRevision: document.readerRevision,
          readerBindingSha256: document.readerBindingSha256,
          recognitionConflictCount: document.recognitionConflictCount,
          recognitionConflicts: regionsOrNone(document)
            .flatMap((region) => region.recognitionConflict ? [region.recognitionConflict] : []),
        } : {}),
      })),
    directoryPlan: result.candidate.directoryPlan,
    ontology: { nodes, edges },
    /*
      TM01: the only place the Core's retrieval units survive, and only when asked for.

      `candidate.units` is the `PreviousUnit` tuple a later `previousActiveWorld` has to carry,
      and no package file holds it -- `rag/chunks.jsonl` is units *grouped*, without their
      anchors or identity states, so a snapshot rebuilt from chunks would be a fiction. Carried
      through unread and unreshaped: this projection is not the Core's editor.
    */
    ...(keepRevisionSnapshot && Array.isArray(result.candidate.units)
      ? {
          revisionCompile: {
            worldStateId: result.candidate.worldStateId,
            manifestDigest: result.candidate.manifestDigest,
            artifactHashes: result.candidate.artifactHashes,
            units: result.candidate.units as Array<Record<string, unknown>>,
          } satisfies RevisionCompileSnapshot,
        }
      : {}),
    package: {
      roots: result.candidate.package.roots,
      files: result.candidate.package.files,
      signatureStatus: result.candidate.package.signatureStatus,
    },
    validation: {
      status: result.status === "completed" ? "passed" : "review_required",
      ...coreChecks,
      fullRebuildEquivalence: result.receipt.equivalence,
      reviewReasons: [...result.candidate.reviewReasons],
      counts,
    },
    reviewReasons: [...result.candidate.reviewReasons],
  };
}

/**
 * The prior active World, read back from a stored candidate, in the shape the wire wants.
 *
 * Structural rather than trusting: the snapshot is our own write, but it came back over the
 * network from object storage, and a malformed one must be a named refusal upstream rather than
 * a request the Core rejects with a validation dump. `null` means "this prior World cannot be
 * used for a revision compile" -- never "compile it as if it were the first time", which is the
 * silent fallback that would let a recompile report every unit as new.
 */
const isStringArray = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === "string");

/** `PreviousUnit` takes exactly one of a page and a native text anchor. */
function hasOneLocation(unit: Record<string, unknown>) {
  if (unit.sourceAnchor === undefined || unit.sourceAnchor === null) {
    return Number.isSafeInteger(unit.pageNumber1) && Number(unit.pageNumber1) > 0;
  }
  const checked = validateSourceAnchor(unit.sourceAnchor);
  return checked.valid && checked.anchor.kind !== "pdf_region" && (unit.pageNumber1 ?? null) === null;
}

export function readRevisionCompileSnapshot(
  stored: unknown,
  expected: { worldStateId: string; manifestDigest: string; collectionId?: string },
): ProductCoreV2CompileRequest["previousActiveWorld"] | null {
  const artifact = stored && typeof stored === "object" ? stored as Record<string, unknown> : null;
  const snapshot = artifact?.revisionCompile && typeof artifact.revisionCompile === "object"
    ? artifact.revisionCompile as Record<string, unknown>
    : null;
  if (!snapshot) return null;
  const units = Array.isArray(snapshot.units) ? snapshot.units : null;
  const hashes = snapshot.artifactHashes && typeof snapshot.artifactHashes === "object"
    ? snapshot.artifactHashes as Record<string, unknown>
    : null;
  if (
    (expected.collectionId !== undefined && artifact?.collectionId !== expected.collectionId) ||
    !IDENTIFIER.test(expected.worldStateId) ||
    !SHA256.test(expected.manifestDigest) ||
    snapshot.worldStateId !== expected.worldStateId ||
    snapshot.manifestDigest !== expected.manifestDigest ||
    !units ||
    units.length === 0 ||
    !hashes ||
    Array.isArray(hashes) ||
    Object.keys(hashes).length === 0 ||
    new Set(units.map((unit) => (unit as Record<string, unknown>)?.logicalId)).size !== units.length ||
    !Object.values(hashes).every((digest) => typeof digest === "string" && SHA256.test(digest)) ||
    !units.every((unit) => Boolean(unit) && typeof unit === "object" &&
      ["logicalId", "sourceId", "sourceVersionId", "sourceContentSha256", "text", "anchor", "evidenceId", "identityState"]
        .every((field) => typeof (unit as Record<string, unknown>)[field] === "string") &&
      hasOneLocation(unit as Record<string, unknown>) &&
      SHA256.test(String((unit as Record<string, unknown>).sourceContentSha256)) &&
      ["logicalId", "sourceId", "sourceVersionId", "evidenceId"].every((field) => IDENTIFIER.test(String((unit as Record<string, unknown>)[field]))) &&
      ["matched", "new", "unresolved"].includes(String((unit as Record<string, unknown>).identityState)) &&
      String((unit as Record<string, unknown>).text).length > 0 &&
      /*
        `documentPath` and `neighbourAnchors` are `tuple[str, ...]` on `PreviousUnit`, so the
        element type is checked here too: a corrupted stored unit is refused with this lane's
        own `REVISION_COMPILE_PRIOR_WORLD_UNREADABLE` rather than left for the Core to answer
        with a 422 an operator then has to trace back to object storage. `neighbourAnchors`
        carries a default on the contract, so absent is legal; present and not a tuple of
        strings is not.
      */
      isStringArray((unit as Record<string, unknown>).documentPath) &&
      ((unit as Record<string, unknown>).neighbourAnchors === undefined ||
        isStringArray((unit as Record<string, unknown>).neighbourAnchors)))
  ) return null;
  return {
    worldStateId: expected.worldStateId,
    manifestDigest: expected.manifestDigest,
    units: units as Array<Record<string, unknown>>,
    artifactHashes: hashes as Record<string, string>,
  };
}

/** The digest of the candidate's exact wire bytes; the slice itself lives only inside this call. */
function candidateWireSha256(responseText: string): string | null {
  const canonical = canonicalJsonWireField(responseText, "candidate");
  return canonical === null ? null : sha256(canonical);
}

export async function dispatchProductCoreV2(
  env: ProductCoreV2Env,
  workspaceId: string,
  documents: readonly ProductCoreCompileInput[],
  now = new Date(),
  previousActiveWorld: ProductCoreV2CompileRequest["previousActiveWorld"] | null = null,
  customerDataGate?: CustomerDataAuthorization,
  expectedSourceScope?: CustomerDataScope,
  logicalCollectionKey?: string,
  remainingLatencyMs = CORE_CLIENT_TIMEOUT_MS,
): Promise<
  | { ok: true; result: ProductCoreV2CompileResponse }
  | { ok: false; code: string; coreReason?: CoreReasonDigest; sizeLimit?: { object: "core-request"; bytes: number; bound: number }
    | { object: "core-response"; bytes: number | null; bound: number; coreRequestId: string }
    | { object: "core-output" | "core-package" | "core-candidate"; bytes: number; bound: number; counts: Record<string, number> } }
> {
  if (customerDataGate && !authorizationAdmitsCustomerData(customerDataGate, workspaceId, workspaceId, now, expectedSourceScope)) {
    return { ok: false, code: "CUSTOMER_DATA_GATE_DECISION_INVALID" };
  }
  const envelope = buildProductCoreV2Request(
    workspaceId,
    documents,
    now,
    undefined,
    previousActiveWorld,
    customerDataGate,
    expectedSourceScope,
    logicalCollectionKey,
  );
  if (!Number.isSafeInteger(remainingLatencyMs) || remainingLatencyMs < 1000) return { ok: false, code: "CORE_V2_TIME_BUDGET_INVALID" };
  envelope.route.maxLatencyMs = Math.min(envelope.route.maxLatencyMs, remainingLatencyMs);
  const body = JSON.stringify(envelope);
  const requestBytes = Buffer.byteLength(body, "utf8");
  if (requestBytes > CORE_V2_MAX_REQUEST_BYTES) {
    return { ok: false, code: "COMPILE_INPUT_TOO_LARGE",
      sizeLimit: { object: "core-request", bytes: requestBytes, bound: CORE_V2_MAX_REQUEST_BYTES } };
  }
  const inputSha256 = `sha256:${sha256(body)}`;
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const signature = createHmac("sha256", env.hmac)
    .update(`${timestamp}\n${envelope.requestId}\n${inputSha256}`, "utf8")
    .digest("hex");
  let response: Response;
  try {
    response = await fetch(`${env.url}/v2/compile`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tavonel-core-timestamp": timestamp,
        "x-tavonel-core-request-id": envelope.requestId,
        "x-tavonel-input-sha256": inputSha256,
        "x-tavonel-core-signature": signature,
      },
      body,
      signal: AbortSignal.timeout(envelope.route.maxLatencyMs),
    });
  } catch (cause) {
    /*
      A timeout and a refused connection are different problems with different recoveries, and
      collapsing both into CORE_V2_UNAVAILABLE meant the caller could not tell "Core is down, do
      not retry into it" from "Core is still working, this attempt gave up".

      A retry is safe now in a way it was not: the idempotency key no longer varies per attempt,
      so re-dispatching the same document binding reaches the same compile rather than starting a
      second one.
    */
    const timedOut = cause instanceof Error
      && (cause.name === "TimeoutError" || cause.name === "AbortError");
    return { ok: false, code: timedOut ? "CORE_V2_TIMEOUT" : "CORE_V2_UNAVAILABLE" };
  }
  /*
    Read with a bound (CORE_V2_MAX_RESPONSE_BYTES: the largest response whose candidate could still
    be stored), so a larger body is refused here -- before it is held, parsed, signed, audited or
    registered. The bound comes from the measured response/package ratio (1.91-2.35x, REVIEW-AKC153-R1
    §1.4), not from cjob-157f2f23: its 134,576,916 B is the candidate's size, and that job's response
    size was never observed (by the ratio, roughly 176-307 MB -- an estimate, not a measurement).
    Counts are not reported on this refusal: they would need the parse this bound prevents.
  */
  /*
    `let`, and dropped as soon as each is no longer needed (2026-11-10, site worker at 84% of its
    2,048 MB on a ~95 MB Core response, cjob-ef0df5af). The bytes, their decoded text and the
    candidate's canonical slice are each about the response's size, and they all stayed reachable
    until this function returned -- and the parsed result's unprojected half stayed reachable
    until the job turn ended. Each is now released once read: the bytes after decoding, the
    canonical slice inside the digest it feeds, the text after the digest.
  */
  let read: Awaited<ReturnType<typeof readBoundedSourceBody>> | null = await readBoundedSourceBody(response, CORE_V2_MAX_RESPONSE_BYTES);
  // An oversized or malformed-length error body is the platform's failure, not an output size.
  if (!read.ok && read.code === "SOURCE_SIZE_UNQUALIFIED" && !read.empty && !response.ok) {
    return { ok: false, code: `CORE_V2_HTTP_${response.status}` };
  }
  if (!read.ok && read.code === "SOURCE_SIZE_UNQUALIFIED" && !read.empty) {
    const declared = Number(response.headers.get("content-length") ?? Number.NaN);
    return { ok: false, code: "CORE_OUTPUT_TOO_LARGE", sizeLimit: { object: "core-response",
      bytes: Number.isSafeInteger(declared) && declared > CORE_V2_MAX_RESPONSE_BYTES ? declared : null,
      bound: CORE_V2_MAX_RESPONSE_BYTES, coreRequestId: envelope.requestId } };
  }
  let responseText: string | null = read.ok ? Buffer.from(read.bytes.buffer, read.bytes.byteOffset, read.bytes.byteLength).toString("utf8") : "";
  read = null;
  let json: ProductCoreV2CompileResponse | { code?: unknown } | null;
  try { json = JSON.parse(responseText); } catch { json = null; }
  if (!response.ok || !json) {
    const errorCode = (json as { code?: unknown } | null)?.code;
    if (errorCode === "CORE_OUTPUT_TOO_LARGE") {
      const sizeLimit = coreOutputBudgetRefusal(json as Record<string, unknown>);
      return { ok: false, code: errorCode, ...(sizeLimit ? { sizeLimit } : {}) };
    }
    // Only Core's own refusal of a compile carries a reason worth keeping; see describeCoreReason.
    const coreReason = errorCode === "CORE_COMPILE_REJECTED" ? describeCoreReason((json as { reason?: unknown } | null)?.reason) : null;
    return { ok: false, code: typeof errorCode === "string" ? errorCode : `CORE_V2_HTTP_${response.status}`,
      ...(coreReason ? { coreReason } : {}) };
  }
  const result = json as ProductCoreV2CompileResponse;
  const candidateSha256 = candidateWireSha256(responseText);
  responseText = null;
  const lifecycleStatus = {
    completed: "candidate",
    review_required: "review_required",
    rejected: "rejected",
  } as const;
  if (
    result.schemaVersion !== PRODUCT_CORE_RESPONSE_SCHEMA ||
    result.runtime !== "tavonel-python-core-v2" ||
    !validCandidate(result.candidate) ||
    result.candidate.lifecycle !== lifecycleStatus[result.status] ||
    !Array.isArray(result.artifacts) ||
    result.artifacts.length < 5 ||
    result.artifacts.some((artifact) => !IDENTIFIER.test(artifact.artifactId) || !SHA256.test(artifact.contentSha256) || !Number.isSafeInteger(artifact.byteLength) || artifact.byteLength < 0) ||
    result.candidate.canonicalKnowledgeModel.collectionId !== envelope.collectionId ||
    (result.candidate.parentWorldStateId ?? null) !== (envelope.previousActiveWorld?.worldStateId ?? null) ||
    !result.receipt ||
    ![result.receipt.totalArtifacts, result.receipt.rebuiltArtifacts, result.receipt.workAvoidedArtifacts]
      .every((count) => Number.isSafeInteger(count) && count >= 0) ||
    !["passed", "failed", "not_run"].includes(result.receipt.equivalence) ||
    (result.status === "completed" && envelope.previousActiveWorld !== undefined && result.receipt.equivalence !== "passed") ||
    result.receipt.requestId !== envelope.requestId ||
    result.receipt.inputSha256 !== inputSha256 ||
    candidateSha256 === null ||
    result.receipt.outputSha256 !== `sha256:${candidateSha256}` ||
    !SHA256.test(result.receipt.coreReleaseDigest) ||
    result.receipt.matchingPolicy !== "legacy" ||
    result.receipt.candidatePromotion !== false ||
    result.receipt.rebuiltArtifacts > result.receipt.totalArtifacts ||
    result.receipt.workAvoidedArtifacts !== result.receipt.totalArtifacts - result.receipt.rebuiltArtifacts
  ) {
    return { ok: false, code: "CORE_V2_RECEIPT_INVALID" };
  }
  return { ok: true, result };
}
