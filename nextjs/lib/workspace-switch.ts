import type { MyWorkspace } from "../app/api/workspaces/mine/route";
import { failureSentence } from "./workspace-failure-copy";

/*
  A signed-in person who belongs to several workspaces can reach /workspace with no acting-workspace
  cookie, so a record that lives in a shared workspace answers 404 ("That record is no longer in this
  workspace."). This is the client half of the way out: list the person's other active workspaces
  (GET /api/workspaces/mine) and select one (POST /api/workspaces/select). Both routes decide who may
  act where; nothing here grants anything.
*/

export type SwitchOption = { workspaceKey: string; label: string };
export type SwitchOptions = { ok: true; options: SwitchOption[] } | { ok: false };
export type SwitchResult = { ok: true } | { ok: false; sentence: string };

export const SWITCH_COPY = {
  heading: "This record may be in another workspace.",
  body: "You belong to more than one workspace, and this page is looking in the one you are acting in. Choose another and the page reloads there.",
  field: "Workspace",
  button: "Switch workspace",
  working: "Switching…",
  listFailed: "Your other workspaces could not be listed right now. Reload to try again.",
  switchFailed: "The workspace could not be switched right now, so nothing changed. Try again in a moment.",
  notAMember: "You are not a member of that workspace, so nothing changed. Choose another.",
} as const;

const record = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** A name a person gave, never the key: the workspace's own name, else its owner's, else a numbered stand-in. */
function labelFor(item: Pick<MyWorkspace, "workspaceName" | "ownerDisplayName" | "role">, index: number): string {
  const name = item.workspaceName ?? (item.ownerDisplayName ? `${item.ownerDisplayName}'s workspace` : `Workspace ${index + 1}`);
  return `${name} (${item.role})`;
}

/** The caller's active workspaces other than the one this page is acting in. `ok: false` on any read or shape failure. */
export async function loadSwitchOptions(token: string, fetchImpl: typeof fetch = fetch): Promise<SwitchOptions> {
  try {
    const response = await fetchImpl("/api/workspaces/mine", { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) return { ok: false };
    const list = record(await response.json())?.workspaces;
    if (!Array.isArray(list)) return { ok: false };
    const options: SwitchOption[] = [];
    for (const value of list) {
      const item = record(value);
      if (!item || typeof item.workspaceKey !== "string" || typeof item.acting !== "boolean") return { ok: false };
      if (!item.acting) options.push({ workspaceKey: item.workspaceKey, label: labelFor(item as unknown as MyWorkspace, options.length) });
    }
    return { ok: true, options };
  } catch {
    return { ok: false };
  }
}

/** Select `workspaceKey`; on success reload the same URL so the page reads again under the new workspace. */
export async function switchWorkspace(
  token: string,
  workspaceKey: string,
  reload: () => void,
  fetchImpl: typeof fetch = fetch,
): Promise<SwitchResult> {
  try {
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
