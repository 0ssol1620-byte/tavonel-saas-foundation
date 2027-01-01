import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { activationPolicy } from "./activation-policy";
import { authorizeFoundationProduct } from "./billing-product-access";
import { authorizeBridgeRequest, requireBridgeAction, type BridgePrincipal } from "./bridge-auth";
import { connectPlansEnabled } from "./connect/connect-flags";
import { NO_STORE, connectNotFound, connectRefusal, connectStoreRefusal } from "./connect/connect-http";
import { isAcceptedConsentTextVersion } from "./connect/consent-versions";
import type { PlanItem } from "./connect/plan-quote";
import { settleFoundationCompute } from "./compute-reservation";
import { reserveUploadCompute } from "./compute-reservation-fit";
import { canAdmitCustomerSource } from "./customer-data-admission";
import { readBoundedJson } from "./enterprise-http";
import { readIngestPlan, parseConsents, type IngestFailure, type StoredPlan } from "./ingest-plans";
import { releaseFoundationIntake, reserveFoundationIntake } from "./intake-admission";
import { verifySourceSignature } from "./magic-bytes";
import { nativeTextExtension } from "../../shared/nativeTextInputs";
import { qualifiedDocumentInputs, validateQualifiedDocumentInput } from "./qualified-input";
import { presignFoundationQuarantinePut } from "./r2-presign";
import { headFoundationQuarantineObject, headFoundationQuarantineSignature, readR2SignerEnv } from "./r2-synthetic-canary";
import { deterministicSourceDocumentId } from "./source-intake";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";
import { intakePricingFingerprint, quoteIntakeFile, type IntakeFileQuote } from "./usage-pricing";

/*
  WO-CN-07, server half -- what a Bridge holding a grant calls to send the files a person approved, and to ask whether it may go on.
  Thin on purpose: every price, admission, reservation, signature and confirmation is the code the browser's own upload already runs
  (lib/intake-admission.ts, lib/compute-reservation.ts, lib/r2-presign.ts, lib/r2-synthetic-canary.ts, lib/magic-bytes.ts); what is new is
  the gate in front of it. The existing /uploads routes are untouched: they need a session or a developer key, and a Bridge credential is
  refused there by name (threat T-6).

  The gate, in order, for every call that touches an item (threat T-7, T-9, T-11, T-12, T-14, T-19, T-24):
    1. the grant may send files at all (route policy cloud_allowed and the upload action) -- a local-only grant has no upload action;
    2. the plan is the grant's own, and the grant is live now -- read from the database, never from the credential alone;
    3. the plan is approved and its approval has not run out;
    4. the item is one the person approved (an id the plan holds AND the approval lists) -- anything else is the same ITEM_NOT_FOUND;
    5. the person agreed to the item's route, on a text version this release accepts, recorded as a signed-in person's act;
    6. the approval still covers what is being sent: the approved items' own maximum credits, bytes and files do not pass what the
       approval charged the envelope, and the grant has not gone past its own limits.
  Only then does a call that spends (the capability) go on to: the sent size equal to the planned size (ITEM_CHANGED), the price still the
  one quoted (INTAKE_PRICE_STALE), the customer-data gate, an admission and a compute reservation that are the item's quote (or, for a file nobody counted, what the account has left under it), and
  -- last, because a revoke may land at any point before -- the grant read again before a URL is signed.

  Idempotency (T-24): the document id is derived from (grant, plan, item), so the same item is the same document and the ledger's own
  idempotency by document id answers a repeat with the first reservation; the same item under another grant, plan or item id is
  another document. A repeat never spends twice. Nothing is stored in this file: the admission and the compute reservation, both keyed by
  that document id, are the durable record of what was started, which is why this work order adds no table.

  No name, path or content is in any request, and none is invented: the file type is the plan's, the stored name is a placeholder of
  that type. Every export never throws; a refusal is `{ ok: false, code, status }` and every code is one a person or a Bridge reads.
*/

export const UPLOAD_BODY_MAX_BYTES = 1_024;
export const UPLOAD_URL_TTL_SECONDS = 300;

