import type { CompileState } from "../compile-job-store";
import { SIZE_LIMIT_FAILURE_CODES } from "../workspace-failure-copy";
import { NOTES, SCENE_BY_ID, SCENE_ORDER, type RailState, type SceneId } from "./scenes";

/*
  Real facts -> the state of each journey stop (WO-EXP-A1; STATES.md sections 2-6).

  Pure: no clock, no network, no storage. The caller reads the job, the World and the plan and
  passes what it read; this file never guesses what it was not told. A stop is only as true as
  its fact:

  - Activate is `done` only when the active World is the job's own collection (never from `ready`).
  - `review_required` is `held`, locks Activate, and no sentence for it says ready or active.
  - A partial read (files blocked, no decision yet) is `needs-decision`, never complete, and does
    not offer Activate.
  - An unrecognised job state fails closed (`status: "unknown-state"`), like `deriveCompileStageView`.
  - While the latest result is still loading (`settled: false`) nothing is coloured and nothing is
    said but that the result is being checked.
  - Operational and semantic failure come from different code families, never the same code, and
    a code in neither family is semantic with the neutral sentence: no cause is made up.

  Where it overlaps `lib/compile-stage-view.ts` (position, "On hold for review", "Ready for AI")
  the two must agree; rail-state.test.ts proves it over all 13 compile states.
*/

type Surface = "sources" | "runs" | "review" | "world" | "ask";

export type JourneyJobFacts = {
  /** The job's `state`. A string on purpose: a value this build does not know must reach the fail-closed branch, not the type checker. */
  state: string;
  documentsTotal: number;
  documentsReady: number;
  /** Sources the run refused to read and that still wait for the customer. */
  blockedCount: number;
  /** The customer decided what to do about the blocked sources (`blockedResolution` recorded). */
  blockedResolved: boolean;
  errorCode: string | null;
  /** The World collection this job produced; null until it has one. */
  collectionId: string | null;
  /** For `failed` and `cancelled`: the last non-terminal state the ledger recorded. Null when it is not known. */
  lastDurableState: string | null;
};

export type JourneyFacts = {
  /** False while the answer to "what became of the latest run" is still on its way (`resultPending`). */
  settled: boolean;
  /** Stored sources in the workspace. */
  sourceCount: number;
  /** Files still arriving, with the server's own counts. */
  transfer: { stored: number; total: number } | null;
  triage: null | { state: "checking" } | { state: "reviewed"; include: number; needsYou: number; leftOut: number; duplicates: number };
  plan: "none" | "pricing" | "awaiting-approval" | "approved";
  allowance: null | { kind: "quote"; coveredFiles: number; files: number } | { kind: "paused"; done: number; total: number };
  job: JourneyJobFacts | null;
  world: {
    candidate: null | { collectionId: string; validation: "passed" | "failed" | "unknown" };
    active: null | { collectionId: string; revision: number };
    newerCandidateWaiting: boolean;
  };
  use: { hasGroundedAnswer: boolean; hasAiConnection: boolean };
  shareEnabled: boolean;
};

export type StopReason = "cancelled" | "held-back";

export type RailStop = {
  id: SceneId;
  step: number;
  state: RailState;
  /** The sentence for this stop: a count the server gave, or what the state guarantees. Never empty except for a stop with no state to speak of. */
  factLine: string;
  surface: Surface | null;
  reason?: StopReason;
  /** Set when the stop's facts come from an activated World; `previous` when a newer run has not replaced it. */
  revision?: { n: number; previous: boolean };
};

export type JourneyRail = {
  status: "ok" | "loading" | "unknown-state";
  stops: RailStop[];
  now: { scene: SceneId | null; state: RailState | null; line: string };
};

/* ---------------------------------------------------------------- failure families */

