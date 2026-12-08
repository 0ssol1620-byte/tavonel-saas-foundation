/*
  W36-07 / W36-11 (the leftover PR #294 named) — the ontology question and answer record, as a contract.

  components/v36/ontology-question-card.tsx shipped with a DESIGN label and disabled controls because, as the
  PR body says, "no server contract for recording ontology questions exists in this repository": nothing said
  who may ask, how the person who answers is attributed, or what defer means. This module answers those three
  questions in the one form that can be decided without a table — the shape of a question, the shape of an
  answer, and the transitions allowed between them — so a route can be written against it instead of inventing
  its own. It reads no store and writes nothing.

  The blueprint's rule that makes this worth a module rather than a column: an answer is an attributed
  assertion (actor, time, scope, evidence), not a value that overwrites a fact. Unknown is recorded as unknown
  and never filled in later by a guess, and a later answer does not edit an earlier one — it supersedes it, so
  both stay readable.

  Two routes now serve it (app/api/v1/ontology/questions and its /[id]/answers sibling), dark behind their
  flag; ONTOLOGY_QUESTION_API.wired says so. The card reads its own constant and moves with this flag, and a
  test holds the two together, so the label cannot outlive the gap it describes.
*/

export const ONTOLOGY_QUESTION_SCHEMA_VERSION = "tavonel-ontology-question-v1";

/** Who may ask. An agent asks through one of the person's grants; the person asks in their own session. */
export const ONTOLOGY_ASKERS = ["agent", "person"] as const;
export type OntologyAsker = (typeof ONTOLOGY_ASKERS)[number];

/** What the person did with a question. `unknown` and `rejected` are different answers, not synonyms. */
export const ONTOLOGY_ANSWER_CHOICES = ["answered", "deferred", "unknown", "rejected"] as const;
export type OntologyAnswerChoice = (typeof ONTOLOGY_ANSWER_CHOICES)[number];

export const ONTOLOGY_QUESTION_STATES = ["open", "answered", "deferred", "unknown", "rejected"] as const;
export type OntologyQuestionState = (typeof ONTOLOGY_QUESTION_STATES)[number];

export type OntologyQuestionError =
  | "QUESTION_INVALID" | "BASIS_INVALID" | "EVIDENCE_LIMIT" | "ASKER_INVALID"
  | "ANSWER_INVALID" | "ATTRIBUTION_REQUIRED" | "TRANSITION_INVALID";

export type OntologyRefusal = Readonly<{ ok: false; code: OntologyQuestionError }>;
const refuse = (code: OntologyQuestionError): OntologyRefusal => ({ ok: false, code });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const COLLECTION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const OBJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const GRANT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_QUESTION = 500;
const MAX_ANSWER = 1000;
const MAX_EVIDENCE = 20;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const boundedText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim().length >= 1 && value.length <= max && !CONTROL.test(value);
const instant = (value: unknown): value is string => typeof value === "string" && !CONTROL.test(value) && !Number.isNaN(Date.parse(value));

/* ---------------------------------------------------------------------------------------------------------
   A question.
---------------------------------------------------------------------------------------------------------- */

export type OntologyQuestion = Readonly<{
  schemaVersion: typeof ONTOLOGY_QUESTION_SCHEMA_VERSION;
  collectionId: string;
  /** The candidate or ontology the question is about; a question with no basis is not recordable. */
  basisDigest: string;
  question: string;
  askedBy: OntologyAsker;
  /** The grant the agent asked through; null when the person asked. Never a user id in either case. */
  askedByRef: string | null;
  askedAt: string;
  evidenceIds: readonly string[];
  state: OntologyQuestionState;
}>;

export type OntologyQuestionInput = Readonly<{
  collectionId: string;
  basisDigest: string;
  question: string;
  askedBy: OntologyAsker;
  askedByRef: string | null;
  askedAt: string;
  evidenceIds?: readonly string[];
}>;

