"use client";

import styles from "./world-proof.module.css";

export type ConflictEvidence = Readonly<{
  id: string;
  filename: string;
  page: number;
  claim: string;
  excerpt?: string;
  effectiveAt?: string;
}>;

export type WorldConflictRecord = Readonly<{
  id: string;
  worldVersionId: string;
  subject: string;
  status: "unresolved";
  evidence: readonly [ConflictEvidence, ConflictEvidence];
}>;

type ConflictBaseProps = {
  conflict: WorldConflictRecord;
  selectedEvidenceId: string | null;
  animate?: boolean;
  onSelectEvidence: (evidenceId: string) => void;
  onReviewLater: () => void;
  onContinueReview: () => void;
};

type ReviewOnlyProps = ConflictBaseProps & {
  decision: Readonly<{ mode: "review-only" }>;
  onConfirmDecision?: never;
};

type RecordableProps = ConflictBaseProps & {
  decision: Readonly<{
    mode: "record";
    status: "idle" | "recording" | "recorded" | "error";
    errorMessage?: string;
  }>;
  onConfirmDecision: (evidenceId: string) => void;
};

export type WorldConflictCardProps = ReviewOnlyProps | RecordableProps;

export default function WorldConflictCard(props: WorldConflictCardProps) {
  const {
    conflict,
    selectedEvidenceId,
    animate = true,
    onSelectEvidence,
    onReviewLater,
    onContinueReview,
  } = props;
  const selected = conflict.evidence.find((item) => item.id === selectedEvidenceId) ?? null;
  const recorded = props.decision.mode === "record" && props.decision.status === "recorded";
  const recording = props.decision.mode === "record" && props.decision.status === "recording";
  const confirmDecision = props.decision.mode === "record" ? props.onConfirmDecision : undefined;

  return (
    <section
      className={styles.conflictCard}
      aria-labelledby={`conflict-${conflict.id}-title`}
      data-animate={animate ? "true" : "false"}
      data-decision-mode={props.decision.mode}
      data-decision-status={props.decision.mode === "record" ? props.decision.status : "review-only"}
    >
      <span className={styles.conflictRing} aria-hidden="true" />
      <div className={styles.conflictBody}>
        <header className={styles.conflictHeader}>
          <div>
            <p className={styles.conflictLabel}>Conflicting information</p>
            <h2 id={`conflict-${conflict.id}-title`}>{conflict.subject}</h2>
          </div>
          <span className={recorded ? styles.readyMark : styles.reviewMark}>
            {recorded ? "Recorded" : "Needs review"}
          </span>
        </header>

        <div className={styles.evidenceGrid} aria-label="Conflicting evidence">
          {conflict.evidence.map((evidence) => {
            const isSelected = evidence.id === selectedEvidenceId;
            return (
              <article className={styles.evidenceChoice} key={evidence.id} data-selected={isSelected ? "true" : "false"}>
                <div className={styles.evidenceMeta}>
                  <strong>{evidence.filename}</strong>
                  <span>Page {evidence.page}</span>
                  {evidence.effectiveAt ? <span>{evidence.effectiveAt}</span> : null}
                </div>
                <p className={styles.conflictingClaim} data-difference="true">{evidence.claim}</p>
                {evidence.excerpt ? <blockquote>{evidence.excerpt}</blockquote> : null}
                <button
                  type="button"
                  aria-pressed={isSelected}
                  disabled={recorded || recording}
                  onClick={() => onSelectEvidence(evidence.id)}
                >
                  Use this evidence
                </button>
              </article>
            );
          })}
        </div>

        <div className={styles.decisionPanel}>
          {recorded ? (
            <p className={styles.decisionRecorded} role="status">Decision recorded</p>
          ) : props.decision.mode === "review-only" ? (
            <p>
              {selected
                ? `${selected.filename}, page ${selected.page} is staged for review. `
                : "Choose evidence to carry into Review. "}
              This card does not change the World or delete either source.
            </p>
          ) : selected ? (
            <p>
              Confirming will record {selected.filename}, page {selected.page} as the chosen evidence for this conflict.
              The other source remains in evidence history.
            </p>
          ) : (
            <p>Compare both sources, then choose the evidence the server should record for this conflict.</p>
          )}

          {props.decision.mode === "record" && props.decision.status === "error" ? (
            <p className={styles.decisionError} role="alert">
              {props.decision.errorMessage ?? "The decision was not recorded. Try again or continue in Review."}
            </p>
          ) : null}

          <div className={styles.conflictActions}>
            <button type="button" disabled={recording || recorded} onClick={onReviewLater}>
              Review later
            </button>
            {confirmDecision && selected && !recorded ? (
              <button
                type="button"
                className={styles.primaryAction}
                disabled={recording}
                onClick={() => confirmDecision(selected.id)}
              >
                {recording ? "Recording decision…" : "Confirm decision"}
              </button>
            ) : (
              <button type="button" className={styles.primaryAction} onClick={onContinueReview}>
                Continue to review
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
