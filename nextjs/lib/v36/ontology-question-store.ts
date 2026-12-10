/*
  W36-11 — the ontology question record, stored.

  The contract is lib/v36/ontology-question.ts: who may ask, how the answer is attributed and what defer
  means. This module only carries a question and its answer to two tables, and keeps the one rule the tables
  have to hold themselves: a question leaves `open` exactly once. The answer is inserted after the state
  transition, and a failed insert puts the state back, so a question is never answered without its answer row
  and never takes two.

  The tables are created by supabase/migrations/20261208090000_v36_workflow_plans_and_ontology.sql (rehearsed
  in CI, not yet applied to the hosted project). Without them every function here answers
  ONTOLOGY_STORE_NOT_CONFIGURED and the routes refuse with 503.
*/

import { randomUUID } from "node:crypto";

import { readSupabaseAdminConfig, supabaseAdminRequest } from "../supabase-admin";
import {
  createOntologyQuestion, recordOntologyAnswer, stateAfterAnswer,
  type OntologyAnswer, type OntologyQuestion, type OntologyQuestionError, type OntologyQuestionState,
} from "./ontology-question";

export type OntologyStoreError =
  | "ONTOLOGY_STORE_NOT_CONFIGURED" | "ONTOLOGY_STORE_READ_FAILED" | "ONTOLOGY_STORE_WRITE_FAILED"
  | "ONTOLOGY_QUESTION_NOT_FOUND" | "ONTOLOGY_QUESTION_NOT_OPEN";

export type OntologyStoreResult<T> = { ok: true; value: T } | { ok: false; code: OntologyStoreError };

export type StoredQuestion = Readonly<{ id: string; workspaceKey: string; question: OntologyQuestion; state: OntologyQuestionState }>;
/** A listed question with the person's recorded answer, or null when nobody has answered it. */
export type ListedQuestion = StoredQuestion & Readonly<{ answer: OntologyAnswer | null }>;

const QUESTIONS = "/rest/v1/v36_ontology_questions";
const ANSWERS = "/rest/v1/v36_ontology_answers";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const QUESTIONS_STATES: readonly string[] = ["open", "answered", "deferred", "unknown", "rejected"];

const fail = <T>(code: OntologyStoreError): OntologyStoreResult<T> => ({ ok: false, code });

type Row = Record<string, unknown>;

const readRows = async (response: Response): Promise<Row[] | null> => {
  const body = await response.json().catch(() => null);
  return Array.isArray(body) ? body as Row[] : null;
};

/**
 * The question row as the contract sees it. `asked_at` and `state` come from the row, not from the body that
 * asked: a stored question that reads differently from what it recorded is not read at all.
 */
function toQuestion(row: Row): { id: string; workspaceKey: string; state: OntologyQuestionState; question: OntologyQuestion } | null {
  const id = row.id;
  const workspaceKey = row.workspace_key;
  const state = row.state;
  if (typeof id !== "string" || !UUID.test(id)) return null;
  if (typeof workspaceKey !== "string") return null;
  if (typeof state !== "string" || !QUESTIONS_STATES.includes(state)) return null;
  const built = createOntologyQuestion({
    collectionId: row.collection_id,
    basisDigest: row.basis_digest,
    question: row.question,
    askedBy: row.asked_by,
    askedByRef: row.asked_by_ref,
    askedAt: row.asked_at,
    evidenceIds: row.evidence_ids,
  });
  if (!built.ok) return null;
  return { id, workspaceKey, state: state as OntologyQuestionState, question: built.question };
}

export async function insertOntologyQuestion(input: Readonly<{
  workspaceKey: string; question: OntologyQuestion;
}>): Promise<OntologyStoreResult<StoredQuestion>> {
  const config = readSupabaseAdminConfig();
  if (!config) return fail("ONTOLOGY_STORE_NOT_CONFIGURED");
  const id = randomUUID();
  const question = input.question;
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, QUESTIONS, {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        id,
        workspace_key: input.workspaceKey,
        collection_id: question.collectionId,
        basis_digest: question.basisDigest,
        question: question.question,
        asked_by: question.askedBy,
        asked_by_ref: question.askedByRef,
        asked_at: question.askedAt,
        evidence_ids: question.evidenceIds,
        state: question.state,
      }),
    });
  } catch {
    return fail("ONTOLOGY_STORE_WRITE_FAILED");
  }
  if (!response.ok) return fail("ONTOLOGY_STORE_WRITE_FAILED");
  const rows = await readRows(response);
  if (rows === null || rows.length !== 1) return fail("ONTOLOGY_STORE_WRITE_FAILED");
  const stored = toQuestion(rows[0]!);
  return stored === null ? fail("ONTOLOGY_STORE_WRITE_FAILED") : { ok: true, value: stored };
}

