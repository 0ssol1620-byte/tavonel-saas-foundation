import type { MyWorkspace } from "../app/api/workspaces/mine/route";
import { failureSentence } from "./workspace-failure-copy";

/*
  A signed-in person who belongs to several workspaces can reach /workspace with no acting-workspace
  cookie, so a record that lives in a shared workspace answers 404 ("That record is no longer in this
  workspace."). This is the client half of the way out: list the person's other active workspaces
  (GET /api/workspaces/mine) and select one (POST /api/workspaces/select). Both routes decide who may
  act where; nothing here grants anything.

  The session token is never held here or by the component: callers pass `getToken`, which is called
  only inside a load or a click, and the token goes into one Authorization header and nowhere else.
*/

export type SwitchOption = { workspaceKey: string; label: string };
export type SwitchOptions = { ok: true; options: SwitchOption[] } | { ok: false };
export type SwitchResult = { ok: true } | { ok: false; sentence: string };
/** Reads the current session token at the moment of use; null when there is no session. */
export type TokenReader = () => Promise<string | null>;

/*
  The key shape foundation_workspaces accepts. Copied from acting-workspace.ts, which cannot be imported
  here: it pulls the server-only membership and pilot modules into the client bundle. The suite pins the
  two to the same source.
*/
export const WORKSPACE_KEY_PATTERN = /^pilot-[A-Za-z0-9]{1,16}$/;

export const SWITCH_COPY = {
  heading: "This record may be in another workspace.",
  body: "You belong to more than one workspace, and this page is looking in the one you are in now. Choose another and the page reloads there.",
  field: "Workspace",
  button: "Switch workspace",
  working: "Switching…",
  listFailed: "Your other workspaces could not be listed right now. Reload to try again.",
  switchFailed: "The workspace could not be switched right now, so nothing changed. Try again in a moment.",
  notAMember: "You are not a member of that workspace, so nothing changed. Choose another.",
  /* Shown with no failed load behind it, e.g. to an invited member sitting in their own empty workspace. */
  ambientHeading: "You belong to another workspace too.",
  ambientBody: "Choose one and the page reloads there.",
} as const;

const record = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

const textOrNull = (value: unknown) => value === null || value === undefined || typeof value === "string";

/** A name a person gave, never the key: the workspace's own name, else its owner's, else a plain stand-in. */
function labelFor(item: Pick<MyWorkspace, "workspaceName" | "ownerDisplayName" | "role">): string {
  const name = item.workspaceName ?? (item.ownerDisplayName ? `${item.ownerDisplayName}'s workspace` : "Workspace");
  return `${name} (${item.role})`;
}

/** Two workspaces with one name and role get " (2)", " (3)" in list order (the route sorts by key), so a person can tell them apart without seeing a key. */
function numberRepeats(options: SwitchOption[]): SwitchOption[] {
  const seen = new Map<string, number>();
  return options.map((option) => {
    const n = (seen.get(option.label) ?? 0) + 1;
    seen.set(option.label, n);
    return n === 1 ? option : { ...option, label: `${option.label} (${n})` };
  });
}

/** The caller's active workspaces other than the one this page is acting in. `ok: false` on any read or shape failure. */
export async function loadSwitchOptions(getToken: TokenReader, fetchImpl: typeof fetch = fetch): Promise<SwitchOptions> {
  try {
    const token = await getToken();
    if (!token) return { ok: false };
    const response = await fetchImpl("/api/workspaces/mine", { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) return { ok: false };
    const list = record(await response.json())?.workspaces;
    if (!Array.isArray(list)) return { ok: false };
    const options: SwitchOption[] = [];
    for (const value of list) {
      const item = record(value);
      if (
        !item || typeof item.workspaceKey !== "string" || !WORKSPACE_KEY_PATTERN.test(item.workspaceKey) ||
        typeof item.acting !== "boolean" || typeof item.role !== "string" ||
        !textOrNull(item.workspaceName) || !textOrNull(item.ownerDisplayName)
      ) return { ok: false };
      if (!item.acting) options.push({ workspaceKey: item.workspaceKey, label: labelFor(item as unknown as MyWorkspace) });
    }
    return { ok: true, options: numberRepeats(options) };
  } catch {
    return { ok: false };
  }
}

/** Select `workspaceKey`; on success reload the same URL so the page reads again under the new workspace. */
export async function switchWorkspace(
  getToken: TokenReader,
  workspaceKey: string,
  reload: () => void,
  fetchImpl: typeof fetch = fetch,
): Promise<SwitchResult> {
  if (!WORKSPACE_KEY_PATTERN.test(workspaceKey)) return { ok: false, sentence: SWITCH_COPY.switchFailed };
  try {
    const token = await getToken();
    if (!token) return { ok: false, sentence: failureSentence("AUTH_REQUIRED", 401) };
    const response = await fetchImpl("/api/workspaces/select", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ workspaceKey }),
    });
    const code = record(await response.json().catch(() => null))?.code;
    if (response.ok && code === "WORKSPACE_SELECTED") {
      reload();
      return { ok: true };
    }
    if (code === "WORKSPACE_MEMBERSHIP_REQUIRED") return { ok: false, sentence: SWITCH_COPY.notAMember };
    if (code === "AUTH_REQUIRED" || code === "PILOT_ACCESS_REQUIRED") return { ok: false, sentence: failureSentence(code, response.status) };
    return { ok: false, sentence: SWITCH_COPY.switchFailed };
  } catch {
    return { ok: false, sentence: SWITCH_COPY.switchFailed };
  }
}
