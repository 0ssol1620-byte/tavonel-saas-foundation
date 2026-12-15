/*
  The one place that decides whether a candidate may be activated, given what the compile said about it
  and what people have since recorded about it.

  Before this file the answer was one condition, repeated in the promote route, `ask`, rollback, the
  active-World source read and the workspace page: `candidate` + `passed` + `completed`. A `review_required`
  candidate was therefore closed for ever, whatever the reason. That was right for a damaged package and
  wrong for a content question a person can answer: a 3-document compile ended on one contradiction between
  a TSMC 20-F table and the sentence beside it, and no one could activate it.

  The rule (owner decision, 2026-12-10, see ADR-0011 "Amendment 2026-12-10"):

    - A reason is REVIEWABLE only if it is one of the three contradiction-family codes below. It is a
      judgement about content ("these two statements disagree; is that a problem?"), not a defect of the
      package.
    - Every other reason is a DEFECT and stays closed for ever: `OCR_*`, the integrity codes
      (`*_DANGLING`, `SOURCE_*`, `MODEL_EMPTY`, `COORDINATE_*`), a compile job's security blocker, and any
      code this file does not list. An unknown reason is a defect by default -- the list below is the only
      thing that opens a door, so a new Core reason can never open one by accident.
    - A reviewable reason is cleared by ONE recorded human decision for THAT reason, bound to THAT
      candidate's manifest digest. Never one consent for the lot; never inherited by a recompile, which has
      another digest and therefore starts with every reason open.
    - The decision is made on the server, from the stored artifact and the stored decisions together. The
      browser's copy of the artifact and the clearances it holds only decide what to draw.

  Pure and synchronous on purpose: the promote route, the read-side consumers and the page all call
  `evaluateActivationGate`, so there is no second copy of the rule to drift. Reading the stored decisions is
  `review-clearance-store.ts`'s job; what this file is given, it trusts no further than its types say.
*/

/** The only reason codes a person may clear. Everything else is a defect. */
export const REVIEWABLE_REASON_CODES = [
  "CONTRADICTION_CANDIDATE",
  "CONTRADICTION_GROUP_TOO_LARGE",
  "CONTRADICTION_PAIR_BUDGET_EXCEEDED",
] as const;

export const CLEARANCE_NOTE_MIN = 8;
export const CLEARANCE_NOTE_MAX = 500;

/** `CONTRADICTION_CANDIDATE:<claimA>:<claimB>` -> `CONTRADICTION_CANDIDATE`. The whole string when there is no colon. */
export function reviewReasonCode(reason: string): string {
  const colon = reason.indexOf(":");
  return colon === -1 ? reason : reason.slice(0, colon);
}

export type ReviewReasonClass = "reviewable" | "defect";

export function classifyReviewReason(reason: string): ReviewReasonClass {
  // A bare code with no `:<id>` suffix is not a reason Core emits for these families; it is not cleared by guesswork.
  return reason.includes(":") && (REVIEWABLE_REASON_CODES as readonly string[]).includes(reviewReasonCode(reason))
    ? "reviewable"
    : "defect";
}

/** One recorded decision: this person reviewed this reason on this exact candidate and accepted it, in these words. */
export type ClearanceRecord = {
  manifestDigest: string;
  reasonKey: string;
  note: string;
  actorUserId: string;
  clearedAt: string;
};

/**
 * What the store could say about a candidate. `null` is "could not be read" -- never "nothing recorded":
 * a read that failed closes the gate, an empty list does too, but they are told apart in the verdict.
 */
export type ClearanceEvidence = {
  records: ClearanceRecord[];
  /** A compile-job security blocker that was not resolved by removing the source. A defect that has no reason string. */
  securityBlocked: boolean;
} | null;

/** The artifact fields the rule reads. The workspace page's `collectionResult` and the stored artifact both fit. */
export type GateArtifact = {
  manifestDigest: string;
  lifecycle: string;
  validationStatus: string;
  coreStatus: string | undefined;
  reviewReasons: readonly string[];
};

