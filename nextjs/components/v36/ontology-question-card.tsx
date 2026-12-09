"use client";

import { useCallback, useEffect, useState } from "react";
import { TruthLabel } from "@/components/v36/truth-label";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";
import { ONTOLOGY_QUESTION_CONTRACT } from "@/lib/v36/world-gaps";
import s from "./ontology-question-card.module.css";

/*
  W36-11 — the ontology question card, wired to the two routes that now serve it.

  It shipped as a disabled preview because nothing recorded a question: the module's first three answers
  (who may ask, how the answer is attributed, what defer means) existed in lib/v36/ontology-question.ts and no
  route read them. Both routes exist now -- GET and POST on /api/v1/ontology/questions, POST on
  /[id]/answers -- so this card asks in the person's session and records their answer with the attribution the
  session carries.

  The card states which of three situations it is in, because they are different facts:

    no World chosen          nothing to ask about yet; the preview it always had, controls inert
    route answers 404        TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED is not "true": the screen says so and
                             stays inert rather than pretending a question can be recorded
    route answers            the open questions of this World, an ask box, and one row of controls per question

  A question is never answered by the card on the person's behalf: `answered` needs their words, `unknown` and
  `rejected` are theirs to say, and `deferred` names the day it comes back.
*/

type Question = {
  id: string;
  question: string;
  basisDigest: string;
  askedBy: "agent" | "person";
  askedAt: string;
  evidenceIds: string[];
  state: string;
};

/** What the route answers, field for field: snake_case on the wire, so the screen never guesses at an id. */
type WireQuestion = Record<string, unknown>;

/**
 * One answer row as the card reads it. A field that is not the type it must be makes the row unreadable
 * rather than renderable: an `asked_at` that is not a string would put `undefined` where a date goes, and
 * that is how the first version of this card crashed the World screen.
 */
function toQuestion(row: WireQuestion): Question | null {
  const { id, question, basis_digest: basis, asked_by: askedBy, asked_at: askedAt, state } = row;
  if (typeof id !== "string" || typeof question !== "string" || typeof basis !== "string") return null;
  if (typeof askedAt !== "string" || typeof state !== "string") return null;
  const evidence = Array.isArray(row.evidence_ids) ? row.evidence_ids.filter((value): value is string => typeof value === "string") : [];
  return { id, question, basisDigest: basis, askedBy: askedBy === "agent" ? "agent" : "person", askedAt, evidenceIds: evidence, state };
}

type Phase = "preview" | "checking" | "off" | "unreachable" | "live";

/** The person's own session, as the routes read it. Missing is not a failure here: the route answers 401. */
async function authToken(): Promise<string | null> {
  const client = getSupabaseBrowserClient();
  const { data } = client ? await client.auth.getSession() : { data: { session: null } };
  return data.session?.access_token ?? null;
}

const stateWord = (state: string): string => state.charAt(0).toUpperCase() + state.slice(1);
const askedWhen = (askedAt: string): string => (askedAt.length >= 10 ? askedAt.slice(0, 10) : askedAt || "not recorded");

function QuestionRow({ item, disabled, onAnswer }: {
  item: Question;
  disabled: boolean;
  onAnswer: (answer: { state: "answered" | "deferred" | "unknown" | "rejected"; text?: string; deferUntil?: string }) => Promise<string | null>;
}) {
  const [text, setText] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (answer: Parameters<typeof onAnswer>[0]) => {
    setBusy(true);
    setNotice(await onAnswer(answer));
    setBusy(false);
  };
  const open = item.state === "open";

  return (
    <li className={s.question} data-testid="ontology-question-row" data-state={item.state}>
      <p className={s.questionText}>{item.question}</p>
      <p className={s.meta}>
        {item.askedBy === "agent" ? "Asked by your AI" : "Asked by you"} · {askedWhen(item.askedAt)} · {stateWord(item.state)}
      </p>
      {open ? (
        <div className={s.answer}>
          <label className={s.answerLabel}>
            <span>Your answer</span>
            <textarea value={text} onChange={(event) => setText(event.target.value)} rows={2} maxLength={1000} disabled={disabled || busy} />
          </label>
          <div className={s.actions}>
            <button type="button" disabled={disabled || busy || text.trim().length === 0}
              onClick={() => void submit({ state: "answered", text })}>Save answer</button>
            <button type="button" disabled={disabled || busy}
              onClick={() => void submit({ state: "deferred", deferUntil: new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000).toISOString() })}>Defer a week</button>
            <button type="button" disabled={disabled || busy} onClick={() => void submit({ state: "unknown" })}>Unknown</button>
            <button type="button" disabled={disabled || busy} onClick={() => void submit({ state: "rejected" })}>Reject</button>
          </div>
        </div>
      ) : null}
      {notice ? <p className={s.meta} role="status">{notice}</p> : null}
    </li>
  );
}

