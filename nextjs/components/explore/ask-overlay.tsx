"use client";

/*
  Ask, as a command on the stage rather than a sidebar (§19).

  It offers three questions instead of a text field, and that is the honest shape of this
  surface: the sample's answers come from the retriever running over this artifact at build
  time, so a box that accepted any sentence would either have to ship the retriever and the
  corpus to the browser or quietly fail on the fourth question. A control that only looks like it
  accepts anything is worse than one that says what it does.

  A grounded answer is, from each region the retriever cited, the part that matches the question,
  verbatim, shown as a quotation; "…" marks where a region goes on (WO-ASK-0). When the retriever
  abstains, the panel says so in words instead of quoting anything. Either way every region under it opens
  Act 2 at that region -- Question → World → Knowledge → Evidence → Original source, walked
  rather than described.
*/

import { useEffect, useRef } from "react";
import { Quote, X } from "lucide-react";
import { useDialogFocus } from "@/components/world-visual/use-dialog-focus";
import styles from "./explore-stage.module.css";
import { EXPLORE_COPY, citedRegionIds, type ExploreAnswerView } from "@/lib/explore-story";

export default function AskOverlay({
  answers,
  index,
  onSelectQuestion,
  onOpenRegion,
  onClose,
}: {
  answers: ExploreAnswerView[];
  index: number;
  onSelectQuestion: (index: number) => void;
  onOpenRegion: (evidenceId: string, cited?: string[]) => void;
  onClose: () => void;
}) {
  const firstRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  // Tab stays inside while it is open and returns to the Ask bar when it closes (§20).
  //
  // Declared BEFORE the self-focus effect below, and the order is the whole fix: effects run in
  // declaration order, so with the two the other way round the hook recorded
  // document.activeElement after this panel had already taken focus -- it saved a button inside
  // itself as the opener and, on close, restored focus to an element that no longer existed.
  // Focus moved in and Tab was trapped, so it looked like a working dialog; only the return was
  // broken, which is the half a mouse never notices.
  useDialogFocus(panelRef);
  useEffect(() => {
    firstRef.current?.focus();
  }, []);

  const answer = answers[index] ?? answers[0];

  return (
    <section
      ref={panelRef}
      className={styles.askPanel}
      role="dialog"
      aria-modal="true"
      aria-label="Ask this World"
    >
      <header>
        <span>{EXPLORE_COPY.askPlaceholder}</span>
        <button type="button" onClick={onClose} aria-label="Close Ask">
          <X size={14} aria-hidden="true" />
        </button>
      </header>

      <div className={styles.askQuestions} role="group" aria-label="Prepared questions">
        {answers.map((item, position) => (
          <button
            key={item.question}
            type="button"
            ref={position === 0 ? firstRef : undefined}
            aria-pressed={position === index}
            onClick={() => onSelectQuestion(position)}
          >
            {item.question}
          </button>
        ))}
      </div>

      {!answer ? (
        <p className={styles.askNote}>No prepared answer is available in this artifact.</p>
      ) : (
        <>
          {answer.status === "grounded" ? (
            <blockquote className={styles.askAnswer}>{answer.answer}</blockquote>
          ) : (
            <p className={styles.askAnswer} role="status">
              {EXPLORE_COPY.askAbstentions[answer.reason]}
            </p>
          )}

          <div className={styles.askRegions}>
            <p>
              {answer.regions.length} SOURCE REGION{answer.regions.length === 1 ? "" : "S"}
            </p>
            {answer.regions.map((region) => (
              <button key={region.evidenceId} type="button" onClick={() => onOpenRegion(region.evidenceId, citedRegionIds(answer))}>
                <Quote size={12} aria-hidden="true" />
                <span>{region.filename}</span>
                <b>PAGE {region.page}</b>
              </button>
            ))}
          </div>
        </>
      )}

      <p className={styles.askNote}>{EXPLORE_COPY.askNote}</p>
    </section>
  );
}
