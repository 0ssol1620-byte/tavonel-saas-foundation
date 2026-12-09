import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import ProofJourney from "./proof-journey";
import { buildExploreAnswerViews, type ExploreAnswerView } from "@/lib/explore-story";
import { EXPLORE_PROOF_STEPS, type ExploreProofStepId } from "@/lib/explore-proof-journey";
import { exploreSampleAnswers, exploreSampleDocuments, exploreSampleWorld } from "@/lib/explore-sample";
import { toVisualWorldModel } from "@/lib/visual-world-model";

/*
  The rail as a reader meets it before any JavaScript runs.

  What is pinned here is the contract a keyboard and a screen reader receive from the first paint:
  the four steps in order, one target each, the progress line, the summary that explains them, and
  step 04's button announced as collapsed with the panel it controls named but absent. Opening the
  panel is a click, and Playwright owns that (`e2e/explore.spec.ts`); rendering it here by hand
  would test a state the page never ships.
*/

const model = toVisualWorldModel(exploreSampleWorld, exploreSampleDocuments);
const answers = buildExploreAnswerViews(exploreSampleAnswers, model.evidence);
const disabledButtons = (markup: string) => (markup.match(/<button[^>]*disabled/g) ?? []).length;

function html(list: ExploreAnswerView[] = answers, walked: ExploreProofStepId[] = []) {
  return renderToStaticMarkup(
    <ProofJourney
      model={model}
      answers={list}
      worldId={exploreSampleWorld.worldId}
      walked={walked}
      onEvidence={() => {}}
      onWorld={() => {}}
      onChange={() => {}}
      onWalk={() => {}}
    />,
  );
}

describe("the proof journey's first paint", () => {
  it("introduces four steps and says how far the reader has got", () => {
    const markup = html();
    expect(markup).toContain("THE THREE-MINUTE PROOF");
    expect(markup).toContain("Four steps, no account.");
    expect(markup).toContain("Journey progress");
    expect(markup).toContain("0 of 4 walked · about three minutes");
  });

  it("is an ordered list of the four steps, in order", () => {
    const markup = html();
    expect(markup).toContain("<ol");
    expect(markup.match(/<li/g)?.length).toBe(EXPLORE_PROOF_STEPS.length);
    const positions = EXPLORE_PROOF_STEPS.map((step) => markup.indexOf(`data-proof-step="${step.id}"`));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("gives each step a target named for what it does, and every target is pressable", () => {
    const markup = html();
    for (const step of EXPLORE_PROOF_STEPS) expect(markup).toContain(step.action);
    expect(disabledButtons(markup)).toBe(0);
  });

  it("opens step 01 on the passage the answer above cites, named by its file and page", () => {
    const markup = html();
    const region = answers[0].regions[0];
    expect(markup).toContain(region.filename);
    expect(markup).toContain(`page ${region.page}`);
  });

  it("keeps the sentences one press away rather than open on the first screen", () => {
    const markup = html();
    expect(markup).toContain("<details");
    expect(markup).toContain("What each step shows");
    for (const step of EXPLORE_PROOF_STEPS) expect(markup).toContain(step.body);
  });

  it("announces step 04's panel as collapsed and does not render it", () => {
    const markup = html();
    expect(markup).toContain('aria-controls="proof-journey-exchange"');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).not.toContain('data-proof-exchange="recorded"');
    expect(markup).not.toContain("One read-only call, answered from this sample");
  });

  it("shows the steps already walked, and says which of them", () => {
    const markup = html(answers, ["evidence", "world"]);
    expect(markup).toContain("2 of 4 walked");
    expect(markup).toContain('data-proof-step="evidence" data-walked="1"');
    expect(markup).toContain('data-proof-step="change" data-walked="0"');
    expect(markup).toContain("WALKED");
  });

  it("leaves a step unpressed only while the sample has nothing behind it", () => {
    const empty = html([]);
    expect(empty).toContain("This sample has no prepared answer to replay, so no exchange is shown.");
    // The passage, the object and the recorded reply all come out of a prepared answer, so with
    // none the three of them are disabled. The comparison is the two compiles' own, and stays.
    expect(disabledButtons(empty)).toBe(3);
  });

  it("keeps the machinery off the entry: no digest, no coordinates label, no absolute promise", () => {
    const markup = html();
    expect(markup).not.toMatch(/sha256/i);
    expect(markup).not.toMatch(/bbox/i);
    expect(markup).not.toMatch(/100%|unlimited|free forever/i);
  });
});
