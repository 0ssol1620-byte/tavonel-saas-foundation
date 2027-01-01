import { NextResponse } from "next/server";
import {
  bindConsumerContext,
  consumerSnapshotMoved,
  reconfirmConsumerSnapshot,
  releaseConsumerContext,
  resolveBoundSnapshot,
  snapshotOf,
} from "@/lib/consumer-context-api";
import { authorizeFoundationRequest, revalidateFoundationAuthorization } from "@/lib/developer-auth";
import { spendTrialSessionQuery } from "@/lib/trial-ai-access";
import { meterKnowledgeQuery, type KquMeter } from "@/lib/kqu-meter";
import { readBoundedJson } from "@/lib/enterprise-http";
import { recordServerFunnel } from "@/lib/funnel-events";
import { COLLECTION_PACKAGE_TOO_LARGE, collectionPackageSizeRefusal } from "@/lib/collection-download";
import { gateStoredCandidate } from "@/lib/review-clearance-store";
import { answerFromContextPacket, answerGroundedQuestion, parseChunks } from "@/lib/grounded-ask";
import { OFF_TOPIC_REASON } from "@/lib/ask-relevance-gate";
import { recordAnswerabilityShadow } from "@/lib/answerability-shadow";
import { recordAskClaimShadow } from "@/lib/ask-claim-shadow";
import { runAskVisionReader } from "@/lib/ask-vision-reader";
import { recordAskVisionShadow, visionRoutedEnabled } from "@/lib/ask-vision-route";
import { trustOf } from "@/lib/document-content-trust";
import { applyAnswerReceipt } from "@/lib/answer-receipt-signing";
import { COLLECTION_ID_PATTERN } from "@/lib/immutable-keys";
import { getWorkspaceCollectionCandidate } from "@/lib/r2-objects";
import { readR2SignerEnv } from "@/lib/r2-synthetic-canary";
import { readRetrievalIndexState, retrievalIndexNotice } from "@/lib/retrieval-index-status";
import { runRetrievalPipeline } from "@/lib/retrieval-pipeline";
import { facetExpansionEnabled } from "@/lib/query-expansion";
import { resolveSotaRetrievalGate, sotaRetrievalLogFields } from "@/lib/sota-rollout";
import { readAskReaderEndpoint, runAskReader } from "@/lib/sota-reader-wiring";
import {
  resolveConfiguredProductionRetrievalRuntime,
} from "@/lib/retrieval-runtime-config";
import { getFoundationActiveWorld, getWorldFreshness, type ActiveWorld } from "@/lib/world-store";
import { WORKSPACE_ASK_CONCURRENCY } from "@/lib/workspace-cost-guard";
import { acquireWorkspaceOperation } from "@/lib/workspace-operation-guard";
import { loadActiveWorldSourceIds } from "@/lib/active-world-source-access";
import { checkConnectorSourceAccessForViewer } from "@/lib/connector-source-access";
import {
  decideMemberProjection, memberProjectionMode, projectionShadowFields, recordProjectionShadow, type ProjectionDecision,
} from "@/lib/member-projection";
import { derivedCustomerDataRefusal } from "@/lib/derived-data-admission";
import {
  attemptedRetrievalModelRoles,
  attemptedRetrievalModelRolesOnFailure,
  buildPublicRetrievalRoute,
  persistRetrievalModelAttempt,
} from "@/lib/model-attempt-receipt";
import { supersessionNotices } from "@/lib/source-replacement-notice";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
/*
 * The cheapest request on the surface to issue, and one of the most expensive to serve: an
 * embedder, a reranker and a Core turn (blueprint §32, S-21). Until now nothing bounded it but
 * the edge's 60/min/IP, which bounds one laptop rather than one workspace.
 *
 * `maxDuration` is the platform half of the promise the concurrency slot makes: a request that
 * runs forever holds its slot until the slot's own deadline, and neither number is a limit if
 * only one of them exists.
 */
export const maxDuration = 60;

const NO_STORE = { "Cache-Control": "no-store" };

