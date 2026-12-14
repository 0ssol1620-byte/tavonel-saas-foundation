import { createHash } from "node:crypto";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/**
 * Both spellings, because only one of them exists.
 *
 * This file was written against `ws_<id>`, and no workspace key in this deployment has ever had
 * that shape: `enterprise_workspaces.workspace_key`, `request_connector_source_deletion` and
 * every `pilot-` fixture agree on `pilot-<id>`. The consequence was silent and total --
 * `issueDeletionEvidence` returned DELETION_NOT_PROVEN for every real workspace, which is the
 * literal reason app/privacy notes that nothing calls it. Widening is additive: nothing that
 * passed before fails now, and the first drill that emits a receipt is the thing that proves it.
 */
const WORKSPACE_KEY = /^(?:ws_[a-z0-9]{8,64}|pilot-[A-Za-z0-9]{1,16})$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const REASON_CODE = /^[A-Z0-9_]{3,80}$/;

/*
  The direct-upload and part numbers restate shared/intakeCeiling.ts as literals on purpose: the
  database drill scripts import this file under plain Node (scripts/db/*.mjs), which cannot resolve
  the extensionless import a derivation needs. intake-ceiling-cross-tree.test.ts pins them to the
  active stage, so a ceiling change fails there rather than here.
*/
export const LARGE_DOCUMENT_POLICY = {
  schemaVersion: "tavonel.large_document_policy.v1",
  directUploadMaxBytes: 25 * 1024 * 1024,
  directUploadMaxPages: 200,
  splitSourceMaxBytes: 2 * 1024 * 1024 * 1024,
  splitSourceMaxPages: 10_000,
  splitPartMaxBytes: 25 * 1024 * 1024,
  splitPartMaxPages: 200,
  splitPartLimit: 256,
  acceptedMimeTypes: [
    "application/pdf",
    "image/png",
    "image/jpeg",
    "image/tiff",
  ],
} as const;

export type LargeDocumentAdmissionInput = {
  workspaceKey: string;
  documentId: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  pageCount: number;
  sourceSha256: string;
};

export type LargeDocumentAdmission =
  | { ok: false; code: string }
  | {
      ok: true;
      decision: "direct" | "split";
      schemaVersion: "tavonel.large_document_admission.v1";
      source: LargeDocumentAdmissionInput;
      parts: Array<{
        partId: string;
        firstPage: number;
        lastPage: number;
        objectSuffix: string;
        maxBytes: number;
        requiresByteVerification: true;
      }>;
      invariants: {
        sourceDigestRequired: true;
        preservePageOrder: true;
        rejectEncryptedOutput: true;
        recursivelySplitOversizeParts: true;
        compileOnlyAfterAllPartsReady: true;
      };
    };

