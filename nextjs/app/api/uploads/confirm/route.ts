import { NextResponse } from "next/server";
import { authorizeFoundationRequest } from "@/lib/developer-auth";
import { uploadConnectionRefusal } from "@/lib/developer-store";
import { canAdmitCustomerSource } from "@/lib/customer-data-admission";
import { readBoundedJson } from "@/lib/enterprise-http";
import { authorizeFoundationSessionProduct } from "@/lib/self-service-trial";
import { DOCUMENT_ID_PATTERN } from "@/lib/immutable-keys";
import { verifySourceSignature } from "@/lib/magic-bytes";
import {
  headFoundationQuarantineObject,
  headFoundationQuarantineSignature,
  readR2SignerEnv,
} from "@/lib/r2-synthetic-canary";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "@/lib/supabase-admin";
import { assessTrialSourceReuse } from "@/lib/trial-source-risk";
import { readFoundationIntakeApproval } from "@/lib/compute-reservation";
import { readReadyUploadTriage } from "@/lib/intake-triage-server";
import { ATTEMPT_KEY_PATTERN, FILE_KEY_PATTERN, SHA256_DIGEST_PATTERN } from "@/lib/intake-approval";
import { intakePricingFingerprint } from "@/lib/usage-pricing";
import { recordSourceDisplayName } from "@/lib/source-display-name";
import { INTAKE_TRIAGE_ROLLOUT_ENABLED } from "@/lib/intake-triage-rollout";
import { INTAKE_APPROVAL_ROLLOUT_ENABLED } from "@/lib/intake-approval-rollout";
import { memberSourcesRefusal, type ScopeViewer } from "@/lib/member-source-scope";
import { recordSourceReplacement } from "@/lib/source-replacement";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };
const SOURCE_SHA256 = /^sha256:[a-f0-9]{64}$/;
// Identifiers and digests, plus the optional file name at up to 6 bytes a character when JSON-escaped.
const MAX_BODY = 4_096;

/*
 * Confirmation, as a check rather than an acknowledgement.
 *
 * It used to accept on the object's *existence*: a HEAD was issued, its status read, and the rest
 * of the response discarded. A truncated, substituted or mistyped transfer that returned 200 was
 * indistinguishable from a good one, and nothing linked the capability that was issued to the
 * object that would later be processed.
 *
 * Three facts are compared now, inside `confirm_foundation_intake_admission` so that the check is
 * atomic with the confirmation and cannot mark an admission confirmed and then refuse it:
 *
 *   - the stored byte count against what the capability reserved and charged for,
 *   - the stored content type against the one the capability was signed for,
 *   - the digest the browser computed over what it sent, recorded once and never overwritten.
 *
 * And one thing no longer happens: the object is not read. The abuse signal for free evaluation
 * needs a stable content digest, and the old way of getting one was for the application server to
 * download the source back through a 5 MiB-capped helper -- which put customer bytes on the
 * application server and refused every trial upload between 5 and 50 MiB with a 503 the workspace
 * reported as "needs review". The browser hashes what it sends, the CDR worker hashes what
 * arrives, and neither of them is this function.
 *
 * The RPC is called here rather than through `lib/intake-admission.ts` because the verification
 * and the confirmation are one statement now; splitting them across a helper would put a network
 * round trip between the check and the write it protects.
 */
const RPC_ERRORS: Array<[string, string, number]> = [
  ["foundation_intake_confirmation_not_found", "QUARANTINE_ADMISSION_NOT_FOUND", 409],
  ["foundation_intake_content_length_mismatch", "CONTENT_LENGTH_MISMATCH", 409],
  ["foundation_intake_observed_mime_mismatch", "OBSERVED_MIME_MISMATCH", 409],
  ["foundation_intake_source_digest_conflict", "SOURCE_DIGEST_CONFLICT", 409],
  ["foundation_intake_source_digest_invalid", "INVALID_SOURCE_DIGEST", 400],
];

