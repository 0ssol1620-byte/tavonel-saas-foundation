import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loginUrlForWorkspace,
  readWorkspaceNextParam,
  rememberWorkspaceNext,
  safeWorkspaceNext,
  takeWorkspaceNext,
} from "@/lib/login-next";
import { resumeDestination } from "@/lib/recipe-intent";

/** The workspace routes a signed-out visitor can land on (11 surfaces, settings aliases, standalone pages, deep links). */
const WORKSPACE_ROUTES: Array<[pathname: string, search: string]> = [
  ["/workspace", ""],
  ["/workspace", "?tab=billing"],
  ["/workspace", "?collection=col_1&manifest=abc"],
  ["/workspace/home", ""],
  ["/workspace/sources", ""],
  ["/workspace/runs", "?job=job_9"],
  ["/workspace/review", "?collection=c&manifest=m"],
  ["/workspace/changes", ""],
  ["/workspace/world", "?view=review"],
  ["/workspace/world", "?lens=entities&object=o1&asof=2026-12-01"],
  ["/workspace/ask", ""],
  ["/workspace/connections", ""],
  ["/workspace/developer", ""],
  ["/workspace/activity", ""],
  ["/workspace/settings", ""],
  ["/workspace/settings/usage", ""],
  ["/workspace/settings/trust", ""],
  ["/workspace/admin", ""],
  ["/workspace/google-drive-access", "?state=x"],
  ["/workspace/compile-plan/sha256-abc123", ""],
  ["/workspace/sources", "?source=s1&documentId=d1"],
  ["/workspace/world", "?q=a%26b%3Dc&x=%E2%9C%93"],
];

function nextOf(loginUrl: string) {
  const url = new URL(loginUrl, "https://app.example");
  expect(url.pathname).toBe("/login");
  return url.searchParams.get("next");
}

describe("W01: /login?next preserves the workspace destination", () => {
  it("covers 22 workspace routes", () => {
    expect(WORKSPACE_ROUTES).toHaveLength(22);
  });

  it.each(WORKSPACE_ROUTES)("keeps %s%s through /login?next=", (pathname, search) => {
    const login = loginUrlForWorkspace(pathname, search);
    expect(login.startsWith("/login?next=")).toBe(true);
    // Round trip: what /login reads back is exactly where the visitor was going.
    expect(nextOf(login)).toBe(`${pathname}${search}`);
    expect(readWorkspaceNextParam(new URL(login, "https://app.example").search)).toBe(`${pathname}${search}`);
    // And it is never collapsed to the bare workspace unless that is where they were.
    if (`${pathname}${search}` !== "/workspace") expect(login).not.toBe("/login?next=%2Fworkspace");
  });

  it("drops the fragment (it never reaches a server and is not a path)", () => {
    expect(safeWorkspaceNext("/workspace/world?view=review#activate")).toBe("/workspace/world?view=review");
  });
});

