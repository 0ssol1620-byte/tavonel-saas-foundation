import { createHash } from "node:crypto";

/*
  S56 G1 (PR1a) — which recorded ontology answers a compile may carry, in one canonical form.

  Nothing calls this yet. The Core request contract forbids unknown fields, so the answers reach a compile only
  after Core accepts `userAssertions`; this module settles the app side of that contract first.

  An assertion is what a person said about a basis, not a fact read from a document. It carries no person
  identifier. Anything this cannot stand behind refuses the whole selection: a compile that silently drops an
  answer looks exactly like a compile of a question nobody answered.
*/

export const COMPILE_USER_ASSERTIONS_MAX = 100;

export type AnsweredOntologyRecord = Readonly<{
  questionId: string;
  answerId: string;
  collectionId: string;
  basisDigest: string;
  question: string;
  askedBy: "agent" | "person";
  evidenceIds: readonly string[];
  /** The person's words. Only `answered` answers are records; deferred, unknown and rejected are not. */
  text: string;
  recordedAt: string;
  /** The answer id this one amends, if any. */
  supersedes: string | null;
}>;

export type CompileUserAssertion = Readonly<{
  questionId: string;
  basisDigest: string;
  question: string;
  askedBy: "agent" | "person";
  text: string;
  recordedAt: string;
  evidenceIds: readonly string[];
}>;

export type CompileUserAssertionsResult =
  | Readonly<{ ok: true; assertions: readonly CompileUserAssertion[]; digest: string | null }>
  | Readonly<{ ok: false; code: "ONTOLOGY_ASSERTIONS_INVALID" | "ONTOLOGY_ASSERTIONS_LIMIT" }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const OBJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

const bounded = (value: unknown, max: number) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max && !CONTROL.test(value);

const valid = (record: AnsweredOntologyRecord, collectionId: string) =>
  record.collectionId === collectionId
  && UUID.test(record.questionId)
  && UUID.test(record.answerId)
  && (record.supersedes === null || UUID.test(record.supersedes))
  && SHA256.test(record.basisDigest)
  && (record.askedBy === "agent" || record.askedBy === "person")
  && bounded(record.question, 500)
  && bounded(record.text, 1000)
  && !Number.isNaN(Date.parse(record.recordedAt))
  && record.evidenceIds.length <= 20
  && record.evidenceIds.every((id) => OBJECT_ID.test(id));

/**
 * The assertions one compile of `collectionId` carries: every answer recorded at or before `cutoff`, minus the
 * ones a later selected answer supersedes. A retry that passes the same cutoff selects the same set.
 * `digest` is null when there is nothing to carry, so a compile without answers keeps the identity it has today.
 */
export function selectCompileUserAssertions(
  records: readonly AnsweredOntologyRecord[],
  scope: Readonly<{ collectionId: string; cutoff: string }>,
): CompileUserAssertionsResult {
  const invalid = { ok: false, code: "ONTOLOGY_ASSERTIONS_INVALID" } as const;
  const cutoff = Date.parse(scope.cutoff);
  if (Number.isNaN(cutoff) || !records.every((record) => valid(record, scope.collectionId))) return invalid;
  if (new Set(records.map((record) => record.questionId)).size !== records.length) return invalid;
  if (new Set(records.map((record) => record.answerId)).size !== records.length) return invalid;

  const inTime = records.filter((record) => Date.parse(record.recordedAt) <= cutoff);
  const superseded = new Set(inTime.map((record) => record.supersedes));
  const kept = inTime.filter((record) => !superseded.has(record.answerId));
  if (kept.length > COMPILE_USER_ASSERTIONS_MAX) return { ok: false, code: "ONTOLOGY_ASSERTIONS_LIMIT" };

  // Key order here is the canonical form the digest is taken over.
  const assertions = kept
    .map((record): CompileUserAssertion => ({
      questionId: record.questionId,
      basisDigest: record.basisDigest,
      question: record.question.trim(),
      askedBy: record.askedBy,
      text: record.text,
      recordedAt: new Date(record.recordedAt).toISOString(),
      evidenceIds: [...record.evidenceIds].sort(),
    }))
    .sort((left, right) => (left.questionId < right.questionId ? -1 : 1));
  const digest = assertions.length === 0
    ? null
    : `sha256:${createHash("sha256").update(JSON.stringify(assertions)).digest("hex")}`;
  return { ok: true, assertions, digest };
}
