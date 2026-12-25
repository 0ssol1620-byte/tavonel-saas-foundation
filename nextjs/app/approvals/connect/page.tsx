"use client";

/**
 * Consent page of the Workflow Control MCP's own OAuth issuer (W35-03b): the authorization endpoint named in
 * /.well-known/oauth-authorization-server/api/mcp-workflow. Same contract as /oauth/authorize, for a different resource:
 * this page only shows what the server's `describe` answer says, and navigates only on a person's click, to the redirect URI the
 * server confirmed as exactly the registered one.
 *
 * Allowing here lets an AI client PLAN and READ. It never approves: a setup still needs the person's approval on
 * /approvals/workflow. The two effect scopes (request a compile, cancel a job) are granted only when the person ticks the box.
 * The session is a Supabase bearer held in memory; nothing is stored.
 */

import "@/app/product-polish.css";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import Logomark from "@/components/logomark";
import { WORKFLOW_AUTHORIZE_PATH } from "@/lib/workflow-mcp-paths";
import { failureSentence } from "@/lib/workspace-failure-copy";

type View = { client: { name: string; redirectOrigin: string }; scopes: string[]; writeScopes: string[]; lifetimeSeconds: number };
type Phase =
  | { kind: "checking" }
  | { kind: "invalid"; description: string; back: { href: string; origin: string } | null }
  | { kind: "signed-out"; view: View }
  | { kind: "consent"; view: View }
  | { kind: "working"; view: View }
  | { kind: "unavailable"; code: string; status: number }
  | { kind: "leaving" };

const PARAMETERS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"];
const WRAP = { overflowWrap: "anywhere" } as const;

function requestFromQuery() {
  const query = new URLSearchParams(window.location.search);
  return Object.fromEntries(PARAMETERS.flatMap((name) => (query.has(name) ? [[name, query.get(name) ?? ""]] : [])));
}

async function sessionToken() {
  const { getSupabaseBrowserClient } = await import("@/lib/supabase-browser");
  const client = getSupabaseBrowserClient();
  if (!client) return null;
  const { data } = await client.auth.getSession();
  return data.session?.access_token ?? null;
}

async function decide(decision: "describe" | "approve" | "deny", token: string | null, allowRequest?: boolean) {
  const response = await fetch(WORKFLOW_AUTHORIZE_PATH, {
    method: "POST", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ decision, request: requestFromQuery(), ...(allowRequest === undefined ? {} : { allowRequest }) }),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, body };
}

