"use client";

/*
  Where an invited person accepts a workspace invitation. Delivery is manual, so they arrive with a
  link (token prefilled) or with a bare token to paste. Signed-out visitors go to /login and come
  back here. Nothing is accepted until they press the button.
*/

// The shared sign-in shell (.auth / .auth-card), which lives in the workspace sheet.
import "@/app/tavonel-workspace.css";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import Logomark from "@/components/logomark";
import { loginUrlForWorkspace } from "@/lib/login-next";
import {
  acceptInvite,
  forgetInviteToken,
  INVITE_PATH,
  parseInviteInput,
  readInviteToken,
  recallInviteToken,
  rememberInviteToken,
} from "@/lib/invite-acceptance";
import { switchWorkspace } from "@/lib/workspace-switch";

type Phase =
  | { kind: "checking" }
  | { kind: "unconfigured" }
  | { kind: "ready"; email: string | null }
  | { kind: "accepted"; workspaceKey: string; role: string };

async function authClient() {
  const { getSupabaseBrowserClient } = await import("@/lib/supabase-browser");
  return getSupabaseBrowserClient();
}

async function sessionToken() {
  const client = await authClient();
  if (!client) return null;
  const { data } = await client.auth.getSession();
  return data.session?.access_token ?? null;
}

const signInUrl = () => loginUrlForWorkspace(INVITE_PATH, "");

// A token is one unbroken 43-character run; it must not widen a phone screen.
const WRAP = { overflowWrap: "anywhere" } as const;

export default function WorkspaceInvitePage() {
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  const [value, setValue] = useState("");
  const [error, setError] = useState<{ sentence: string; code: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    let live = true;
    const fromUrl = readInviteToken(window.location.search, window.location.hash);
    if (fromUrl) {
      rememberInviteToken(fromUrl);
      // Off the address bar and out of history once it is held.
      window.history.replaceState(window.history.state, "", window.location.pathname);
    }
    const held = fromUrl ?? recallInviteToken();
    if (held) setValue(held);
    void (async () => {
      const client = await authClient();
      if (!live) return;
      if (!client) { setPhase({ kind: "unconfigured" }); return; }
      const { data } = await client.auth.getSession();
      if (!live) return;
      if (!data.session) { window.location.replace(signInUrl()); return; }
      setPhase({ kind: "ready", email: data.session.user.email ?? null });
    })();
    return () => { live = false; };
  }, []);

  async function run(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try { await action(); }
    finally { inFlight.current = false; setBusy(false); }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = parseInviteInput(value);
    if (!token) {
      setError({ code: "WORKSPACE_INVITE_ACCEPT_INPUT_INVALID", sentence: "That is not a complete invitation link or token. Copy it again, in full." });
      return;
    }
    void run(async () => {
      const result = await acceptInvite(sessionToken, token);
      if (!result.ok) { setError(result); return; }
      forgetInviteToken();
      setPhase({ kind: "accepted", workspaceKey: result.workspaceKey, role: result.role });
    });
  }

  // This browser only: the invitation stays held, and sign-in returns here under the other account.
  function signInAgain() {
    void run(async () => {
      const token = parseInviteInput(value);
      if (token) rememberInviteToken(token);
      await (await authClient())?.auth.signOut({ scope: "local" });
      window.location.assign(signInUrl());
    });
  }

  function openWorkspace(workspaceKey: string) {
    void run(async () => {
      const result = await switchWorkspace(sessionToken, workspaceKey, () => window.location.assign("/workspace"));
      if (!result.ok) setError({ code: "WORKSPACE_SWITCH_FAILED", sentence: result.sentence });
    });
  }

  return (
    <main id="main" className="auth" tabIndex={-1}>
      <header>
        <Link href="/" className="wordmark"><Logomark /><b>TAVONEL</b></Link>
      </header>

      <div className="auth-body">
        <div className="auth-card">
          {phase.kind === "accepted" ? (
            <>
              <h1>Invitation accepted.</h1>
              <p className="lead" role="status">You joined the workspace as {phase.role}.</p>
              {error ? <p className="lead" role="alert">{error.sentence}</p> : null}
              <div className="auth-actions">
                <button type="button" className="btn" disabled={busy} onClick={() => openWorkspace(phase.workspaceKey)}>
                  {busy ? "Opening…" : "Open that workspace"}
                </button>
              </div>
            </>
          ) : (
            <>
              <h1>Accept a workspace invitation.</h1>
              {phase.kind === "checking" ? <p className="lead" role="status">Checking your sign-in…</p> : null}
              {phase.kind === "unconfigured" ? <p className="lead" role="status">No auth provider is configured, so an invitation cannot be accepted here.</p> : null}
              {phase.kind === "ready" ? (
                <>
                  <p className="lead" style={WRAP}>
                    {phase.email ? <>Signed in as <b>{phase.email}</b>. </> : null}
                    The invitation only works for the email address it was created for.
                  </p>
                  <form className="auth-email" onSubmit={submit} noValidate>
                    <label htmlFor="invite-token">Invitation link or token</label>
                    <input
                      id="invite-token"
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      value={value}
                      disabled={busy}
                      aria-invalid={error?.code === "WORKSPACE_INVITE_ACCEPT_INPUT_INVALID" || undefined}
                      aria-describedby={error ? "invite-error" : undefined}
                      onChange={(event) => setValue(event.target.value)}
                    />
                    {error ? <p className="lead" id="invite-error" role="alert">{error.sentence}</p> : null}
                    <div className="auth-actions">
                      <button type="submit" className="btn" disabled={busy || !value.trim()}>
                        {busy ? "Working…" : "Accept invitation"}
                      </button>
                      <button type="button" className="btn ghost" disabled={busy} onClick={signInAgain}>Sign in with another account</button>
                    </div>
                  </form>
                </>
              ) : null}
              <p className="fine">No link? Ask the workspace admin who invited you to send it.</p>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