/** Infrastructure and service stops: the retry is meaningful and nothing in the files is wrong. */
export const OPERATIONAL_ERROR_CODES: readonly string[] = [
  "COMPILE_JOB_STORE_NOT_CONFIGURED", "COMPILE_JOB_STORE_READ_FAILED", "COMPILE_JOB_STORE_WRITE_FAILED", "COMPILE_JOB_RPC_UNDEFINED",
  "CORE_UNAVAILABLE", "CORE_NOT_CONFIGURED", "COLLECTION_ARTIFACT_PUBLICATION_LEASE_EXPIRED",
  "READING_LISTING_DISAGREEMENT", "SCOPED_RELEASE_NOT_FOUND", "SCOPED_GATE_STORE_FAILED",
  "OCR_DAILY_SPEND_STOP", "OCR_SPEND_UNVERIFIED",
];

/** An input, permission or size stop: it needs a change or a decision, and a retry alone will not help. */
export const SEMANTIC_ERROR_CODES: readonly string[] = [
  ...SIZE_LIMIT_FAILURE_CODES, "NO_DOCUMENT_COULD_BE_READ", "BLOCKED_DECISION_EXPIRED", "READING_NEEDS_OPERATOR_REVIEW",
  "SOURCE_VERSION_AMBIGUOUS", "COMPILE_JOB_SCOPE_INVALID", "COMPILE_JOB_WORKSPACE_LIMIT_REACHED",
  "COMPILE_JOB_AUTHORITY_DENIED", "COMPILE_SOURCE_AUTHORITY_REVOKED", "COMPILE_SOURCE_AUTHORITY_MISSING",
  "COMPILE_SOURCE_AUTHORITY_DISABLED", "SECURITY_BLOCKER_REQUIRES_EXPLICIT_REMOVAL",
];

/* A semantic stop with its own state, because the way out is a plan, not a file. */
export const ALLOWANCE_ERROR_CODES: readonly string[] = [
  "INSUFFICIENT_CREDITS", "KQU_ALLOWANCE_EXHAUSTED", "STORAGE_ALLOWANCE_EXHAUSTED", "TRIAL_FILE_LIMIT_EXCEEDED",
  "TRIAL_PAGE_LIMIT_EXCEEDED", "TRIAL_LIMIT_REACHED", "TRIAL_WORLD_LIMIT_REACHED",
];
const PAGE_ALLOWANCE_CODES: readonly string[] = ["INSUFFICIENT_CREDITS", "TRIAL_PAGE_LIMIT_EXCEEDED"];

export type FailureClass = { kind: "operational" | "semantic" | "allowance"; line: string; known: boolean };

export function classifyErrorCode(code: string | null): FailureClass {
  if (code !== null && OPERATIONAL_ERROR_CODES.includes(code)) return { kind: "operational", line: NOTES.operationalStop, known: true };
  if (code !== null && ALLOWANCE_ERROR_CODES.includes(code)) {
    return { kind: "allowance", line: PAGE_ALLOWANCE_CODES.includes(code) ? NOTES.allowancePages : NOTES.allowanceGeneric, known: true };
  }
  if (code !== null && SIZE_LIMIT_FAILURE_CODES.includes(code)) return { kind: "semantic", line: NOTES.sizeLimit, known: true };
  if (code === "NO_DOCUMENT_COULD_BE_READ") return { kind: "semantic", line: NOTES.noReadableFile, known: true };
  if (code === "BLOCKED_DECISION_EXPIRED") return { kind: "semantic", line: NOTES.decisionExpired, known: true };
  return { kind: "semantic", line: NOTES.neutralStop, known: code !== null && SEMANTIC_ERROR_CODES.includes(code) };
}

/* ---------------------------------------------------------------- job profiles */

type Profile = { done: readonly SceneId[]; active: readonly SceneId[]; awaiting?: SceneId };
const THROUGH_READ: readonly SceneId[] = ["add", "sort", "route", "read"];
const THROUGH_ORGANIZE: readonly SceneId[] = [...THROUGH_READ, "organize"];