export async function readOntologyQuestion(workspaceKey: string, questionId: string): Promise<OntologyStoreResult<StoredQuestion>> {
  if (!UUID.test(questionId)) return fail("ONTOLOGY_QUESTION_NOT_FOUND");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("ONTOLOGY_STORE_NOT_CONFIGURED");
  const query = new URLSearchParams({ id: `eq.${questionId}`, workspace_key: `eq.${workspaceKey}`, select: "*", limit: "1" });
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `${QUESTIONS}?${query}`);
  } catch {
    return fail("ONTOLOGY_STORE_READ_FAILED");
  }
  if (!response.ok) return fail("ONTOLOGY_STORE_READ_FAILED");
  const rows = await readRows(response);
  if (rows === null) return fail("ONTOLOGY_STORE_READ_FAILED");
  if (rows.length === 0) return fail("ONTOLOGY_QUESTION_NOT_FOUND");
  const stored = toQuestion(rows[0]!);
  return stored === null ? fail("ONTOLOGY_STORE_READ_FAILED") : { ok: true, value: stored };
}

/**
 * The answers recorded for these questions, by question id. Each row is stood up again through the contract
 * (`recordOntologyAnswer`), so a row that no longer reads as an answer is a failed read, never an answer left
 * out: a missing answer would read as "nobody answered".
 */
export async function readOntologyAnswers(workspaceKey: string, questionIds: readonly string[]): Promise<OntologyStoreResult<Map<string, OntologyAnswer>>> {
  const answers = new Map<string, OntologyAnswer>();
  if (questionIds.length === 0) return { ok: true, value: answers };
  if (!questionIds.every((id) => UUID.test(id))) return fail("ONTOLOGY_STORE_READ_FAILED");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("ONTOLOGY_STORE_NOT_CONFIGURED");
  const query = new URLSearchParams({
    workspace_key: `eq.${workspaceKey}`,
    question_id: `in.(${questionIds.join(",")})`,
    select: "id,question_id,state,text,person_id,display_name,recorded_at,defer_until,supersedes",
  });
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `${ANSWERS}?${query}`);
  } catch {
    return fail("ONTOLOGY_STORE_READ_FAILED");
  }
  if (!response.ok) return fail("ONTOLOGY_STORE_READ_FAILED");
  const rows = await readRows(response);
  if (rows === null) return fail("ONTOLOGY_STORE_READ_FAILED");
  for (const row of rows) {
    const questionId = row.question_id;
    if (typeof questionId !== "string" || !questionIds.includes(questionId) || answers.has(questionId)) return fail("ONTOLOGY_STORE_READ_FAILED");
    // The contract takes an answer only for an open question, and reads nothing else of it: the row is checked as it was when recorded.
    const built = recordOntologyAnswer({ state: "open" } as OntologyQuestion, {
      state: row.state, text: row.text, deferUntil: row.defer_until, supersedes: row.supersedes,
      attribution: { personId: row.person_id, displayName: row.display_name, recordedAt: row.recorded_at },
    });
    if (!built.ok) return fail("ONTOLOGY_STORE_READ_FAILED");
    answers.set(questionId, built.answer);
  }
  return { ok: true, value: answers };
}

/** The most questions one read returns: a screen shows a page of them, and a caller cannot ask for the table. */
export const ONTOLOGY_LIST_MAX = 100;
export const ONTOLOGY_LIST_DEFAULT = 50;

/**
 * The questions this workspace holds for one collection, newest first.
 *
 * The list is always asked for a collection, never for the workspace: a question is about a basis, and a
 * caller that could list across collections would be handed titles of Worlds it never opened. `state` and
 * `basisDigest` narrow the same table and are checked by the caller against the contract's closed sets. One
 * row that does not read as a question fails the whole read (ONTOLOGY_STORE_READ_FAILED) rather than being
 * dropped: a list that silently omits a question looks exactly like a question nobody asked. The same holds for
 * answers: each question carries its recorded answer (or null), and an answer that cannot be read fails the list.
 */
