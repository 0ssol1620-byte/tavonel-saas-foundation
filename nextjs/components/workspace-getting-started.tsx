"use client";

import Link from "next/link";
import { Check, ChevronDown, CircleHelp } from "lucide-react";
import { useEffect, useId, useState } from "react";
import type { OnboardingStep } from "@/lib/workspace-onboarding";
import type { JourneyState, JourneyStep, Purpose } from "@/lib/workspace-journey";
import type { WorkspaceSurface } from "@/components/workspace-ultimate-shell";
import WorkspacePurposePicker from "@/components/workspace-purpose-picker";

type Props = {
  autoOpenEligible: boolean;
  steps: OnboardingStep[];
  hasActiveWorld: boolean;
  next: { label: string; run: () => void };
  onOpenWorld: () => void;
  /* Optional: the nine-step location rail and purpose picker. Absent, nothing changes. */
  journey?: JourneyStep[];
  purpose?: Purpose | null;
  onPurpose?: (purpose: Purpose) => void;
  onOpenStep?: (surface: WorkspaceSurface) => void;
};

/** The words for a journey step's state. "failed" is written out, never left to colour or to "Now". */
export const JOURNEY_STATE_LABEL: Record<JourneyState, string> = {
  done: "Done",
  current: "Now",
  todo: "To do",
  unavailable: "Not available",
  failed: "Stopped \u2014 retry",
};

const DISMISSED_KEY = "tavonel.workspace.getting-started.dismissed.v1";

export default function WorkspaceGettingStarted({
  autoOpenEligible,
  steps,
  hasActiveWorld,
  next,
  onOpenWorld,
  journey,
  purpose = null,
  onPurpose,
  onOpenStep,
}: Props) {
  const [open, setOpen] = useState(false);
  const guideId = useId();
  const completed = steps.filter((step) => step.done).length;
  const stoppedStep = journey?.find((stop) => stop.state === "failed") ?? null;

  useEffect(() => {
    if (!autoOpenEligible) return;
    try {
      const dismissed = window.localStorage.getItem(DISMISSED_KEY) === "1";
      if (!dismissed && !hasActiveWorld) setOpen(true);
    } catch {
      if (!hasActiveWorld) setOpen(true);
    }
  }, [autoOpenEligible, hasActiveWorld]);

  const dismiss = () => {
    setOpen(false);
    try { window.localStorage.setItem(DISMISSED_KEY, "1"); } catch { /* localStorage can be unavailable */ }
  };

  return (
    <section className="workspace-getting-started" data-open={open} aria-label="Getting started">
      <button
        type="button"
        className="workspace-getting-started-toggle"
        aria-expanded={open}
        aria-controls={open ? guideId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <span><CircleHelp size={15} aria-hidden="true" /><strong>{hasActiveWorld ? "Using your World" : "Getting started"}</strong></span>
        <span>{completed} of {steps.length} complete <ChevronDown size={14} aria-hidden="true" /></span>
      </button>

      {open ? (
        <div className="workspace-getting-started-body" id={guideId}>
          <div className="workspace-getting-started-copy">
            <p className="eyebrow">Workspace setup</p>
            <h2>{hasActiveWorld ? "Your World is ready to use." : "The short path to a useful Compiled World."}</h2>
            <p>
              Add a source, compile a candidate, review what needs a decision, then activate.
              Nothing an AI reads becomes your current World until you activate it.
            </p>
            {hasActiveWorld ? (
              <p>Next, ask a real question. Check the cited passage, then use the result in your work.</p>
            ) : null}
          </div>

          {/* W03: a run that stopped is said first, above the rail, with the retry as the primary action. */}
          {stoppedStep ? (
            <div className="workspace-journey-alert" role="alert" data-state="failed">
              <strong>{stoppedStep.title} stopped.</strong>{" "}
              <span>The last compile did not finish, so it is not counted as processing and nothing was activated. Open the run, then retry.</span>
              <button type="button" onClick={() => onOpenStep?.(stoppedStep.surface)}>Open the stopped run</button>
            </div>
          ) : null}

          {journey ? (
            <ol className="workspace-journey-rail" aria-label="Journey">
              {journey.map((stop) => (
                <li key={stop.id} aria-current={stop.state === "current" || stop.state === "failed" ? "step" : undefined} data-state={stop.state}>
                  <button type="button" disabled={stop.state === "unavailable"} onClick={() => onOpenStep?.(stop.surface)}>
                    {stop.step}. {stop.title}
                    <small> {JOURNEY_STATE_LABEL[stop.state]}</small>
                  </button>
                </li>
              ))}
            </ol>
          ) : null}
          {journey && onPurpose && journey[0]?.state === "current" ? (
            <WorkspacePurposePicker purpose={purpose} onPurpose={onPurpose} />
          ) : null}

          {/*
            Each row's state is read from the workspace, not from a "you have seen this" flag.
            Hiding the guide hides the guide; it cannot tick a step the workspace has not reached.
          */}
          <ol className="workspace-getting-started-steps">
            {steps.map((step) => (
              <li key={step.id} data-done={step.done}>
                <span>{step.done ? <Check size={14} aria-hidden="true" /> : null}</span>
                <div>
                  <strong>{step.title}</strong>
                  <small>{step.detail}</small>
                  <small className="workspace-step-state">{step.done ? "Done" : "To do"}</small>
                </div>
              </li>
            ))}
          </ol>

          <div className="workspace-getting-started-actions">
            <button type="button" onClick={next.run}>{next.label}</button>
            {hasActiveWorld ? <button type="button" className="secondary" onClick={onOpenWorld}>Open World</button> : null}
            <Link href="/docs/use-with-ai">How to use results with AI</Link>
            <button type="button" className="text" onClick={dismiss}>Hide guide</button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