/*
  Where each job state puts the run (STATES.md section 2). Typed over `CompileState`, so a state
  added to `COMPILE_STATES` without a row is a compile error here, and a test keeps it a runtime one.
  `failed` and `cancelled` have no position of their own: they sit where the last durable state was.
*/
const PROFILE: Record<CompileState, Profile | null> = {
  draft: { done: ["add"], active: ["sort", "route"] },
  preflight: { done: ["add"], active: ["sort", "route"] },
  awaiting_confirmation: { done: ["add", "sort"], active: [], awaiting: "route" },
  uploading: { done: ["route"], active: ["add"] },
  sanitizing: { done: ["add", "route"], active: ["sort"] },
  reading: { done: ["add", "sort", "route"], active: ["read"] },
  structuring: { done: THROUGH_READ, active: ["organize"] },
  resolving: { done: THROUGH_READ, active: ["organize"] },
  building_world: { done: THROUGH_READ, active: ["organize"] },
  review_required: { done: THROUGH_ORGANIZE, active: [] },
  ready: { done: THROUGH_ORGANIZE, active: [] },
  failed: null,
  cancelled: null,
};

export function isKnownJobState(state: string): state is CompileState {
  return Object.prototype.hasOwnProperty.call(PROFILE, state);
}

const SURFACE: Record<SceneId, Surface | null> = {
  add: "sources", sort: "sources", route: "sources", read: "runs", organize: "runs", review: "review", activate: "world", use: "ask", share: null,
};

/* ---------------------------------------------------------------- small helpers */

const files = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;
const isCount = (n: number) => Number.isSafeInteger(n) && n >= 0;
const readCounts = (ready: number, total: number) => isCount(ready) && isCount(total) && total > 0 && ready <= total;

type Draft = Map<SceneId, Pick<RailStop, "state" | "reason" | "revision"> & { line?: string }>;

function blank(): Draft {
  return new Map(SCENE_ORDER.map((id) => [id, { state: "pending" as RailState }]));
}

function finish(draft: Draft, shareEnabled: boolean, status: JourneyRail["status"] = "ok"): JourneyRail {
  const stops: RailStop[] = [];
  for (const id of SCENE_ORDER) {
    if (id === "share" && !shareEnabled) continue;
    const d = draft.get(id)!;
    stops.push({
      id, step: SCENE_BY_ID[id].step, state: d.state, surface: SURFACE[id],
      // Nothing is said about a stop while the result is loading or the state is unrecognised, except what is already proven.
      factLine: d.line ?? (status === "ok" ? SCENE_BY_ID[id].copy[d.state] ?? "" : ""),
      ...(d.reason ? { reason: d.reason } : {}),
      ...(d.revision ? { revision: d.revision } : {}),
    });
  }
  return { status, stops, now: nowOf(stops, status) };
}

const NOW_TIERS: readonly (readonly RailState[])[] = [
  ["failed-operational", "failed-semantic"], ["held"], ["allowance-exhausted"], ["awaiting-approval"], ["needs-decision"], ["active"],
];

function nowOf(stops: readonly RailStop[], status: JourneyRail["status"]): JourneyRail["now"] {
  if (status === "loading") return { scene: null, state: null, line: NOTES.checking };
  if (status === "unknown-state") return { scene: null, state: null, line: NOTES.unknownState };
  for (const tier of NOW_TIERS) {
    const hits = stops.filter((stop) => tier.includes(stop.state));
    // A failure is where the run died, so the first one wins; every other tier shows the furthest stop.
    const pick = tier[0] === "failed-operational" ? hits[0] : hits[hits.length - 1];
    if (pick) return { scene: pick.id, state: pick.state, line: pick.factLine };
  }
  const firstPending = stops.find((stop) => stop.state === "pending" && stop.id !== "share");
  const last = firstPending ?? [...stops].reverse().find((stop) => stop.state === "done") ?? stops[0]!;
  return { scene: last.id, state: last.state, line: last.factLine };
}

/* ---------------------------------------------------------------- the deriver */

