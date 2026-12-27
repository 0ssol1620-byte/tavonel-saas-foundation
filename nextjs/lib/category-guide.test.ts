import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/*
  The solution pages' limitations, and the keyboard reach of the one diagram that survives.

  This file used to hold the category guide's own checks (the 13.11 list, the structure of
  `/knowledge-compiler` and its comparison diagram). That route is a 308 now and its page and
  `knowledge-compiler-diagram` are deleted; what is left is the part whose subject still ships.
*/

describe("every solution page says where it stops too", () => {
  /*
    13.22 asks each solution page for its limitations, and it is the section that decides
    whether the rest of the page is a description or a pitch. The check is that each list names
    something the product does not do -- an abstention, an uncalibrated threshold, a tenancy
    limit -- rather than a difficulty it happens to solve.
  */
  const solutions = readFileSync(resolve(import.meta.dirname, "../app/solutions/[slug]/page.tsx"), "utf8");
  /*
    A negative assertion reads the page with its rationale stripped out, the same way
    `public-copy-purge.test.ts` does. Several of these comments name a retired phrase in order to
    record why it went, and a check that could not tell a comment from copy would make the file
    unable to explain its own history.
  */
  const shipped = solutions.replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");

  it("gives all five a limitations list the page renders", () => {
    expect((solutions.match(/limitations: \[/g) ?? [])).toHaveLength(5);
    expect(solutions).toContain("solution.limitations.map");
    /*
      BA-044 retitled the fold. "WHERE THIS STOPS" is how we describe scope internally and reads
      as a warning label to a buyer, so the same content is now titled as the decision input it
      is. The fold is still required here, and the old title is refused so it cannot return.
    */
    expect(solutions).toContain("WHAT TO PLAN FOR");
    expect(solutions).toContain("Before your first compile");
    expect(shipped).not.toContain("WHERE THIS STOPS");
  });

  it("names real limits rather than solved problems", () => {
    /*
      The abstention sentinel is the CORRECTED wording, not the old one (stage 2 C14).

      It read "abstains", which the page satisfied with "The World abstains where the sources do
      not support an answer." -- a sentence the evidence lane measured as false: abstention is an
      eligibility test, and both retrieval paths answered every deliberately unanswerable question.
      So the sentinel is the narrower claim the page actually keeps, which also means the overclaim
      cannot come back by rewording: this test needs the limit named, and
      product-claims-sync.test.ts bans the four assertive forms of the old one.

      Three of the five sentinels moved with BA-042, BA-049 and BA-050, and each is now the fact
      rather than our internal state of it. The claim each one guards is unchanged:

      - BA-042: "declines when no evidence matched" -> "declines when nothing matched at all". The
        page had promised "Explicit abstention" as an outcome and then withdrawn it forty lines
        later; the outcome is now the fact and the limit still says exactly where the decline
        does and does not happen. The extra sentinel pins the half that used to be missing --
        that judging whether a match answers the question is the reader's.
      - BA-049: "Membership is not available" -> the commercial fact it was hiding behind an
        engineering milestone. `billing-catalog.ts` has Team as `saleChannel: "contact"`, so the
        sentinel is the sentence that says it is not a checkout -- which is also the rule the
        entitlements lane requires of every surface.
      - BA-050: "not calibrated" -> the review behaviour a buyer plans around. The uncalibrated
        threshold itself is not deleted from the site: `lib/evidence-record.ts` publishes
        "Thresholds are set by judgement, not calibration" as a first-class row on /evidence --
        the 2026-09-22 copy cleanup retitled that row and kept it -- and this asserts the row, so
        the fact cannot leave the site by way of this page being tidied.
    */
    const sentinels = [
      "declines when nothing matched at all",
      "is the reader’s call",
      // Pro stays "contact" (CAT-D4): the sentinel is the Solutions page's own sentence for it.
      "rather than bought at a checkout",
      "Identity resolution across sources is a planned direction, not shipped today",
      "is an estimate",
      "human decision",
    ];
    for (const phrase of sentinels) expect(solutions, phrase).toContain(phrase);
    for (const retired of ["Explicit abstention", "not calibrated", "Membership is not available"]) {
      expect(shipped, `${retired} was reframed and must not come back`).not.toContain(retired);
    }
    expect(
      readFileSync(resolve(import.meta.dirname, "./evidence-record.ts"), "utf8"),
      "the uncalibrated-threshold statement stays published on /evidence",
    ).toContain("Thresholds are set by judgement, not calibration");
  });
});

/*
  WCAG 2.1.1: the contract drawing's horizontal pan is only reachable if something in it can take
  focus, and `.figure` is `overflow-x: auto` and nothing else, so the group lives in the component.
*/
describe("the contract diagram's pan", () => {
  it("is reachable from a keyboard", () => {
    const source = readFileSync(resolve(import.meta.dirname, "../components/compiler-contract-diagram.tsx"), "utf8");
    expect(source).toMatch(/className=\{styles\.scroller\} tabIndex=\{0\} role="group" aria-label=/);
  });
});
