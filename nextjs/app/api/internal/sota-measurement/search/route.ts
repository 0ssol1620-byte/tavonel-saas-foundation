import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { DERIVED_DATA_REFUSED } from "@/lib/derived-data-admission";
import {
  attemptedRetrievalModelRoles,
  attemptedRetrievalModelRolesOnFailure,
  persistRetrievalModelAttempt,
} from "@/lib/model-attempt-receipt";
import { resolveConfiguredProductionRetrievalRuntime } from "@/lib/retrieval-runtime-config";
import { readRetrievalIndexState } from "@/lib/retrieval-index-status";
import { runRetrievalPipeline } from "@/lib/retrieval-pipeline";
import {
  buildMeasurementResponse,
  measurementTokenMatches,
  parseMeasurementBody,
  readMeasurementGate,
  SOTA_MEASUREMENT_CODE_SHA_PLACEHOLDER,
  SOTA_MEASUREMENT_ENV,
  SOTA_MEASUREMENT_MAX_BODY_BYTES,
} from "@/lib/sota-measurement";
import { runSotaReader, sotaReaderActive } from "@/lib/sota-reader";
import { citedEvidenceIdsOf, createReaderTransport, readerInputFromPacket, readReaderEndpoint } from "@/lib/sota-reader-wiring";
import { getFoundationActiveWorld } from "@/lib/world-store";

// POST /api/internal/sota-measurement/search -- MEASUREMENT ONLY (lib/sota-measurement.ts).
// Closed (404) unless the measurement flag is set in the process environment, which no deployed
// config sets. Runs the same retrieval path as /search with the caller's `sota` arm; no
// metering, no member principal, no generated prose unless the opt-in reader arm is
// explicitly requested and configured (lib/sota-reader-wiring.ts).

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;
const NO_STORE = { "Cache-Control": "no-store" };
const refuse = (code: string, status: number, extra: Record<string, unknown> = {}) =>
  NextResponse.json({ code, ...extra }, { status, headers: NO_STORE });

