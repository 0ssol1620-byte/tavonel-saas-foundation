"use client";

import Link from "next/link";
import type { Route } from "next";
import { useEffect, useMemo, useState } from "react";
import type { IngestPlan } from "@/lib/connect/contracts";
import {
  approvalBlockers, buildApprovalRequest, EMPTY_APPROVAL_DRAFT, planFitsAsWhole, quoteExpired, requiredConsentKeys,
  type ApprovalDraft, type ConsentKey,
} from "@/lib/connect/approval";
import { consentSentence, consentTextVersionFor, type ConnectLocale } from "@/lib/connect/consent-locale";
import type { ConnectErrorCode } from "@/lib/connect/error-codes";
import type { PlanQuote } from "@/lib/connect/plan-quote";
import type { ConnectUiPort, PlanDetail, ThisComputer } from "@/lib/connect/ui-port";
import { UI_COPY } from "./copy";
import { formatBytes, formatDateTime, formatNumber, formatUsdCents } from "./format";
import { ConsentText, ErrorBox, Meter } from "./parts";
import s from "./connect.module.css";

/** The only upgrade address a quote may carry (lib/connect/plan-quote.ts UPGRADE_PATHS); a test keeps the two equal. */
const UPGRADE_HREF = "/billing";

const ROUTE_SENTENCES: Record<ConsentKey, readonly string[]> = {
  cloud_native: ["ROUTE_CONSENT.cloud_native.what", "ROUTE_CONSENT.cloud_native.when"],
  cloud_ocr: ["ROUTE_CONSENT.cloud_ocr.what", "ROUTE_CONSENT.cloud_ocr.when"],
  local_only_items: ["ROUTE_CONSENT.local_native.what", "ROUTE_CONSENT.local_native.later"],
};
const ROUTE_HEADING: Record<ConsentKey, string> = {
  cloud_native: "ROUTE_CONSENT.cloud_native.heading",
  cloud_ocr: "ROUTE_CONSENT.cloud_ocr.heading",
  local_only_items: "ROUTE_CONSENT.local_native.heading",
};
const CLOUD_SENTENCES = [
  "ROUTE_CONSENT.cloud.stored", "ROUTE_CONSENT.cloud.search", "ROUTE_CONSENT.cloud.region", "ROUTE_CONSENT.cloud.kept",
  "ROUTE_CONSENT.cloud.protected", "ROUTE_CONSENT.cloud.delete", "ROUTE_CONSENT.cloud.training", "ROUTE_CONSENT.cloud.providers",
];
const APPROVE_SENTENCES = ["ROUTE_CONSENT.approve.sends", "ROUTE_CONSENT.approve.stays", "ROUTE_CONSENT.approve.limits", "ROUTE_CONSENT.approve.stop", "ROUTE_CONSENT.approve.person"];

function Routes({ quote, locale }: { quote: PlanQuote; locale: ConnectLocale }) {
  const copy = UI_COPY[locale].plan;
  const n = (value: number) => formatNumber(locale, value);
  return (
    <ul className={s.routes}>
      {(["cloud_native", "cloud_ocr"] as const).map((key) => {
        const route = quote.routes[key];
        if (route.items === 0) return null;
        const pages = route.pages.measured + route.pages.declared + route.pages.unknown;
        return (
          <li key={key} className={s.route}>
            <p className={s.routeHead}><span>{copy[key]}</span><span>{copy.itemsCount(n(route.items))}, {formatBytes(locale, route.bytes)}</span></p>
            <p className={s.muted}>{copy.pages(n(pages))} · {copy.creditsRange(n(route.credits.estimate), n(route.credits.max))} · {copy.usdMax(formatUsdCents(locale, route.usdCents.max))}</p>
          </li>
        );
      })}
      {quote.routes.local_native.items > 0 ? (
        <li className={s.route}>
          <p className={s.routeHead}><span>{copy.local_native}</span><span>{copy.itemsCount(n(quote.routes.local_native.items))}, {formatBytes(locale, quote.routes.local_native.bytes)}</span></p>
          <p className={s.muted}>{copy.noCost}</p>
        </li>
      ) : null}
      {quote.routes.skipped.items > 0 ? (
        <li className={s.route}>
          <p className={s.routeHead}><span>{copy.skipped}</span><span>{copy.itemsCount(n(quote.routes.skipped.items))}</span></p>
          <p className={s.muted}>
            {Object.entries(quote.routes.skipped.byReason).map(([reason, count]) => `${copy.skipReason[reason as keyof typeof copy.skipReason] ?? reason}: ${n(count ?? 0)}`).join(" · ")}
          </p>
        </li>
      ) : null}
      {quote.routes.needsDecision > 0 ? (
        <li className={s.route}><p className={s.routeHead}><span>{copy.needsDecision}</span><span>{copy.itemsCount(n(quote.routes.needsDecision))}</span></p></li>
      ) : null}
    </ul>
  );
}

