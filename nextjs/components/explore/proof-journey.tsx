"use client";

/*
  Step rail for the Guided Proof Journey (§8-7).

  It sits below the workbench's result pane, and that placement is the design: the entry's first
  screen is the H1, its scope line, the two tabs and the sample-question filter, and a rail above
  them pushed that filter off a 755px phone screen (e2e/masterplan-workbench.spec.ts holds it
  there). After the artefact it costs the first screen nothing and says the useful thing at the
  useful moment -- you have seen one answer, here is the whole path. Nothing here is a second
  implementation of an act: every opener is a callback into the stage's own transitions, so a
  step walked from here pushes the same URL, fires the same funnel event and lands on the same
  composition as the rail button beside it.

  It is a rail rather than four cards on purpose. This is the entry's first screen: the page's own
  H1, its scope line and the two tabs that open the World and the comparison all have to stay
  above the fold on a phone, so the steps are one 44px target each and the sentence explaining
  what a step shows is one press away in "What each step shows" -- a summary the reader can skip.

  Step 04 is the one that had to be built rather than linked: the page had no MCP surface at all,
  and its only statement about AI was the flat "free-form queries are not running" note under the
  question filter. What opens here is a reply recorded from this sample, in the tool's own text
  format, with the sentence that keeps it honest printed beside it instead of after it.
*/

import { useMemo, useState } from "react";
import styles from "./proof-journey.module.css";
import {
  EXPLORE_PROOF_COPY,
  EXPLORE_PROOF_STEPS,
  buildExploreProofJourney,
  type ExploreProofStep,
  type ExploreProofStepId,
} from "@/lib/explore-proof-journey";
import type { ExploreAnswerView } from "@/lib/explore-story";
import type { VisualWorldModel } from "@/lib/visual-world-model";

