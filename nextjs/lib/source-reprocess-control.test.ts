import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { focusTargetFor, moveReprocessFocus, reprocessSentence, SourceReprocessView, type ControlState, type ReprocessPlan } from "../components/source-reprocess-control";

/*
  W-E2E-11, the control on a source's row. Each phase is rendered on its own (no browser: the Playwright specs are not run locally,
  they move the pinned Product QA total) and read for what a person would see and what is missing from it.
*/

const plan = (over: Partial<ReprocessPlan["actions"]> = {}, sources = 3): ReprocessPlan => ({
  documentId: "00000000-0000-4000-8000-000000000001", state: "ocr_ready", lastRun: "ready", sources, actions: { reprocess: true, recover: false, ...over },
});
const render = (state: ControlState) => renderToStaticMarkup(createElement(SourceReprocessView, { state, onAsk: vi.fn(), onApprove: vi.fn(), onCancel: vi.fn() }));
const plain = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("the control", () => {
  it("shows nothing before it knows, and nothing for a route that is off or a plan with no open act", () => {
    expect(render({ phase: "hidden" })).toBe("");
    expect(render({ phase: "idle", plan: plan({ reprocess: false, recover: false }) })).toBe("");
  });

  it("offers Re-process when the last run succeeded and Recover when it failed, as one button", () => {
    const reprocess = render({ phase: "idle", plan: plan() });
    expect(plain(reprocess)).toBe("Re-process this source");
    expect(reprocess.match(/<button/g)).toHaveLength(1);
    const recover = render({ phase: "idle", plan: plan({ reprocess: false, recover: true }) });
    expect(plain(recover)).toBe("Recover this source");
  });

  it("asks for the approval before anything starts, naming how many sources the run covers", () => {
    const html = render({ phase: "confirm", plan: plan({}, 3), action: "reprocess" });
    expect(plain(html)).toContain("This starts a new compile of 3 sources");
    expect(plain(html)).toContain("Nothing starts until you approve.");
    expect(plain(html)).toContain("Approve and start");
    expect(plain(html)).toContain("Cancel");
    expect(plain(render({ phase: "confirm", plan: plan({}, 1), action: "reprocess" }))).toContain("of 1 source:");
    expect(plain(render({ phase: "confirm", plan: plan({ recover: true, reprocess: false }, 2), action: "recover" }))).toContain("starts the compile again of 2 sources");
  });

  it("disables both buttons while the approval is travelling, so a second press is not a second request", () => {
    const html = render({ phase: "busy", plan: plan(), action: "reprocess" });
    expect(html.match(/<button[^>]*disabled/g)).toHaveLength(2);
    expect(plain(html)).toContain("Starting...");
  });

  it("says what happened after it started, and what went wrong when it did not, as a status or an alert", () => {
    expect(render({ phase: "done", message: "Started. Follow it at the top of this page." })).toContain('role="status"');
    const failed = render({ phase: "error", plan: plan(), message: "The last run that includes this source is still going." });
    // One status region carries every message (see the focus and live region tests): an alert inserted already holding its text is not reliably read.
    expect(failed).toContain('role="status"');
    expect(plain(failed)).toContain("still going");
    expect(plain(failed)).toContain("Re-process this source");
  });

  it("is built for a 360 px row: wrapping, shrinkable, and every control 44 px tall", () => {
    const html = render({ phase: "confirm", plan: plan(), action: "reprocess" });
    expect(html).toContain("flex-wrap:wrap");
    expect(html).toContain("max-width:100%");
    expect(html.match(/min-height:44px/g)).toHaveLength(2);
    expect(html).toContain("overflow-wrap:anywhere");
    expect(html).not.toMatch(/width:\s*\d{3,}px/);
  });

  it("carries no score, route, threshold, price or prompt word", () => {
    for (const state of [{ phase: "idle", plan: plan() }, { phase: "confirm", plan: plan(), action: "reprocess" }] as ControlState[]) {
      expect(plain(render(state))).not.toMatch(/score|route|threshold|prompt|price|cost|credit|confidence|model/i);
    }
  });
});