/** One plan in full: where each file goes, what it costs, what the account covers, the agreements, and the approval. */
export function PlanView({ port, planId, computer, locale, onChanged }: { port: ConnectUiPort; planId: string; computer: ThisComputer; locale: ConnectLocale; onChanged?: (plan: IngestPlan) => void }) {
  const copy = UI_COPY[locale].plan;
  const [detail, setDetail] = useState<PlanDetail | null>(null);
  const [failure, setFailure] = useState<ConnectErrorCode | null>(null);
  const [draft, setDraft] = useState<ApprovalDraft>(EMPTY_APPROVAL_DRAFT);
  const [busy, setBusy] = useState<"requote" | "approve" | null>(null);
  const [now, setNow] = useState(() => new Date());
  const names = computer.grant.shareWithAgent !== "aggregates";

  useEffect(() => {
    let live = true;
    void port.getPlan(planId).then((result) => {
      if (!live) return;
      if (result.ok) { setDetail(result.value); setFailure(null); } else setFailure(result.code);
    });
    return () => { live = false; };
  }, [port, planId]);

  // The quote's clock is the only thing that moves on this screen; it is checked every few seconds so an expired quote stops being approvable.
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(timer);
  }, []);

  const blockers = useMemo(() => (detail ? approvalBlockers(detail, draft, now) : []), [detail, draft, now]);
  const quote = detail?.quote ?? null;
  const textVersion = consentTextVersionFor(locale);
  const routeLabel = (route: string) => consentSentence(locale, ROUTE_HEADING[route as ConsentKey] ?? ROUTE_HEADING.cloud_native);

  if (!detail) return failure ? <ErrorBox code={failure} locale={locale} /> : <p role="status" className={s.muted}>{UI_COPY[locale].computer.loading}</p>;

  const accept = (next: PlanDetail) => { setDetail(next); onChanged?.(next.plan); };
  const required = quote ? requiredConsentKeys(quote) : [];

  async function requote() {
    setBusy("requote");
    setFailure(null);
    const result = await port.requote(planId, { textVersion, cloud_native: draft.ticked.cloud_native, cloud_ocr: draft.ticked.cloud_ocr, local_only_items: draft.ticked.local_only_items });
    setBusy(null);
    if (result.ok) accept(result.value); else setFailure(result.code);
  }

  async function approve() {
    if (!detail) return;
    const built = buildApprovalRequest(detail, draft, new Date(), textVersion);
    if (!built.ok) return;
    setBusy("approve");
    setFailure(null);
    const result = await port.approvePlan(built.request);
    setBusy(null);
    if (result.ok) { accept(result.value); return; }
    setFailure(result.code);
    if (result.code === "QUOTE_STALE" || result.code === "PROPOSAL_PREVIEW_CHANGED") {
      const fresh = await port.getPlan(planId);
      if (fresh.ok) setDetail(fresh.value);
    }
  }

  return (
    <div className={s.form}>
      {detail.plan.state === "approved" ? <p className={s.ok} role="status">{copy.approved}</p> : null}
      {quote ? (
        <>
          <h4 className={s.h3}>{copy.routes}</h4>
          <Routes quote={quote} locale={locale} />
          <p className={s.muted}>{consentSentence(locale, "QUOTE_CONSENT.advisory")} {consentSentence(locale, "QUOTE_CONSENT.noContent")}</p>

          <h4 className={s.h3}>{copy.allowance}</h4>
          <Meter
            label={copy.pagesLeft(formatNumber(locale, quote.allowance.pagesLeft))}
            text={planFitsAsWhole(quote) ? copy.allFits : ""}
            fraction={planFitsAsWhole(quote) ? 1 : quote.fit.coveredNow.pages / Math.max(1, quote.fit.coveredNow.pages + quote.fit.needsMore.pages)}
          />
          {quote.fit.needsMore.items > 0 ? (
            <div className={s.split}>
              <div className={s.panel}><p className={s.panelTitle}>{copy.coveredNow}</p><p>{copy.covered(formatNumber(locale, quote.fit.coveredNow.items), formatNumber(locale, quote.fit.coveredNow.pages), formatNumber(locale, quote.fit.coveredNow.credits))}</p></div>
              <div className={s.panel}><p className={s.panelTitle}>{copy.needsMore}</p><p>{copy.more(formatNumber(locale, quote.fit.needsMore.items), formatNumber(locale, quote.fit.needsMore.pages), formatNumber(locale, quote.fit.needsMore.credits))}</p></div>
            </div>
          ) : null}
          {quote.fit.limitedBy ? <p className={s.muted}>{copy.limitedBy[quote.fit.limitedBy]}</p> : null}
          <ul className={s.sentences}>
            {quote.options.map((option) => {
              switch (option.kind) {
                case "top_up": return <li key="top_up">{copy.optionTopUp}</li>;
                case "upgrade": return option.url === UPGRADE_HREF ? <li key="upgrade"><Link className={s.link} href={UPGRADE_HREF as Route} prefetch={false}>{copy.optionUpgrade}</Link></li> : null;
                case "raise_limits": return <li key="raise">{copy.optionRaise}</li>;
                case "skip": return <li key="skip">{copy.optionSkip(formatNumber(locale, option.heldItems))}</li>;
                default: return null;
              }
            })}
          </ul>

          <p className={s.muted}>
            {quoteExpired(quote, now) ? copy.quoteExpired : copy.quoteExpires(formatDateTime(locale, quote.expiresAt))}{" "}
            <button type="button" className={s.buttonQuiet} onClick={() => { void requote(); }} disabled={busy !== null || detail.plan.state !== "proposed"}>
              {busy === "requote" ? copy.requoting : copy.requote}
            </button>
          </p>
        </>
      ) : null}

      {quote && detail.plan.state === "proposed" ? (
        <>
          <fieldset className={s.fieldset}>
            <legend className={s.legend}>{copy.consentsTitle}</legend>
            {required.map((key) => (
              <div key={key} className={s.consentBlock}>
                <h5 className={s.h3}>{consentSentence(locale, ROUTE_HEADING[key])}</h5>
                <ConsentText ids={ROUTE_SENTENCES[key]} locale={locale} />
                {key === "local_only_items" && quote.routes.skipped.items > 0 ? <ConsentText ids={["ROUTE_CONSENT.local_only.skipped"]} locale={locale} /> : null}
                {key !== "local_only_items" ? (
                  <details className={s.details}>
                    <summary className={s.summary}>{copy.readMore}</summary>
                    <ConsentText ids={CLOUD_SENTENCES} locale={locale} />
                  </details>
                ) : null}
                <label className={s.check}>
                  <input type="checkbox" checked={draft.ticked[key]} onChange={(event) => setDraft({ ...draft, ticked: { ...draft.ticked, [key]: event.target.checked } })} />
                  <span>{copy.consentCheck(routeLabel(key))}</span>
                </label>
              </div>
            ))}
          </fieldset>

          {!planFitsAsWhole(quote) && quote.fit.coveredNow.items > 0 ? (
            <fieldset className={s.fieldset}>
              <legend className={s.legend}>{copy.scopeTitle}</legend>
              <label className={s.radio}>
                <input type="radio" name="scope" checked={draft.scope === "covered_now"} onChange={() => setDraft({ ...draft, scope: "covered_now" })} />
                <span className={s.radioText}><span className={s.radioLabel}>{copy.scopeCovered(formatNumber(locale, quote.fit.coveredNow.items))}</span></span>
              </label>
            </fieldset>
          ) : null}

          <ConsentText ids={APPROVE_SENTENCES} locale={locale} />
          <div className={s.actions}>
            <button type="button" className={s.button} disabled={blockers.length > 0 || busy !== null} aria-describedby="cn-blockers" onClick={() => { void approve(); }}>
              {busy === "approve" ? copy.approving : copy.approve}
            </button>
          </div>
          <ul id="cn-blockers" className={s.sentences} aria-live="polite">
            {blockers.map((blocker, index) => (
              <li key={`${blocker.kind}-${index}`} className={s.muted}>
                {copy.blocker(blocker, routeLabel)}
                {blocker.kind === "requote_needed" ? <> <button type="button" className={s.buttonQuiet} onClick={() => { void requote(); }} disabled={busy !== null}>{copy.requote}</button></> : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {failure ? <ErrorBox code={failure} locale={locale} /> : null}

      <h4 className={s.h3}>{copy.itemsTitle}</h4>
      <ul className={s.itemList}>
        {detail.items.map((item) => (
          <li key={item.itemId} className={s.item}>
            {/* A file name is hostile data: it is only ever text, here, and only when the person lets the assistant see names. */}
            <span dir="auto">{names && item.displayName ? item.displayName : item.quoteName}</span>
            <span className={s.muted}>
              {item.route === "skipped" && item.skipReason ? copy.skipReason[item.skipReason] : item.route === "needs_decision" ? copy.needsDecision : copy[item.route]} · {formatBytes(locale, item.bytes)}
            </span>
          </li>
        ))}
      </ul>
      {detail.itemsTotal > detail.items.length ? <p className={s.muted}>{copy.itemsMore(formatNumber(locale, detail.items.length), formatNumber(locale, detail.itemsTotal))}</p> : null}
      {!names ? <p className={s.muted}>{copy.neutralNamesNote}</p> : null}
    </div>
  );
}
