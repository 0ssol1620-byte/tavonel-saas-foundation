/*
  WSR PR1 - workspace IA contract baseline (spec 2026-12-18 s3, s3-5, s3-7; Q62).

  The redesigned workspace has four top-level sections (World / Sources / Activity / Settings) over the
  six legacy `?tab=` values, the eleven `/workspace/<surface>` paths and the thirteen command-palette actions
  the product renders today. This module is the one pure table for that mapping:

  - Names only, never grants. `surfaceRequiresDeveloperAccess` mirrors the existing owner/paid gate on
    Connections and Developer tools; the page (`tab === "connections" | "developers"`) and the shell
    (`hasDeveloperAccess`) still enforce it. A URL that names a gated surface through any spelling resolves
    to that same surface and meets the same gate.
  - Unknown segments, tabs and views are dropped, never coerced (`lib/world-lens-url.ts` does the same).
  - Legacy paths keep working. `normalizeWorkspaceLocation` is an idempotent compatibility redirect: it
    rewrites `/workspace?tab=...` and the legacy surface paths to the canonical section URL and keeps every
    other query parameter and the hash (`collection`, `manifest`, `proposal`, `source`, `job`, `corpus`,
    `worldId`, `documentId`, `evidenceId`, `lens`, `object`, `evidence`, `asof`, `rev`, `#activate` ...).
  - Per the 3-PR bundle plan, `/workspace` is not rewritten to `/workspace/world` until the World screen
    absorbs Home (`homeIsWorld`, default false; server redirects are not used because the CSP path rules
    treat `/workspace` and `/workspace/<surface>` differently).

  Provisional names flagged for S0: `?view=plan` and `?view=policy` are the spec's Settings destinations
  ("Plan & usage", "Processing policy") that have no URL today. The existing `/workspace/settings/usage` and
  `/workspace/settings/trust` paths stay valid aliases and are never rewritten (the pricing page and e2e
  link to them). `?view=ai` is the spec's destination for an external AI connection; until Settings has its
  own AI panel it resolves to the existing Ask surface, where "Connect your AI" is rendered, so the existing
  trial AI-access rules (`useTrialAiAccess`) keep deciding what a workspace can open.
*/

export const WORKSPACE_SURFACES = [
  "home",
  "sources",
  "runs",
  "review",
  "changes",
  "world",
  "ask",
  "connections",
  "developer",
  "activity",
  "settings",
] as const;
export type WorkspaceSurface = (typeof WORKSPACE_SURFACES)[number];

export const WORKSPACE_TABS = ["overview", "knowledge", "connections", "developers", "billing", "integrity"] as const;
export type WorkspaceTab = (typeof WORKSPACE_TABS)[number];

export const WORKSPACE_TAB_LABELS: Record<WorkspaceTab, string> = {
  overview: "Overview",
  knowledge: "Knowledge",
  connections: "Connections",
  developers: "Developers",
  billing: "Billing & capacity",
  integrity: "Processing integrity",
};

export const WORKSPACE_SECTIONS = ["world", "sources", "activity", "settings"] as const;
export type WorkspaceSection = (typeof WORKSPACE_SECTIONS)[number];

export const WORKSPACE_SECTION_LABELS: Record<WorkspaceSection, string> = {
  world: "World",
  sources: "Sources",
  activity: "Activity",
  settings: "Settings",
};

export const WORKSPACE_VIEWS = [
  "review",
  "ask",
  "runs",
  "changes",
  "connections",
  "developer",
  "ai",
  "plan",
  "policy",
] as const;
export type WorkspaceView = (typeof WORKSPACE_VIEWS)[number];

/** The three onboarding steps of the first-screen model (spec s4-1). */
export const WORKSPACE_STAGES = ["sources", "build", "ask"] as const;
export type WorkspaceStage = (typeof WORKSPACE_STAGES)[number];

export type WorkspaceTarget = { section: WorkspaceSection; view: WorkspaceView | null };

