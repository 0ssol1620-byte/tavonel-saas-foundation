import { createHash, randomUUID } from "node:crypto";
import { CORPUS_MAX_DOCUMENTS } from "./compile-limits";
import { globalCollectionCompileEnabled, GLOBAL_COLLECTION_KEY_PREFIX, GLOBAL_COLLECTION_MAX_BYTES, GLOBAL_COLLECTION_MAX_REGIONS, judgeGlobalCollectionInput } from "./global-collection-compile";
import { CORE_MAX_LATENCY_MS, WORKER_SETTLEMENT_RESERVE_MS } from "./execution-budget";
import { NATIVE_TEXT_INPUTS_LIVE } from "../../shared/nativeTextInputs";
import { OCR_REGIONS_REQUIRED, documentsWithoutRegions } from "../../shared/compiledWorldValidation";
import { authorizationStage, type CustomerDataAuthorization } from "../../shared/customerDataAuthorization";
import type { ReleaseStage } from "../../shared/scopedCustomerDataGate";
import { type CollectionCandidateArtifact, validateCollectionOcrInput } from "./collection-compiler";
import {
  compileReceiptAuditDetails,
  readCompileReceiptSigner,
  signCompileReceipt,
  type SignedCompileReceipt,
} from "./compile-receipt-signing";
import { CANONICAL_DOCUMENT_ID, mayPublish, registerCollectionArtifact } from "./compile-artifact-provenance";
import { authorizeCompileJobSourceAccess, classifyCompileJobSources, compileJobAuthorityEnabled } from "./compile-job-authority";
import { readConnectorCompileIdentities } from "./connector-compile-identity";
import { readCoreRuntimeEnv } from "./core-runtime";
import {
  dispatchProductCoreV2,
  isNativeTextInput,
  type ProductCoreCompileInput,
  type CoreReasonDigest,
  productCoreV2CollectionId,
  legacyProductCoreV2CollectionId,
  projectProductCoreV2Candidate,
  readProductCoreV2Env,
  readRevisionCompileSnapshot,
  revisionCompileEnabled,
  CORE_V2_MAX_REQUEST_BYTES,
  PRODUCT_CORE_RESPONSE_SCHEMA,
  type ProductCoreV2CompileRequest,
} from "./core-runtime-v2";
import { readCustomerSourceAuthorization, type SourceAuthorizationResult } from "./customer-data-admission";
import { readCustomerSourceScope } from "./customer-source-scope";
import { appendServiceAuditEvent } from "./enterprise-store";
import { checkCurrentSourceVersions, collectionCandidateKey, groupImmutableDocuments, selectCurrentDocumentVersions } from "./immutable-keys";
import { buildNativeTextCoreDocument, prepareNativeTextCompileInput, type NativeTextCollectionInput } from "./native-text-compile-input";
import { indexNativeText } from "./native-text-segmentation";
import { getWorkspaceCollectionCandidate, getWorkspaceOcrJson, getWorkspaceSanitizedText, listImmutableWorkspaceObjects, MAX_DERIVED_JSON_BYTES, putSerializedCollectionCandidate, serializeCollectionCandidate, type JsonSizeLimit } from "./r2-objects";
import { readR2SignerEnv } from "./r2-synthetic-canary";
import { getFoundationActiveWorld } from "./world-store";
import { detectExactDuplicatesAtIntake, type ExactDuplicateNote } from "./source-dedup";
import { organizeLibraryAtIntake } from "./library-shadow";
import { preReadFeatures } from "./router-candidate-policies";
import { recordRouterShadowTrace, routerShadowRun, routerShadowRunOutcome, type RouterShadowDocument } from "./router-shadow-store";
import type { CompileBlocker } from "./compile-job-store";
import type { DocumentListItem } from "./immutable-keys";

/** A size refusal keeps its detail on the failure, so the job event can name what was too large. */
const sizeLimitPayload = (result: object) => ("sizeLimit" in result ? { sizeLimit: result.sizeLimit } : {});

/*
  The ocr.json bytes one compile may read before it is certain the Core request would be refused.

  The request carries every region of every document (keys, numbers and text) and drops only the
  top-level `text`, which repeats the region text. So a document's share of the request is at least
  half its ocr.json, and a set whose ocr.json total exceeds twice the request bound cannot fit.
  Refusing at that point, before the rest is read and parsed, keeps a 12-document job from holding
  twelve 24 MiB bodies in one function (vercel.json sets no memory size; the platform default
  applies). The exact check is on the serialized request, in `dispatchProductCoreV2`.
*/
export const COMPILE_INPUT_MAX_OCR_BYTES = 2 * CORE_V2_MAX_REQUEST_BYTES;

/*
  One compile, with no opinion about who asked for it.

  This was the body of POST /api/collections/compile. It moved here because the durable job
  worker has to run exactly the same compile as the public route -- not a second
  implementation that agrees with it today. Masterplan 6.3 makes the durable job the owner of
  customer orchestration and leaves the route in place as a primitive; that is only true if
  both call one function, so both call this one.

  It returns an HTTP-shaped result rather than throwing, because its two callers want
  different things from a failure: the route forwards the status, and the worker reads the
  code to decide whether the job waits (the reading is not finished) or settles (the compiler
  refused).
*/
export type CollectionCompileSuccess = {
  code: "COLLECTION_CANDIDATE_READY" | "COLLECTION_REVIEW_PACKAGE_READY";
  collectionId: string;
  artifactKey: string;
  manifestDigest: string;
  writeStatus: "written" | "exists";
  artifactBytes: number;
  candidatePromotion: false;
  sourceDocuments: CollectionCandidateArtifact["sourceDocuments"];
  coreExecution: {
    status: "completed" | "review_required";
    runtime: string;
    worldStateId: string | null;
    receipt: Record<string, unknown> & { requestId: string; outputSha256: string; candidatePromotion: false };
  };
  blueprint: CollectionCandidateArtifact["blueprint"];
  directoryPlan: CollectionCandidateArtifact["directoryPlan"];
  ontology: CollectionCandidateArtifact["ontology"];
  validation: CollectionCandidateArtifact["validation"];
  reviewReasons: readonly string[];
  lifecycle: CollectionCandidateArtifact["lifecycle"];
  signedReceipt: SignedCompileReceipt;
  /** The stage of the grant that admitted the dispatch; `qualification` is not release evidence by itself. */
  customerDataGateStage: ReleaseStage;
  /** B1: present only when TAVONEL_SOURCE_DEDUP_MODE=on and a document of this compile has an exact copy the viewer may read. */
  libraryDuplicates?: readonly ExactDuplicateNote[];
};

