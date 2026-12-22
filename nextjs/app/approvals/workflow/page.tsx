"use client";

/**
 * The trusted approval screen of the Workflow Control MCP (W35-03b). The ONLY place a person approves a setup request an AI client
 * prepared: the MCP has no tool that approves, and this page talks only to /api/approvals/workflow (POST, same origin).
 *
 * It shows exactly what is being approved -- the purpose, the source count and ids, the one scope this grants, the price quote
 * and its digest, the cost cap the person sets -- and acts only on a click. The plan id arrives in the URL FRAGMENT (never the
 * query: a fragment is not sent to any server or logged by one) and is removed from the address bar as soon as it is read, or is
 * pasted. The session is a Supabase bearer this page holds in memory; nothing is written to storage, and the approval receipt is
 * shown once, in the page, never in a URL.
 */

import "@/app/product-polish.css";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import Logomark from "@/components/logomark";
import { recallDocumentNames, type DocumentNames } from "@/lib/document-names";
import { WORKFLOW_APPROVAL_PATH } from "@/lib/workflow-mcp-paths";
import { failureSentence } from "@/lib/workspace-failure-copy";

type View = {
  planDigest: string; mode: string; purpose: string; sourceCount: number; documentIds: string[]; planExpiresAt: string;
  quote: { id: string; digest: string; units: number; perDocument: number }; costCap: { min: number; max: number; suggested: number };
  ttlSecondsOptions: number[]; policyEpoch: number; workspaceKey: string; csrf: string; scopes: string[];
  sources: Array<{ id: string; handle: string; origin: "upload" | "connector"; provider: string | null; mimeType: string; bytes: number; addedAt: string | null }>;
  sourceSummary: { count: number; totalBytes: number; uploads: number; connectors: number };
  quoteDigestShort: string;
};
type Issued = { approvalReceiptId: string; quoteId: string; quoteDigest: string; planDigest: string; expiresAt: string; costCapUnits: number };
type Phase =
  | { kind: "idle" }
  | { kind: "working" }
  | { kind: "review"; view: View }
  | { kind: "issued"; issued: Issued }
  | { kind: "denied" }
  | { kind: "revoked"; used: boolean }
  | { kind: "failed"; code: string; status: number };

const WRAP = { overflowWrap: "anywhere" } as const;
const TTL_LABEL: Record<number, string> = { 300: "5 minutes", 900: "15 minutes", 3600: "1 hour" };
const ROOT_TTL_LABEL: Record<number, string> = { 900: "15 minutes", 3600: "1 hour", 14400: "4 hours" };
type RootGrant = { rootGrantId: string; expiresAt: string };
const PROVIDER_LABEL: Record<string, string> = { google_drive: "Google Drive", dropbox: "Dropbox", microsoft_graph: "Microsoft 365" };
const sizeLabel = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

async function sessionToken() {
  const { getSupabaseBrowserClient } = await import("@/lib/supabase-browser");
  const client = getSupabaseBrowserClient();
  if (!client) return null;
  const { data } = await client.auth.getSession();
  return data.session?.access_token ?? null;
}

async function post(action: string, fields: Record<string, unknown>) {
  const token = await sessionToken();
  const response = await fetch(WORKFLOW_APPROVAL_PATH, {
    method: "POST", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ action, ...fields }),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, body };
}