export type ActivationVerdict =
  | {
    open: true;
    /** The decisions that opened it: empty for a clean candidate, one per reason otherwise. */
    cleared: ClearanceRecord[];
  }
  | {
    open: false;
    /**
     * Wire codes, used as they are by the promote route:
     *  - `WORLD_CANDIDATE_NOT_PROMOTABLE`  the artifact is not a coherent candidate at all
     *  - `WORLD_CANDIDATE_REVIEW_DEFECT`   a defect reason (or a security blocker) is present; no decision can open it
     *  - `WORLD_CANDIDATE_REVIEW_OPEN`     only reviewable reasons, and at least one has no decision yet
     *  - `WORLD_CANDIDATE_REVIEW_UNAVAILABLE`  the decisions could not be read, so none is assumed
     */
    code:
      | "WORLD_CANDIDATE_NOT_PROMOTABLE"
      | "WORLD_CANDIDATE_REVIEW_DEFECT"
      | "WORLD_CANDIDATE_REVIEW_OPEN"
      | "WORLD_CANDIDATE_REVIEW_UNAVAILABLE";
    /** Reasons still waiting for a decision (reviewable ones only). */
    remaining: string[];
    /** Defect reasons, in full. The route reports only their codes. */
    defects: string[];
    /** Decisions already recorded for this candidate's reasons, so a screen can show what is done while the rest is open. */
    cleared: ClearanceRecord[];
  };

const closed = (
  code: Extract<ActivationVerdict, { open: false }>["code"],
  remaining: string[] = [],
  defects: string[] = [],
  cleared: ClearanceRecord[] = [],
): ActivationVerdict => ({ open: false, code, remaining, defects, cleared });

/**
 * Whether this candidate may be activated.
 *
 * `evidence` is only consulted for a `review_required` candidate whose every reason is reviewable. A clean
 * `candidate`/`passed`/`completed` artifact opens without it, so an unreachable decision store never closes
 * a World that has nothing to decide.
 */
export function evaluateActivationGate(artifact: GateArtifact, evidence: ClearanceEvidence): ActivationVerdict {
  const reasons = artifact.reviewReasons;
  if (artifact.lifecycle === "candidate") {
    return artifact.validationStatus === "passed" && artifact.coreStatus === "completed" && reasons.length === 0
      ? { open: true, cleared: [] }
      : closed("WORLD_CANDIDATE_NOT_PROMOTABLE");
  }
  if (artifact.lifecycle !== "review_required" || artifact.validationStatus !== "review_required" ||
      artifact.coreStatus !== "review_required" || reasons.length === 0) {
    return closed("WORLD_CANDIDATE_NOT_PROMOTABLE");
  }

  const defects = reasons.filter((reason) => classifyReviewReason(reason) === "defect");
  if (defects.length > 0) return closed("WORLD_CANDIDATE_REVIEW_DEFECT", [], [...defects]);
  if (evidence === null) return closed("WORLD_CANDIDATE_REVIEW_UNAVAILABLE", [...reasons]);
  if (evidence.securityBlocked) return closed("WORLD_CANDIDATE_REVIEW_DEFECT");

  // Digest binding: a decision recorded against any other digest is not about this candidate, whatever it says.
  const own = evidence.records.filter((record) => record.manifestDigest === artifact.manifestDigest);
  const cleared: ClearanceRecord[] = [];
  const remaining: string[] = [];
  for (const reason of reasons) {
    const record = own.find((candidate) => candidate.reasonKey === reason);
    if (record) cleared.push(record); else remaining.push(reason);
  }
  return remaining.length > 0 ? closed("WORLD_CANDIDATE_REVIEW_OPEN", remaining, [], cleared) : { open: true, cleared };
}