export type CollectionCompileRun =
  | { ok: true; status: 200; payload: CollectionCompileSuccess }
  | { ok: false; status: number; code: string; payload: Record<string, unknown>; retryAfterSeconds?: number;
      /** Operator-only (Core's bounded refusal reason): deliberately not in `payload`, which the sync route returns to the caller. */
      coreReason?: CoreReasonDigest };

/**
 * One document's defect, named per file: the compile names which document could not be read
 * or bound and why, instead of refusing the whole batch with one code for every document in
 * it. The worker turns these into blockers the customer can act on; the good documents are
 * never compiled without the defective ones, and never silently dropped either.
 */
export type CompileDocumentDefect = {
  documentId: string;
  code: "OCR_BINDING_INVALID" | "OCR_REGIONS_REQUIRED" | "JSON_TOO_LARGE" | "COMPILE_INPUT_TOO_LARGE" | "NATIVE_TEXT_SOURCE_UNQUALIFIED";
  sizeLimit?: JsonSizeLimit;
};

/** Server-owned identity metadata only; it never grants source access. Not accepted from JSON. */
export type CompileObservationPrincipal = Readonly<{
  userId: string | null;
  provenance: "authenticated_request" | "durable_job";
  /** The actor's `authorization_revision` as the caller holds it (route principal or durable job row); absent when it has none. */
  authorizationRevision?: number | null;
}>;

/**
 * The compiler has not been given anything to read yet; the caller should wait, not fail.
 * A result that could not be fetched (OCR_RESULT_UNREADABLE) is the same wait: the listing
 * said it was there and the fetch failed in transit, so the reading has not finished.
 */
export function isCompileWaitingOnReading(code: string) {
  return code === "OCR_NOT_READY" || code === "SOURCE_VERSION_CHANGED" || code === "OCR_RESULT_UNREADABLE";
}

export async function readCompileAuthorization(workspaceId: string, documentIds: readonly string[]): Promise<SourceAuthorizationResult & { scope?: "direct_upload" | "connector" }> {
  if (process.env.TAVONEL_CUSTOMER_DATA_GATE_VERSION === "v2") {
    const source = await readCustomerSourceScope(workspaceId, documentIds);
    if (!source.ok) return source;
    return { ...await readCustomerSourceAuthorization(workspaceId, source.scope), scope: source.scope };
  }
  return readCustomerSourceAuthorization(workspaceId, "direct_upload");
}

/** An OCR body whose schema or key set this compile does not accept. A v1 read is known, not unknown. */
export function ocrSchemaUnbound(json: Record<string, unknown>) {
  return (json.schemaVersion !== "tavonel.ocr_result.v1" && json.schemaVersion !== "tavonel.ocr_result.v2" &&
      json.schemaVersion !== "tavonel.ocr_result.v3") ||
    json.recognitionConflicts !== undefined ||
    (json.schemaVersion === "tavonel.ocr_result.v3" && Object.keys(json).some((key) =>
      !new Set(["schemaVersion", "status", "text", "pageCount", "inputSha256", "sourceImmutableKey", "regions",
                "readerRevision", "readerBindingSha256", "recognitionConflictCount"]).has(key)));
}

export function ocrCandidate(document: DocumentListItem, json: Record<string, unknown>) {
  return {
    documentId: document.documentId,
    versionKey: document.versionKey,
    sanitizedKey: document.sanitizedKey,
    ocrJsonKey: document.ocrJsonKey,
    pageCount: json.pageCount,
    text: json.text,
    inputSha256: json.inputSha256,
    sourceImmutableKey: json.sourceImmutableKey,
    ocrSchemaVersion: json.schemaVersion,
    readerRevision: json.readerRevision,
    readerBindingSha256: json.readerBindingSha256,
    recognitionConflictCount: json.recognitionConflictCount,
    // Only a region-capturing reader (v2, v3) may supply regions. A v1 body that carries some
    // anyway is refused as OCR_REGIONS_REQUIRED below, never compiled on geometry v1 never read.
    regions: json.schemaVersion === "tavonel.ocr_result.v2" || json.schemaVersion === "tavonel.ocr_result.v3" ? json.regions : undefined,
  };
}

/** What the router shadow saw of this compile; filled as the compile goes, read only by the shadow after it. */
type RouterShadowObservation = {
  runId: string | null;
  listed: readonly DocumentListItem[] | null;
  read: { selected: readonly DocumentListItem[]; fetched: readonly Awaited<ReturnType<typeof getWorkspaceOcrJson>>[] } | null;
};

const shadowRef = (document: DocumentListItem) => ({ documentId: document.documentId, versionKey: document.versionKey,
  features: preReadFeatures(document),
  sourceBytes: document.sanitizedSize });

/** What the router shadow may know of one document: the compile's own checks, applied to it alone. */
function routerShadowDocument(document: DocumentListItem, fetched: Awaited<ReturnType<typeof getWorkspaceOcrJson>>): RouterShadowDocument {
  const ref = shadowRef(document);
  // A result that could not be fetched is a transport failure; one fetched but not JSON (or not an OCR body) is unbound.
  if (!fetched.ok && "code" in fetched && (fetched.code === "GET_FAILED" || fetched.code === "NOT_FOUND")) {
    return { ...ref, failure: "OCR_RESULT_UNREADABLE" };
  }
  const body = fetched.ok ? fetched.json : null;
  if (body === null || typeof body !== "object" || ocrSchemaUnbound(body as Record<string, unknown>)) {
    return { ...ref, failure: "OCR_BINDING_INVALID" };
  }
  const candidate = ocrCandidate(document, body as Record<string, unknown>);
  if (documentsWithoutRegions([candidate]).length > 0) return { ...ref, failure: OCR_REGIONS_REQUIRED };
  const input = validateCollectionOcrInput(candidate);
  return input ? { ...ref, input } : { ...ref, failure: "OCR_BINDING_INVALID" };
}

/**
 * Every document whose reading this compile knows: the ones it read, then the ones the reader never answered
 * for (a review receipt instead of a result, or a job blocker). A document still being read has no row.
 */
