import { describe, expect, it } from "vitest";
import { ONTOLOGY_QUESTION_API, createOntologyQuestion, describeAttributedAnswer, recordOntologyAnswer, stateAfterAnswer } from "@/lib/v36/ontology-question";
import { ONTOLOGY_QUESTION_CONTRACT } from "@/lib/v36/world-gaps";

/*
  The record PR #294 left open: who may ask, how the person who answers is attributed, and what defer means.
  Every case below is a pure call over its arguments; nothing here reads a store, because nothing serves this yet.
*/

const DIGEST = `sha256:${"a".repeat(64)}`;
const PERSON = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const EARLIER_ANSWER = "9b9b9b9b-9b9b-4b9b-8b9b-9b9b9b9b9b9b";
const ASKED_AT = "2026-12-08T00:00:00.000Z";
const ANSWERED_AT = "2026-12-08T01:00:00.000Z";
const ATTRIBUTION = { personId: PERSON, displayName: "The owner", recordedAt: ANSWERED_AT };

const INPUT = {
  collectionId: "collection-cccc",
  basisDigest: DIGEST,
  question: "Is a Supplier the same class as a Vendor?",
  askedBy: "agent" as const,
  askedByRef: "grant-1",
  askedAt: ASKED_AT,
  evidenceIds: ["ev-1"],
};

function questionOf(value: unknown = INPUT) {
  const created = createOntologyQuestion(value);
  if (!created.ok) throw new Error(`the fixture question was refused: ${created.code}`);
  return created.question;
}

describe("a question names its asker and its basis", () => {
  it("records an agent's question with the grant it asked through", () => {
    const question = questionOf();
    expect(question).toMatchObject({ state: "open", askedBy: "agent", askedByRef: "grant-1", question: "Is a Supplier the same class as a Vendor?" });
    expect(question.evidenceIds).toEqual(["ev-1"]);
  });

  it("records a person's question with no grant and refuses one that names it", () => {
    expect(createOntologyQuestion({ ...INPUT, askedBy: "person", askedByRef: null }).ok).toBe(true);
    expect(createOntologyQuestion({ ...INPUT, askedBy: "person" })).toMatchObject({ ok: false, code: "ASKER_INVALID" });
    expect(createOntologyQuestion({ ...INPUT, askedBy: "agent", askedByRef: null })).toMatchObject({ ok: false, code: "ASKER_INVALID" });
  });

  it("refuses a caller that names the person asking", () => {
    expect(createOntologyQuestion({ ...INPUT, userId: PERSON })).toMatchObject({ ok: false, code: "QUESTION_INVALID" });
    expect(createOntologyQuestion({ ...INPUT, actor: "someone" })).toMatchObject({ ok: false, code: "QUESTION_INVALID" });
  });

  it("refuses a question with no basis, no words or too much evidence", () => {
    expect(createOntologyQuestion({ ...INPUT, basisDigest: "sha256:short" })).toMatchObject({ ok: false, code: "BASIS_INVALID" });
    expect(createOntologyQuestion({ ...INPUT, question: "   " })).toMatchObject({ ok: false, code: "QUESTION_INVALID" });
    expect(createOntologyQuestion({ ...INPUT, question: "x".repeat(501) })).toMatchObject({ ok: false, code: "QUESTION_INVALID" });
    expect(createOntologyQuestion({ ...INPUT, evidenceIds: Array.from({ length: 21 }, (_, index) => `ev-${index}`) }))
      .toMatchObject({ ok: false, code: "EVIDENCE_LIMIT" });
  });
});

