import type { WorkspaceStage } from "./workspace-ia";
import {
  deriveWorkspaceMode,
  deriveWorkspaceState,
  type WorkspaceNextAction,
  type WorkspaceStateInput,
} from "./workspace-onboarding";

/*
  WSR PR1 - first-screen three-step model (spec 2026-12-18 s4-1, s4-2, s4-4; Q62).

  One pure derivation of the first-screen progressive disclosure:
    1. Add your sources   - Upload documents or connect a source.
    2. Build your World   - Turn your sources into structured knowledge.
    3. Ask your World     - Get answers grounded in your sources. (+ Connect your AI once a World is active)

  Rules this module keeps:
  - Real server state only. Every step state comes from WorkspaceStateInput (inventory count, ready count,
    candidate, activity, active revision, access), never from a local "seen it" flag. No percentage, no ETA,
    no per-pass animation and no invented intermediate artefact: the compile output is binary to the client.
  - Access states are not onboarding steps (spec s4-4). loading, unavailable, plan_required, source_pending
    and intake closed supersede the steps: `supersedesOnboarding` is true, `stage` is null and no step is
    current. When a World is already active the onboarding steps give way to the Active World (`stage` is
    "ask", `showOnboarding` is false) even if the same workspace also has a newer run or draft.
  - Review is a sub-state of step 2, never a completion of it: only `activeRevision !== null` completes
    "Build your World". Candidate generation and activation are never collapsed into one "done".
  - One recommended action. `primaryAction` is `deriveWorkspaceState(input).nextAction` verbatim, so the
    existing branch priority (loading > source_pending > plan_required > unavailable > checking result >
    compiling > review hold > review > active > compile error > compile job state > partial inventory >
    access > ready sources > source review > preparing) and the active/disabled state of that control are
    preserved without a second ladder. `primaryActionEnabled` is false exactly when the existing hero
    disables its button (no surface and no runnable intent).
  - Copy status: step labels/descriptions are the spec s4-1 wording and are marked founder-copy-approval
    gated for S0; no new public headline is rendered by PR1. The existing next-action copy is untouched.
*/

export type FirstScreenStepId = WorkspaceStage;

export type FirstScreenStepState = "done" | "current" | "upcoming";

export type FirstScreenSubstate =
  | "checking"
  | "compiling"
  | "review"
  | "active"
  | "stopped"
  | "finished"
  | "blocked"
  | "ready"
  | "preparing"
  | null;

export type FirstScreenStep = {
  id: FirstScreenStepId;
  label: string;
  description: string;
  /** The step's own primary button label in spec s4-1 (copy-approval gated; not wired as new copy in PR1). */
  actionLabel: string;
  state: FirstScreenStepState;
};

export type FirstScreenSecondaryLink = {
  label: string;
  href: string;
  /** The surface the link resolves to through the IA contract (resolveWorkspaceLocation). */
  surface: "sources" | "ask";
};

export type FirstScreenView = {
  /** Top-level access state instead of onboarding (spec s4-4); mirrors WorkspaceMode. */
  mode: ReturnType<typeof deriveWorkspaceMode>;
  supersedesOnboarding: boolean;
  /** The one recommended step, or null when a top-level access state supersedes onboarding. */
  stage: WorkspaceStage | null;
  steps: FirstScreenStep[];
  /** Sub-state inside step 2 (or the Active branch), taken from the same branch that won in deriveWorkspaceState. */
  substate: FirstScreenSubstate;
  /** True when candidateNeedsDecision && collectionReviewRequired: the result is held back, not merely awaiting review. */
  reviewHeld: boolean;
  /** Show the onboarding steps: false on top-level access states and once a World is active (Active screen). */
  showOnboarding: boolean;
  /** The single recommended action, verbatim from deriveWorkspaceState; never a second competing action. */
  primaryAction: WorkspaceNextAction;
  /** False when the existing hero renders that control disabled (no surface and no intent). */
  primaryActionEnabled: boolean;
  /** Quiet secondary link for the current step (spec s4-1 "secondary link"), null when superseded. */
  secondaryLink: FirstScreenSecondaryLink | null;
  /** Step 3's "+ Connect your AI": only once a World is active (activation is the server-confirmed gate). */
  showConnectAi: boolean;
};