type Refusal = IngestFailure & { extra?: Record<string, unknown> };
const refuse = (code: string, status: number, reason?: string, extra?: Record<string, unknown>): Refusal => ({ ok: false, code, status, ...(reason ? { reason } : {}), ...(extra ? { extra } : {}) });
const UNAVAILABLE = refuse("UNAVAILABLE", 503);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SOURCE_SHA256 = /^sha256:[a-f0-9]{64}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const exactKeys = (v: Record<string, unknown>, allowed: readonly string[], required: readonly string[]) =>
  Object.keys(v).every((k) => allowed.includes(k)) && required.every((k) => k in v);
const isCloud = (route: PlanItem["route"]) => route === "cloud_native" || route === "cloud_ocr";

export type UploadDeps = {
  /** The price fingerprint now; a test pins it. */
  pricingFingerprint: () => Promise<string>;
};
const DEFAULT_DEPS: UploadDeps = { pricingFingerprint: () => intakePricingFingerprint() };

// ---- what a Bridge may say -----------------------------------------------------------------------------------------------

export type CapabilityInput = { planId: string; itemId: string; bytes: number };
export type ConfirmInput = { planId: string; itemId: string; sourceSha256: string | null };
export type ReleaseInput = { planId: string; itemId: string };
export type SyncInput = { planId: string | null; watch: boolean };

const planAndItem = (raw: Record<string, unknown>): { planId: string; itemId: string } | null =>
  typeof raw.planId === "string" && UUID.test(raw.planId) && typeof raw.itemId === "string" && ITEM_ID.test(raw.itemId) ? { planId: raw.planId, itemId: raw.itemId } : null;

/** The sent size is the Bridge's own re-stat of the file just before it asked (T-14); no name, path, type or content is a field. */
export function parseCapabilityInput(raw: unknown): CapabilityInput | null {
  if (!isRecord(raw) || !exactKeys(raw, ["planId", "itemId", "bytes"], ["planId", "itemId", "bytes"])) return null;
  const head = planAndItem(raw);
  return head && isCount(raw.bytes) && raw.bytes >= 1 ? { ...head, bytes: raw.bytes } : null;
}
export function parseConfirmInput(raw: unknown): ConfirmInput | null | "digest_invalid" {
  if (!isRecord(raw) || !exactKeys(raw, ["planId", "itemId", "sourceSha256"], ["planId", "itemId"])) return null;
  const head = planAndItem(raw);
  if (!head) return null;
  if (raw.sourceSha256 === undefined || raw.sourceSha256 === null) return { ...head, sourceSha256: null };
  return typeof raw.sourceSha256 === "string" && SOURCE_SHA256.test(raw.sourceSha256) ? { ...head, sourceSha256: raw.sourceSha256 } : "digest_invalid";
}
export function parseReleaseInput(raw: unknown): ReleaseInput | null {
  return isRecord(raw) && exactKeys(raw, ["planId", "itemId"], ["planId", "itemId"]) ? planAndItem(raw) : null;
}
export function parseSyncInput(raw: unknown): SyncInput | null {
  if (!isRecord(raw) || !exactKeys(raw, ["planId", "watch"], [])) return null;
  if (raw.planId !== undefined && raw.planId !== null && !(typeof raw.planId === "string" && UUID.test(raw.planId))) return null;
  if (raw.watch !== undefined && typeof raw.watch !== "boolean") return null;
  return { planId: typeof raw.planId === "string" ? raw.planId : null, watch: raw.watch === true };
}

// ---- the gate ------------------------------------------------------------------------------------------------------------

type Approval = { approvedItemIds: readonly string[]; consents: ReturnType<typeof parseConsents>; consentRecords: readonly Record<string, unknown>[] };
function approvalOf(stored: StoredPlan): Approval | null {
  const a = stored.approval;
  if (!isRecord(a) || !Array.isArray(a.approvedItemIds) || !a.approvedItemIds.every((id) => typeof id === "string") || !Array.isArray(a.consentRecords)) return null;
  // Consents this release cannot read (another text version, a missing key) are no consent: the plan is approved, the route is not agreed.
  return { approvedItemIds: a.approvedItemIds as string[], consents: parseConsents(a.consents), consentRecords: a.consentRecords.filter(isRecord) };
}