export async function POST(request: Request) {
  const gate = readMeasurementGate(process.env);
  if (gate.state === "closed") return new NextResponse(null, { status: 404, headers: NO_STORE });
  if (gate.state === "misconfigured") return refuse("MEASUREMENT_NOT_CONFIGURED", 503);
  if (!measurementTokenMatches(request.headers.get("authorization"), gate.token)) return refuse("MEASUREMENT_NOT_AUTHORIZED", 401);

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(declared) || declared > SOTA_MEASUREMENT_MAX_BODY_BYTES) return refuse("MEASUREMENT_BODY_TOO_LARGE", 413);
  const text = await request.text();
  if (text.length > SOTA_MEASUREMENT_MAX_BODY_BYTES) return refuse("MEASUREMENT_BODY_TOO_LARGE", 413);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return refuse("INVALID_JSON", 400);
  }
  const parsed = parseMeasurementBody(raw);
  if (!parsed.ok) return refuse(parsed.error.code, parsed.error.status, parsed.error.detail ? { detail: parsed.error.detail } : {});
  const body = parsed.value;
  // The allow-list is checked before any store is read, so a foreign workspace costs nothing and reveals nothing.
  if (!gate.workspaces.has(body.workspaceKey)) return refuse("MEASUREMENT_WORKSPACE_NOT_ALLOWED", 403);

  // Asked for but not configured is refused before any store read, never silently measured as reader-off.
  const readerOn = sotaReaderActive(body.reader);
  const readerEndpoint = readerOn ? readReaderEndpoint(process.env) : null;
  if (readerOn && !readerEndpoint) return refuse("MEASUREMENT_READER_NOT_CONFIGURED", 503);

  const active = await getFoundationActiveWorld(body.workspaceKey, body.collectionId);
  if (!active.ok) return refuse(active.code, active.code === "ACTIVE_WORLD_NOT_FOUND" ? 409 : 503);
  const served = active.world;

  const indexState = await readRetrievalIndexState({
    workspaceKey: body.workspaceKey, collectionId: body.collectionId, worldManifestDigest: served.manifestDigest,
  });
  const resolution = await resolveConfiguredProductionRetrievalRuntime({
    workspaceKey: body.workspaceKey, collectionId: body.collectionId,
    endpoint: "search", query: body.query, indexStatus: indexState.status,
  });
  if (!resolution.ok) return refuse("RETRIEVAL_RUNTIME_UNAVAILABLE", 503);
  const runtimeConfig = resolution.runtime;

  const result = await runRetrievalPipeline({
    workspaceKey: body.workspaceKey,
    collectionId: body.collectionId,
    worldManifestDigest: served.manifestDigest,
    worldStateId: served.worldStateId,
    question: body.query,
    profile: runtimeConfig.profile,
    routerDecision: runtimeConfig.routerDecision,
    modelAttempt: runtimeConfig.controlPlaneLineage ? {
      endpoint: "search", modelRoute: runtimeConfig.decision, controlPlaneLineage: runtimeConfig.controlPlaneLineage,
    } : null,
    embedder: runtimeConfig.embedder,
    reranker: runtimeConfig.reranker,
    contextLimit: body.limit,
    ...(body.sota ? { sota: body.sota } : {}),
    ...(readerOn ? { includeValidFrom: true } : {}),
  });

  if (!result.ok) {
    const persisted = await persistRetrievalModelAttempt({
      endpoint: "search", workspaceKey: body.workspaceKey, collectionId: body.collectionId,
      worldManifestDigest: served.manifestDigest, query: body.query, modelRoute: runtimeConfig.decision,
      attemptedRoles: attemptedRetrievalModelRolesOnFailure(runtimeConfig, result.code), degradations: [],
      execution: { outcome: "failed", failureClass: "downstream_failure" },
    });
    if (!persisted.ok) return refuse(persisted.code, 503);
    const conflict = result.code === "RETRIEVAL_RUN_NOT_FOUND" || result.code === "RETRIEVAL_PROFILE_NOT_FOUND";
    return refuse(result.code, conflict ? 409 : result.code === "RETRIEVAL_QUESTION_INVALID" ? 400
      : result.code === DERIVED_DATA_REFUSED ? 403 : 503);
  }

  const persisted = await persistRetrievalModelAttempt({
    endpoint: "search", workspaceKey: body.workspaceKey, collectionId: body.collectionId,
    worldManifestDigest: served.manifestDigest, query: body.query, modelRoute: runtimeConfig.decision,
    attemptedRoles: attemptedRetrievalModelRoles(runtimeConfig, result.diagnostics),
    degradations: result.diagnostics.degradations,
  });
  if (!persisted.ok) return refuse(persisted.code, 503);

  let reader;
  if (readerEndpoint) {
    const input = readerInputFromPacket(result.packet, result.validFromByUnitId);
    const answered = await runSotaReader(
      { question: body.query, evidence: input.evidence, top1RerankScore: input.top1RerankScore, config: body.reader },
      { chat: createReaderTransport(readerEndpoint) },
    );
    // items[] keeps the unmerged packet, so citedUnitIds alone would lose the evidence of merged units.
    reader = {
      result: answered.ok
        ? { ...answered, citedEvidenceIds: citedEvidenceIdsOf(answered.citedUnitIds, input.evidenceIdsByUnitId) }
        : answered,
      withheldUnits: input.withheld,
    };
  }

  return NextResponse.json(
    buildMeasurementResponse({
      requestId: randomUUID(),
      codeSha: process.env[SOTA_MEASUREMENT_ENV.codeSha]?.trim() || SOTA_MEASUREMENT_CODE_SHA_PLACEHOLDER,
      body, worldManifestDigest: served.manifestDigest, packet: result.packet, diagnostics: result.diagnostics, reader,
    }),
    { headers: NO_STORE },
  );
}