function safePositiveInteger(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

export function planLargeDocumentAdmission(
  input: LargeDocumentAdmissionInput
): LargeDocumentAdmission {
  if (!WORKSPACE_KEY.test(input.workspaceKey) || !UUID.test(input.documentId)) {
    return { ok: false, code: "DOCUMENT_IDENTITY_INVALID" };
  }
  if (
    !input.fileName ||
    input.fileName.length > 255 ||
    /[\\/\0]/.test(input.fileName)
  ) {
    return { ok: false, code: "FILE_NAME_INVALID" };
  }
  if (
    !LARGE_DOCUMENT_POLICY.acceptedMimeTypes.includes(input.mimeType as never)
  ) {
    return { ok: false, code: "MIME_TYPE_UNSUPPORTED" };
  }
  if (
    !safePositiveInteger(input.byteSize) ||
    !safePositiveInteger(input.pageCount) ||
    !SHA256.test(input.sourceSha256)
  ) {
    return { ok: false, code: "SOURCE_METADATA_INVALID" };
  }

  const direct =
    input.byteSize <= LARGE_DOCUMENT_POLICY.directUploadMaxBytes &&
    input.pageCount <= LARGE_DOCUMENT_POLICY.directUploadMaxPages;
  if (!direct && input.mimeType !== "application/pdf") {
    return { ok: false, code: "NON_PDF_SPLIT_UNSUPPORTED" };
  }
  if (input.byteSize > LARGE_DOCUMENT_POLICY.splitSourceMaxBytes) {
    return { ok: false, code: "SOURCE_TOO_LARGE" };
  }
  if (input.pageCount > LARGE_DOCUMENT_POLICY.splitSourceMaxPages) {
    return { ok: false, code: "SOURCE_TOO_MANY_PAGES" };
  }

  const averagePageBytes = Math.ceil(input.byteSize / input.pageCount);
  const estimatedBytePageLimit = Math.max(
    1,
    Math.floor(LARGE_DOCUMENT_POLICY.splitPartMaxBytes / averagePageBytes)
  );
  const pagesPerPart = direct
    ? input.pageCount
    : Math.min(LARGE_DOCUMENT_POLICY.splitPartMaxPages, estimatedBytePageLimit);
  const partCount = Math.ceil(input.pageCount / pagesPerPart);
  if (partCount > LARGE_DOCUMENT_POLICY.splitPartLimit) {
    return { ok: false, code: "SPLIT_PART_LIMIT_EXCEEDED" };
  }
  const extension = {
    "application/pdf": "pdf",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/tiff": "tiff",
  }[input.mimeType];

  const parts = Array.from({ length: partCount }, (_, index) => {
    const ordinal = String(index + 1).padStart(4, "0");
    const firstPage = index * pagesPerPart + 1;
    return {
      partId: `part-${ordinal}`,
      firstPage,
      lastPage: Math.min(input.pageCount, firstPage + pagesPerPart - 1),
      objectSuffix: `parts/${ordinal}.${extension}`,
      maxBytes: LARGE_DOCUMENT_POLICY.splitPartMaxBytes,
      requiresByteVerification: true as const,
    };
  });

  return {
    ok: true,
    decision: direct ? "direct" : "split",
    schemaVersion: "tavonel.large_document_admission.v1",
    source: input,
    parts,
    invariants: {
      sourceDigestRequired: true,
      preservePageOrder: true,
      rejectEncryptedOutput: true,
      recursivelySplitOversizeParts: true,
      compileOnlyAfterAllPartsReady: true,
    },
  };
}

const RELEASE_REASONS = new Set([
  "OCR_SOURCE_MISSING",
  "OCR_SOURCE_EMPTY",
  "OCR_TIMEOUT_OR_NETWORK",
  "OCR_HTTP_UNAVAILABLE",
  "OCR_HTTP_REJECTED",
  "OCR_RESPONSE_NOT_JSON",
  "OCR_RESPONSE_INVALID",
  "OCR_PERSISTED_RESULT_INVALID",
  "OCR_RESULT_WRITE_FAILED",
  "OCR_PAGES_INCOMPLETE",
  "OCR_LOW_TEXT_YIELD",
  "CDR_TERMINAL_FAILURE",
  "MALWARE_REJECTED",
  "SPLIT_TERMINAL_FAILURE",
  "OPERATOR_REVIEW_REQUIRED",
]);

export function buildCreditRelease(input: {
  workspaceKey: string;
  documentId: string;
  terminalState: "failed_terminal" | "operator_review";
  reasonCode: string;
}) {
  if (
    !WORKSPACE_KEY.test(input.workspaceKey) ||
    !UUID.test(input.documentId) ||
    !REASON_CODE.test(input.reasonCode) ||
    !RELEASE_REASONS.has(input.reasonCode)
  ) {
    return { ok: false as const, code: "CREDIT_RELEASE_INVALID" };
  }
  const releaseKey = createHash("sha256")
    .update(
      `${input.workspaceKey}:${input.documentId}:${input.terminalState}:${input.reasonCode}`
    )
    .digest("hex");
  return {
    ok: true as const,
    settlement: {
      schemaVersion: "tavonel.credit_release.v1" as const,
      workspaceKey: input.workspaceKey,
      documentId: input.documentId,
      outcome: "released" as const,
      actualCredits: 0,
      reasonCode: input.reasonCode,
      releaseKey: `sha256:${releaseKey}`,
      retryPolicy: "new_reservation_required" as const,
    },
  };
}

export type DeletionEvidenceInput = {
  evidenceId: string;
  workspaceKey: string;
  requestedAt: string;
  completedAt: string;
  scope: "document" | "workspace" | "account";
  subjectId: string;
  deletedObjectCount: number;
  deletedRowCount: number;
  storageListingEmpty: boolean;
  databaseLookupEmpty: boolean;
  backupExpiryRecorded: boolean;
  auditDigest: string;
};

function validTimeOrder(start: string, end: string) {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  return Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs;
}

export function issueDeletionEvidence(input: DeletionEvidenceInput) {
  if (
    !UUID.test(input.evidenceId) ||
    !WORKSPACE_KEY.test(input.workspaceKey) ||
    !input.subjectId ||
    input.subjectId.length > 128 ||
    !validTimeOrder(input.requestedAt, input.completedAt) ||
    !Number.isSafeInteger(input.deletedObjectCount) ||
    input.deletedObjectCount < 0 ||
    !Number.isSafeInteger(input.deletedRowCount) ||
    input.deletedRowCount < 0 ||
    !input.storageListingEmpty ||
    !input.databaseLookupEmpty ||
    !input.backupExpiryRecorded ||
    !SHA256.test(input.auditDigest)
  ) {
    return { ok: false as const, code: "DELETION_NOT_PROVEN" };
  }
  return {
    ok: true as const,
    evidence: {
      schemaVersion: "tavonel.deletion_evidence.v1" as const,
      ...input,
      outcome: "verified_deleted" as const,
    },
  };
}

export type RestoreDrillEvidenceInput = {
  evidenceId: string;
  backupId: string;
  snapshotAt: string;
  startedAt: string;
  completedAt: string;
  isolatedDestination: boolean;
  sourceManifestDigest: string;
  restoredManifestDigest: string;
  expectedRowCount: number;
  restoredRowCount: number;
  integrityChecksPassed: number;
  cleanupCompletedAt: string;
};

export function issueRestoreDrillEvidence(input: RestoreDrillEvidenceInput) {
  const completedMs = Date.parse(input.completedAt);
  const cleanupMs = Date.parse(input.cleanupCompletedAt);
  if (
    !UUID.test(input.evidenceId) ||
    !input.backupId ||
    input.backupId.length > 128 ||
    !validTimeOrder(input.startedAt, input.completedAt) ||
    !Number.isFinite(Date.parse(input.snapshotAt)) ||
    !input.isolatedDestination ||
    !SHA256.test(input.sourceManifestDigest) ||
    input.sourceManifestDigest !== input.restoredManifestDigest ||
    !Number.isSafeInteger(input.expectedRowCount) ||
    input.expectedRowCount < 0 ||
    input.restoredRowCount !== input.expectedRowCount ||
    !Number.isSafeInteger(input.integrityChecksPassed) ||
    input.integrityChecksPassed < 1 ||
    !Number.isFinite(cleanupMs) ||
    cleanupMs < completedMs
  ) {
    return { ok: false as const, code: "RESTORE_NOT_PROVEN" };
  }
  return {
    ok: true as const,
    evidence: {
      schemaVersion: "tavonel.restore_drill.v1" as const,
      ...input,
      outcome: "verified_restored" as const,
      recoveryTimeSeconds: Math.ceil(
        (completedMs - Date.parse(input.startedAt)) / 1000
      ),
    },
  };
}

type AlertInput = {
  alertId: string;
  kind: "incident" | "cost";
  severity: "info" | "warning" | "critical";
  service: "web" | "supabase" | "r2" | "cdr" | "runpod" | "billing";
  summary: string;
  observedAt: string;
  currentValue?: number;
  thresholdValue?: number;
  unit?: "usd" | "percent" | "count" | "seconds";
  runbookUrl: string;
};

export function buildOperationsAlert(input: AlertInput) {
  const hasMetric =
    input.currentValue !== undefined ||
    input.thresholdValue !== undefined ||
    input.unit !== undefined;
  if (
    !UUID.test(input.alertId) ||
    input.summary.length < 8 ||
    input.summary.length > 240 ||
    !Number.isFinite(Date.parse(input.observedAt)) ||
    !input.runbookUrl.startsWith("https://") ||
    (input.kind === "cost" && (!hasMetric || input.unit !== "usd")) ||
    (hasMetric &&
      (!Number.isFinite(input.currentValue) ||
        !Number.isFinite(input.thresholdValue) ||
        !input.unit))
  ) {
    return { ok: false as const, code: "ALERT_PAYLOAD_INVALID" as const };
  }
  const dedupeKey = createHash("sha256")
    .update(`${input.kind}:${input.service}:${input.summary}`)
    .digest("hex")
    .slice(0, 24);
  return {
    ok: true as const,
    payload: {
      schemaVersion: "tavonel.operations_alert.v1" as const,
      ...input,
      dedupeKey,
      containsCredentials: false as const,
    },
  };
}

/** Repeat of the same trigger inside this window is suppressed, not re-sent. */
export const OPERATIONS_ALERT_DEDUPE_WINDOW_MS = 5 * 60_000;

// ponytail: counters and the dedupe window live in one process. On Vercel that
// means per-instance, so a fanned-out trigger can page twice; move both to the
// alerts table or KV when more than one instance raises the same alert.
const alertCounters = {
  delivered: 0,
  suppressed: 0,
  unconfigured: 0,
  failed: 0,
  invalid: 0,
};
const alertLastSentAt = new Map<string, number>();

/**
 * An unconfigured receiver is a standing state, not an event. While the founder-held
 * OPERATIONS_ALERT_WEBHOOK_URL is unset, stderr is the only place an alert is visible, so every
 * distinct alert (dedupeKey) is logged; only the same alert repeating is held to one line per
 * process per hour, carrying how many repeats it swallowed. Every alert is counted.
 */
export const ALERT_RECEIVER_UNCONFIGURED_LOG_INTERVAL_MS = 60 * 60_000;
const unconfiguredLogged = new Map<string, { at: number; since: number }>();

export function operationsAlertCounters() {
  return { ...alertCounters };
}

export function resetOperationsAlertDelivery() {
  alertLastSentAt.clear();
  unconfiguredLogged.clear();
  for (const key of Object.keys(alertCounters) as (keyof typeof alertCounters)[])
    alertCounters[key] = 0;
}

export type AlertDelivery =
  | { ok: true; code: "ALERT_DELIVERED" | "ALERT_SUPPRESSED_DUPLICATE"; dedupeKey: string }
  | { ok: false; code: "ALERT_PAYLOAD_INVALID" }
  | {
      ok: false;
      code: "ALERT_RECEIVER_UNCONFIGURED" | "ALERT_DELIVERY_FAILED";
      dedupeKey: string;
    };

/**
 * Posts a `tavonel.operations_alert.v1` envelope to the single incoming webhook
 * named by `OPERATIONS_ALERT_WEBHOOK_URL`. Every outcome except a real 2xx is a
 * counted failure written to stderr — an unconfigured receiver never reads as a
 * delivered alert. The URL itself is never logged.
 */
export async function deliverOperationsAlert(
  input: AlertInput,
  now: number = Date.now()
): Promise<AlertDelivery> {
  const built = buildOperationsAlert(input);
  if (!built.ok) {
    alertCounters.invalid += 1;
    console.error(
      JSON.stringify({ event: "operations_alert", code: built.code })
    );
    return built;
  }
  const { payload } = built;
  const { dedupeKey } = payload;
  const receipt = {
    event: "operations_alert",
    dedupeKey,
    severity: payload.severity,
    service: payload.service,
    summary: payload.summary,
    runbookUrl: payload.runbookUrl,
  };

  const webhookUrl = process.env.OPERATIONS_ALERT_WEBHOOK_URL;
  if (!webhookUrl?.startsWith("https://")) {
    alertCounters.unconfigured += 1;
    const logged = unconfiguredLogged.get(dedupeKey);
    if (logged && now - logged.at < ALERT_RECEIVER_UNCONFIGURED_LOG_INTERVAL_MS) {
      logged.since += 1;
    } else {
      console.error(
        JSON.stringify({
          ...receipt,
          code: "ALERT_RECEIVER_UNCONFIGURED",
          unconfiguredSinceLastLog: (logged?.since ?? 0) + 1,
        })
      );
      // ponytail: one entry per distinct alert, pruned when the map passes 1,000 (an hour-old
      // entry with no repeats carries nothing worth keeping).
      if (unconfiguredLogged.size >= 1_000)
        for (const [key, entry] of unconfiguredLogged)
          if (now - entry.at >= ALERT_RECEIVER_UNCONFIGURED_LOG_INTERVAL_MS) unconfiguredLogged.delete(key);
      unconfiguredLogged.set(dedupeKey, { at: now, since: 0 });
    }
    return { ok: false, code: "ALERT_RECEIVER_UNCONFIGURED", dedupeKey };
  }

  for (const [key, sentAt] of alertLastSentAt)
    if (now - sentAt >= OPERATIONS_ALERT_DEDUPE_WINDOW_MS)
      alertLastSentAt.delete(key);
  if (alertLastSentAt.has(dedupeKey)) {
    alertCounters.suppressed += 1;
    return { ok: true, code: "ALERT_SUPPRESSED_DUPLICATE", dedupeKey };
  }

  let status = 0;
  try {
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({
        text: `[${payload.severity}] ${payload.service}: ${payload.summary} — ${payload.runbookUrl}`,
        ...payload,
      }),
    });
    status = response.status;
  } catch {
    status = 0;
  }
  if (status < 200 || status > 299) {
    alertCounters.failed += 1;
    console.error(
      JSON.stringify({ ...receipt, code: "ALERT_DELIVERY_FAILED", status })
    );
    return { ok: false, code: "ALERT_DELIVERY_FAILED", dedupeKey };
  }
  alertLastSentAt.set(dedupeKey, now);
  alertCounters.delivered += 1;
  return { ok: true, code: "ALERT_DELIVERED", dedupeKey };
}

export function validateHumanChangeEvidence(input: {
  changeId: string;
  action: "promotion" | "rollback";
  workspaceKey: string;
  requesterId: string;
  approverId: string;
  reason: string;
  candidateDigest: string;
  previousWorldDigest: string;
  resultingWorldDigest: string;
  approvedAt: string;
}) {
  return (
    UUID.test(input.changeId) &&
    WORKSPACE_KEY.test(input.workspaceKey) &&
    input.requesterId.length >= 3 &&
    input.approverId.length >= 3 &&
    input.requesterId !== input.approverId &&
    input.reason.length >= 12 &&
    input.reason.length <= 500 &&
    SHA256.test(input.candidateDigest) &&
    SHA256.test(input.previousWorldDigest) &&
    SHA256.test(input.resultingWorldDigest) &&
    Number.isFinite(Date.parse(input.approvedAt)) &&
    (input.action !== "rollback" ||
      input.resultingWorldDigest === input.previousWorldDigest)
  );
}
