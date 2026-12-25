import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  canOpenSurface,
  DEVELOPER_ACCESS_SURFACES,
  hasDeveloperAccess,
  LEGACY_TAB_SURFACE,
  LEGACY_TAB_TARGET,
  normalizeWorkspaceLocation,
  paletteActionHref,
  paletteActionsFor,
  resolveWorkspaceLocation,
  sectionForSurface,
  SURFACE_SECTION,
  SURFACE_TARGET,
  SURFACE_TO_TAB,
  surfaceRequiresDeveloperAccess,
  WORKSPACE_PALETTE_ACTIONS,
  WORKSPACE_SECTION_LABELS,
  WORKSPACE_SECTIONS,
  WORKSPACE_SHORTCUTS,
  WORKSPACE_SURFACES,
  WORKSPACE_TAB_LABELS,
  WORKSPACE_TABS,
  WORKSPACE_VIEWS,
  workspaceTargetHref,
  type WorkspaceAccessSource,
  type WorkspaceSurface,
} from "./workspace-ia";

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const shell = () => source("components/workspace-ultimate-shell.tsx");
const page = () => source("app/workspace/page.tsx");

const parseHref = (href: string) => {
  const url = new URL(href, "https://tavonel.test");
  return { pathname: url.pathname, search: url.search, hash: url.hash };
};

const REQUESTED_SURFACES: WorkspaceSurface[] = [
  "home", "sources", "runs", "review", "changes", "world", "ask", "connections", "developer", "activity", "settings",
];

describe("workspace IA contract tables", () => {
  it("names exactly the four top-level sections World / Sources / Activity / Settings", () => {
    expect(WORKSPACE_SECTIONS).toEqual(["world", "sources", "activity", "settings"]);
    expect(WORKSPACE_SECTION_LABELS).toEqual({ world: "World", sources: "Sources", activity: "Activity", settings: "Settings" });
  });

  it("keeps eleven surfaces and maps each to the spec's canonical destination", () => {
    expect(WORKSPACE_SURFACES).toHaveLength(11);
    expect([...WORKSPACE_SURFACES].sort()).toEqual([...REQUESTED_SURFACES].sort());
    expect(SURFACE_TARGET).toEqual({
      home: { section: "world", view: null },
      sources: { section: "sources", view: null },
      runs: { section: "activity", view: "runs" },
      review: { section: "world", view: "review" },
      changes: { section: "activity", view: "changes" },
      world: { section: "world", view: null },
      ask: { section: "world", view: "ask" },
      connections: { section: "sources", view: "connections" },
      developer: { section: "settings", view: "developer" },
      activity: { section: "activity", view: null },
      settings: { section: "settings", view: null },
    });
    expect(SURFACE_SECTION).toEqual({
      home: "world", world: "world", review: "world", ask: "world",
      sources: "sources", connections: "sources",
      runs: "activity", changes: "activity", activity: "activity",
      developer: "settings", settings: "settings",
    });
  });

  it("freezes the page's internal surface-to-tab predicates and the six legacy tabs", () => {
    expect(SURFACE_TO_TAB).toEqual({
      home: "overview", sources: "overview", runs: "overview",
      review: "knowledge", changes: "knowledge", world: "knowledge", ask: "knowledge",
      connections: "connections", developer: "developers", activity: "overview", settings: "billing",
    });
    expect(WORKSPACE_TABS).toEqual(["overview", "knowledge", "connections", "developers", "billing", "integrity"]);
    expect(WORKSPACE_TAB_LABELS).toEqual({
      overview: "Overview", knowledge: "Knowledge", connections: "Connections",
      developers: "Developers", billing: "Billing & capacity", integrity: "Processing integrity",
    });
    expect(LEGACY_TAB_TARGET).toEqual({
      overview: { section: "world", view: null },
      knowledge: { section: "sources", view: null },
      connections: { section: "sources", view: "connections" },
      developers: { section: "settings", view: "developer" },
      billing: { section: "settings", view: "plan" },
      integrity: { section: "settings", view: "policy" },
    });
    expect(LEGACY_TAB_SURFACE).toEqual({
      overview: "home",
      // Spec s3-3: knowledge -> Sources. The pre-PR1 page mapped it to world; the only changed entry.
      knowledge: "sources",
      connections: "connections",
      developers: "developer",
      billing: "settings",
      integrity: "settings",
    });
  });
});