const STEPS: ReadonlyArray<Omit<FirstScreenStep, "state">> = [
  { id: "sources", label: "Add your sources", description: "Upload documents or connect a source.", actionLabel: "Upload files" },
  { id: "build", label: "Build your World", description: "Turn your sources into structured knowledge.", actionLabel: "Build World" },
  { id: "ask", label: "Ask your World", description: "Get answers grounded in your sources.", actionLabel: "Ask" },
];

const SECONDARY: Record<WorkspaceStage, FirstScreenSecondaryLink> = {
  sources: { label: "Connect a source", href: "/workspace/sources", surface: "sources" },
  build: { label: "View sources", href: "/workspace/sources", surface: "sources" },
  ask: { label: "Connect your AI", href: "/workspace/settings?view=ai", surface: "ask" },
};

/** Top-level modes that are access states, never onboarding steps (spec s4-4). */
const ACCESS_MODES: ReadonlySet<ReturnType<typeof deriveWorkspaceMode>> = new Set(["loading", "unavailable", "plan_required", "source_pending"]);

export function deriveFirstScreen(input: WorkspaceStateInput): FirstScreenView {
  const mode = deriveWorkspaceMode(input);
  const state = deriveWorkspaceState(input);
  const active = input.activeRevision !== null;
  // Intake closed (checking / closed / unavailable) supersedes onboarding until a World is already active:
  // a workspace with saved sources but closed file access cannot add or compile anything (spec s4-4).
  const intakeClosed = input.customerDataAccess !== "open" && !active;
  const supersedesOnboarding = ACCESS_MODES.has(mode) || intakeClosed;

  let stage: WorkspaceStage | null = null;
  if (!supersedesOnboarding) {
    if (active) stage = "ask";
    else if (input.documentCount > 0 || input.hasCandidate || input.activityCount > 0 || input.compileErrorCode !== null || input.compileJobState != null) stage = "build";
    else stage = "sources";
  }

  const sourcesDone = input.documentCount > 0;
  const buildDone = active;
  const steps: FirstScreenStep[] = STEPS.map((step) => ({
    ...step,
    state: stage === null
      ? "upcoming"
      : step.id === "sources"
        ? sourcesDone ? "done" : stage === "sources" ? "current" : "upcoming"
        : step.id === "build"
          ? buildDone ? "done" : stage === "build" ? "current" : "upcoming"
          : stage === "ask" ? "current" : "upcoming",
  }));

  // Same order as deriveWorkspaceState's branches, so the sub-state never contradicts the sentence beside it.
  let substate: FirstScreenSubstate = null;
  let reviewHeld = false;
  if (!supersedesOnboarding) {
    if (mode === "returning" && input.resultPending) substate = "checking";
    else if (input.activityCount > 0) substate = "compiling";
    else if (input.candidateNeedsDecision) {
      substate = "review";
      reviewHeld = input.collectionReviewRequired;
    } else if (active) substate = "active";
    else if (input.compileErrorCode !== null) substate = "stopped";
    else if (input.compileJobState === "ready" && !input.hasCandidate) substate = "finished";
    else if (input.compileJobState === "review_required") substate = "review";
    else if (input.compileJobState === "cancelled" || input.compileJobState === "failed") substate = "stopped";
    else if (input.inventoryPartial) substate = "blocked";
    else if (input.customerDataAccess !== "open") substate = "blocked";
    else if (input.readyDocumentCount > 0) substate = "ready";
    else substate = "preparing";
  }

  return {
    mode,
    supersedesOnboarding,
    stage,
    steps,
    substate,
    reviewHeld,
    showOnboarding: !supersedesOnboarding && (stage === "sources" || stage === "build"),
    primaryAction: state.nextAction,
    primaryActionEnabled: Boolean(state.nextAction.surface || state.nextAction.intent),
    secondaryLink: stage === null ? null : SECONDARY[stage],
    showConnectAi: active,
  };
}
