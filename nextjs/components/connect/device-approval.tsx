"use client";

import Link from "next/link";
import type { Route } from "next";
import { useId, useState, type FormEvent } from "react";
import { DEFAULT_ROUTE_POLICY, DEFAULT_SHARE_WITH_AGENT, ROUTE_POLICIES, SHARE_WITH_AGENT_LEVELS, type RoutePolicy, type ShareWithAgent } from "@/lib/connect/contracts";
import { consentSentence, consentTextVersionFor, type ConnectLocale } from "@/lib/connect/consent-locale";
import type { ConnectErrorCode } from "@/lib/connect/error-codes";
import type { ConnectUiPort, DeviceRequest } from "@/lib/connect/ui-port";
import { UI_COPY } from "./copy";
import { EnvelopeEditor } from "./envelope-editor";
import { formatDateTime } from "./format";
import { ConsentText, ErrorBox } from "./parts";
import s from "./connect.module.css";

const WORKSPACE = "/workspace" as Route;
/** The shape of a code the person types: letters, digits and hyphens. A paste with anything else is refused before it is sent. */
const CODE_SHAPE = /^[A-Za-z0-9-]{4,24}$/;

const SHARE_SENTENCE: Record<ShareWithAgent, string> = {
  aggregates: "SHARE_WITH_AGENT_CONSENT.aggregates",
  names: "SHARE_WITH_AGENT_CONSENT.names",
  redacted_content: "SHARE_WITH_AGENT_CONSENT.redacted_content",
};

type Stage =
  | { kind: "enter" }
  | { kind: "decide"; request: DeviceRequest }
  | { kind: "done"; allowed: boolean };