function routerShadowDocuments(documentIds: readonly string[], readingBlocked: readonly CompileBlocker[],
  shadow: RouterShadowObservation): RouterShadowDocument[] {
  const listed = shadow.listed;
  if (!listed) return [];
  const rows = new Map<string, RouterShadowDocument>();
  shadow.read?.selected.forEach((document, index) => rows.set(document.documentId, routerShadowDocument(document, shadow.read!.fetched[index]!)));
  const unanswered = [
    ...documentIds.map((documentId) => ({ documentId, reason: "" })),
    ...readingBlocked,
  ];
  for (const { documentId, reason } of unanswered) {
    const document = listed.find((item) => item.documentId === documentId);
    if (!document || rows.has(documentId)) continue;
    if (document.processingState === "operator_review" || reason === "READING_NEEDS_OPERATOR_REVIEW") {
      rows.set(documentId, { ...shadowRef(document), failure: "OCR_REVIEW_RECEIPT" });
    } else if (reason === "READING_DID_NOT_FINISH") {
      rows.set(documentId, { ...shadowRef(document), failure: "OCR_READ_TIMEOUT" });
    }
  }
  return [...rows.values()];
}

export async function runCollectionCompile(
  workspaceId: string,
  documentIds: readonly string[],
  logicalCollectionKey?: string,
  compileJobId?: string,
  observationPrincipal?: CompileObservationPrincipal,
  /** The invocation's wall clock, when a scheduler tick owns it: Core is given what is left of it minus the settlement reserve. */
  deadlineAt?: number,
  /** The job's documents the reader never answered for (router shadow only; the compile does not read it). */
  readingBlocked: readonly CompileBlocker[] = [],
): Promise<CollectionCompileRun> {
  /*
    The router shadow (ADR-012 section 5, trace v2) records once the compile has its answer, so each
    row carries the run's outcome. It never rejects, the answer is never read from it, and Core never
    waits on it; the answer waits for the write at most its 2 s store timeout (cohort only). Off (the
    default) it resolves at once with no computation and no store call.
  */
  const shadow: RouterShadowObservation = { runId: null, listed: null, read: null };
  let result: CollectionCompileRun | undefined;
  try {
    result = await compileOnce(workspaceId, documentIds, logicalCollectionKey, compileJobId, observationPrincipal, deadlineAt, shadow);
    return result;
  } finally {
    await recordRouterShadowTrace(workspaceId, routerShadowRun(compileJobId ?? null, shadow.runId ?? ""),
      () => ({ documents: routerShadowDocuments(documentIds, readingBlocked, shadow), outcome: routerShadowRunOutcome(result) }));
  }
}

/*
  The native text inputs of one compile (ADR-native-text-source-anchors): each source is read, held
  to its own rules and cut into regions that quote their anchors. A defective one is named, as a
  defective OCR body is. The Core request bound is on the serialized request; the budget here only
  stops a selection that cannot fit from being read to the end.
*/
async function readNativeTextInputs(
  signer: NonNullable<ReturnType<typeof readR2SignerEnv>>,
  workspaceId: string,
  documents: readonly DocumentListItem[],
): Promise<
  | { ok: true; inputs: NativeTextCollectionInput[]; defects: CompileDocumentDefect[]; bytes: number }
  | { ok: false; run: CollectionCompileRun }
> {
  const inputs: NativeTextCollectionInput[] = [];
  const defects: CompileDocumentDefect[] = [];
  let bytes = 0;
  for (const { documentId, versionKey, nativeText } of documents) {
    const textKey = nativeText!.key;
    const read = await getWorkspaceSanitizedText(signer, workspaceId, textKey);
    if (!read.ok && read.code === "SOURCE_READ_FAILED") {
      return { ok: false, run: { ok: false, status: 503, code: read.code, payload: { documentIds: [documentId] }, retryAfterSeconds: 5 } };
    }
    const prepared = read.ok
      ? await prepareNativeTextCompileInput({ documentId, versionKey, format: read.format, bytes: read.bytes })
      : null;
    if (!read.ok || !prepared?.ok) {
      defects.push({ documentId, code: "NATIVE_TEXT_SOURCE_UNQUALIFIED" });
      continue;
    }
    bytes += read.bytes.byteLength;
    if (bytes > COMPILE_INPUT_MAX_OCR_BYTES) {
      const sizeLimit = { object: "compile-input" as const, bytes, bound: COMPILE_INPUT_MAX_OCR_BYTES, documentId };
      defects.push({ documentId, code: "COMPILE_INPUT_TOO_LARGE", sizeLimit });
      return { ok: false, run: { ok: false, status: 422, code: "COMPILE_DOCUMENT_DEFECTS", payload: { defects } } };
    }
    const segmented = indexNativeText(prepared.input).segment();
    if (!segmented.ok || !buildNativeTextCoreDocument(prepared.input, { textObjectKey: textKey }, segmented.regions).ok) {
      defects.push({ documentId, code: "NATIVE_TEXT_SOURCE_UNQUALIFIED" });
      continue;
    }
    inputs.push({ ...prepared.input, sourceKind: "native_text", textKey, regions: segmented.regions });
  }
  return { ok: true, inputs, defects, bytes };
}