export type WorkspaceLocation = {
  surface: WorkspaceSurface;
  /** Internal tab the page renders for this surface; page.tsx keeps deciding bodies from it. */
  tab: WorkspaceTab;
  section: WorkspaceSection;
  view: WorkspaceView | null;
  target: WorkspaceTarget;
};

/**
  The page's existing surface -> tab table (was app/workspace/page.tsx SURFACE_TO_TAB, unchanged).
  `tab` is an internal rendering predicate, not the new IA: page.tsx draws Sources only under
  "overview" and Review / Changes / World / Ask only under "knowledge".
*/
export const SURFACE_TO_TAB: Record<WorkspaceSurface, WorkspaceTab> = {
  home: "overview",
  sources: "overview",
  runs: "overview",
  review: "knowledge",
  changes: "knowledge",
  world: "knowledge",
  ask: "knowledge",
  connections: "connections",
  developer: "developers",
  activity: "overview",
  settings: "billing",
};

/** Spec s3-2: where each of the eleven surfaces lives in the four-section IA. */
export const SURFACE_TARGET: Record<WorkspaceSurface, WorkspaceTarget> = {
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
};

/** Spec s3-3: where each of the six legacy `?tab=` values goes. */
export const LEGACY_TAB_TARGET: Record<WorkspaceTab, WorkspaceTarget> = {
  overview: { section: "world", view: null },
  knowledge: { section: "sources", view: null },
  connections: { section: "sources", view: "connections" },
  developers: { section: "settings", view: "developer" },
  billing: { section: "settings", view: "plan" },
  integrity: { section: "settings", view: "policy" },
};

/**
  The surface a legacy `?tab=` renders. This differs from the pre-PR1 page.tsx table in exactly one entry:
  `knowledge` renders the Sources surface here (spec s3-3) where the page used to map it to `world`.
  S0 flagged this as a behaviour change to accept or reverse; the spec is explicit ("knowledge | Sources").
*/
export const LEGACY_TAB_SURFACE: Record<WorkspaceTab, WorkspaceSurface> = {
  overview: "home",
  knowledge: "sources",
  connections: "connections",
  developers: "developer",
  billing: "settings",
  integrity: "settings",
};

/** Which top-level section owns each surface (`data-section` on the shell). */
export const SURFACE_SECTION: Record<WorkspaceSurface, WorkspaceSection> = {
  home: "world",
  world: "world",
  review: "world",
  ask: "world",
  sources: "sources",
  connections: "sources",
  runs: "activity",
  changes: "activity",
  activity: "activity",
  developer: "settings",
  settings: "settings",
};

/** What each section renders for a `?view=` (spec s3-2 / s3-3). `ai` is the compat screen on Ask. */
const SECTION_VIEWS: Record<WorkspaceSection, Partial<Record<WorkspaceView, { surface: WorkspaceSurface; tab?: WorkspaceTab }>>> = {
  world: { review: { surface: "review" }, ask: { surface: "ask" } },
  sources: { connections: { surface: "connections" } },
  activity: { runs: { surface: "runs" }, changes: { surface: "changes" } },
  settings: {
    developer: { surface: "developer" },
    ai: { surface: "ask", tab: "knowledge" },
    plan: { surface: "settings", tab: "billing" },
    policy: { surface: "settings", tab: "integrity" },
  },
};

/** Kept aliases, linked from the pricing page and e2e; they resolve and are never rewritten. */
const SETTINGS_ALIASES: Record<string, { tab: WorkspaceTab; view: WorkspaceView }> = {
  usage: { tab: "billing", view: "plan" },
  trust: { tab: "integrity", view: "policy" },
};

const hasOwn = (object: object, key: string) => Object.hasOwn(object, key);
const SECTION_SET: Record<WorkspaceSection, true> = { world: true, sources: true, activity: true, settings: true };
const isSection = (segment: string | undefined): segment is WorkspaceSection => segment !== undefined && hasOwn(SECTION_SET, segment);
const isSurface = (segment: string | undefined): segment is WorkspaceSurface => segment !== undefined && hasOwn(SURFACE_TO_TAB, segment);
const isTab = (value: string | null): value is WorkspaceTab => value !== null && hasOwn(LEGACY_TAB_TARGET, value);
const segmentsOf = (pathname: string) => pathname.split("/").filter(Boolean);

