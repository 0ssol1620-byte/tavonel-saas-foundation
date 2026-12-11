import { describe, expect, it } from "vitest";
import { AMBIENT_SURFACES, DESIGN_DECISIONS, designDecision } from "./design-decisions";

describe("design decisions", () => {
  it("records D1 to D5 once each, in order", () => {
    expect(DESIGN_DECISIONS.map((decision) => decision.id)).toEqual(["D1", "D2", "D3", "D4", "D5"]);
    expect(new Set(DESIGN_DECISIONS.map((decision) => decision.id)).size).toBe(5);
  });

  it("names a choice, at least one refused alternative and the suites that hold it, for every decision", () => {
    for (const decision of DESIGN_DECISIONS) {
      expect(decision.question.length, decision.id).toBeGreaterThan(10);
      expect(decision.choice.length, decision.id).toBeGreaterThan(20);
      expect(decision.refused.length, decision.id).toBeGreaterThan(0);
      expect(decision.because.length, decision.id).toBeGreaterThan(20);
      expect(decision.enforcedBy.length, decision.id).toBeGreaterThan(0);
    }
  });

  it("allows ambient motion on exactly two surfaces, and both are routes that exist", () => {
    expect([...AMBIENT_SURFACES]).toEqual(["/", "/world"]);
    expect(designDecision("D1").choice).toMatch(/\/ and \/world only/);
    expect(designDecision("D1").refused).toContain("Allow loop motion across the site");
  });

  it("keeps every generated photograph off the marketing routes", () => {
    expect(designDecision("D2").choice).toMatch(/All five leave/);
    expect(designDecision("D2").refused).toContain("Keep one");
  });

  it("runs the same records on a phone rather than a smaller graph", () => {
    expect(designDecision("D3").choice).toMatch(/same 567 records/);
    expect(designDecision("D3").refused).toContain("Draw a smaller LOD graph on phones");
  });

  it("keeps the current film and adds chapters before any re-shoot", () => {
    expect(designDecision("D4").choice).toMatch(/72-second cut/);
    expect(designDecision("D4").choice).toMatch(/six chapter markers/);
  });

  it("compiles three persona samples rather than showing one paper everywhere", () => {
    expect(designDecision("D5").choice).toMatch(/three synthetic samples/);
    expect(designDecision("D5").refused).toContain("Show the research paper on every route");
  });

  it("refuses an unknown id instead of returning undefined", () => {
    expect(() => designDecision("D6" as never)).toThrow(/No design decision D6/);
  });
});
