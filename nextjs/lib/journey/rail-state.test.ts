import { describe, expect, it } from "vitest";
import { COMPILE_STATES, type CompileState } from "../compile-job-store";
import { deriveCompileStageView } from "../compile-stage-view";
import {
  ALLOWANCE_ERROR_CODES, OPERATIONAL_ERROR_CODES, SEMANTIC_ERROR_CODES, classifyErrorCode, deriveJourneyRail, isKnownJobState,
  type JourneyFacts, type JourneyJobFacts, type JourneyRail, type RailStop,
} from "./rail-state";
import { JOURNEY_SCENES, NOTES, SCENE_ORDER, type RailState, type SceneId } from "./scenes";
import { FORBIDDEN_FOR_HELD_OR_PARTIAL } from "./vocabulary";

/* ------------------------------------------------------------------ fixtures */

const NO_WORLD: JourneyFacts["world"] = { candidate: null, active: null, newerCandidateWaiting: false };
const facts = (over: Partial<JourneyFacts> = {}): JourneyFacts => ({
  settled: true, sourceCount: 3, transfer: null, triage: null, plan: "none", allowance: null, job: null, world: NO_WORLD,
  use: { hasGroundedAnswer: false, hasAiConnection: false }, shareEnabled: false, ...over,
});
const job = (state: string, over: Partial<JourneyJobFacts> = {}): JourneyJobFacts => ({
  state, documentsTotal: 3, documentsReady: 1, blockedCount: 0, blockedResolved: false, errorCode: null, collectionId: null, lastDurableState: null, ...over,
});

const LETTER: Record<RailState, string> = {
  pending: "P", active: "A", done: "D", held: "H", "failed-operational": "O", "failed-semantic": "F", skipped: "S",
  "awaiting-approval": "W", "needs-decision": "N", "allowance-exhausted": "X",
};
/* add sort route read organize review activate use */
const row = (rail: JourneyRail) => rail.stops.filter((stop) => stop.id !== "share").map((stop) => LETTER[stop.state]).join("");
const stop = (rail: JourneyRail, id: SceneId): RailStop => rail.stops.find((entry) => entry.id === id)!;
const states = (rail: JourneyRail) => Object.fromEntries(rail.stops.map((entry) => [entry.id, entry.state])) as Record<SceneId, RailState>;

/* ------------------------------------------------------------------ 13 states x 4 worlds */

type WorldCase = "none" | "candidate" | "active" | "newer";
const WORLDS: Record<WorldCase, (collectionId: string | null) => JourneyFacts["world"]> = {
  none: () => NO_WORLD,
  candidate: () => ({ candidate: { collectionId: "c1", validation: "passed" }, active: null, newerCandidateWaiting: false }),
  active: () => ({ candidate: { collectionId: "c1", validation: "passed" }, active: { collectionId: "c1", revision: 1 }, newerCandidateWaiting: false }),
  newer: () => ({ candidate: { collectionId: "c1", validation: "passed" }, active: { collectionId: "c0", revision: 1 }, newerCandidateWaiting: true }),
};
/* A job has a collection only once it has produced a candidate. */
const collectionOf = (state: CompileState) => (state === "ready" || state === "review_required" ? "c1" : null);

/*
  add sort route read organize review activate use. STATES.md section 2, written out by hand.
  P pending, A active, D done, H held, O failed (service), F failed (this file), S skipped, W awaiting your approval, N needs you.
*/
const IN_FLIGHT: Partial<Record<CompileState, string>> = {
  draft: "DAAPPPPP", preflight: "DAAPPPPP", awaiting_confirmation: "DDWPPPPP", uploading: "APDPPPPP", sanitizing: "DADPPPPP",
  reading: "DDDAPPPP", structuring: "DDDDAPPP", resolving: "DDDDAPPP", building_world: "DDDDAPPP",
};
const withUse = (letters: string) => `${letters.slice(0, 7)}A`; // an activated World stays usable while a newer run works
const EXPECTED: Record<CompileState, Record<WorldCase, string>> = (() => {
  const out = {} as Record<CompileState, Record<WorldCase, string>>;
  for (const [state, base] of Object.entries(IN_FLIGHT) as [CompileState, string][]) {
    // The previous version's World is not this run's outcome: Activate stays pending, Use is the old World's.
    out[state] = { none: base, candidate: base, active: withUse(base), newer: withUse(base) };
  }
  out.review_required = { none: "DDDDDHSP", candidate: "DDDDDHSP", active: "DDDDDHSA", newer: "DDDDDHSA" };
  out.ready = { none: "DDDDDNPP", candidate: "DDDDDNAP", active: "DDDDDDDA", newer: "DDDDDNAA" };
  out.failed = { none: "DDDFPPPP", candidate: "DDDFPPPP", active: "DDDFPPPA", newer: "DDDFPPPA" };
  out.cancelled = { none: "DDDSPPPP", candidate: "DDDSPPPP", active: "DDDSPPPA", newer: "DDDSPPPA" };
  return out;
})();