function viewOf(section: WorkspaceSection, search: string): WorkspaceView | null {
  const value = new URLSearchParams(search).get("view");
  return value !== null && hasOwn(SECTION_VIEWS[section], value) ? (value as WorkspaceView) : null;
}

function resolveSectionView(section: WorkspaceSection, view: WorkspaceView): WorkspaceLocation {
  const mapped = SECTION_VIEWS[section][view] as { surface: WorkspaceSurface; tab?: WorkspaceTab };
  return {
    surface: mapped.surface,
    tab: mapped.tab ?? SURFACE_TO_TAB[mapped.surface],
    section,
    view,
    target: { section, view },
  };
}

function resolveLegacyTab(requested: string | null): WorkspaceLocation {
  const legacy: WorkspaceTab = isTab(requested) ? requested : "overview";
  const surface = LEGACY_TAB_SURFACE[legacy];
  const target = LEGACY_TAB_TARGET[legacy];
  // billing and integrity pick the body inside Settings, so they keep their tab. Every other tab is the
  // surface's own: Sources renders only under tab "overview", so `?tab=knowledge` -> sources carries
  // "overview", not "knowledge".
  const tab: WorkspaceTab = legacy === "billing" || legacy === "integrity" ? legacy : SURFACE_TO_TAB[surface];
  return { surface, tab, section: target.section, view: target.view, target };
}

/**
  The pure replacement for page.tsx's readWorkspaceLocation. A known path segment beats `?tab=`, as it does
  today; `?view=` qualifies a section path (`/workspace/world?view=review`) and never re-routes a legacy
  surface path. Unknown values fall back to Home/overview (the app answers 200, not 404, as it does today).
*/
export function resolveWorkspaceLocation(pathname: string, search: string): WorkspaceLocation {
  const [, segment, detail] = segmentsOf(pathname);
  if (isSurface(segment)) {
    if (detail === undefined && isSection(segment)) {
      const view = viewOf(segment, search);
      if (view !== null) return resolveSectionView(segment, view);
    }
    if (segment === "settings" && detail !== undefined && hasOwn(SETTINGS_ALIASES, detail)) {
      const alias = SETTINGS_ALIASES[detail]!;
      return {
        surface: "settings",
        tab: alias.tab,
        section: "settings",
        view: alias.view,
        target: { section: "settings", view: alias.view },
      };
    }
    return {
      surface: segment,
      tab: SURFACE_TO_TAB[segment],
      section: SURFACE_SECTION[segment],
      view: null,
      target: SURFACE_TARGET[segment],
    };
  }
  const requested = new URLSearchParams(search).get("tab");
  if (segment === undefined && requested === null) {
    // A bare /workspace with ?view= names a World-section view; ?tab= (valid or not) keeps its legacy priority.
    const view = viewOf("world", search);
    if (view !== null) return resolveSectionView("world", view);
  }
  return resolveLegacyTab(requested);
}

/** The canonical path (+ `?view=`) of a destination. */
export function workspaceTargetHref(target: WorkspaceTarget): string {
  return `/workspace/${target.section}${target.view ? `?view=${target.view}` : ""}`;
}

