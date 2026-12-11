import { NextResponse } from "next/server";
import { resolveActingWorkspace, revalidateActingWorkspace } from "@/lib/acting-workspace";
import { getRequestUser } from "@/lib/foundation-pilot";
import { collectionCandidateKey, COLLECTION_ID_PATTERN } from "@/lib/immutable-keys";
import { memberCollectionScopeRefusal } from "@/lib/member-source-scope";
import { getWorkspaceCollectionCandidate } from "@/lib/r2-objects";
import { readR2SignerEnv } from "@/lib/r2-synthetic-canary";
import {
  batchClearanceRefusal,
  classifyReviewReason,
  clearanceTargetRefusal,
  normaliseClearanceNote,
  reviewReasonCode,
} from "@/lib/review-clearance";
import { gateArtifactOf, gateStoredCandidate, recordReviewClearance, recordReviewClearances } from "@/lib/review-clearance-store";
import { authorizeWorldActivation } from "@/lib/trial-ai-access";
import { validateReviewableCollectionArtifact } from "@/lib/collection-download";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  Review clearances: a person's decision, for one contradiction-family reason on one exact candidate.

  The rule lives in `lib/review-clearance.ts`; this route is the only writer of the decisions it reads and
  the only place the workspace page asks what is still open. Every answer is read from the stored artifact
  (found by the caller's own workspace key and the digest they name) and from the stored decisions -- nothing
  the browser sends about the candidate is believed except which reason, which digest and what it wrote.

  POST takes the promote route's guards, in its order: authentication, the acting workspace, the plan (a paid
  plan or the free evaluation's one World -- recording a decision is the first step of an activation, so it
  needs the right to activate), the role, and for a member the source scope of the version. GET is the read of
  the same state and takes the same authentication, workspace and scope guards without the plan: reading why a
  version is on hold is not an activation.
*/

const NO_STORE = { "Cache-Control": "no-store" };
const SHA256 = /^sha256:[a-f0-9]{64}$/;
/** A batch names up to 50 reasons; 16 KiB leaves room for all of them and one note. */
const BATCH_BODY_LIMIT = 16_384;
const refuse = (code: string, status: number, extra: Record<string, unknown> = {}) =>
  NextResponse.json({ code, ...extra }, { status, headers: NO_STORE });

type Loaded =
  | { ok: true; json: unknown }
  | { ok: false; response: NextResponse };

async function loadStored(workspaceKey: string, collectionId: string, manifestDigest: string): Promise<Loaded> {
  const signer = readR2SignerEnv();
  if (!signer) return { ok: false, response: refuse("SIGNER_NOT_CONFIGURED", 503) };
  const key = collectionCandidateKey(workspaceKey, collectionId, manifestDigest.slice(7));
  if (!key) return { ok: false, response: refuse("COLLECTION_KEY_INVALID", 400) };
  const loaded = await getWorkspaceCollectionCandidate(signer, workspaceKey, key);
  if (!loaded.ok) return { ok: false, response: refuse(loaded.code, loaded.code === "NOT_FOUND" ? 404 : 503) };
  return { ok: true, json: loaded.json };
}