/*
  The approval lineage is off (lib/intake-approval-rollout.ts): main dbe22b1e's confirmation,
  unchanged -- confirm_foundation_intake_admission, which production has today.
*/
async function confirmLegacyAdmission(value: {
  workspaceKey: string;
  documentId: string;
  userId: string;
  sourceSha256: string | null;
  observedBytes: number | null;
  observedMime: string | null;
}) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "INTAKE_CONFIRMATION_NOT_CONFIGURED", status: 503 };
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, "/rest/v1/rpc/confirm_foundation_intake_admission", {
      method: "POST",
      body: JSON.stringify({
        p_workspace_key: value.workspaceKey,
        p_document_id: value.documentId,
        p_user_id: value.userId,
        p_source_sha256: value.sourceSha256,
        p_observed_bytes: value.observedBytes,
        p_observed_mime: value.observedMime,
      }),
    });
  } catch {
    return { ok: false as const, code: "INTAKE_CONFIRMATION_FAILED", status: 503 };
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { message?: unknown } | null;
    const message = typeof body?.message === "string" ? body.message : "";
    const mapped = RPC_ERRORS.find(([needle]) => message.includes(needle));
    return mapped
      ? { ok: false as const, code: mapped[1], status: mapped[2] }
      : { ok: false as const, code: "INTAKE_CONFIRMATION_FAILED", status: 503 };
  }
  const result = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!result || result.documentId !== value.documentId || result.status !== "confirmed"
    || typeof result.confirmedAt !== "string" || !Number.isFinite(Date.parse(result.confirmedAt))) {
    return { ok: false as const, code: "INTAKE_CONFIRMATION_RECEIPT_INVALID", status: 503 };
  }
  return { ok: true as const, result };
}

async function confirmAdmission(value: {
  workspaceKey: string; documentId: string; userId: string; attemptKey: string; scopeDigest: string; fileKey: string;
  sourceSha256: string | null; observedBytes: number | null; observedMime: string | null;
}) {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false as const, code: "INTAKE_CONFIRMATION_NOT_CONFIGURED", status: 503 };
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, "/rest/v1/rpc/confirm_foundation_intake_approved_upload", {
      method: "POST",
      body: JSON.stringify({
        p_workspace_key: value.workspaceKey, p_user_id: value.userId, p_attempt_key: value.attemptKey,
        p_scope_digest: value.scopeDigest, p_file_key: value.fileKey, p_document_id: value.documentId,
        p_source_sha256: value.sourceSha256, p_observed_bytes: value.observedBytes, p_observed_mime: value.observedMime,
      }),
    });
  } catch { return { ok: false as const, code: "INTAKE_CONFIRMATION_FAILED", status: 503 }; }
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { message?: unknown; code?: unknown } | null;
    const message = typeof body?.message === "string" ? body.message : "";
    // As approvalRpc: a function this database does not have means migration 20261003120000 was
    // not applied (runbook section 4), not a ledger outage.
    if (body?.code === "PGRST202" || body?.code === "42883") {
      return { ok: false as const, code: "INTAKE_APPROVAL_LINEAGE_UNAVAILABLE", status: 503 };
    }
    const mapped = RPC_ERRORS.find(([needle]) => message.includes(needle));
    return mapped ? { ok: false as const, code: mapped[1], status: mapped[2] }
      : { ok: false as const, code: "INTAKE_CONFIRMATION_FAILED", status: 503 };
  }
  const result = await response.json().catch(() => null) as Record<string, unknown> | null;
  const admission = result?.admission as Record<string, unknown> | null;
  const approvedFile = result?.approvedFile as Record<string, unknown> | null;
  if (!admission || admission.documentId !== value.documentId || admission.status !== "confirmed"
    || typeof admission.confirmedAt !== "string" || !Number.isFinite(Date.parse(admission.confirmedAt))
    || !approvedFile || approvedFile.fileKey !== value.fileKey || approvedFile.documentId !== value.documentId
    || approvedFile.fileState !== "confirmed") return { ok: false as const, code: "INTAKE_CONFIRMATION_RECEIPT_INVALID", status: 503 };
  return { ok: true as const, result: admission, approvedFile };
}

