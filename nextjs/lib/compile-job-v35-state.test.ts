import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COMPILE_STATES, type CompileState } from "./compile-job-store";
import {
  V35_COMPLETE, V35_STATES, V35_TERMINAL, V35_TRANSITIONS, canReachV35, canTransitionV35, checkEventStream, isHeldCode, projectV35State, storeTargetFor,
} from "./compile-job-v35-state";

const project = (state: CompileState, errorCode: string | null = null, docs = ["d"]) => projectV35State({ state, errorCode, documentIds: docs });

describe("V35 state machine over the existing store states", () => {
  it("declares exactly the Masterplan states and terminals, with no ACTIVE state", () => {
    expect([...V35_STATES]).toEqual(["DRAFT", "SCOPED", "PREFLIGHTED", "AWAITING_APPROVAL", "QUEUED", "RUNNING", "VERIFYING",
      "REVIEW_REQUIRED", "VERIFIED_CANDIDATE", "DECLINED", "CANCELLED", "FAILED", "EXPIRED", "HELD"]);
    expect([...V35_TERMINAL].sort()).toEqual(["CANCELLED", "DECLINED", "EXPIRED", "FAILED", "HELD"]);
    expect(V35_STATES).not.toContain("ACTIVE");
    for (const targets of Object.values(V35_TRANSITIONS)) expect(targets as readonly string[]).not.toContain("ACTIVE");
  });

  it("follows the documented happy path edge by edge and refuses every skip", () => {
    const path = ["DRAFT", "SCOPED", "PREFLIGHTED", "AWAITING_APPROVAL", "QUEUED", "RUNNING", "VERIFYING"] as const;
    for (let i = 0; i < path.length - 1; i += 1) expect(canTransitionV35(path[i]!, path[i + 1]!)).toBe(true);
    expect(canTransitionV35("VERIFYING", "REVIEW_REQUIRED")).toBe(true);
    expect(canTransitionV35("VERIFYING", "VERIFIED_CANDIDATE")).toBe(true);
    expect(canTransitionV35("DRAFT", "RUNNING")).toBe(false);
    expect(canTransitionV35("AWAITING_APPROVAL", "VERIFYING")).toBe(false);
    expect(canTransitionV35("QUEUED", "AWAITING_APPROVAL")).toBe(false);
  });

  it("terminals and a finished candidate have no outgoing edge, and cannot be reached backwards", () => {
    for (const state of [...V35_TERMINAL, "VERIFIED_CANDIDATE" as const]) {
      expect(V35_TRANSITIONS[state]).toEqual([]);
      for (const other of V35_STATES) if (other !== state) expect(canReachV35(state, other)).toBe(false);
    }
    expect(canReachV35("RUNNING", "QUEUED")).toBe(false);
  });

  it("maps EVERY stored state to a V35 state, without adding a stored state", () => {
    expect(COMPILE_STATES).toHaveLength(13);
    const expected: Record<CompileState, string> = {
      draft: "SCOPED", preflight: "PREFLIGHTED", awaiting_confirmation: "AWAITING_APPROVAL", uploading: "QUEUED", sanitizing: "QUEUED",
      reading: "QUEUED", structuring: "RUNNING", resolving: "RUNNING", building_world: "VERIFYING", review_required: "REVIEW_REQUIRED",
      ready: "VERIFIED_CANDIDATE", failed: "FAILED", cancelled: "CANCELLED",
    };
    for (const state of COMPILE_STATES) expect(project(state)).toBe(expected[state]);
    expect(project("draft", null, [])).toBe("DRAFT");
  });

  it("projects DECLINED, EXPIRED and HELD from `failed` + a code, and writes them back the same way", () => {
    expect(project("failed", "APPROVAL_DECLINED")).toBe("DECLINED");
    expect(project("failed", "APPROVAL_EXPIRED")).toBe("EXPIRED");
    expect(project("failed", "BLOCKED_DECISION_EXPIRED")).toBe("EXPIRED");
    for (const code of ["COMPILE_SOURCE_AUTHORITY_REVOKED", "COMPILE_SOURCE_AUTHORITY_UNAVAILABLE", "COST_CAP_EXCEEDED", "POLICY_EPOCH_CHANGED", "HELD_UNSPECIFIED"]) {
      expect(isHeldCode(code)).toBe(true);
      expect(project("failed", code)).toBe("HELD");
    }
    expect(project("failed", "NO_DOCUMENT_COULD_BE_READ")).toBe("FAILED");
    for (const [v35, code] of [["DECLINED", undefined], ["EXPIRED", undefined], ["HELD", "COST_CAP_EXCEEDED"], ["FAILED", "BOOM_CODE"]] as const) {
      const target = storeTargetFor(v35, code);
      expect(target.state).toBe("failed");
      expect(project(target.state, target.errorCode)).toBe(v35);
    }
    expect(storeTargetFor("HELD", "not-held-shaped")).toEqual({ state: "failed", errorCode: "HELD_UNSPECIFIED" });
    expect(storeTargetFor("CANCELLED")).toEqual({ state: "cancelled", errorCode: null });
  });

  it("accepts a monotonic stream and rejects regressions, gaps in order, and events after a terminal", () => {
    const ev = (sequence: number, state: CompileState, errorCode: string | null = null) => ({ sequence, state, errorCode });
    expect(checkEventStream([ev(1, "preflight"), ev(4, "reading"), ev(9, "structuring"), ev(10, "structuring"), ev(12, "building_world"), ev(13, "ready")]))
      .toEqual({ ok: true, states: ["PREFLIGHTED", "QUEUED", "RUNNING", "RUNNING", "VERIFYING", "VERIFIED_CANDIDATE"] });
    expect(checkEventStream([ev(2, "reading"), ev(2, "structuring")])).toMatchObject({ ok: false, code: "SEQUENCE_NOT_MONOTONIC", at: 1 });
    expect(checkEventStream([ev(3, "reading"), ev(2, "structuring")])).toMatchObject({ ok: false, code: "SEQUENCE_NOT_MONOTONIC" });
    expect(checkEventStream([ev(1, "structuring"), ev(2, "reading")])).toMatchObject({ ok: false, code: "ILLEGAL_TRANSITION", at: 1 });
    expect(checkEventStream([ev(1, "reading"), ev(2, "failed", "COST_CAP_EXCEEDED"), ev(3, "structuring")])).toMatchObject({ ok: false, code: "EVENT_AFTER_TERMINAL", at: 2 });
    expect(checkEventStream([ev(1, "ready"), ev(2, "review_required")])).toMatchObject({ ok: false, code: "EVENT_AFTER_TERMINAL" });
  });

  it("a finished job is only a candidate: no module in this lane can move an active pointer", () => {
    expect(V35_COMPLETE).toEqual(["REVIEW_REQUIRED", "VERIFIED_CANDIDATE"]);
    const code = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const file of ["./compile-job-v35.ts", "./compile-job-v35-state.ts", "./compile-job-approval.ts", "./compile-job-v35-invariants.ts"]) {
      const source = code(file);
      expect(source, file).not.toMatch(/active[_-]?pointer|activateWorld|setActive|activation-policy|world-release|\.activate\(|\bcas\b/i);
    }
  });

  it("the new modules import only the store, the approval/state modules and hashing: nothing that could reach a world pointer", () => {
    const imports = (file: string) => [...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(/^import[^;]*?from "([^"]+)";/gms)].map((m) => m[1]).sort();
    expect(imports("./compile-job-v35.ts")).toEqual(["./compile-job-approval", "./compile-job-store", "./compile-job-v35-invariants", "./compile-job-v35-state", "./compile-limits", "./native-world-reduction-contract"]);
    expect(imports("./compile-job-v35-invariants.ts")).toEqual(["./compile-job-v35"]); // a pure function over a ledger snapshot: types only
    expect(imports("./compile-job-approval.ts")).toEqual(["./compile-limits", "./native-world-reduction-contract", "node:crypto"]);
    expect(imports("./compile-job-v35-state.ts")).toEqual(["./compile-job-store"]);
  });
});
