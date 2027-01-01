import { deciding, activePointer, readableCandidates, stateOf, NOT_FOUND, UNAVAILABLE, type Refusal } from "./agent-mcp-tools";
import { admitsDerivedCustomerData } from "./derived-data-admission";
import { collectionCandidateKey } from "./immutable-keys";
import { getWorkspaceCollectionCandidate } from "./r2-objects";
import { readR2SignerEnv } from "./r2-synthetic-canary";
import { CLEARANCE_NOTE_MAX, CLEARANCE_NOTE_MIN, classifyReviewReason, reviewReasonCode, type ReviewReasonClass } from "./review-clearance";
import { gateArtifactOf, gateStoredCandidate } from "./review-clearance-store";

/*
  One candidate's review and activation gate, read and never moved: the one implementation behind get_review_status (agent MCP) and
  get_review (remote MCP). The artifact and the stored decisions go through gateStoredCandidate, the function the promote route calls,
  so the verdict here is the route's. A decision store that cannot be read is the gate's own WORLD_CANDIDATE_REVIEW_UNAVAILABLE and the
  decision fields are null, never an empty list: nothing is assumed. Nothing here records a decision, proposes one or activates anything;
  each of those is a person's act on the review screen.

  The candidate is found the way get_candidate_objects finds one (readableCandidates, then the derived-data admission). Defects leave as
  their codes only, as the promote route reports them; a decision leaves as its note and time, never the person who made it.
*/

/** The person the read is made for. */
export type ReviewViewer = Readonly<{ workspaceKey: string; userId: string }>;

export type ReviewStatus = {
  collectionId: string;
  manifestDigest: string;
  state: string;
  lifecycle: string | null;
  reasons: Array<{ reasonKey: string; reasonCode: string; class: ReviewReasonClass; cleared: { note: string; clearedAt: string } | null }>;
  decisionsRead: boolean;
  remaining: string[] | null;
  defects: string[];
  securityBlocked: boolean;
  activation: { open: boolean; code: string };
  nextStep: string;
  where: string;
};

/** The review screen for one candidate; the same shape request_activation links to (app/workspace/[surface]/page.tsx, surface "review"). */
const reviewLink = (collectionId: string, manifestDigest: string) => `/workspace/review?${new URLSearchParams({ collection: collectionId, manifest: manifestDigest })}`;

const REVIEW_NEXT_STEP: Readonly<Record<string, string>> = {
  OPEN: "Nothing is left to decide. A person can activate it on the review screen; activation checks the current revision.",
  WORLD_CANDIDATE_REVIEW_OPEN: `A person records one decision for each remaining reason on the review screen, in a note of ${CLEARANCE_NOTE_MIN} to ${CLEARANCE_NOTE_MAX} characters. You cannot record it for them.`,
  WORLD_CANDIDATE_REVIEW_DEFECT: "No decision opens this candidate. A new compile makes a new candidate, and it starts with every reason open.",
  WORLD_CANDIDATE_REVIEW_UNAVAILABLE: "The recorded decisions could not be read, so none is assumed. Ask again later.",
  WORLD_CANDIDATE_NOT_PROMOTABLE: "This is not a candidate that can be activated, and a person cannot change that on the review screen.",
};

/** The ids are the caller's to have validated. Without `manifestDigest` it reads the newest readable candidate. */
export async function readReviewStatus(viewer: ReviewViewer, collectionId: string, manifestDigest?: string): Promise<{ ok: true; status: ReviewStatus } | Refusal> {
  const found = await readableCandidates(viewer, collectionId);
  if (!found.ok) return found;
  // Newest first. Without a digest the newest readable candidate is the one; a digest outside the readable set is not found.
  const candidate = manifestDigest === undefined ? found.candidates[0] : found.candidates.find((item) => item.manifestDigest === manifestDigest);
  if (!candidate || !await admitsDerivedCustomerData(viewer.workspaceKey, candidate.documentIds)) return NOT_FOUND;
  const signer = readR2SignerEnv();
  const key = collectionCandidateKey(viewer.workspaceKey, collectionId, candidate.manifestDigest.slice(7));
  if (!signer || !key) return UNAVAILABLE;
  const loaded = await deciding(() => getWorkspaceCollectionCandidate(signer, viewer.workspaceKey, key));
  if (!loaded?.ok) return UNAVAILABLE;
  const gated = await deciding(() => gateStoredCandidate(viewer.workspaceKey, collectionId, loaded.json));
  if (!gated || (gated.artifact !== null && gated.artifact.manifestDigest !== candidate.manifestDigest)) return UNAVAILABLE;
  const pointer = await activePointer(viewer.workspaceKey, collectionId);
  if (!pointer.ok) return pointer;
  const { artifact, verdict } = gated;
  const unreadable = !verdict.open && verdict.code === "WORLD_CANDIDATE_REVIEW_UNAVAILABLE";
  const code = verdict.open ? "OPEN" : verdict.code;
  return {
    ok: true,
    status: {
      collectionId,
      manifestDigest: candidate.manifestDigest,
      state: stateOf(candidate.manifestDigest, pointer.active),
      lifecycle: artifact?.lifecycle ?? null,
      // Every reason the compile gave, with its class; `cleared` is the recorded decision, null when none is recorded or when none could be read.
      reasons: (artifact ? gateArtifactOf(artifact).reviewReasons : []).map((reason) => {
        const record = unreadable ? undefined : verdict.cleared.find((item) => item.reasonKey === reason);
        return { reasonKey: reason, reasonCode: reviewReasonCode(reason), class: classifyReviewReason(reason), cleared: record ? { note: record.note, clearedAt: record.clearedAt } : null };
      }),
      decisionsRead: !unreadable,
      remaining: unreadable ? null : verdict.open ? [] : verdict.remaining,
      defects: verdict.open ? [] : [...new Set(verdict.defects.map(reviewReasonCode))],
      // A compile-job security blocker has no reason string: the gate reports it as a defect with none listed.
      securityBlocked: !verdict.open && verdict.code === "WORLD_CANDIDATE_REVIEW_DEFECT" && verdict.defects.length === 0,
      activation: { open: verdict.open, code },
      nextStep: REVIEW_NEXT_STEP[code] ?? REVIEW_NEXT_STEP.WORLD_CANDIDATE_NOT_PROMOTABLE!,
      where: reviewLink(collectionId, candidate.manifestDigest),
    },
  };
}