describe("every compile state, with every world", () => {
  it("has a mapping for each value of COMPILE_STATES, so a new state cannot slip through", () => {
    for (const state of COMPILE_STATES) {
      expect(isKnownJobState(state), state).toBe(true);
      expect(EXPECTED[state], state).toBeDefined();
    }
    expect(Object.keys(EXPECTED).sort()).toEqual([...COMPILE_STATES].sort());
    const placed = new Set(JOURNEY_SCENES.flatMap((scene) => scene.frontierStates));
    for (const state of COMPILE_STATES) if (state !== "failed" && state !== "cancelled") expect(placed.has(state), state).toBe(true);
  });

  for (const state of COMPILE_STATES) {
    for (const world of Object.keys(WORLDS) as WorldCase[]) {
      it(`${state} + ${world} world`, () => {
        const collectionId = collectionOf(state);
        const rail = deriveJourneyRail(facts({ job: job(state, { collectionId }), world: WORLDS[world](collectionId) }));
        expect(rail.status).toBe("ok");
        expect(row(rail)).toBe(EXPECTED[state][world]);
      });
    }
  }
});

/* ------------------------------------------------------------------ agreement with compile-stage-view */

describe("agrees with deriveCompileStageView where they overlap", () => {
  const view = (state: CompileState, world: WorldCase) => {
    const collectionId = collectionOf(state);
    const w = WORLDS[world](collectionId);
    // The view takes the World the page loaded: the active one if there is one, else the candidate.
    const loaded = w.active ?? w.candidate;
    const arg = loaded ? { world: { id: loaded.collectionId, status: w.active ? ("active" as const) : ("candidate" as const) }, objects: [{ id: "o" }] } : null;
    return deriveCompileStageView([], {}, arg, state, collectionId);
  };

  for (const state of COMPILE_STATES) {
    for (const world of Object.keys(WORLDS) as WorldCase[]) {
      it(`${state} + ${world} world`, () => {
        const collectionId = collectionOf(state);
        const rail = deriveJourneyRail(facts({ job: job(state, { collectionId }), world: WORLDS[world](collectionId) }));
        const s = states(rail);
        const v = view(state, world);
        // "Ready for AI" is the label of an activated World and of nothing else; it is exactly Activate = done.
        expect(v.finalLabel === "Ready for AI", "finalLabel").toBe(s.activate === "done");
        expect(v.tone === "ready", "tone").toBe(s.activate === "done");
        // A held result is "On hold for review" in both, and in both it cannot be activated.
        expect(v.finalLabel === "On hold for review", "hold").toBe(s.review === "held");
        if (s.review === "held") expect(["active", "done"]).not.toContain(s.activate);
        // Position: 1 is Read, 2 is Organize, 3 is the result stop; a stopped run is back at 0.
        if (v.tone === "active" && v.position === 1) expect(s.read).toBe("active");
        if (v.tone === "active" && v.position === 2) expect(s.organize).toBe("active");
        if (v.position === 3) expect(s.organize).toBe("done");
        if (v.position === 0 && v.tone === "active") expect(["read", "organize", "review", "activate"].map((id) => s[id as SceneId])).not.toContain("done");
        // A stopped run is a failure or a cancellation in the rail too.
        if (v.tone === "stopped") expect(Object.values(s).some((x) => x === "failed-semantic" || x === "failed-operational" || x === "skipped" || x === "allowance-exhausted")).toBe(true);
        // A finished candidate is attention in the view and a person's decision in the rail.
        if (state === "ready" && v.tone === "attention") expect(s.review).toBe("needs-decision");
      });
    }
  }

  it("fails closed on an unknown state exactly as the view does", () => {
    const rail = deriveJourneyRail(facts({ job: job("future_state"), world: WORLDS.active("c1") }));
    const v = deriveCompileStageView([], {}, null, "future_state" as CompileState);
    expect(v).toMatchObject({ title: "Run state unavailable", tone: "attention", position: 0 });
    expect(rail.status).toBe("unknown-state");
    expect(rail.now.line).toBe(NOTES.unknownState);
    expect(rail.stops.every((entry) => entry.state === "pending" || entry.state === "done")).toBe(true);
    expect(states(rail).activate).toBe("pending");
    expect(states(rail).use).toBe("pending");
  });
});