export default function WorkflowApprovalPage() {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [planId, setPlanId] = useState("");
  const [cap, setCap] = useState(0);
  const [ttl, setTtl] = useState(900);
  const [receipt, setReceipt] = useState("");
  const [rootTtl, setRootTtl] = useState(3600);
  const [rootGrant, setRootGrant] = useState<RootGrant | null>(null);
  const [rootFailure, setRootFailure] = useState<{ code: string; status: number } | null>(null);
  // File names exist only in the browser that uploaded the file; the id they are looked up by comes from the server's view of the plan, never from the address.
  const [names, setNames] = useState<DocumentNames>({});
  useEffect(() => { setNames(recallDocumentNames()); }, []);

  const review = useCallback(async (id: string) => {
    setPhase({ kind: "working" });
    try {
      const { status, body } = await post("describe", { planId: id.trim() });
      if (body.code !== "OK" || !body.view) { setPhase({ kind: "failed", code: String(body.code ?? ""), status }); return; }
      const view = body.view as View;
      setCap(view.costCap.suggested);
      setPhase({ kind: "review", view });
    } catch {
      setPhase({ kind: "failed", code: "", status: 503 });
    }
  }, []);

  // The plan id comes in the fragment: read it once, take it out of the address bar, never keep it in a URL.
  useEffect(() => {
    const match = /(?:^#|&)plan=([A-Za-z0-9_.-]{1,4096})/.exec(window.location.hash);
    if (!match) return;
    window.history.replaceState(null, "", window.location.pathname);
    setPlanId(match[1]!);
    void review(match[1]!);
  }, [review]);

  const decide = async (kind: "approve" | "deny", view: View) => {
    setPhase({ kind: "working" });
    try {
      const { status, body } = kind === "approve"
        ? await post("approve", { planId, costCapUnits: cap, ttlSeconds: ttl, csrf: view.csrf })
        : await post("deny", { planId, csrf: view.csrf });
      if (kind === "approve" && body.code === "APPROVAL_ISSUED") setPhase({ kind: "issued", issued: body as unknown as Issued });
      else if (kind === "deny" && body.code === "APPROVAL_DENIED") setPhase({ kind: "denied" });
      else setPhase({ kind: "failed", code: String(body.code ?? ""), status });
    } catch {
      setPhase({ kind: "failed", code: "", status: 503 });
    }
  };

  const revoke = async () => {
    setPhase({ kind: "working" });
    try {
      const first = await post("session", {});
      if (first.body.code !== "OK") { setPhase({ kind: "failed", code: String(first.body.code ?? ""), status: first.status }); return; }
      const { status, body } = await post("revoke", { receiptId: receipt.trim(), csrf: first.body.csrf });
      if (body.code === "APPROVAL_REVOKED" || body.code === "APPROVAL_ALREADY_USED") setPhase({ kind: "revoked", used: body.code === "APPROVAL_ALREADY_USED" });
      else setPhase({ kind: "failed", code: String(body.code ?? ""), status });
    } catch {
      setPhase({ kind: "failed", code: "", status: 503 });
    }
  };

  // Allow an AI client to scan this workspace's sources: one POST for a token, one for the grant. The grant is shown once and not stored.
  const allowRoot = async () => {
    setPhase({ kind: "working" });
    setRootGrant(null);
    setRootFailure(null);
    try {
      const first = await post("session", {});
      if (first.body.code !== "OK") { setRootFailure({ code: String(first.body.code ?? ""), status: first.status }); return; }
      const { status, body } = await post("grant_root", { kind: "library", ttlSeconds: rootTtl, csrf: first.body.csrf });
      if (body.code === "ROOT_GRANTED") setRootGrant({ rootGrantId: String(body.rootGrantId), expiresAt: String(body.expiresAt) });
      else setRootFailure({ code: String(body.code ?? ""), status });
    } catch {
      setRootFailure({ code: "", status: 503 });
    } finally {
      setPhase((current) => (current.kind === "working" ? { kind: "idle" } : current));
    }
  };

  const busy = phase.kind === "working";
  return (
    <main id="main" className="auth" tabIndex={-1}>
      <header><Link href="/" className="wordmark"><Logomark /><b>TAVONEL</b></Link></header>
      <div className="auth-body">
        <div className="auth-card" aria-busy={busy}>
          <h1>{phase.kind === "issued" ? "Approved." : phase.kind === "denied" ? "Denied." : "Approve a setup request."}</h1>

          {phase.kind === "failed" ? (
            <p className="notice static" role="alert"><strong>Nothing was approved.</strong> {failureSentence(phase.code || null, phase.status)}</p>
          ) : null}

          {phase.kind === "idle" || phase.kind === "failed" || phase.kind === "working" ? (
            <>
              <p className="lead">Paste the plan id your AI client gave you, or open the link it showed. Nothing is approved until you click Approve.</p>
              <label className="auth-facts">Plan id
                <input type="text" autoComplete="off" spellCheck={false} value={planId} disabled={busy} onChange={(event) => setPlanId(event.target.value)} />
              </label>
              <div className="auth-actions">
                <button className="btn" type="button" disabled={busy || planId.trim() === ""} onClick={() => void review(planId)}>Review the request</button>
              </div>
            </>
          ) : null}

          {phase.kind === "review" ? (
            <>
              <p className="lead">Your AI client asks to build a compiled knowledge setup from the sources below. Review exactly what you would approve.</p>
              <ul className="auth-facts">
                <li><b>Purpose.</b> <span style={WRAP}>{phase.view.purpose}</span></li>
                <li><b>Mode.</b> {phase.view.mode}</li>
                <li><b>Sources.</b> {phase.view.sourceSummary.count} in workspace <span style={WRAP}>{phase.view.workspaceKey}</span>
                  ({phase.view.sourceSummary.uploads} uploaded, {phase.view.sourceSummary.connectors} from a connected app, {sizeLabel(phase.view.sourceSummary.totalBytes)} in all):
                  <ul>{phase.view.sources.map((source) => (
                    <li key={source.id} style={WRAP}>
                      <b>{names[source.id] ?? source.handle}</b>{names[source.id] ? " (name remembered on this device)" : ""}
                      {" "}- {source.origin === "connector" ? `from ${PROVIDER_LABEL[source.provider ?? ""] ?? "a connected app"}` : "uploaded"}, {source.mimeType}, {sizeLabel(source.bytes)}
                      {source.addedAt ? `, added ${source.addedAt.slice(0, 10)}` : ""}. <span className="fine">id {source.id}</span>
                    </li>
                  ))}</ul>
                </li>
                <li><b>What this allows.</b> One compile of exactly these sources ({phase.view.scopes.join(", ")}). It does not activate anything, change billing or touch other sources.</li>
                <li><b>Price quote.</b> {phase.view.quote.units} units ({phase.view.quote.perDocument} per source). Quote <span style={WRAP}>{phase.view.quote.id}</span>, digest <span style={WRAP}>{phase.view.quoteDigestShort}</span> <span className="fine" style={WRAP}>(full {phase.view.quote.digest})</span>.</li>
                <li><b>Plan digest.</b> <span style={WRAP}>{phase.view.planDigest}</span></li>
                <li><b>Plan valid until.</b> {phase.view.planExpiresAt}</li>
              </ul>
              <label className="auth-facts">Cost cap, in units ({phase.view.costCap.min} to {phase.view.costCap.max}). Work stops before it passes this.
                <input type="number" inputMode="numeric" min={phase.view.costCap.min} max={phase.view.costCap.max} step={1} value={cap} onChange={(event) => setCap(Number(event.target.value))} />
              </label>
              <label className="auth-facts">This approval can be used for
                <select value={ttl} onChange={(event) => setTtl(Number(event.target.value))}>
                  {phase.view.ttlSecondsOptions.map((seconds) => <option key={seconds} value={seconds}>{TTL_LABEL[seconds] ?? `${seconds} s`}</option>)}
                </select>
              </label>
              <p className="fine">The approval is used once, for these sources, at this price and cap, and stops working if your workspace permissions change.</p>
              <div className="auth-actions">
                <button className="btn" type="button" disabled={busy} onClick={() => void decide("approve", phase.view)}>Approve</button>
                <button className="btn ghost" type="button" disabled={busy} onClick={() => void decide("deny", phase.view)}>Deny</button>
              </div>
            </>
          ) : null}

          {phase.kind === "issued" ? (
            <>
              <p className="lead">Give your AI client these two values. The receipt is shown once; it is not stored where you can read it again.</p>
              <ul className="auth-facts">
                <li><b>Approval receipt id.</b> <code style={WRAP}>{phase.issued.approvalReceiptId}</code></li>
                <li><b>Quote id.</b> <code style={WRAP}>{phase.issued.quoteId}</code></li>
                <li><b>Cost cap.</b> {phase.issued.costCapUnits} units</li>
                <li><b>Usable until.</b> {phase.issued.expiresAt}</li>
              </ul>
              <p className="fine">To take it back before it is used, paste the receipt id below.</p>
            </>
          ) : null}

          {phase.kind === "denied" ? <p className="lead" role="status">Nothing was approved. Your AI client was not told anything.</p> : null}
          {phase.kind === "revoked" ? (
            <p className="lead" role="status">{phase.used ? "That approval was already used. Cancel the job from your AI client or the workspace." : "That approval can no longer be used."}</p>
          ) : null}

          <details>
            <summary>Let your AI client look at your sources</summary>
            <p className="fine">
              This gives your AI client a root grant. With it, it can list the sources you can read in this workspace (their ids, types, sizes and whether they are ready) and ask TAVONEL to
              suggest a document type for each. TAVONEL reads their text for that and nothing is applied or changed. It does not compile, approve or spend anything: every compile still needs your approval above.
              The grant works only for you, in this workspace, and stops working when it expires or when your workspace permissions change.
            </p>
            <label className="auth-facts">This grant can be used for
              <select value={rootTtl} disabled={busy} onChange={(event) => setRootTtl(Number(event.target.value))}>
                {Object.entries(ROOT_TTL_LABEL).map(([seconds, label]) => <option key={seconds} value={seconds}>{label}</option>)}
              </select>
            </label>
            <div className="auth-actions">
              <button className="btn ghost" type="button" disabled={busy} onClick={() => void allowRoot()}>Allow</button>
            </div>
            {rootFailure ? <p className="notice static" role="alert"><strong>Nothing was allowed.</strong> {failureSentence(rootFailure.code || null, rootFailure.status)}</p> : null}
            {rootGrant ? (
              <ul className="auth-facts" role="status">
                <li><b>Root grant.</b> <code style={WRAP}>{rootGrant.rootGrantId}</code> (shown once)</li>
                <li><b>Usable until.</b> {rootGrant.expiresAt}</li>
              </ul>
            ) : null}
          </details>

          <details>
            <summary>Take back an approval</summary>
            <label className="auth-facts">Approval receipt id
              <input type="text" autoComplete="off" spellCheck={false} value={receipt} disabled={busy} onChange={(event) => setReceipt(event.target.value)} />
            </label>
            <div className="auth-actions">
              <button className="btn ghost" type="button" disabled={busy || receipt.trim() === ""} onClick={() => void revoke()}>Revoke</button>
            </div>
          </details>
        </div>
        <p className="fine auth-legal"><Link href="/privacy">Privacy notice</Link> · <Link href="/security">Security</Link></p>
      </div>
    </main>
  );
}