describe("workspace location resolution (legacy and canonical URLs)", () => {
  it("resolves all eleven legacy /workspace/<surface> paths", () => {
    for (const surface of REQUESTED_SURFACES) {
      const location = resolveWorkspaceLocation(`/workspace/${surface}`, "");
      expect(location, surface).toEqual({
        surface,
        tab: SURFACE_TO_TAB[surface],
        section: SURFACE_SECTION[surface],
        view: null,
        target: SURFACE_TARGET[surface],
      });
      expect(sectionForSurface(surface)).toBe(SURFACE_SECTION[surface]);
    }
  });

  it("resolves the six legacy ?tab= values through the spec mapping", () => {
    const expected: Record<string, { surface: WorkspaceSurface; tab: string; view: string | null }> = {
      overview: { surface: "home", tab: "overview", view: null },
      knowledge: { surface: "sources", tab: "overview", view: null },
      connections: { surface: "connections", tab: "connections", view: "connections" },
      developers: { surface: "developer", tab: "developers", view: "developer" },
      billing: { surface: "settings", tab: "billing", view: "plan" },
      integrity: { surface: "settings", tab: "integrity", view: "policy" },
    };
    for (const tab of WORKSPACE_TABS) {
      const location = resolveWorkspaceLocation("/workspace", `?tab=${tab}`);
      expect(location.surface, tab).toBe(expected[tab]!.surface);
      expect(location.tab, tab).toBe(expected[tab]!.tab);
      expect(location.view, tab).toBe(expected[tab]!.view);
      expect(location.target, tab).toEqual(LEGACY_TAB_TARGET[tab]);
      expect(location.section, tab).toBe(LEGACY_TAB_TARGET[tab].section);
    }
    // An unknown segment still falls back to the requested legacy tab, as the page's old reader did.
    expect(resolveWorkspaceLocation("/workspace/unknown", "?tab=billing")).toMatchObject({ surface: "settings", tab: "billing", view: "plan" });
  });

  it("drops unknown surfaces, tabs and views instead of coercing them", () => {
    expect(resolveWorkspaceLocation("/workspace/not-a-surface", "")).toMatchObject({ surface: "home", tab: "overview", view: null });
    expect(resolveWorkspaceLocation("/workspace", "?tab=retired")).toMatchObject({ surface: "home", tab: "overview", view: null });
    expect(resolveWorkspaceLocation("/workspace", "?tab=connectionss")).toMatchObject({ surface: "home", tab: "overview", view: null });
    expect(resolveWorkspaceLocation("/workspace/world", "?view=retired")).toMatchObject({ surface: "world", tab: "knowledge", view: null });
    expect(resolveWorkspaceLocation("/workspace/sources", "?view=review")).toMatchObject({ surface: "sources", tab: "overview", view: null });
    expect(resolveWorkspaceLocation("/workspace/review", "?view=ask")).toMatchObject({ surface: "review", tab: "knowledge", view: null });
    expect(resolveWorkspaceLocation("/workspace/settings", "?view=retired")).toMatchObject({ surface: "settings", tab: "billing", view: null });
  });

  it("resolves the canonical four-section ?view= URLs and the kept settings aliases", () => {
    const cases: Array<[string, string, Partial<ReturnType<typeof resolveWorkspaceLocation>>]> = [
      ["/workspace/world", "", { surface: "world", tab: "knowledge", section: "world", view: null }],
      ["/workspace/sources", "", { surface: "sources", tab: "overview", section: "sources", view: null }],
      ["/workspace/activity", "", { surface: "activity", tab: "overview", section: "activity", view: null }],
      ["/workspace/settings", "", { surface: "settings", tab: "billing", section: "settings", view: null }],
      ["/workspace/world", "?view=review", { surface: "review", tab: "knowledge", section: "world", view: "review" }],
      ["/workspace/world", "?view=ask", { surface: "ask", tab: "knowledge", section: "world", view: "ask" }],
      ["/workspace/activity", "?view=runs", { surface: "runs", tab: "overview", section: "activity", view: "runs" }],
      ["/workspace/activity", "?view=changes", { surface: "changes", tab: "knowledge", section: "activity", view: "changes" }],
      ["/workspace/sources", "?view=connections", { surface: "connections", tab: "connections", section: "sources", view: "connections" }],
      ["/workspace/settings", "?view=developer", { surface: "developer", tab: "developers", section: "settings", view: "developer" }],
      // External AI connection (spec s3-2) resolves to the existing Connect your AI screen on Ask.
      ["/workspace/settings", "?view=ai", { surface: "ask", tab: "knowledge", section: "settings", view: "ai" }],
      ["/workspace/settings", "?view=plan", { surface: "settings", tab: "billing", section: "settings", view: "plan" }],
      ["/workspace/settings", "?view=policy", { surface: "settings", tab: "integrity", section: "settings", view: "policy" }],
      // Kept aliases linked from pricing and e2e.
      ["/workspace/settings/usage", "", { surface: "settings", tab: "billing", section: "settings", view: "plan" }],
      ["/workspace/settings/trust", "", { surface: "settings", tab: "integrity", section: "settings", view: "policy" }],
      ["/workspace/settings/trust", "?view=developer", { surface: "settings", tab: "integrity", section: "settings", view: "policy" }],
      // A path segment beats ?tab=, as it did before PR1.
      ["/workspace/sources", "?tab=billing", { surface: "sources", tab: "overview", section: "sources", view: null }],
      ["/workspace/ask", "?tab=overview", { surface: "ask", tab: "knowledge", section: "world", view: null }],
    ];
    for (const [pathname, search, expected] of cases) {
      expect(resolveWorkspaceLocation(pathname, search), `${pathname}${search}`).toMatchObject(expected);
    }
    expect(WORKSPACE_VIEWS).toHaveLength(9);
  });
});