/* ------------------------------------------------------------------ idle, plan, allowance */

describe("with no run", () => {
  it("a cold workspace has only Add to do", () => {
    const rail = deriveJourneyRail(facts({ sourceCount: 0 }));
    expect(row(rail)).toBe("PPPPPPPP");
    expect(rail.now).toMatchObject({ scene: "add", line: "Add files to begin." });
  });

  it("stored sources with nothing else make Route the next action, not a verdict", () => {
    const rail = deriveJourneyRail(facts());
    expect(row(rail)).toBe("DPAPPPPP");
    expect(stop(rail, "add").factLine).toBe("3 files stored.");
  });

  it("files still arriving are Add, with the server's counts", () => {
    const rail = deriveJourneyRail(facts({ sourceCount: 5, transfer: { stored: 2, total: 5 } }));
    expect(stop(rail, "add")).toMatchObject({ state: "active", factLine: "2 of 5 files stored." });
  });

  it("Sort shows the triage the server returned, and nothing it did not", () => {
    const checking = deriveJourneyRail(facts({ triage: { state: "checking" } }));
    expect(stop(checking, "sort").state).toBe("active");
    const needs = deriveJourneyRail(facts({ triage: { state: "reviewed", include: 2, needsYou: 1, leftOut: 0, duplicates: 1 } }));
    expect(stop(needs, "sort")).toMatchObject({ state: "needs-decision", factLine: "2 can be read, 1 need your decision, 0 left out (1 duplicate)." });
    const clear = deriveJourneyRail(facts({ triage: { state: "reviewed", include: 3, needsYou: 0, leftOut: 0, duplicates: 0 } }));
    expect(stop(clear, "sort").state).toBe("done");
    expect(deriveJourneyRail(facts()).stops.find((entry) => entry.id === "sort")!.state).toBe("pending");
  });

  it("plan awaiting approval: Route needs you, nothing moves, nothing is spent", () => {
    const rail = deriveJourneyRail(facts({ plan: "awaiting-approval", triage: { state: "reviewed", include: 3, needsYou: 0, leftOut: 0, duplicates: 0 } }));
    expect(stop(rail, "route")).toMatchObject({ state: "awaiting-approval", factLine: "Your plan is ready. Nothing has been spent." });
    expect(rail.stops.some((entry) => entry.state === "active")).toBe(false);
    expect(rail.now).toMatchObject({ scene: "route", state: "awaiting-approval" });
  });

  it("the same state while the job waits for confirmation", () => {
    const rail = deriveJourneyRail(facts({ job: job("awaiting_confirmation") }));
    expect(stop(rail, "route").state).toBe("awaiting-approval");
    expect(rail.stops.some((entry) => entry.state === "active")).toBe(false);
  });

  it("allowance ran out at the quote: covered and not covered are both counted", () => {
    const rail = deriveJourneyRail(facts({ sourceCount: 12, allowance: { kind: "quote", coveredFiles: 7, files: 12 } }));
    expect(stop(rail, "route")).toMatchObject({ state: "allowance-exhausted", factLine: "7 of 12 files are covered now; 5 need more pages." });
    expect(deriveJourneyRail(facts({ allowance: { kind: "quote", coveredFiles: 3, files: 3 } })).stops.some((entry) => entry.state === "allowance-exhausted")).toBe(false);
  });

  it("allowance paused mid-run: Route needs you, Read goes on for what was admitted", () => {
    const rail = deriveJourneyRail(facts({ job: job("reading", { documentsTotal: 340, documentsReady: 212 }), allowance: { kind: "paused", done: 212, total: 340 } }));
    expect(stop(rail, "route")).toMatchObject({ state: "allowance-exhausted", factLine: "212 of 340 files done; 128 waiting for more pages." });
    expect(stop(rail, "read")).toMatchObject({ state: "active", factLine: "212 of 340 files read." });
    expect(rail.now.scene).toBe("route");
  });

  it("a returning workspace is done through Activate, drawn from its revision, and Use is the next action", () => {
    const rail = deriveJourneyRail(facts({ world: { candidate: null, active: { collectionId: "c1", revision: 4 }, newerCandidateWaiting: false } }));
    expect(row(rail)).toBe("DDDDDDDA");
    expect(stop(rail, "add").revision).toEqual({ n: 4, previous: false });
    expect(stop(rail, "activate").factLine).toBe("Revision 4 is active.");
    const asked = deriveJourneyRail(facts({ world: { candidate: null, active: { collectionId: "c1", revision: 4 }, newerCandidateWaiting: false }, use: { hasGroundedAnswer: true, hasAiConnection: false } }));
    expect(row(asked)).toBe("DDDDDDDD");
  });

  it("a newer candidate waiting leaves revision N active and asks a person about N+1", () => {
    const rail = deriveJourneyRail(facts({ world: WORLDS.newer(null) }));
    expect(stop(rail, "review").state).toBe("needs-decision");
    expect(stop(rail, "activate")).toMatchObject({ state: "active", factLine: NOTES.newerWaiting });
    expect(stop(rail, "use").state).toBe("active");
  });

  it("a candidate that failed validation is held and cannot be activated", () => {
    const rail = deriveJourneyRail(facts({ world: { candidate: { collectionId: "c1", validation: "failed" }, active: null, newerCandidateWaiting: false } }));
    expect(stop(rail, "review").state).toBe("held");
    expect(stop(rail, "activate")).toMatchObject({ state: "skipped", reason: "held-back", factLine: NOTES.locked });
  });

  it("an unvalidated candidate does not offer Activate", () => {
    const rail = deriveJourneyRail(facts({ world: { candidate: { collectionId: "c1", validation: "unknown" }, active: null, newerCandidateWaiting: false } }));
    expect(stop(rail, "review").state).toBe("needs-decision");
    expect(stop(rail, "activate").state).toBe("pending");
  });

  it("Share appears only when its flag is on, and then has no facts to claim", () => {
    expect(deriveJourneyRail(facts()).stops.map((entry) => entry.id)).not.toContain("share");
    const on = deriveJourneyRail(facts({ shareEnabled: true }));
    expect(on.stops.at(-1)).toMatchObject({ id: "share", state: "pending" });
    expect(on.now.scene).not.toBe("share");
  });
});

