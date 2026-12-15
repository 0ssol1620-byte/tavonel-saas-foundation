import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReviewClearancePanel } from "../components/review-clearance-panel";
import { describeReviewReason, HELD_BACK, HELD_BACK_REVIEWABLE } from "./plain-language";
import type { ClearanceView } from "./review-clearance";
import { reviewActivationRows } from "./v36/world-gaps";
import { failureSentence, REVIEW_REQUIRED_ACTIVATION_NOTE } from "./workspace-failure-copy";

const DIGEST = `sha256:${"a".repeat(64)}`;
const CONTRADICTION = "CONTRADICTION_CANDIDATE:claim-a:claim-b";
const GROUP = "CONTRADICTION_GROUP_TOO_LARGE:contradiction_group_91a2:claims=216:pairs=23220";
const OCR = "OCR_TIMEOUT_OR_NETWORK:doc-one";

const view = (reasons: ClearanceView["reasons"]): ClearanceView => ({ manifestDigest: DIGEST, securityBlocked: false, reasons });
const open = (reasonKey: string) => ({ reasonKey, reasonCode: reasonKey.split(":")[0]!, class: "reviewable" as const, cleared: null });
const done = (reasonKey: string) => ({
  ...open(reasonKey),
  cleared: { note: "Compared both pages; the table repeats the sentence.", actorUserId: "969dc192-daa2-4119-a5d9-9a7621f171a1", clearedAt: "2026-12-10T01:00:00.000Z" },
});
const render = (props: Partial<Parameters<typeof ReviewClearancePanel>[0]>) =>
  renderToStaticMarkup(createElement(ReviewClearancePanel, { view: null, status: "ready", busyReason: null, busyBatch: null, record: async () => ({ ok: true as const }), recordBatch: async () => ({ ok: true as const, replayed: false }), ...props }));

describe("the review clearance panel draws one decision per reason", () => {
  it("gives each open contradiction its own text box and button, none for a defect", () => {
    const html = render({ view: view([open(CONTRADICTION), open(GROUP), { reasonKey: OCR, reasonCode: "OCR_TIMEOUT_OR_NETWORK", class: "defect", cleared: null }]) });
    expect(html.match(/<textarea/g)).toHaveLength(2);
    expect(html.match(/Review and accept this reason/g)).toHaveLength(2);
    expect(html).toContain("2 of 2 reasons still need your review");
    expect(html).toContain('data-testid="review-clearance-defects"');
    expect(html).toContain("Cannot be cleared here.");
    // A defect row has no control of its own.
    expect(html.split('data-testid="review-clearance-defects"')[1]!.split("</ul>")[0]).not.toMatch(/<textarea|<button/);
    // Every control stays disabled until the decision has its 8 characters.
    expect(html.match(/<button[^>]*disabled/g)).toHaveLength(2);
  });

  it("shows a cleared reason as a record -- who, when, in what words -- and no control for it", () => {
    const html = render({ view: view([done(CONTRADICTION), open(GROUP)]) });
    expect(html).toContain("1 of 2 reasons still need your review");
    expect(html).toContain("Compared both pages; the table repeats the sentence.");
    expect(html).toContain("2026-12-10 01:00 UTC");
    expect(html.match(/<textarea/g)).toHaveLength(1);
  });

  it("says so when every reason is decided", () => {
    expect(render({ view: view([done(CONTRADICTION), done(GROUP)]) })).toContain("Every contradiction on this version has been reviewed.");
  });

  it("says the decisions could not be read, and draws no control, when there is no view", () => {
    const html = render({ view: null, status: "unavailable" });
    expect(html).toContain('data-testid="review-clearance-unavailable"');
    expect(html).not.toMatch(/<textarea|<button/);
    expect(render({ view: null, status: "loading" })).toContain("review-clearance-loading");
  });
});

describe("what the screens say about a hold", () => {
  it("separates a hold a person can lift from one nobody can", () => {
    const [lift, liftActivation] = reviewActivationRows({ closed: true, awaitingClearance: true, candidateActive: false, activeRevision: null });
    expect(lift.value).toMatch(/each contradiction below has its own review decision/);
    expect(liftActivation.value).toMatch(/until every reason below is reviewed/);
    const [defect, defectActivation] = reviewActivationRows({ closed: true, candidateActive: false, activeRevision: null });
    expect(defect.value).toBe("On hold. The reasons are listed in Review.");
    expect(defectActivation.value).toBe("Not available while the candidate is on hold.");
  });

  it("promises an activation path only for a contradiction reason", () => {
    expect(describeReviewReason(CONTRADICTION).didWhat).toBe(HELD_BACK_REVIEWABLE);
    expect(describeReviewReason(GROUP).didWhat).toBe(HELD_BACK_REVIEWABLE);
    expect(describeReviewReason(OCR).didWhat).toBe(HELD_BACK);
    expect(describeReviewReason("EVIDENCE_DANGLING:ev-1").didWhat).toBe(HELD_BACK);
    expect(describeReviewReason("SOMETHING_NEW:x").didWhat).toBe(HELD_BACK);
    expect(HELD_BACK_REVIEWABLE).not.toContain("cannot be activated");
  });

  it("the shared activation note says both halves of the policy", () => {
    expect(REVIEW_REQUIRED_ACTIVATION_NOTE).toContain("cannot be activated");
    expect(REVIEW_REQUIRED_ACTIVATION_NOTE).toContain("only for contradictions can be");
  });

  it.each([
    "WORLD_CANDIDATE_REVIEW_OPEN", "WORLD_CANDIDATE_REVIEW_DEFECT", "WORLD_CANDIDATE_REVIEW_UNAVAILABLE", "CLEARANCE_NOT_REQUIRED",
    "CLEARANCE_REASON_UNKNOWN", "CLEARANCE_REASON_NOT_CLEARABLE", "REVIEW_CLEARANCE_INVALID", "REVIEW_CLEARANCE_ROLE_REQUIRED",
    "REVIEW_CLEARANCE_STORE_NOT_CONFIGURED", "REVIEW_CLEARANCE_WRITE_FAILED",
    "CLEARANCE_BATCH_TOO_SMALL", "CLEARANCE_BATCH_TOO_LARGE", "CLEARANCE_BATCH_DUPLICATE_KEYS", "CLEARANCE_BATCH_MIXED_GROUPS",
    "CLEARANCE_BATCH_PARTIAL",
  ])("%s has a sentence of its own, with no code in it", (code) => {
    const sentence = failureSentence(code, 422);
    expect(sentence).not.toContain(code);
    expect(sentence).not.toContain("Reference");
  });
});

