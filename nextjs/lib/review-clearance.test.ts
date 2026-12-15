import { describe, expect, it } from "vitest";
import {
  BATCH_CLEARANCE_MAX_KEYS,
  batchClearanceRefusal,
  classifyReviewReason,
  clearanceEvidenceFromView,
  clearanceTargetRefusal,
  evaluateActivationGate,
  normaliseClearanceNote,
  pendingBatchGroups,
  planBatchChunks,
  recordReasonsInChunks,
  BATCH_CLEARANCE_BODY_LIMIT_BYTES,
  type ChunkPost,
  reviewBatchGroup,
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

describe("batched per-reason clearance: one group, one note, one decision per reason", () => {
  const PAIR_A = "CONTRADICTION_CANDIDATE:claim-a:claim-b";
  const PAIR_B = "CONTRADICTION_CANDIDATE:claim-c:claim-d";
  const PAIR_C = "CONTRADICTION_CANDIDATE:claim-e:claim-f";
  const OTHER_GROUP = "CONTRADICTION_GROUP_TOO_LARGE:contradiction_group_77:claims=40:pairs=780";

  it("groups candidate pairs by reason code, and an overflow reason by its group id", () => {
    expect(reviewBatchGroup(PAIR_A)).toBe("CONTRADICTION_CANDIDATE");
    expect(reviewBatchGroup(PAIR_B)).toBe("CONTRADICTION_CANDIDATE");
    expect(reviewBatchGroup(SECOND_CONTRADICTION)).toBe("CONTRADICTION_GROUP_TOO_LARGE:contradiction_group_91a2");
    expect(reviewBatchGroup(BUDGET)).toBe("CONTRADICTION_PAIR_BUDGET_EXCEEDED:contradiction_group_77");
    expect(reviewBatchGroup("OCR_TIMEOUT_OR_NETWORK:doc-one")).toBeNull();
    // A bare code with no pair id is not a reason Core emits: it is not batched by guesswork.
    expect(reviewBatchGroup("CONTRADICTION_CANDIDATE")).toBeNull();
    expect(reviewBatchGroup("CONTRADICTION_GROUP_TOO_LARGE:")).toBeNull();
    expect(reviewBatchGroup("SOMETHING_NEW:x")).toBeNull();
  });

  it("a batch is the candidate's own reviewable reasons, one group, at least two", () => {
    const artifact = held([PAIR_A, PAIR_B, PAIR_C, SECOND_CONTRADICTION]);
    expect(batchClearanceRefusal(artifact, [PAIR_A, PAIR_B])).toBeNull();
    expect(batchClearanceRefusal(artifact, [PAIR_A])).toBe("CLEARANCE_BATCH_TOO_SMALL");
    expect(batchClearanceRefusal(artifact, [PAIR_A, PAIR_A])).toBe("CLEARANCE_BATCH_DUPLICATE_KEYS");
    expect(batchClearanceRefusal(artifact, [PAIR_A, SECOND_CONTRADICTION])).toBe("CLEARANCE_BATCH_MIXED_GROUPS");
    expect(batchClearanceRefusal(artifact, [PAIR_A, "CONTRADICTION_CANDIDATE:other:ids"])).toBe("CLEARANCE_REASON_UNKNOWN");
    expect(batchClearanceRefusal(held([PAIR_A, "OCR_TIMEOUT_OR_NETWORK:doc-one"]), [PAIR_A, "OCR_TIMEOUT_OR_NETWORK:doc-one"]))
      .toBe("CLEARANCE_REASON_NOT_CLEARABLE");
    expect(batchClearanceRefusal(clean, [PAIR_A, PAIR_B])).toBe("CLEARANCE_NOT_REQUIRED");
    expect(batchClearanceRefusal(held([PAIR_A, "CONTRADICTION_GROUP_TOO_LARGE:"]), [PAIR_A, "CONTRADICTION_GROUP_TOO_LARGE:"]))
      .toBe("CLEARANCE_BATCH_MIXED_GROUPS");
    expect(batchClearanceRefusal(
      artifact,
      Array.from({ length: BATCH_CLEARANCE_MAX_KEYS + 1 }, (_, i) => `CONTRADICTION_CANDIDATE:claim-${i}:x`),
    )).toBe("CLEARANCE_BATCH_TOO_LARGE");
  });

  it("two overflow groups never share one batch", () => {
    const artifact = held([SECOND_CONTRADICTION, OTHER_GROUP]);
    expect(batchClearanceRefusal(artifact, [SECOND_CONTRADICTION, OTHER_GROUP])).toBe("CLEARANCE_BATCH_MIXED_GROUPS");
  });

  it("the panel only offers a batch for a code group with at least two reasons still open", () => {
    const reasons = (keys: string[], clearedKeys: string[] = []) => keys.map((reasonKey) => ({
      reasonKey,
      reasonCode: reasonKey.split(":")[0]!,
      class: "reviewable" as const,
      cleared: clearedKeys.includes(reasonKey)
        ? { note: "Compared both pages.", actorUserId: "u-1", clearedAt: "2026-12-10T01:00:00.000Z" }
        : null,
    }));
    expect(pendingBatchGroups(reasons([PAIR_A, PAIR_B, PAIR_C]))).toEqual([
      { groupKey: "CONTRADICTION_CANDIDATE", reasonCode: "CONTRADICTION_CANDIDATE", reasonKeys: [PAIR_A, PAIR_B, PAIR_C] },
    ]);
    // One of three already decided: the batch is the two still open.
    expect(pendingBatchGroups(reasons([PAIR_A, PAIR_B, PAIR_C], [PAIR_A]))).toEqual([
      { groupKey: "CONTRADICTION_CANDIDATE", reasonCode: "CONTRADICTION_CANDIDATE", reasonKeys: [PAIR_B, PAIR_C] },
    ]);
    // A single open reason is no batch; a defect is never grouped.
    expect(pendingBatchGroups(reasons([PAIR_A]))).toEqual([]);
    expect(pendingBatchGroups([
      ...reasons([PAIR_A, PAIR_B]),
      { reasonKey: "OCR_TIMEOUT_OR_NETWORK:doc-one", reasonCode: "OCR_TIMEOUT_OR_NETWORK", class: "defect" as const, cleared: null },
    ])).toEqual([
      { groupKey: "CONTRADICTION_CANDIDATE", reasonCode: "CONTRADICTION_CANDIDATE", reasonKeys: [PAIR_A, PAIR_B] },
    ]);
  });
});

describe("a group over 50 reasons goes out in chunks the server accepts", () => {
  const keys = (n: number) => Array.from({ length: n }, (_, index) => `CONTRADICTION_CANDIDATE:claim-${index}:claim-x${index}`);
  const NOTE = "Compared the pairs; they restate one filing.";
  const sizes = (n: number) => planBatchChunks(DIGEST, keys(n), NOTE).map((chunk) => chunk.length);

  it("splits 580 reasons into 11 batches of 50 and one of 30, in order, nothing lost or repeated", () => {
    const chunks = planBatchChunks(DIGEST, keys(580), NOTE);
    expect(chunks.map((chunk) => chunk.length)).toEqual([...Array(11).fill(50), 30]);
    expect(chunks.flat()).toEqual(keys(580));
  });

  it("never leaves a batch of one: 51 is 49 + 2, 101 is 50 + 49 + 2; 50 and fewer stay one request", () => {
    expect(sizes(51)).toEqual([49, 2]);
    expect(sizes(101)).toEqual([50, 49, 2]);
    expect(sizes(50)).toEqual([50]);
    expect(sizes(2)).toEqual([2]);
    for (let n = 2; n <= 400; n += 1) {
      const all = sizes(n);
      expect(all.every((size) => size >= 2 && size <= 50)).toBe(true);
      expect(all.reduce((a, b) => a + b, 0)).toBe(n);
    }
  });

  it("keeps each body under the route's 16 KiB even when the reason keys are long", () => {
    const long = Array.from({ length: 120 }, (_, index) => `CONTRADICTION_CANDIDATE:${"c".repeat(230)}${index}:${"d".repeat(230)}${index}`);
    const note = "n".repeat(500);
    const chunks = planBatchChunks(DIGEST, long, note);
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) {
      expect(new TextEncoder().encode(JSON.stringify({ manifestDigest: DIGEST, reasonKeys: chunk, note })).length).toBeLessThanOrEqual(BATCH_CLEARANCE_BODY_LIMIT_BYTES);
    }
    expect(chunks.flat()).toEqual(long);
  });

  const recorder = (answer: (call: number, body: Record<string, unknown>) => { ok: boolean; status: number; code?: string } | "throw") => {
    const bodies: Array<Record<string, unknown>> = [];
    const post: ChunkPost = async (body) => {
      bodies.push(body);
      const out = answer(bodies.length, body);
      if (out === "throw") throw new Error("network");
      return { ok: out.ok, status: out.status, code: out.code };
    };
    return { bodies, post };
  };
  const created = { ok: true, status: 201, code: "CLEARANCE_BATCH_RECORDED" };

  it("sends 580 reasons as exactly 12 requests with the same note and digest, and reports progress", async () => {
    const { bodies, post } = recorder(() => created);
    const progress: Array<[number, number]> = [];
    const result = await recordReasonsInChunks({ manifestDigest: DIGEST, reasonKeys: keys(580), note: NOTE, post, onProgress: (k, n) => progress.push([k, n]) });
    expect(result).toEqual({ ok: true, replayed: false, totalBatches: 12 });
    expect(bodies).toHaveLength(12);
    expect(bodies.every((body) => body.note === NOTE && body.manifestDigest === DIGEST)).toBe(true);
    expect(bodies.map((body) => (body.reasonKeys as string[]).length)).toEqual([...Array(11).fill(50), 30]);
    expect(bodies.flatMap((body) => body.reasonKeys as string[])).toEqual(keys(580));
    expect(progress).toEqual(Array.from({ length: 12 }, (_, index) => [index + 1, 12]));
  });

  it("sends 50 or fewer as the one request it always was, in the same shape", async () => {
    const { bodies, post } = recorder(() => created);
    await recordReasonsInChunks({ manifestDigest: DIGEST, reasonKeys: keys(50), note: NOTE, post });
    expect(bodies).toEqual([{ manifestDigest: DIGEST, reasonKeys: keys(50), note: NOTE }]);
  });

  it("uses the single form for a chunk of exactly one reason", async () => {
    const { bodies, post } = recorder(() => created);
    await recordReasonsInChunks({ manifestDigest: DIGEST, reasonKeys: keys(1), note: NOTE, post });
    expect(bodies).toEqual([{ manifestDigest: DIGEST, reasonKey: keys(1)[0], note: NOTE }]);
  });

  it("stops at the first failed batch, names it with the server's code, and sends nothing after it", async () => {
    const { bodies, post } = recorder((call) => call === 4 ? { ok: false, status: 503, code: "CLEARANCE_BATCH_PARTIAL" } : created);
    const result = await recordReasonsInChunks({ manifestDigest: DIGEST, reasonKeys: keys(580), note: NOTE, post });
    expect(result).toEqual({ ok: false, code: "CLEARANCE_BATCH_PARTIAL", failedBatch: 4, totalBatches: 12 });
    expect(bodies).toHaveLength(4);
  });

  it("treats a thrown request as a failed batch, with no retry", async () => {
    const { bodies, post } = recorder((call) => call === 2 ? "throw" : created);
    const result = await recordReasonsInChunks({ manifestDigest: DIGEST, reasonKeys: keys(120), note: NOTE, post });
    expect(result).toEqual({ ok: false, code: "REQUEST_FAILED", failedBatch: 2, totalBatches: 3 });
    expect(bodies).toHaveLength(2);
  });

  it("resumes after a partial: reasons that answer already-recorded count as recorded", async () => {
    const replay = { ok: true, status: 200, code: "CLEARANCE_BATCH_ALREADY_RECORDED" };
    const { post } = recorder(() => replay);
    expect(await recordReasonsInChunks({ manifestDigest: DIGEST, reasonKeys: keys(120), note: NOTE, post })).toEqual({ ok: true, replayed: true, totalBatches: 3 });
    const mixed = recorder((call) => (call === 1 ? replay : created));
    expect(await recordReasonsInChunks({ manifestDigest: DIGEST, reasonKeys: keys(120), note: NOTE, post: mixed.post })).toEqual({ ok: true, replayed: false, totalBatches: 3 });
  });
});