describe("while the latest result is loading", () => {
  it("colours nothing, says nothing about any stop, and says it is checking", () => {
    const rail = deriveJourneyRail(facts({ settled: false, job: job("ready", { collectionId: "c1" }), world: WORLDS.active("c1"), sourceCount: 9 }));
    expect(rail.status).toBe("loading");
    expect(rail.stops.every((entry) => entry.state === "pending" && entry.factLine === "")).toBe(true);
    expect(rail.now).toEqual({ scene: null, state: null, line: NOTES.checking });
  });
});

/* ------------------------------------------------------------------ the held result, partial reads, cancellation */

describe("a held result", () => {
  it("is On hold for review, locks Activate, and says nothing is ready or active", () => {
    const rail = deriveJourneyRail(facts({ job: job("review_required", { collectionId: "c1" }), world: WORLDS.candidate("c1") }));
    expect(stop(rail, "review")).toMatchObject({ state: "held", factLine: "On hold for review." });
    expect(stop(rail, "activate")).toMatchObject({ state: "skipped", reason: "held-back" });
    expect(rail.now).toMatchObject({ scene: "review", state: "held" });
    for (const entry of rail.stops) expect(entry.factLine).not.toMatch(FORBIDDEN_FOR_HELD_OR_PARTIAL);
  });

  it("stays held even when the facts say the same collection is active (contradiction fails closed)", () => {
    const rail = deriveJourneyRail(facts({ job: job("review_required", { collectionId: "c1" }), world: WORLDS.active("c1") }));
    expect(stop(rail, "review").state).toBe("held");
    expect(["active", "done"]).not.toContain(stop(rail, "activate").state);
  });
});

