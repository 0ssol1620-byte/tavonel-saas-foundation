import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deriveFirstScreen } from "./workspace-first-screen";
import { resolveWorkspaceLocation } from "./workspace-ia";
import { deriveWorkspaceState, type WorkspaceStateInput } from "./workspace-onboarding";

const base: WorkspaceStateInput = {
  customerDataAccess: "open",
  inventoryState: "ready",
  documentCount: 0,
  readyDocumentCount: 0,
  operatorReviewCount: 0,
  activityCount: 0,
  hasCandidate: false,
  candidateNeedsDecision: false,
  collectionReviewRequired: false,
  reviewCount: 0,
  activeRevision: null,
  compileErrorCode: null,
  blockedSourceCount: 0,
  hasGroundedAnswer: false,
  hasAiConnection: false,
};

const input = (overrides: Partial<WorkspaceStateInput> = {}): WorkspaceStateInput => ({ ...base, ...overrides });
const screen = (overrides: Partial<WorkspaceStateInput> = {}) => deriveFirstScreen(input(overrides));
const states = (overrides: Partial<WorkspaceStateInput> = {}) => screen(overrides).steps.map((step) => step.state);
const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

describe("first-screen three-step model", () => {
  it("names the spec s4-1 steps in order", () => {
    const model = screen();
    expect(model.steps.map((step) => step.id)).toEqual(["sources", "build", "ask"]);
    expect(model.steps.map((step) => step.label)).toEqual(["Add your sources", "Build your World", "Ask your World"]);
    expect(model.steps.map((step) => step.description)).toEqual([
      "Upload documents or connect a source.",
      "Turn your sources into structured knowledge.",
      "Get answers grounded in your sources.",
    ]);
    expect(model.steps.map((step) => step.actionLabel)).toEqual(["Upload files", "Build World", "Ask"]);
  });

  it("starts a new workspace at step 1 with one enabled recommended action", () => {
    const model = screen();
    expect(model.mode).toBe("new");
    expect(model.supersedesOnboarding).toBe(false);
    expect(model.stage).toBe("sources");
    expect(states()).toEqual(["current", "upcoming", "upcoming"]);
    expect(model.showOnboarding).toBe(true);
    expect(model.substate).toBe("preparing");
    expect(model.primaryAction).toEqual(deriveWorkspaceState(input()).nextAction);
    expect(model.primaryAction).toEqual({ label: "Choose sources", intent: "upload" });
    expect(model.primaryActionEnabled).toBe(true);
    expect(model.secondaryLink).toEqual({ label: "Connect a source", href: "/workspace/sources", surface: "sources" });
    expect(resolveWorkspaceLocation("/workspace/sources", "").surface).toBe(model.secondaryLink!.surface);
    expect(model.showConnectAi).toBe(false);
  });

  it("moves returning workspaces with ready sources to step 2 without claiming the World is built", () => {
    const model = screen({ documentCount: 2, readyDocumentCount: 2 });
    expect(model.stage).toBe("build");
    expect(states({ documentCount: 2, readyDocumentCount: 2 })).toEqual(["done", "current", "upcoming"]);
    expect(model.substate).toBe("ready");
    expect(model.showOnboarding).toBe(true);
    expect(model.primaryAction).toEqual(deriveWorkspaceState(input({ documentCount: 2, readyDocumentCount: 2 })).nextAction);
    expect(model.primaryAction).toEqual({ label: "Choose sources to compile", surface: "sources" });
    expect(model.primaryActionEnabled).toBe(true);
    expect(model.secondaryLink).toEqual({ label: "View sources", href: "/workspace/sources", surface: "sources" });
  });

  it("keeps compiling inside step 2 with only the server-confirmed state", () => {
    const compiling = input({ documentCount: 2, readyDocumentCount: 2, activityCount: 2 });
    const model = deriveFirstScreen(compiling);
    expect(model.stage).toBe("build");
    expect(model.substate).toBe("compiling");
    expect(model.steps.map((step) => step.state)).toEqual(["done", "current", "upcoming"]);
    expect(model.primaryAction).toEqual(deriveWorkspaceState(compiling).nextAction);
    expect(model.primaryAction).toEqual({ label: "View progress", surface: "activity" });
    // No invented progress signal: the model carries states and counts only.
    expect(JSON.stringify(model)).not.toMatch(/%|\bETA\b|percent|estimated|remaining time|live\s*compile/i);
  });

  it("treats review as a sub-state of step 2, never as a completed World", () => {
    const review = input({ documentCount: 2, readyDocumentCount: 2, hasCandidate: true, candidateNeedsDecision: true });
    const model = deriveFirstScreen(review);
    expect(model.stage).toBe("build");
    expect(model.substate).toBe("review");
    expect(model.reviewHeld).toBe(false);
    expect(model.steps.map((step) => step.state)).toEqual(["done", "current", "upcoming"]);
    expect(model.primaryAction).toEqual(deriveWorkspaceState(review).nextAction);
    expect(model.primaryAction).toEqual({ label: "Review & activate", surface: "review" });

    const held = input({ documentCount: 2, readyDocumentCount: 2, hasCandidate: true, candidateNeedsDecision: true, collectionReviewRequired: true, reviewCount: 2 });
    const heldModel = deriveFirstScreen(held);
    expect(heldModel.stage).toBe("build");
    expect(heldModel.substate).toBe("review");
    expect(heldModel.reviewHeld).toBe(true);
    expect(heldModel.primaryAction).toEqual(deriveWorkspaceState(held).nextAction);
    expect(heldModel.primaryAction).toEqual({ label: "See why it is on hold", surface: "review" });
    expect(heldModel.steps.map((step) => step.state)).toEqual(["done", "current", "upcoming"]);
  });

  it("reaches step 3 only on a server-confirmed active World, then hides onboarding", () => {
    const active = input({ documentCount: 2, readyDocumentCount: 2, hasCandidate: true, activeRevision: 4 });
    const model = deriveFirstScreen(active);
    expect(model.stage).toBe("ask");
    expect(model.steps.map((step) => step.state)).toEqual(["done", "done", "current"]);
    expect(model.showOnboarding).toBe(false);
    expect(model.showConnectAi).toBe(true);
    expect(model.substate).toBe("active");
    expect(model.primaryAction).toEqual(deriveWorkspaceState(active).nextAction);
    expect(model.primaryAction).toEqual({ label: "Use with AI", surface: "ask" });
    expect(model.secondaryLink).toEqual({ label: "Connect your AI", href: "/workspace/settings?view=ai", surface: "ask" });
    const target = resolveWorkspaceLocation("/workspace/settings", "?view=ai");
    expect(target.surface).toBe(model.secondaryLink!.surface);
    expect(model.primaryActionEnabled).toBe(true);
  });

  it("keeps an active World active while a newer run or draft is in flight, and keeps next-action priority", () => {
    const running = input({ documentCount: 2, readyDocumentCount: 2, activeRevision: 4, activityCount: 1 });
    const runningModel = deriveFirstScreen(running);
    expect(runningModel.stage).toBe("ask");
    expect(runningModel.substate).toBe("compiling");
    expect(runningModel.showOnboarding).toBe(false);
    expect(runningModel.primaryAction).toEqual(deriveWorkspaceState(running).nextAction);
    expect(runningModel.primaryAction).toEqual({ label: "View progress", surface: "activity" });
    expect(runningModel.steps.map((step) => step.state)).toEqual(["done", "done", "current"]);

    const draft = input({ documentCount: 2, readyDocumentCount: 2, activeRevision: 4, hasCandidate: true, candidateNeedsDecision: true });
    const draftModel = deriveFirstScreen(draft);
    expect(draftModel.stage).toBe("ask");
    expect(draftModel.substate).toBe("review");
    expect(draftModel.primaryAction).toEqual(deriveWorkspaceState(draft).nextAction);
    expect(draftModel.primaryAction).toEqual({ label: "Review & activate", surface: "review" });
  });

  it("lets the existing top-level access states supersede onboarding with the same disabled semantics", () => {
    const rows: Array<{ label: string; overrides: Partial<WorkspaceStateInput>; mode: string; action: ReturnType<typeof deriveWorkspaceState>["nextAction"]; enabled: boolean }> = [
      { label: "loading", overrides: { inventoryState: "loading" }, mode: "loading", action: { label: "Loading" }, enabled: false },
      { label: "unavailable", overrides: { inventoryState: "unavailable" }, mode: "unavailable", action: { label: "Retry loading sources", intent: "refresh" }, enabled: true },
      {
        label: "source_pending",
        overrides: { inventoryState: "unavailable", inventoryRefusalCode: "SUBSCRIPTION_REQUIRED", customerDataAccess: "closed", sourcePending: "terms_acceptance_required" },
        mode: "source_pending", action: { label: "See the step below" }, enabled: false,
      },
      {
        label: "plan_required",
        overrides: { inventoryState: "unavailable", inventoryRefusalCode: "SUBSCRIPTION_REQUIRED", customerDataAccess: "closed", sourcePending: "legacy" },
        mode: "plan_required", action: { label: "See plans" }, enabled: false,
      },
      {
        label: "intake closed with saved sources",
        overrides: { documentCount: 2, readyDocumentCount: 2, customerDataAccess: "closed" },
        mode: "returning", action: { label: "View saved sources", surface: "sources" }, enabled: true,
      },
      {
        label: "access checking",
        overrides: { documentCount: 1, customerDataAccess: "checking" },
        mode: "returning", action: { label: "Checking access" }, enabled: false,
      },
      {
        label: "access unavailable",
        overrides: { documentCount: 1, customerDataAccess: "unavailable", accessFailureSentence: "The access check failed." },
        mode: "returning", action: { label: "Contact support", intent: "contact" }, enabled: true,
      },
    ];
    for (const row of rows) {
      const state = input(row.overrides);
      const model = deriveFirstScreen(state);
      expect(model.mode, row.label).toBe(row.mode);
      expect(model.supersedesOnboarding, row.label).toBe(true);
      expect(model.stage, row.label).toBeNull();
      expect(model.showOnboarding, row.label).toBe(false);
      expect(model.secondaryLink, row.label).toBeNull();
      expect(model.showConnectAi, row.label).toBe(false);
      expect(model.steps.map((step) => step.state), row.label).toEqual(["upcoming", "upcoming", "upcoming"]);
      expect(model.substate, row.label).toBeNull();
      expect(model.primaryAction, row.label).toEqual(deriveWorkspaceState(state).nextAction);
      expect(model.primaryAction, row.label).toEqual(row.action);
      expect(model.primaryActionEnabled, row.label).toBe(row.enabled);
    }
  });

  it("keeps an already active World on step 3 even when new file access is closed", () => {
    const state = input({ documentCount: 2, readyDocumentCount: 2, activeRevision: 3, customerDataAccess: "closed" });
    const model = deriveFirstScreen(state);
    expect(model.supersedesOnboarding).toBe(false);
    expect(model.stage).toBe("ask");
    expect(model.substate).toBe("active");
    expect(model.primaryAction).toEqual(deriveWorkspaceState(state).nextAction);
    expect(model.primaryAction).toEqual({ label: "Use with AI", surface: "ask" });
    expect(model.showConnectAi).toBe(true);
  });

  it("keeps compile outcomes and partial inventories inside step 2 with the existing priority", () => {
    const cases: Array<{ overrides: Partial<WorkspaceStateInput>; substate: string; action: ReturnType<typeof deriveWorkspaceState>["nextAction"] }> = [
      { overrides: { inventoryState: "ready", documentCount: 4, readyDocumentCount: 4, resultPending: true }, substate: "checking", action: { label: "Loading" } },
      { overrides: { documentCount: 4, compileErrorCode: "COMPILE_TIMEOUT" }, substate: "stopped", action: { label: "Open activity", surface: "activity" } },
      { overrides: { documentCount: 4, compileJobState: "ready" }, substate: "finished", action: { label: "View compile runs", surface: "runs" } },
      { overrides: { documentCount: 4, compileJobState: "review_required" }, substate: "review", action: { label: "View compile runs", surface: "runs" } },
      { overrides: { documentCount: 4, compileJobState: "cancelled" }, substate: "stopped", action: { label: "View compile runs", surface: "runs" } },
      { overrides: { documentCount: 4, compileJobState: "failed" }, substate: "stopped", action: { label: "Open activity", surface: "activity" } },
      { overrides: { documentCount: 2, readyDocumentCount: 2, inventoryPartial: { documentIds: ["d1"], truncated: false } }, substate: "blocked", action: { label: "Retry loading sources", intent: "refresh" } },
      { overrides: { documentCount: 2, operatorReviewCount: 2 }, substate: "preparing", action: { label: "Open sources needing review", surface: "sources" } },
    ];
    for (const row of cases) {
      const state = input(row.overrides);
      const model = deriveFirstScreen(state);
      expect(model.stage, JSON.stringify(row.overrides)).toBe("build");
      expect(model.substate, JSON.stringify(row.overrides)).toBe(row.substate);
      expect(model.primaryAction, JSON.stringify(row.overrides)).toEqual(deriveWorkspaceState(state).nextAction);
      expect(model.primaryAction, JSON.stringify(row.overrides)).toEqual(row.action);
      expect(model.primaryActionEnabled, JSON.stringify(row.overrides)).toBe(Boolean(row.action.surface || row.action.intent));
    }
  });

  it("derives only from server state with one recommended action across a matrix", () => {
    const matrix: WorkspaceStateInput[] = [
      input(),
      input({ documentCount: 1 }),
      input({ documentCount: 2, readyDocumentCount: 2 }),
      input({ documentCount: 2, readyDocumentCount: 2, activityCount: 2 }),
      input({ documentCount: 2, readyDocumentCount: 2, hasCandidate: true, candidateNeedsDecision: true }),
      input({ documentCount: 2, readyDocumentCount: 2, hasCandidate: true, candidateNeedsDecision: true, collectionReviewRequired: true }),
      input({ documentCount: 2, readyDocumentCount: 2, activeRevision: 4 }),
      input({ documentCount: 2, readyDocumentCount: 2, activeRevision: 4, activityCount: 1 }),
      input({ documentCount: 2, readyDocumentCount: 2, activeRevision: 4, hasCandidate: true, candidateNeedsDecision: true }),
      input({ documentCount: 4, compileErrorCode: "COMPILE_TIMEOUT" }),
      input({ documentCount: 4, compileJobState: "cancelled" }),
      input({ inventoryState: "loading" }),
      input({ inventoryState: "unavailable" }),
      input({ documentCount: 2, customerDataAccess: "closed" }),
      input({ documentCount: 2, customerDataAccess: "unavailable" }),
      input({ inventoryState: "unavailable", inventoryRefusalCode: "SUBSCRIPTION_REQUIRED", customerDataAccess: "closed", sourcePending: "terms_acceptance_required" }),
      input({ inventoryState: "unavailable", inventoryRefusalCode: "SUBSCRIPTION_REQUIRED", customerDataAccess: "closed", sourcePending: "legacy" }),
    ];
    for (const state of matrix) {
      const model = deriveFirstScreen(state);
      expect(model.primaryAction).toEqual(deriveWorkspaceState(state).nextAction);
      expect(model.primaryActionEnabled).toBe(Boolean(model.primaryAction.surface || model.primaryAction.intent));
      const current = model.steps.filter((step) => step.state === "current");
      expect(current.length, JSON.stringify(state)).toBe(model.stage === null ? 0 : 1);
      expect(model.stage === null, JSON.stringify(state)).toBe(model.supersedesOnboarding);
      expect(model.secondaryLink === null).toBe(model.stage === null);
      expect(model.showConnectAi).toBe(state.activeRevision !== null);
      expect(JSON.stringify(model)).not.toMatch(/%|\bETA\b|percent|estimated|remaining time|live\s*compile|conflict|contradiction/i);
    }
    // The stage follows real facts, not a local flag: empty -> step 1, sources -> step 2, active -> step 3.
    expect(screen().stage).toBe("sources");
    expect(screen({ documentCount: 2, readyDocumentCount: 2 }).stage).toBe("build");
    expect(screen({ documentCount: 2, readyDocumentCount: 2, activeRevision: 1 }).stage).toBe("ask");
  });

  it("wires the pure stage into the shell from the page's real state input, with no new public copy", () => {
    const page = source("app/workspace/page.tsx");
    expect(page).toContain("const firstScreen = deriveFirstScreen(workspaceStateInput);");
    expect(page).toContain("stage={firstScreen.stage}");
    expect(source("components/workspace-ultimate-shell.tsx")).toContain("data-stage={stage ?? undefined}");
    for (const path of ["lib/workspace-ia.ts", "lib/workspace-first-screen.ts"]) {
      const text = source(path);
      expect(text, path).not.toMatch(/live\s*compile/i);
      expect(text, path).not.toMatch(/chatgpt\.com\/c\/|0ssol1620|40\s*%|6\s*[-–]\s*7\s*%/i);
    }
  });
});