/** A person can ever make this candidate activatable: no defect among its reasons. Needs no stored decision. */
export function reviewReasonsAreClearable(reasons: readonly string[]): boolean {
  return reasons.length > 0 && reasons.every((reason) => classifyReviewReason(reason) === "reviewable");
}

/** A decision a person may record for this candidate: the reason is one of the candidate's own, and a reviewable one. */
export function clearanceTargetRefusal(
  artifact: Pick<GateArtifact, "lifecycle" | "reviewReasons">,
  reasonKey: string,
): "CLEARANCE_NOT_REQUIRED" | "CLEARANCE_REASON_UNKNOWN" | "CLEARANCE_REASON_NOT_CLEARABLE" | null {
  if (artifact.lifecycle !== "review_required") return "CLEARANCE_NOT_REQUIRED";
  if (!artifact.reviewReasons.includes(reasonKey)) return "CLEARANCE_REASON_UNKNOWN";
  return classifyReviewReason(reasonKey) === "reviewable" ? null : "CLEARANCE_REASON_NOT_CLEARABLE";
}

/** The decision text a person typed, normalised the way the table checks it. */
export function normaliseClearanceNote(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const note = value.trim();
  return note.length >= CLEARANCE_NOTE_MIN && note.length <= CLEARANCE_NOTE_MAX ? note : null;
}

/**
 * What the review-clearance route says about one candidate, as the workspace page holds it. The page feeds it back
 * through `evaluateActivationGate` (never a rule of its own) to decide what to draw; the promote route decides alone.
 */
export type ClearanceView = {
  manifestDigest: string;
  /** True when the server found a compile-job security blocker standing: a defect with no reason string. */
  securityBlocked: boolean;
  reasons: Array<{
    reasonKey: string;
    reasonCode: string;
    class: ReviewReasonClass;
    cleared: { note: string; actorUserId: string; clearedAt: string } | null;
  }>;
};

/** The gate's evidence from a view. A view of another digest, or none yet, is "could not be read": the gate stays closed. */
export function clearanceEvidenceFromView(view: ClearanceView | null, manifestDigest: string): ClearanceEvidence {
  if (!view || view.manifestDigest !== manifestDigest) return null;
  return {
    securityBlocked: view.securityBlocked,
    records: view.reasons.flatMap((reason) => reason.cleared
      ? [{ manifestDigest: view.manifestDigest, reasonKey: reason.reasonKey, ...reason.cleared }]
      : []),
  };
}

/* ------------------------------------------------------------------ */
/* Batched per-reason clearance                                       */
/* ------------------------------------------------------------------ */

/*
  One group, one note, one decision per reason.

  A review_required candidate can carry many contradiction reasons -- a
  twelve-document compile can flag a dozen pairs -- and until now each one
  needed its own note and its own POST. A batch records the same decisions
  in one confirmed action: the reviewer selects a group that shares one
  reason, writes one note, and the server records one row per reason with
  that note. Nothing about the gate changes: evaluateActivationGate still
  needs one row per reason, and a recompile (another digest) still starts
  with every reason open.

  What a batch is. The group key of a reason:
    - CONTRADICTION_CANDIDATE reasons batch together by code: every pair
      on this candidate is one group.
    - CONTRADICTION_GROUP_TOO_LARGE / CONTRADICTION_PAIR_BUDGET_EXCEEDED
      carry their group id, so a batch is one overflow group only. Two
      different groups -- different topic and time, possibly different
      companies -- never share one note.
  A defect, or a code this file does not list, has no group key: it can
  never be batched, by the same default that keeps it a defect.

  The company boundary is the detector's, not a field this service can
  re-derive: Core groups contradictions by (company, topic, time) since
  #197, so a group never mixes two companies' documents, and a batch never
  leaves this candidate's digest. The server enforces what it can see:
  every key must be one of this candidate's own reviewable reasons, all
  sharing one group key. A batch across candidates is impossible because
  the digest is part of every key's validation.

  What counts as genuine is the reviewer's call, not the server's: both
  numeric and polarity disagreements are real judgement calls, and no
  field in the artifact ranks them. The panel therefore lists every reason
  in the group with its own checkbox, checked by default: a reason the
  reviewer unchecks stays open for its own one-by-one decision, and the
  server clears exactly the keys the client names -- never the group.
*/