describe("a partial read", () => {
  it("is Read needing a decision, counted, and never complete", () => {
    const rail = deriveJourneyRail(facts({ job: job("reading", { documentsTotal: 5, documentsReady: 3, blockedCount: 2 }) }));
    expect(stop(rail, "read")).toMatchObject({ state: "needs-decision", factLine: "3 of 5 files read; 2 need your decision." });
    expect(rail.now).toMatchObject({ scene: "read", state: "needs-decision" });
  });

  it("does not offer Activate while blocked sources wait, even for a passed candidate", () => {
    const rail = deriveJourneyRail(facts({ job: job("ready", { collectionId: "c1", documentsTotal: 5, documentsReady: 3, blockedCount: 2 }), world: WORLDS.candidate("c1") }));
    expect(stop(rail, "read").state).toBe("needs-decision");
    expect(["active", "done"]).not.toContain(stop(rail, "activate").state);
  });

  it("closes once the customer has decided, and says what was left out", () => {
    const rail = deriveJourneyRail(facts({ job: job("ready", { collectionId: "c1", documentsTotal: 5, documentsReady: 3, blockedCount: 2, blockedResolved: true }), world: WORLDS.candidate("c1") }));
    expect(stop(rail, "read")).toMatchObject({ state: "done", factLine: "3 of 5 files read; 2 left out by your decision." });
    expect(stop(rail, "activate").state).toBe("active");
  });

  it("does not print counts that cannot be true", () => {
    for (const bad of [{ documentsReady: 4, documentsTotal: 3 }, { documentsReady: -1, documentsTotal: 3 }, { documentsReady: 0, documentsTotal: 0 }, { documentsReady: Number.NaN, documentsTotal: 3 }]) {
      expect(stop(deriveJourneyRail(facts({ job: job("reading", bad) })), "read").factLine).toBe("Reading your files.");
    }
  });
});

describe("a cancelled run", () => {
  it("marks the stop it was in, keeps earlier stops done, and promises nothing about refunds", () => {
    const rail = deriveJourneyRail(facts({ job: job("cancelled", { lastDurableState: "structuring" }) }));
    expect(row(rail)).toBe("DDDDSPPP");
    expect(stop(rail, "organize")).toMatchObject({ state: "skipped", reason: "cancelled", factLine: "Cancelled. Your stored files remain in Knowledge." });
  });
});

/* ------------------------------------------------------------------ failure families */

