import { describe, expect, it } from "vitest";
import { claimsOf, MAX_MODEL_CLAIMS, planClaims, scoreClaims, summarizeClaims } from "./ask-claim-verify";

const EVIDENCE = ["Revenue was 1,200 million in 2025. It is false that the unit was sold."];

describe("ask claim verify", () => {
  it("returns one receipt per claim, bullets and abbreviations included", () => {
    const answer = "See FIG. 1 for the pedal.\n- first bullet\n- second bullet";
    expect(claimsOf(answer)).toHaveLength(3);
    expect(planClaims(answer, EVIDENCE)).toHaveLength(3);
    expect(planClaims("", EVIDENCE)).toEqual([]);
  });

  it("accepts only whole quoted sentences without a model", () => {
    const [quoted, clipped] = planClaims("Revenue was 1,200 million in 2025. The unit was sold.", EVIDENCE);
    expect(quoted).toMatchObject({ state: "VERBATIM", route: "ACCEPT" });
    expect(clipped).toMatchObject({ state: "PENDING_MODEL", route: "ESCALATE" });
  });

  it.each([
    ["a hard wrap that would drop a negation", "The unit was sold.", "It is false that\nthe unit was sold."],
    ["a case change in a unit", "The load is 5 MW.", "The load is 5 mW."],
    ["a folded exponent", "The area is 102.", "The area is 10²."],
  ])("does not accept %s", (_name, claim, evidence) => {
    expect(planClaims(claim, [evidence])[0]!.route).toBe("ESCALATE");
  });

  it("escalates a number absent from the cited evidence, and a claim with no evidence", () => {
    expect(planClaims("Revenue was 1,300 million.", EVIDENCE)[0]).toMatchObject({ state: "NUMBER_NOT_IN_EVIDENCE", route: "ESCALATE" });
    expect(planClaims("Revenue grew.", [])[0]).toMatchObject({ state: "NO_EVIDENCE", route: "ESCALATE" });
  });

  it.each([[0.01, "ACCEPT"], [0.05, "ESCALATE"], [0.3, "ESCALATE"], [0.5, "ESCALATE"], [0.9, "UNSUPPORTED"]])(
    "routes p=%s to %s", (p, route) => {
      expect(scoreClaims(planClaims("Revenue grew.", EVIDENCE), new Map([[0, p]]))[0]).toMatchObject({ state: "SCORED", route });
    });

  it.each([undefined, null, "0.1", Number.NaN, -0.1, 1.1])("never accepts a bad probability %s", (p) => {
    expect(scoreClaims(planClaims("Revenue grew.", EVIDENCE), new Map([[0, p]]))[0]).toMatchObject({ state: "NO_ANSWER", route: "ESCALATE" });
  });

  it("keeps claims past the model cap, and logs no text", () => {
    const answer = Array.from({ length: MAX_MODEL_CLAIMS + 3 }, () => "SECRETWORD grew.").join("\n");
    const receipts = planClaims(answer, EVIDENCE);
    expect(receipts.filter((r) => r.state === "NOT_EVALUATED_CAP")).toHaveLength(3);
    expect(summarizeClaims(receipts)).toMatchObject({ claims: MAX_MODEL_CLAIMS + 3, accept: 0 });
    expect(JSON.stringify(receipts)).not.toContain("SECRETWORD");
  });
});
