import { describe, expect, it } from "vitest";
import {
  classifyReviewReason,
  clearanceEvidenceFromView,
  clearanceTargetRefusal,
  evaluateActivationGate,
  normaliseClearanceNote,
  REVIEWABLE_REASON_CODES,
  reviewReasonsAreClearable,
  type ClearanceEvidence,
  type ClearanceRecord,
  type ClearanceView,
  type GateArtifact,
} from "./review-clearance";

const DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"b".repeat(64)}`;
const CONTRADICTION = "CONTRADICTION_CANDIDATE:claim-a:claim-b";
const SECOND_CONTRADICTION = "CONTRADICTION_GROUP_TOO_LARGE:contradiction_group_91a2:claims=216:pairs=23220";
const BUDGET = "CONTRADICTION_PAIR_BUDGET_EXCEEDED:contradiction_group_77:claims=40:pairs=780";

const clean: GateArtifact = {
  manifestDigest: DIGEST, lifecycle: "candidate", validationStatus: "passed", coreStatus: "completed", reviewReasons: [],
};
const held = (reviewReasons: string[], patch: Partial<GateArtifact> = {}): GateArtifact => ({
  manifestDigest: DIGEST, lifecycle: "review_required", validationStatus: "review_required", coreStatus: "review_required",
  reviewReasons, ...patch,
});
const record = (reasonKey: string, patch: Partial<ClearanceRecord> = {}): ClearanceRecord => ({
  manifestDigest: DIGEST, reasonKey, note: "Compared both pages; the table repeats the sentence.",
  actorUserId: "969dc192-daa2-4119-a5d9-9a7621f171a1", clearedAt: "2026-12-10T01:00:00.000Z", ...patch,
});
const evidence = (...records: ClearanceRecord[]): ClearanceEvidence => ({ records, securityBlocked: false });

describe("evaluateActivationGate: the cases the owner decision fixes", () => {
  it("(a) no reasons and passed: open, without reading any decision", () => {
    expect(evaluateActivationGate(clean, null)).toEqual({ open: true, cleared: [] });
    expect(evaluateActivationGate(clean, evidence())).toEqual({ open: true, cleared: [] });
  });

  it("(b) one contradiction reason with no decision: closed, and the reason is named as remaining", () => {
    const verdict = evaluateActivationGate(held([CONTRADICTION]), evidence());
    expect(verdict).toEqual({ open: false, code: "WORLD_CANDIDATE_REVIEW_OPEN", remaining: [CONTRADICTION], defects: [], cleared: [] });
  });

  it("(c) one contradiction reason with its decision on this digest: open, and the decision comes back", () => {
    const cleared = record(CONTRADICTION);
    expect(evaluateActivationGate(held([CONTRADICTION]), evidence(cleared))).toEqual({ open: true, cleared: [cleared] });
  });

  it("(d) a decision recorded on another digest is nothing: closed", () => {
    const verdict = evaluateActivationGate(held([CONTRADICTION]), evidence(record(CONTRADICTION, { manifestDigest: OTHER_DIGEST })));
    expect(verdict).toMatchObject({ open: false, code: "WORLD_CANDIDATE_REVIEW_OPEN", remaining: [CONTRADICTION] });
  });

  it.each([
    ["OCR_RECOGNITION_CONFLICT", "OCR_RECOGNITION_CONFLICT:doc-1:region-3"],
    ["OCR_BINDING_INVALID", "OCR_BINDING_INVALID:doc-1"],
    ["OCR_TIMEOUT_OR_NETWORK", "OCR_TIMEOUT_OR_NETWORK:doc-1"],
    ["EVIDENCE_DANGLING", "EVIDENCE_DANGLING:ev-1"],
    ["CLAIM_DANGLING", "CLAIM_DANGLING:c-1"],
    ["ENTITY_DANGLING", "ENTITY_DANGLING:e-1"],
    ["RELATION_DANGLING", "RELATION_DANGLING:r-1"],
    ["SOURCE_UNBOUND", "SOURCE_UNBOUND:s-1"],
    ["SOURCE_VERSION_INVALID", "SOURCE_VERSION_INVALID:s-1"],
    ["SOURCE_DIGEST_INVALID", "SOURCE_DIGEST_INVALID:s-1"],
    ["MODEL_EMPTY", "MODEL_EMPTY"],
    ["COORDINATE_MALFORMED", "COORDINATE_MALFORMED:ev-1"],
    ["COORDINATE_OUT_OF_RANGE", "COORDINATE_OUT_OF_RANGE:ev-1"],
    ["COORDINATE_DEGENERATE", "COORDINATE_DEGENERATE:ev-1"],
    ["a code nobody listed", "BRAND_NEW_CORE_REASON:x"],
    ["a sentence", "Something a person wrote."],
    ["an empty-looking family prefix", "CONTRADICTION_CANDIDATE_EXTENDED:x"],
    ["a contradiction code with no id", "CONTRADICTION_CANDIDATE"],
  ])("(e) %s is a defect: a decision recorded against it changes nothing", (_name, reason) => {
    expect(classifyReviewReason(reason)).toBe("defect");
    const verdict = evaluateActivationGate(held([reason]), evidence(record(reason)));
    expect(verdict).toEqual({ open: false, code: "WORLD_CANDIDATE_REVIEW_DEFECT", remaining: [], defects: [reason], cleared: [] });
  });

  it("(f) decisions that could not be read, or are not configured: closed, told apart from 'none recorded'", () => {
    expect(evaluateActivationGate(held([CONTRADICTION]), null)).toEqual({
      open: false, code: "WORLD_CANDIDATE_REVIEW_UNAVAILABLE", remaining: [CONTRADICTION], defects: [], cleared: [],
    });
    // The same artifact with an empty, readable store is a different answer: still closed, but 'open', not 'unavailable'.
    expect(evaluateActivationGate(held([CONTRADICTION]), evidence())).toMatchObject({ code: "WORLD_CANDIDATE_REVIEW_OPEN" });
  });

  it("(g) a contradiction mixed with an OCR reason is closed, even with the contradiction decided", () => {
    const ocr = "OCR_RECOGNITION_CONFLICT:doc-1:region-3";
    const verdict = evaluateActivationGate(held([CONTRADICTION, ocr]), evidence(record(CONTRADICTION), record(ocr)));
    expect(verdict).toEqual({ open: false, code: "WORLD_CANDIDATE_REVIEW_DEFECT", remaining: [], defects: [ocr], cleared: [] });
  });
});

describe("evaluateActivationGate: per reason, never one consent for the lot", () => {
  it("every reason needs its own decision: one of three decided leaves two remaining", () => {
    const reasons = [CONTRADICTION, SECOND_CONTRADICTION, BUDGET];
    const verdict = evaluateActivationGate(held(reasons), evidence(record(SECOND_CONTRADICTION)));
    expect(verdict).toMatchObject({ open: false, code: "WORLD_CANDIDATE_REVIEW_OPEN", remaining: [CONTRADICTION, BUDGET], cleared: [record(SECOND_CONTRADICTION)] });
  });

  it("opens only when all three family codes each have a decision, and returns them in the candidate's order", () => {
    const reasons = [CONTRADICTION, SECOND_CONTRADICTION, BUDGET];
    const records = [record(BUDGET), record(CONTRADICTION), record(SECOND_CONTRADICTION)];
    const verdict = evaluateActivationGate(held(reasons), evidence(...records));
    expect(verdict.open).toBe(true);
    expect(verdict.open && verdict.cleared.map((item) => item.reasonKey)).toEqual(reasons);
  });

  it("a decision names one reason exactly: a near miss is a different reason", () => {
    const verdict = evaluateActivationGate(held([CONTRADICTION]), evidence(record("CONTRADICTION_CANDIDATE:claim-a:claim-c")));
    expect(verdict).toMatchObject({ open: false, code: "WORLD_CANDIDATE_REVIEW_OPEN" });
  });

  it("a stored security blocker closes it as a defect, whatever was decided", () => {
    const verdict = evaluateActivationGate(held([CONTRADICTION]), { records: [record(CONTRADICTION)], securityBlocked: true });
    expect(verdict).toMatchObject({ open: false, code: "WORLD_CANDIDATE_REVIEW_DEFECT" });
  });

  it("decisions from a recompile with the same reasons but another digest are never inherited", () => {
    const first = record(CONTRADICTION);
    expect(evaluateActivationGate(held([CONTRADICTION]), evidence(first)).open).toBe(true);
    const recompiled = held([CONTRADICTION], { manifestDigest: OTHER_DIGEST });
    expect(evaluateActivationGate(recompiled, evidence(first))).toMatchObject({ open: false, code: "WORLD_CANDIDATE_REVIEW_OPEN" });
  });
});

describe("evaluateActivationGate: an artifact that is not a coherent candidate never opens", () => {
  it.each([
    ["candidate but validation review_required", { ...clean, validationStatus: "review_required" }],
    ["candidate but core review_required", { ...clean, coreStatus: "review_required" }],
    ["candidate carrying reasons", { ...clean, reviewReasons: [CONTRADICTION] }],
    ["review_required with no reasons", held([])],
    ["review_required lifecycle with a passed validation", held([CONTRADICTION], { validationStatus: "passed" })],
    ["review_required lifecycle with a completed core", held([CONTRADICTION], { coreStatus: "completed" })],
    ["review_required lifecycle with no core status", held([CONTRADICTION], { coreStatus: undefined })],
    ["an unknown lifecycle", { ...clean, lifecycle: "active" }],
  ])("%s", (_name, artifact) => {
    expect(evaluateActivationGate(artifact as GateArtifact, evidence(record(CONTRADICTION)))).toMatchObject({
      open: false, code: "WORLD_CANDIDATE_NOT_PROMOTABLE",
    });
  });
});

describe("the reason classes", () => {
  it("lists exactly the three contradiction-family codes as reviewable", () => {
    expect([...REVIEWABLE_REASON_CODES]).toEqual(["CONTRADICTION_CANDIDATE", "CONTRADICTION_GROUP_TOO_LARGE", "CONTRADICTION_PAIR_BUDGET_EXCEEDED"]);
    for (const reason of [CONTRADICTION, SECOND_CONTRADICTION, BUDGET]) expect(classifyReviewReason(reason)).toBe("reviewable");
  });

  it("reviewReasonsAreClearable needs at least one reason and no defect", () => {
    expect(reviewReasonsAreClearable([])).toBe(false);
    expect(reviewReasonsAreClearable([CONTRADICTION, BUDGET])).toBe(true);
    expect(reviewReasonsAreClearable([CONTRADICTION, "OCR_RECOGNITION_CONFLICT:d:r"])).toBe(false);
  });

  it("clearanceTargetRefusal accepts only a reviewable reason that is one of this candidate's own", () => {
    const artifact = held([CONTRADICTION, "OCR_RECOGNITION_CONFLICT:d:r"]);
    expect(clearanceTargetRefusal(artifact, CONTRADICTION)).toBeNull();
    expect(clearanceTargetRefusal(artifact, "OCR_RECOGNITION_CONFLICT:d:r")).toBe("CLEARANCE_REASON_NOT_CLEARABLE");
    expect(clearanceTargetRefusal(artifact, "CONTRADICTION_CANDIDATE:other:ids")).toBe("CLEARANCE_REASON_UNKNOWN");
    expect(clearanceTargetRefusal(clean, CONTRADICTION)).toBe("CLEARANCE_NOT_REQUIRED");
  });

  it("the decision text is 8 to 500 characters after trimming", () => {
    expect(normaliseClearanceNote("   short ")).toBeNull();
    expect(normaliseClearanceNote("1234567")).toBeNull();
    expect(normaliseClearanceNote("  12345678  ")).toBe("12345678");
    expect(normaliseClearanceNote("x".repeat(500))).toBe("x".repeat(500));
    expect(normaliseClearanceNote("x".repeat(501))).toBeNull();
    expect(normaliseClearanceNote(undefined)).toBeNull();
    expect(normaliseClearanceNote(12345678)).toBeNull();
  });
});

describe("the page's copy of the evidence goes through the same gate", () => {
  const view = (patch: Partial<ClearanceView> = {}): ClearanceView => ({
    manifestDigest: DIGEST, securityBlocked: false,
    reasons: [{
      reasonKey: CONTRADICTION, reasonCode: "CONTRADICTION_CANDIDATE", class: "reviewable",
      cleared: { note: "Compared both pages; the table repeats the sentence.", actorUserId: "u-1", clearedAt: "2026-12-10T01:00:00.000Z" },
    }],
    ...patch,
  });

  it("opens from a view of this digest, and stays closed for no view or another digest's view", () => {
    expect(evaluateActivationGate(held([CONTRADICTION]), clearanceEvidenceFromView(view(), DIGEST)).open).toBe(true);
    expect(evaluateActivationGate(held([CONTRADICTION]), clearanceEvidenceFromView(null, DIGEST))).toMatchObject({ code: "WORLD_CANDIDATE_REVIEW_UNAVAILABLE" });
    const other = view({ manifestDigest: OTHER_DIGEST });
    expect(evaluateActivationGate(held([CONTRADICTION]), clearanceEvidenceFromView(other, DIGEST))).toMatchObject({ code: "WORLD_CANDIDATE_REVIEW_UNAVAILABLE" });
  });

  it("carries the server's security-blocker finding", () => {
    expect(evaluateActivationGate(held([CONTRADICTION]), clearanceEvidenceFromView(view({ securityBlocked: true }), DIGEST)))
      .toMatchObject({ open: false, code: "WORLD_CANDIDATE_REVIEW_DEFECT" });
  });
});