describe("workspace compatibility redirect (normalizeWorkspaceLocation)", () => {
  it("rewrites legacy tabs and surface paths to canonical section URLs", () => {
    const cases: Array<[string, string]> = [
      ["/workspace?tab=overview", "/workspace"],
      ["/workspace?tab=knowledge", "/workspace/sources"],
      ["/workspace?tab=connections", "/workspace/sources?view=connections"],
      ["/workspace?tab=developers", "/workspace/settings?view=developer"],
      ["/workspace?tab=billing", "/workspace/settings?view=plan"],
      ["/workspace?tab=integrity", "/workspace/settings?view=policy"],
      ["/workspace/home", "/workspace"],
      ["/workspace/home?collection=c1", "/workspace?collection=c1"],
      ["/workspace/review?collection=c1&manifest=sha256%3Aaa#activate", "/workspace/world?collection=c1&manifest=sha256%3Aaa&view=review#activate"],
      ["/workspace/ask?collection=c1", "/workspace/world?collection=c1&view=ask"],
      ["/workspace/runs", "/workspace/activity?view=runs"],
      ["/workspace/changes?proposal=p1", "/workspace/activity?proposal=p1&view=changes"],
      ["/workspace/connections?source=s1", "/workspace/sources?source=s1&view=connections"],
      ["/workspace/developer", "/workspace/settings?view=developer"],
      ["/workspace?view=ask", "/workspace/world?view=ask"],
      ["/workspace?view=review&collection=c1", "/workspace/world?collection=c1&view=review"],
      // ?tab= keeps its legacy priority over ?view= on the bare path.
      ["/workspace?tab=overview&view=ask", "/workspace"],
      ["/workspace?tab=billing&view=ask", "/workspace/settings?view=plan"],
      // Unknown values are dropped.
      ["/workspace?tab=retired", "/workspace"],
      ["/workspace/world?view=retired", "/workspace/world"],
      ["/workspace/activity?view=retired", "/workspace/activity"],
      ["/workspace/settings/usage?tab=billing", "/workspace/settings/usage?tab=billing"],
    ];
    for (const [input, expected] of cases) {
      const { pathname, search, hash } = parseHref(input);
      expect(normalizeWorkspaceLocation({ pathname, search, hash }), input).toEqual({ href: expected, changed: expected !== input });
    }
  });

  it("leaves canonical URLs, kept aliases, detail paths and other routes untouched", () => {
    for (const href of [
      "/workspace",
      "/workspace/world",
      "/workspace/world?view=review&lens=graph&object=o1",
      "/workspace/sources?view=connections",
      "/workspace/activity?view=runs",
      "/workspace/settings?view=developer",
      "/workspace/settings?view=ai",
      "/workspace/settings?view=plan",
      "/workspace/settings/usage",
      "/workspace/settings/entry/usage",
      "/workspace/settings/trust?x=1#y",
      "/workspace/admin",
      "/workspace/compile-plan",
      "/workspace/google-drive-access",
      "/pricing",
      "/",
      "/workspace/world?view=review",
    ]) {
      const { pathname, search, hash } = parseHref(href);
      expect(normalizeWorkspaceLocation({ pathname, search, hash }), href).toEqual({ href, changed: false });
    }
  });

  it("is idempotent, loop-free and destination-preserving for every legacy spelling", () => {
    const inputs = [
      "/workspace", "/workspace/", "/workspace?tab=overview", "/workspace?tab=knowledge",
      "/workspace?tab=connections", "/workspace?tab=developers", "/workspace?tab=billing", "/workspace?tab=integrity",
      "/workspace/home", "/workspace/sources", "/workspace/runs", "/workspace/review", "/workspace/changes",
      "/workspace/world", "/workspace/ask", "/workspace/connections", "/workspace/developer", "/workspace/activity", "/workspace/settings",
      "/workspace/review?collection=collection-1&manifest=sha256%3Aabc#activate",
      "/workspace/ask?collection=collection-1&worldId=w1&documentId=d1&evidenceId=e1&source=s1&job=j1&corpus=k1&proposal=p1&lens=graph&object=o1&evidence=ev1&asof=sha256%3Adef&rev=3",
      "/workspace/settings/usage", "/workspace/settings/trust", "/workspace/admin", "/pricing",
    ];
    for (const input of inputs) {
      const { pathname, search, hash } = parseHref(input);
      const first = normalizeWorkspaceLocation({ pathname, search, hash });
      const rewritten = parseHref(first.href);
      const second = normalizeWorkspaceLocation(rewritten);
      expect(second, input).toEqual({ href: first.href, changed: false });
      // The compatibility redirect never changes which screen the URL opens (homeIsWorld stays false).
      const before = resolveWorkspaceLocation(pathname, search);
      const after = resolveWorkspaceLocation(rewritten.pathname, rewritten.search);
      expect({ surface: after.surface, tab: after.tab }, input).toEqual({ surface: before.surface, tab: before.tab });
    }
  });

  it("keeps every identifier and the hash while rewriting", () => {
    const input = parseHref("/workspace/ask?collection=collection-1&manifest=sha256%3Aabc&worldId=w1&documentId=d1&evidenceId=e1&source=s1&job=j1&corpus=k1&proposal=p1&lens=graph&object=o1&evidence=ev1&asof=sha256%3Adef&rev=3#activate");
    const { href, changed } = normalizeWorkspaceLocation(input);
    expect(changed).toBe(true);
    const url = new URL(href, "https://tavonel.test");
    expect(url.pathname).toBe("/workspace/world");
    expect(url.searchParams.get("view")).toBe("ask");
    expect(url.hash).toBe("#activate");
    for (const [key, value] of Object.entries({
      collection: "collection-1", manifest: "sha256:abc", worldId: "w1", documentId: "d1", evidenceId: "e1",
      source: "s1", job: "j1", corpus: "k1", proposal: "p1", lens: "graph", object: "o1", evidence: "ev1", asof: "sha256:def", rev: "3",
    })) {
      expect(url.searchParams.get(key), key).toBe(value);
    }
  });

  it("normalizes /workspace to /workspace/world only when homeIsWorld is on, with no mutual rewrite", () => {
    const home = parseHref("/workspace");
    const world = parseHref("/workspace/world");
    expect(normalizeWorkspaceLocation(home, { homeIsWorld: true })).toEqual({ href: "/workspace/world", changed: true });
    expect(normalizeWorkspaceLocation(parseHref("/workspace/world"), { homeIsWorld: true })).toEqual({ href: "/workspace/world", changed: false });
    expect(normalizeWorkspaceLocation(parseHref("/workspace/home?collection=c1"), { homeIsWorld: true })).toEqual({ href: "/workspace/world?collection=c1", changed: true });
    expect(normalizeWorkspaceLocation(parseHref("/workspace?tab=overview"), { homeIsWorld: true })).toEqual({ href: "/workspace/world", changed: true });
    expect(normalizeWorkspaceLocation(world, { homeIsWorld: false })).toEqual({ href: "/workspace/world", changed: false });
    expect(normalizeWorkspaceLocation(home, { homeIsWorld: false })).toEqual({ href: "/workspace", changed: false });
    const once = normalizeWorkspaceLocation(home, { homeIsWorld: true });
    expect(normalizeWorkspaceLocation(parseHref(once.href), { homeIsWorld: true }).changed).toBe(false);
  });
});