/**
  Compatibility redirect for a workspace URL: returns the canonical URL or the URL itself when it is
  already canonical, is a kept alias, has detail segments (`/workspace/settings/usage|trust`), or is not a
  path this module owns (`/workspace/admin`, `/workspace/compile-plan`, any other app path).

  Idempotent: normalizing the result changes nothing, so a caller that replaces history with it cannot
  loop (`/workspace` <-> `/workspace/world` never fight in either `homeIsWorld` mode). Every other query
  parameter and the hash ride along untouched; a URL that needs no change is returned byte for byte.
*/
export function normalizeWorkspaceLocation(
  location: { pathname: string; search: string; hash?: string },
  options: { homeIsWorld?: boolean } = {},
): { href: string; changed: boolean } {
  const { pathname, search } = location;
  const hash = location.hash ?? "";
  const original = `${pathname}${search}${hash}`;
  const unchanged = { href: original, changed: false };
  const segments = segmentsOf(pathname);
  if (segments[0] !== "workspace") return unchanged;
  const [, segment, detail] = segments;
  const params = new URLSearchParams(search);
  let target: WorkspaceTarget;
  if (segment === undefined) {
    const requested = params.get("tab");
    if (isTab(requested)) target = LEGACY_TAB_TARGET[requested];
    else if (requested === null) target = { section: "world", view: viewOf("world", search) };
    else target = LEGACY_TAB_TARGET.overview;
  } else if (detail !== undefined || !isSurface(segment)) {
    return unchanged;
  } else if (isSection(segment)) {
    target = { section: segment, view: viewOf(segment, search) };
  } else {
    target = SURFACE_TARGET[segment];
  }
  // Home stays at /workspace until the World screen absorbs it (PR-B/PR3).
  const staysHome = !options.homeIsWorld && (
    segment === undefined
      ? target.section === "world" && target.view === null
      : segment === "home"
  );
  const path = staysHome ? "/workspace" : workspaceTargetHref(target).split("?")[0]!;
  const rawView = params.get("view");
  const needsChange = path !== `/${segments.join("/")}` || params.has("tab") || rawView !== target.view;
  if (!needsChange) return unchanged;
  params.delete("tab");
  params.delete("view");
  if (target.view) params.set("view", target.view);
  const href = `${path}${params.size > 0 ? `?${params.toString()}` : ""}${hash}`;
  return { href, changed: href !== original };
}

/* --- Permissions (regression-tested; the server and the existing page/shell checks stay authoritative) --- */

export type WorkspaceAccessSource = "owner" | "paid" | "trial" | "unentitled" | null;

/** Shell gate: only owner and paid see Connections and Developer tools in the rail, More and palette. */
export function hasDeveloperAccess(source: WorkspaceAccessSource): boolean {
  return source === "owner" || source === "paid";
}

/** The two surfaces page.tsx gates by `tab === "connections" | "developers"`, and the shell hides for others. */
export const DEVELOPER_ACCESS_SURFACES: readonly WorkspaceSurface[] = ["connections", "developer"];

export function surfaceRequiresDeveloperAccess(surface: WorkspaceSurface): boolean {
  return surface === "connections" || surface === "developer";
}

/**
  Whether a direct URL may render the surface body. This mirrors the current checks exactly: the page
  prints its access-gate card instead of ConnectionsPanel / DeveloperPanel for every non owner/paid source,
  -- except that Developer tools also opens to a free
  evaluation where trial AI access is on, for its one key -- and renders every other surface's body for any source (Ask's AI setup keeps its own server-driven
  trial/availability rules).
*/
export function canOpenSurface(surface: WorkspaceSurface, source: WorkspaceAccessSource, trialAiAccess = false): boolean {
  if (surface === "developer" && source === "trial" && trialAiAccess) return true;
  return !surfaceRequiresDeveloperAccess(surface) || hasDeveloperAccess(source);
}

/* --- Command palette contract (spec s3-5, s3-7; Q62: 13 actions, 11 non-dev) --- */

export type WorkspacePaletteGroup = "Create" | "Go to" | "Build" | "Help";
export type WorkspacePaletteRunner = "upload" | "docs-quickstart" | "docs-use-with-ai";

export type WorkspacePaletteAction = {
  /** Stable id for the contract table and tests; the shell keys behaviour off it, not off the label. */
  id: string;
  group: WorkspacePaletteGroup;
  label: string;
  hint: string;
  /** Navigation actions go to a surface, exactly as the shell's palette did before PR1. */
  surface?: WorkspaceSurface;
  /** Where the action lands in the four-section IA. */
  target?: WorkspaceTarget;
  /** Non-navigation actions run what the shell already ran (upload picker, docs navigation). */
  runner?: WorkspacePaletteRunner;
  /** Matches the shell's owner/paid gate (11 non-dev actions vs 13 for owner/paid). */
  requiresDeveloperAccess?: boolean;
};