export default function WorkflowConnectPage() {
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  const [allowRequest, setAllowRequest] = useState(false);

  const leave = useCallback((redirectTo: unknown) => {
    if (typeof redirectTo !== "string") return false;
    setPhase({ kind: "leaving" });
    window.location.replace(redirectTo);
    return true;
  }, []);

  const load = useCallback(async () => {
    setPhase({ kind: "checking" });
    try {
      const { status, body } = await decide("describe", null);
      if (body.code !== "AUTHORIZATION_REQUEST_VALID") {
        const back = body.code === "AUTHORIZATION_REQUEST_REJECTED" && typeof body.redirectTo === "string" ? body.redirectTo : null;
        setPhase({
          kind: "invalid",
          description: typeof body.description === "string" ? body.description : failureSentence(String(body.code ?? ""), status),
          // A custom-scheme callback (Cursor) has the opaque origin "null": name its scheme and host instead.
          back: back ? { href: back, origin: new URL(back).origin === "null" ? `${new URL(back).protocol}//${new URL(back).host}` : new URL(back).origin } : null,
        });
        return;
      }
      setPhase({ kind: "consent", view: { client: body.client, scopes: body.scopes, writeScopes: body.writeScopes, lifetimeSeconds: Number(body.lifetimeSeconds) || 900 } as View });
    } catch {
      setPhase({ kind: "invalid", description: failureSentence(null, 503), back: null });
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const submit = async (decision: "allow" | "deny", view: View) => {
    setPhase({ kind: "working", view });
    try {
      const token = decision === "deny" ? null : await sessionToken();
      if (decision === "allow" && !token) { setPhase({ kind: "signed-out", view }); return; }
      const { status, body } = await decide(decision === "deny" ? "deny" : "approve", token, decision === "allow" ? allowRequest : undefined);
      if (leave(body.redirectTo)) return;
      if (status === 401) setPhase({ kind: "signed-out", view });
      else setPhase({ kind: "unavailable", code: String(body.code ?? ""), status });
    } catch {
      setPhase({ kind: "unavailable", code: "", status: 503 });
    }
  };

  const view = "view" in phase ? phase.view : null;
  const working = phase.kind === "working";
  return (
    <main id="main" className="auth" tabIndex={-1}>
      <header><Link href="/" className="wordmark"><Logomark /><b>TAVONEL</b></Link></header>
      <div className="auth-body">
        <div className="auth-card" aria-busy={phase.kind === "checking" || working || phase.kind === "leaving"}>
          <h1>
            {phase.kind === "invalid" ? "This connection request is not valid."
              : phase.kind === "unavailable" ? "Workflow connections are not available for this workspace yet."
                : phase.kind === "signed-out" ? "Sign in to connect an AI client."
                  : "Connect an AI client for setup requests."}
          </h1>

          {phase.kind === "checking" || phase.kind === "leaving" ? (
            <p className="lead" role="status">{phase.kind === "checking" ? "Checking the request…" : "Returning to the client…"}</p>
          ) : null}
          {phase.kind === "invalid" ? <p className="notice static" role="alert"><strong>Nothing was granted.</strong> {phase.description}</p> : null}
          {phase.kind === "invalid" && phase.back ? (
            <>
              <p className="lead">The client asked for the answer to go to <b style={WRAP}>{phase.back.origin}</b>. Go back only if you started this connection there.</p>
              <div className="auth-actions"><a className="btn ghost" style={WRAP} href={phase.back.href} rel="noreferrer">Return to {phase.back.origin}</a></div>
            </>
          ) : null}
          {phase.kind === "unavailable" ? (
            <p className="notice static" role="alert">
              <strong>Nothing was granted.</strong>{" "}
              {phase.code === "TRIAL_FEATURE_NOT_INCLUDED" ? "Connecting an AI client needs a workspace on a paid plan; a free evaluation cannot." : failureSentence(phase.code || null, phase.status)}
            </p>
          ) : null}

          {view ? (
            <>
              <p className="lead">
                <b style={WRAP}>{view.client.name}</b> asks to connect to this workspace to plan setups and read their status. The access token goes to{" "}
                <b style={WRAP}>{view.client.redirectOrigin}</b>.
              </p>
              <ul className="auth-facts">
                <li><b>It cannot approve.</b> A setup it prepares still needs your approval on a TAVONEL screen, with the price and cap in front of you.</li>
                <li><b>One workspace.</b> The connection expires after {Math.round(view.lifetimeSeconds / 60)} minutes and is not renewed; connect again when it ends. You can revoke it at any time.</li>
                <li><b>Name not verified.</b> The client chose its own name. Check the address above before you allow it.</li>
                <li><b>Always allowed.</b> {view.scopes.filter((scope) => !view.writeScopes.includes(scope)).join(", ") || "nothing"}</li>
              </ul>
              {view.writeScopes.length > 0 ? (
                <label className="auth-facts" style={WRAP}>
                  <input type="checkbox" checked={allowRequest} disabled={working} onChange={(event) => setAllowRequest(event.target.checked)} />{" "}
                  <b>Also let it ask to run a setup you approved, and to cancel a job.</b> ({view.writeScopes.join(", ")}) Each run still needs its own approval.
                </label>
              ) : null}
              <div className="auth-actions">
                {phase.kind === "signed-out" ? (
                  <>
                    <a className="btn" href="/login" target="_blank" rel="noopener">Sign in in a new tab</a>
                    <button className="btn ghost" type="button" onClick={() => void load()}>I have signed in</button>
                  </>
                ) : (
                  <>
                    <button className="btn" type="button" disabled={working} onClick={() => void submit("allow", view)}>Allow</button>
                    <button className="btn ghost" type="button" disabled={working} onClick={() => void submit("deny", view)}>Deny</button>
                  </>
                )}
              </div>
            </>
          ) : null}
        </div>
        <p className="fine auth-legal"><Link href="/privacy">Privacy notice</Link> · <Link href="/security">Security</Link></p>
      </div>
    </main>
  );
}
