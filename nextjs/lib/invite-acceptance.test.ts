import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loginUrlForWorkspace, readWorkspaceNextParam } from "@/lib/login-next";
import {
  acceptInvite,
  buildInviteUrl,
  forgetInviteToken,
  INVITE_PATH,
  parseInviteInput,
  readInviteToken,
  recallInviteToken,
  rememberInviteToken,
} from "@/lib/invite-acceptance";

const TOKEN = "A".repeat(40) + "_-9";
const session = async () => "session-token";

const answer = (status: number, body: unknown) =>
  vi.fn(async (_path: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));

afterEach(() => vi.unstubAllGlobals());

describe("invitation link", () => {
  it("carries the token in the fragment, not in anything sent to the server", () => {
    const url = new URL(buildInviteUrl("https://app.example", TOKEN));
    expect(url.pathname).toBe(INVITE_PATH);
    expect(url.search).toBe("");
    expect(readInviteToken(url.search, url.hash)).toBe(TOKEN);
  });

  it("also reads ?token=", () => {
    expect(readInviteToken(`?token=${TOKEN}`, "")).toBe(TOKEN);
    expect(readInviteToken("", "")).toBeNull();
  });

  it("accepts a pasted token or link and nothing else", () => {
    expect(parseInviteInput(`  ${TOKEN}\n`)).toBe(TOKEN);
    expect(parseInviteInput(buildInviteUrl("https://app.example", TOKEN))).toBe(TOKEN);
    expect(parseInviteInput(`https://app.example${INVITE_PATH}?token=${TOKEN}`)).toBe(TOKEN);
    expect(parseInviteInput(TOKEN.slice(1))).toBeNull();
    expect(parseInviteInput("https://app.example/workspace/invite")).toBeNull();
    expect(parseInviteInput("")).toBeNull();
  });

  it("sends a signed-out invitee to /login and back to the invite page", () => {
    const login = new URL(loginUrlForWorkspace(INVITE_PATH, ""), "https://app.example");
    expect(readWorkspaceNextParam(login.search)).toBe(INVITE_PATH);
  });

  it("holds the token across sign-in, and survives blocked storage", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", { sessionStorage: {
      setItem: (key: string, value: string) => store.set(key, value),
      getItem: (key: string) => store.get(key) ?? null,
      removeItem: (key: string) => store.delete(key),
    } });
    rememberInviteToken(TOKEN);
    expect(recallInviteToken()).toBe(TOKEN);
    forgetInviteToken();
    expect(recallInviteToken()).toBeNull();
    vi.stubGlobal("window", {});
    expect(() => { rememberInviteToken(TOKEN); forgetInviteToken(); }).not.toThrow();
    expect(recallInviteToken()).toBeNull();
  });
});

describe("acceptInvite", () => {
  it("posts the token with the bearer and returns the membership", async () => {
    const fetchImpl = answer(200, { code: "INVITE_ACCEPTED", membership: { workspaceKey: "pilot-abc", role: "member" } });
    await expect(acceptInvite(session, TOKEN, fetchImpl as unknown as typeof fetch))
      .resolves.toEqual({ ok: true, workspaceKey: "pilot-abc", role: "member" });
    const [path, init] = fetchImpl.mock.calls[0]!;
    expect(path).toBe("/api/workspace-invites/accept");
    expect(init).toMatchObject({ method: "POST", headers: { authorization: "Bearer session-token" } });
    expect(JSON.parse(String(init!.body))).toEqual({ token: TOKEN });
  });

  it.each([
    [404, "WORKSPACE_INVITE_NOT_FOUND", /No invitation matches/],
    [409, "WORKSPACE_INVITE_EXPIRED", /expired/],
    [409, "WORKSPACE_INVITE_CONSUMED", /already been used/],
    [409, "WORKSPACE_INVITE_NOT_ACTIVE", /no longer active/],
    [403, "WORKSPACE_INVITE_IDENTITY_MISMATCH", /different email address/],
    [402, "WORKSPACE_SEAT_LIMIT_REACHED", /no free seat/],
    [503, "WORKSPACE_INVITE_ACCEPT_FAILED", /Try again/],
  ])("explains %s %s", async (status, code, sentence) => {
    const result = await acceptInvite(session, TOKEN, answer(status, { code }) as unknown as typeof fetch);
    expect(result).toMatchObject({ ok: false, code, status });
    expect(result.ok ? "" : result.sentence).toMatch(sentence);
  });

  it("does not post without a session", async () => {
    const fetchImpl = vi.fn();
    await expect(acceptInvite(async () => null, TOKEN, fetchImpl)).resolves.toMatchObject({ ok: false, code: "AUTH_REQUIRED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports a network failure and a malformed success as failures", async () => {
    const down = vi.fn(async () => { throw new TypeError("offline"); });
    await expect(acceptInvite(session, TOKEN, down)).resolves.toMatchObject({ ok: false, code: "NETWORK_UNAVAILABLE" });
    await expect(acceptInvite(session, TOKEN, answer(200, { code: "INVITE_ACCEPTED" }) as unknown as typeof fetch))
      .resolves.toMatchObject({ ok: false });
  });
});

describe("wiring", () => {
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

  it("the admin panel offers the invitation link built for this origin", () => {
    expect(source("../app/enterprise/workspace-membership-panel.tsx")).toContain("buildInviteUrl(window.location.origin, created.token)");
  });

  it("the page strips the token from the address and redirects a signed-out visitor", () => {
    const page = source("../app/workspace/invite/page.tsx");
    expect(page).toContain("window.history.replaceState");
    expect(page).toContain("window.location.replace(signInUrl())");
  });
});
