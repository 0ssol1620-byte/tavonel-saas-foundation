import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { reprocessSentence, SourceReprocessView, type ControlState, type ReprocessPlan } from "../components/source-reprocess-control";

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
    expect(failed).toContain('role="alert"');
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