async function compileOnce(
  workspaceId: string,
  documentIds: readonly string[],
  logicalCollectionKey: string | undefined,
  compileJobId: string | undefined,
  observationPrincipal: CompileObservationPrincipal | undefined,
  deadlineAt: number | undefined,
  shadow: RouterShadowObservation,
): Promise<CollectionCompileRun> {
  const startedAt = Date.now();
  // An invocation identity, distinct from a durable job (which can have several attempts).
  // Copy and hash the server caller's principal now; no customer text or raw identity is logged.
  const observationRunId = randomUUID();
  shadow.runId = observationRunId;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const observationJobId = /^cjob-[a-f0-9]{32}$/.test(compileJobId ?? "") ? compileJobId! : null;
  const principalProvenance = observationPrincipal?.provenance;
  const principalBound = uuid.test(observationPrincipal?.userId ?? "")
    && (principalProvenance === "authenticated_request"
      || (principalProvenance === "durable_job" && observationJobId !== null));
  const principalRefSha256 = principalBound
    ? `sha256:${createHash("sha256").update(observationPrincipal!.userId!).digest("hex")}` : null;
  const globalCollection = logicalCollectionKey?.startsWith(GLOBAL_COLLECTION_KEY_PREFIX) === true;
  if (globalCollection && documentIds.length > CORPUS_MAX_DOCUMENTS) {
    return { ok: false, status: 413, code: "GLOBAL_COLLECTION_RESOURCE_LIMIT", payload: {} };
  }
  if (globalCollection && !globalCollectionCompileEnabled()) {
    return { ok: false, status: 503, code: "GLOBAL_COLLECTION_COMPILE_DISABLED", payload: {} };
  }
  // A candidate is registered under its document ids before it is stored, and source deletion
  // can only name a UUID. An id it could never name is refused here, before anything is paid for.
  if (documentIds.length === 0 || new Set(documentIds).size !== documentIds.length || !documentIds.every((id) => CANONICAL_DOCUMENT_ID.test(id))) {
    return { ok: false, status: 400, code: "DOCUMENT_SET_UNQUALIFIED", payload: {} };
  }
  if (compileJobAuthorityEnabled()) {
    if (!compileJobId) return { ok: false, status: 403, code: "COMPILE_JOB_AUTHORITY_DENIED", payload: {} };
    const beforeRead = await authorizeCompileJobSourceAccess({ jobId: compileJobId, workspaceKey: workspaceId,
      documentIds, phase: "before_source_read" });
    if (!beforeRead.ok) return { ok: false, status: beforeRead.code === "COMPILE_JOB_AUTHORITY_DENIED" ? 403 : 503,
      code: beforeRead.code, payload: {} };
  } else {
    const source = await classifyCompileJobSources({ workspaceKey: workspaceId, documentIds });
    if (!source.ok) return { ok: false, status: 503, code: source.code, payload: {} };
    if (source.scope === "connector") return { ok: false, status: 403, code: "CONNECTOR_SOURCE_AUTHORITY_DISABLED", payload: {} };
  }
  if (logicalCollectionKey !== undefined && (!logicalCollectionKey.trim() || logicalCollectionKey.length > 256)) {
    return { ok: false, status: 400, code: "COLLECTION_IDENTITY_INVALID", payload: {} };
  }
  const signer = readR2SignerEnv();
  if (!signer) return { ok: false, status: 503, code: "SIGNER_NOT_CONFIGURED", payload: {} };

  const coreV2 = readProductCoreV2Env();
  const coreV1 = coreV2 ? null : readCoreRuntimeEnv();
  if (!coreV2 && !coreV1) return { ok: false, status: 503, code: "CORE_NOT_CONFIGURED", payload: {} };

  // Every object reached through this workspace path is customer data. The public activation flag
  // controls whether intake is advertised; it is never an authorization substitute. Require the
  // exact durable workspace receipt before reading R2, including for already queued jobs.
  if (!coreV2) {
    return { ok: false, status: 503, code: "CUSTOMER_DATA_CORE_V2_REQUIRED", payload: {} };
  }
  // Gate precondition 8: a compile whose receipt could not be signed is not run at all, rather
  // than run, paid for, and then left without a receipt.
  if (!readCompileReceiptSigner()) {
    return { ok: false, status: 503, code: "COMPILE_RECEIPT_SIGNER_NOT_CONFIGURED", payload: {} };
  }
  const gate = await readCompileAuthorization(workspaceId, documentIds);
  if (!gate.ok) return { ok: false, status: 503, code: gate.code, payload: {} };
  let customerDataGate: Extract<CustomerDataAuthorization, { allowed: true }> = gate.decision;

  const listed = await listImmutableWorkspaceObjects(signer, workspaceId);
  if (!listed.ok) return { ok: false, status: 503, code: listed.code, payload: {} };

  const grouped = groupImmutableDocuments(workspaceId, listed.objects);
  const current = selectCurrentDocumentVersions(grouped);
  if (current.ambiguousDocumentIds.some((id) => documentIds.includes(id))) {
    return { ok: false, status: 409, code: "SOURCE_VERSION_AMBIGUOUS",
      payload: { documentIds: current.ambiguousDocumentIds.filter((id) => documentIds.includes(id)) } };
  }
  const documents = current.documents;
  shadow.listed = documents;
  // Native texts exist for a compile only with the gate on; off, neither the global refusal below nor
  // the text read can happen. A text never waits for OCR: no result is ever written for it.
  const nativeTexts = NATIVE_TEXT_INPUTS_LIVE
    ? documentIds.flatMap((id) => documents.filter((item) => item.documentId === id && item.nativeText))
    : [];
  const nativeIds = new Set(nativeTexts.map((item) => item.documentId));
  if (nativeTexts.length > 0 && globalCollection) {
    // The global collection's budgets and release binding are qualified on OCR input only.
    return { ok: false, status: 409, code: "NATIVE_TEXT_COMPILE_UNSUPPORTED", payload: { documentIds: [...nativeIds] } };
  }
  const selected = documentIds.filter((id) => !nativeIds.has(id))
    .map((id) => documents.find((item) => item.documentId === id && item.hasOcrJson));
  if (selected.some((item) => !item?.sanitizedKey || !item.ocrJsonKey)) {
    return { ok: false, status: 409, code: "OCR_NOT_READY", payload: {}, retryAfterSeconds: 5 };
  }
  let native: { inputs: NativeTextCollectionInput[]; defects: CompileDocumentDefect[]; bytes: number } =
    { inputs: [], defects: [], bytes: 0 };
  if (nativeTexts.length > 0) {
    if (compileJobAuthorityEnabled()) {
      const beforeText = await authorizeCompileJobSourceAccess({ jobId: compileJobId!, workspaceKey: workspaceId,
        documentIds, phase: "before_source_read" });
      if (!beforeText.ok) return { ok: false, status: beforeText.code === "COMPILE_JOB_AUTHORITY_DENIED" ? 403 : 503,
        code: beforeText.code, payload: {} };
    }
    const read = await readNativeTextInputs(signer, workspaceId, nativeTexts);
    if (!read.ok) return read.run;
    native = read;
  }

  const fetched: Awaited<ReturnType<typeof getWorkspaceOcrJson>>[] = [];
  // Recheck immediately before reading source content. The earlier worker check only permits
  // metadata listing and cannot authorize this later protected read by itself.
  if (compileJobAuthorityEnabled()) {
    const beforeOcr = await authorizeCompileJobSourceAccess({ jobId: compileJobId!, workspaceKey: workspaceId,
      documentIds, phase: "before_source_read" });
    if (!beforeOcr.ok) return { ok: false, status: beforeOcr.code === "COMPILE_JOB_AUTHORITY_DENIED" ? 403 : 503,
      code: beforeOcr.code, payload: {} };
  }
  let fetchedBytes = native.bytes;
  let fetchedRegions = 0;
  // Per-document defects found while reading and validating this batch. A defect names one
  // document; the batch is refused with them only after the whole set has been judged.
  const defects: CompileDocumentDefect[] = [...native.defects];
  const fanout = globalCollection ? 1 : 4;
  const budget = globalCollection ? GLOBAL_COLLECTION_MAX_BYTES : COMPILE_INPUT_MAX_OCR_BYTES;
  // Every read is bounded by what is left of this compile's budget; global reads are sequential.
  for (let offset = 0; offset < selected.length; offset += fanout) {
    const readBound = Math.min(MAX_DERIVED_JSON_BYTES, budget - fetchedBytes);
    const batch = await Promise.all(selected.slice(offset, offset + fanout).map((item) =>
      getWorkspaceOcrJson(signer, workspaceId, item!.ocrJsonKey!, new Date(), readBound)));
    fetched.push(...batch);
    fetchedBytes += batch.reduce((sum, result) => sum + (result.ok ? (result.byteLength ?? Buffer.byteLength(JSON.stringify(result.json), "utf8")) : 0), 0);
    if (globalCollection) {
      fetchedRegions += batch.reduce((sum, result) => sum + (result.ok && result.json && typeof result.json === "object" && Array.isArray((result.json as { regions?: unknown }).regions) ? ((result.json as { regions: unknown[] }).regions.length) : 0), 0);
    }
    /*
      A size refusal names the document, and says which bound it crossed: the ocr.json bound itself (the object is larger
      than the worker could have stored) or this compile's budget (the object is fine, the set
      is not). An ocr.json over a bound is a size refusal, never OCR_BINDING_INVALID.

      A size refusal is a defect of one document, not of the batch -- except for a global
      collection, whose budget is the collection's own and whose refusal stays batch-level.
      The object-bound refusal names a document that can never be read, so the read goes on
      with the rest of the set and the defect is reported with the rest below. The
      budget-bound refusal names the document the set ran out on and stops the read here:
      the rest of the set was never read, so it cannot be judged yet, and the defects found
      so far are returned at once; the next turn re-reads the rest once the named document
      is removed. Either way the customer is told which document, and the good documents
      are neither compiled without it nor silently dropped.
    */
    const refusedAt = batch.findIndex((result) => "sizeLimit" in result);
    if (refusedAt >= 0) {
      const { sizeLimit } = batch[refusedAt] as { sizeLimit: JsonSizeLimit };
      const documentId = selected[offset + refusedAt]!.documentId;
      const objectBound = sizeLimit.bound === MAX_DERIVED_JSON_BYTES;
      const detail = objectBound
        ? { ...sizeLimit, documentId }
        : { object: "compile-input" as const, bytes: sizeLimit.bytes === null ? null : fetchedBytes + sizeLimit.bytes,
            bound: budget, documentId };
      if (globalCollection) {
        return { ok: false, status: 413, code: "GLOBAL_COLLECTION_RESOURCE_LIMIT", payload: { sizeLimit: detail } };
      }
      defects.push({ documentId, code: objectBound ? "JSON_TOO_LARGE" : "COMPILE_INPUT_TOO_LARGE", sizeLimit: detail });
      if (!objectBound) {
        return { ok: false, status: 422, code: "COMPILE_DOCUMENT_DEFECTS", payload: { defects } };
      }
    }
    if (globalCollection && (fetchedBytes > GLOBAL_COLLECTION_MAX_BYTES || fetchedRegions > GLOBAL_COLLECTION_MAX_REGIONS)) {
      return { ok: false, status: 413, code: "GLOBAL_COLLECTION_RESOURCE_LIMIT", payload: {} };
    }
  }
  // An OCR result that could not be read at all is a binding failure, not a missing-region one.
  // A fetch that failed in transit is neither: the reading has not finished, so the caller
  // waits and retries, exactly as for a document whose OCR JSON is not ready yet. A result
  // that could not be parsed, or was never JSON, is defective and named below. An environment
  // refusal (the wrong bucket, a key outside the OCR prefix) is not a document's defect at
  // all: it fails the batch as before, so a misconfigured deploy is paged instead of parked.
  const bodies = fetched.map((result) => (result.ok ? result.json : null));
  shadow.read = { selected: selected as DocumentListItem[], fetched };
  const defectById = new Map(defects.map((defect) => [defect.documentId, defect]));
  const addDefect = (defect: CompileDocumentDefect) => {
    if (!defectById.has(defect.documentId)) {
      defectById.set(defect.documentId, defect);
      defects.push(defect);
    }
  };
  const unreadable = selected.filter((item, index) => {
    const result = fetched[index]!;
    return !result.ok && (result.code === "GET_FAILED" || result.code === "NOT_FOUND");
  });
  if (unreadable.length > 0) {
    return { ok: false, status: 409, code: "OCR_RESULT_UNREADABLE",
      payload: { documentIds: unreadable.map((item) => item!.documentId) }, retryAfterSeconds: 5 };
  }
  if (fetched.some((result) => !result.ok && (result.code === "BUCKET_NOT_FOUNDATION" || result.code === "OCR_JSON_PREFIX_REQUIRED"))) {
    return { ok: false, status: 422, code: "OCR_BINDING_INVALID", payload: {} };
  }
  selected.forEach((item, index) => {
    const body = bodies[index];
    if (body === null || typeof body !== "object") addDefect({ documentId: item!.documentId, code: "OCR_BINDING_INVALID" });
  });
  // The v3 conflict contract is region-scoped. Never silently discard an
  // unrecognized sidecar or let an unknown OCR version fall back to v2.
  // A v1 read is known, not unknown: it reaches OCR_REGIONS_REQUIRED below and is never dispatched.
  selected.forEach((item, index) => {
    const body = bodies[index];
    if (body !== null && typeof body === "object" && ocrSchemaUnbound(body as Record<string, unknown>)) {
      addDefect({ documentId: item!.documentId, code: "OCR_BINDING_INVALID" });
    }
  });
  // A defective body has no regions to read and no input to validate; the empty object keeps
  // the candidate aligned by index while the defect above carries the reason.
  const candidates = bodies.map((body, index) => ocrCandidate(selected[index]!,
    (body !== null && typeof body === "object" ? body : {}) as Record<string, unknown>));

  /*
    A document read before region capture is refused, and told apart from a malformed one.

    Both used to end in OCR_BINDING_INVALID or, worse, in a compile: the v2 wire filled the
    Core's mandatory `regions` with an invented page-1 region covering the whole document, so a
    legacy-OCR source compiled into a World whose every citation pointed at the cover page. The
    two failures need different words because they need different actions -- a malformed OCR
    result is ours to fix, and this one is "re-read the source, the reader that produced this
    did not record where anything was". The document ids travel with the code so the caller can
    say which sources, rather than which corpus.
  */
  for (const documentId of documentsWithoutRegions(candidates)) {
    addDefect({ documentId, code: "OCR_REGIONS_REQUIRED" });
  }

  const inputs = candidates.map((candidate) => validateCollectionOcrInput(candidate));
  inputs.forEach((item, index) => {
    if (item === null) addDefect({ documentId: selected[index]!.documentId, code: "OCR_BINDING_INVALID" });
  });
  if (defects.length > 0) {
    return { ok: false, status: 422, code: "COMPILE_DOCUMENT_DEFECTS", payload: { defects } };
  }

  const verifiedInputs = inputs.filter((item) => item !== null);
  // A v3-qualified reader must never be silently replayed as a v2 OCR winner.
  // The capability is operator-controlled and defaults off for existing v2 sources.
  if (process.env.FOUNDATION_OCR_CONFLICT_V3_REQUIRED === "true" &&
      verifiedInputs.some((input) => input.ocrSchemaVersion !== "tavonel.ocr_result.v3")) {
    return { ok: false, status: 422, code: "OCR_V3_READER_REQUIRED", payload: {} };
  }
  // An unqualified v3 document cannot be dispatched to either Core release.
  if (verifiedInputs.some((input) => input.ocrSchemaVersion === "tavonel.ocr_result.v3") &&
      process.env.TAVONEL_OCR_CONFLICT_V3_CORE_READY !== "1") {
    return { ok: false, status: 503, code: "OCR_CONFLICT_CORE_CONTRACT_UNAVAILABLE", payload: {} };
  }
  if (verifiedInputs.some((input) => input.regions?.some((region) => region.recognitionConflict)) &&
      process.env.TAVONEL_OCR_CONFLICT_V3_CORE_READY !== "1") {
    // Fail before paid dispatch until this exact strict Core contract is deployed.
    return { ok: false, status: 503, code: "OCR_CONFLICT_CORE_CONTRACT_UNAVAILABLE", payload: {} };
  }
  if (gate.scope === "connector") {
    const bindings = await readConnectorCompileIdentities(workspaceId, documentIds);
    if (!bindings.ok) return { ok: false, status: 409, code: bindings.code, payload: {} };
    for (const input of [...verifiedInputs, ...native.inputs]) input.logicalSourceId = bindings.identities.get(input.documentId)!;
  }
  // What Core is sent and what the World is projected from: read PDFs first, then native texts.
  const compileInputs: ProductCoreCompileInput[] = [...verifiedInputs, ...native.inputs];
  if (globalCollection && !judgeGlobalCollectionInput(verifiedInputs)) {
    return { ok: false, status: 413, code: "GLOBAL_COLLECTION_RESOURCE_LIMIT", payload: {} };
  }

  // B1 intake annotation. Off by default; in no mode does it change what is dispatched or stored.
  // `on` names only documents this principal may read; with no bound principal it names none.
  const duplicateNotes = await detectExactDuplicatesAtIntake(workspaceId, verifiedInputs, process.env,
    principalBound ? observationPrincipal!.userId! : null);
  // B2 shadow proposals (near duplicate, document type, topics). Off by default; in no mode does it
  // change what is dispatched, stored or returned, and it never throws.
  await organizeLibraryAtIntake(workspaceId, verifiedInputs, process.env);

  const expectedVersions = [...selected, ...nativeTexts]
    .map((item) => ({ documentId: item!.documentId, versionKey: item!.versionKey }));
  const revalidate = async (phase: "before_core" | "after_core"): Promise<CollectionCompileRun | null> => {
    if (compileJobAuthorityEnabled()) {
      const jobAuthority = await authorizeCompileJobSourceAccess({ jobId: compileJobId!, workspaceKey: workspaceId,
        documentIds, phase });
      if (!jobAuthority.ok) return { ok: false, status: jobAuthority.code === "COMPILE_JOB_AUTHORITY_DENIED" ? 403 : 503,
        code: jobAuthority.code, payload: {} };
    }
    // A newer revision of a selected logical source bound while this compile was in flight
    // makes the result stale in the same way a changed byte version does.
    if (gate.scope === "connector") {
      const rebound = await readConnectorCompileIdentities(workspaceId, documentIds);
      if (!rebound.ok) return { ok: false, status: 409, code: rebound.code, payload: {} };
    }
    const relisted = await listImmutableWorkspaceObjects(signer, workspaceId);
    if (!relisted.ok) return { ok: false, status: 503, code: relisted.code, payload: {} };
    const checked = checkCurrentSourceVersions(workspaceId, relisted.objects, expectedVersions);
    if (checked.ok) return null;
    return {
      ok: false,
      status: 409,
      code: checked.code,
      payload: { documentIds: checked.documentIds },
      ...(checked.code === "SOURCE_VERSION_CHANGED" ? { retryAfterSeconds: 5 } : {}),
    };
  };

  // Check immediately before the paid Core dispatch, then again after it returns. The first
  // avoids known stale work; the second prevents a source update during Core execution from
  // becoming a persisted candidate.
  const preDispatchVersionFailure = await revalidate("before_core");
  if (preDispatchVersionFailure) return preDispatchVersionFailure;

  /*
    TM01. The prior active World, when this compile is a revision of one and the flag is on.

    `operationClass` was the literal `"initial_compile"` on every call and `previousActiveWorld`
    was never populated, so the selective-recompile machinery that exists on both sides of the
    wire -- `plan_recompilation` and `verify_equivalence` in `akc_cir`, branched on in
    `compiler.py` -- was never once executed in production, and `receipt.equivalence` was always
    `not_run`. This fills in the data the Core needs to take that branch.

    Three things it does not do, said here because each would be worse than not shipping:
    it does not compile as if it were the first time when the prior World cannot be read (that
    would report every unit as new and call it a diff), it does not send a units-less snapshot
    (same defect, with a receipt attached), and it is off unless an operator turns it on --
    nothing here verifies that the deployed Core accepts `incremental_recompile`.

    The lookup is exact and revision-independent: the logical selection identity excludes
    versionKey. A source revision therefore finds the actual active parent, while unrelated
    collections are never joined by content similarity. Historical version-key identities
    require an explicit migration mapping; this path does not guess their lineage.
  */
  let previousActiveWorld: ProductCoreV2CompileRequest["previousActiveWorld"] | null = null;
  if (coreV2 && revisionCompileEnabled()) {
    const active = await getFoundationActiveWorld(
      workspaceId,
      productCoreV2CollectionId(workspaceId, compileInputs, logicalCollectionKey),
    );
    if (!active.ok && active.code !== "ACTIVE_WORLD_NOT_FOUND") {
      return { ok: false, status: 503, code: active.code, payload: {} };
    }
    if (!active.ok && logicalCollectionKey === undefined) {
      // An exact old binding is evidence of a legacy collection, not permission to migrate
      // its history. Refuse instead of silently presenting the same work as a new collection.
      const legacy = await getFoundationActiveWorld(workspaceId, legacyProductCoreV2CollectionId(workspaceId, compileInputs));
      if (legacy.ok) return {
        ok: false, status: 409, code: "COLLECTION_IDENTITY_MIGRATION_REQUIRED",
        payload: { legacyCollectionId: legacy.world.collectionId },
      };
      if (legacy.code !== "ACTIVE_WORLD_NOT_FOUND") return { ok: false, status: 503, code: legacy.code, payload: {} };
    }
    if (active.ok) {
      const stored = await getWorkspaceCollectionCandidate(signer, workspaceId, active.world.candidateObjectKey);
      if (!stored.ok) return { ok: false, status: 503, code: stored.code, payload: sizeLimitPayload(stored) };
      previousActiveWorld = readRevisionCompileSnapshot(stored.json, active.world);
      if (!previousActiveWorld) {
        return {
          ok: false,
          status: 409,
          code: "REVISION_COMPILE_PRIOR_WORLD_UNREADABLE",
          payload: { manifestDigest: active.world.manifestDigest },
        };
      }
    }
  }

  const currentGate = await readCompileAuthorization(workspaceId, documentIds);
  if (!currentGate.ok) {
    return { ok: false, status: 503, code: currentGate.code, payload: {} };
  }
  customerDataGate = currentGate.decision;
  // Bounded by the tick as well (REVIEW-PR192-R1 MINOR-10): a Core call that ran to its own 52 s
  // limit after a late claim would leave no time to settle, and a dead lease retried every 5 min.
  const tickRemainingMs = deadlineAt === undefined ? CORE_MAX_LATENCY_MS : deadlineAt - Date.now() - WORKER_SETTLEMENT_RESERVE_MS;
  const remainingMs = Math.min(globalCollection ? CORE_MAX_LATENCY_MS - (Date.now() - startedAt) : CORE_MAX_LATENCY_MS,
    tickRemainingMs);
  if (remainingMs < 1000) return { ok: false, status: 503, code: "GLOBAL_COLLECTION_TIME_BUDGET_EXHAUSTED", payload: {} };
  // `let` so the parsed Core result -- about half of it never projected -- is released before the
  // stored artifact is serialized (see core-runtime-v2.ts, the same 2026-11-10 measurement).
  let compiled: Awaited<ReturnType<typeof dispatchProductCoreV2>> | null = await dispatchProductCoreV2(
    coreV2,
    workspaceId,
    compileInputs,
    new Date(),
    previousActiveWorld,
    customerDataGate,
    currentGate.scope,
    logicalCollectionKey,
    remainingMs,
  );
  if (!compiled.ok) {
    // CORE_OUTPUT_TOO_LARGE is deterministic -- a retry gets the same answer -- so 422, as Core says, not a retryable 503.
    const status = compiled.code === "COMPILE_INPUT_TOO_LARGE" ? 413 : compiled.code === "CORE_OUTPUT_TOO_LARGE" ? 422 : 503;
    return { ok: false, status, code: compiled.code,
      payload: sizeLimitPayload(compiled), ...(compiled.coreReason ? { coreReason: compiled.coreReason } : {}) };
  }
  if (globalCollection && compiled.result.receipt.coreReleaseDigest !== process.env.TAVONEL_GLOBAL_COLLECTION_CORE_RELEASE_SHA256) {
    return { ok: false, status: 502, code: "GLOBAL_COLLECTION_CORE_RELEASE_MISMATCH", payload: {} };
  }
  if (compiled.result.status === "rejected") {
    return {
      ok: false,
      status: 422,
      code: "CORE_V2_REJECTED",
      payload: {
        candidateWorldStateId: compiled.result.candidate.worldStateId,
        reviewReasons: compiled.result.candidate.reviewReasons,
        candidatePromotion: false,
      },
    };
  }
  const projected = projectProductCoreV2Candidate(compiled.result, compileInputs, revisionCompileEnabled(), workspaceId);
  if (!projected) return { ok: false, status: 502, code: "CORE_V2_PROJECTION_INVALID", payload: {} };
  const artifact: CollectionCandidateArtifact = projected;
  const coreExecution: CollectionCompileSuccess["coreExecution"] = {
    status: compiled.result.status,
    runtime: compiled.result.runtime,
    worldStateId: compiled.result.candidate.worldStateId,
    receipt: compiled.result.receipt,
  };
  const { coreReleaseDigest } = compiled.result.receipt;
  compiled = null;

  const postDispatchVersionFailure = await revalidate("after_core");
  if (postDispatchVersionFailure) return postDispatchVersionFailure;
  // A revoked or expired approval cannot publish the result of a job already in flight.
  const persistenceGate = await readCompileAuthorization(workspaceId, documentIds);
  if (!persistenceGate.ok) return { ok: false, status: 503, code: persistenceGate.code, payload: {} };
  if (compileJobAuthorityEnabled()) {
    const beforePersist = await authorizeCompileJobSourceAccess({ jobId: compileJobId!, workspaceKey: workspaceId,
      documentIds, phase: "before_persist" });
    if (!beforePersist.ok) return { ok: false, status: beforePersist.code === "COMPILE_JOB_AUTHORITY_DENIED" ? 403 : 503,
      code: beforePersist.code, payload: {} };
  }

  const key = collectionCandidateKey(workspaceId, artifact.collectionId, artifact.manifestDigest.replace("sha256:", ""));
  if (!key) return { ok: false, status: 500, code: "COLLECTION_KEY_INVALID", payload: {} };

  /*
    Gate preconditions 8 and 12. The receipt is signed, and its audit row is written, before the
    candidate becomes durable: a candidate without an audit record never exists. A retry of the
    same receipt lands on the same deterministic event id; a later compile signs a new receipt
    and so gets a row of its own.
  */
  const compiledAt = new Date();
  const receiptSigner = readCompileReceiptSigner(process.env, compiledAt);
  if (!receiptSigner) return { ok: false, status: 503, code: "COMPILE_RECEIPT_SIGNER_NOT_CONFIGURED", payload: {} };
  const receiptScope = await classifyCompileJobSources({ workspaceKey: workspaceId, documentIds });
  if (!receiptScope.ok) return { ok: false, status: 503, code: receiptScope.code, payload: {} };
  const signed = signCompileReceipt(receiptSigner, {
    tenantId: workspaceId,
    workspaceId,
    collectionId: artifact.collectionId,
    manifestDigest: artifact.manifestDigest,
    lifecycle: artifact.lifecycle,
    coreRuntime: coreExecution.runtime,
    worldStateId: coreExecution.worldStateId,
    coreRequestId: coreExecution.receipt.requestId,
    coreOutputSha256: coreExecution.receipt.outputSha256,
    customerDataGateReceiptSha256: customerDataGate.receiptSha256,
    sourceDocuments: expectedVersions,
    sourceScope: receiptScope.scope,
    // Only what the caller's own principal carried; null when it carried none, never invented.
    authorizationEpoch: principalBound && Number.isSafeInteger(observationPrincipal?.authorizationRevision) && observationPrincipal!.authorizationRevision! > 0
      ? observationPrincipal!.authorizationRevision! : null,
    coreResponseSchema: PRODUCT_CORE_RESPONSE_SCHEMA,
    coreReleaseDigest,
    compiledAt: compiledAt.toISOString(),
  });
  if (!signed) return { ok: false, status: 502, code: "COMPILE_RECEIPT_INVALID", payload: {} };

  /*
    Bytes before records. Signing is local; the audit row and the provenance lease below are
    durable claims about an object, so the one refusal that is certain in advance -- the size
    bound -- is taken here, before either exists. cjob-157f2f23 registered provenance #8/#9 and two
    `succeeded` receipt audits for a 134,576,916 B candidate that was never written.
    The PUT itself still follows provenance (deletion must find any object that can exist); a PUT
    that fails in transport after this point leaves an expiring lease and no object.
  */
  const storedArtifact = { ...artifact, coreExecution, signedReceipt: signed.receipt };
  const serialized = serializeCollectionCandidate(storedArtifact);
  if (!serialized.ok) return { ok: false, status: 503, code: serialized.code, payload: sizeLimitPayload(serialized) };

  const audited = await appendServiceAuditEvent({
    workspaceKey: workspaceId,
    action: "compile.receipt_signed",
    targetType: "compile_receipt",
    targetId: signed.receipt.signature.signedPayloadSha256,
    outcome: "succeeded",
    // The signed payload binds the admitting grant's digest, whose schema already names its stage;
    // the audit row states it plainly so a qualification compile is never read as a release compile.
    details: { ...compileReceiptAuditDetails(signed.receipt, signed.payload),
      customerDataGateStage: authorizationStage(customerDataGate),
      // This existing audit write occurs only after OCR bindings and the Core response were
      // validated. It is a partial observation of this invocation, not a whole-run monitor.
      // A Core response covers the collection: it does not prove per-file model processing.
      sourceProcessingObservations: {
        schemaVersion: "tavonel.compile_source_observations.v1",
        runId: observationRunId,
        compileJobId: observationJobId,
        principalRefSha256,
        principalBinding: principalBound ? principalProvenance : "unknown",
        principalIsSourceAccessGrant: false,
        coverage: {
          status: "incomplete",
          observedBoundaries: [
            ...(verifiedInputs.length > 0 ? ["ocr_input_read_and_validated"] : []),
            ...(native.inputs.length > 0 ? ["native_text_input_read_and_validated"] : []),
            "core_collection_response_validated",
          ],
          unobservedBoundaries: ["cdr", "raw_source_read", "external_transport", "per_file_core_processing", "settlement", "negative_effects"],
        },
        sources: compileInputs.map((input) => ({
          documentId: input.documentId,
          fileKey: null,
          fileKeyBinding: "unknown",
          sourceIdentityKind: input.logicalSourceId ? "connector_logical_identity_sha256" : "direct_upload_document",
          sourceIdentity: input.logicalSourceId
            ? `sha256:${createHash("sha256").update(input.logicalSourceId).digest("hex")}` : input.documentId,
          versionKey: input.versionKey,
          sanitizedInputSha256: input.inputSha256,
          ...(isNativeTextInput(input)
            ? { ocrInputRead: "not_applicable", textInputRead: "observed_and_validated" }
            : { ocrInputRead: "observed_and_validated" }),
          coreResult: "collection_response_observed",
          perFileProcessing: "unknown",
          charge: "unknown",
        })),
      } },
  });
  if (!audited.ok) return { ok: false, status: 503, code: audited.code, payload: {} };

  /*
    Provenance before bytes (20260930013000): the registry names these documents for this key
    before the object can exist, so a later deletion of any of them finds and purges it. The
    registration is also a bounded write lease -- the PUT starts only inside it, never after.
  */
  const registered = await registerCollectionArtifact({
    workspaceKey: workspaceId,
    collectionId: artifact.collectionId,
    manifestDigest: artifact.manifestDigest,
    documentIds,
  });
  if (!registered.ok) {
    return { ok: false, status: registered.refused ? 409 : 503, code: registered.code, payload: {} };
  }

  if (!mayPublish(registered)) {
    return { ok: false, status: 503, code: "COLLECTION_ARTIFACT_PUBLICATION_LEASE_EXPIRED", payload: {} };
  }
  if (compileJobAuthorityEnabled()) {
    const finalAuthority = await authorizeCompileJobSourceAccess({ jobId: compileJobId!, workspaceKey: workspaceId,
      documentIds, phase: "before_persist" });
    if (!finalAuthority.ok) return { ok: false, status: finalAuthority.code === "COMPILE_JOB_AUTHORITY_DENIED" ? 403 : 503,
      code: finalAuthority.code, payload: {} };
  }
  const stored = await putSerializedCollectionCandidate(signer, workspaceId, key, serialized.body);
  if (!stored.ok) return { ok: false, status: 503, code: stored.code, payload: sizeLimitPayload(stored) };

  return {
    ok: true,
    status: 200,
    payload: {
      code: artifact.lifecycle === "review_required" ? "COLLECTION_REVIEW_PACKAGE_READY" : "COLLECTION_CANDIDATE_READY",
      collectionId: artifact.collectionId,
      artifactKey: key,
      manifestDigest: artifact.manifestDigest,
      writeStatus: stored.status,
      artifactBytes: stored.bytes,
      candidatePromotion: false,
      sourceDocuments: artifact.sourceDocuments,
      coreExecution,
      blueprint: artifact.blueprint,
      directoryPlan: artifact.directoryPlan,
      ontology: artifact.ontology,
      validation: artifact.validation,
      reviewReasons: artifact.reviewReasons ?? [],
      lifecycle: artifact.lifecycle,
      signedReceipt: signed.receipt,
      customerDataGateStage: authorizationStage(customerDataGate),
      ...(duplicateNotes && duplicateNotes.length > 0 ? { libraryDuplicates: duplicateNotes } : {}),
    },
  };
}