export default function ProofJourney({
  model,
  answers,
  worldId,
  walked,
  onEvidence,
  onWorld,
  onChange,
  onWalk,
}: {
  model: VisualWorldModel;
  answers: ExploreAnswerView[];
  worldId: string;
  /** The steps visited in this page session. The stage owns it, so it survives leaving the entry. */
  walked: readonly ExploreProofStepId[];
  onEvidence: (evidenceId: string) => void;
  onWorld: (nodeId: string) => void;
  onChange: () => void;
  onWalk: (step: ExploreProofStepId) => void;
}) {
  const [openExchange, setOpenExchange] = useState(false);
  const journey = useMemo(() => buildExploreProofJourney({ worldId, answers, model }), [worldId, answers, model]);
  const exchange = journey.exchange;

  /*
    What each step opens. `null` means this sample cannot take the step (no prepared answer, no
    owner, no recorded reply): the button stays a real button, disabled, and the step's sentence
    still says what the step is. A control that silently does nothing would be worse than one that
    says which half is missing.
  */
  const opener = (step: ExploreProofStep): (() => void) | null => {
    const region = journey.region;
    const owner = journey.owner;
    if (step.id === "evidence") return region ? () => onEvidence(region.id) : null;
    if (step.id === "world") return owner ? () => onWorld(owner.id) : null;
    if (step.id === "change") return onChange;
    return exchange ? () => setOpenExchange((open) => !open) : null;
  };

  const opens = (step: ExploreProofStep): string | null => {
    const region = journey.region;
    if (step.id === "evidence") return region ? `${region.filename} · page ${region.page}` : null;
    if (step.id === "world") return journey.owner?.label ?? null;
    if (step.id === "mcp") return exchange ? `${exchange.tool} · protocol ${exchange.protocolVersion}` : null;
    return null;
  };

  return (
    <section className={styles.journey} aria-labelledby="proof-journey-heading" data-proof-journey="">
      <header className={styles.intro}>
        <div>
          <p className={styles.eyebrow}>{EXPLORE_PROOF_COPY.eyebrow}</p>
          <h2 id="proof-journey-heading">{EXPLORE_PROOF_COPY.heading}</h2>
        </div>
        <p className={styles.progress} data-proof-progress={walked.length} aria-live="polite">
          <span className={styles.progressLabel}>{EXPLORE_PROOF_COPY.progressLabel}</span>{" "}
          {EXPLORE_PROOF_COPY.progress(walked.length, EXPLORE_PROOF_STEPS.length)}
        </p>
      </header>

      <ol className={styles.steps}>
        {EXPLORE_PROOF_STEPS.map((step) => {
          const open = opener(step);
          const walkedHere = walked.includes(step.id);
          return (
            <li key={step.id} data-proof-step={step.id} data-walked={walkedHere ? "1" : "0"}>
              <button
                type="button"
                className={styles.stepAction}
                disabled={!open}
                onClick={() => {
                  if (!open) return;
                  onWalk(step.id);
                  open();
                }}
                aria-expanded={step.id === "mcp" ? openExchange : undefined}
                aria-controls={step.id === "mcp" ? "proof-journey-exchange" : undefined}
              >
                <b className={styles.ordinal}>{step.ordinal}</b>
                <span className={styles.action}>{step.action}</span>
                {walkedHere ? <span className={styles.walked}>{EXPLORE_PROOF_COPY.walkedMark}</span> : null}
              </button>
            </li>
          );
        })}
      </ol>

      <details className={styles.explain}>
        <summary>{EXPLORE_PROOF_COPY.explainSummary}</summary>
        <p className={styles.lede}>{EXPLORE_PROOF_COPY.lede}</p>
        <dl>
          {EXPLORE_PROOF_STEPS.map((step) => {
            const label = opens(step);
            return (
              <div key={step.id}>
                <dt>
                  {step.ordinal} · {step.title} <span>{step.seconds}s</span>
                </dt>
                <dd>
                  {step.body}
                  {label ? (
                    <>
                      {" "}
                      {EXPLORE_PROOF_COPY.opens}: <b>{label}</b>
                    </>
                  ) : null}
                </dd>
              </div>
            );
          })}
        </dl>
      </details>

      {openExchange && exchange ? (
        <section className={styles.exchange} id="proof-journey-exchange" aria-labelledby="proof-journey-exchange-heading" data-proof-exchange="recorded">
          <header className={styles.exchangeHead}>
            <p className={styles.badge}>{EXPLORE_PROOF_COPY.recordedBadge}</p>
            <h3 id="proof-journey-exchange-heading">{EXPLORE_PROOF_COPY.exchangeHeading}</h3>
            <p>{EXPLORE_PROOF_COPY.exchangeRecordedNote}</p>
          </header>
          <p className={styles.exchangeIntro}>{EXPLORE_PROOF_COPY.exchangeIntro}</p>
          <div className={styles.frames}>
            <figure>
              <figcaption>Request · tools/call</figcaption>
              {/* A scrollable code block is focusable so a keyboard can read it, not only a mouse. */}
              <pre tabIndex={0} aria-label={`The ${exchange.tool} request this page records`}>
                <code>{exchange.request}</code>
              </pre>
            </figure>
            <figure>
              <figcaption>Reply · isError false</figcaption>
              <pre tabIndex={0} aria-label={`The ${exchange.tool} reply this page records`}>
                <code>{exchange.response}</code>
              </pre>
            </figure>
          </div>
          <p className={styles.trimNote}>{EXPLORE_PROOF_COPY.exchangeTrimNote}</p>
          <dl className={styles.boundary}>
            <div>
              <dt>{EXPLORE_PROOF_COPY.isHeading}</dt>
              <dd>{EXPLORE_PROOF_COPY.isText}</dd>
            </div>
            <div>
              <dt>{EXPLORE_PROOF_COPY.isNotHeading}</dt>
              <dd>{EXPLORE_PROOF_COPY.isNotText}</dd>
            </div>
          </dl>
        </section>
      ) : null}

      {!exchange ? <p className={styles.unavailable} role="status">{EXPLORE_PROOF_COPY.exchangeUnavailable}</p> : null}
    </section>
  );
}
