import { readFileSync } from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import WorkspaceSwitchNotice, { WorkspaceSwitchView } from "../components/workspace-switch-notice";
import { WORKSPACE_KEY_PATTERN as SERVER_KEY_PATTERN } from "./acting-workspace";
import { loadSwitchOptions, switchWorkspace, SWITCH_COPY, WORKSPACE_KEY_PATTERN } from "./workspace-switch";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const mine = (workspaces: unknown[]) => json({ code: "OK", actingWorkspaceKey: "pilot-own", workspaces, truncated: false });
const own = { workspaceKey: "pilot-own", role: "owner", workspaceName: "Own", ownerDisplayName: "Me", planLabel: null, acting: true };
const shared = { workspaceKey: "pilot-shared1", role: "member", workspaceName: "Acme Finance", ownerDisplayName: "Dana", planLabel: null, acting: false };
const unnamed = { workspaceKey: "pilot-shared2", role: "admin", workspaceName: null, ownerDisplayName: null, planLabel: null, acting: false };
const token = () => vi.fn(async () => "tok");

describe("workspace switch: listing", () => {
  it("offers only the other workspaces, by name and role, never by key", async () => {
    const fetchImpl = vi.fn(async () => mine([own, shared, unnamed]));
    const getToken = token();
    const result = await loadSwitchOptions(getToken, fetchImpl as unknown as typeof fetch);
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith("/api/workspaces/mine", { headers: { authorization: "Bearer tok" } });
    expect(result).toEqual({ ok: true, options: [
      { workspaceKey: "pilot-shared1", label: "Acme Finance (member)" },
      { workspaceKey: "pilot-shared2", label: "Workspace (admin)" },
    ] });
  });

  it("falls back to the owner's name when the workspace has none", async () => {
    const result = await loadSwitchOptions(token(), (async () => mine([{ ...shared, workspaceName: null }])) as unknown as typeof fetch);
    expect(result).toEqual({ ok: true, options: [{ workspaceKey: "pilot-shared1", label: "Dana's workspace (member)" }] });
  });

  it("tells two workspaces with the same name and role apart with a number, in list order, without a key", async () => {
    const twin = { ...shared, workspaceKey: "pilot-shared9" };
    const third = { ...shared, workspaceKey: "pilot-shared10" };
    const result = await loadSwitchOptions(token(), (async () => mine([own, shared, twin, third, { ...unnamed, role: "member" }, { ...unnamed, workspaceKey: "pilot-shared3", role: "member" }])) as unknown as typeof fetch);
    expect(result).toEqual({ ok: true, options: [
      { workspaceKey: "pilot-shared1", label: "Acme Finance (member)" },
      { workspaceKey: "pilot-shared9", label: "Acme Finance (member) (2)" },
      { workspaceKey: "pilot-shared10", label: "Acme Finance (member) (3)" },
      { workspaceKey: "pilot-shared2", label: "Workspace (member)" },
      { workspaceKey: "pilot-shared3", label: "Workspace (member) (2)" },
    ] });
  });

  it("returns no options when the only workspace is the acting one, and shows nothing", async () => {
    const result = await loadSwitchOptions(token(), (async () => mine([own])) as unknown as typeof fetch);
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
      async () => mine([{ ...shared, acting: undefined }]),
      async () => mine([{ ...shared, acting: "no" }]),
      async () => mine([{ ...shared, role: 3 }]),
      async () => mine([{ ...shared, workspaceName: 7 }]),
      async () => mine([{ ...shared, workspaceKey: "not-a-key" }]),
      async () => mine([{ ...shared, workspaceKey: "pilot-" + "x".repeat(17) }]),
      async () => new Response("not json", { status: 200 }),
    ]) {
      expect(await loadSwitchOptions(token(), fetchImpl as unknown as typeof fetch)).toEqual({ ok: false });
    }
    const markup = renderToStaticMarkup(React.createElement(WorkspaceSwitchView, { options: { ok: false }, selected: "", busy: false, error: null, onSelect() {}, onSwitch() {} }));
    expect(markup).toContain(SWITCH_COPY.listFailed);
    expect(markup).toContain('role="status"');
  });

  it("is unavailable, and sends no request, when there is no session token or reading it fails", async () => {
    const fetchImpl = vi.fn(async () => mine([own, shared]));
    expect(await loadSwitchOptions(async () => null, fetchImpl as unknown as typeof fetch)).toEqual({ ok: false });
    expect(await loadSwitchOptions(async () => { throw new Error("no client"); }, fetchImpl as unknown as typeof fetch)).toEqual({ ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("workspace switch: selecting", () => {
  it("posts the chosen key and reloads the same URL after a 200", async () => {
    const reload = vi.fn();
    const getToken = token();
    const fetchImpl = vi.fn(async () => json({ code: "WORKSPACE_SELECTED", workspaceKey: "pilot-shared1", role: "member", shared: true }));
    const result = await switchWorkspace(getToken, "pilot-shared1", reload, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ ok: true });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(getToken).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/workspaces/select");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ workspaceKey: "pilot-shared1" }));
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });

  it("says nothing changed on 403 WORKSPACE_MEMBERSHIP_REQUIRED and does not reload", async () => {
    const reload = vi.fn();
    const result = await switchWorkspace(token(), "pilot-shared1", reload, (async () => json({ code: "WORKSPACE_MEMBERSHIP_REQUIRED" }, 403)) as unknown as typeof fetch);
    expect(result).toEqual({ ok: false, sentence: SWITCH_COPY.notAMember });
    expect(SWITCH_COPY.notAMember).not.toContain("WORKSPACE_MEMBERSHIP_REQUIRED");
    expect(reload).not.toHaveBeenCalled();
  });

  it("answers a lost session with the sign-in sentence, and any other failure with a retry sentence, without reloading", async () => {
    const reload = vi.fn();
    const expired = await switchWorkspace(token(), "pilot-shared1", reload, (async () => json({ code: "AUTH_REQUIRED" }, 401)) as unknown as typeof fetch);
    expect(expired).toEqual({ ok: false, sentence: "Your session has expired. Sign in again." });
    for (const fetchImpl of [
      async () => json({ code: "WORKSPACE_MEMBERSHIP_READ_FAILED" }, 503),
      async () => json({ code: "OK" }, 200),
      async () => new Response("<html>", { status: 502 }),
      async () => { throw new TypeError("network"); },
    ]) {
      expect(await switchWorkspace(token(), "pilot-shared1", reload, fetchImpl as unknown as typeof fetch)).toEqual({ ok: false, sentence: SWITCH_COPY.switchFailed });
    }
    expect(reload).not.toHaveBeenCalled();
  });

  it("answers no session with the sign-in sentence and sends nothing", async () => {
    const reload = vi.fn();
    const fetchImpl = vi.fn(async () => json({ code: "WORKSPACE_SELECTED" }));
    expect(await switchWorkspace(async () => null, "pilot-shared1", reload, fetchImpl as unknown as typeof fetch)).toEqual({ ok: false, sentence: "Your session has expired. Sign in again." });
    expect(await switchWorkspace(async () => { throw new Error("no client"); }, "pilot-shared1", reload, fetchImpl as unknown as typeof fetch)).toEqual({ ok: false, sentence: SWITCH_COPY.switchFailed });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("refuses a key that is not a workspace key before any request", async () => {
    const getToken = token();
    const fetchImpl = vi.fn(async () => json({ code: "WORKSPACE_SELECTED" }));
    for (const key of ["", "own", "pilot-", "pilot-a b", "pilot-" + "x".repeat(17)]) {
      expect(await switchWorkspace(getToken, key, vi.fn(), fetchImpl as unknown as typeof fetch)).toEqual({ ok: false, sentence: SWITCH_COPY.switchFailed });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(getToken).not.toHaveBeenCalled();
  });

  it("checks the key with the same pattern the server uses", () => {
    expect(WORKSPACE_KEY_PATTERN.source).toBe(SERVER_KEY_PATTERN.source);
    expect(WORKSPACE_KEY_PATTERN.flags).toBe(SERVER_KEY_PATTERN.flags);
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

  it("keeps an empty polite status line in place, so the result is announced when it arrives", () => {
    expect(view({})).toMatch(/<p role="status" aria-live="polite"><\/p>/);
  });

  it("disables the control and marks it busy while switching, and announces that it is working", () => {
    const markup = view({ busy: true });
    expect(markup).toMatch(/<button[^>]*disabled/);
    expect(markup).toMatch(/<button[^>]*aria-busy="true"/);
    expect(markup).toMatch(/<select[^>]*disabled/);
    expect(markup).toContain(`aria-live="polite">${SWITCH_COPY.working}</p>`);
    expect(view({})).toMatch(/<button[^>]*aria-busy="false"/);
    expect(view({})).not.toMatch(/<button[^>]*disabled/);
  });

  it("announces a refusal in the polite status line, not as an alert", () => {
    const markup = view({ error: SWITCH_COPY.notAMember });
    expect(markup).toContain(`<p role="status" aria-live="polite">${SWITCH_COPY.notAMember}</p>`);
    expect(markup).not.toContain('role="alert"');
  });

  it("uses plain wording: nothing says the page is acting", () => {
    for (const sentence of Object.values(SWITCH_COPY)) expect(sentence).not.toMatch(/\bacting\b/i);
  });
});

describe("workspace switch: the standing offer in the workspace shell", () => {
  const view = (props: Partial<Parameters<typeof WorkspaceSwitchView>[0]>) => renderToStaticMarkup(React.createElement(WorkspaceSwitchView, {
    options: { ok: true, options: [{ workspaceKey: "pilot-shared1", label: "Acme Finance (member)" }] },
    selected: "pilot-shared1", busy: false, error: null, onSelect() {}, onSwitch() {}, ...props,
  }));

  it("uses wording that claims no missing record", () => {
    const markup = view({ ambient: true });
    expect(markup).toContain(SWITCH_COPY.ambientHeading);
    expect(markup).not.toContain(SWITCH_COPY.heading);
    expect(markup).toContain(SWITCH_COPY.button);
  });

  it("says nothing when the list cannot be read or there is no other workspace", () => {
    expect(view({ ambient: true, options: { ok: false } })).toBe("");
    expect(view({ ambient: true, options: { ok: true, options: [] } })).toBe("");
  });

  // No DOM runner here and effects do not run in static markup, so the wiring is pinned in the source.
  it("is mounted by the shell, after bootstrap, on Home and Knowledge", () => {
    const shell = readFileSync(new URL("../components/workspace-ultimate-shell.tsx", import.meta.url), "utf8");
    expect(shell).toContain('import WorkspaceSwitchNotice from "@/components/workspace-switch-notice";');
    expect(shell).toContain('access && (surface === "home" || surface === "sources")');
    expect(shell).toContain("<WorkspaceSwitchNotice ambient getToken={readSessionToken} />");
  });
});

describe("workspace switch: notice", () => {
  it("renders nothing on first render and does not read the session token until it loads or is pressed", () => {
    const getToken = token();
    expect(renderToStaticMarkup(React.createElement(WorkspaceSwitchNotice, { getToken }))).toBe("");
    expect(getToken).not.toHaveBeenCalled();
  });
});
