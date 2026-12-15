import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { WorkspaceSwitchView } from "../components/workspace-switch-notice";
import { loadSwitchOptions, switchWorkspace, SWITCH_COPY } from "./workspace-switch";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const mine = (workspaces: unknown[]) => json({ code: "OK", actingWorkspaceKey: "pilot-own", workspaces, truncated: false });
const own = { workspaceKey: "pilot-own", role: "owner", workspaceName: "Own", ownerDisplayName: "Me", planLabel: null, acting: true };
const shared = { workspaceKey: "pilot-shared1", role: "member", workspaceName: "Acme Finance", ownerDisplayName: "Dana", planLabel: null, acting: false };
const unnamed = { workspaceKey: "pilot-shared2", role: "admin", workspaceName: null, ownerDisplayName: null, planLabel: null, acting: false };

describe("workspace switch: listing", () => {
  it("offers only the other workspaces, by name and role, never by key", async () => {
    const fetchImpl = vi.fn(async () => mine([own, shared, unnamed]));
    const result = await loadSwitchOptions("tok", fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledWith("/api/workspaces/mine", { headers: { authorization: "Bearer tok" } });
    expect(result).toEqual({ ok: true, options: [
      { workspaceKey: "pilot-shared1", label: "Acme Finance (member)" },
      { workspaceKey: "pilot-shared2", label: "Workspace 2 (admin)" },
    ] });
  });

  it("falls back to the owner's name when the workspace has none", async () => {
    const result = await loadSwitchOptions("tok", (async () => mine([{ ...shared, workspaceName: null }])) as unknown as typeof fetch);
    expect(result).toEqual({ ok: true, options: [{ workspaceKey: "pilot-shared1", label: "Dana's workspace (member)" }] });
  });

  it("returns no options when the only workspace is the acting one, and shows nothing", async () => {
    const result = await loadSwitchOptions("tok", (async () => mine([own])) as unknown as typeof fetch);
    expect(result).toEqual({ ok: true, options: [] });
    expect(renderToStaticMarkup(React.createElement(WorkspaceSwitchView, { options: result, selected: "", busy: false, error: null, onSelect() {}, onSwitch() {} }))).toBe("");
  });

  it("reports a failed read, a refusal and a malformed list as unavailable, never as an empty list", async () => {
    for (const fetchImpl of [
      async () => { throw new TypeError("network"); },
      async () => json({ code: "WORKSPACE_MEMBERSHIP_READ_FAILED" }, 503),
      async () => json({ code: "AUTH_REQUIRED" }, 401),
      async () => json({ code: "OK" }),
      async () => mine([{ workspaceKey: "pilot-x" }]),
      async () => new Response("not json", { status: 200 }),
    ]) {
      expect(await loadSwitchOptions("tok", fetchImpl as unknown as typeof fetch)).toEqual({ ok: false });
    }
    const markup = renderToStaticMarkup(React.createElement(WorkspaceSwitchView, { options: { ok: false }, selected: "", busy: false, error: null, onSelect() {}, onSwitch() {} }));
    expect(markup).toContain(SWITCH_COPY.listFailed);
  });
});

describe("workspace switch: selecting", () => {
  it("posts the chosen key and reloads the same URL after a 200", async () => {
    const reload = vi.fn();
    const fetchImpl = vi.fn(async () => json({ code: "WORKSPACE_SELECTED", workspaceKey: "pilot-shared1", role: "member", shared: true }));
    const result = await switchWorkspace("tok", "pilot-shared1", reload, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ ok: true });
    expect(reload).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/workspaces/select");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ workspaceKey: "pilot-shared1" }));
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });

  it("says nothing changed on 403 WORKSPACE_MEMBERSHIP_REQUIRED and does not reload", async () => {
    const reload = vi.fn();
    const result = await switchWorkspace("tok", "pilot-shared1", reload, (async () => json({ code: "WORKSPACE_MEMBERSHIP_REQUIRED" }, 403)) as unknown as typeof fetch);
    expect(result).toEqual({ ok: false, sentence: SWITCH_COPY.notAMember });
    expect(SWITCH_COPY.notAMember).not.toContain("WORKSPACE_MEMBERSHIP_REQUIRED");
    expect(reload).not.toHaveBeenCalled();
  });

  it("answers a lost session with the sign-in sentence, and any other failure with a retry sentence, without reloading", async () => {
    const reload = vi.fn();
    const expired = await switchWorkspace("tok", "pilot-shared1", reload, (async () => json({ code: "AUTH_REQUIRED" }, 401)) as unknown as typeof fetch);
    expect(expired).toEqual({ ok: false, sentence: "Your session has expired. Sign in again." });
    for (const fetchImpl of [
      async () => json({ code: "WORKSPACE_MEMBERSHIP_READ_FAILED" }, 503),
      async () => json({ code: "OK" }, 200),
      async () => new Response("<html>", { status: 502 }),
      async () => { throw new TypeError("network"); },
    ]) {
      expect(await switchWorkspace("tok", "pilot-shared1", reload, fetchImpl as unknown as typeof fetch)).toEqual({ ok: false, sentence: SWITCH_COPY.switchFailed });
    }
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("workspace switch: view", () => {
  const options = { ok: true as const, options: [{ workspaceKey: "pilot-shared1", label: "Acme Finance (member)" }] };
  const view = (props: Partial<Parameters<typeof WorkspaceSwitchView>[0]>) => renderToStaticMarkup(
    React.createElement(WorkspaceSwitchView, { options, selected: "pilot-shared1", busy: false, error: null, onSelect() {}, onSwitch() {}, ...props }));

  it("renders nothing until the list is read", () => {
    expect(view({ options: null })).toBe("");
  });

  it("offers a Switch workspace control that names workspaces and prints no key as text", () => {
    const markup = view({});
    expect(markup).toContain(SWITCH_COPY.button);
    expect(markup).toContain("Acme Finance (member)");
    expect(markup).not.toMatch(/>[^<]*pilot-/);
  });

  it("disables the control while switching and shows a refusal as an alert", () => {
    expect(view({ busy: true })).toMatch(/<button[^>]*disabled/);
    expect(view({ error: SWITCH_COPY.notAMember })).toContain(`role="alert">${SWITCH_COPY.notAMember}`);
  });
});