describe("permission and entitlement regression", () => {
  const sources: WorkspaceAccessSource[] = ["owner", "paid", "trial", "unentitled", null];

  it("gates exactly Connections and Developer tools to owner and paid", () => {
    expect(hasDeveloperAccess("owner")).toBe(true);
    expect(hasDeveloperAccess("paid")).toBe(true);
    for (const access of ["trial", "unentitled", null] as const) expect(hasDeveloperAccess(access)).toBe(false);
    expect([...DEVELOPER_ACCESS_SURFACES]).toEqual(["connections", "developer"]);
    for (const surface of WORKSPACE_SURFACES) {
      const gated = surface === "connections" || surface === "developer";
      expect(surfaceRequiresDeveloperAccess(surface), surface).toBe(gated);
      // Matches page.tsx's body gate exactly: only tabs "connections" and "developers" are gated there.
      expect(SURFACE_TO_TAB[surface] === "connections" || SURFACE_TO_TAB[surface] === "developers", surface).toBe(gated);
      for (const access of sources) {
        expect(canOpenSurface(surface, access), `${surface} ${access}`).toBe(gated ? hasDeveloperAccess(access) : true);
      }
    }
  });

  it("keeps the gate on every URL spelling of the gated surfaces", () => {
    const spellings: Array<[string, string, WorkspaceSurface]> = [
      ["/workspace/connections", "", "connections"],
      ["/workspace", "?tab=connections", "connections"],
      ["/workspace/sources", "?view=connections", "connections"],
      ["/workspace/developer", "", "developer"],
      ["/workspace", "?tab=developers", "developer"],
      ["/workspace/settings", "?view=developer", "developer"],
    ];
    for (const [pathname, search, expected] of spellings) {
      const legacy = resolveWorkspaceLocation(pathname, search);
      expect(legacy.surface, `${pathname}${search}`).toBe(expected);
      for (const access of ["trial", "unentitled", null] as const) expect(canOpenSurface(legacy.surface, access), `${pathname}${search} ${access}`).toBe(false);
      for (const access of ["owner", "paid"] as const) expect(canOpenSurface(legacy.surface, access), `${pathname}${search} ${access}`).toBe(true);
      // The compatibility redirect lands on a URL that resolves to the same gated surface.
      const canonical = normalizeWorkspaceLocation(parseHref(`${pathname}${search}`));
      const redirected = parseHref(canonical.href);
      expect(resolveWorkspaceLocation(redirected.pathname, redirected.search).surface, `${pathname}${search} -> ${canonical.href}`).toBe(expected);
    }
    // External AI connection lives on Ask (not the owner/paid gate): trial AI access stays the server's call.
    expect(resolveWorkspaceLocation("/workspace/settings", "?view=ai").surface).toBe("ask");
    expect(canOpenSurface("ask", "trial")).toBe(true);
  });

  it("leaves the existing page and shell gate expressions in place", () => {
    expect(page().match(/accessSource !== "owner" && accessSource !== "paid"/g) ?? []).toHaveLength(2);
    expect(shell()).toContain('const hasDeveloperAccess = access?.source === "owner" || access?.source === "paid";');
    expect(shell()).toContain("paletteActionsFor({ hasDeveloperAccess })");
    expect(shell()).toContain('hasDeveloperAccess || (trialDeveloper && item.surface === "developer") || !["connections", "developer"].includes(item.surface)');
    // s56 F1: only Developer tools, only a free evaluation, only where trial AI access is on.
    expect(canOpenSurface("developer", "trial", true)).toBe(true);
    expect(canOpenSurface("connections", "trial", true)).toBe(false);
    expect(canOpenSurface("developer", "unentitled", true)).toBe(false);
  });
});

