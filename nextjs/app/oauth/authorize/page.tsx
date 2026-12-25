"use client";

/**
 * The remote MCP consent page: the OAuth 2.1 authorization endpoint a person sees (G11).
 *
 * The session is a Supabase bearer this page holds, not a cookie, so the page reads the request
 * from its own query, asks `/api/mcp/oauth/authorize` to check it, and posts the person's
 * decision with the bearer. The server decides everything that matters -- whether the client and
 * its redirect URI verify, what may be granted, whether this workspace may hold a key -- and this
 * page only shows the answer and navigates where the server says.
 *
 * It navigates only on a person's click (REVIEW-2026-10-19 B1, RFC 9700 §4.11.2). Registration is
 * open, so no redirect URI is trusted: a request the server rejects is shown here with the client's
 * address, and the error goes back only if the person clicks "Return to …". Deny and Allow are
 * clicks already, and the server answers them only for the redirect URI exactly as registered.
 *
 * The Supabase client is imported on the click that needs a session, not on load: it is the
 * largest chunk on the page, and loading it up front put the route over the 200,000 B script
 * budget (§22). A signed-out person sees the request first and is asked to sign in when they allow.
 */

// The consent page draws the shared sign-in shell (.auth / .auth-card), which lives in the workspace sheet.
import "@/app/tavonel-workspace.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import type { Route } from "next";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import Logomark from "@/components/logomark";
import { AGENT_PROPOSAL_CONSENT } from "@/lib/agent-consent";
import { failureSentence } from "@/lib/workspace-failure-copy";

// The server states how long the connection lasts (it knows the refresh flag); this is only for a response that predates the field.
const ONE_HOUR = "The token is bound to this workspace and expires after an hour. Revoke it under Workspace › Developers.";
// WO-AGENT-OAUTH-2: the agent endpoint's line without refresh (the server then sends no lifetime); with refresh the server's line replaces it.
const AGENT_NO_REFRESH = "The token is bound to this workspace and expires after 15 minutes. Disconnect it under Workspace › Developers › Agent access.";
/*
  WO-AGENT-OAUTH-1: the same page serves the agent endpoint (`resource: "agent-mcp"` in the server's describe answer).
  Then there is no readiness precheck (that is the read-only MCP's cohort), the copy is the Agent access consent copy,
  and agent:propose has its own unticked line: Allow grants it only when the person ticked it.
*/
type View = { client: { name: string; redirectOrigin: string; clientIdHost?: string; hostMismatch?: boolean; localRedirect?: boolean }; scopes: string[]; lifetime: string; resource?: "agent-mcp"; worldGrants?: true };
/*
  WO-MCP-3G: with TAVONEL_REMOTE_MCP_WORLD_GRANTS on, the server says so in its describe answer and Allow becomes two steps: Choose Worlds
  (the signed-in list, purposes and retention) and then Allow for the ones ticked. The server's words are shown as sent; this page adds none.
*/
type WorldChoice = { worldId: string; revision: number; updatedAt: string };
type WorldsData = { worlds: WorldChoice[]; truncated: boolean; scopes: string[]; purposes: string[]; retention: string[]; maxDays: number };
type Check = { id: string; ok?: boolean; code: string; action?: { href: string } };
type Phase =
  | { kind: "checking" }
  | { kind: "invalid"; description: string; back: { href: string; origin: string } | null }
  | { kind: "signed-out"; view: View }
  | { kind: "consent"; view: View }
  | { kind: "worlds"; view: View; data: WorldsData }
  | { kind: "working"; view: View }
  | { kind: "not-ready"; view: View; failed: Check[] }
  | { kind: "no-world"; view: View; check: Check }
  | { kind: "unavailable"; code: string; status: number }
  | { kind: "leaving" };

const PARAMETERS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"];

// A client's address is self-registered and can be one unbroken host of 253 characters; it wraps
// instead of widening a phone screen. An attribute, not a stylesheet rule: the auth sheets are
// sealed by other owners, and the CSP allows style attributes (style-src-attr).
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

async function decide(decision: "describe" | "precheck" | "worlds" | "approve" | "deny", token: string | null, allowPropose?: boolean, worldIds?: string[]) {
  const response = await fetch("/api/mcp/oauth/authorize", {
    method: "POST",
    cache: "no-store",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ decision, request: requestFromQuery(), ...(allowPropose === undefined ? {} : { allowPropose }), ...(worldIds === undefined ? {} : { worldIds }) }),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, body };
}