/** The item's route was agreed to by a signed-in person, on a text version this release accepts, for this plan and grant. */
function consentCovers(stored: StoredPlan, approval: Approval, route: "cloud_native" | "cloud_ocr"): boolean {
  return approval.consents !== null && approval.consents[route] === true && approval.consentRecords.some((r) =>
    r.kind === route && r.recordedBy === "signed_in_person" && isAcceptedConsentTextVersion(r.textVersion) && isCount(r.itemCount) && r.itemCount >= 1
    && r.grantId === stored.grantId && r.planId === stored.planId);
}

/** The approval charged the envelope for exactly these items; what they would cost now must not pass it (T-11). */
function envelopeProblem(stored: StoredPlan, approvedItems: readonly PlanItem[]): string | null {
  const g = stored.grant;
  let credits = 0;
  let bytes = 0;
  for (const item of approvedItems) {
    const quoted = quoteIntakeFile({ bytes: item.bytes, mimeType: item.mime.toLowerCase(), claimedPages: item.claimedPages, claimedBasis: item.claimedBasis });
    if (!quoted.ok) return "item_not_quotable";
    if (quoted.quote.maximumCredits > g.maxCreditsPerPlan) return "per_plan";
    credits += quoted.quote.maximumCredits;
    bytes += item.bytes;
  }
  if (approvedItems.length > stored.approvedFiles) return "files";
  if (bytes > stored.approvedBytes) return "bytes";
  if (credits > stored.approvedCredits) return "credits";
  if (g.usedFiles > g.maxFiles || g.usedCredits > g.maxCredits) return "grant";
  return null;
}

type Gated = { stored: StoredPlan; item: PlanItem; approvedItems: PlanItem[]; mime: string };

async function gate(principal: BridgePrincipal, planId: string, itemId: string): Promise<({ ok: true } & Gated) | Refusal> {
  if (!principal.actions.includes("upload_for_processing") || principal.routePolicy !== "cloud_allowed") return refuse("ROUTE_POLICY_LOCAL_ONLY", 403);
  const read = await readIngestPlan(principal.workspaceKey, planId, principal.grantId);
  if (!read.ok) return read;
  const stored = read.plan;
  if (!stored.grant.live) return refuse("GRANT_REVOKED", 401, "grant_not_live");
  // The database's own word on the grant, read now: the credential in hand is only as fresh as this request's first read.
  if (stored.grant.routePolicy !== "cloud_allowed" || !stored.grant.actions.includes("upload_for_processing")) return refuse("ROUTE_POLICY_LOCAL_ONLY", 403);
  if (stored.state === "withdrawn" || stored.state === "expired" || stored.expired) return refuse("PLAN_APPROVAL_EXPIRED", 409);
  if (stored.state !== "approved" && stored.state !== "transferring" && stored.state !== "paused") return refuse("NOT_APPROVED", 409);
  const approval = approvalOf(stored);
  if (approval === null) return refuse("NOT_APPROVED", 409, "approval_unreadable");
  const item = stored.plan.items.find((i) => i.itemId === itemId);
  if (!item || !approval.approvedItemIds.includes(itemId) || !isCloud(item.route)) return refuse("ITEM_NOT_FOUND", 404);
  if (!consentCovers(stored, approval, item.route as "cloud_native" | "cloud_ocr")) return refuse("ROUTE_CONSENT_MISSING", 403);
  const approvedItems = stored.plan.items.filter((i) => approval.approvedItemIds.includes(i.itemId) && isCloud(i.route));
  const problem = envelopeProblem(stored, approvedItems);
  if (problem !== null) return refuse("ENVELOPE_EXCEEDED", 409, problem);
  // The stored name is a placeholder of the plan's own type: the Bridge sent no name and none is invented.
  // A native text type is in no manifest row; the validator below still refuses it while its gate is off.
  const extension = nativeTextExtension(item.mime)
    ?? (Object.hasOwn(qualifiedDocumentInputs, item.mime) ? (qualifiedDocumentInputs as Record<string, readonly string[]>)[item.mime]?.[0] : undefined);
  const qualified = extension ? validateQualifiedDocumentInput({ originalFilename: `source${extension}`, declaredMimeType: item.mime }) : null;
  if (!qualified || !qualified.valid) return refuse("UNQUALIFIED_MIME", 400);
  return { ok: true, stored, item, approvedItems, mime: qualified.normalizedMimeType };
}