/**
  The thirteen actions app/workspace/page.tsx's shell palette renders today, in the same order, labels,
  groups and hints. PR1 freezes this table; the target palette in spec s3-5 is a PR2 merge, and no
  unobserved action name is invented here.
*/
export const WORKSPACE_PALETTE_ACTIONS: readonly WorkspacePaletteAction[] = [
  { id: "upload-sources", group: "Create", label: "Upload sources", hint: "U", runner: "upload", target: { section: "sources", view: null } },
  { id: "go-home", group: "Go to", label: "Home", hint: "G H", surface: "home", target: SURFACE_TARGET.home },
  { id: "go-knowledge", group: "Go to", label: "Knowledge", hint: "G S", surface: "sources", target: SURFACE_TARGET.sources },
  { id: "go-review", group: "Go to", label: "Review", hint: "G R", surface: "review", target: SURFACE_TARGET.review },
  { id: "go-changes", group: "Go to", label: "Changes", hint: "", surface: "changes", target: SURFACE_TARGET.changes },
  { id: "go-world", group: "Go to", label: "Knowledge graph", hint: "G W", surface: "world", target: SURFACE_TARGET.world },
  { id: "go-ask", group: "Go to", label: "Use with AI", hint: "G A", surface: "ask", target: SURFACE_TARGET.ask },
  { id: "go-activity", group: "Go to", label: "Activity", hint: "C", surface: "activity", target: SURFACE_TARGET.activity },
  { id: "go-settings", group: "Go to", label: "Settings", hint: "", surface: "settings", target: SURFACE_TARGET.settings },
  { id: "go-connections", group: "Build", label: "Connections", hint: "", surface: "connections", target: SURFACE_TARGET.connections, requiresDeveloperAccess: true },
  { id: "go-developer", group: "Build", label: "Developer tools", hint: "", surface: "developer", target: SURFACE_TARGET.developer, requiresDeveloperAccess: true },
  { id: "help-getting-started", group: "Help", label: "Getting started", hint: "", runner: "docs-quickstart" },
  { id: "help-use-results-with-ai", group: "Help", label: "Use results with AI", hint: "", runner: "docs-use-with-ai" },
];

/** The palette's actions for a workspace: 13 for owner/paid, 11 for everyone else (existing gate). */
export function paletteActionsFor(access: { hasDeveloperAccess: boolean }): WorkspacePaletteAction[] {
  return WORKSPACE_PALETTE_ACTIONS.filter((action) => access.hasDeveloperAccess || !action.requiresDeveloperAccess);
}

/** The URL a palette action opens: a docs page for Help actions, the canonical IA URL for surfaces. */
export function paletteActionHref(action: WorkspacePaletteAction): string | null {
  if (action.runner === "docs-quickstart") return "/docs/quickstart";
  if (action.runner === "docs-use-with-ai") return "/docs/use-with-ai";
  if (action.surface) return workspaceTargetHref(SURFACE_TARGET[action.surface]);
  return null;
}

/** The shell's keyboard handler, as the data it acts on (spec s3-5: G H/S/R/W/A, U, C, /). */
export type WorkspaceShortcut = {
  keys: string;
  id: string;
  action: { surface?: WorkspaceSurface; runner?: "upload" | "ask-focus" };
};

export const WORKSPACE_SHORTCUTS: readonly WorkspaceShortcut[] = [
  { keys: "G H", id: "go-home", action: { surface: "home" } },
  { keys: "G S", id: "go-sources", action: { surface: "sources" } },
  { keys: "G R", id: "go-review", action: { surface: "review" } },
  { keys: "G W", id: "go-world", action: { surface: "world" } },
  { keys: "G A", id: "go-ask", action: { surface: "ask" } },
  { keys: "U", id: "upload", action: { runner: "upload" } },
  { keys: "C", id: "go-activity", action: { surface: "activity" } },
  { keys: "/", id: "ask-focus", action: { runner: "ask-focus" } },
];

/** The four top-level destinations the shell can mark a surface with (`data-section`). */
export function sectionForSurface(surface: WorkspaceSurface): WorkspaceSection {
  return SURFACE_SECTION[surface];
}
