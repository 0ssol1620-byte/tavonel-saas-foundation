"use client";

import { useCallback, useEffect, useState } from "react";
import { TruthLabel } from "@/components/v36/truth-label";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";
import s from "./compile-plan-approval.module.css";

/*
  W36-11 — the person's approval of one plan, as a screen.

  `POST /api/v1/compile-plans/{digest}/approve` has always minted the receipt `request_compile` presents, and
  until now the only way to reach it was a client that had been handed the digest. That is not an approval a
  person can give: an approval is given after reading what it covers and what it costs.

  So this screen reads the plan back (`GET /api/v1/compile-plans/{digest}`: count, routes, cost interval, budget
  cap, expiry, state -- never the document list) and then asks. What it shows after the POST is the receipt,
  once: the server does not keep it, and approving again cannot mint a second one for a row that already moved.
  The screen says that rather than pretending a lost receipt can be recovered here.

  It starts nothing. The compile begins when the AI presents this receipt to `request_compile`, which is the
  step this approval is the key to.
*/

type Route = { routeId: string; provider: string; region: string };
type PlanView = {
  plan_digest: string;
  state: "preflighted" | "approved" | "requested";
  collection_id: string;
  document_count: number;
  scope_hash: string;
  policy_epoch: string;
  eligible_routes: Route[];
  cost_interval: { currency: string; minUnits: number; maxUnits: number };
  budget_cap: { currency: string; units: number };
  expires_at: string;
  created_at: string;
  approved_at: string | null;
  job_id: string | null;
  expired: boolean;
};
type Receipt = { receipt: string; expiresAt: string };

type Phase = "reading" | "ready" | "missing" | "signed-out" | "unconfigured" | "unreachable";

/** An instant as written, in UTC. Formatting in the reader's zone would render differently on the server. */
const instant = (value: string): string => (value.length >= 16 ? `${value.slice(0, 10)} ${value.slice(11, 16)} UTC` : value);
const money = (value: { currency: string; minUnits?: number; maxUnits?: number; units?: number }): string =>
  value.minUnits === undefined ? `${value.currency} ${value.units ?? 0}`
    : `${value.currency} ${value.minUnits}–${value.maxUnits ?? value.minUnits}`;
const STATE_WORDS: Record<string, string> = { preflighted: "Waiting for your approval", approved: "Approved", requested: "Compile requested" };
const stateWord = (state: string): string => STATE_WORDS[state] ?? state;

async function authToken(): Promise<string | null> {
  const client = getSupabaseBrowserClient();
  const { data } = client ? await client.auth.getSession() : { data: { session: null } };
  return data.session?.access_token ?? null;
}