describe("command palette, shortcuts and shell wiring", () => {
  it("freezes thirteen actions, eleven when the workspace is not owner/paid", () => {
    expect(WORKSPACE_PALETTE_ACTIONS).toHaveLength(13);
    expect(new Set(WORKSPACE_PALETTE_ACTIONS.map((action) => action.id)).size).toBe(13);
    expect(new Set(WORKSPACE_PALETTE_ACTIONS.map((action) => action.label)).size).toBe(13);
    expect(WORKSPACE_PALETTE_ACTIONS.map((action) => action.label)).toEqual([
      "Upload sources", "Home", "Knowledge", "Review", "Changes", "Knowledge graph",
      "Use with AI", "Activity", "Settings", "Connections", "Developer tools",
      "Getting started", "Use results with AI",
    ]);
    expect(WORKSPACE_PALETTE_ACTIONS.map((action) => action.group)).toEqual([
      "Create", "Go to", "Go to", "Go to", "Go to", "Go to", "Go to", "Go to", "Go to", "Build", "Build", "Help", "Help",
    ]);
    expect(WORKSPACE_PALETTE_ACTIONS.map((action) => action.hint)).toEqual([
      "U", "G H", "G S", "G R", "", "G W", "G A", "C", "", "", "", "", "",
    ]);
    const standard = paletteActionsFor({ hasDeveloperAccess: false });
    const owner = paletteActionsFor({ hasDeveloperAccess: true });
    expect(standard).toHaveLength(11);
    expect(owner).toHaveLength(13);
    expect(standard.filter((action) => action.requiresDeveloperAccess)).toEqual([]);
    expect(owner.filter((action) => action.requiresDeveloperAccess).map((action) => action.label)).toEqual(["Connections", "Developer tools"]);
    expect(owner.filter((action) => action.requiresDeveloperAccess).map((action) => action.target)).toEqual([
      { section: "sources", view: "connections" },
      { section: "settings", view: "developer" },
    ]);
  });

  it("maps every palette action to its destination or runner and keeps the same order", () => {
    for (const action of WORKSPACE_PALETTE_ACTIONS) {
      if (action.surface) {
        expect(action.target, action.id).toEqual(SURFACE_TARGET[action.surface]);
        expect(paletteActionHref(action), action.id).toBe(workspaceTargetHref(SURFACE_TARGET[action.surface]));
      }
    }
    expect(paletteActionHref(WORKSPACE_PALETTE_ACTIONS.find((action) => action.id === "upload-sources")!)).toBeNull();
    expect(paletteActionHref(WORKSPACE_PALETTE_ACTIONS.find((action) => action.id === "help-getting-started")!)).toBe("/docs/quickstart");
    expect(paletteActionHref(WORKSPACE_PALETTE_ACTIONS.find((action) => action.id === "help-use-results-with-ai")!)).toBe("/docs/use-with-ai");
    expect(WORKSPACE_PALETTE_ACTIONS.find((action) => action.id === "upload-sources")!.runner).toBe("upload");
  });

  it("keeps the eight existing keyboard shortcuts", () => {
    expect(WORKSPACE_SHORTCUTS.map((shortcut) => shortcut.keys)).toEqual(["G H", "G S", "G R", "G W", "G A", "U", "C", "/"]);
    expect(WORKSPACE_SHORTCUTS.find((shortcut) => shortcut.keys === "G H")!.action.surface).toBe("home");
    expect(WORKSPACE_SHORTCUTS.find((shortcut) => shortcut.keys === "G S")!.action.surface).toBe("sources");
    expect(WORKSPACE_SHORTCUTS.find((shortcut) => shortcut.keys === "G R")!.action.surface).toBe("review");
    expect(WORKSPACE_SHORTCUTS.find((shortcut) => shortcut.keys === "G W")!.action.surface).toBe("world");
    expect(WORKSPACE_SHORTCUTS.find((shortcut) => shortcut.keys === "G A")!.action.surface).toBe("ask");
    expect(WORKSPACE_SHORTCUTS.find((shortcut) => shortcut.keys === "C")!.action.surface).toBe("activity");
    expect(WORKSPACE_SHORTCUTS.find((shortcut) => shortcut.keys === "U")!.action.runner).toBe("upload");
    expect(WORKSPACE_SHORTCUTS.find((shortcut) => shortcut.keys === "/")!.action.runner).toBe("ask-focus");
    expect(shell()).toContain('({ h: "home", s: "sources", w: "world", r: "review", a: "ask" } as const)');
  });

  it("keeps every surface reachable from the shell and every existing More action", () => {
    const text = shell();
    expect(text).toContain('aria-label="More workspace tools"');
    expect(text).toContain("moreItems.map");
    // Ten of the eleven surfaces are named in the rail or in More; Runs has no rail row today and is reached
    // through the page's own surface branch and the compile/activity actions, exactly as before PR1.
    for (const surface of WORKSPACE_SURFACES.filter((surface) => surface !== "runs")) expect(text, surface).toContain(`surface: "${surface}"`);
    for (const moreSurface of ["review", "changes", "world", "connections", "developer", "activity", "settings"]) {
      expect(text.slice(text.indexOf("const MORE_ITEMS"), text.indexOf("export const SURFACE_TITLES")), moreSurface).toContain(`surface: "${moreSurface}"`);
    }
    expect(page()).toContain('{surface === "runs" ? (');
    expect(text).toContain("data-section={sectionForSurface(surface)}");
    expect(text).toContain("data-stage={stage ?? undefined}");
    expect(text).toContain('import { paletteActionHref, paletteActionsFor, sectionForSurface');
    expect(page()).toContain("resolveWorkspaceLocation(window.location.pathname, window.location.search)");
    expect(page()).toContain("normalizeWorkspaceLocation({");
    expect(page()).toContain('url.searchParams.delete("view");');
    expect(page()).not.toContain("const LEGACY_TAB_TO_SURFACE");
  });
});