describe("focus and live region (W-E2E-11 review r1 B2)", () => {
  const regionOf = (html: string) => html.match(/<div[^>]*data-reprocess-focus="result"[^>]*>[\s\S]*?<\/div>/)?.[0] ?? "";

  it("mounts one polite status region in every visible phase, already present while empty so the next text is announced", () => {
    for (const state of [
      { phase: "idle", plan: plan() }, { phase: "confirm", plan: plan(), action: "reprocess" }, { phase: "busy", plan: plan(), action: "reprocess" },
      { phase: "done", message: "Started." }, { phase: "error", plan: plan(), message: "Nope." }, { phase: "error", plan: null, message: "Nope." },
    ] as ControlState[]) {
      const region = regionOf(render(state));
      expect(region, state.phase).toContain('role="status"');
      expect(region, state.phase).toContain('aria-live="polite"');
      expect(region, state.phase).toContain('tabindex="-1"');
    }
    expect(plain(regionOf(render({ phase: "idle", plan: plan() })))).toBe("");
  });

  it("puts the approval question, the result and the error inside that region, never outside it", () => {
    expect(plain(regionOf(render({ phase: "confirm", plan: plan({}, 3), action: "reprocess" })))).toContain("Nothing starts until you approve.");
    expect(plain(regionOf(render({ phase: "done", message: "Started. Follow it at the top of this page." })))).toContain("Started.");
    expect(plain(regionOf(render({ phase: "error", plan: plan(), message: "Still going." })))).toContain("Still going.");
    expect(plain(regionOf(render({ phase: "busy", plan: plan(), action: "reprocess" })))).toContain("Starting");
  });

  it("marks the three focus targets: the trigger, the approve button, the result region", () => {
    expect(render({ phase: "idle", plan: plan() })).toMatch(/<button[^>]*data-reprocess-focus="trigger"/);
    const confirm = render({ phase: "confirm", plan: plan(), action: "reprocess" });
    expect(confirm).toMatch(/<button[^>]*data-reprocess-focus="approve"[^>]*>Approve and start/);
    expect(confirm).not.toContain('data-reprocess-focus="trigger"');
    expect(confirm.match(/data-reprocess-focus="result"/g)).toHaveLength(1);
  });

  it("keeps the controls reachable by keyboard: native buttons, none with tabindex, in reading order approve then cancel", () => {
    const confirm = render({ phase: "confirm", plan: plan(), action: "reprocess" });
    expect(confirm.match(/<button type="button"/g)).toHaveLength(2);
    expect(confirm.match(/<button[^>]*tabindex/g)).toBeNull();
    expect(confirm.indexOf("Approve and start")).toBeLessThan(confirm.indexOf("Cancel"));
  });

  it("chooses where focus goes on each step: approve on asking, the trigger on cancel, the result after a start or a refusal, nothing on mount", () => {
    expect(focusTargetFor("hidden", "idle")).toBeNull();
    expect(focusTargetFor("idle", "confirm")).toBe("approve");
    expect(focusTargetFor("error", "confirm")).toBe("approve");
    expect(focusTargetFor("confirm", "idle")).toBe("trigger");
    expect(focusTargetFor("confirm", "busy")).toBe("result");
    expect(focusTargetFor("busy", "done")).toBe("result");
    expect(focusTargetFor("busy", "error")).toBe("result");
    expect(focusTargetFor("idle", "idle")).toBeNull();
  });

  it("moves focus to the element that target names, and does nothing when it is not there", () => {
    const focus = vi.fn();
    const root = { querySelector: vi.fn((selector: string) => (selector === '[data-reprocess-focus="approve"]' ? { focus } : null)) };
    expect(moveReprocessFocus(root, "idle", "confirm")).toBe(true);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(moveReprocessFocus(root, "confirm", "idle")).toBe(false);
    expect(moveReprocessFocus(root, "hidden", "idle")).toBe(false);
    expect(moveReprocessFocus(null, "idle", "confirm")).toBe(false);
    expect(focus).toHaveBeenCalledTimes(1);
  });
});

describe("the sentences", () => {
  it("names each refusal the server can give in words, never the code", () => {
    for (const code of ["SOURCE_REPROCESS_RUN_IN_FLIGHT", "SOURCE_REPROCESS_LEGAL_HOLD", "SOURCE_REPROCESS_REPLACE_REQUIRED", "SOURCE_REPROCESS_SET_NOT_PERMITTED", "COMPILE_JOB_WORKSPACE_LIMIT_REACHED"]) {
      const sentence = reprocessSentence(code, 409);
      expect(sentence, code).not.toMatch(/[A-Z]{3,}_[A-Z]{3,}/);
      expect(sentence.length, code).toBeGreaterThan(20);
    }
  });
  it("falls back to a plain sentence that says nothing was changed", () => {
    expect(reprocessSentence("SOMETHING_NEW", 503)).toBe("That did not start. Nothing was changed; try again.");
    expect(reprocessSentence(undefined, 401)).toBe("You are not signed in for this.");
  });
});
