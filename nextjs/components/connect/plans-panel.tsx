"use client";

import { useEffect, useState } from "react";
import type { IngestPlan } from "@/lib/connect/contracts";
import type { ConnectLocale } from "@/lib/connect/consent-locale";
import type { ConnectErrorCode } from "@/lib/connect/error-codes";
import type { ConnectUiPort, ThisComputer } from "@/lib/connect/ui-port";
import { UI_COPY } from "./copy";
import { formatBytes, formatNumber } from "./format";
import { ErrorBox } from "./parts";
import { PlanView } from "./plan-view";
import s from "./connect.module.css";

/** The plans one computer has asked for. Opening one shows the full plan (plan-view.tsx); nothing is approved from the list. */
export function PlansPanel({ port, computer, locale }: { port: ConnectUiPort; computer: ThisComputer; locale: ConnectLocale }) {
  const copy = UI_COPY[locale].plans;
  const grantId = computer.grant.grantId;
  const [plans, setPlans] = useState<readonly IngestPlan[] | null>(null);
  const [failure, setFailure] = useState<ConnectErrorCode | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void port.listPlans(grantId).then((result) => {
      if (!live) return;
      if (result.ok) setPlans(result.value); else setFailure(result.code);
    });
    return () => { live = false; };
  }, [port, grantId, computer.grant.authorizationRevision]);

  return (
    <div className={s.details}>
      <h4 className={s.h3}>{copy.title}</h4>
      {failure ? <ErrorBox code={failure} locale={locale} /> : null}
      {plans && plans.length === 0 ? <p className={s.muted}>{copy.none}</p> : null}
      <ul className={s.routes}>
        {(plans ?? []).map((plan) => (
          <li key={plan.planId} className={s.route}>
            <p className={s.routeHead}>
              <span>{copy.itemsLine(formatNumber(locale, plan.counts.items), formatBytes(locale, plan.counts.bytes))}</span>
              <span className={s.status}>{copy.state[plan.state]}</span>
            </p>
            <div className={s.actions}>
              <button type="button" className={s.buttonQuiet} aria-expanded={open === plan.planId} aria-controls={`plan-${plan.planId}`} onClick={() => setOpen(open === plan.planId ? null : plan.planId)}>
                {open === plan.planId ? copy.close : copy.review}
              </button>
            </div>
            {open === plan.planId ? (
              <div id={`plan-${plan.planId}`}>
                <PlanView port={port} planId={plan.planId} computer={computer} locale={locale} onChanged={(next) => setPlans((current) => (current ?? []).map((item) => (item.planId === next.planId ? next : item)))} />
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