/** Namespaced by grant, plan and item: the same item is the same document; another grant's is another one (T-24). */
export async function uploadDocumentId(workspaceKey: string, grantId: string, planId: string, itemId: string): Promise<string> {
  const key = createHash("sha256").update(`tavonel-connect-upload\u001f${grantId}\u001f${planId}\u001f${itemId}`, "utf8").digest("hex");
  return deterministicSourceDocumentId(workspaceKey, key);
}
const objectKeyOf = (workspaceKey: string, documentId: string) => `quarantine/${workspaceKey}/${documentId}/source`;

// ---- capability ----------------------------------------------------------------------------------------------------------

/** Compute refusals that mean "the included pages or credits are used up": the plan pauses and the person upgrades (never an automatic overage). */
const ALLOWANCE_CODES: ReadonlySet<string> = new Set([
  "GPU_CREDITS_REQUIRED", "STUDIO_SUBSCRIPTION_REQUIRED", "SUBSCRIPTION_REQUIRED", "BILLING_ACCOUNT_REQUIRED", "TRIAL_PAGE_LIMIT_EXCEEDED",
]);
const ADMISSION_STATUS: Readonly<Record<string, [number, string]>> = {
  INTAKE_FILE_TOO_LARGE: [413, "SOURCE_EXCEEDS_PROCESSING_CEILING"],
  TRIAL_FILE_TOO_LARGE: [413, "TRIAL_FILE_TOO_LARGE"],
  INTAKE_RATE_LIMITED: [429, "INTAKE_RATE_LIMITED"],
  INTAKE_DAILY_QUOTA_EXCEEDED: [429, "INTAKE_DAILY_QUOTA_EXCEEDED"],
  TRIAL_FILE_LIMIT_EXCEEDED: [402, "TRIAL_FILE_LIMIT_EXCEEDED"],
  TRIAL_NOT_ACTIVE: [402, "TRIAL_NOT_ACTIVE"],
  STORAGE_ALLOWANCE_EXHAUSTED: [402, "STORAGE_ALLOWANCE_EXHAUSTED"],
  INTAKE_IDEMPOTENCY_CONFLICT: [409, "IDEMPOTENCY_CONFLICT"],
  SOURCE_DELETED: [409, "SOURCE_DELETED"],
};

/** Gives back what a capability started and will not finish. Best effort and in the safe direction: a hold that is not returned lapses with its own window. */
async function undo(workspaceKey: string, documentId: string, started: { compute: boolean; admissionUnconfirmed: boolean }, reasonCode: string) {
  if (started.compute) await settleFoundationCompute({ workspaceKey, documentId, outcome: "released", actualCredits: 0, reasonCode }).catch(() => null);
  if (started.admissionUnconfirmed) await releaseFoundationIntake({ workspaceKey, documentId, reasonCode }).catch(() => null);
}