export default function CompilePlanApproval({ digest }: { digest: string }) {
  const [phase, setPhase] = useState<Phase>("reading");
  const [plan, setPlan] = useState<PlanView | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const read = useCallback(async () => {
    const token = await authToken();
    if (!token) {
      setPhase("signed-out");
      return;
    }
    const response = await fetch(`/api/v1/compile-plans/${encodeURIComponent(digest)}`, {
      headers: { authorization: `Bearer ${token}` }, cache: "no-store",
    });
    if (response.status === 401) { setPhase("signed-out"); return; }
    if (response.status === 404) { setPhase("missing"); return; }
    if (response.status === 503) { setPhase("unconfigured"); return; }
    if (!response.ok) { setPhase("unreachable"); return; }
    const body = await response.json().catch(() => null) as (PlanView & { ok?: boolean }) | null;
    if (!body || body.ok !== true) { setPhase("unreachable"); return; }
    setPlan(body);
    setPhase("ready");
  }, [digest]);

  useEffect(() => { void read().catch(() => setPhase("unreachable")); }, [read]);

  const approve = async () => {
    setBusy(true);
    setRefusal(null);
    try {
      const token = await authToken();
      const response = await fetch(`/api/v1/compile-plans/${encodeURIComponent(digest)}/approve`, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      const body = await response.json().catch(() => null) as { ok?: boolean; code?: string; approval_receipt?: string; expires_at?: string } | null;
      if (response.ok && body?.approval_receipt) {
        setReceipt({ receipt: body.approval_receipt, expiresAt: body.expires_at ?? "" });
        await read();
        return;
      }
      if (response.status === 409) {
        setRefusal(body?.code === "STALE_PLAN" ? "This plan expired before it was approved. Ask your AI to prepare it again."
          : "This plan is no longer waiting for approval. If it was already approved, the receipt was shown then and is not kept here.");
        await read();
        return;
      }
      if (response.status === 503) { setRefusal("An approval cannot be signed right now."); return; }
      if (response.status === 401) { setPhase("signed-out"); return; }
      setRefusal("The approval did not complete. Nothing was approved.");
    } catch {
      setRefusal("The approval did not reach the server. Nothing was approved.");
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!receipt) return;
    try {
      await navigator.clipboard.writeText(receipt.receipt);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const approvable = plan !== null && plan.state === "preflighted" && !plan.expired;

  return (
    <section className={s.screen} data-testid="compile-plan-approval">
      <header className={s.head}>
        <h1>Approve a compile plan <TruthLabel state="CODE" /></h1>
        <p>Approving is your decision on one plan: what it covers, what it may cost, and when it expires. It starts nothing by itself.</p>
      </header>

      {phase === "reading" ? <p role="status">Reading the plan…</p> : null}
      {phase === "signed-out" ? <p role="status">Sign in to read this plan. An approval is bound to your account.</p> : null}
      {phase === "missing" ? <p role="status">This plan is not in this workspace, or plan approval is not switched on yet.</p> : null}
      {phase === "unconfigured" ? <p role="status">Approvals are not stored here yet, so there is nothing to approve.</p> : null}
      {phase === "unreachable" ? <p role="status">The plan could not be read. Nothing was approved.</p> : null}

      {plan ? (
        <>
          <dl className={s.facts}>
            <div><dt>State</dt><dd data-testid="compile-plan-state">{stateWord(plan.state)}</dd></div>
            <div><dt>Covers</dt><dd>{plan.document_count} {plan.document_count === 1 ? "document" : "documents"} in {plan.collection_id}</dd></div>
            <div><dt>Cost estimate</dt><dd data-testid="compile-plan-cost">{money(plan.cost_interval)}</dd></div>
            <div><dt>Requested cap</dt><dd>{money(plan.budget_cap)}</dd></div>
            <div><dt>Eligible routes</dt><dd>{plan.eligible_routes.map((route) => `${route.routeId} (${route.provider}, ${route.region})`).join(", ") || "none"}</dd></div>
            <div><dt>Expires</dt><dd data-testid="compile-plan-expiry">{instant(plan.expires_at)}{plan.expired ? " · expired" : ""}</dd></div>
            <div><dt>Policy epoch</dt><dd>{plan.policy_epoch}</dd></div>
            <div><dt>Plan digest</dt><dd className={s.digest} data-testid="compile-plan-digest">{plan.plan_digest}</dd></div>
          </dl>
          <p className={s.note} data-testid="compile-plan-cost-basis">
            The estimate uses the route card&apos;s declared rate and is not tied to billing. The requested cap was set by whoever
            prepared this plan; it is not an enforced billing limit.
          </p>

          {approvable ? (
            <div className={s.actions}>
              <button type="button" onClick={() => void approve()} disabled={busy}>{busy ? "Approving…" : "Approve this plan"}</button>
            </div>
          ) : (
            <p className={s.note} role="status">
              {plan.expired ? "This plan has expired. Ask your AI to prepare the plan again." : stateWord(plan.state) + (plan.state === "approved" ? ". The receipt was shown when this plan was approved; it is not kept here." : ".")}
            </p>
          )}
          {refusal ? <p className={s.refusal} role="alert">{refusal}</p> : null}

          {receipt ? (
            <div className={s.receipt} data-testid="compile-plan-receipt">
              <h2>Your approval receipt</h2>
              <p>Give this to your AI. It is the key to this one plan, and it expires {receipt.expiresAt ? instant(receipt.expiresAt) : "with the plan"}.</p>
              <textarea readOnly value={receipt.receipt} rows={4} aria-label="Approval receipt" />
              <div className={s.actions}>
                <button type="button" onClick={() => void copy()}>Copy receipt</button>
                <span className={s.note} role="status">{copied ? "Copied." : ""}</span>
              </div>
              <p className={s.note}>This receipt is not shown again: the plan has moved on, and approving it twice is not possible.</p>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