/*
  The optional `replacesDocumentId`: this confirmed upload is a new version of that one. Recorded
  after the bytes are confirmed, so an abandoned upload never marks anything as replaced. A refusal
  here is reported and does not undo the confirmation. Absent, the response is exactly what it was.
*/
async function statedReplacement(viewer: ScopeViewer, documentId: string, replacesDocumentId: unknown) {
  if (replacesDocumentId === undefined) return {};
  // A member may only supersede a source within their own scope.
  if (typeof replacesDocumentId === "string" && DOCUMENT_ID_PATTERN.test(replacesDocumentId)
    && await memberSourcesRefusal(viewer, [replacesDocumentId])) {
    return { replacement: { recorded: false as const, code: "REPLACEMENT_TARGET_NOT_FOUND" as const } };
  }
  return { replacement: await recordSourceReplacement({
    workspaceKey: viewer.workspaceKey, documentId, replacesDocumentId, userId: viewer.userId,
  }) };
}

export async function POST(request: Request) {
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(declaredLength) || declaredLength > MAX_BODY) {
    return NextResponse.json({ code: "UPLOAD_CONFIRM_REQUEST_TOO_LARGE" }, { status: 413, headers });
  }
  const auth = await authorizeFoundationRequest(request, "documents:intake", "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers });

  const parsed = await readBoundedJson(request, MAX_BODY);
  if (!parsed.ok) return NextResponse.json(
    { code: parsed.code === "REQUEST_TOO_LARGE" ? "UPLOAD_CONFIRM_REQUEST_TOO_LARGE" : "UPLOAD_CONFIRM_BODY_INVALID" },
    { status: parsed.status, headers },
  );
  const body = parsed.value as {
    documentId?: unknown; sourceSha256?: unknown; attemptKey?: unknown; scopeDigest?: unknown; fileKey?: unknown;
    connectionId?: unknown; replacesDocumentId?: unknown;
    /*
      Optional, s59 P1-3b: the file's name, recorded after confirmation so a citation can name it.
      A file name is customer content and may be personal data: /privacy and /subprocessors must say
      so before a Tavonel client sends it (the web switch is off). A bad value is ignored, never a refusal.
    */
    displayFilename?: unknown;
  };
  const documentId = typeof body.documentId === "string" ? body.documentId : "";
  if (!DOCUMENT_ID_PATTERN.test(documentId)) {
    return NextResponse.json({ code: "UPLOAD_CONFIRM_BODY_INVALID" }, { status: 400, headers });
  }
  // A malformed digest is refused rather than dropped. The approved manifest below binds every
  // file to its content digest, so a missing digest cannot confirm a paid upload either.
  if (body.sourceSha256 !== undefined
    && (typeof body.sourceSha256 !== "string" || !SOURCE_SHA256.test(body.sourceSha256))) {
    return NextResponse.json({ code: "INVALID_SOURCE_DIGEST" }, { status: 400, headers });
  }
  const sourceSha256 = typeof body.sourceSha256 === "string" ? body.sourceSha256 : null;
  // Same rule as the capability: a revoked or paused connection confirms nothing more.
  const connection = await uploadConnectionRefusal(auth.principal.workspaceKey, body.connectionId);
  if (connection) return NextResponse.json({ code: connection.code }, { status: connection.status, headers });
  if (!INTAKE_APPROVAL_ROLLOUT_ENABLED) {
    return confirmLegacy(auth.principal, documentId, sourceSha256, body.displayFilename, body.replacesDocumentId);
  }
  const attemptKey = typeof body.attemptKey === "string" ? body.attemptKey : "";
  const scopeDigest = typeof body.scopeDigest === "string" ? body.scopeDigest : "";
  const fileKey = typeof body.fileKey === "string" ? body.fileKey : "";
  if (!ATTEMPT_KEY_PATTERN.test(attemptKey) || !SHA256_DIGEST_PATTERN.test(scopeDigest) || !FILE_KEY_PATTERN.test(fileKey)) {
    return NextResponse.json({ code: "INTAKE_APPROVAL_REQUIRED" }, { status: 428, headers });
  }
  const approval = await readFoundationIntakeApproval({
    workspaceKey: auth.principal.workspaceKey, userId: auth.principal.userId, attemptKey,
  });
  if (!approval.ok) return NextResponse.json({ code: approval.code }, { status: approval.status, headers });
  const hasTriageLineage = [approval.result.triageReceiptId, approval.result.triageVersion,
    approval.result.triageInventoryDigest, approval.result.configurationRevision]
    .some((value) => value !== null && value !== undefined);
  if (hasTriageLineage && !INTAKE_TRIAGE_ROLLOUT_ENABLED) {
    return NextResponse.json({ code: "INTAKE_TRIAGE_ROLLOUT_DISABLED" }, { status: 503, headers });
  }
  if (INTAKE_TRIAGE_ROLLOUT_ENABLED && (!approval.result.triageReceiptId || approval.result.triageVersion !== "tavonel-intake-triage-v1"
    || !approval.result.triageInventoryDigest || !approval.result.configurationRevision)) {
    return NextResponse.json({ code: "INTAKE_RETRIAGE_REQUIRED" }, { status: 409, headers });
  }
  if (approval.result.pricingFingerprint !== await intakePricingFingerprint()) {
    return NextResponse.json({ code: "INTAKE_PRICE_STALE" }, { status: 409, headers });
  }
  const approvedFile = approval.result.files.find((file) => file.fileKey === fileKey);
  if (!approvedFile || approvedFile.documentId !== documentId || approval.result.scopeDigest !== scopeDigest
    || approvedFile.contentSha256 !== sourceSha256) {
    return NextResponse.json({ code: "INTAKE_APPROVAL_SCOPE_MISMATCH" }, { status: 409, headers });
  }
  let sourceEntry: { byteLength: number; mimeType: string; contentSha256: string } = approvedFile;
  let objectVersion: string | null = null;
  if (INTAKE_TRIAGE_ROLLOUT_ENABLED) {
    const triage = await readReadyUploadTriage({
      workspaceKey: auth.principal.workspaceKey,
      userId: auth.principal.userId,
      receiptId: approval.result.triageReceiptId!,
    });
    if (!triage.ok) return NextResponse.json({ code: triage.code }, { status: triage.status, headers });
    const observed = triage.result.entries.find((entry) => entry.fileKey === fileKey);
    const binding = triage.result.receipt.fileBindings.find((item) => item.fileKey === fileKey);
    if (triage.result.receipt.inventoryDigest !== approval.result.triageInventoryDigest
      || triage.result.receipt.configurationRevision !== approval.result.configurationRevision
      || !observed || observed.contentSha256 !== approvedFile.contentSha256
      || !binding || binding.documentId !== documentId || typeof binding.objectVersion !== "string"
      || binding.objectVersion.length < 1) {
      return NextResponse.json({ code: "INTAKE_RETRIAGE_REQUIRED" }, { status: 409, headers });
    }
    sourceEntry = observed;
    objectVersion = binding.objectVersion;
  }

  // Approval may be revoked after a short-lived capability was issued.
  if (!await canAdmitCustomerSource(auth.principal.workspaceKey, "direct_upload")) {
    return NextResponse.json({ code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE" }, { status: 403, headers });
  }

  const signer = readR2SignerEnv();
  if (!signer) return NextResponse.json({ code: "SIGNER_NOT_CONFIGURED" }, { status: 503, headers });
  const object = await headFoundationQuarantineObject(signer, auth.principal.workspaceKey, documentId);
  if (!object.ok) return NextResponse.json({ code: object.code }, { status: 503, headers });
  if (!object.exists) return NextResponse.json({ code: "QUARANTINE_OBJECT_NOT_FOUND" }, { status: 409, headers });
  if (object.sizeBytes !== sourceEntry.byteLength || object.contentType !== sourceEntry.mimeType
    || (objectVersion !== null && object.etag !== objectVersion)) {
    return NextResponse.json({ code: "INTAKE_TRIAGE_OBJECT_CHANGED" }, { status: 409, headers });
  }

  /*
   * What arrived, checked against what was claimed (blueprint §36, S-66).
   *
   * `object.contentType` is not independent evidence: the presigned PUT was signed for the type
   * the browser declared, so R2 is echoing the client's own claim back. Until now nothing in the
   * pipeline had looked at the file at all, and a `.pdf` that was really an archive, a script or
   * an HTML page was admitted, charged for and handed to the sanitizer as a PDF.
   *
   * 512 bytes, not the object. The full read that used to live here was removed because it put
   * customer bytes on the application server behind a 5 MiB cap that refused half of what intake
   * admits; a fixed 512-byte prefix has neither problem, and the signature is in the first 8.
   *
   * Fail closed on an unreadable prefix. "The check could not run" and "the check passed" must
   * never produce the same confirmation.
   */
  const signature = await headFoundationQuarantineSignature(
    signer,
    auth.principal.workspaceKey,
    documentId,
  );
  if (!signature.ok) return NextResponse.json({ code: signature.code }, { status: 503, headers });
  if (!signature.exists) {
    return NextResponse.json({ code: "QUARANTINE_OBJECT_NOT_FOUND" }, { status: 409, headers });
  }
  const verdict = verifySourceSignature(object.contentType, signature.bytes);
  if (!verdict.ok) return NextResponse.json({ code: verdict.code }, { status: 415, headers });

  /*
   * Exact-content reuse is evaluated only for free evaluation. Paid customers and the operator may
   * legitimately ingest the same source in separate workspaces and are never correlated by this
   * abuse ledger.
   *
   * It still runs before the admission is confirmed, as it always did -- what changed is only
   * where the digest comes from. A trial upload that carries no digest is refused: the gate is a
   * security control, and quietly skipping it for anyone who omits a field would be the cheapest
   * possible way around it.
   */
  const access = await authorizeFoundationSessionProduct(
    auth.principal.workspaceKey,
    auth.principal.userId,
    "observer",
  );
  if (!access.ok) return NextResponse.json({ code: access.code }, { status: access.status, headers });
  if (access.access.source === "trial") {
    if (!sourceSha256) {
      return NextResponse.json({ code: "SOURCE_DIGEST_REQUIRED" }, { status: 400, headers });
    }
    const assessed = await assessTrialSourceReuse({
      workspaceKey: auth.principal.workspaceKey,
      userId: auth.principal.userId,
      documentId,
      sourceSha256,
    });
    if (!assessed.ok) {
      return NextResponse.json(
        { code: assessed.code },
        {
          status: assessed.code === "TRIAL_SOURCE_REVIEW_REQUIRED" ? 429 : 503,
          headers: {
            ...headers,
            ...(assessed.code === "TRIAL_SOURCE_REVIEW_REQUIRED" ? { "Retry-After": "86400" } : {}),
          },
        },
      );
    }
  }

  const confirmed = await confirmAdmission({
    workspaceKey: auth.principal.workspaceKey,
    documentId,
    userId: auth.principal.userId,
    sourceSha256,
    observedBytes: object.sizeBytes,
    observedMime: object.contentType, attemptKey, scopeDigest, fileKey,
  });
  if (!confirmed.ok) return NextResponse.json({ code: confirmed.code }, { status: confirmed.status, headers });
  await recordSourceDisplayName(auth.principal.workspaceKey, documentId, body.displayFilename);

  const replacement = await statedReplacement(auth.principal, documentId, body.replacesDocumentId);
  return NextResponse.json({ code: "UPLOAD_CONFIRMED", result: confirmed.result, approvedFile: confirmed.approvedFile, ...replacement }, { headers });
}

/*
  main dbe22b1e's confirmation after the body is read, verbatim, for when the approval lineage is
  off: the digest may be absent (a page without a secure context cannot compute one) and is
  recorded as absent, and nothing is checked against an approval that does not exist.
*/
async function confirmLegacy(
  principal: ScopeViewer, documentId: string, sourceSha256: string | null,
  displayFilename: unknown, replacesDocumentId: unknown,
) {
  // Approval may be revoked after a short-lived capability was issued.
  if (!await canAdmitCustomerSource(principal.workspaceKey, "direct_upload")) {
    return NextResponse.json({ code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE" }, { status: 403, headers });
  }

  const signer = readR2SignerEnv();
  if (!signer) return NextResponse.json({ code: "SIGNER_NOT_CONFIGURED" }, { status: 503, headers });
  const object = await headFoundationQuarantineObject(signer, principal.workspaceKey, documentId);
  if (!object.ok) return NextResponse.json({ code: object.code }, { status: 503, headers });
  if (!object.exists) return NextResponse.json({ code: "QUARANTINE_OBJECT_NOT_FOUND" }, { status: 409, headers });

  // The 512-byte signature check, fail closed on an unreadable prefix (see POST above).
  const signature = await headFoundationQuarantineSignature(signer, principal.workspaceKey, documentId);
  if (!signature.ok) return NextResponse.json({ code: signature.code }, { status: 503, headers });
  if (!signature.exists) {
    return NextResponse.json({ code: "QUARANTINE_OBJECT_NOT_FOUND" }, { status: 409, headers });
  }
  const verdict = verifySourceSignature(object.contentType, signature.bytes);
  if (!verdict.ok) return NextResponse.json({ code: verdict.code }, { status: 415, headers });

  // Free evaluation's exact-content reuse gate, before the admission is confirmed (see POST above).
  const access = await authorizeFoundationSessionProduct(principal.workspaceKey, principal.userId, "observer");
  if (!access.ok) return NextResponse.json({ code: access.code }, { status: access.status, headers });
  if (access.access.source === "trial") {
    if (!sourceSha256) {
      return NextResponse.json({ code: "SOURCE_DIGEST_REQUIRED" }, { status: 400, headers });
    }
    const assessed = await assessTrialSourceReuse({
      workspaceKey: principal.workspaceKey,
      userId: principal.userId,
      documentId,
      sourceSha256,
    });
    if (!assessed.ok) {
      return NextResponse.json(
        { code: assessed.code },
        {
          status: assessed.code === "TRIAL_SOURCE_REVIEW_REQUIRED" ? 429 : 503,
          headers: {
            ...headers,
            ...(assessed.code === "TRIAL_SOURCE_REVIEW_REQUIRED" ? { "Retry-After": "86400" } : {}),
          },
        },
      );
    }
  }

  const confirmed = await confirmLegacyAdmission({
    workspaceKey: principal.workspaceKey,
    documentId,
    userId: principal.userId,
    sourceSha256,
    observedBytes: object.sizeBytes,
    observedMime: object.contentType,
  });
  if (!confirmed.ok) return NextResponse.json({ code: confirmed.code }, { status: confirmed.status, headers });
  await recordSourceDisplayName(principal.workspaceKey, documentId, displayFilename);

  const replacement = await statedReplacement(principal, documentId, replacesDocumentId);
  return NextResponse.json({ code: "UPLOAD_CONFIRMED", result: confirmed.result, ...replacement }, { headers });
}
