"use client";

import { useState, type ReactNode } from "react";
import { ANSWER_LIMIT, SOURCE_LIMIT, checkCitations, type CheckResult, type Claim, type ClaimStatus } from "@/lib/citation-match";
import { SAMPLE_ANSWER, SAMPLE_SOURCE } from "@/lib/citation-sample";
import s from "./citation-checker.module.css";

const LABEL: Record<ClaimStatus, string> = { exact: "Exact", partial: "Partial", missing: "Not found" };

/** The answer as typed, with each checked sentence marked and numbered. */
function marked(answer: string, claims: readonly Claim[]): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  claims.forEach((claim, index) => {
    if (claim.start > at) out.push(answer.slice(at, claim.start));
    out.push(
      <mark key={claim.start} className={s[claim.status]}>
        {answer.slice(claim.start, claim.end)}
        <sup className={s.index}>{index + 1}<span className={s.srOnly}> {LABEL[claim.status]}</span></sup>
      </mark>,
    );
    at = claim.end;
  });
  out.push(answer.slice(at));
  return out;
}

function Results({ answer, result }: { answer: string; result: CheckResult }) {
  const { claims, counts } = result;
  if (claims.length === 0) return <p className={s.empty}>Nothing to check. Paste a source on the left and an answer with sentences, figures or quotes on the right.</p>;
  const found = counts.exact + counts.partial;
  return (
    <>
      <div className={s.summary}>
        <p className={s.ratio}>{found} of {claims.length} claims matched</p>
        <ul className={s.counts}>
          {(["exact", "partial", "missing"] as const).map((status) => (
            <li key={status} className={s.count}><span className={`${s.dot} ${s[status]}`} aria-hidden="true" />{counts[status]} {LABEL[status].toLowerCase()}</li>
          ))}
        </ul>
      </div>
      <p className={s.answer}>{marked(answer, claims)}</p>
      <ol className={s.claims}>
        {claims.map((claim) => (
          <li key={claim.start} className={s.claim}>
            <p className={s.claimHead}><span className={`${s.badge} ${s[claim.status]}`}>{LABEL[claim.status]}</span> {claim.text}</p>
            <ul className={s.reasons}>
              {claim.reasons.map((reason, index) => <li key={index}>{reason}</li>)}
            </ul>
            {claim.evidence ? <blockquote className={s.evidence}><span className={s.evidenceLabel}>Closest source passage</span>{claim.evidence}</blockquote> : null}
          </li>
        ))}
      </ol>
    </>
  );
}

export default function CitationChecker() {
  const [source, setSource] = useState("");
  const [answer, setAnswer] = useState("");
  const [checked, setChecked] = useState<{ answer: string; result: CheckResult } | null>(null);
  const [sample, setSample] = useState(false);

  /* A result belongs to the text it was made from: any edit clears it. */
  const edit = (set: (value: string) => void) => (value: string) => {
    set(value);
    setChecked(null);
    setSample(false);
  };

  const box = (id: string, label: string, value: string, set: (value: string) => void, limit: number, placeholder: string) => (
    <div className={s.pane}>
      <label className={s.label} htmlFor={id}>{label}</label>
      <textarea
        id={id}
        className={s.input}
        value={value}
        maxLength={limit}
        placeholder={placeholder}
        onChange={(event) => edit(set)(event.target.value)}
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        data-gramm="false"
      />
      <p className={s.length}>{value.length.toLocaleString("en-US")} / {limit.toLocaleString("en-US")} characters</p>
    </div>
  );

  return (
    <div className={s.tool} data-clarity-mask="true">
      <p className={s.privacy}>Runs locally in your browser. Your text never leaves your device.</p>
      <div className={s.panes}>
        {box("citation-source", "Source document text", source, setSource, SOURCE_LIMIT, "Paste the text your AI was given: a report, contract, paper or transcript.")}
        {box("citation-answer", "AI answer to check", answer, setAnswer, ANSWER_LIMIT, "Paste the answer with its quotes, numbers and claims.")}
      </div>
      <div className={s.actions}>
        <button type="button" className={s.primary} disabled={!source.trim() || !answer.trim()} onClick={() => setChecked({ answer, result: checkCitations(source, answer) })}>
          Check citations
        </button>
        <button type="button" className={s.secondary} onClick={() => { setSource(SAMPLE_SOURCE); setAnswer(SAMPLE_ANSWER); setChecked(null); setSample(true); }}>
          Load sample
        </button>
        <button type="button" className={s.secondary} disabled={!source && !answer} onClick={() => { setSource(""); setAnswer(""); setChecked(null); setSample(false); }}>
          Clear
        </button>
      </div>
      {sample ? <p className={s.sampleNote}>Sample text: the company and its figures are made up.</p> : null}
      <p className={s.srOnly} role="status">
        {checked ? `${checked.result.counts.exact} exact, ${checked.result.counts.partial} partial, ${checked.result.counts.missing} not found` : ""}
      </p>
      {checked ? (
        <section className={s.results} aria-label="Results">
          <Results answer={checked.answer} result={checked.result} />
        </section>
      ) : null}
    </div>
  );
}