describe("W01: only same-origin /workspace paths are accepted (no open redirect)", () => {
  const rejected = [
    "https://evil.example/workspace",
    "http://evil.example",
    "//evil.example",
    "//evil.example/workspace",
    "///evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "/workspace\\..\\evil",
    "/workspace/\\evil.example",
    "javascript:alert(1)",
    "data:text/html,x",
    "/\t/evil.example",
    "/workspace\n//evil.example",
    "/workspace\r\nSet-Cookie: x=1",
    "/workspace\u0000",
    "workspace",
    "evil.example/workspace",
    "/login",
    "/pricing?checkout=observer_access",
    "/api/anything",
    "/",
    "",
    "checkout",
    "recipe",
    "/workspaces",
    "/workspace.evil.example",
    "/workspace@evil.example",
    "/workspace/../login",
    "/workspace/%2e%2e/login",
    "/workspace/%2E%2E/%2E%2E/evil",
    "/workspace/..%2f..%2fevil",
    "/workspace/%5Cevil.example",
    "/workspace//evil.example",
    "/workspace/%2F%2Fevil.example",
    "/workspace/%zz",
    `/workspace/${"a".repeat(3000)}`,
  ];

  it.each(rejected)("rejects %j", (value) => {
    expect(safeWorkspaceNext(value)).toBeNull();
  });

  it("rejects non-strings", () => {
    for (const value of [null, undefined, 0, {}, [], ["/workspace"], true]) expect(safeWorkspaceNext(value)).toBeNull();
  });

  it("returns a path that always starts with /workspace and is never an absolute or protocol-relative URL", () => {
    for (const value of ["/workspace", "/workspace/", "/workspace?x=1", "/workspace/sources?next=//evil.example", "/workspace/settings/usage"]) {
      const safe = safeWorkspaceNext(value);
      expect(safe, value).not.toBeNull();
      expect(safe!.startsWith("/workspace")).toBe(true);
      expect(safe!.startsWith("//")).toBe(false);
      expect(new URL(safe!, "https://app.example").origin).toBe("https://app.example");
    }
  });

  it("a hostile query value stays inside the query: it does not change where the redirect goes", () => {
    const safe = safeWorkspaceNext("/workspace/sources?next=https://evil.example&r=//evil.example");
    expect(safe).toBe("/workspace/sources?next=https://evil.example&r=//evil.example");
    expect(new URL(safe!, "https://app.example").origin).toBe("https://app.example");
  });

  it("falls back to the bare workspace when the page asked for is not safe", () => {
    expect(nextOf(loginUrlForWorkspace("//evil.example", ""))).toBe("/workspace");
    expect(nextOf(loginUrlForWorkspace("/pricing", ""))).toBe("/workspace");
  });

  it("readWorkspaceNextParam ignores the checkout and recipe arrivals and anything unsafe", () => {
    expect(readWorkspaceNextParam("?next=checkout&offer=observer_access")).toBeNull();
    expect(readWorkspaceNextParam("?next=recipe&recipe=x")).toBeNull();
    expect(readWorkspaceNextParam("?next=https%3A%2F%2Fevil.example")).toBeNull();
    expect(readWorkspaceNextParam("?next=%2F%2Fevil.example")).toBeNull();
    expect(readWorkspaceNextParam("")).toBeNull();
    expect(readWorkspaceNextParam("?next=%2Fworkspace%2Fworld%3Fview%3Dreview")).toBe("/workspace/world?view=review");
  });
});

describe("W01: resumeDestination", () => {
  it("returns to the preserved workspace page when nothing else is held", () => {
    expect(resumeDestination({ checkout: null, recipe: null, workspace: "/workspace/world?view=review" })).toBe("/workspace/world?view=review");
    expect(resumeDestination({ checkout: null, recipe: null })).toBe("/workspace");
    expect(resumeDestination({ checkout: null, recipe: null, workspace: null })).toBe("/workspace");
  });

  it("re-validates the value: a tampered one cannot redirect off-site", () => {
    for (const bad of ["https://evil.example", "//evil.example", "/login", "javascript:alert(1)", "/workspace/../x"]) {
      expect(resumeDestination({ checkout: null, recipe: null, workspace: bad })).toBe("/workspace");
    }
  });

  it("keeps checkout's precedence over the workspace destination", () => {
    expect(resumeDestination({ checkout: "observer_access", recipe: null, workspace: "/workspace/sources" })).toBe("/pricing?checkout=observer_access");
    expect(resumeDestination({ checkout: "observer_access", ownerBillingExempt: true, recipe: null, workspace: "/workspace/sources" })).toBe("/workspace/sources");
  });
});

describe("W01: the sessionStorage hop", () => {
  const store = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");

  beforeEach(() => {
    store.clear();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        sessionStorage: {
          getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
          setItem: (key: string, value: string) => void store.set(key, value),
          removeItem: (key: string) => void store.delete(key),
        },
      },
    });
  });

  afterEach(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else delete (globalThis as { window?: unknown }).window;
  });

  it("holds the destination across the round trip and clears it on read", () => {
    expect(rememberWorkspaceNext("/workspace/runs?job=job_9")).toBe(true);
    expect(takeWorkspaceNext()).toBe("/workspace/runs?job=job_9");
    expect(takeWorkspaceNext()).toBeNull();
  });

  it("refuses to store an unsafe value", () => {
    expect(rememberWorkspaceNext("https://evil.example")).toBe(false);
    expect(store.size).toBe(0);
    expect(takeWorkspaceNext()).toBeNull();
  });

  it("re-validates on read, so tampered storage cannot redirect", () => {
    store.set("tavonel.workspace-next", "https://evil.example/workspace");
    expect(takeWorkspaceNext()).toBeNull();
    expect(store.size).toBe(0);
  });

  it("reports false and returns null when storage is blocked", () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { sessionStorage: { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } } },
    });
    expect(rememberWorkspaceNext("/workspace/sources")).toBe(false);
    expect(takeWorkspaceNext()).toBeNull();
  });
});
