import type { CompileState } from "../compile-job-store";
import { JOURNEY_WORDS, JOURNEY_WORD_IDS, type JourneyWordId } from "./vocabulary";

/*
  The journey, as data (WO-EXP-A0). One plain module, no "use client": the workspace rail, the
  marketing walkthrough and the agent narration all read these rows and none forks them.

  This file says what a scene *means* and what facts it may read. It decides nothing: the state
  of a scene is `deriveJourneyRail` (rail-state.ts), from real facts only. Copy here is the
  sentence a state guarantees, with no number in it; a number is added by the deriver, from a
  count the server gave.

  Korean is carried for labels only. The intents have no approved Korean sentence yet, and one
  is not invented here.
*/

export type SceneId = JourneyWordId;

/*
  One alphabet for every stop (STATES.md section 1, in the lane brief's names).
  `skipped` is "will not happen in this run" (cancelled, locked behind a hold, optional and off);
  the stop's `reason` says which. Operational and semantic failure are different states with
  different recovery, never one "error".
*/
export const RAIL_STATES = [
  "pending", "active", "done", "held",
  "failed-operational", "failed-semantic", "skipped",
  "awaiting-approval", "needs-decision", "allowance-exhausted",
] as const;
export type RailState = (typeof RAIL_STATES)[number];

/** The facts a scene may read, as paths into `JourneyFacts` (rail-state.ts). A test resolves each one. */
export type FactPath =
  | "settled" | "sourceCount" | "transfer" | "triage" | "plan" | "allowance"
  | "job.state" | "job.documentsTotal" | "job.documentsReady" | "job.blockedCount" | "job.blockedResolved"
  | "job.errorCode" | "job.collectionId" | "job.lastDurableState"
  | "world.candidate" | "world.active" | "world.newerCandidateWaiting"
  | "use.hasGroundedAnswer" | "use.hasAiConnection" | "shareEnabled";

export type Scene = {
  id: SceneId;
  step: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  label: { en: string; ko: string };
  /** One sentence in the customer's words (VOCABULARY.md 1.1). English only until a Korean sentence is approved. */
  intent: { en: string };
  /** Compile job states during which this scene is where the run is. Every state appears in exactly one scene, except failed and cancelled. */
  frontierStates: readonly CompileState[];
  /** What each state guarantees, in plain words and without a number. */
  copy: Partial<Record<RailState, string>>;
  /** The facts this scene reads; nothing else may drive it. */
  needs: readonly FactPath[];
  optional?: boolean;
};

/* Sentences that belong to a reason rather than a state; shared with the deriver. */
export const NOTES = {
  cancelled: "Cancelled. Your stored files remain in Knowledge.",
  locked: "A version that was held back cannot be activated from the workspace.",
  shareUnavailable: "Not available yet.",
  newerWaiting: "A newer version is waiting.",
  checking: "Checking your latest result.",
  unknownState: "Run state unavailable. Refresh the run details before taking another action.",
  neutralStop: "This run stopped. Nothing in your files was changed.",
  operationalStop: "This run stopped on our side. Your files are unchanged.",
  sizeLimit: "The result is larger than one World can hold, and running the same files again gives the same result.",
  noReadableFile: "No file in this run could be read.",
  decisionExpired: "This run waited 7 days for a decision about files that could not be read, so it stopped.",
  allowancePages: "Your plan's pages are used up.",
  allowanceGeneric: "Your plan's allowance is used up.",
  noTriage: "Not checked yet.",
} as const;

type SceneBody = Omit<Scene, "id" | "step" | "label" | "intent">;
const row = (id: SceneId, step: Scene["step"], intent: string, body: SceneBody): Scene =>
  ({ id, step, label: JOURNEY_WORDS[id], intent: { en: intent }, ...body });

export const JOURNEY_SCENES: readonly Scene[] = [
  row("add", 1, "Your files go in.", {
    frontierStates: ["uploading"],
    copy: { pending: "Add files to begin.", active: "Files are arriving.", done: "Your files are stored." },
    needs: ["settled", "sourceCount", "transfer", "job.state"],
  }),
  row("sort", 2, "TAVONEL checks each file and says what to do with it.", {
    frontierStates: ["draft", "preflight", "sanitizing"],
    copy: { pending: NOTES.noTriage, active: "Checking your files.", "needs-decision": "Some files need your decision.", done: "Your files are checked." },
    needs: ["settled", "sourceCount", "triage", "job.state"],
  }),
  row("route", 3, "A plan shows how each file will be read and what it costs. You approve it.", {
    frontierStates: ["awaiting_confirmation"],
    copy: {
      pending: "No plan yet.", active: "Choose the sources for the next run.",
      "awaiting-approval": "Your plan is ready. Nothing has been spent.",
      "allowance-exhausted": NOTES.allowanceGeneric, done: "The plan is approved.",
    },
    needs: ["settled", "sourceCount", "plan", "allowance", "job.state", "job.errorCode"],
  }),
  row("read", 4, "Pages are read into text, each piece with its page and region.", {
    frontierStates: ["reading"],
    copy: {
      pending: "Not started.", active: "Reading your files.", "needs-decision": "Some files need your decision.",
      done: "Your files are read.", "failed-operational": NOTES.operationalStop, "failed-semantic": NOTES.neutralStop,
    },
    needs: ["settled", "job.state", "job.documentsTotal", "job.documentsReady", "job.blockedCount", "job.blockedResolved", "job.errorCode", "job.lastDurableState"],
  }),
  row("organize", 5, "Entities and relations are built from what was read.", {
    frontierStates: ["structuring", "resolving", "building_world"],
    copy: {
      pending: "Not started.", active: "Organizing what was read.",
      done: "A candidate exists.", "failed-operational": NOTES.operationalStop, "failed-semantic": NOTES.neutralStop,
    },
    needs: ["settled", "job.state", "job.errorCode", "job.lastDurableState", "world.candidate"],
  }),
  row("review", 6, "The result is checked against its evidence.", {
    frontierStates: ["review_required", "ready"],
    copy: {
      pending: "Not started.", "needs-decision": "Review the candidate before it can be used.",
      held: "On hold for review.", done: "Reviewed.",
    },
    needs: ["settled", "job.state", "job.collectionId", "world.candidate", "world.active"],
  }),
  row("activate", 7, "A person makes one version the World your AI reads.", {
    frontierStates: [],
    copy: { pending: "Not started.", active: "Only you can activate it.", done: "Your World is active.", skipped: NOTES.locked },
    needs: ["settled", "job.state", "job.collectionId", "world.candidate", "world.active", "world.newerCandidateWaiting"],
  }),
  row("use", 8, "Ask, search, export, connect your AI, keep it current.", {
    frontierStates: [],
    copy: { pending: "Not started.", active: "Ask your World a question.", done: "A grounded answer came back." },
    needs: ["settled", "world.active", "use.hasGroundedAnswer", "use.hasAiConnection"],
  }),
  row("share", 9, "Give or sell a World you own.", {
    frontierStates: [], optional: true,
    copy: { skipped: NOTES.shareUnavailable },
    needs: ["shareEnabled"],
  }),
];

export const SCENE_BY_ID: Readonly<Record<SceneId, Scene>> =
  Object.fromEntries(JOURNEY_SCENES.map((scene) => [scene.id, scene])) as Record<SceneId, Scene>;

/* Scene order as the vocabulary defines it; `share` is last and optional. */
export const SCENE_ORDER: readonly SceneId[] = JOURNEY_WORD_IDS;