export const BATCH_CLEARANCE_MIN_KEYS = 2;
export const BATCH_CLEARANCE_MAX_KEYS = 50;

/** The batch a reason belongs to, or null when the reason can never be batched. */
export function reviewBatchGroup(reason: string): string | null {
  if (classifyReviewReason(reason) !== "reviewable") return null;
  const code = reviewReasonCode(reason);
  if (code === "CONTRADICTION_CANDIDATE") return code;
  const groupId = reason.slice(code.length + 1).split(":")[0];
  return groupId ? `${code}:${groupId}` : null;
}

export type BatchClearanceRefusal =
  | "CLEARANCE_NOT_REQUIRED"
  | "CLEARANCE_REASON_UNKNOWN"
  | "CLEARANCE_REASON_NOT_CLEARABLE"
  | "CLEARANCE_BATCH_TOO_SMALL"
  | "CLEARANCE_BATCH_TOO_LARGE"
  | "CLEARANCE_BATCH_DUPLICATE_KEYS"
  | "CLEARANCE_BATCH_MIXED_GROUPS";

/** Whether this candidate's reasons may be cleared together, in one note. */
export function batchClearanceRefusal(
  artifact: Pick<GateArtifact, "lifecycle" | "reviewReasons">,
  reasonKeys: readonly string[],
): BatchClearanceRefusal | null {
  if (artifact.lifecycle !== "review_required") return "CLEARANCE_NOT_REQUIRED";
  if (reasonKeys.length < BATCH_CLEARANCE_MIN_KEYS) return "CLEARANCE_BATCH_TOO_SMALL";
  if (reasonKeys.length > BATCH_CLEARANCE_MAX_KEYS) return "CLEARANCE_BATCH_TOO_LARGE";
  if (new Set(reasonKeys).size !== reasonKeys.length) return "CLEARANCE_BATCH_DUPLICATE_KEYS";
  for (const reasonKey of reasonKeys) {
    if (!artifact.reviewReasons.includes(reasonKey)) return "CLEARANCE_REASON_UNKNOWN";
    if (classifyReviewReason(reasonKey) !== "reviewable") return "CLEARANCE_REASON_NOT_CLEARABLE";
  }
  const groupKeys = reasonKeys.map((reasonKey) => reviewBatchGroup(reasonKey));
  if (groupKeys.some((groupKey) => groupKey === null) || new Set(groupKeys).size !== 1) return "CLEARANCE_BATCH_MIXED_GROUPS";
  return null;
}

export type ReviewBatchGroup = {
  groupKey: string;
  reasonCode: string;
  reasonKeys: string[];
};

/**
 * The batches the panel may offer for this view: one per group with at
 * least two reasons still open. Cleared reasons are not offered again,
 * and a group with a single open reason is cleared one by one.
 */
export function pendingBatchGroups(reasons: ClearanceView["reasons"]): ReviewBatchGroup[] {
  const byGroup = new Map<string, ReviewBatchGroup>();
  for (const reason of reasons) {
    if (reason.class !== "reviewable" || reason.cleared) continue;
    const groupKey = reviewBatchGroup(reason.reasonKey);
    if (!groupKey) continue;
    const group = byGroup.get(groupKey) ?? { groupKey, reasonCode: reason.reasonCode, reasonKeys: [] };
    group.reasonKeys.push(reason.reasonKey);
    byGroup.set(groupKey, group);
  }
  return [...byGroup.values()]
    .filter((group) => group.reasonKeys.length >= BATCH_CLEARANCE_MIN_KEYS)
    .sort((a, b) => (a.groupKey < b.groupKey ? -1 : a.groupKey > b.groupKey ? 1 : 0));
}

