import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunProgressPanel } from "../../components/large-intake/run-progress-panel";
import { progressLines, STAGE_COPY } from "./run-progress-copy";
import type { ProgressStage, RunProgressView } from "./run-worker";

const STAGES = Object.keys(STAGE_COPY) as ProgressStage[];
// A promise of time: the design forbids one until gate G-T1 has a receipt.
const TIME_WORDS = /\b(eta|remaining|left|minutes?|hours?|seconds?|soon|shortly|per minute|pages\/min)\b/i;

const view = (patch: Partial<RunProgressView> = {}): RunProgressView => ({
  stage: "reading", files: { done: 32, total: 70 }, pages: { done: 320, atMost: 700 }, parts: { done: 32, total: 70 }, credits: { used: 1280, envelope: 2800 },
  pauseReason: null, canPause: true, canResume: false, ...patch,
});
const render = (progress: RunProgressView) => renderToStaticMarkup(createElement(RunProgressPanel, { progress, onPause: () => undefined, onResume: () => undefined }));

describe("run progress copy", () => {
  it("has a sentence for every stage the worker can report", () => {
    expect(STAGES).toHaveLength(8);
    for (const stage of STAGES) expect(STAGE_COPY[stage].label.length * STAGE_COPY[stage].detail.length).toBeGreaterThan(0);
  });

  it("never states or hints at a time", () => {
    for (const stage of STAGES) expect(`${STAGE_COPY[stage].label} ${STAGE_COPY[stage].detail}`).not.toMatch(TIME_WORDS);
    expect(progressLines(view()).join(" ")).not.toMatch(TIME_WORDS);
  });

  it("states pages as read against the approved maximum, never as a forecast", () => {
    expect(progressLines(view())).toEqual([
      "Files: 32 of 70", "Pages: 320 read, at most 700 approved", "Parts: 32 of 70", "Credits: 1,280 used of 2,800 approved",
    ]);
  });
});

describe("RunProgressPanel", () => {
  it("shows the stage, the counts and a Pause button while running", () => {
    const html = render(view());
    expect(html).toContain("Reading");
    expect(html).toContain("Pages: 320 read, at most 700 approved");
    expect(html).toContain(">Pause<");
    expect(html).not.toContain(">Continue<");
  });

  it("offers Continue, not Pause, when the customer can resume", () => {
    const html = render(view({ stage: "paused_by_you", pauseReason: "customer", canPause: false, canResume: true }));
    expect(html).toContain("Paused by you");
    expect(html).toContain(">Continue<");
    expect(html).not.toContain(">Pause<");
  });

  it("offers neither on a hold or a finished run, and says the hold cannot be lifted by pressing Continue", () => {
    for (const progress of [view({ stage: "held_count", pauseReason: "count_exceeds", canPause: false, canResume: false }), view({ stage: "finished", canPause: false })]) {
      const html = render(progress);
      expect(html).not.toContain("<button");
    }
    expect(render(view({ stage: "held_count", canPause: false }))).toContain("Cancel this run");
  });

  it("does not divide by zero or overflow the bar for a run with no pages", () => {
    const html = render(view({ pages: { done: 0, atMost: 0 }, files: { done: 0, total: 0 }, parts: { done: 0, total: 0 } }));
    expect(html).toContain('max="1"');
    expect(html).toContain('value="0"');
  });
});