describe("operational and semantic failure", () => {
  it("the three code families are disjoint, so no code can be both", () => {
    const all = [...OPERATIONAL_ERROR_CODES, ...SEMANTIC_ERROR_CODES, ...ALLOWANCE_ERROR_CODES];
    expect(new Set(all).size).toBe(all.length);
  });

  it("each family produces its own state and its own sentence", () => {
    for (const code of OPERATIONAL_ERROR_CODES) {
      expect(stop(deriveJourneyRail(facts({ job: job("failed", { errorCode: code }) })), "read"), code).toMatchObject({ state: "failed-operational", factLine: NOTES.operationalStop });
    }
    for (const code of SEMANTIC_ERROR_CODES) {
      expect(stop(deriveJourneyRail(facts({ job: job("failed", { errorCode: code }) })), "read").state, code).toBe("failed-semantic");
    }
    for (const code of ALLOWANCE_ERROR_CODES) {
      expect(stop(deriveJourneyRail(facts({ job: job("failed", { errorCode: code }) })), "read").state, code).toBe("allowance-exhausted");
    }
  });

  it("names a cause only for the codes whose cause is known", () => {
    expect(classifyErrorCode("CORE_OUTPUT_TOO_LARGE")).toMatchObject({ kind: "semantic", line: NOTES.sizeLimit, known: true });
    expect(classifyErrorCode("JSON_TOO_LARGE").line).toBe(NOTES.sizeLimit);
    expect(classifyErrorCode("NO_DOCUMENT_COULD_BE_READ").line).toBe(NOTES.noReadableFile);
    expect(classifyErrorCode("BLOCKED_DECISION_EXPIRED").line).toBe(NOTES.decisionExpired);
    expect(classifyErrorCode("INSUFFICIENT_CREDITS").line).toBe(NOTES.allowancePages);
    expect(classifyErrorCode("KQU_ALLOWANCE_EXHAUSTED").line).toBe(NOTES.allowanceGeneric);
  });

  it("an unclassified or missing code is semantic with the neutral sentence, never a made-up cause", () => {
    for (const code of ["SOMETHING_NEW_AND_UNKNOWN", null, "", "core_unavailable"]) {
      expect(classifyErrorCode(code), String(code)).toEqual({ kind: "semantic", line: NOTES.neutralStop, known: false });
    }
    const rail = deriveJourneyRail(facts({ job: job("failed", { errorCode: "SOMETHING_NEW_AND_UNKNOWN" }) }));
    expect(stop(rail, "read")).toMatchObject({ state: "failed-semantic", factLine: NOTES.neutralStop });
  });

  it("puts the failure where the ledger says the run was, and on Read when it does not", () => {
    expect(row(deriveJourneyRail(facts({ job: job("failed", { errorCode: "CORE_UNAVAILABLE", lastDurableState: "building_world" }) })))).toBe("DDDDOPPP");
    expect(row(deriveJourneyRail(facts({ job: job("failed", { errorCode: "NO_DOCUMENT_COULD_BE_READ", lastDurableState: "reading" }) })))).toBe("DDDFPPPP");
    expect(row(deriveJourneyRail(facts({ job: job("failed", { errorCode: "CORE_UNAVAILABLE", lastDurableState: null }) })))).toBe("DDDOPPPP");
    expect(row(deriveJourneyRail(facts({ job: job("failed", { errorCode: "CORE_UNAVAILABLE", lastDurableState: "not_a_state" }) })))).toBe("DDDOPPPP");
    expect(row(deriveJourneyRail(facts({ job: job("failed", { errorCode: "INSUFFICIENT_CREDITS", lastDurableState: "awaiting_confirmation" }) })))).toBe("DDXPPPPP");
  });

  it("a failed run keeps the previous activated World, drawn as the previous version", () => {
    const rail = deriveJourneyRail(facts({ job: job("failed", { errorCode: "CORE_UNAVAILABLE" }), world: WORLDS.newer(null) }));
    expect(stop(rail, "activate")).toMatchObject({ state: "pending", factLine: "Previous version: revision 1." });
    expect(stop(rail, "use")).toMatchObject({ state: "active", revision: { n: 1, previous: true } });
  });
});

/* ------------------------------------------------------------------ invariants over a grid of facts */

const ERROR_CODES: (string | null)[] = [null, "CORE_UNAVAILABLE", "JSON_TOO_LARGE", "INSUFFICIENT_CREDITS", "NEVER_SEEN_BEFORE"];
const LAST: (string | null)[] = [null, ...COMPILE_STATES];

function* grid(): Generator<JourneyFacts> {
  for (const state of [...COMPILE_STATES, "future_state"]) {
    for (const world of Object.keys(WORLDS) as WorldCase[]) {
      for (const blocked of [{ blockedCount: 0, blockedResolved: false }, { blockedCount: 2, blockedResolved: false }, { blockedCount: 2, blockedResolved: true }]) {
        for (const errorCode of state === "failed" ? ERROR_CODES : [null]) {
          for (const lastDurableState of state === "failed" || state === "cancelled" ? LAST : [null]) {
            for (const collectionId of [null, "c0", "c1"]) {
              const w = WORLDS[world](collectionId);
              for (const validation of ["passed", "failed", "unknown"] as const) {
                yield facts({
                  job: job(state, { ...blocked, errorCode, lastDurableState, collectionId }),
                  world: w.candidate ? { ...w, candidate: { ...w.candidate, validation } } : w,
                  use: { hasGroundedAnswer: world === "active", hasAiConnection: false },
                });
              }
            }
          }
        }
      }
    }
  }
}

