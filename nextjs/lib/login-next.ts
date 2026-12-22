/**
 * Red-Team P1 W01: where a signed-out visitor to a workspace route goes back to after sign-in.
 *
 * `/workspace` used to send every signed-out visitor to the fixed `/login?next=/workspace`, so a
 * deep link (`/workspace/settings/usage`, `/workspace/world?view=review&collection=...`) lost its
 * destination on the way in. This module carries the real path and query instead, and it is the
 * one place that decides whether a `next` value is safe to follow.
 *
 * The rule is a closed shape, not a blocklist: a value is accepted only if it is a same-origin
 * relative path that is `/workspace` itself or lives under `/workspace/`. Everything else -- an
 * absolute URL, a protocol-relative `//host`, a backslash, a control character, a path outside the
 * workspace, `/workspace.evil.com`, `/workspace/../login` -- is refused and the caller falls back
 * to `/workspace`. `next=checkout` and `next=recipe` are different arrivals owned by
 * `checkout-intent.ts` and `recipe-intent.ts`; neither starts with `/workspace`, so the three
 * never collide.
 *
 * Like the other two intents, the value is kept in `sessionStorage` across the Google round trip
 * (the callback path is fixed and cannot carry a query of ours) and cleared the moment it is read.
 * Only the validated string is stored, never the caller's value.
 */

const WORKSPACE_ROOT = "/workspace";
const BASE = "https://workspace-next.invalid";
const MAX_LENGTH = 2048;
const KEY = "tavonel.workspace-next";

/**
 * Returns the safe same-origin relative path (`pathname + search`, no fragment) for a `next`
 * value, or null when it is not one. The result is rebuilt from the parsed URL rather than
 * echoing the input, so it is always in canonical, encoded form.
 */
export function safeWorkspaceNext(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_LENGTH) return null;
  // Control characters (tab and newline are stripped by URL parsers, which is how `/\t/evil` slips
  // through) and backslashes (treated as `/` by browsers) are refused outright.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  // Must be a rooted path and not protocol-relative.
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  let url: URL;
  try {
    url = new URL(value, BASE);
  } catch {
    return null;
  }
  if (url.origin !== BASE) return null;
  // Compare the decoded path too: `/workspace/%2e%2e/login` and `%2F%2F` forms must not escape.
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (/[\\]/.test(decoded) || decoded.split("/").some((segment) => segment === ".." || segment === ".")) return null;
  if (decoded.includes("//")) return null;
  const path = url.pathname;
  if (path !== WORKSPACE_ROOT && !path.startsWith(`${WORKSPACE_ROOT}/`)) return null;
  return `${path}${url.search}`;
}

/** `/login?next=<the page they were on>`, or the bare workspace destination when it is not safe. */
export function loginUrlForWorkspace(pathname: string, search: string): string {
  const next = safeWorkspaceNext(`${pathname}${search}`) ?? WORKSPACE_ROOT;
  return `/login?next=${encodeURIComponent(next)}`;
}

/** Reads the workspace destination out of /login's query string; null for anything unsafe or absent. */
export function readWorkspaceNextParam(search: string): string | null {
  return safeWorkspaceNext(new URLSearchParams(search).get("next"));
}

/** Holds the destination for the sign-in round trip. Returns whether it was actually kept. */
export function rememberWorkspaceNext(next: string): boolean {
  try {
    const safe = safeWorkspaceNext(next);
    if (!safe) return false;
    window.sessionStorage.setItem(KEY, safe);
    return true;
  } catch {
    // A browser with site data blocked still signs in; it just lands on /workspace.
    return false;
  }
}

/** Reads and clears in one step; re-validates, so a tampered storage value cannot redirect. */
export function takeWorkspaceNext(): string | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    window.sessionStorage.removeItem(KEY);
    return raw === null ? null : safeWorkspaceNext(raw);
  } catch {
    return null;
  }
}