/*
  A group can be larger than one request may carry (580 contradictions on one candidate). The server takes 2..50
  reasons and 16 KiB per request and is not widened for this; the panel sends the selected reasons in order, in
  chunks that each fit both limits, with the same note. Every chunk has 2 or more reasons: a lone trailing one is
  balanced by moving one reason over from the chunk before it (51 -> 49 + 2). A selection that fits one request
  stays exactly one request.
*/

/** The route refuses a body longer than this many bytes (REVIEW_CLEARANCE_TOO_LARGE, 413). */
export const BATCH_CLEARANCE_BODY_LIMIT_BYTES = 16_384;

const bodyBytes = (manifestDigest: string, reasonKeys: readonly string[], note: string) =>
  new TextEncoder().encode(JSON.stringify({ manifestDigest, reasonKeys, note })).length;

export function planBatchChunks(manifestDigest: string, reasonKeys: readonly string[], note: string): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  for (const reasonKey of reasonKeys) {
    const next = [...current, reasonKey];
    // shortcut: re-measures the whole chunk per key (<= 50 keys per chunk), fine at this size.
    if (current.length > 0 && (next.length > BATCH_CLEARANCE_MAX_KEYS
      || bodyBytes(manifestDigest, next, note) > BATCH_CLEARANCE_BODY_LIMIT_BYTES)) {
      chunks.push(current);
      current = [reasonKey];
    } else {
      current = next;
    }
  }
  if (current.length > 0) chunks.push(current);
  const last = chunks[chunks.length - 1];
  const before = chunks[chunks.length - 2];
  if (last && before && last.length === 1 && before.length > BATCH_CLEARANCE_MIN_KEYS) last.unshift(before.pop()!);
  return chunks;
}

export type ChunkPost = (body: Record<string, unknown>) => Promise<{ ok: boolean; status: number; code: string | undefined }>;

export type ChunkedRecordResult =
  | { ok: true; replayed: boolean; totalBatches: number }
  | { ok: false; code: string; failedBatch: number; totalBatches: number };

/**
 * Send the selected reasons chunk by chunk, strictly one after another, the same note in each.
 * The first failure stops it: nothing after it is sent, nothing is retried, and what landed stays recorded.
 * A retry by the person is safe: a reason that already has its decision answers "already recorded".
 */
export async function recordReasonsInChunks(input: {
  manifestDigest: string;
  reasonKeys: readonly string[];
  note: string;
  post: ChunkPost;
  onProgress?: (recorded: number, total: number) => void;
}): Promise<ChunkedRecordResult> {
  const { manifestDigest, note, post, onProgress } = input;
  const chunks = planBatchChunks(manifestDigest, input.reasonKeys, note);
  let replayed = true;
  for (const [index, chunk] of chunks.entries()) {
    // A chunk of one is a single decision: the batch form needs 2..50.
    const body = chunk.length === 1 ? { manifestDigest, reasonKey: chunk[0], note } : { manifestDigest, reasonKeys: chunk, note };
    let outcome: Awaited<ReturnType<ChunkPost>>;
    try {
      outcome = await post(body);
    } catch {
      return { ok: false, code: "REQUEST_FAILED", failedBatch: index + 1, totalBatches: chunks.length };
    }
    if (!outcome.ok) {
      return { ok: false, code: outcome.code ?? `HTTP_${outcome.status}`, failedBatch: index + 1, totalBatches: chunks.length };
    }
    replayed &&= outcome.code === "CLEARANCE_BATCH_ALREADY_RECORDED" || outcome.code === "CLEARANCE_ALREADY_RECORDED";
    onProgress?.(index + 1, chunks.length);
  }
  return { ok: true, replayed, totalBatches: chunks.length };
}