export async function listOntologyQuestions(input: Readonly<{
  workspaceKey: string; collectionId: string; state?: OntologyQuestionState; basisDigest?: string; limit?: number;
}>): Promise<OntologyStoreResult<ListedQuestion[]>> {
  const config = readSupabaseAdminConfig();
  if (!config) return fail("ONTOLOGY_STORE_NOT_CONFIGURED");
  const asked = input.limit === undefined ? ONTOLOGY_LIST_DEFAULT : input.limit;
  const limit = Math.min(Math.max(1, Math.trunc(asked)), ONTOLOGY_LIST_MAX);
  const query = new URLSearchParams({
    workspace_key: `eq.${input.workspaceKey}`,
    collection_id: `eq.${input.collectionId}`,
    select: "*",
    order: "asked_at.desc",
    limit: String(limit),
  });
  if (input.state !== undefined) query.set("state", `eq.${input.state}`);
  if (input.basisDigest !== undefined) query.set("basis_digest", `eq.${input.basisDigest}`);
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `${QUESTIONS}?${query}`);
  } catch {
    return fail("ONTOLOGY_STORE_READ_FAILED");
  }
  if (!response.ok) return fail("ONTOLOGY_STORE_READ_FAILED");
  const rows = await readRows(response);
  if (rows === null) return fail("ONTOLOGY_STORE_READ_FAILED");
  const questions: StoredQuestion[] = [];
  for (const row of rows) {
    const stored = toQuestion(row);
    if (stored === null) return fail("ONTOLOGY_STORE_READ_FAILED");
    questions.push(stored);
  }
  // The answers come with the questions, and a failed read of them fails the list: `answer: null` has to mean nobody answered.
  const answers = await readOntologyAnswers(input.workspaceKey, questions.map((question) => question.id));
  if (!answers.ok) return answers;
  return { ok: true, value: questions.map((question) => ({ ...question, answer: answers.value.get(question.id) ?? null })) };
}

/** The question row's own state, after an answer. Used to put `open` back when the answer row could not be written. */
async function setQuestionState(workspaceKey: string, questionId: string, state: OntologyQuestionState, from: OntologyQuestionState): Promise<boolean> {
  const config = readSupabaseAdminConfig();
  if (!config) return false;
  const query = new URLSearchParams({ id: `eq.${questionId}`, workspace_key: `eq.${workspaceKey}`, state: `eq.${from}`, select: "id" });
  try {
    const response = await supabaseAdminRequest(config, `${QUESTIONS}?${query}`, {
      method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ state }),
    });
    if (!response.ok) return false;
    const rows = await readRows(response);
    return rows !== null && rows.length === 1;
  } catch {
    return false;
  }
}

export type RecordedAnswer = Readonly<{ id: string; answer: OntologyAnswer; questionState: OntologyQuestionState }>;

/**
 * One answer to one open question.
 *
 * The transition is the compare-and-swap: `state=open -> the answer's state`. An answer that does not win
 * that row is ONTOLOGY_QUESTION_NOT_OPEN, so two tabs cannot both answer. The answer row is written after;
 * if that write fails the state is put back, because a question marked answered with no record of who
 * answered it is worse than the answer being refused.
 */
export async function recordStoredAnswer(input: Readonly<{
  workspaceKey: string; questionId: string; answer: OntologyAnswer;
}>): Promise<OntologyStoreResult<RecordedAnswer> | { ok: false; code: OntologyQuestionError }> {
  const config = readSupabaseAdminConfig();
  if (!config) return fail("ONTOLOGY_STORE_NOT_CONFIGURED");
  const next = stateAfterAnswer(input.answer);
  const moved = await setQuestionState(input.workspaceKey, input.questionId, next, "open");
  if (!moved) {
    const current = await readOntologyQuestion(input.workspaceKey, input.questionId);
    if (!current.ok) return current;
    return fail("ONTOLOGY_QUESTION_NOT_OPEN");
  }
  const id = randomUUID();
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, ANSWERS, {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        id,
        question_id: input.questionId,
        workspace_key: input.workspaceKey,
        state: input.answer.state,
        text: input.answer.text,
        person_id: input.answer.attribution.personId,
        display_name: input.answer.attribution.displayName,
        recorded_at: input.answer.attribution.recordedAt,
        defer_until: input.answer.deferUntil,
        supersedes: input.answer.supersedes,
      }),
    });
  } catch {
    await setQuestionState(input.workspaceKey, input.questionId, "open", next);
    return fail("ONTOLOGY_STORE_WRITE_FAILED");
  }
  if (!response.ok) {
    await setQuestionState(input.workspaceKey, input.questionId, "open", next);
    return fail("ONTOLOGY_STORE_WRITE_FAILED");
  }
  return { ok: true, value: { id, answer: input.answer, questionState: next } };
}

/** Re-exported so a route can build an answer without importing the contract module twice. */
export { recordOntologyAnswer };
export type { OntologyQuestionError };