export async function createUploadCapability(principal: BridgePrincipal, input: CapabilityInput, deps: UploadDeps = DEFAULT_DEPS) {
  const gated = await gate(principal, input.planId, input.itemId);
  if (!gated.ok) return gated;
  const { stored, item, mime } = gated;
  // T-14: the file is what the person approved, to the byte. A larger or smaller one is another file and goes back to the Bridge to re-plan.
  if (input.bytes !== item.bytes) return refuse("ITEM_CHANGED", 409, "size_differs");
  let fingerprint: string;
  try { fingerprint = await deps.pricingFingerprint(); } catch { return UNAVAILABLE; }
  // T-7: a price that moved since the quote the person saw is a new decision.
  if (stored.pricingFingerprint === null || stored.pricingFingerprint !== fingerprint) return refuse("INTAKE_PRICE_STALE", 409, "price_changed");
  // The same arguments the plan was quoted with, so the figure is the figure the person approved.
  const quoted = quoteIntakeFile({ bytes: item.bytes, mimeType: item.mime.toLowerCase(), claimedPages: item.claimedPages, claimedBasis: item.claimedBasis });
  if (!quoted.ok) return refuse(quoted.code === "SOURCE_EXCEEDS_PROCESSING_CEILING" ? quoted.code : "INPUT_INVALID", quoted.code === "SOURCE_EXCEEDS_PROCESSING_CEILING" ? 413 : 400);
  const quote: IntakeFileQuote = quoted.quote;

  const product = await authorizeFoundationProduct(principal.workspaceKey, principal.userId, "observer");
  if (!product.ok) return refuse(product.code, product.status);
  if (!await canAdmitCustomerSource(principal.workspaceKey, "direct_upload")) return refuse("CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE", 403);
  const signer = readR2SignerEnv();
  if (!signer) return refuse("SIGNER_NOT_CONFIGURED", 503);

  const documentId = await uploadDocumentId(principal.workspaceKey, principal.grantId, input.planId, input.itemId);
  const objectKey = objectKeyOf(principal.workspaceKey, documentId);
  const admission = await reserveFoundationIntake({
    workspaceKey: principal.workspaceKey, documentId, userId: principal.userId, objectKey, requestedBytes: item.bytes, declaredMimeType: mime,
  });
  if (!admission.ok) {
    const mapped = ADMISSION_STATUS[admission.code];
    return mapped ? refuse(mapped[1], mapped[0]) : refuse(admission.code, 503);
  }
  // A document that is already stored is not sent twice.
  if (admission.result.confirmed === true) return refuse("UPLOAD_ALREADY_STORED", 409);
  const unconfirmed = admission.result.confirmed === false;

  // Only a file with no usable count may be held below its quote, and never below the count the Bridge claimed.
  const uncounted = quote.pageBasis === "unknown";
  const compute = await reserveUploadCompute({
    workspaceKey: principal.workspaceKey, documentId, userId: principal.userId, ceilingPages: quote.approvedMaxPages,
    claimedPages: uncounted ? item.claimedPages ?? 1 : quote.approvedMaxPages,
  });
  if (!compute.ok) {
    await undo(principal.workspaceKey, documentId, { compute: false, admissionUnconfirmed: unconfirmed }, compute.code);
    if (ALLOWANCE_CODES.has(compute.code)) return refuse("NEEDS_ALLOWANCE", 402, "allowance_used", { requote: "new_plan" });
    const status = compute.code === "TRIAL_CAPACITY_REACHED" ? 429 : compute.code === "BILLING_HOLD" ? 402 : compute.code === "COMPUTE_IDEMPOTENCY_CONFLICT" ? 409 : 503;
    return refuse(compute.code, status);
  }
  // The reservation must be the item's own quote and no more: the envelope was charged these maxima at the person's approval.
  // An uncounted file's hold may be smaller (fitted to what the account has left), never larger.
  const { reservedCredits, maximumCredits } = compute.result;
  if (reservedCredits > quote.reservedCredits || maximumCredits > quote.maximumCredits
    || (!uncounted && (reservedCredits !== quote.reservedCredits || maximumCredits !== quote.maximumCredits))) {
    await undo(principal.workspaceKey, documentId, { compute: true, admissionUnconfirmed: unconfirmed }, "RESERVATION_OUTSIDE_APPROVAL");
    return refuse("ENVELOPE_EXCEEDED", 409, "reservation_differs");
  }

  // T-9, the other order: a revoke that landed while the reservations were made. Read the grant again before any URL is signed.
  const again = await readIngestPlan(principal.workspaceKey, input.planId, principal.grantId);
  if (!again.ok || !again.plan.grant.live) {
    await undo(principal.workspaceKey, documentId, { compute: true, admissionUnconfirmed: unconfirmed }, "GRANT_REVOKED");
    return again.ok ? refuse("GRANT_REVOKED", 401, "grant_not_live") : again;
  }

  const signed = presignFoundationQuarantinePut(signer, { key: objectKey, contentType: mime, contentLength: item.bytes, expiresInSeconds: UPLOAD_URL_TTL_SECONDS });
  if (!signed.ok) {
    await undo(principal.workspaceKey, documentId, { compute: true, admissionUnconfirmed: unconfirmed }, "SIGNER_FAILED");
    return refuse(signed.code, 503);
  }
  return {
    ok: true as const,
    body: {
      code: "QUALIFIED", itemId: input.itemId, documentId, uploadUrl: signed.uploadUrl, expiresInSeconds: UPLOAD_URL_TTL_SECONDS, contentLength: item.bytes,
      declaredMimeType: mime, replayed: admission.result.idempotentReplay === true && compute.result.idempotentReplay === true,
      computeReservation: { reservationId: compute.result.reservationId, reservedCredits: compute.result.reservedCredits, maximumCredits: compute.result.maximumCredits, expiresAt: compute.result.expiresAt },
    },
  };
}

