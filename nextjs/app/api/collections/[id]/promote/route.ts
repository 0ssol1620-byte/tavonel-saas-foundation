import { NextResponse } from "next/server";
import { checkActivationRateLimit } from "@/lib/activation-rate-limit";
import { collectionPackageSizeRefusal } from "@/lib/collection-download";
import { checkConnectorSourceAccessForViewer } from "@/lib/connector-source-access";
import { assertEquivalenceGate } from "@/lib/equivalence-gate";
import { resolveActingWorkspace, revalidateActingWorkspace } from "@/lib/acting-workspace";
import { getRequestUser } from "@/lib/foundation-pilot";
import { recordServerFunnel } from "@/lib/funnel-events";
import { authorizeWorldActivation } from "@/lib/trial-ai-access";
import {
  checkCurrentSourceVersions,
  collectionCandidateKey,
  COLLECTION_ID_PATTERN,
  DOCUMENT_ID_PATTERN,
} from "@/lib/immutable-keys";
import { getWorkspaceCollectionCandidate, listImmutableWorkspaceObjects } from "@/lib/r2-objects";
import { readR2SignerEnv } from "@/lib/r2-synthetic-canary";
import { ensureRetrievalIndexForActiveWorld } from "@/lib/retrieval-index-status";
import { checkCandidateCompileReceipt } from "@/lib/promotion-receipt-check";
import { reviewReasonCode } from "@/lib/review-clearance";
import { gateStoredCandidate } from "@/lib/review-clearance-store";
import { promoteFoundationCandidate } from "@/lib/world-store";
import { buildWorldReadModel } from "@/lib/world-read-model";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
/*
 * Promotion now also compiles the World's retrieval index (audit R4-01), which embeds every
 * compiled unit, so this handler needs the same wall clock /ask has rather than the platform
 * default. The compile is idempotent per world version: a request that dies mid-compile leaves
 * either a `running` run no query can read or a `failed` one, and the retry -- or
 * POST /v1/collections/{id}/retrieval-index -- converges on a single completed run.
 *
 * ponytail: inline compile, bounded by this function's deadline. A corpus large enough to
 * outlast 60s of embedding needs the compile moved onto the compile-job worker; the recompile
 * endpoint is the recovery path until then, and the reported index state says plainly when it
 * is missing rather than letting /ask look healthy while it serves the fallback.
 */
export const maxDuration = 60;