describe("an answer is attributed and never overwrites", () => {
  it("keeps who answered, when, and what they said", () => {
    const record = recordOntologyAnswer(questionOf(), { state: "answered", text: "Yes, one class.", attribution: ATTRIBUTION });
    if (!record.ok) throw new Error(`the fixture answer was refused: ${record.code}`);
    expect(record.answer.state).toBe("answered");
    expect(record.answer.text).toBe("Yes, one class.");
    expect(record.answer.attribution).toEqual(ATTRIBUTION);
    expect(record.answer.supersedes).toBeNull();
    expect(stateAfterAnswer(record.answer)).toBe("answered");
  });

  it("keeps unknown and rejected apart, and gives neither the person's words", () => {
    for (const state of ["unknown", "rejected"] as const) {
      const record = recordOntologyAnswer(questionOf(), { state, attribution: ATTRIBUTION });
      expect(record.ok).toBe(true);
      expect(recordOntologyAnswer(questionOf(), { state, text: "explained later", attribution: ATTRIBUTION }))
        .toMatchObject({ ok: false, code: "ANSWER_INVALID" });
    }
  });

  it("defers to a time after the answer was recorded", () => {
    const later = recordOntologyAnswer(questionOf(), { state: "deferred", deferUntil: "2026-12-15T00:00:00.000Z", attribution: ATTRIBUTION });
    if (!later.ok) throw new Error("a deferral was refused");
    expect(later.answer.deferUntil).toBe("2026-12-15T00:00:00.000Z");
    expect(later.answer.text).toBeNull();
    const past = recordOntologyAnswer(questionOf(), { state: "deferred", deferUntil: "2026-12-01T00:00:00.000Z", attribution: ATTRIBUTION });
    expect(past).toMatchObject({ ok: false, code: "ANSWER_INVALID" });
  });

  it("needs the person's words to answer and a name for the earlier answer to amend", () => {
    expect(recordOntologyAnswer(questionOf(), { state: "answered", attribution: ATTRIBUTION }))
      .toMatchObject({ ok: false, code: "ANSWER_INVALID" });
    const amended = recordOntologyAnswer(questionOf(), { state: "answered", text: "They differ.", supersedes: EARLIER_ANSWER, attribution: ATTRIBUTION });
    if (!amended.ok) throw new Error("an amendment was refused");
    expect(amended.answer.supersedes).toBe(EARLIER_ANSWER);
    expect(recordOntologyAnswer(questionOf(), { state: "answered", text: "They differ.", supersedes: "not-an-id", attribution: ATTRIBUTION }))
      .toMatchObject({ ok: false, code: "ANSWER_INVALID" });
  });

  it("takes no second answer to the same question", () => {
    const answered = { ...questionOf(), state: "answered" as const };
    expect(recordOntologyAnswer(answered, { state: "answered", text: "again", attribution: ATTRIBUTION }))
      .toMatchObject({ ok: false, code: "TRANSITION_INVALID" });
  });

  it("refuses an answer with no attribution, or one that names its own actor", () => {
    expect(recordOntologyAnswer(questionOf(), { state: "answered", text: "Yes." })).toMatchObject({ ok: false, code: "ATTRIBUTION_REQUIRED" });
    expect(recordOntologyAnswer(questionOf(), { state: "answered", text: "Yes.", attribution: { ...ATTRIBUTION, personId: "someone" } }))
      .toMatchObject({ ok: false, code: "ATTRIBUTION_REQUIRED" });
    expect(recordOntologyAnswer(questionOf(), { state: "answered", text: "Yes.", attribution: { ...ATTRIBUTION, actor: "someone" } }))
      .toMatchObject({ ok: false, code: "ATTRIBUTION_REQUIRED" });
    expect(recordOntologyAnswer(questionOf(), { state: "answered", text: "Yes.", attribution: ATTRIBUTION, actor: "someone" }))
      .toMatchObject({ ok: false, code: "ANSWER_INVALID" });
  });
});

describe("what the card may say", () => {
  it("stays a design preview while no route serves this record", () => {
    expect(ONTOLOGY_QUESTION_API.wired).toBe(true);
    expect(ONTOLOGY_QUESTION_API.route).toBe("/api/v1/ontology/questions");
    expect(ONTOLOGY_QUESTION_CONTRACT.available).toBe(ONTOLOGY_QUESTION_API.wired);
  });

  it("names the person and the day, never the system", () => {
    const record = recordOntologyAnswer(questionOf(), { state: "answered", text: "Yes, one class.", attribution: ATTRIBUTION });
    if (!record.ok) throw new Error("the fixture answer was refused");
    const line = describeAttributedAnswer(record.answer);
    expect(line).toContain("The owner");
    expect(line).toContain("2026-12-08");
    expect(line).toContain("Yes, one class.");
  });
});