// ---- confirm -------------------------------------------------------------------------------------------------------------

const CONFIRM_ERRORS: ReadonlyArray<readonly [string, string, number]> = [
  ["foundation_intake_confirmation_not_found", "QUARANTINE_ADMISSION_NOT_FOUND", 409],
  ["foundation_intake_content_length_mismatch", "CONTENT_LENGTH_MISMATCH", 409],
  ["foundation_intake_observed_mime_mismatch", "OBSERVED_MIME_MISMATCH", 409],
  ["foundation_intake_source_digest_conflict", "SOURCE_DIGEST_CONFLICT", 409],
  ["foundation_intake_source_digest_invalid", "INVALID_SOURCE_DIGEST", 400],
];

/*
  The same database function the browser's confirmation calls (confirm_foundation_intake_admission), with the same arguments. It is called here
  and not through lib/intake-admission.ts because the verification and the confirmation are one statement there; and not by importing the
  route's own helper because the existing upload routes are not edited.
*/
async function confirmAdmission(value: { workspaceKey: string; documentId: string; userId: string; sourceSha256: string; observedBytes: number; observedMime: string }) {
  const config = readSupabaseAdminConfig();
  if (!config) return refuse("INTAKE_CONFIRMATION_NOT_CONFIGURED", 503);
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, "/rest/v1/rpc/confirm_foundation_intake_admission", {
      method: "POST",
      body: JSON.stringify({
        p_workspace_key: value.workspaceKey, p_document_id: value.documentId, p_user_id: value.userId,
        p_source_sha256: value.sourceSha256, p_observed_bytes: value.observedBytes, p_observed_mime: value.observedMime,
      }),
    });
  } catch { return refuse("INTAKE_CONFIRMATION_FAILED", 503); }
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { message?: unknown } | null;
    const message = typeof body?.message === "string" ? body.message : "";
    const mapped = CONFIRM_ERRORS.find(([needle]) => message.includes(needle));
    return mapped ? refuse(mapped[1], mapped[2]) : refuse("INTAKE_CONFIRMATION_FAILED", 503);
  }
  const result = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!result || result.documentId !== value.documentId || result.status !== "confirmed" || typeof result.confirmedAt !== "string" || !Number.isFinite(Date.parse(result.confirmedAt))) {
    return refuse("INTAKE_CONFIRMATION_RECEIPT_INVALID", 503);
  }
  return { ok: true as const, confirmedAt: result.confirmedAt };
}