export function createOntologyQuestion(value: unknown): { ok: true; question: OntologyQuestion } | OntologyRefusal {
  if (!isRecord(value)) return refuse("QUESTION_INVALID");
  const keys = Object.keys(value);
  if (keys.some((key) => !["collectionId", "basisDigest", "question", "askedBy", "askedByRef", "askedAt", "evidenceIds"].includes(key))) {
    return refuse("QUESTION_INVALID");
  }
  const text = value.question;
  const collectionId = value.collectionId;
  const basisDigest = value.basisDigest;
  const askedAt = value.askedAt;
  const askedBy = value.askedBy;
  if (!boundedText(text, MAX_QUESTION)) return refuse("QUESTION_INVALID");
  if (typeof collectionId !== "string" || !COLLECTION.test(collectionId)) return refuse("QUESTION_INVALID");
  if (typeof basisDigest !== "string" || !DIGEST.test(basisDigest)) return refuse("BASIS_INVALID");
  if (!instant(askedAt)) return refuse("QUESTION_INVALID");
  if (!(ONTOLOGY_ASKERS as readonly unknown[]).includes(askedBy)) return refuse("ASKER_INVALID");
  // An agent's question carries the grant it asked through; a person's carries nothing, because the session
  // is the attribution. A user id in this field would be the caller naming who it is on the person's behalf.
  const rawRef = value.askedByRef ?? null;
  if (askedBy === "agent") {
    if (typeof rawRef !== "string" || !GRANT.test(rawRef)) return refuse("ASKER_INVALID");
  } else if (rawRef !== null) return refuse("ASKER_INVALID");
  const askedByRef: string | null = askedBy === "agent" ? rawRef as string : null;

  const evidence = value.evidenceIds ?? [];
  if (!Array.isArray(evidence) || evidence.length > MAX_EVIDENCE) return refuse("EVIDENCE_LIMIT");
  if (!evidence.every((id) => typeof id === "string" && OBJECT_ID.test(id))) return refuse("EVIDENCE_LIMIT");

  return {
    ok: true,
    question: {
      schemaVersion: ONTOLOGY_QUESTION_SCHEMA_VERSION,
      collectionId,
      basisDigest,
      question: text.trim(),
      askedBy: askedBy as OntologyAsker,
      askedByRef,
      askedAt,
      evidenceIds: (evidence as string[]).slice(),
      state: "open",
    },
  };
}

/* ---------------------------------------------------------------------------------------------------------
   An answer.
---------------------------------------------------------------------------------------------------------- */

/** Made from the authenticated principal by the route, never from a request body. */
export type OntologyAttribution = Readonly<{ personId: string; displayName: string | null; recordedAt: string }>;

export type OntologyAnswer = Readonly<{
  schemaVersion: typeof ONTOLOGY_QUESTION_SCHEMA_VERSION;
  state: OntologyAnswerChoice;
  /** The person's own words for `answered`; null for every other choice. */
  text: string | null;
  attribution: OntologyAttribution;
  /** `deferred` only: when the question comes back. */
  deferUntil: string | null;
  /** The earlier answer this one amends, if any. The earlier record is kept, not rewritten. */
  supersedes: string | null;
}>;

export type OntologyAnswerInput = Readonly<{
  state: OntologyAnswerChoice;
  text?: string | null;
  deferUntil?: string | null;
  supersedes?: string | null;
  attribution: OntologyAttribution;
}>;

const ANSWER_KEYS = ["state", "text", "deferUntil", "supersedes", "attribution"] as const;
const ATTRIBUTION_KEYS = ["personId", "displayName", "recordedAt"] as const;

/**
 * Records one answer to one open question.
 *
 * `answered` needs the person's words. `unknown` and `rejected` carry no text: an unknown that later grows an
 * explanation would be a different answer wearing the first one's timestamp. `deferred` needs a time, and that
 * time must be after the moment it was recorded. A question already answered is not answered again — an
 * amendment is a new answer naming the one it supersedes.
 */
