import { validateReviewableCollectionArtifact, type ReviewableCollectionArtifact } from "./collection-download";
import {
  evaluateActivationGate,
  type ActivationVerdict,
  type ClearanceEvidence,
  type ClearanceRecord,
  type GateArtifact,
} from "./review-clearance";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";

/*
  The decision store behind `evaluateActivationGate` (migration 20261210090000, `foundation_review_clearances`).

  Everything here is server-side and fails closed: a read that cannot be completed is `null`, which the gate
  turns into "unavailable", never into "nothing to decide". The table is reachable only with the service role;
  the routes that call this have already resolved who is acting and in which workspace.
*/

const SHA256 = /^sha256:[a-f0-9]{64}$/;
const COLUMNS = "manifest_digest,reason_key,note,actor_user_id,created_at";
/** Reasons a candidate can carry are bounded by the compile; this bounds the read, and a full page is not a complete answer. */
const READ_LIMIT = 1_000;

function toRecord(row: unknown): ClearanceRecord | null {
  if (!row || typeof row !== "object") return null;
  const value = row as Record<string, unknown>;
  if (typeof value.manifest_digest !== "string" || !SHA256.test(value.manifest_digest) ||
      typeof value.reason_key !== "string" || value.reason_key.length === 0 ||
      typeof value.note !== "string" || typeof value.actor_user_id !== "string" ||
      typeof value.created_at !== "string") return null;
  return {
    manifestDigest: value.manifest_digest, reasonKey: value.reason_key, note: value.note,
    actorUserId: value.actor_user_id, clearedAt: value.created_at,
  };
}

/** Every decision recorded on this exact candidate, or null when the store could not be read completely. */
export async function listReviewClearances(
  workspaceKey: string, collectionId: string, manifestDigest: string,
): Promise<ClearanceRecord[] | null> {
  const config = readSupabaseAdminConfig();
  if (!config || !SHA256.test(manifestDigest)) return null;
  const query = new URLSearchParams({
    select: COLUMNS, workspace_key: `eq.${workspaceKey}`, collection_id: `eq.${collectionId}`,
    manifest_digest: `eq.${manifestDigest}`, order: "created_at.asc", limit: String(READ_LIMIT),
  });
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_review_clearances?${query}`);
    if (!response.ok) return null;
    const rows = await response.json().catch(() => null) as unknown;
    if (!Array.isArray(rows) || rows.length >= READ_LIMIT) return null;
    const records = rows.map(toRecord);
    // One malformed row means the answer is not what the table says: refuse the read rather than skip the row.
    return records.every((record): record is ClearanceRecord => record !== null) ? records : null;
  } catch {
    return null;
  }
}

/**
 * Whether a security blocker still stands on the compile job that produced this candidate. The only way past
 * one is `remove_blocked` (the source leaves the compile); any other resolution, or none, leaves it a defect.
 * No job row for the digest (a candidate older than the column) holds no blocker to find. null: unreadable.
 */
async function securityBlockerStands(workspaceKey: string, collectionId: string, manifestDigest: string): Promise<boolean | null> {
  const config = readSupabaseAdminConfig();
  if (!config) return null;
  const query = new URLSearchParams({
    select: "blocked,blocked_resolution", workspace_key: `eq.${workspaceKey}`, collection_id: `eq.${collectionId}`,
    candidate_manifest_digest: `eq.${manifestDigest}`, limit: "50",
  });
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_compile_jobs?${query}`);
    if (!response.ok) return null;
    const rows = await response.json().catch(() => null) as unknown;
    if (!Array.isArray(rows)) return null;
    return rows.some((row) => {
      const job = (row ?? {}) as { blocked?: unknown; blocked_resolution?: unknown };
      return Array.isArray(job.blocked) &&
        job.blocked.some((entry) => (entry as { kind?: unknown } | null)?.kind === "security") &&
        job.blocked_resolution !== "remove_blocked";
    });
  } catch {
    return null;
  }
}

/** What the gate needs beyond the artifact. null when any part of it could not be read. */
export async function readClearanceEvidence(
  workspaceKey: string, collectionId: string, manifestDigest: string,
): Promise<ClearanceEvidence> {
  const [records, securityBlocked] = await Promise.all([
    listReviewClearances(workspaceKey, collectionId, manifestDigest),
    securityBlockerStands(workspaceKey, collectionId, manifestDigest),
  ]);
  return records === null || securityBlocked === null ? null : { records, securityBlocked };
}

export function gateArtifactOf(artifact: ReviewableCollectionArtifact): GateArtifact {
  return {
    manifestDigest: artifact.manifestDigest,
    lifecycle: artifact.lifecycle,
    validationStatus: artifact.validation.status,
    coreStatus: artifact.coreExecution?.status,
    reviewReasons: artifact.reviewReasons ?? artifact.validation.reviewReasons ?? [],
  };
}

export type StoredCandidateGate =
  | { artifact: ReviewableCollectionArtifact; verdict: Extract<ActivationVerdict, { open: true }> }
  | { artifact: ReviewableCollectionArtifact | null; verdict: Extract<ActivationVerdict, { open: false }> };

