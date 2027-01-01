"use client";

/*
  The screen a person opens from propose_worlds' approval_url. It talks only to POST /api/approvals/proposal: "describe"
  shows what would be compiled, and nothing is queued until every line is checked and Approve is clicked. The token comes
  in the URL FRAGMENT, which no server receives or logs, and is taken out of the address bar once it has been accepted.
*/

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import Logomark from "@/components/logomark";
import { recallDocumentNames, type DocumentNames } from "@/lib/document-names";
import type { WorldProposal } from "@/lib/world-proposal";
import { failureSentence } from "@/lib/workspace-failure-copy";

type View = {
  expiresAt: string;
  workspaceKey: string;
  proposal: WorldProposal;
  groups: Array<{ label: string; documentIds: string[] }>;
  evidence: { documents: number; withOcrOutput: number; withoutOcrOutput: number };
};
type Job = { world: string; jobId: string; state: string; created: boolean; documentsTotal: number };
type Phase =
  | { kind: "empty" }
  | { kind: "working" }
  | { kind: "review"; view: View }
  | { kind: "done"; jobs: Job[]; already: boolean }
  | { kind: "failed"; code: string; status: number; jobs: Job[] };

const WRAP = { overflowWrap: "anywhere" } as const;
const SENTENCES: Record<string, string> = {
  PROPOSAL_EXPIRED: "This link is older than 15 minutes. Ask your AI client for a new proposal.",
  PROPOSAL_STALE: "A source in this proposal has changed or left. Ask your AI client for a new proposal.",
  PROPOSAL_INVALID: "This link is not a proposal this workspace issued.",
  USER_MISMATCH: "This proposal was made for someone else. Only the person whose AI client made it can approve it.",
  WORKSPACE_MISMATCH: "This proposal belongs to another workspace. Switch to that workspace and open the link again.",
  POLICY_EPOCH_STALE: "Your workspace permissions changed after this proposal was made. Ask for a new one.",
  ITEMS_MISMATCH: "The sources changed after this proposal was made. Ask your AI client for a new one.",
  CONSENT_MISMATCH: "Check every line before approving.",
};
const sizeLabel = (bytes: number) => (bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const readToken = () => /(?:^#|&)token=([A-Za-z0-9_.~-]{1,8192})/.exec(window.location.hash)?.[1] ?? "";

async function post(fields: Record<string, unknown>) {
  const { getSupabaseBrowserClient } = await import("@/lib/supabase-browser");
  const session = (await getSupabaseBrowserClient()?.auth.getSession())?.data.session?.access_token;
  const response = await fetch("/api/approvals/proposal", {
    method: "POST", cache: "no-store",
    headers: { "content-type": "application/json", ...(session ? { authorization: `Bearer ${session}` } : {}) },
    body: JSON.stringify(fields),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, body };
}

export function ProposalApproval() {
  const [phase, setPhase] = useState<Phase>({ kind: "working" });
  const [token, setToken] = useState("");
  const [checked, setChecked] = useState<string[]>([]);
  // File names exist only in the browser that uploaded the file.
  const [names, setNames] = useState<DocumentNames>({});

  const fail = (status: number, code: unknown, jobs: unknown = []) =>
    setPhase({ kind: "failed", code: String(code ?? ""), status, jobs: Array.isArray(jobs) ? jobs as Job[] : [] });

  const describe = useCallback(async (value: string) => {
    setPhase({ kind: "working" });
    try {
      const { status, body } = await post({ action: "describe", token: value });
      if (body.code !== "OK") { fail(status, body.code); return; }
      window.history.replaceState(null, "", window.location.pathname);
      setPhase({ kind: "review", view: body as unknown as View });
    } catch {
      fail(503, "");
    }
  }, []);

  useEffect(() => {
    setNames(recallDocumentNames());
    const value = readToken();
    if (!value) { setPhase({ kind: "empty" }); return; }
    setToken(value);
    void describe(value);
  }, [describe]);

  const approve = async () => {
    setPhase({ kind: "working" });
    try {
      const { status, body } = await post({ action: "approve", token, consent: checked });
      if (body.code === "PROPOSAL_APPROVED" || body.code === "PROPOSAL_ALREADY_USED") {
        setPhase({ kind: "done", jobs: body.jobs as Job[], already: body.code === "PROPOSAL_ALREADY_USED" });
      } else fail(status, body.code, body.jobs);
    } catch {
      fail(503, "");
    }
  };

  const jobList = (jobs: Job[]) => (
    <ul className="auth-facts">
      {jobs.map((job) => <li key={job.jobId} style={WRAP}><b>{job.world}.</b> Job <code>{job.jobId}</code>, {job.state}, {job.documentsTotal} sources</li>)}
    </ul>
  );

  return (
    <main id="main" className="auth" tabIndex={-1}>
      <header><Link href="/" className="wordmark"><Logomark /><b>TAVONEL</b></Link></header>
      <div className="auth-body">
        <div className="auth-card" aria-busy={phase.kind === "working"}>
          <h1>{phase.kind === "done" ? (phase.already ? "Already queued." : "Approved.") : "Approve a World proposal."}</h1>

          {phase.kind === "empty" ? <p className="lead">Open the full link your AI client gave you. Nothing is compiled from this page without it.</p> : null}
          {phase.kind === "working" ? <p className="lead" role="status">Reading your sources…</p> : null}

          {phase.kind === "failed" ? (
            <>
              <p className="notice static" role="alert">
                <strong>{phase.jobs.length ? "Only part of this was queued." : "Nothing was queued."}</strong>{" "}
                {SENTENCES[phase.code] ?? failureSentence(phase.code || null, phase.status)}
              </p>
              {phase.jobs.length ? jobList(phase.jobs) : null}
              {token ? (
                <div className="auth-actions">
                  <button className="btn ghost" type="button" onClick={() => void describe(token)}>Try again</button>
                </div>
              ) : null}
            </>
          ) : null}

          {phase.kind === "review" ? (
            <>
              <p className="lead">Your AI client proposes these Worlds from sources already in your workspace. Nothing has been compiled.</p>
              <ul className="auth-facts">
                {phase.view.groups.map((group) => {
                  const cluster = phase.view.proposal.clusters.find((item) => item.label === group.label);
                  return (
                    <li key={group.label} style={WRAP}>
                      <b>{group.label}</b>: {group.documentIds.length} sources, {sizeLabel(cluster?.totalBytes ?? 0)}
                      <ul>{group.documentIds.map((id) => <li key={id} style={WRAP}>{names[id] ? `${names[id]} (name remembered on this device)` : id}</li>)}</ul>
                    </li>
                  );
                })}
                <li><b>Workspace.</b> <span style={WRAP}>{phase.view.workspaceKey}</span></li>
                <li><b>What approving does.</b> Queues one compile per World above. It does not activate anything.</li>
                <li><b>Estimate (advisory, from metadata).</b> {phase.view.proposal.costRange.lowPages} to {phase.view.proposal.costRange.highPages} pages,{" "}
                  {phase.view.proposal.costRange.lowCredits} to {phase.view.proposal.costRange.highCredits} credits.</li>
                <li><b>Read so far.</b> {phase.view.evidence.withOcrOutput} of {phase.view.evidence.documents} sources have OCR output.</li>
                <li><b>Questions to try afterwards.</b>
                  <ul>{phase.view.proposal.starterQuestions.map((question) => <li key={question} style={WRAP}>{question}</li>)}</ul>
                </li>
                <li><b>Link valid until.</b> {phase.view.expiresAt}</li>
              </ul>
              <fieldset className="auth-facts">
                <legend>Check each line to approve</legend>
                {phase.view.proposal.consentChecklist.map((item) => (
                  <label key={item.id} style={{ display: "block" }}>
                    <input
                      type="checkbox" checked={checked.includes(item.id)}
                      onChange={(event) => setChecked((current) => event.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id))}
                    />{" "}{item.text}
                  </label>
                ))}
              </fieldset>
              <div className="auth-actions">
                <button className="btn" type="button" disabled={!phase.view.proposal.consentChecklist.every((item) => checked.includes(item.id))} onClick={() => void approve()}>
                  Approve and compile
                </button>
              </div>
            </>
          ) : null}

          {phase.kind === "done" ? (
            <>
              <p className="lead" role="status">{phase.already ? "These compiles already exist, so nothing new was queued." : "The compiles are queued."} Your AI client can follow each job by its id.</p>
              {jobList(phase.jobs)}
              <div className="auth-actions"><Link className="btn" href="/workspace">Open the workspace</Link></div>
            </>
          ) : null}
        </div>
        <p className="fine auth-legal"><Link href="/privacy">Privacy notice</Link> · <Link href="/security">Security</Link></p>
      </div>
    </main>
  );
}