export default function OAuthAuthorizePage() {
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  const [allowPropose, setAllowPropose] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [allWorlds, setAllWorlds] = useState(false);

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
      setPhase({ kind: "consent", view: { client: body.client, scopes: body.scopes, lifetime: typeof body.lifetime === "string" ? body.lifetime : body.resource === "agent-mcp" ? AGENT_NO_REFRESH : ONE_HOUR, ...(body.resource === "agent-mcp" ? { resource: "agent-mcp" } : {}), ...(body.worldGrants === true ? { worldGrants: true } : {}) } as View });
    } catch {
      setPhase({ kind: "invalid", description: failureSentence(null, 503), back: null });
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // Allow runs the readiness precheck first (F30-10): entitlement and cohort refuse before any grant,
  // and a workspace with no active World is told so and must click a second time. Nothing navigates
  // on its own.
  const submit = async (decision: "allow" | "connect" | "worlds" | "deny", view: View) => {
    setPhase({ kind: "working", view });
    try {
      const token = decision === "deny" ? null : await sessionToken();
      if (decision !== "deny" && !token) {
        setPhase({ kind: "signed-out", view });
        return;
      }
      if ((decision === "allow") && view.resource !== "agent-mcp") {
        const { status, body } = await decide("precheck", token);
        if (status === 401) {
          setPhase({ kind: "signed-out", view });
          return;
        }
        const checks = Array.isArray(body.checks) ? (body.checks as Check[]) : null;
        if (body.code !== "AUTHORIZATION_READINESS" || !checks) {
          setPhase({ kind: "unavailable", code: String(body.code ?? ""), status });
          return;
        }
        const failed = checks.filter((check) => !check.ok);
        const blocking = failed.filter((check) => check.id !== "active_world");
        if (body.ready !== true || blocking.length > 0) {
          setPhase({ kind: "not-ready", view, failed: blocking.length > 0 ? blocking : failed });
          return;
        }
        const world = failed.find((check) => check.id === "active_world");
        if (world) {
          setPhase({ kind: "no-world", view, check: world });
          return;
        }
      }
      // WO-MCP-3G: Worlds are chosen before anything is granted; "connect anyway" (no active World) and an agent grant go on as before.
      if (decision === "allow" && view.worldGrants && view.resource !== "agent-mcp") {
        const { status, body } = await decide("worlds", token);
        if (status === 401) {
          setPhase({ kind: "signed-out", view });
          return;
        }
        if (body.code !== "AUTHORIZATION_WORLDS" || !Array.isArray(body.worlds)) {
          setPhase({ kind: "unavailable", code: String(body.code ?? ""), status });
          return;
        }
        const data = body as unknown as WorldsData;
        setPicked(data.worlds.length === 1 ? [data.worlds[0]!.worldId] : []);
        setAllWorlds(false);
        setPhase({ kind: "worlds", view, data });
        return;
      }
      const { status, body } = await decide(decision === "deny" ? "deny" : "approve", token,
        view.resource === "agent-mcp" && decision !== "deny" ? allowPropose : undefined,
        decision === "worlds" && !allWorlds ? picked : undefined);
      if (leave(body.redirectTo)) return;
      if (status === 401) setPhase({ kind: "signed-out", view });
      else setPhase({ kind: "unavailable", code: String(body.code ?? ""), status });
    } catch {
      setPhase({ kind: "unavailable", code: "", status: 503 });
    }
  };

  const view = "view" in phase ? phase.view : null;

  return (
    <main id="main" className="auth" tabIndex={-1}>
      <header>
        <Link href="/" className="wordmark"><Logomark /><b>TAVONEL</b></Link>
      </header>
      <div className="auth-body">
        <div className="auth-card" aria-busy={phase.kind === "checking" || phase.kind === "working" || phase.kind === "leaving"}>
          <h1>
            {phase.kind === "invalid" ? "This connection request is not valid."
              : phase.kind === "unavailable" ? "AI connections are not available for this workspace yet."
                : phase.kind === "signed-out" ? "Sign in to connect an AI client."
                  : "Connect an AI client."}
          </h1>

          {phase.kind === "checking" || phase.kind === "leaving" ? (
            <p className="lead" role="status">{phase.kind === "checking" ? "Checking the request…" : "Returning to the client…"}</p>
          ) : null}

          {phase.kind === "invalid" ? (
            <p className="notice static" role="alert"><strong>Nothing was granted.</strong> {phase.description}</p>
          ) : null}

          {phase.kind === "invalid" && phase.back ? (
            <>
              <p className="lead">
                The client asked for the answer to go to <b style={WRAP}>{phase.back.origin}</b>. Go back only if you started
                this connection there.
              </p>
              <div className="auth-actions">
                <a className="btn ghost" style={WRAP} href={phase.back.href} rel="noreferrer">Return to {phase.back.origin}</a>
              </div>
            </>
          ) : null}

          {phase.kind === "unavailable" ? (
            <p className="notice static" role="alert">
              <strong>Nothing was granted.</strong>{" "}
              {phase.code === "TRIAL_FEATURE_NOT_INCLUDED"
                ? "Connecting an AI client needs a workspace that can hold API keys; a free evaluation cannot."
                : failureSentence(phase.code || null, phase.status)}
            </p>
          ) : null}

          {phase.kind === "not-ready" ? (
            <div className="notice static" role="alert">
              <p><strong>Nothing was granted.</strong></p>
              <ul>
                {phase.failed.map((check) => (
                  <li key={check.id} style={WRAP}>
                    {check.code === "TRIAL_FEATURE_NOT_INCLUDED"
                      ? "Connecting an AI client needs a workspace that can hold API keys; a free evaluation cannot."
                      : failureSentence(check.code, 403)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {phase.kind === "no-world" ? (
            <div className="notice static" role="status">
              <p>
                <strong>{phase.check.code === "NO_ACTIVE_WORLD" ? "No active World yet." : "Active Worlds could not be checked."}</strong>{" "}
                {phase.check.code === "NO_ACTIVE_WORLD"
                  ? "You can connect now, but the AI client will find nothing until a World is activated."
                  : "You can still connect; the AI client may find nothing until a World is active."}
              </p>
              {phase.check.action ? <p><Link href={phase.check.action.href as Route}>Add sources and compile a World</Link></p> : null}
            </div>
          ) : null}

          {view && view.resource === "agent-mcp" ? (
            <>
              <p className="lead">
                <b style={WRAP}>{view.client.name}</b> asks to connect to this workspace as an agent that can suggest changes. The access
                token goes to <b style={WRAP}>{view.client.redirectOrigin}</b>.
              </p>
              <ul className="auth-facts">
                <li><b>What it sees.</b> {AGENT_PROPOSAL_CONSENT.sees(view.client.name)}</li>
                <li><b>Suggestions only.</b> {AGENT_PROPOSAL_CONSENT.cannotChange} {AGENT_PROPOSAL_CONSENT.cannotReach}</li>
                <li><b>One workspace.</b> {view.lifetime}</li>
                {view.client.clientIdHost ? <li style={WRAP}><b>Client address.</b> Its metadata is at <b>{view.client.clientIdHost}</b>.{view.client.localRedirect ? " The token goes to a local redirect on this device." : ""}</li> : null}
                {view.client.hostMismatch ? <li style={WRAP}><b>Different addresses.</b> The metadata address and the address that receives the token differ. Allow only if you started this connection.</li> : null}
                <li><b>Name not verified.</b> The client chose its own name. Check the address above before you allow it.</li>
                <li><b>Scopes.</b> {allowPropose && view.scopes.includes("agent:propose") ? "agent:read, agent:propose" : "agent:read"}</li>
              </ul>
              {view.scopes.includes("agent:propose") ? (
                <label className="auth-facts" style={WRAP}>
                  <input type="checkbox" checked={allowPropose} disabled={phase.kind === "working"} onChange={(event) => setAllowPropose(event.target.checked)} />{" "}
                  <b>Also let it submit suggestions for review.</b> {AGENT_PROPOSAL_CONSENT.suggests} {AGENT_PROPOSAL_CONSENT.securityNote}
                </label>
              ) : null}
            </>
          ) : view ? (
            <>
              <p className="lead">
                <b style={WRAP}>{view.client.name}</b> asks to read this workspace through the read-only MCP endpoint. The access token
                goes to <b style={WRAP}>{view.client.redirectOrigin}</b>.
              </p>
              <ul className="auth-facts">
                {phase.kind === "worlds" && !allWorlds ? (
                  <li><b>Read only.</b> It can list, search, ask and read evidence in the Worlds you pick, and nothing else in the workspace. It cannot upload, compile, activate, roll back or change billing.</li>
                ) : (
                  <li><b>Read only.</b> It can list sources and active Worlds, search, ask and read evidence. It cannot upload, compile, activate, roll back or change billing.</li>
                )}
                <li><b>One workspace.</b> {view.lifetime}</li>
                {view.client.clientIdHost ? <li style={WRAP}><b>Client address.</b> Its metadata is at <b>{view.client.clientIdHost}</b>.{view.client.localRedirect ? " The token goes to a local redirect on this device." : ""}</li> : null}
                {view.client.hostMismatch ? <li style={WRAP}><b>Different addresses.</b> The metadata address and the address that receives the token differ. Allow only if you started this connection.</li> : null}
                <li><b>Name not verified.</b> The client chose its own name. Check the address above before you allow it.</li>
                <li><b>Scopes.</b> {(phase.kind === "worlds" && !allWorlds ? phase.data.scopes : view.scopes).join(", ")}</li>
              </ul>
            </>
          ) : null}

          {phase.kind === "worlds" ? (
            <div className="auth-facts" style={WRAP}>
              <p><b>Which Worlds may it read?</b></p>
              <ul>
                {phase.data.worlds.map((world) => (
                  <li key={world.worldId}>
                    <label>
                      <input
                        type="checkbox"
                        checked={allWorlds || picked.includes(world.worldId)}
                        disabled={allWorlds}
                        onChange={(event) => setPicked((now) => (event.target.checked ? [...now, world.worldId] : now.filter((id) => id !== world.worldId)))}
                      />{" "}
                      World …{world.worldId.slice(-8)} · revision {world.revision} · updated {world.updatedAt.slice(0, 10)}
                    </label>
                  </li>
                ))}
              </ul>
              {phase.data.truncated ? <p>Only the first {phase.data.worlds.length} Worlds are listed. Choose all Worlds to include the rest.</p> : null}
              <label>
                <input type="checkbox" checked={allWorlds} onChange={(event) => setAllWorlds(event.target.checked)} />{" "}
                <b>All Worlds in this workspace</b>, including Worlds added later.
              </label>
              <p><b>What it may do</b></p>
              <ul>{phase.data.purposes.map((sentence) => <li key={sentence}>{sentence}</li>)}</ul>
              <p><b>Keeping and ending</b></p>
              <ul>{phase.data.retention.map((sentence) => <li key={sentence}>{sentence}</li>)}</ul>
            </div>
          ) : null}

          {view ? (
            <>
              <div className="auth-actions">
                {phase.kind === "signed-out" ? (
                  <>
                    <a className="btn" href="/login" target="_blank" rel="noopener">Sign in in a new tab</a>
                    <button className="btn ghost" type="button" onClick={() => void load()}>I have signed in</button>
                  </>
                ) : (
                  <>
                    {phase.kind === "no-world" ? (
                      <button className="btn" type="button" onClick={() => void submit("connect", view)}>Connect anyway</button>
                    ) : phase.kind === "worlds" ? (
                      <button className="btn" type="button" disabled={!allWorlds && picked.length === 0} onClick={() => void submit("worlds", view)}>
                        {allWorlds ? "Allow read-only access to all Worlds" : `Allow read-only access to ${picked.length} World${picked.length === 1 ? "" : "s"}`}
                      </button>
                    ) : (
                      <button className="btn" type="button" disabled={phase.kind === "working"} onClick={() => void submit("allow", view)}>{view.resource === "agent-mcp" ? "Allow agent access" : view.worldGrants ? "Choose Worlds" : "Allow read-only access"}</button>
                    )}
                    <button className="btn ghost" type="button" disabled={phase.kind === "working"} onClick={() => void submit("deny", view)}>Deny</button>
                  </>
                )}
              </div>
            </>
          ) : null}
        </div>
        <p className="fine auth-legal">
          <Link href="/docs/mcp">How the MCP connection works</Link> · <Link href="/privacy">Privacy notice</Link> ·{" "}
          <Link href="/security">Security</Link>
        </p>
      </div>
    </main>
  );
}