describe("the workspace page asks the same function the promote route asks", () => {
  const page = readFileSync(new URL("../app/workspace/page.tsx", import.meta.url), "utf8");
  it("draws the clearance panel for a lift-able hold, and gates Activate on the one verdict", () => {
    expect(page).toContain("<ReviewClearancePanel");
    expect(page).toContain("const clearableHold = ");
    expect(page).toContain("|| activationClosed ||");
    // No second copy of the rule: the three inline status comparisons the button used to carry are gone.
    expect(page).not.toMatch(/collectionResult\.lifecycle !== "candidate"/);
    expect(page).not.toMatch(/collectionResult\.validation\.status !== "passed"/);
  });
});

describe("the review clearance panel offers one batch per reason group", () => {
  const PAIR_A = "CONTRADICTION_CANDIDATE:claim-a:claim-b";
  const PAIR_B = "CONTRADICTION_CANDIDATE:claim-c:claim-d";
  const PAIR_C = "CONTRADICTION_CANDIDATE:claim-e:claim-f";
  const batchView = view([open(PAIR_A), open(PAIR_B), open(PAIR_C), open(GROUP)]);

  it("shows one batch section for a code group with three open pairs, and none for a lone group reason", () => {
    const html = render({ view: batchView });
    expect(html.match(/data-testid="review-clearance-batch"/g)).toHaveLength(1);
    expect(html).toContain("Review and accept these 3 reasons together");
    // The lone group reason still has only its own control.
    expect(html).toContain("Review and accept this reason");
    // Every pair in the group is listed, checked by default, and can be left out.
    expect(html.match(/type="checkbox"/g)).toHaveLength(3);
    expect(html).toContain("Uncheck any reason you want to judge on its own");
  });

  it("offers no batch when every code group has a single open reason", () => {
    const html = render({ view: view([open(CONTRADICTION), open(GROUP)]) });
    expect(html).not.toContain('data-testid="review-clearance-batch"');
  });

  it("keeps the batch button disabled until the shared note has 8 characters", () => {
    const html = render({ view: batchView });
    const batch = html.split('data-testid="review-clearance-batch"')[1]!;
    expect(batch).toMatch(/<button[^>]*disabled/);
  });

  it("never puts a defect in a batch group", () => {
    const html = render({ view: view([open(PAIR_A), open(PAIR_B), { reasonKey: OCR, reasonCode: "OCR_TIMEOUT_OR_NETWORK", class: "defect", cleared: null }]) });
    expect(html).toContain('data-testid="review-clearance-batch"');
    expect(html.split('data-testid="review-clearance-batch"')[1]!.split("</section>")[0]).not.toContain(OCR);
  });
});

describe("the batch control for a group over 50 reasons", () => {
  const many = Array.from({ length: 580 }, (_, index) => `CONTRADICTION_CANDIDATE:claim-${index}:claim-y${index}`);

  it("says the reasons will be recorded in several batches, and offers one button for all 580", () => {
    const html = render({ view: view(many.map(open)) });
    expect(html).toContain('data-testid="review-clearance-batch-split"');
    expect(html).toContain("more than 50 reasons, so they are recorded in several batches");
    expect(html).toContain("Review and accept these 580 reasons together");
  });

  it("says nothing about batches for a group of 50 or fewer", () => {
    expect(render({ view: view(many.slice(0, 50).map(open)) })).not.toContain("review-clearance-batch-split");
  });

  it("disables every batch button while any batch is being recorded", () => {
    const html = render({ view: view(many.slice(0, 3).map(open)), busyBatch: "CONTRADICTION_CANDIDATE" });
    const batch = html.split('data-testid="review-clearance-batch"')[1]!.split("</section>")[0]!;
    expect(batch).toMatch(/<button[^>]*disabled/);
    expect(batch).toContain("Recording…");
  });
});