// /ask now prefers the compiled Retrieval Compiler pipeline (lexical + dense + structure ->
// RRF -> reranker -> World Gate -> ContextPacket) and falls back to the original
// excerpt-concatenation path in grounded-ask.ts when no compiled retrieval index exists for
// the active world.
//
// The fallback is kept deliberately, not left behind out of caution: a tenant whose world was
// promoted before any retrieval compile run -- or whose run failed -- must still be able to
// ask a question and get a real, evidence-bound answer. That path is qualified, tested, and
// cannot hallucinate a citation (it builds citations directly from evidence). What it is NOT
// is the full pipeline, so the response says which path answered rather than presenting both
// as the same thing.
//
// Only a genuinely missing index falls back. A database outage, an invalid question, or any
// other pipeline failure is returned as an error: silently answering from a weaker path when
// the real one is broken would hide exactly the failure an operator needs to see.
const FALLBACK_CODES = new Set(["RETRIEVAL_RUN_NOT_FOUND", "RETRIEVAL_PROFILE_NOT_FOUND"]);

/*
 * One answer shape, both paths (audit R4-02).
 *
 * The compiled branch used to return a packet, diagnostics and the code GROUNDED_ANSWER with no
 * `answer` field at all -- only the fallback produced prose. That was survivable only because
 * the compiled branch was unreachable; wiring it (R4-01) without this would have shipped a
 * "successful" answer with no answer in it.
 *
 * `answerMode` is on both paths and has one value today. Ask is retriever-only: the answer is
 * the cited excerpts, and no model writes a word of it. The field exists so the day that
 * changes, a consumer can tell the difference from the response instead of from a changelog.
 *
 * SOTAREADER (default OFF): where TAVONEL_SOTA_ASK_READER covers the collection and the request
 * sends `reader: { enabled: true }`, a model-written answer is added under `reader`. `answer` and
 * `answerMode` do not change, and the signed receipt does not cover `reader`.
 */
const ANSWER_MODE = "evidence_excerpts";

type Answered = { status: number; body: Record<string, unknown> };

/**
 * The answer itself, as a value rather than as a Response.
 *
 * Split out so the cost guard in `POST` can wrap it: a slot has to be released on every exit
 * path including the thrown one, and a completed answer has to be remembered for the retry that
 * carries the same idempotency key. Neither is possible while every branch returns from the
 * handler directly. The branches, their codes and their statuses are unchanged.
 */