describe("invariants (STATES.md section 6), over every combination of state, world, blockers, error code and last durable state", () => {
  const rails = [...grid()].map((input) => ({ input, rail: deriveJourneyRail(input) }));

  it("covers a large grid", () => {
    expect(rails.length).toBeGreaterThan(5000);
  });

  it("reaches every interesting case, so the invariants below are not vacuous", () => {
    const count = (predicate: (rail: JourneyRail) => boolean) => rails.filter(({ rail }) => predicate(rail)).length;
    const any = (rail: JourneyRail, state: RailState) => rail.stops.some((entry) => entry.state === state);
    expect(count((rail) => states(rail).activate === "done")).toBeGreaterThan(10);
    expect(count((rail) => any(rail, "held"))).toBeGreaterThan(10);
    expect(count((rail) => states(rail).read === "needs-decision")).toBeGreaterThan(10);
    expect(count((rail) => any(rail, "failed-operational"))).toBeGreaterThan(10);
    expect(count((rail) => any(rail, "failed-semantic"))).toBeGreaterThan(10);
    expect(count((rail) => any(rail, "allowance-exhausted"))).toBeGreaterThan(3);
    expect(count((rail) => any(rail, "skipped"))).toBeGreaterThan(10);
    expect(count((rail) => rail.status === "unknown-state")).toBeGreaterThan(10);
  });

  it("(a) Activate is done only when the active World is this job's own collection", () => {
    for (const { input, rail } of rails) {
      if (stop(rail, "activate").state !== "done") continue;
      expect(input.world.active, JSON.stringify(input.job)).not.toBeNull();
      expect(input.job!.collectionId).toBe(input.world.active!.collectionId);
    }
  });

  it("(b) review_required is held, locks Activate, and never yields ready or active wording", () => {
    for (const { input, rail } of rails) {
      if (input.job!.state !== "review_required") continue;
      expect(stop(rail, "review").state).toBe("held");
      expect(["active", "done"]).not.toContain(stop(rail, "activate").state);
      for (const entry of rail.stops) expect(entry.factLine).not.toMatch(/\bready\b/i);
    }
  });

  it("(b2) a failed validation is held the same way, whatever the job says", () => {
    for (const { input, rail } of rails) {
      if (input.job!.state === "future_state" || input.world.candidate?.validation !== "failed" || input.world.candidate.collectionId !== input.job!.collectionId) continue;
      if (!["ready", "review_required"].includes(input.job!.state)) continue;
      expect(stop(rail, "review").state).toBe("held");
      expect(["active", "done"]).not.toContain(stop(rail, "activate").state);
    }
  });

  it("(c) a failure code maps to one failure state, and the families never overlap", () => {
    const seen = new Map<string, Set<RailState>>();
    for (const { input, rail } of rails) {
      const code = input.job!.errorCode;
      if (input.job!.state !== "failed" || code === null) continue;
      const failed = rail.stops.find((entry) => ["failed-operational", "failed-semantic", "allowance-exhausted"].includes(entry.state));
      expect(failed, code).toBeDefined();
      seen.set(code, (seen.get(code) ?? new Set()).add(failed!.state));
    }
    for (const [code, set] of seen) expect(set.size, code).toBe(1);
    const operational = [...seen].filter(([, set]) => set.has("failed-operational")).map(([code]) => code);
    const semantic = [...seen].filter(([, set]) => set.has("failed-semantic")).map(([code]) => code);
    expect(operational.filter((code) => semantic.includes(code))).toEqual([]);
  });

  it("(d) a done stop of a running job never goes back to running as the job moves forward", () => {
    // The ledger order of a run that reads and finishes. STATES.md section 2 itself puts Add back to running at
    // `uploading` and Sort back to running at `sanitizing` (preparation is part of Sort); those two boundaries are
    // pinned in the next test rather than hidden here.
    const chain: CompileState[] = ["draft", "preflight", "awaiting_confirmation", "reading", "structuring", "resolving", "building_world", "ready"];
    for (const world of Object.keys(WORLDS) as WorldCase[]) {
      let before: Record<SceneId, RailState> | null = null;
      for (const state of chain) {
        const collectionId = collectionOf(state);
        const now = states(deriveJourneyRail(facts({ job: job(state, { collectionId }), world: WORLDS[world](collectionId) })));
        if (before) {
          for (const id of SCENE_ORDER) {
            if (before[id] === "done" && !(id === "use" || id === "review" || id === "activate")) expect(now[id], `${world} ${state} ${id}`).toBe("done");
          }
        }
        before = now;
      }
    }
  });

  it("(d2) the two backward steps in STATES.md section 2 are the only ones, and they are in the table as written", () => {
    const at = (state: CompileState) => states(deriveJourneyRail(facts({ job: job(state) })));
    expect(at("awaiting_confirmation").add).toBe("done");
    expect(at("uploading").add).toBe("active");
    expect(at("awaiting_confirmation").sort).toBe("done");
    expect(at("sanitizing").sort).toBe("active");
  });

  it("(e) an unknown state fails closed: nothing is claimed past Add", () => {
    for (const { input, rail } of rails) {
      if (input.job!.state !== "future_state") continue;
      expect(rail.status).toBe("unknown-state");
      expect(rail.stops.filter((entry) => entry.id !== "add").every((entry) => entry.state === "pending")).toBe(true);
    }
  });

  it("(f) blocked sources with no decision never offer Activate, and never read as complete", () => {
    for (const { input, rail } of rails) {
      const j = input.job!;
      if (j.state === "future_state" || j.blockedCount === 0 || j.blockedResolved || stop(rail, "activate").state === "done") continue;
      expect(stop(rail, "activate").state).not.toBe("active");
      if (!["draft", "preflight", "awaiting_confirmation", "uploading", "sanitizing"].includes(j.state) && j.state !== "failed" && j.state !== "cancelled") {
        expect(stop(rail, "read").state).toBe("needs-decision");
      }
    }
  });

  it("(g) a held or partial rail never says ready, active, complete or finished about itself", () => {
    for (const { rail } of rails) {
      const partial = states(rail).read === "needs-decision";
      const held = states(rail).review === "held";
      if (!partial && !held) continue;
      if (states(rail).activate === "done") continue; // a person did activate a World: that line is true
      for (const entry of rail.stops) expect(entry.factLine, `${entry.id}:${entry.state}`).not.toMatch(FORBIDDEN_FOR_HELD_OR_PARTIAL);
    }
  });

  it("(h) every rail has one NOW line that quotes a stop, and a failure outranks everything", () => {
    for (const { rail } of rails) {
      if (rail.status !== "ok") continue;
      expect(rail.now.line.length).toBeGreaterThan(0);
      const quoted = rail.stops.find((entry) => entry.id === rail.now.scene)!;
      expect(quoted.factLine).toBe(rail.now.line);
      const failed = rail.stops.find((entry) => entry.state === "failed-operational" || entry.state === "failed-semantic");
      if (failed) expect(rail.now.scene).toBe(failed.id);
    }
  });

  it("(i) Share never appears, and a skipped stop always has a reason, a number never exceeds what was given", () => {
    for (const { rail, input } of rails) {
      expect(rail.stops.map((entry) => entry.id)).not.toContain("share");
      for (const entry of rail.stops) if (entry.state === "skipped") expect(entry.reason, `${entry.id}`).toBeDefined();
      for (const entry of rail.stops) for (const match of entry.factLine.matchAll(/\d+/g)) {
        const n = Number(match[0]);
        const allowed = [input.job!.documentsTotal, input.job!.documentsReady, input.job!.blockedCount, input.sourceCount, input.world.active?.revision ?? -1, 1, 7, 0];
        expect(allowed, `${entry.id}: ${entry.factLine}`).toContain(n);
      }
    }
  });
});