const NO_STORE = { "Cache-Control": "no-store" };
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(contentLength) || contentLength > 2_048) {
    return NextResponse.json(
      { code: "PROMOTION_METADATA_TOO_LARGE" },
      { status: 413, headers: NO_STORE }
    );
  }
  const user = await getRequestUser(request);
  if (!user)
    return NextResponse.json(
      { code: "AUTH_REQUIRED" },
      { status: 401, headers: NO_STORE }
    );
  const { id } = await context.params;
  if (!COLLECTION_ID_PATTERN.test(id)) {
    return NextResponse.json(
      { code: "COLLECTION_ID_INVALID" },
      { status: 400, headers: NO_STORE }
    );
  }
  let body: {
    operationId?: unknown;
    manifestDigest?: unknown;
    expectedCurrentManifest?: unknown;
    expectedCurrentRevision?: unknown;
    reason?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { code: "INVALID_JSON" },
      { status: 400, headers: NO_STORE }
    );
  }
  const operationId = typeof body.operationId === "string" ? body.operationId : "";
  const manifestDigest =
    typeof body.manifestDigest === "string" ? body.manifestDigest : "";
  const expectedCurrentManifest =
    body.expectedCurrentManifest === null
      ? null
      : typeof body.expectedCurrentManifest === "string"
        ? body.expectedCurrentManifest
        : undefined;
  const expectedCurrentRevision =
    typeof body.expectedCurrentRevision === "number"
      ? body.expectedCurrentRevision
      : Number.NaN;
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (
    !UUID.test(operationId) ||
    !SHA256.test(manifestDigest) ||
    expectedCurrentManifest === undefined ||
    (expectedCurrentManifest !== null &&
      !SHA256.test(expectedCurrentManifest)) ||
    !Number.isSafeInteger(expectedCurrentRevision) ||
    (expectedCurrentManifest === null
      ? expectedCurrentRevision !== 0
      : expectedCurrentRevision <= 0) ||
    reason.length < 8 ||
    reason.length > 500
  ) {
    return NextResponse.json(
      { code: "WORLD_PROMOTION_INVALID" },
      { status: 400, headers: NO_STORE }
    );
  }

  // WO-C-T1: the workspace the person acts in -- their own, or one they are an active member of.
  const access = await resolveActingWorkspace(request, user);
  if (!access.ok) return NextResponse.json({ code: access.code }, { status: access.status, headers: NO_STORE });
  const { membership } = access;
  // A paid plan, or the free evaluation's one World (lib/trial-ai-access.ts).
  const productAccess = await authorizeWorldActivation(membership.workspaceId, user.id, membership.role, id, manifestDigest);
  if (!productAccess.ok) return NextResponse.json({ code: productAccess.code }, { status: productAccess.status, headers: NO_STORE });
  // TC-D7: a member may promote inside their scope; only owner and admin may roll back.
  if (membership.role !== "owner" && membership.role !== "admin" && membership.role !== "member") {
    return NextResponse.json(
      { code: "PROMOTION_ROLE_REQUIRED" },
      { status: 403, headers: NO_STORE }
    );
  }
  /*
    The self-serve ceiling (FD-02 repair). Checked after the plan and role gates and before any
    storage read, so a caller over the hour's limit spends nothing: 429 with a typed code, and a
    Retry-After the client can honour. `lib/activation-rate-limit.ts` explains why it is counted
    off the durable audit rows rather than held in memory.
  */
  const ceiling = await checkActivationRateLimit(membership.workspaceId, "world_activation");
  if (!ceiling.ok) {
    return NextResponse.json(
      { code: ceiling.code },
      {
        status: ceiling.status,
        headers: { ...NO_STORE, "Retry-After": String(ceiling.retryAfterSeconds) },
      }
    );
  }
  const signer = readR2SignerEnv();
  if (!signer)
    return NextResponse.json(
      { code: "SIGNER_NOT_CONFIGURED" },
      { status: 503, headers: NO_STORE }
    );
  const key = collectionCandidateKey(
    membership.workspaceId,
    id,
    manifestDigest.slice(7)
  );
  if (!key)
    return NextResponse.json(
      { code: "COLLECTION_KEY_INVALID" },
      { status: 400, headers: NO_STORE }
    );
  const loaded = await getWorkspaceCollectionCandidate(
    signer,
    membership.workspaceId,
    key
  );
  if (!loaded.ok) {
    return NextResponse.json(
      { code: loaded.code },
      { status: loaded.code === "NOT_FOUND" ? 404 : 503, headers: NO_STORE }
    );
  }
  /*
    The server's own verdict: the stored artifact and the stored review decisions read together
    (`lib/review-clearance.ts` is the whole rule; the workspace page asks the same function). A clean
    candidate opens as before. A `review_required` one opens only when every one of its reasons is a
    contradiction-family reason and a person has recorded a decision for each, on this exact digest.
    Nothing the browser holds is consulted. Refusals are typed and name only this candidate's own reasons.
  */
  const gated = await gateStoredCandidate(membership.workspaceId, id, loaded.json);
  if (!gated.verdict.open && gated.verdict.code !== "WORLD_CANDIDATE_NOT_PROMOTABLE") {
    const { code, remaining, defects } = gated.verdict;
    return NextResponse.json(
      {
        code,
        ...(code === "WORLD_CANDIDATE_REVIEW_OPEN" ? { remainingReasonKeys: remaining } : {}),
        ...(code === "WORLD_CANDIDATE_REVIEW_DEFECT" ? { defectReasonCodes: [...new Set(defects.map(reviewReasonCode))] } : {}),
      },
      { status: code === "WORLD_CANDIDATE_REVIEW_UNAVAILABLE" ? 503 : 422, headers: NO_STORE }
    );
  }
  const artifact = gated.verdict.open ? gated.artifact : null;
  const stored = loaded.json as {
    manifestDigest?: unknown;
    sourceDocuments?: Array<{ documentId?: unknown; versionKey?: unknown }>;
    coreExecution?: {
      runtime?: unknown;
      worldStateId?: unknown;
      receipt?: { outputSha256?: unknown; candidatePromotion?: unknown };
    };
  };
  if (
    !artifact ||
    stored.manifestDigest !== manifestDigest ||
    stored.coreExecution?.runtime !== "tavonel-python-core-v2" ||
    typeof stored.coreExecution.worldStateId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(
      stored.coreExecution.worldStateId
    ) ||
    typeof stored.coreExecution.receipt?.outputSha256 !== "string" ||
    !SHA256.test(stored.coreExecution.receipt.outputSha256) ||
    stored.coreExecution.receipt.candidatePromotion !== false
  ) {
    return NextResponse.json(
      collectionPackageSizeRefusal(loaded.json) ?? { code: "WORLD_CANDIDATE_NOT_PROMOTABLE" },
      { status: 422, headers: NO_STORE }
    );
  }

  const model = buildWorldReadModel(loaded.json, id);
  if (!model || model.evidence.length === 0) {
    return NextResponse.json({ code: "WORLD_CANDIDATE_EVIDENCE_REQUIRED" }, {
      status: 422, headers: NO_STORE,
    });
  }

  /*
    The full-rebuild equivalence gate (audit TM02), on the receipt as it was stored.

    It runs before the pointer moves, because a World nobody compared is not a World to hand to
    consumers. What it adds over the candidate check above is the part nothing re-checks at
    promote time: that the receipt is *readable*. `validatePromotableCollectionArtifact` refuses
    an `equivalence: "failed"` verdict, and `dispatchProductCoreV2` refuses a receipt whose
    artifact counts do not add up -- but the object promoted here is read back out of immutable
    storage, and it may have been written by a build that predates either check. An unreadable
    verdict or an unaccounted artifact is therefore refused here rather than promoted on trust.

    `not_run` passes with its reason attached: every compile on this deployment reports it while
    TM01's revision-compile flag is off, and refusing it would refuse every promotion. It is
    never reported as equivalence.
  */
  const equivalence = assertEquivalenceGate(stored.coreExecution.receipt);
  if (!equivalence.ok) {
    return NextResponse.json(
      { code: "WORLD_EQUIVALENCE_REFUSED", equivalence: { status: equivalence.status, detail: equivalence.detail } },
      { status: 409, headers: NO_STORE }
    );
  }

  const receiptCheck = await checkCandidateCompileReceipt(loaded.json, {
    workspaceId: membership.workspaceId, collectionId: id, manifestDigest,
  });
  if (!receiptCheck.ok) {
    return NextResponse.json({ code: receiptCheck.code }, { status: receiptCheck.status, headers: NO_STORE });
  }

  const sourceDocuments = stored.sourceDocuments;
  if (
    !Array.isArray(sourceDocuments) ||
    sourceDocuments.length === 0 ||
    sourceDocuments.some((item) =>
      typeof item?.documentId !== "string" || !DOCUMENT_ID_PATTERN.test(item.documentId) ||
      typeof item?.versionKey !== "string" || !/^[a-f0-9]{32,64}$/i.test(item.versionKey)
    )
  ) {
    return NextResponse.json(
      { code: "WORLD_CANDIDATE_SOURCE_BINDING_INVALID" },
      { status: 422, headers: NO_STORE }
    );
  }
  const currentObjects = await listImmutableWorkspaceObjects(signer, membership.workspaceId);
  if (!currentObjects.ok) {
    return NextResponse.json(
      { code: currentObjects.code },
      { status: 503, headers: NO_STORE }
    );
  }
  const currentSources = checkCurrentSourceVersions(
    membership.workspaceId,
    currentObjects.objects,
    sourceDocuments as Array<{ documentId: string; versionKey: string }>
  );
  if (!currentSources.ok) {
    return NextResponse.json(
      { code: currentSources.code, documentIds: currentSources.documentIds },
      { status: 409, headers: NO_STORE }
    );
  }
  const sourceAccess = await checkConnectorSourceAccessForViewer(
      membership.workspaceId,
      sourceDocuments.map((item) => item.documentId as string), user.id
  );
  if (!sourceAccess.ok) {
    return NextResponse.json(
      { code: sourceAccess.code },
      { status: sourceAccess.code === "CONNECTOR_SOURCE_ACCESS_DENIED" ? 403 : 503, headers: NO_STORE }
    );
  }
  const currentUser = await getRequestUser(request);
  if (!currentUser || currentUser.id !== user.id) {
    return NextResponse.json({ code: "AUTHORIZATION_CHANGED_RETRY" }, { status: 403, headers: NO_STORE });
  }
  // Same workspace, same role; a revoke or role change in between resolves differently.
  const currentAccess = await revalidateActingWorkspace(request, currentUser, membership);
  if (!currentAccess.ok) return NextResponse.json({ code: currentAccess.code }, { status: currentAccess.status, headers: NO_STORE });
  const currentProductAccess = await authorizeWorldActivation(membership.workspaceId, user.id, membership.role, id, manifestDigest);
  if (!currentProductAccess.ok) return NextResponse.json({ code: currentProductAccess.code }, {
    status: currentProductAccess.status, headers: NO_STORE,
  });

  const promoted = await promoteFoundationCandidate({
    operationId,
    workspaceKey: membership.workspaceId,
    collectionId: id,
    manifestDigest,
    candidateObjectKey: key,
    worldStateId: stored.coreExecution.worldStateId,
    coreOutputSha256: stored.coreExecution.receipt.outputSha256,
    actorUserId: user.id,
    expectedCurrentManifest,
    expectedCurrentRevision,
    reason,
    sourceDocumentIds: sourceDocuments.map((item) => item.documentId as string),
  });
  if (!promoted.ok) {
    const status =
      promoted.code === "WORLD_SOURCE_REVISION_SUPERSEDED" ||
      promoted.code === "WORLD_SOURCE_REVISION_AMBIGUOUS" ||
      promoted.code === "ACTIVE_WORLD_CONFLICT" ||
      promoted.code === "WORLD_TRANSITION_IDEMPOTENCY_CONFLICT" ||
      promoted.code === "WORLD_VERSION_BINDING_CONFLICT"
        ? 409
        : promoted.code === "WORLD_TRANSITION_FORBIDDEN" ||
            promoted.code === "AUTHORIZATION_CHANGED_RETRY"
          ? 403
          : 503;
    return NextResponse.json(
      { code: promoted.code },
      {
        status,
        headers: NO_STORE,
      }
    );
  }
  /*
    The World is active from here on. Everything below reports; nothing below can fail the
    promotion (audit R4-01).

    Compiling the retrieval index is what makes the hybrid pipeline reachable at all: before
    this call existed, `compileRetrievalArtifacts` had no production caller, so every /ask in
    production answered from the excerpt-concatenation fallback and every /search returned 409.
    It runs after the pointer moved because 0021's trigger refuses a run against a world that
    is not active -- the run can only legally exist once the promotion has committed.
  */
  const retrievalIndex = await ensureRetrievalIndexForActiveWorld({
    workspaceKey: membership.workspaceId,
    collectionId: id,
    worldManifestDigest: manifestDigest,
    artifact: loaded.json,
    actorUserId: user.id,
  });
  /*
    A2's server truth, fired after the index attempt rather than after the pointer move: a World
    that is active but has no queryable index answers from the fallback, and a funnel that
    counted both as the same activation would report the degraded one as a success. `status`
    carries which one it is.

    `source_revision_applied` is the same promotion seen from J3: a request that names the
    manifest it expects to replace is a revision of a World that was already active, and a first
    activation sends `null`. Both come off the request the caller already had to make correctly,
    so neither needs a second read of the pointer.
  */
  recordServerFunnel("world_activated", {
    status: retrievalIndex.status,
    sources: String(sourceDocuments.length),
  });
  if (expectedCurrentManifest !== null) {
    recordServerFunnel("source_revision_applied", { status: retrievalIndex.status });
  }
  return NextResponse.json(
    {
      code: "WORLD_ACTIVE", world: promoted.result, retrievalIndex,
      // Which reasons were cleared, by whom and when: the activation record the caller keeps. Empty for a clean candidate.
      reviewClearance: gated.verdict.open
        ? gated.verdict.cleared.map((item) => ({ reasonKey: item.reasonKey, actorUserId: item.actorUserId, clearedAt: item.clearedAt }))
        : [],
    },
    { headers: NO_STORE }
  );
}