export function recordOntologyAnswer(
  question: OntologyQuestion,
  value: unknown,
): { ok: true; answer: OntologyAnswer } | OntologyRefusal {
  if (!isRecord(value)) return refuse("ANSWER_INVALID");
  if (Object.keys(value).some((key) => !(ANSWER_KEYS as readonly string[]).includes(key))) return refuse("ANSWER_INVALID");
  if (!(ONTOLOGY_ANSWER_CHOICES as readonly unknown[]).includes(value.state)) return refuse("ANSWER_INVALID");
  // A question that is no longer open takes no answer; an amendment is a new answer with `supersedes`.
  if (question.state !== "open") return refuse("TRANSITION_INVALID");

  const attribution = value.attribution;
  if (!isRecord(attribution)) return refuse("ATTRIBUTION_REQUIRED");
  if (Object.keys(attribution).some((key) => !(ATTRIBUTION_KEYS as readonly string[]).includes(key))) return refuse("ATTRIBUTION_REQUIRED");
  const personId = attribution.personId;
  const recordedAt = attribution.recordedAt;
  if (typeof personId !== "string" || !UUID.test(personId)) return refuse("ATTRIBUTION_REQUIRED");
  if (!instant(recordedAt)) return refuse("ATTRIBUTION_REQUIRED");
  let displayName: string | null = null;
  if (attribution.displayName !== undefined && attribution.displayName !== null) {
    if (!boundedText(attribution.displayName, 120)) return refuse("ATTRIBUTION_REQUIRED");
    displayName = attribution.displayName;
  }

  const state = value.state as OntologyAnswerChoice;
  let supersedes: string | null = null;
  if (value.supersedes !== undefined && value.supersedes !== null) {
    if (typeof value.supersedes !== "string" || !UUID.test(value.supersedes)) return refuse("ANSWER_INVALID");
    supersedes = value.supersedes;
  }
  const text = value.text ?? null;
  const deferUntil = value.deferUntil ?? null;

  let answerText: string | null = null;
  let until: string | null = null;
  if (state === "answered") {
    if (typeof text !== "string" || !boundedText(text, MAX_ANSWER)) return refuse("ANSWER_INVALID");
    if (deferUntil !== null) return refuse("ANSWER_INVALID");
    answerText = text;
  } else if (state === "deferred") {
    if (text !== null) return refuse("ANSWER_INVALID");
    if (!instant(deferUntil) || Date.parse(deferUntil) <= Date.parse(recordedAt)) return refuse("ANSWER_INVALID");
    until = deferUntil;
  } else {
    // unknown and rejected: no words, no time, and no amendment dressed as one of them.
    if (text !== null || deferUntil !== null) return refuse("ANSWER_INVALID");
  }

  return {
    ok: true,
    answer: {
      schemaVersion: ONTOLOGY_QUESTION_SCHEMA_VERSION,
      state,
      text: answerText,
      attribution: { personId, displayName, recordedAt },
      deferUntil: until,
      supersedes,
    },
  };
}

/** The state the question reads as after this answer. Unknown and rejected stay distinct. */
export function stateAfterAnswer(answer: OntologyAnswer): OntologyQuestionState {
  return answer.state;
}

/* ---------------------------------------------------------------------------------------------------------
   What the product may say, and what it must not.

   `wired` is true because a route serves this module: app/api/v1/ontology/questions and its /[id]/answers
   sibling. The card in components/v36 reads its own constant in lib/v36/world-gaps.ts; the suite beside this
   file holds the two together, so the label is a statement about this flag and not a claim that ages in place.
---------------------------------------------------------------------------------------------------------- */

export const ONTOLOGY_QUESTION_API = {
  wired: true,
  route: "/api/v1/ontology/questions",
  reason: "A person's session records a question and its attributed answer. The route is dark until TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED is exactly \"true\" and the schema draft is applied.",
} as const;

/** A question the person answered with care, as one line: who, when, and what. Never "the system decided". */
export function describeAttributedAnswer(answer: OntologyAnswer): string {
  const who = answer.attribution.displayName ?? "You";
  const when = answer.attribution.recordedAt.slice(0, 10);
  const what = answer.state === "answered" ? `answered: ${answer.text ?? ""}`
    : answer.state === "deferred" ? `deferred until ${answer.deferUntil ?? ""}`
      : answer.state === "unknown" ? "chose unknown"
        : "rejected the question";
  return `${who}, ${when} — ${what}`;
}