async function answerQuestion(
  workspaceKey: string, id: string, question: string, active: { world: ActiveWorld }, documentIds: readonly string[],
  projection: ProjectionDecision | null,
  readerEndpoint: ReturnType<typeof readAskReaderEndpoint>,
): Promise<Answered> {

  const activeWorld = {
    manifestDigest: active.world.manifestDigest,
    revision: active.world.revision,
    worldStateId: active.world.worldStateId,
  };
  // Four clocks, and whether a newer version is waiting for a person (audit TM04). Read once
  // here so both paths carry the identical block.
  // A projected viewer's observedAt is read over the admitted sources only (WO-PROJ-K2 N2).
  const freshness = projection?.kind === "partial"
    ? await getWorldFreshness(workspaceKey, id, { admittedDocumentIds: projection.allowedDocumentIds })
    : await getWorldFreshness(workspaceKey, id);

  // --- Preferred path: the compiled retrieval pipeline ----------------------------------
  const indexState = await readRetrievalIndexState({
    workspaceKey, collectionId: id, worldManifestDigest: active.world.manifestDigest,
  });
  const runtimeResolution = await resolveConfiguredProductionRetrievalRuntime({
    workspaceKey, collectionId: id, endpoint: "ask", query: question,
    indexStatus: indexState.status,
  });
  if (!runtimeResolution.ok) {
    return { status: 503, body: { code: "RETRIEVAL_RUNTIME_UNAVAILABLE" } };
  }
  const runtime = runtimeResolution.runtime;
  // Default OFF: the retrieval path that existed before facet expansion. See facetExpansionEnabled.
  const facetExpansion = facetExpansionEnabled(process.env, id);
  // Default OFF, fail closed: no `sota` reaches the pipeline unless TAVONEL_SOTA_RETRIEVAL_PROFILE and
  // TAVONEL_SOTA_RETRIEVAL_COLLECTIONS both name this collection. See sota-rollout.ts.
  const sotaGate = resolveSotaRetrievalGate(process.env, id);
  const pipeline = await runRetrievalPipeline({
    workspaceKey,
    collectionId: id,
    worldManifestDigest: active.world.manifestDigest,
    worldStateId: active.world.worldStateId,
    question,
    profile: runtime.profile,
    routerDecision: runtime.routerDecision,
    modelAttempt: runtime.controlPlaneLineage ? {
      endpoint: "ask",
      modelRoute: runtime.decision,
      controlPlaneLineage: runtime.controlPlaneLineage,
    } : null,
    embedder: runtime.embedder,
    reranker: runtime.reranker,
    ...(projection ? { projection } : {}),
    ...(facetExpansion ? { facetExpansion } : {}),
    ...(sotaGate ? { sota: sotaGate.sota } : {}),
    ...(readerEndpoint ? { includeValidFrom: true } : {}),
  });

  if (pipeline.ok) {
    // Internal-only (server log, never the response): lets a measurement run prove expansion ran.
    if (facetExpansion) {
      console.info(JSON.stringify({
        event: "ask_facet_retrieval",
        collectionId: id,
        facetQueryCount: pipeline.diagnostics.facetQueryCount ?? 0,
        facetSkippedCount: pipeline.diagnostics.degradations.filter((entry) => entry.startsWith("facet retrieval skipped:")).length,
        reservedContextCount: pipeline.diagnostics.reservedContextCount ?? 0,
        projected: projection?.kind === "partial",
      }));
    }
    // Internal-only (server log, never the response): integers and the profile name, never text.
    if (sotaGate) console.info(JSON.stringify(sotaRetrievalLogFields(sotaGate, "ask", id, pipeline.diagnostics.sota)));
    const attemptedRoles = attemptedRetrievalModelRoles(runtime, pipeline.diagnostics);
    const persisted = await persistRetrievalModelAttempt({
      endpoint: "ask",
      workspaceKey,
      collectionId: id,
      worldManifestDigest: active.world.manifestDigest,
      query: question,
      modelRoute: runtime.decision,
      attemptedRoles,
      degradations: pipeline.diagnostics.degradations,
    });
    if (!persisted.ok) {
      return { status: 503, body: { code: persisted.code } };
    }
    const publicRoute = buildPublicRetrievalRoute(attemptedRoles, pipeline.diagnostics.degradations);
    const answer = answerFromContextPacket(pipeline.packet, {
      collectionId: id,
      manifestDigest: active.world.manifestDigest,
      ...(facetExpansion ? { facetExpansion } : {}),
      relevanceFloor: true,
    });
    // E2 shadow: off computes nothing; shadow logs the verdict against this receipt and changes nothing served.
    recordAnswerabilityShadow({
      collectionId: id, question, retrievalPath: "compiled-retrieval-v1", answer,
      build: () => ({
        evidence: pipeline.packet.items
          .filter(item => item.evidenceIds.length > 0 && item.text.trim().length > 0)
          .map(item => ({ evidenceId: item.evidenceIds[0]!, text: item.text })),
        heldConflicts: pipeline.packet.heldConflicts.length,
        worldCoverage: { processedSources: documentIds.length, unprocessedSources: null },
      }),
    });
    // Only over a grounded answer: the model never answers around a World Gate abstention.
    // s56 vision routing (default off). shadow runs beside the reader, logs one line and returns nothing;
    // routed takes the reader's place and falls back to it.
    const [reader] = readerEndpoint && answer.status === "grounded"
      ? await Promise.all([
        visionRoutedEnabled(process.env, id)
          ? runAskVisionReader({
            endpoint: readerEndpoint, collectionId: id, workspaceKey, documentIds, question,
            packet: pipeline.packet, validFromByUnitId: pipeline.validFromByUnitId,
          })
          : runAskReader({
            endpoint: readerEndpoint, question, packet: pipeline.packet, validFromByUnitId: pipeline.validFromByUnitId,
          }),
        recordAskVisionShadow({ collectionId: id, workspaceKey, documentIds, question, packet: pipeline.packet }),
      ])
      : [null];
    // J10 shadow (default off): logs claim-level grounding of the reader's answer and changes nothing served.
    // No judge is passed, so no text leaves the process; see ask-claim-shadow.ts before adding one.
    if (reader?.ok && reader.answer) {
      await recordAskClaimShadow({
        collectionId: id, question, readerStatus: reader.status, answer: reader.answer,
        build: () => {
          const cited = new Set(reader.citedEvidenceIds);
          return pipeline.packet.items
            .filter(item => item.evidenceIds.some(evidenceId => cited.has(evidenceId)) && !trustOf(item.text).instructionLike)
            .map(item => item.text);
        },
      });
    }
    return {
      status: 200,
      body: {
        // The code follows the ANSWER, not the packet's item count: a packet whose every item
        // lost its evidence binding is an abstention, and calling it GROUNDED_ANSWER because
        // units came back would be the exact claim the World Gate exists to prevent.
        code: answer.status === "grounded" ? "GROUNDED_ANSWER" : "ANSWER_ABSTAINED",
        retrievalPath: "compiled-retrieval-v1",
        answerMode: ANSWER_MODE,
        activeWorld,
        freshness,
        ...answer,
        ...(reader ? { reader } : {}),
        // An off-topic abstention hands back no regions either: the packet would be the same irrelevant excerpts.
        contextPacket: answer.reason === OFF_TOPIC_REASON
          ? { ...pipeline.packet, items: [], abstentionReasons: [OFF_TOPIC_REASON] }
          : pipeline.packet,
        retrieval: {
          compileRunId: pipeline.diagnostics.compileRunId,
          retrievalProfile: pipeline.diagnostics.retrievalProfileId,
          rerankerApplied: pipeline.diagnostics.rerankerApplied,
          gateRejections: pipeline.diagnostics.gateRejections,
          routeClass: publicRoute.routeClass,
          degradations: publicRoute.degradationClasses,
        },
      },
    };
  }
  if (!FALLBACK_CODES.has(pipeline.code)) {
    const attemptedRoles = attemptedRetrievalModelRolesOnFailure(runtime, pipeline.code);
    const persisted = await persistRetrievalModelAttempt({
      endpoint: "ask", workspaceKey, collectionId: id,
      worldManifestDigest: active.world.manifestDigest, query: question,
      modelRoute: runtime.decision, attemptedRoles, degradations: [],
      execution: { outcome: "failed", failureClass: "downstream_failure" },
    });
    if (!persisted.ok) return { status: 503, body: { code: persisted.code } };
    return {
      status: pipeline.code === "RETRIEVAL_QUESTION_INVALID" ? 400
        : pipeline.code === "CUSTOMER_SOURCE_ORIGIN_UNPROVEN" ? 409 : 503,
      body: { code: pipeline.code },
    };
  }

  /*
    WO-PROJ-K2: the fallback answers from every chunk of the artifact, so it cannot be projected.
    A projected viewer gets what /search gives anyone when no index exists: the index state, no
    answer. Nothing in it depends on the viewer's scope.
  */
  if (projection) {
    return { status: 409, body: {
      code: pipeline.code, retrievalPath: "compiled-retrieval-v1",
      retrievalIndex: indexState, retrievalNotice: retrievalIndexNotice(indexState),
    } };
  }

  // --- Fallback: excerpt concatenation over the promoted artifact ------------------------
  //
  // Why the index is not there is part of the answer (audit R4-01). A world promoted before the
  // compile step existed, a compile that failed on an unreachable embedder and a run still in
  // flight are three different operator problems, and "no compiled retrieval index exists yet"
  // described all three identically. The run table already knows which one it is.
  const signer = readR2SignerEnv();
  if (!signer) return { status: 503, body: { code: "SIGNER_NOT_CONFIGURED" } };
  const loaded = await getWorkspaceCollectionCandidate(signer, workspaceKey, active.world.candidateObjectKey);
  if (!loaded.ok) return { status: 503, body: { code: loaded.code } };
  // The same verdict the promote route gave when this World was activated, read again from the stored artifact and decisions.
  const gated = await gateStoredCandidate(workspaceKey, id, loaded.json);
  const artifact = gated.verdict.open ? gated.artifact : null;
  if (!artifact || artifact.manifestDigest !== active.world.manifestDigest) {
    return { status: 422, body: collectionPackageSizeRefusal(loaded.json) ?? { code: "ACTIVE_WORLD_ARTIFACT_INVALID" } };
  }
  const answer = answerGroundedQuestion(loaded.json, question, { relevanceFloor: true });
  if (!answer || answer.receipt.manifestDigest !== active.world.manifestDigest) {
    return { status: 422, body: { code: "ACTIVE_WORLD_RETRIEVAL_INVALID" } };
  }
  recordAnswerabilityShadow({
    collectionId: id, question, retrievalPath: "excerpt-concatenation-fallback", answer,
    build: () => {
      const cited = new Set(answer.citations.map(citation => citation.evidenceId));
      // ponytail: shadow re-parses the artifact (<= 8 MB) for the cited chunks' full text; hand the ranked
      // chunks out of answerGroundedQuestion if E2 ever goes on.
      return {
        evidence: parseChunks(loaded.json as Parameters<typeof parseChunks>[0])
          .filter(chunk => cited.has(chunk.evidenceId))
          .map(chunk => ({ evidenceId: chunk.evidenceId, text: chunk.text })),
        // The fallback reads no conflicts; null says so rather than claiming none.
        heldConflicts: null,
        worldCoverage: { processedSources: documentIds.length, unprocessedSources: null },
      };
    },
  });
  return {
    status: 200,
    body: {
      code: answer.status === "grounded" ? "GROUNDED_ANSWER" : "ANSWER_ABSTAINED",
      // Named explicitly so a caller can never mistake a fallback answer for a full-pipeline
      // one; `retrievalNotice` says why this path was taken and `retrievalIndex` says which
      // state it is in, so a failed compile is visible rather than looking like a world that
      // was simply never indexed.
      retrievalPath: "excerpt-concatenation-fallback",
      retrievalNotice: retrievalIndexNotice(indexState),
      retrievalIndex: indexState,
      answerMode: ANSWER_MODE,
      activeWorld,
      freshness,
      ...answer,
    },
  };
}

