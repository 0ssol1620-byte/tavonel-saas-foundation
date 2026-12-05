"use client";

import Link from "next/link";
import type { Route } from "next";
import { useCallback, useEffect, useId, useState } from "react";
import { SHARE_WITH_AGENT_LEVELS, ROUTE_POLICIES, type RoutePolicy, type ShareWithAgent } from "@/lib/connect/contracts";
import { computerStatus, usedFraction, valuesOfGrant } from "@/lib/connect/envelope";
import { consentSentence, type ConnectLocale } from "@/lib/connect/consent-locale";
import type { ConnectErrorCode } from "@/lib/connect/error-codes";
import type { ConnectUiPort, PortResult, ThisComputer } from "@/lib/connect/ui-port";
import { UI_COPY } from "./copy";
import { EnvelopeEditor } from "./envelope-editor";
import { formatBytes, formatDate, formatDateTime, formatNumber } from "./format";
import { PlansPanel } from "./plans-panel";
import { ConsentText, ErrorBox, Meter } from "./parts";
import s from "./connect.module.css";

const CONNECT_AGENT = "/connect/agent" as Route;

/** One choice of a radio group, with the fixed sentence that explains it under the label. */
function Choice({ name, value, checked, label, sentences, locale, onChange, disabled }: {
  name: string; value: string; checked: boolean; label: string; sentences: readonly string[]; locale: ConnectLocale; onChange: () => void; disabled: boolean;
}) {
  return (
    <label className={s.radio}>
      <input type="radio" name={name} value={value} checked={checked} onChange={onChange} disabled={disabled} />
      <span className={s.radioText}>
        <span className={s.radioLabel}>{label}</span>
        {sentences.map((id) => <span key={id} className={s.muted}>{consentSentence(locale, id)}</span>)}
      </span>
    </label>
  );
}

const SHARE_SENTENCE: Record<ShareWithAgent, string> = {
  aggregates: "SHARE_WITH_AGENT_CONSENT.aggregates",
  names: "SHARE_WITH_AGENT_CONSENT.names",
  redacted_content: "SHARE_WITH_AGENT_CONSENT.redacted_content",
};

const POLICY_SENTENCES: Record<RoutePolicy, readonly string[]> = {
  cloud_allowed: [],
  local_only: ["ROUTE_CONSENT.local_only.what", "ROUTE_CONSENT.local_only.aiApp", "ROUTE_CONSENT.local_only.skipped", "ROUTE_CONSENT.local_only.offer"],
};