export function OntologyQuestionCard({ collectionId, basisDigest }: { collectionId?: string | null; basisDigest?: string | null }) {
  const [phase, setPhase] = useState<Phase>("preview");
  const [questions, setQuestions] = useState<Question[]>([]);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (signal?: { cancelled: boolean }) => {
    if (!collectionId) {
      setPhase("preview");
      setQuestions([]);
      return;
    }
    const token = await authToken();
    const response = await fetch(`/api/v1/ontology/questions?collectionId=${encodeURIComponent(collectionId)}&state=open`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      cache: "no-store",
    });
    if (signal?.cancelled) return;
    if (response.status === 404) {
      setQuestions([]);
      setPhase("off");
      return;
    }
    if (!response.ok) {
      setPhase("unreachable");
      return;
    }
    const body = await response.json().catch(() => null) as { questions?: WireQuestion[] } | null;
    if (signal?.cancelled) return;
    const rows = Array.isArray(body?.questions) ? body.questions : [];
    setQuestions(rows.map(toQuestion).filter((value): value is Question => value !== null));
    setPhase("live");
  }, [collectionId]);

  useEffect(() => {
    const signal = { cancelled: false };
    setPhase((current) => (current === "preview" && collectionId ? "checking" : current));
    void load(signal).catch(() => { if (!signal.cancelled) setPhase("unreachable"); });
    return () => { signal.cancelled = true; };
  }, [load, collectionId]);

  const ask = async () => {
    if (!collectionId || !basisDigest || draft.trim().length === 0) return;
    setBusy(true);
    setNotice(null);
    try {
      const token = await authToken();
      const response = await fetch("/api/v1/ontology/questions", {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ collectionId, basisDigest, question: draft.trim() }),
      });
      setNotice(response.status === 201 ? "Question recorded. It is answered here, not by your AI."
        : response.status === 404 ? "Recording is not switched on here."
          : "That question was not recorded.");
      if (response.status === 201) {
        setDraft("");
        await load();
      }
    } catch {
      setNotice("The question did not reach the server.");
    }
    setBusy(false);
  };

  const answer = async (item: Question, value: { state: "answered" | "deferred" | "unknown" | "rejected"; text?: string; deferUntil?: string }): Promise<string | null> => {
    try {
      const token = await authToken();
      const response = await fetch(`/api/v1/ontology/questions/${item.id}/answers`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(value),
      });
      if (response.status === 201) {
        await load();
        return "Answer recorded.";
      }
      if (response.status === 409) return "That question was already answered.";
      if (response.status === 404) return "Recording is not switched on here.";
      return "That answer was not recorded.";
    } catch {
      return "The answer did not reach the server.";
    }
  };

  const inert = phase !== "live";
  return (
    <section className={s.card} aria-labelledby="ontology-question-title" data-testid="ontology-question-card">
      <h3 id="ontology-question-title">Questions about this ontology <TruthLabel state="CODE" /></h3>
      <p>{ONTOLOGY_QUESTION_CONTRACT.reason}</p>
      <p className={s.sample}>Sample shape: &ldquo;Is a Supplier the same class as a Vendor?&rdquo; Answers record who answered and when.</p>

      {phase === "preview" ? (
        <p className={s.meta} data-testid="ontology-question-preview">Open a compiled World to ask about its ontology.</p>
      ) : null}
      {phase === "off" ? (
        <p className={s.meta} data-testid="ontology-question-off">Question recording is not switched on here yet. Nothing is recorded.</p>
      ) : null}
      {phase === "unreachable" ? (
        <p className={s.meta} role="status" data-testid="ontology-question-unreachable">The questions could not be read. The World is shown; no question is answered here.</p>
      ) : null}
      {phase === "checking" ? <p className={s.meta} role="status">Reading this World&apos;s questions…</p> : null}

      {phase === "live" ? (
        <>
          <div className={s.ask}>
            <label className={s.answerLabel}>
              <span>Ask about this World&apos;s ontology</span>
              <textarea value={draft} onChange={(event) => setDraft(event.target.value)} rows={2} maxLength={500} disabled={busy} />
            </label>
            <div className={s.actions}>
              <button type="button" disabled={busy || draft.trim().length === 0} onClick={() => void ask()}>Ask</button>
            </div>
          </div>
          {questions.length === 0 ? (
            <p className={s.meta}>No open questions for this World.</p>
          ) : (
            <ul className={s.questions}>
              {questions.map((item) => (
                <QuestionRow key={item.id} item={item} disabled={busy} onAnswer={(value) => answer(item, value)} />
              ))}
            </ul>
          )}
        </>
      ) : (
        <div className={s.actions}>
          {/* The preview's two controls, as they shipped: present, disabled, recording nothing. */}
          <button type="button" disabled={inert || busy}>Accept</button>
          <button type="button" disabled={inert || busy}>Defer</button>
        </div>
      )}
      {notice ? <p className={s.meta} role="status">{notice}</p> : null}
    </section>
  );
}
