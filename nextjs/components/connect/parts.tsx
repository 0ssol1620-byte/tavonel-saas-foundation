import Link from "next/link";
import type { Route } from "next";
import type { ConnectErrorCode } from "@/lib/connect/error-codes";
import { consentLearnMore, consentSentence, type ConnectLocale } from "@/lib/connect/consent-locale";
import { errorText, UI_COPY } from "./copy";
import s from "./connect.module.css";

/** A failure a person can act on: the sentence, the next step, and the code folded away for support. */
export function ErrorBox({ code, locale }: { code: ConnectErrorCode; locale: ConnectLocale }) {
  const text = errorText(locale, code);
  return (
    <div className={s.alert} role="alert">
      <p>{text.message}</p>
      <p className={s.alertNext}>{text.next}</p>
      <details>
        <summary className={s.summary}>{UI_COPY[locale].technical}</summary>
        <p className={s.technical}><code className={s.code}>{code}</code></p>
      </details>
    </div>
  );
}

/** A labelled bar. `fraction` is 0..1; the text carries the numbers, so the bar is never the only way to read it. */
export function Meter({ label, text, fraction }: { label: string; text: string; fraction: number }) {
  return (
    <div className={s.meter}>
      <p className={s.meterLabel}><span>{label}</span><span>{text}</span></p>
      <div className={s.meterTrack} aria-hidden="true"><span className={s.meterFill} style={{ width: `${Math.round(fraction * 100)}%` }} /></div>
    </div>
  );
}

/** Fixed sentences by id, with the pages that say more beside the ones that have any. */
export function ConsentText({ ids, locale, label }: { ids: readonly string[]; locale: ConnectLocale; label?: string }) {
  return (
    <div className={s.sentences} role="group" aria-label={label}>
      {ids.map((id) => {
        const more = consentLearnMore(locale, id);
        return (
          <p key={id}>
            {consentSentence(locale, id)}
            {more.map((link) => (
              <span key={link.href}>{" "}<Link className={s.link} href={link.href as Route} prefetch={false}>{link.label}</Link></span>
            ))}
          </p>
        );
      })}
    </div>
  );
}

export function SampleBadge({ locale }: { locale: ConnectLocale }) {
  const copy = UI_COPY[locale].sample;
  return (
    <>
      <p className={s.sampleBadge}>{copy.badge}</p>
      <p className={s.sampleNote}>{copy.note}</p>
    </>
  );
}