export function deriveJourneyRail(facts: JourneyFacts): JourneyRail {
  const draft = blank();
  const set = (id: SceneId, state: RailState, extra: { line?: string; reason?: StopReason; revision?: RailStop["revision"] } = {}) => {
    draft.set(id, { state, ...extra });
  };

  if (!facts.settled) return finish(draft, facts.shareEnabled, "loading");
  const job = facts.job;
  if (job !== null && !isKnownJobState(job.state)) {
    if (facts.sourceCount > 0) set("add", "done", { line: files(facts.sourceCount) + " stored." });
    return finish(draft, facts.shareEnabled, "unknown-state");
  }

  const { candidate, active } = facts.world;
  // The activated World is this job's result only by the collection id the job produced; never by the job state.
  const activeIsResult = active !== null && (job === null || (job.collectionId !== null && job.collectionId === active.collectionId));
  const previous = active !== null && !activeIsResult ? { n: active.revision, previous: true } : undefined;

  /* ---- Add / Sort / Route from what is stored, triaged and quoted (no job, or before it) ---- */
  const sources = () => {
    if (facts.transfer && facts.transfer.total > 0 && facts.transfer.stored < facts.transfer.total) {
      set("add", "active", { line: `${facts.transfer.stored} of ${files(facts.transfer.total)} stored.` });
    } else if (facts.sourceCount > 0) {
      set("add", "done", { line: `${files(facts.sourceCount)} stored.` });
    }
    const t = facts.triage;
    if (t?.state === "checking") set("sort", "active");
    else if (t?.state === "reviewed") {
      const dup = t.duplicates > 0 ? ` (${t.duplicates} ${t.duplicates === 1 ? "duplicate" : "duplicates"})` : "";
      set("sort", t.needsYou > 0 ? "needs-decision" : "done",
        { line: t.needsYou > 0 ? `${t.include} can be read, ${t.needsYou} need your decision, ${t.leftOut} left out${dup}.` : `${t.include} can be read, ${t.leftOut} left out${dup}.` });
    }
    const a = facts.allowance;
    if (a?.kind === "quote" && a.files > a.coveredFiles && isCount(a.coveredFiles)) {
      set("route", "allowance-exhausted", { line: `${a.coveredFiles} of ${files(a.files)} are covered now; ${a.files - a.coveredFiles} need more pages.` });
    } else if (facts.plan === "approved") set("route", "done");
    else if (facts.plan === "awaiting-approval") set("route", "awaiting-approval");
    else if (facts.plan === "pricing") set("route", "active", { line: "Pricing your plan." });
    else if (facts.sourceCount > 0 && candidate === null) set("route", "active");
  };

  /* ---- Review / Activate / Use from the World ---- */
  const world = () => {
    const resultCandidate = candidate !== null && (job === null || job.collectionId === candidate.collectionId) ? candidate : null;
    // A held result is never active, even if the facts contradict: fail closed to the hold.
    if (job?.state === "review_required" || resultCandidate?.validation === "failed") {
      set("review", "held"); set("activate", "skipped", { reason: "held-back", line: NOTES.locked });
      return;
    }
    if (activeIsResult && active) {
      set("review", "done"); set("activate", "done", { line: `Revision ${active.revision} is active.`, revision: { n: active.revision, previous: false } });
      return;
    }
    set("review", "needs-decision");
    const blockedOpen = job !== null && job.blockedCount > 0 && !job.blockedResolved;
    if (resultCandidate?.validation === "passed" && !blockedOpen) set("activate", "active", { line: facts.world.newerCandidateWaiting && active ? NOTES.newerWaiting : undefined });
    else if (previous && !blockedOpen) set("activate", "pending", { line: `Previous version: revision ${previous.n}.` });
  };

  const usage = () => {
    if (!active) return;
    const revision = { n: active.revision, previous: !activeIsResult && job !== null };
    set("use", facts.use.hasGroundedAnswer ? "done" : "active", { revision });
  };

  /* ---- no job: a first visit, a returning workspace, or a candidate nobody ran from here ---- */
  if (job === null) {
    if (active !== null) {
      for (const id of THROUGH_ORGANIZE) set(id, "done", { revision: { n: active.revision, previous: false } });
      world();
      if (facts.world.newerCandidateWaiting && candidate?.validation !== "failed") {
        // Revision N is still the World; revision N+1 is waiting for a person.
        set("review", "needs-decision"); set("activate", "active", { line: NOTES.newerWaiting });
      }
    } else if (candidate !== null) {
      sources();
      for (const id of THROUGH_ORGANIZE) set(id, "done");
      world();
    } else sources();
    usage();
    if (facts.shareEnabled) set("share", "pending");
    return finish(draft, facts.shareEnabled);
  }

  /* ---- a job ---- */
  const state = job.state as CompileState;
  const profile = PROFILE[state] ?? failureProfile(job);
  for (const id of profile.done) set(id, "done");
  for (const id of profile.active) set(id, "active");
  if (profile.awaiting) set(profile.awaiting, "awaiting-approval");
  if (state === "draft" || state === "preflight") for (const id of ["sort", "route"] as const) set(id, "active", { line: "Checking the source selection." });
  if (state === "sanitizing") set("sort", "active", { line: "Preparing sources." });
  if (state === "uploading" && facts.transfer && facts.transfer.total > 0) {
    set("add", "active", { line: `${facts.transfer.stored} of ${files(facts.transfer.total)} stored.` });
  }

  const working = profile.active.length > 0 || profile.awaiting !== undefined;
  const a = facts.allowance;
  if (a?.kind === "paused" && isCount(a.done) && a.total >= a.done) {
    set("route", "allowance-exhausted", { line: `${a.done} of ${files(a.total)} done; ${a.total - a.done} waiting for more pages.` });
  }

  if (state === "reading" && readCounts(job.documentsReady, job.documentsTotal)) {
    set("read", "active", { line: `${job.documentsReady} of ${files(job.documentsTotal)} read.` });
  }
  // Blocked sources keep Read open until the customer decides; the run may continue for the rest, and is never shown as complete.
  const readReached = profile.done.includes("read") || profile.active.includes("read");
  if (readReached && job.blockedCount > 0) {
    const counts = readCounts(job.documentsReady, job.documentsTotal) ? `${job.documentsReady} of ${files(job.documentsTotal)} read; ` : "";
    set("read", job.blockedResolved ? "done" : "needs-decision",
      { line: `${counts}${job.blockedCount} ${job.blockedResolved ? "left out by your decision" : "need your decision"}.` });
  }

  if (state === "review_required" || state === "ready") world();
  else if (state === "failed" || state === "cancelled") {
    const failedAt = [...profile.active, ...(profile.awaiting ? [profile.awaiting] : [])][0] ?? "review";
    if (state === "cancelled") set(failedAt, "skipped", { reason: "cancelled", line: NOTES.cancelled });
    else {
      const f = classifyErrorCode(job.errorCode);
      set(failedAt, f.kind === "operational" ? "failed-operational" : f.kind === "allowance" ? "allowance-exhausted" : "failed-semantic", { line: f.line });
    }
    if (previous) set("activate", "pending", { line: `Previous version: revision ${previous.n}.` });
  } else if (working && previous) {
    set("activate", "pending", { line: `Previous version: revision ${previous.n}.` });
  }
  usage();
  if (facts.shareEnabled) set("share", "pending");
  return finish(draft, facts.shareEnabled);
}

/*
  Where a failed or cancelled run was: the last durable state when the ledger kept one. When it did
  not, the run is placed on Read, the first stop with no durable proof, with Add, Sort and Route done
  because a job only exists after the selection was approved.
*/
function failureProfile(job: JourneyJobFacts): Profile {
  const last = job.lastDurableState;
  const base = last !== null && isKnownJobState(last) ? PROFILE[last] : null;
  if (base === null) return { done: ["add", "sort", "route"], active: ["read"] };
  if (base.active.length === 0 && base.awaiting === undefined) return { done: base.done.filter((id) => id !== "organize"), active: ["organize"] };
  return base;
}
