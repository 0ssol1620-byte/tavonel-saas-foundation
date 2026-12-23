import { describe, expect, it } from "vitest";
import { COMPILE_USER_ASSERTIONS_MAX, selectCompileUserAssertions, type AnsweredOntologyRecord } from "./compile-user-assertions";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const COLLECTION = `collection-${"a".repeat(32)}`;
const SCOPE = { collectionId: COLLECTION, cutoff: "2026-12-23T12:00:00.000Z" };

const record = (n: number, over: Partial<AnsweredOntologyRecord> = {}): AnsweredOntologyRecord => ({
  questionId: id(n), answerId: id(1000 + n), collectionId: COLLECTION, basisDigest: `sha256:${"b".repeat(64)}`,
  question: "Are these the same company?", askedBy: "agent", evidenceIds: ["ev-2", "ev-1"], text: "Yes.",
  recordedAt: "2026-12-23T10:00:00.000Z", supersedes: null, ...over,
});

const select = (records: readonly AnsweredOntologyRecord[]) => {
  const result = selectCompileUserAssertions(records, SCOPE);
  if (!result.ok) throw new Error(result.code);
  return result;
};

describe("selectCompileUserAssertions", () => {
  it("carries nothing, and no digest, when nobody answered", () => {
    expect(select([])).toEqual({ ok: true, assertions: [], digest: null });
  });

  it("gives one digest whatever order the rows and their evidence arrive in", () => {
    const forward = select([record(1), record(2)]);
    const backward = select([record(2, { evidenceIds: ["ev-1", "ev-2"] }), record(1)]);
    expect(forward.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(backward.digest).toBe(forward.digest);
    expect(select([record(1, { text: "No." }), record(2)]).digest).not.toBe(forward.digest);
  });

  it("names no person and no answer row", () => {
    const [assertion] = select([{ ...record(1), personId: id(9), displayName: "Someone" } as AnsweredOntologyRecord]).assertions;
    expect(Object.keys(assertion!)).toEqual(["questionId", "basisDigest", "question", "askedBy", "text", "recordedAt", "evidenceIds"]);
  });

  it("leaves out an answer recorded after the cutoff, and keeps one recorded exactly at it", () => {
    const result = select([record(1, { recordedAt: SCOPE.cutoff }), record(2, { recordedAt: "2026-12-23T12:00:00.001Z" })]);
    expect(result.assertions.map((assertion) => assertion.questionId)).toEqual([id(1)]);
  });

  it("drops a superseded answer only once the amending one is inside the cutoff", () => {
    const amend = record(2, { supersedes: id(1001), text: "No." });
    expect(select([record(1), amend]).assertions.map((assertion) => assertion.text)).toEqual(["No."]);
    const late = record(2, { supersedes: id(1001), text: "No.", recordedAt: "2026-12-24T00:00:00.000Z" });
    expect(select([record(1), late]).assertions.map((assertion) => assertion.text)).toEqual(["Yes."]);
  });

  it.each([
    ["another collection's row", { collectionId: `collection-${"c".repeat(32)}` }],
    ["a basis that is not a digest", { basisDigest: "latest" }],
    ["an empty answer", { text: "  " }],
    ["a control character", { question: "a\nb" }],
    ["an unreadable time", { recordedAt: "yesterday" }],
  ])("refuses the whole selection for %s", (_name, over) => {
    expect(selectCompileUserAssertions([record(1), record(2, over)], SCOPE)).toEqual({ ok: false, code: "ONTOLOGY_ASSERTIONS_INVALID" });
  });

  it("refuses a question answered twice", () => {
    expect(selectCompileUserAssertions([record(1), record(1, { answerId: id(2) })], SCOPE)).toEqual({ ok: false, code: "ONTOLOGY_ASSERTIONS_INVALID" });
  });

  it("refuses more than the cap instead of cutting the list", () => {
    const full = Array.from({ length: COMPILE_USER_ASSERTIONS_MAX }, (_, n) => record(n + 1));
    expect(select(full).assertions).toHaveLength(COMPILE_USER_ASSERTIONS_MAX);
    expect(selectCompileUserAssertions([...full, record(500)], SCOPE)).toEqual({ ok: false, code: "ONTOLOGY_ASSERTIONS_LIMIT" });
  });
});