export async function confirmUpload(principal: BridgePrincipal, input: ConfirmInput) {
  // A digest of what was sent is part of the record, never optional for a Bridge: the one who hashed the file is the one who read it.
  if (input.sourceSha256 === null) return refuse("SOURCE_DIGEST_REQUIRED", 400);
  const gated = await gate(principal, input.planId, input.itemId);
  if (!gated.ok) return gated;
  const { item, mime } = gated;
  // No trial free-evaluation reuse gate (assessTrialSourceReuse) here: the gate admits paid and owner workspaces only, so a trial workspace never reaches confirm.
  if (!await canAdmitCustomerSource(principal.workspaceKey, "direct_upload")) return refuse("CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE", 403);
  const signer = readR2SignerEnv();
  if (!signer) return refuse("SIGNER_NOT_CONFIGURED", 503);
  const documentId = await uploadDocumentId(principal.workspaceKey, principal.grantId, input.planId, input.itemId);
  const object = await headFoundationQuarantineObject(signer, principal.workspaceKey, documentId);
  if (!object.ok) return refuse(object.code, 503);
  if (!object.exists) return refuse("QUARANTINE_OBJECT_NOT_FOUND", 409);
  // T-14: what arrived is what was approved. A size or a type other than the plan's is not confirmed, and not charged as if it were.
  if (object.sizeBytes !== item.bytes || object.contentType !== mime) return refuse("ITEM_CHANGED", 409, "object_differs");
  const signature = await headFoundationQuarantineSignature(signer, principal.workspaceKey, documentId);
  if (!signature.ok) return refuse(signature.code, 503);
  if (!signature.exists) return refuse("QUARANTINE_OBJECT_NOT_FOUND", 409);
  const verdict = verifySourceSignature(object.contentType, signature.bytes);
  if (!verdict.ok) return refuse(verdict.code, 415);
  const confirmed = await confirmAdmission({
    workspaceKey: principal.workspaceKey, documentId, userId: principal.userId, sourceSha256: input.sourceSha256, observedBytes: object.sizeBytes, observedMime: object.contentType,
  });
  if (!confirmed.ok) return confirmed;
  return { ok: true as const, body: { code: "UPLOAD_CONFIRMED", itemId: input.itemId, documentId, confirmedAt: confirmed.confirmedAt } };
}

// ---- release -------------------------------------------------------------------------------------------------------------

/** Gives back the hold of an item whose transfer failed. It never removes anything that was stored (T-19): a stored object is a 409. */
export async function releaseUpload(principal: BridgePrincipal, input: ReleaseInput) {
  const gated = await gate(principal, input.planId, input.itemId);
  if (!gated.ok) return gated;
  const signer = readR2SignerEnv();
  if (!signer) return refuse("SIGNER_NOT_CONFIGURED", 503);
  const documentId = await uploadDocumentId(principal.workspaceKey, principal.grantId, input.planId, input.itemId);
  const object = await headFoundationQuarantineObject(signer, principal.workspaceKey, documentId);
  if (!object.ok) return refuse(object.code, 503);
  if (object.exists) return refuse("UPLOAD_ALREADY_STORED", 409);
  const released = await settleFoundationCompute({ workspaceKey: principal.workspaceKey, documentId, outcome: "released", actualCredits: 0, reasonCode: "UPLOAD_TRANSFER_FAILED" });
  if (!released.ok) return refuse(released.code, 503);
  return { ok: true as const, body: { code: "UPLOAD_CREDITS_RELEASED", itemId: input.itemId } };
}

// ---- sync ----------------------------------------------------------------------------------------------------------------

/*
  The check a Bridge makes before it sends anything after a pause, a restart or a reconnect, and each cycle of a watch: is this computer still
  allowed, how much of its limit is left, and is the plan it holds still the one the person approved at the price they saw. Read-only: it
  reserves nothing, charges nothing and changes nothing. A revoked or expired grant never gets here (the credential is refused first).
*/
export async function syncStatus(principal: BridgePrincipal, input: SyncInput, deps: UploadDeps = DEFAULT_DEPS) {
  if (input.watch && !principal.actions.includes("watch")) return refuse("WATCH_NOT_ALLOWED", 403);
  const left = (limit: number, used: number) => Math.max(0, limit - used);
  const grant = {
    live: true, validUntil: principal.validUntil, routePolicy: principal.routePolicy,
    upload: principal.actions.includes("upload_for_processing") && principal.routePolicy === "cloud_allowed", watch: principal.actions.includes("watch"),
    envelopeLeft: {
      files: left(principal.envelope.maxFiles, principal.used.files), bytes: left(principal.envelope.maxTotalBytes, principal.used.totalBytes),
      credits: left(principal.envelope.maxCredits, principal.used.credits),
    },
  };
  if (input.planId === null) return { ok: true as const, body: { code: "SYNC_OK", grant, plan: null } };
  const read = await readIngestPlan(principal.workspaceKey, input.planId, principal.grantId);
  if (!read.ok) return read;
  if (!read.plan.grant.live) return refuse("GRANT_REVOKED", 401, "grant_not_live");
  const stored = read.plan;
  const approval = approvalOf(stored);
  const open = (stored.state === "approved" || stored.state === "transferring" || stored.state === "paused") && !stored.expired && approval !== null;
  let fingerprint: string;
  try { fingerprint = await deps.pricingFingerprint(); } catch { return UNAVAILABLE; }
  return {
    ok: true as const,
    body: {
      code: "SYNC_OK", grant,
      plan: {
        planId: stored.planId, state: stored.state, expired: stored.expired, mayUpload: open && grant.upload,
        approvedItemCount: open ? approval.approvedItemIds.length : 0,
        // A changed price means the plan's approval no longer stands for new capabilities: the Bridge submits a new plan and the person decides again.
        requote: open && stored.pricingFingerprint !== fingerprint,
      },
    },
  };
}

