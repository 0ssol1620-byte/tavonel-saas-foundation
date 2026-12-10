/*
  V36 batch 3: three statements the World screens owed the reader and did not make.
  Pure and copy-only; nothing here decides anything the server decides.
*/

/** Why a source-page preview is unavailable. The exact page is never swapped for a neighbouring one. */
export type PreviewFailure = "signed_out" | "source_refused" | "not_a_pdf" | "request_failed";

export const PREVIEW_FAILURE_COPY: Record<PreviewFailure, string> = {
  signed_out: "You are not signed in here, so the source file cannot be requested.",
  source_refused: "The source file was refused or is no longer stored for this version.",
  not_a_pdf: "The stored source for this version is not a PDF, so the page cannot be drawn.",
  request_failed: "The request for the source file did not complete. Retrying may work.",
};

/** The reader is shown the reason, not a nearby page that happens to load. */
export function previewFailureFor(input: { signedIn: boolean; status?: number; contentType?: string | null; threw?: boolean }): PreviewFailure {
  if (!input.signedIn) return "signed_out";
  if (input.threw || input.status === undefined) return "request_failed";
  if (input.status < 200 || input.status > 299) return "source_refused";
  return input.contentType?.startsWith("application/pdf") ? "request_failed" : "not_a_pdf";
}

export type ReviewActivationRow = { key: "review" | "activation"; label: string; value: string };

/**
 * Review of a candidate and activation of it are two approvals. Mirrors the conditions the Activate
 * button and promote route already refuse on (`activationClosed`); it adds no rule.
 */
export function reviewActivationRows(input: { closed: boolean; candidateActive: boolean; activeRevision: number | null; awaitingClearance?: boolean }): [ReviewActivationRow, ReviewActivationRow] {
  /* `awaitingClearance`: closed, but only on contradiction reasons a person can review one by one (lib/review-clearance.ts). */
  const review = input.closed
    ? input.awaitingClearance
      ? "On hold until each contradiction below has its own review decision."
      : "On hold. The reasons are listed in Review."
    : "Checks passed. Waiting for your review record below.";
  const activation = input.candidateActive
    ? `Active${input.activeRevision === null ? "" : ` as revision ${input.activeRevision}`}.`
    : input.closed
      ? input.awaitingClearance
        ? "Not available until every reason below is reviewed."
        : "Not available while the candidate is on hold."
      : `Not activated. Recording a review does not activate; Activate is a separate action.${input.activeRevision === null ? "" : ` Your AI still reads revision ${input.activeRevision}.`}`;
  return [
    { key: "review", label: "Review of this candidate", value: review },
    { key: "activation", label: "Activation (separate approval)", value: activation },
  ];
}

/**
 * A server route records a question and its answer (app/api/v1/ontology/questions and its /[id]/answers
 * sibling), and the card reads the open ones back. It is dark until
 * TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED is exactly "true": off, the card says so and stays inert, which is
 * the state the static render shows and world-gaps.test.ts holds.
 */
export const ONTOLOGY_QUESTION_CONTRACT = { available: true, reason: "Questions and answers are recorded by two server routes that are off until TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED is set. While they are off, this card records nothing and says so." } as const;