/*
  The page a person lands on after the bridge shows a code. It shows the computer's name as the computer gave it (never as a
  fact), the sentences of BRIDGE_LOGIN_CONSENT, and the limits to set. "Allow" and "Do not allow" are two separate buttons; neither
  is the default and nothing is pre-approved. The assistant and the bridge cannot reach this page: it needs the signed-in session.
*/
export function DeviceApproval({ port, locale, initialCode = "" }: { port: ConnectUiPort; locale: ConnectLocale; initialCode?: string }) {
  const copy = UI_COPY[locale].device;
  const id = useId();
  const [code, setCode] = useState(initialCode);
  const [problem, setProblem] = useState(false);
  const [stage, setStage] = useState<Stage>({ kind: "enter" });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ConnectErrorCode | null>(null);
  const [share, setShare] = useState<ShareWithAgent>(DEFAULT_SHARE_WITH_AGENT);
  const [policy, setPolicy] = useState<RoutePolicy>(DEFAULT_ROUTE_POLICY);

  async function check(event: FormEvent) {
    event.preventDefault();
    setFailure(null);
    const trimmed = code.trim();
    if (!CODE_SHAPE.test(trimmed)) { setProblem(true); return; }
    setProblem(false);
    setBusy(true);
    const result = await port.lookupDevice(trimmed);
    setBusy(false);
    if (result.ok) setStage({ kind: "decide", request: result.value }); else setFailure(result.code);
  }

  async function decide(request: DeviceRequest, decision: Parameters<ConnectUiPort["decideDevice"]>[1]) {
    setBusy(true);
    setFailure(null);
    const result = await port.decideDevice(request.userCode, decision);
    setBusy(false);
    if (result.ok) { setStage({ kind: "done", allowed: true }); return { ok: true as const }; }
    if (result.code === "DEVICE_LOGIN_DENIED") { setStage({ kind: "done", allowed: false }); return { ok: true as const }; }
    setFailure(result.code);
    return result;
  }

  if (stage.kind === "done") {
    return (
      <section className={s.root} aria-labelledby={`${id}-title`}>
        <h2 id={`${id}-title`} className={s.title}>{copy.title}</h2>
        <p className={stage.allowed ? s.ok : s.alert} role="status">{stage.allowed ? copy.allowed : copy.denied}</p>
        <Link className={s.link} href={WORKSPACE} prefetch={false}>{copy.backToWorkspace}</Link>
      </section>
    );
  }

  if (stage.kind === "decide") {
    const request = stage.request;
    return (
      <section className={s.root} aria-labelledby={`${id}-title`}>
        <h2 id={`${id}-title`} className={s.title}>{copy.title}</h2>
        <div className={s.card}>
          <p><strong>{consentSentence(locale, "BRIDGE_LOGIN_CONSENT.device", request.deviceLabel)}</strong></p>
          <p className={s.muted}>{copy.unverified}</p>
          <p className={s.muted}>{copy.expiresNote} {formatDateTime(locale, request.expiresAt)}</p>
          <ConsentText ids={["BRIDGE_LOGIN_CONSENT.canDo", "BRIDGE_LOGIN_CONSENT.cannotDo", "BRIDGE_LOGIN_CONSENT.agentSees", "BRIDGE_LOGIN_CONSENT.limits", "BRIDGE_LOGIN_CONSENT.disconnect"]} locale={locale} />
        </div>

        <fieldset className={s.fieldset} disabled={busy}>
          <legend className={s.legend}>{UI_COPY[locale].computer.assistantTitle}</legend>
          {SHARE_WITH_AGENT_LEVELS.map((level) => (
            <label key={level} className={s.radio}>
              <input type="radio" name={`${id}-share`} checked={share === level} onChange={() => setShare(level)} />
              <span className={s.radioText}>
                <span className={s.radioLabel}>{UI_COPY[locale].computer.shareLevel[level]}</span>
                <span className={s.muted}>{consentSentence(locale, SHARE_SENTENCE[level])}</span>
              </span>
            </label>
          ))}
        </fieldset>

        <fieldset className={s.fieldset} disabled={busy}>
          <legend className={s.legend}>{UI_COPY[locale].computer.policyTitle}</legend>
          {ROUTE_POLICIES.map((value) => (
            <label key={value} className={s.radio}>
              <input type="radio" name={`${id}-policy`} checked={policy === value} onChange={() => setPolicy(value)} />
              <span className={s.radioText}><span className={s.radioLabel}>{UI_COPY[locale].computer.policy[value]}</span></span>
            </label>
          ))}
        </fieldset>

        <h3 className={s.h3}>{copy.chooseTitle}</h3>
        <EnvelopeEditor
          values={request.suggested} locale={locale} submitLabel={copy.allow} busyLabel={copy.working}
          onSubmit={(envelope) => decide(request, { decision: "approve", envelope, shareWithAgent: share, routePolicy: policy, textVersion: consentTextVersionFor(locale) })}
        />
        <div className={s.actions}>
          <button type="button" className={s.buttonQuiet} disabled={busy} onClick={() => { void decide(request, { decision: "deny" }); }}>{copy.deny}</button>
        </div>
        {failure ? <ErrorBox code={failure} locale={locale} /> : null}
      </section>
    );
  }

  return (
    <section className={s.root} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className={s.title}>{copy.title}</h2>
      <p>{copy.lead}</p>
      <form className={s.form} onSubmit={check} noValidate>
        <div className={s.field}>
          <label htmlFor={`${id}-code`}>{copy.codeLabel}</label>
          <input
            id={`${id}-code`} className={s.input} value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false}
            aria-invalid={problem ? true : undefined} aria-describedby={`${id}-help`}
          />
          <p id={`${id}-help`} className={problem ? s.problem : s.muted}>{problem ? copy.codeShape : copy.codeHelp}</p>
        </div>
        <div className={s.actions}><button type="submit" className={s.button} disabled={busy}>{busy ? copy.checking : copy.check}</button></div>
      </form>
      {failure ? <ErrorBox code={failure} locale={locale} /> : null}
    </section>
  );
}