/**
 * The server's verdict on a stored candidate: the artifact as stored and the decisions as stored, together.
 * Used by the promote route and by every read of the active World, so the answer is the same everywhere.
 *
 * The stored decisions are read only when the verdict needs them: a clean candidate opens, and a candidate with a
 * defect (or an incoherent artifact) stays closed, without a database read. That is the same rule asked twice
 * (first without evidence, then with), not a second copy of it.
 */
export async function gateStoredCandidate(
  workspaceKey: string, collectionId: string, stored: unknown,
): Promise<StoredCandidateGate> {
  const artifact = validateReviewableCollectionArtifact(stored, collectionId);
  if (!artifact) {
    return { artifact: null, verdict: { open: false, code: "WORLD_CANDIDATE_NOT_PROMOTABLE", remaining: [], defects: [], cleared: [] } };
  }
  const gate = gateArtifactOf(artifact);
  let verdict = evaluateActivationGate(gate, null);
  if (!verdict.open && verdict.code === "WORLD_CANDIDATE_REVIEW_UNAVAILABLE") {
    verdict = evaluateActivationGate(gate, await readClearanceEvidence(workspaceKey, collectionId, artifact.manifestDigest));
  }
  return verdict.open ? { artifact, verdict } : { artifact, verdict };
}

export type RecordedClearance =
  | { ok: true; record: ClearanceRecord; replayed: boolean }
  | { ok: false; code: "REVIEW_CLEARANCE_STORE_NOT_CONFIGURED" | "REVIEW_CLEARANCE_WRITE_FAILED" };

/** Append one decision. A decision already recorded for this reason on this digest stands; it is returned, not overwritten. */
export async function recordReviewClearance(input: {
  workspaceKey: string; collectionId: string; manifestDigest: string; reasonKey: string; note: string; actorUserId: string;
}): Promise<RecordedClearance> {
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false, code: "REVIEW_CLEARANCE_STORE_NOT_CONFIGURED" };
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `/rest/v1/foundation_review_clearances?select=${COLUMNS}`, {
      method: "POST",
      headers: { "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({
        workspace_key: input.workspaceKey, collection_id: input.collectionId, manifest_digest: input.manifestDigest,
        reason_key: input.reasonKey, decision: "accepted", note: input.note, actor_user_id: input.actorUserId,
      }),
    });
  } catch {
    return { ok: false, code: "REVIEW_CLEARANCE_WRITE_FAILED" };
  }
  if (response.ok) {
    const rows = await response.json().catch(() => null) as unknown;
    const record = Array.isArray(rows) ? toRecord(rows[0]) : null;
    return record && record.manifestDigest === input.manifestDigest && record.reasonKey === input.reasonKey
      ? { ok: true, record, replayed: false }
      : { ok: false, code: "REVIEW_CLEARANCE_WRITE_FAILED" };
  }
  // 23505: this reason already has its decision on this digest. The first one stands.
  const refusal = response.status === 409 ? await response.json().catch(() => null) as { code?: unknown } | null : null;
  if (refusal?.code !== "23505") return { ok: false, code: "REVIEW_CLEARANCE_WRITE_FAILED" };
  const existing = (await listReviewClearances(input.workspaceKey, input.collectionId, input.manifestDigest))
    ?.find((record) => record.reasonKey === input.reasonKey);
  return existing ? { ok: true, record: existing, replayed: true } : { ok: false, code: "REVIEW_CLEARANCE_WRITE_FAILED" };
}

/*
  A batch of decisions, one row per reason, recorded in the order the
  reviewer named them. The rows are the audit trail: each reason keeps its
  own note, actor and timestamp, so the gate reads them one by one exactly
  as it reads single decisions. A write that fails stops the batch: what
  landed is reported, what did not is named, and a retry replays what
  landed (the unique key returns the first decision) instead of
  overwriting it.
 */
export type RecordedClearanceEntry = { reasonKey: string; record: ClearanceRecord; replayed: boolean };

export type RecordedClearances =
  | { ok: true; recorded: RecordedClearanceEntry[] }
  | {
      ok: false;
      code: "REVIEW_CLEARANCE_STORE_NOT_CONFIGURED" | "REVIEW_CLEARANCE_WRITE_FAILED";
      recorded: RecordedClearanceEntry[];
      failed: string[];
    };

export async function recordReviewClearances(input: {
  workspaceKey: string;
  collectionId: string;
  manifestDigest: string;
  reasonKeys: readonly string[];
  note: string;
  actorUserId: string;
}): Promise<RecordedClearances> {
  const recorded: RecordedClearanceEntry[] = [];
  for (const reasonKey of input.reasonKeys) {
    const one = await recordReviewClearance({ ...input, reasonKey });
    if (!one.ok) {
      return { ok: false, code: one.code, recorded, failed: input.reasonKeys.slice(recorded.length) };
    }
    recorded.push({ reasonKey, record: one.record, replayed: one.replayed });
  }
  return { ok: true, recorded };
}