/* ------------------------------------------------------------------ the data each scene needs */

describe("scene data and the deriver agree on the facts", () => {
  const full: JourneyFacts = facts({
    sourceCount: 1, transfer: { stored: 1, total: 2 }, triage: { state: "checking" }, plan: "pricing", allowance: { kind: "quote", coveredFiles: 1, files: 2 },
    job: job("reading", { collectionId: "c1", lastDurableState: "reading" }), world: WORLDS.newer("c1"), shareEnabled: true,
  });
  const resolve = (path: string): boolean => {
    let node: unknown = full;
    for (const part of path.split(".")) {
      if (node === null || typeof node !== "object" || !(part in (node as object))) return false;
      node = (node as Record<string, unknown>)[part];
    }
    return true;
  };

  it("every fact path a scene lists exists in JourneyFacts", () => {
    for (const scene of JOURNEY_SCENES) for (const path of scene.needs) expect(resolve(path), `${scene.id} needs ${path}`).toBe(true);
  });

  it("every stop's surface is a workspace surface or none", () => {
    const rail = deriveJourneyRail(full);
    const surfaces = new Set(["sources", "runs", "review", "world", "ask"]);
    for (const entry of rail.stops) expect(entry.surface === null || surfaces.has(entry.surface), entry.id).toBe(true);
  });
});
