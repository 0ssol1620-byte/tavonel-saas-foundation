/*
  The invitee's half of workspace invitations: build the link an admin copies, read the token back
  out of it, and post it to POST /api/workspace-invites/accept. The route and the database decide who
  may join; nothing here grants anything.

  The link carries the token in the fragment, which a browser never sends to a server, so it stays
  out of request logs and Referer headers. `?token=` is read too, for a link someone built by hand.
*/

export const INVITE_PATH = "/workspace/invite";
/** The shape acceptWorkspaceInvite accepts (lib/workspace-membership.ts). */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const KEY = "tavonel.workspace-invite";

export function buildInviteUrl(origin: string, token: string): string {
  return `${origin}${INVITE_PATH}#token=${encodeURIComponent(token)}`;
}

/** The token carried by a URL's `?query` or `#fragment`, or null. */
export function readInviteToken(search: string, hash: string): string | null {
  const value = new URLSearchParams(hash.replace(/^#/, "")).get("token") ?? new URLSearchParams(search).get("token");
  return value?.trim() || null;
}

/** What a person pasted: the bare token, or the whole invitation link. Null when it is neither. */
export function parseInviteInput(input: string): string | null {
  let value = input.trim();
  const at = value.search(/[?#]/);
  if (at >= 0) {
    const hashAt = value.indexOf("#");
    value = readInviteToken(
      value.slice(at, hashAt >= 0 ? hashAt : undefined),
      hashAt >= 0 ? value.slice(hashAt) : "",
    ) ?? "";
  }
  return TOKEN.test(value) ? value : null;
}

/*
  Held in sessionStorage so it survives the Google sign-in round trip in this tab; the callback path
  cannot carry a query of ours and login-next drops fragments.
*/
export function rememberInviteToken(token: string): void {
  try { window.sessionStorage.setItem(KEY, token); } catch { /* storage blocked: the person pastes it again */ }
}

export function recallInviteToken(): string | null {
  try { return window.sessionStorage.getItem(KEY); } catch { return null; }
}

export function forgetInviteToken(): void {
  try { window.sessionStorage.removeItem(KEY); } catch { /* nothing was kept */ }
}

export type InviteAcceptResult =
  | { ok: true; workspaceKey: string; role: string }
  | { ok: false; code: string; status: number; sentence: string };

const SENTENCES: Record<string, string> = {
  AUTH_REQUIRED: "Your session is missing or expired. Sign in again, then accept the invitation.",
  WORKSPACE_INVITE_ACCEPT_INPUT_INVALID: "That is not a complete invitation link or token. Copy it again, in full.",
  WORKSPACE_INVITE_NOT_FOUND: "No invitation matches this token. Copy it again, or ask a workspace admin for a new one.",
  WORKSPACE_INVITE_EXPIRED: "This invitation has expired. Ask a workspace admin for a new one.",
  WORKSPACE_INVITE_CONSUMED: "This invitation has already been used. Ask a workspace admin for a new one.",
  WORKSPACE_INVITE_NOT_ACTIVE: "This invitation is no longer active. Ask a workspace admin for a new one.",
  WORKSPACE_INVITE_IDENTITY_MISMATCH: "This invitation was sent to a different email address. Sign in with the invited address.",
  WORKSPACE_INVITE_IDENTITY_INVALID: "Your account has no email address to match the invitation against. Sign in with the invited email address.",
  WORKSPACE_INVITE_MEMBER_CONFLICT: "You are already a member of this workspace.",
  WORKSPACE_SEAT_LIMIT_REACHED: "This workspace has no free seat on its plan. Ask a workspace owner to free a seat or change the plan, then try again.",
};

export async function acceptInvite(
  getToken: () => Promise<string | null>,
  inviteToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<InviteAcceptResult> {
  const fail = (code: string, status: number): InviteAcceptResult => ({
    ok: false, code, status,
    sentence: SENTENCES[code] ?? `The invitation could not be accepted right now (${code}). Try again in a moment.`,
  });
  try {
    const session = await getToken();
    if (!session) return fail("AUTH_REQUIRED", 401);
    const response = await fetchImpl("/api/workspace-invites/accept", {
      method: "POST",
      cache: "no-store",
      headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
      body: JSON.stringify({ token: inviteToken }),
    });
    const body = await response.json().catch(() => null) as
      { code?: unknown; membership?: { workspaceKey?: unknown; role?: unknown } } | null;
    const { workspaceKey, role } = body?.membership ?? {};
    if (response.ok && body?.code === "INVITE_ACCEPTED" && typeof workspaceKey === "string" && typeof role === "string") {
      return { ok: true, workspaceKey, role };
    }
    return fail(typeof body?.code === "string" ? body.code : "REQUEST_FAILED", response.status);
  } catch {
    return fail("NETWORK_UNAVAILABLE", 0);
  }
}