// ---- the routes ----------------------------------------------------------------------------------------------------------

export type UploadOp = "capability" | "confirm" | "release" | "sync";

const respond = (f: Refusal) => connectStoreRefusal(f.code, f.status, { ...(f.reason ? { reason: f.reason } : {}), ...(f.extra ?? {}) });

/**
 * One handler for the four routes. Flags off or outside the cohort: the 404 a missing route gives, before anything is read. A credential that
 * is not a live Bridge credential: its own refusal. A grant that may not send files has no upload action: refused before the body is read.
 * Metadata only: a body that is not JSON, or is over a kilobyte, is refused (no content travels on these routes).
 */
export async function handleBridgeUpload(request: Request, op: UploadOp, deps: UploadDeps = DEFAULT_DEPS): Promise<Response> {
  if (!connectPlansEnabled()) return connectNotFound();
  // The incident lever the /uploads routes read (capability, quote, triage), in the same place: before auth, 503 with Retry-After. Capability reserves and signs;
  // confirm commits an admission. Release (gives a hold back) and sync (reads) stay open, as the sibling release route does.
  if ((op === "capability" || op === "confirm") && !activationPolicy.customerIntake.enabled) {
    return connectRefusal("INTAKE_DISABLED", 503, { reason: activationPolicy.customerIntake.reason }, { "Retry-After": "60" });
  }
  const auth = await authorizeBridgeRequest(request);
  // Outside the cohort is the answer a route that does not exist gives, to the byte, not a refusal with a sentence.
  if (!auth.ok) return auth.code === "NOT_FOUND" ? connectNotFound() : connectRefusal(auth.code, auth.status);
  if (op !== "sync") {
    const refusal = requireBridgeAction(auth.principal, "upload_for_processing");
    if (refusal) return connectRefusal(refusal.code, refusal.status);
  }
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return connectRefusal("METADATA_ONLY_ENDPOINT", 415);
  const body = await readBoundedJson(request, UPLOAD_BODY_MAX_BYTES);
  if (!body.ok) return connectRefusal(body.code, body.status);
  const principal = auth.principal;
  let answered: { ok: true; body: Record<string, unknown> } | Refusal;
  if (op === "capability") {
    const input = parseCapabilityInput(body.value);
    if (input === null) return connectRefusal("INPUT_INVALID", 400);
    answered = await createUploadCapability(principal, input, deps);
  } else if (op === "confirm") {
    const input = parseConfirmInput(body.value);
    if (input === null) return connectRefusal("INPUT_INVALID", 400);
    if (input === "digest_invalid") return connectRefusal("INVALID_SOURCE_DIGEST", 400);
    answered = await confirmUpload(principal, input);
  } else if (op === "release") {
    const input = parseReleaseInput(body.value);
    if (input === null) return connectRefusal("INPUT_INVALID", 400);
    answered = await releaseUpload(principal, input);
  } else {
    const input = parseSyncInput(body.value);
    if (input === null) return connectRefusal("INPUT_INVALID", 400);
    answered = await syncStatus(principal, input, deps);
  }
  if (!answered.ok) return answered.status === 404 && answered.code === "NOT_FOUND" ? connectNotFound() : respond(answered);
  return NextResponse.json(answered.body, { headers: NO_STORE });
}