function ComputerCard({ computer, port, locale, onChanged }: { computer: ThisComputer; port: ConnectUiPort; locale: ConnectLocale; onChanged: (next: ThisComputer) => void }) {
  const copy = UI_COPY[locale];
  const id = useId();
  const { grant } = computer;
  const status = computerStatus(grant, new Date());
  const live = status !== "disconnected";
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [failure, setFailure] = useState<ConnectErrorCode | null>(null);
  const [busy, setBusy] = useState(false);

  const apply = useCallback(async (call: Promise<PortResult<ThisComputer>>, done: string) => {
    setBusy(true);
    setFailure(null);
    setMessage(null);
    const result = await call;
    setBusy(false);
    if (result.ok) { onChanged(result.value); setMessage(done); } else setFailure(result.code);
    return result.ok;
  }, [onChanged]);

  return (
    <section className={s.card} aria-labelledby={`${id}-title`}>
      <div className={s.cardHead}>
        <h3 id={`${id}-title`} className={s.title}>{grant.deviceLabel}</h3>
        <span className={s.status} data-state={status}>{copy.computer.status[status]}</span>
      </div>
      <p className={s.muted}>
        {grant.revokedAt === null ? copy.computer.validUntil(formatDate(locale, grant.validUntil)) : copy.computer.disconnected}
        {" · "}
        {computer.bridge.lastSeenAt ? copy.computer.lastSeen(formatDateTime(locale, computer.bridge.lastSeenAt)) : copy.computer.neverSeen}
      </p>
      {status === "expired" ? <p className={s.alert} role="status">{copy.computer.expiredNote}</p> : null}

      <div className={s.meters} role="group" aria-label={copy.computer.usage}>
        <Meter label={copy.computer.files} text={copy.computer.used(formatNumber(locale, computer.used.files), formatNumber(locale, grant.maxFiles))} fraction={usedFraction(computer.used.files, grant.maxFiles)} />
        <Meter label={copy.computer.data} text={copy.computer.used(formatBytes(locale, computer.used.bytes), formatBytes(locale, grant.maxTotalBytes))} fraction={usedFraction(computer.used.bytes, grant.maxTotalBytes)} />
        <Meter label={copy.computer.credits} text={copy.computer.used(formatNumber(locale, computer.used.credits), formatNumber(locale, grant.maxCredits))} fraction={usedFraction(computer.used.credits, grant.maxCredits)} />
      </div>

      <div>
        <h4 className={s.h3}>{copy.computer.folders}</h4>
        {computer.roots.length === 0 ? <p className={s.muted}>{copy.computer.noFolders}</p> : (
          <ul className={s.list}>{computer.roots.map((root) => <li key={root.rootId} className={s.chip}>{root.alias}</li>)}</ul>
        )}
      </div>

      {live ? (
        <>
          <fieldset className={s.fieldset} disabled={busy}>
            <legend className={s.legend}>{copy.computer.assistantTitle}</legend>
            {SHARE_WITH_AGENT_LEVELS.map((level) => (
              <Choice
                key={level} name={`${id}-share`} value={level} checked={grant.shareWithAgent === level} label={copy.computer.shareLevel[level]}
                sentences={[SHARE_SENTENCE[level]]} locale={locale} disabled={busy}
                onChange={() => { void apply(port.updateGrantSettings(grant.grantId, { shareWithAgent: level }), copy.computer.saved); }}
              />
            ))}
            <p className={s.muted}>{consentSentence(locale, "SHARE_WITH_AGENT_CONSENT.change")}</p>
          </fieldset>

          <fieldset className={s.fieldset} disabled={busy}>
            <legend className={s.legend}>{copy.computer.policyTitle}</legend>
            {ROUTE_POLICIES.map((policy) => (
              <Choice
                key={policy} name={`${id}-policy`} value={policy} checked={grant.routePolicy === policy} label={copy.computer.policy[policy]}
                sentences={grant.routePolicy === policy ? POLICY_SENTENCES[policy] : []} locale={locale} disabled={busy}
                onChange={() => { void apply(port.updateGrantSettings(grant.grantId, { routePolicy: policy }), copy.computer.saved); }}
              />
            ))}
          </fieldset>

          <div id={`${id}-limits`} className={s.details}>
            {editing ? (
              <>
                <h4 className={s.h3}>{copy.computer.limits}</h4>
                <EnvelopeEditor
                  values={valuesOfGrant(grant)} locale={locale} submitLabel={copy.computer.save} busyLabel={copy.computer.saving}
                  onCancel={() => setEditing(false)}
                  onSubmit={async (values) => {
                    const result = await port.updateEnvelope(grant.grantId, values);
                    if (!result.ok) return result;
                    onChanged(result.value); setEditing(false); setMessage(copy.computer.limits + ": " + copy.computer.saved);
                    return { ok: true };
                  }}
                />
              </>
            ) : (
              <button type="button" className={s.buttonQuiet} onClick={() => setEditing(true)}>{copy.computer.changeLimits}</button>
            )}
          </div>

          <div className={s.details}>
            {confirming ? (
              <div className={s.actions} role="group" aria-label={copy.computer.disconnectConfirm}>
                <p>{consentSentence(locale, "BRIDGE_LOGIN_CONSENT.disconnect")}</p>
                <button type="button" className={s.buttonDanger} disabled={busy} onClick={() => { void apply(port.disconnect(grant.grantId), copy.computer.disconnected).then(() => setConfirming(false)); }}>{copy.computer.disconnectNow}</button>
                <button type="button" className={s.buttonQuiet} onClick={() => setConfirming(false)}>{copy.computer.cancel}</button>
              </div>
            ) : (
              <button type="button" className={s.buttonDanger} onClick={() => setConfirming(true)}>{copy.computer.disconnect}</button>
            )}
          </div>
        </>
      ) : null}

      <p role="status" className={message ? s.ok : undefined}>{message}</p>
      {failure ? <ErrorBox code={failure} locale={locale} /> : null}

      <PlansPanel port={port} computer={computer} locale={locale} />
    </section>
  );
}

/** The computers connected to this account, each with its limits, what the assistant sees, and its plans. */
export function ThisComputerPanel({ port, locale }: { port: ConnectUiPort; locale: ConnectLocale }) {
  const copy = UI_COPY[locale];
  const [state, setState] = useState<{ kind: "loading" } | { kind: "error"; code: ConnectErrorCode } | { kind: "ready"; computers: readonly ThisComputer[] }>({ kind: "loading" });

  useEffect(() => {
    let live = true;
    void port.thisComputers().then((result) => {
      if (live) setState(result.ok ? { kind: "ready", computers: result.value } : { kind: "error", code: result.code });
    });
    return () => { live = false; };
  }, [port]);

  const replace = useCallback((next: ThisComputer) => {
    setState((current) => current.kind === "ready"
      ? { kind: "ready", computers: current.computers.map((item) => (item.grant.grantId === next.grant.grantId ? next : item)) }
      : current);
  }, []);

  return (
    <section className={s.root} aria-labelledby="cn-computer-title">
      <h2 id="cn-computer-title" className={s.title}>{copy.computer.title}</h2>
      {state.kind === "loading" ? <p role="status" className={s.muted}>{copy.computer.loading}</p> : null}
      {state.kind === "error" ? <ErrorBox code={state.code} locale={locale} /> : null}
      {state.kind === "ready" && state.computers.length === 0 ? (
        <p>{copy.computer.none} <Link className={s.link} href={CONNECT_AGENT} prefetch={false}>{copy.computer.noneLink}</Link></p>
      ) : null}
      {state.kind === "ready" ? state.computers.map((computer) => (
        <ComputerCard key={computer.grant.grantId} computer={computer} port={port} locale={locale} onChanged={replace} />
      )) : null}
    </section>
  );
}
