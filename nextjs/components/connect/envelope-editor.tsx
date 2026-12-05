"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { draftFromValues, validateEnvelope, type EnvelopeDraft, type EnvelopeField, type EnvelopeProblems } from "@/lib/connect/envelope";
import type { ConnectLocale } from "@/lib/connect/consent-locale";
import type { ConnectErrorCode } from "@/lib/connect/error-codes";
import type { EnvelopeValues } from "@/lib/connect/ui-port";
import { UI_COPY } from "./copy";
import { ErrorBox } from "./parts";
import s from "./connect.module.css";

const ORDER: readonly EnvelopeField[] = ["maxFiles", "gigabytes", "maxCredits", "maxCreditsPerPlan", "validUntil"];

/*
  The five limits of one computer. It validates before it sends (envelope.ts), shows each wrong field beside the field and
  moves focus to the first one, and shows the server's own refusal if it still refuses. It never fills a value the person did not
  see: the starting point is the limits already in force, or the server's suggestion on the sign-in screen.
*/
export function EnvelopeEditor({ values, locale, submitLabel, busyLabel, blockedReason, onSubmit, onCancel }: {
  values: EnvelopeValues;
  locale: ConnectLocale;
  submitLabel: string;
  busyLabel: string;
  /** When set, the primary button is off and this sentence, visible and described to the button, says what must be chosen first. */
  blockedReason?: string;
  onSubmit: (values: EnvelopeValues) => Promise<{ ok: true } | { ok: false; code: ConnectErrorCode }>;
  onCancel?: () => void;
}) {
  const copy = UI_COPY[locale];
  const id = useId();
  const offset = useRef(new Date().getTimezoneOffset());
  const [draft, setDraft] = useState<EnvelopeDraft>(() => draftFromValues(values, offset.current));
  const [problems, setProblems] = useState<EnvelopeProblems>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ConnectErrorCode | null>(null);
  const refs = useRef<Partial<Record<EnvelopeField, HTMLInputElement | null>>>({});

  async function submit(event: FormEvent) {
    event.preventDefault();
    setFailure(null);
    const checked = validateEnvelope(draft, { now: new Date(), timezoneOffsetMinutes: offset.current });
    if (!checked.ok) {
      setProblems(checked.problems);
      refs.current[ORDER.find((field) => checked.problems[field]) ?? "maxFiles"]?.focus();
      return;
    }
    setProblems({});
    setBusy(true);
    const result = await onSubmit(checked.values);
    setBusy(false);
    if (!result.ok) setFailure(result.code);
  }

  const field = (name: EnvelopeField, inputMode: "numeric" | "decimal" | undefined, type = "text") => {
    const problem = problems[name];
    const inputId = `${id}-${name}`;
    return (
      <div className={s.field} key={name}>
        <label htmlFor={inputId}>{copy.fields[name === "gigabytes" ? "gigabytes" : name]}</label>
        <div className={s.inputRow}>
          <input
            id={inputId}
            ref={(node) => { refs.current[name] = node; }}
            className={s.input}
            type={type}
            inputMode={inputMode}
            autoComplete="off"
            value={draft[name]}
            onChange={(event) => setDraft({ ...draft, [name]: event.target.value })}
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? `${inputId}-problem` : undefined}
          />
          {name === "gigabytes" ? <span className={s.unit}>{copy.fields.unitGb}</span> : null}
        </div>
        {problem ? <p id={`${inputId}-problem`} className={s.problem}>{copy.problems[problem]}</p> : null}
      </div>
    );
  };

  return (
    <form className={s.form} onSubmit={submit} noValidate>
      <div className={s.fields}>
        {field("maxFiles", "numeric")}
        {field("gigabytes", "decimal")}
        {field("maxCredits", "numeric")}
        {field("maxCreditsPerPlan", "numeric")}
        {field("validUntil", undefined, "date")}
      </div>
      {failure ? <ErrorBox code={failure} locale={locale} /> : null}
      {blockedReason ? <p id={`${id}-blocked`} className={s.muted}>{blockedReason}</p> : null}
      <div className={s.actions}>
        <button type="submit" className={s.button} disabled={busy || Boolean(blockedReason)} aria-describedby={blockedReason ? `${id}-blocked` : undefined}>{busy ? busyLabel : submitLabel}</button>
        {onCancel ? <button type="button" className={s.buttonQuiet} onClick={onCancel} disabled={busy}>{copy.computer.cancel}</button> : null}
      </div>
    </form>
  );
}
