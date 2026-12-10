"use client";

import { useState } from "react";
import { describeReviewReason } from "@/lib/plain-language";
import { CLEARANCE_NOTE_MAX, CLEARANCE_NOTE_MIN, type ClearanceView } from "@/lib/review-clearance";
import type { ClearanceStatus, RecordResult } from "@/lib/use-review-clearance";
import { failureSentence } from "@/lib/workspace-failure-copy";

/*
  One review reason, one decision. A contradiction-family reason is a question about content: "these statements may
  disagree -- is that a problem?". The person looks at the evidence, writes what they found (8 to 500 characters) and
  accepts THAT reason on THIS version. Nothing here accepts several at once, and a reason of any other family has no
  control at all: it is a defect in the package, and no decision opens it.

  This draws state; it decides nothing. Activation is offered by the page from `evaluateActivationGate`, and the promote
  route refuses again unless every reason below has its decision on this exact version.
*/

type Props = {
  view: ClearanceView | null;
  status: ClearanceStatus;
  busyReason: string | null;
  record: (reasonKey: string, note: string) => Promise<RecordResult>;
};

const when = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toISOString().slice(0, 16).replace("T", " ") + " UTC";
};

export function ReviewClearancePanel({ view, status, busyReason, record }: Props) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  if (status === "loading" || status === "idle") {
    return <p className="fine" role="status" data-testid="review-clearance-loading">Reading which reasons have been reviewed…</p>;
  }
  if (!view) {
    return (
      <p className="fine" role="status" data-testid="review-clearance-unavailable">
        The review decisions for this version could not be read, so nothing can be activated from here yet. Reload to try again.
      </p>
    );
  }
  const clearable = view.reasons.filter((reason) => reason.class === "reviewable");
  const defects = view.reasons.filter((reason) => reason.class === "defect");
  const open = clearable.filter((reason) => !reason.cleared).length;

  const submit = async (reasonKey: string) => {
    const result = await record(reasonKey, (notes[reasonKey] ?? "").trim());
    if (result.ok) {
      setErrors((current) => ({ ...current, [reasonKey]: "" }));
      setNotes((current) => ({ ...current, [reasonKey]: "" }));
    } else {
      setErrors((current) => ({ ...current, [reasonKey]: `Not recorded. ${failureSentence(result.code, 0)}` }));
    }
  };

  return (
    <div className="review-clearance" data-testid="review-clearance">
      {defects.length > 0 ? (
        <div role="status" data-testid="review-clearance-defects">
          <p><strong>Cannot be cleared here.</strong> {defects.length === 1 ? "This reason is" : "These reasons are"} a problem with how the files were read or put together, not a question about what they say. No review decision opens {defects.length === 1 ? "it" : "them"}. Fix the files and compile again.</p>
          <ul>
            {defects.map((reason) => {
              const plain = describeReviewReason(reason.reasonKey);
              return <li key={reason.reasonKey}>{plain.headline} <small title={reason.reasonKey}>{reason.reasonCode}</small></li>;
            })}
          </ul>
        </div>
      ) : null}
      {clearable.length > 0 ? (
        <>
          <p data-testid="review-clearance-summary">
            <strong>{open === 0 ? "Every contradiction on this version has been reviewed." : `${open} of ${clearable.length} reasons still need your review.`}</strong>{" "}
            Review each one against its evidence and accept it, in your own words, one at a time. A decision applies to this exact version only; if you compile again, you review again.
          </p>
          <ol className="review-clearance-list">
            {clearable.map((reason) => {
              const plain = describeReviewReason(reason.reasonKey);
              const note = notes[reason.reasonKey] ?? "";
              const busy = busyReason === reason.reasonKey;
              return (
                <li key={reason.reasonKey} data-testid="review-clearance-reason" data-cleared={reason.cleared ? "true" : "false"}>
                  <p><strong>{plain.headline}</strong> <small title={reason.reasonKey}>{reason.reasonCode}</small></p>
                  {reason.cleared ? (
                    <p className="fine" data-testid="review-clearance-record">
                      Reviewed and accepted by member {reason.cleared.actorUserId.slice(0, 8)} on {when(reason.cleared.clearedAt)}: “{reason.cleared.note}”
                    </p>
                  ) : (
                    <>
                      <label htmlFor={`clear-${reason.reasonKey}`}>What did you check, and why do you accept this?</label>
                      <textarea
                        id={`clear-${reason.reasonKey}`}
                        maxLength={CLEARANCE_NOTE_MAX}
                        placeholder="For example: I compared both pages; the table repeats the sentence beside it."
                        value={note}
                        onChange={(event) => setNotes((current) => ({ ...current, [reason.reasonKey]: event.target.value }))}
                      />
                      <div className="world-actions">
                        <small>{note.trim().length}/{CLEARANCE_NOTE_MAX} · minimum {CLEARANCE_NOTE_MIN} characters</small>
                        <button type="button" disabled={busyReason !== null || note.trim().length < CLEARANCE_NOTE_MIN} onClick={() => void submit(reason.reasonKey)}>
                          {busy ? "Recording…" : "Review and accept this reason"}
                        </button>
                      </div>
                      {errors[reason.reasonKey] ? <p className="fine" role="alert">{errors[reason.reasonKey]}</p> : null}
                    </>
                  )}
                </li>
              );
            })}
          </ol>
        </>
      ) : null}
    </div>
  );
}