/** One answered question is one knowledge query unit (lib/kqu-meter.ts); a refusal or failure is none. */
export function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return meterKnowledgeQuery((meter) => ask(request, context, meter));
}

async function ask(request: Request, context: { params: Promise<{ id: string }> }, meter: KquMeter) {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(contentLength) || contentLength > 2_048) {
    return NextResponse.json(
      { code: "QUESTION_TOO_LARGE" },
      { status: 413, headers: NO_STORE }
    );
  }
  const auth = await authorizeFoundationRequest(request, "ask:read", "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  const { id } = await context.params;
  if (!COLLECTION_ID_PATTERN.test(id)) {
    return NextResponse.json(
      { code: "COLLECTION_ID_INVALID" },
      { status: 400, headers: NO_STORE }
    );
  }
  // A consumer context is bound to the principal just verified, before anything is read.
  const binding = bindConsumerContext(request.headers, auth.principal, { scope: "ask:read", collectionId: id });
  if (!binding.ok) return NextResponse.json({ code: binding.code }, { status: binding.status, headers: NO_STORE });
  const bound = binding.bound ? binding : null;
  const parsed = await readBoundedJson(request, 2_048);
  if (!parsed.ok) return NextResponse.json(
    { code: parsed.code === "REQUEST_TOO_LARGE" ? "QUESTION_TOO_LARGE" : "INVALID_JSON" },
    { status: parsed.status, headers: NO_STORE }
  );
  const body = parsed.value as { question?: unknown; reader?: unknown } | null;
  const question = typeof body?.question === "string" ? body.question : "";
  if (
    question.normalize("NFKC").replace(/\s+/g, " ").trim().length < 3 ||
    question.length > 500
  ) {
    return NextResponse.json(
      { code: "QUESTION_INVALID" },
      { status: 400, headers: NO_STORE }
    );
  }
  // Flag off: `reader` is ignored like any other unknown key. Model and thresholds are not the caller's to set.
  let readerEndpoint = readAskReaderEndpoint(process.env, id);
  if (readerEndpoint && body?.reader !== undefined) {
    const reader = body.reader as { enabled?: unknown } | null;
    if (typeof reader?.enabled !== "boolean" || Object.keys(reader).length !== 1) {
      return NextResponse.json({ code: "SOTA_READER_CONFIG_INVALID" }, { status: 400, headers: NO_STORE });
    }
    if (!reader.enabled) readerEndpoint = null;
  } else {
    readerEndpoint = null;
  }
  const metered = await spendTrialSessionQuery(auth.principal);
  if (!metered.ok) return NextResponse.json({ code: metered.code }, { status: metered.status, headers: NO_STORE });

  // Resolve the current World before consulting a cache. A previous user's answer or a
  // superseded World must never be returned merely because the HTTP key was reused.
  const workspaceKey = auth.principal.workspaceKey;
  const idempotencyKey = request.headers.get("idempotency-key");
  const requestDigest = `${id}\n${question}${readerEndpoint ? "\nreader" : ""}${
    readerEndpoint && visionRoutedEnabled(process.env, id) ? "\nvision" : ""}`;
  // A bound context resolves its exact World here, which is that same "before a cache".
  const resolution = bound ? await resolveBoundSnapshot(bound, workspaceKey) : null;
  if (resolution && !resolution.ok) {
    return NextResponse.json({ code: resolution.code }, { status: resolution.status, headers: NO_STORE });
  }
  const active = resolution
    ? { ok: true as const, world: resolution.world }
    : await getFoundationActiveWorld(workspaceKey, id);
  if (!active.ok) return NextResponse.json({ code: active.code }, {
    status: active.code === "ACTIVE_WORLD_NOT_FOUND" ? 409 : 503, headers: NO_STORE,
  });
  // WO-PROJ-K2 (flag off: nothing read here). Enforce: a member with part of this World in scope
  // is answered from the projection; anyone else takes the whole-World checks below unchanged.
  const projectionMode = memberProjectionMode();
  const decision = projectionMode === "off" ? null : await decideMemberProjection(auth.principal, id, active.world.manifestDigest);
  const projection = projectionMode === "enforce" && decision?.kind === "partial" ? decision : null;
  // A bound request is also keyed by its context identity, so a legacy request reusing the same
  // idempotency key is never handed a bound answer, nor a bound one a legacy answer. A projected
  // answer is keyed by its projection too (revision + admitted-set digest): a narrowed scope does
  // not bump authorization_revision, so the revision alone would replay the wider answer.
  const identity = JSON.stringify([auth.principal.kind, auth.principal.userId,
    auth.principal.keyId ?? null, [...auth.principal.scopes].sort(),
    auth.principal.authorizationRevision, id,
    active.world.manifestDigest, active.world.worldStateId, active.world.revision,
    ...(bound ? [bound.identity] : []), ...(projection ? [projection.key] : [])]);
  const lease = await acquireWorkspaceOperation("ask", workspaceKey, {
    key: idempotencyKey, identity, body: requestDigest,
  });
  if (!lease.ok) {
    return NextResponse.json(
      { code: lease.code, ...(lease.code === "WORKSPACE_CONCURRENCY_LIMIT"
        ? { concurrencyLimit: WORKSPACE_ASK_CONCURRENCY } : {}) },
      { status: lease.status, headers: { ...NO_STORE, "Retry-After": "5" } },
    );
  }
  let answered: Answered;
  let documentIds: string[];
  try {
    const sources = await loadActiveWorldSourceIds(workspaceKey, id, active.world);
    if (!sources.ok) return NextResponse.json({ code: sources.code }, {
      status: sources.code === COLLECTION_PACKAGE_TOO_LARGE ? 422 : 503, headers: NO_STORE,
    });
    // Projected: every check below, and the answer, cover the admitted sources only.
    documentIds = projection ? sources.documentIds.filter(documentId => projection.allowedDocumentIds.has(documentId)) : sources.documentIds;
    // Admitted sources that are not this World's (the decision read another package) fail closed.
    if (projection && documentIds.length === 0) {
      return NextResponse.json({ code: "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE" }, { status: 503, headers: NO_STORE });
    }
    const sourceAccess = await checkConnectorSourceAccessForViewer(workspaceKey, documentIds, auth.principal.userId);
    if (decision && !projection) recordProjectionShadow(projectionShadowFields("ask", !sourceAccess.ok, decision));
    if (!sourceAccess.ok) return NextResponse.json({ code: sourceAccess.code }, {
      status: sourceAccess.code === "CONNECTOR_SOURCE_ACCESS_DENIED" ? 403 : 503, headers: NO_STORE,
    });
    const derivedRefusal = await derivedCustomerDataRefusal(workspaceKey, documentIds);
    if (derivedRefusal) {
      const { status, ...body } = derivedRefusal;
      return NextResponse.json(body, { status, headers: NO_STORE });
    }
    // The allowance, before retrieval. A replay ran no retrieval and was counted when it was answered.
    if (!lease.replay) {
      const admitted = await meter.admit(auth.principal);
      if (!admitted.ok) return NextResponse.json({ code: admitted.code }, { status: admitted.status, headers: NO_STORE });
    }
    answered = lease.replay ? lease.value : await answerQuestion(workspaceKey, id, question, active, documentIds, projection, readerEndpoint);
    if (answered.status === 200) {
      const authorizedNow = await revalidateFoundationAuthorization(request, auth.principal, "ask:read", "observer");
      if (!authorizedNow.ok) return NextResponse.json({ code: authorizedNow.code }, {
        status: authorizedNow.status, headers: NO_STORE,
      });
      const current = await getFoundationActiveWorld(workspaceKey, id);
      if (bound && resolution) {
        // Bound: a World that moved -- or is gone -- is the context's own refusal, never remembered.
        const confirmed = current.ok
          ? reconfirmConsumerSnapshot(bound, resolution.resolved, snapshotOf(current.world))
          : current.code === "ACTIVE_WORLD_NOT_FOUND"
            ? consumerSnapshotMoved(bound)
            : { ok: false as const, code: current.code, status: 503 };
        if (!confirmed.ok) return NextResponse.json({ code: confirmed.code }, { status: confirmed.status, headers: NO_STORE });
      } else {
        if (!current.ok) return NextResponse.json({ code: current.code }, { status: 503, headers: NO_STORE });
        if (current.world.manifestDigest !== active.world.manifestDigest
            || current.world.worldStateId !== active.world.worldStateId
            || current.world.revision !== active.world.revision) {
          return NextResponse.json({ code: "ACTIVE_WORLD_CHANGED_RETRY" }, { status: 409, headers: NO_STORE });
        }
      }
    }
    // Only a completed answer is remembered. Replaying a 503 would turn a transient outage into
    // a ten-minute one for every client that retried politely with the same key.
    if (answered.status === 200 && !lease.replay) {
      const sourceAccess = await checkConnectorSourceAccessForViewer(workspaceKey, documentIds, auth.principal.userId);
      if (!sourceAccess.ok) return NextResponse.json({ code: sourceAccess.code }, {
        status: sourceAccess.code === "CONNECTOR_SOURCE_ACCESS_DENIED" ? 403 : 503, headers: NO_STORE,
      });
      // A remembered answer is replayed without a hold or a unit, so it is remembered only once its
      // unit is recorded (WO-CAT-8). A unit that cannot be recorded withholds the answer, uncached.
      if (idempotencyKey) {
        if (!await meter.count()) return NextResponse.json({ code: "READ_FAILED" }, { status: 503, headers: NO_STORE });
        await lease.complete(answered);
      }
    }
  } finally {
    if (!lease.replay) await lease.release();
  }
  // Cache completion and lease cleanup can await the database. Recheck after both,
  // including for old cached answers, before constructing a response containing knowledge.
  let acknowledgement: Readonly<Record<string, string>> = {};
  if (answered.status === 200 && bound && resolution) {
    /*
      Bound: the same three late checks, made by the release -- source access and derived-data
      admission over the resolved World's sources, then authorization -- followed by a last read
      of the active World. A replayed answer is released the same way, against the pair it
      carries: it is acknowledged only while that is still the resolved, active one.
    */
    const released = await releaseConsumerContext({
      request, principal: auth.principal, scope: "ask:read", bound, snapshot: resolution,
      served: snapshotOf(answered.body.activeWorld),
    });
    if (!released.ok) return NextResponse.json({ code: released.code }, { status: released.status, headers: NO_STORE });
    acknowledgement = released.headers;
  } else if (answered.status === 200) {
    const sourceAccess = await checkConnectorSourceAccessForViewer(workspaceKey, documentIds, auth.principal.userId);
    if (!sourceAccess.ok) return NextResponse.json({ code: sourceAccess.code }, {
      status: sourceAccess.code === "CONNECTOR_SOURCE_ACCESS_DENIED" ? 403 : 503, headers: NO_STORE,
    });
    // A cached answer is derived content too: a release or grant revoked since it was
    // computed refuses it.
    const derivedRefusal = await derivedCustomerDataRefusal(workspaceKey, documentIds);
    if (derivedRefusal) {
      const { status, ...body } = derivedRefusal;
      return NextResponse.json(body, { status, headers: NO_STORE });
    }
    const authorizedAtRelease = await revalidateFoundationAuthorization(request, auth.principal, "ask:read", "observer");
    if (!authorizedAtRelease.ok) return NextResponse.json({ code: authorizedAtRelease.code }, {
      status: authorizedAtRelease.status, headers: NO_STORE,
    });
  }
  /*
    A2's other half: the approved World answered a question with its evidence attached.

    The condition is the answer's own code, not the 200 -- an abstention is also a 200, and
    counting it as a grounded task is the claim the World Gate exists to prevent. A replay is
    skipped because the idempotency key served an answer that was already counted, and the
    `mode` says which retrieval path produced it, so a funnel reading cannot silently mix the
    compiled pipeline with the excerpt fallback.

    An API key is not a browser. Whoever holds one is an MCP client, a script or an agent, which
    is A3's "the same result used by an external consumer" -- the only external-consumption
    signal a request carries, and it carries no consumer identity with it.
  */
  if (answered.status === 200 && !lease.replay && answered.body.code === "GROUNDED_ANSWER") {
    recordServerFunnel("grounded_task_completed", {
      kind: auth.principal.kind,
      mode: answered.body.retrievalPath === "compiled-retrieval-v1" ? "compiled" : "fallback",
    });
    if (auth.principal.kind === "api-key") {
      recordServerFunnel("external_consumer_succeeded", { from: "ask" });
    }
  }
  /*
    W1-A5: the signed answer receipt, last, over exactly the body about to be released -- a replay
    is signed afresh rather than serving a cached signature. In `on` mode an answer that cannot be
    signed is refused (503 ANSWER_SIGNING_UNAVAILABLE), never released unsigned.
  */
  let released = answered.body;
  if (answered.status === 200) {
    // Read at release, never cached with the answer: a replacement uploaded since still warns.
    const notices = await supersessionNotices(auth.principal,
      [{ collectionId: id, manifestDigest: active.world.manifestDigest, documentIds }], { nameSuccessor: !bound });
    released = { ...released, ...notices.get(id) };
    const signed = applyAnswerReceipt({ workspaceKey, collectionId: id, question, body: released });
    if (!signed.ok) return NextResponse.json({ code: signed.code }, { status: 503, headers: NO_STORE });
    released = signed.body;
  }
  return NextResponse.json(released, { status: answered.status, headers: {
    ...NO_STORE, ...acknowledgement, ...(lease.replay ? { "X-Tavonel-Idempotent-Replay": "true" } : {}),
  } });
}