/** What the page draws and the route returns: each reason with its class and its decision, and whether activation is open. */
async function describe(workspaceKey: string, collectionId: string, stored: unknown) {
  const gated = await gateStoredCandidate(workspaceKey, collectionId, stored);
  const artifact = gated.artifact;
  const reasons = artifact ? gateArtifactOf(artifact).reviewReasons : [];
  const cleared = gated.verdict.cleared;
  const remaining = gated.verdict.open ? [] : gated.verdict.remaining;
  return {
    manifestDigest: artifact?.manifestDigest ?? null,
    // A defect with no reason string of its own: a compile-job security blocker that still stands.
    securityBlocked: !gated.verdict.open && gated.verdict.code === "WORLD_CANDIDATE_REVIEW_DEFECT" && gated.verdict.defects.length === 0,
    activationOpen: gated.verdict.open,
    verdictCode: gated.verdict.open ? "OPEN" : gated.verdict.code,
    reasons: reasons.map((reason) => {
      const record = cleared.find((candidate) => candidate.reasonKey === reason);
      return {
        reasonKey: reason,
        reasonCode: reviewReasonCode(reason),
        class: classifyReviewReason(reason),
        cleared: record ? { note: record.note, actorUserId: record.actorUserId, clearedAt: record.clearedAt } : null,
      };
    }),
    remaining,
  };
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const user = await getRequestUser(request);
  if (!user) return refuse("AUTH_REQUIRED", 401);
  const { id } = await context.params;
  if (!COLLECTION_ID_PATTERN.test(id)) return refuse("COLLECTION_ID_INVALID", 400);
  const manifestDigest = new URL(request.url).searchParams.get("manifestDigest") ?? "";
  if (!SHA256.test(manifestDigest)) return refuse("REVIEW_CLEARANCE_INVALID", 400);
  const access = await resolveActingWorkspace(request, user);
  if (!access.ok) return refuse(access.code, access.status);
  const { membership } = access;
  const scopeRefusal = await memberCollectionScopeRefusal(
    { workspaceKey: membership.workspaceId, userId: user.id, workspaceRole: membership.role }, id, manifestDigest,
  );
  if (scopeRefusal) return refuse(scopeRefusal.code, scopeRefusal.status);
  const stored = await loadStored(membership.workspaceId, id, manifestDigest);
  if (!stored.ok) return stored.response;
  const view = await describe(membership.workspaceId, id, stored.json);
  if (view.manifestDigest !== manifestDigest) return refuse("WORLD_CANDIDATE_NOT_PROMOTABLE", 422);
  return NextResponse.json({ code: "OK", collectionId: id, ...view }, { headers: NO_STORE });
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(contentLength) || contentLength > BATCH_BODY_LIMIT) return refuse("REVIEW_CLEARANCE_TOO_LARGE", 413);
  const user = await getRequestUser(request);
  if (!user) return refuse("AUTH_REQUIRED", 401);
  const { id } = await context.params;
  if (!COLLECTION_ID_PATTERN.test(id)) return refuse("COLLECTION_ID_INVALID", 400);
  let body: { manifestDigest?: unknown; reasonKey?: unknown; reasonKeys?: unknown; note?: unknown };
  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return refuse("INVALID_JSON", 400);
  }
  // The content-length header is not always set (notably by the in-process
  // Request used in tests), so measure the body that actually arrived.
  if (new TextEncoder().encode(rawBody).length > BATCH_BODY_LIMIT) {
    return refuse("REVIEW_CLEARANCE_TOO_LARGE", 413);
  }
  try {
    body = JSON.parse(rawBody) as typeof body;
  } catch {
    return refuse("INVALID_JSON", 400);
  }
  const manifestDigest = typeof body?.manifestDigest === "string" ? body.manifestDigest : "";
  const note = normaliseClearanceNote(body?.note);
  // A batch names its reasons; a single decision names one. The shape is
  // decided by the body, not by a flag, so a client cannot smuggle a batch
  // through the single path or the other way round.
  const batch = body !== null && typeof body === "object" && "reasonKeys" in body && body.reasonKeys !== undefined;
  const reasonKeys = batch && Array.isArray(body.reasonKeys) ? (body.reasonKeys as unknown[]) : [];
  const reasonKey = !batch && typeof body?.reasonKey === "string" ? body.reasonKey : "";
  if (!SHA256.test(manifestDigest) || note === null) return refuse("REVIEW_CLEARANCE_INVALID", 400);
  if (batch) {
    if (!Array.isArray(body.reasonKeys) || reasonKeys.some((key) => typeof key !== "string" || key.length === 0 || key.length > 500)) {
      return refuse("REVIEW_CLEARANCE_INVALID", 400);
    }
  } else if (reasonKey.length === 0 || reasonKey.length > 500) {
    return refuse("REVIEW_CLEARANCE_INVALID", 400);
  }

  const access = await resolveActingWorkspace(request, user);
  if (!access.ok) return refuse(access.code, access.status);
  const { membership } = access;
  const productAccess = await authorizeWorldActivation(membership.workspaceId, user.id, membership.role, id, manifestDigest);
  if (!productAccess.ok) return refuse(productAccess.code, productAccess.status);
  if (membership.role !== "owner" && membership.role !== "admin" && membership.role !== "member") {
    return refuse("REVIEW_CLEARANCE_ROLE_REQUIRED", 403);
  }
  const scopeRefusal = await memberCollectionScopeRefusal(
    { workspaceKey: membership.workspaceId, userId: user.id, workspaceRole: membership.role }, id, manifestDigest,
  );
  if (scopeRefusal) return refuse(scopeRefusal.code, scopeRefusal.status);

  const stored = await loadStored(membership.workspaceId, id, manifestDigest);
  if (!stored.ok) return stored.response;
  const artifact = validateReviewableCollectionArtifact(stored.json, id);
  if (!artifact || artifact.manifestDigest !== manifestDigest) return refuse("WORLD_CANDIDATE_NOT_PROMOTABLE", 422);
  if (batch) {
    const refusal = batchClearanceRefusal(gateArtifactOf(artifact), reasonKeys as string[]);
    if (refusal) return refuse(refusal, 422);
  } else {
    const refusal = clearanceTargetRefusal(gateArtifactOf(artifact), reasonKey);
    if (refusal) return refuse(refusal, 422);
  }

  // The same re-check the promote route makes before it writes: a revoke or role change in between resolves differently.
  const currentUser = await getRequestUser(request);
  if (!currentUser || currentUser.id !== user.id) return refuse("AUTHORIZATION_CHANGED_RETRY", 403);
  const currentAccess = await revalidateActingWorkspace(request, currentUser, membership);
  if (!currentAccess.ok) return refuse(currentAccess.code, currentAccess.status);

  if (batch) {
    const recorded = await recordReviewClearances({
      workspaceKey: membership.workspaceId, collectionId: id, manifestDigest,
      reasonKeys: reasonKeys as string[], note, actorUserId: user.id,
    });
    const view = await describe(membership.workspaceId, id, stored.json);
    const clearances = recorded.recorded.map((entry) => ({
      reasonKey: entry.reasonKey, note: entry.record.note,
      actorUserId: entry.record.actorUserId, clearedAt: entry.record.clearedAt, replayed: entry.replayed,
    }));
    if (!recorded.ok) {
      return NextResponse.json({
        code: "CLEARANCE_BATCH_PARTIAL", collectionId: id,
        recorded: clearances, failed: recorded.failed, ...view,
      }, { status: 503, headers: NO_STORE });
    }
    const allReplayed = recorded.recorded.every((entry) => entry.replayed);
    return NextResponse.json({
      code: allReplayed ? "CLEARANCE_BATCH_ALREADY_RECORDED" : "CLEARANCE_BATCH_RECORDED",
      collectionId: id, clearances, ...view,
    }, { status: allReplayed ? 200 : 201, headers: NO_STORE });
  }

  const recorded = await recordReviewClearance({
    workspaceKey: membership.workspaceId, collectionId: id, manifestDigest, reasonKey, note, actorUserId: user.id,
  });
  if (!recorded.ok) return refuse(recorded.code, 503);
  const view = await describe(membership.workspaceId, id, stored.json);
  return NextResponse.json({
    code: recorded.replayed ? "CLEARANCE_ALREADY_RECORDED" : "CLEARANCE_RECORDED",
    collectionId: id,
    clearance: {
      reasonKey: recorded.record.reasonKey, note: recorded.record.note,
      actorUserId: recorded.record.actorUserId, clearedAt: recorded.record.clearedAt,
    },
    ...view,
  }, { status: recorded.replayed ? 200 : 201, headers: NO_STORE });
}
