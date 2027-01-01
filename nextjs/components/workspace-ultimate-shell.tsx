"use client";

import Link from "next/link";
import {
  Activity, Braces, CircleHelp, Command, EyeOff, FileStack, GitCompareArrows, Home, Inbox, LogOut, Network, Plug, RefreshCw, Search, Settings, Upload, X,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import Logomark from "@/components/logomark";
import { useDialogFocus } from "@/components/world-visual/use-dialog-focus";
import WorkspaceSwitchNotice from "@/components/workspace-switch-notice";
import { useTrialAiAccess } from "@/components/workspace/connect-ai-panel";
import type { ResumeAccess } from "@/lib/checkout-intent";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";
import { failureSentence } from "@/lib/workspace-failure-copy";
import styles from "@/app/workspace/workspace-ultimate.module.css";
// WO-WS-2: <main> carries the V34 token layer's `.site`, so the workspace sheets can read every --v34-* name.
import v34 from "@/components/v34/tokens.module.css";
import { Screen } from "@/components/v34/ui/screen";
import { homeWorldScreenStatus, type WorkspaceWorlds } from "@/app/workspace/screen-status";
import type { WorkspaceMode } from "@/lib/workspace-onboarding";
import { paletteActionHref, paletteActionsFor, sectionForSurface, type WorkspacePaletteAction, type WorkspaceStage, type WorkspaceSurface } from "@/lib/workspace-ia";

// The surface union lives in the pure IA contract (lib/workspace-ia.ts) and is re-exported here so every
// existing `from "@/components/workspace-ultimate-shell"` import keeps its type.
export type { WorkspaceSurface };

/*
  `rail` marks the surfaces the condensed mobile rail shows. It used to be decided by counting
  positions in CSS (`.nav > div:nth-child(1), (2), (4), (5), :last-child`), so inserting a row
  anywhere near the top silently pushed the surface that had been fifth off mobile altogether.
  Naming the five here means a new row changes the rail only when someone says it should.
*/
type NavItem = { surface: WorkspaceSurface; label: string; icon: typeof Home; shortcut?: string; secondary?: boolean; mobileLabel?: string; rail?: boolean };
const NAV_ITEMS: NavItem[] = [
  { surface: "home", label: "Home", icon: Home, shortcut: "G H", rail: true },
  { surface: "sources", label: "Knowledge", icon: FileStack, shortcut: "G S", rail: true },
  { surface: "ask", label: "Use with AI", icon: CircleHelp, shortcut: "G A", rail: true },
];
const MORE_ITEMS: NavItem[] = [
  { surface: "review", label: "Review", icon: GitCompareArrows, shortcut: "G R" },
  { surface: "changes", label: "Changes", icon: Inbox },
  { surface: "world", label: "Knowledge graph", icon: Network, shortcut: "G W" },
  { surface: "connections", label: "Connections", icon: Plug, secondary: true },
  { surface: "developer", label: "Developer tools", icon: Braces, secondary: true },
  { surface: "activity", label: "Activity", icon: Activity, secondary: true },
  { surface: "settings", label: "Settings", icon: Settings, secondary: true },
];

/*
  BQ-020: the state hero belongs to Home. Every other surface opens on its own content under a
  single h1, so Knowledge, Review, the graph, Ask, Connections and Settings stop opening on a
  copy of Home.

  The headings are the rail's own words rather than a second vocabulary: whatever the nav row
  says, the heading says, so no surface is called two things in one viewport (BQ-025).
*/
export const SURFACE_TITLES: Record<WorkspaceSurface, string> = {
  home: "Home",
  sources: "Knowledge",
  runs: "Runs",
  review: "Review",
  changes: "Changes",
  world: "Knowledge graph",
  ask: "Use with AI",
  connections: "Connections",
  developer: "Developer tools",
  activity: "Activity",
  settings: "Settings",
};

/** A free evaluation's allowance as bootstrap sends it: totals for the evaluation, not what is left. */
export type TrialLimits = { files: number; pages: number; worlds: number; pagesLeft?: number };
/** What else the bootstrap said: the trial allowance, or the code a refused bootstrap answered with (null for a network failure). */
export type AccessDetail = {
  limits: TrialLimits | null;
  failure: { code: string | null; status: number } | null;
  /** Why bootstrap started no free evaluation, as the server's code. */
  trialRefusal?: string | null;
};

type AccessSummary = {
  source: "owner" | "paid" | "trial" | "unentitled";
  accessPlan: "observer_access" | "studio_access" | null;
  billingExempt: boolean;
  expiresAt: string | null;
  limits: TrialLimits | null;
  customerDataEnabled: boolean;
  /** Sent with an open workspace: a qualification grant processes files but is never billable. */
  processingStage?: "production" | "qualification" | null;
};
/** The v2 bootstrap's reason a closed workspace is closed; absent from v1, where it stays null. */
export type SourcePendingReason = "terms_acceptance_required" | "release_pending" | "workspace_refused";
const SOURCE_PENDING_REASONS: readonly string[] = ["terms_acceptance_required", "release_pending", "workspace_refused"];

type Props = {
  surface: WorkspaceSurface;
  children: ReactNode;
  headerAction: ReactNode;
  activeRevision: number | null;
  /** What the state sentence was derived from, so the tag cannot say more than it. */
  stateMode: WorkspaceMode;
  candidateReady: boolean;
  reviewCount: number | null;
  activityCount: number;
  stateTitle: string;
  stateDescription: string;
  /** One line of counted facts under the state sentence; omitted on a first run. */
  stateFacts?: string;
  /** The workspace's own listing of active Worlds, so the Home tag does not mistake "this collection has none" for "the workspace has none". */
  activeWorlds?: WorkspaceWorlds;
  /*
    D6/BQ-023: a workspace with no sources opens on the drop box, and nothing competes with it
    above the fold. The page turns the hero off for that one case and carries the h1 on the box
    itself, so the surface still has exactly one.
  */
  stateHero?: boolean;
  nextAction: { label: string; surface?: WorkspaceSurface; run?: () => void };
  /** The access source from /api/access/bootstrap, so the page can gate surface bodies the same way the rail is gated. */
  onAccess?: (source: AccessSummary["source"] | null, customerDataEnabled: boolean | null, sourcePending: SourcePendingReason | null, resume: ResumeAccess | null, detail?: AccessDetail) => void;
  /** Changing this re-runs the bootstrap read, e.g. after the owner records the processing terms. */
  accessEpoch?: number;
  /** First-screen stage from lib/workspace-first-screen (pure; on the page from real server state). PR1 marks it on the shell; the Visible stepper is PR-B/PR3. */
  stage?: WorkspaceStage | null;
  onNavigate: (surface: WorkspaceSurface) => void;
  onUpload: () => void;
  onRefresh: () => void;
  onSignOut: () => void;
};

/*
  useDialogFocus as a child, because its effect IS the lifecycle: it records
  document.activeElement as the opener on mount and returns focus there on cleanup. Called up in
  the shell it would run once at page load with an empty ref and never fire again; mounted inside
  the panel it runs on open and cleans up on close, however the palette was closed.

  It renders nothing, so the panel keeps its focus order and the search input is still the first
  focusable element in it -- which is why the separate focus-the-input effect could go rather than
  be reordered: claiming the first focusable IS focusing that input, and one mechanism that does
  both cannot get the two out of order the way ask-overlay.tsx did.
*/
function PaletteFocus({ panel }: { panel: RefObject<HTMLElement | null> }) {
  useDialogFocus(panel);
  return null;
}

const readSessionToken = async () => {
  const client = getSupabaseBrowserClient();
  const { data } = client ? await client.auth.getSession() : { data: { session: null } };
  return data.session?.access_token ?? null;
};

export default function WorkspaceUltimateShell({
  surface, children, headerAction, activeRevision, stateMode, candidateReady, reviewCount, activityCount,
  stateTitle, stateDescription, stateFacts, activeWorlds, stateHero = true, nextAction, onAccess, accessEpoch = 0, stage = null, onNavigate, onUpload, onRefresh, onSignOut,
}: Props) {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [query, setQuery] = useState("");
  /* FINAL_WEB §41: hide filenames, page text, labels and answers while status stays visible. */
  const [privacyMode, setPrivacyMode] = useState(false);
  const [access, setAccess] = useState<AccessSummary | null>(null);
  const [sourcePending, setSourcePending] = useState<SourcePendingReason | null>(null);
  const [trialRefusal, setTrialRefusal] = useState<string | null>(null);
  const pendingGo = useRef(false);
  const paletteRef = useRef<HTMLElement>(null);
  const moreRef = useRef<HTMLDetailsElement>(null);

  useEffect(() => { if (moreRef.current) moreRef.current.open = false; }, [surface]);
  useEffect(() => {
    const close = (event: PointerEvent) => {
      if (event.target instanceof Node && moreRef.current && !moreRef.current.contains(event.target)) moreRef.current.open = false;
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, []);
  const hasDeveloperAccess = access?.source === "owner" || access?.source === "paid";
  // A free evaluation reaches Developer tools (its one read-only key) where trial AI access is on; never Connections.
  const trialDeveloper = useTrialAiAccess() && access?.source === "trial";
  const moreItems = MORE_ITEMS.filter((item) => hasDeveloperAccess || (trialDeveloper && item.surface === "developer") || !["connections", "developer"].includes(item.surface));

  useEffect(() => {
    let current = true;
    void (async () => {
      const client = getSupabaseBrowserClient();
      const { data } = client ? await client.auth.getSession() : { data: { session: null } };
      const token = data.session?.access_token;
      if (!token) { if (current) onAccess?.(null, null, null, null, { limits: null, failure: { code: "AUTH_REQUIRED", status: 401 } }); return; }
      const response = await fetch("/api/access/bootstrap", {
        method: "POST",
        credentials: "same-origin",
        headers: { authorization: `Bearer ${token}` },
      });
      const body = await response.json().catch(() => null) as { access?: AccessSummary; sourcePending?: unknown; code?: unknown; trialRefusal?: unknown } | null;
      if (current && response.ok && body?.access) {
        const reason = !body.access.customerDataEnabled && SOURCE_PENDING_REASONS.includes(body.sourcePending as string)
          ? body.sourcePending as SourcePendingReason
          : null;
        setAccess(body.access);
        setSourcePending(reason);
        const refusal = typeof body.trialRefusal === "string" ? body.trialRefusal : null;
        setTrialRefusal(refusal);
        const { source, billingExempt, processingStage } = body.access;
        const customerDataEnabled = body.access.customerDataEnabled === true;
        // P2-29: what a held checkout needs to know, read from the same bootstrap and nothing else.
        onAccess?.(source, customerDataEnabled, reason, {
          source, billingExempt: billingExempt === true, customerDataEnabled, sourcePending: reason,
          processingStage: processingStage === "production" || processingStage === "qualification" ? processingStage : null,
        }, { limits: body.access.limits ?? null, failure: null, trialRefusal: refusal });
      // WO-FIRST5-P1 (#9): a refused bootstrap keeps its code, so the page can say what it was instead of "Refresh".
      } else if (current) onAccess?.(null, null, null, null, { limits: null, failure: { code: typeof body?.code === "string" ? body.code : null, status: response.status } });
    })().catch(() => { if (current) onAccess?.(null, null, null, null, { limits: null, failure: { code: null, status: 0 } }); });
    return () => { current = false; };
    // onAccess is the page's handler; bootstrap runs once per mount and again only when the page
    // bumps accessEpoch, never because a handler identity changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accessEpoch]);

  const navItems = useMemo(
    () => NAV_ITEMS.filter((item) => hasDeveloperAccess || (trialDeveloper && item.surface === "developer") || !["connections", "developer"].includes(item.surface)),
    [hasDeveloperAccess, trialDeveloper],
  );

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const editing = target?.matches("input, textarea, select, [contenteditable='true']");
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault(); setPaletteOpen((open) => !open); return;
      }
      if (event.key === "Escape") {
        setPaletteOpen(false); pendingGo.current = false;
        if (moreRef.current?.open) { moreRef.current.open = false; moreRef.current.querySelector("summary")?.focus(); }
        return;
      }
      if (!editing && event.key === "?") { event.preventDefault(); setPaletteOpen(true); return; }
      if (editing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.toLowerCase() === "g") {
        pendingGo.current = true; window.setTimeout(() => { pendingGo.current = false; }, 900); return;
      }
      const key = event.key.toLowerCase();
      if (pendingGo.current) {
        pendingGo.current = false;
        const targetSurface = ({ h: "home", s: "sources", w: "world", r: "review", a: "ask" } as const)[key];
        if (targetSurface) { event.preventDefault(); onNavigate(targetSurface); }
        return;
      }
      if (key === "u") { event.preventDefault(); onUpload(); }
      else if (key === "c") { event.preventDefault(); onNavigate("activity"); }
      else if (key === "/") { event.preventDefault(); onNavigate("ask"); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onNavigate, onUpload]);

  const runAction = (action: { surface?: WorkspaceSurface; run?: () => void }) => {
    setPaletteOpen(false);
    if (action.surface) onNavigate(action.surface); else action.run?.();
  };

  /*
    The palette speaks the rail's language. It used to say Sources / Review queue / Active
    World / Ask with citations / Compile activity while the rail said Knowledge / Review /
    Knowledge graph / Use with AI / Activity -- the same five places under two names.

    WSR PR1: the thirteen actions (eleven for non-owner/paid) are the frozen contract in
    lib/workspace-ia.ts WORKSPACE_PALETTE_ACTIONS; the same owner/paid gate filters the two
    Build actions, as it did inline before.
  */
  const paletteActions = paletteActionsFor({ hasDeveloperAccess })
    .filter((item) => item.label.toLowerCase().includes(query.toLowerCase()))
    .map((action: WorkspacePaletteAction) => {
      const href = paletteActionHref(action);
      return {
        group: action.group,
        label: action.label,
        hint: action.hint,
        surface: action.surface,
        run: action.runner === "upload" ? onUpload : href !== null ? () => window.location.assign(href) : undefined,
      };
    });

  const moveRailFocus = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-rail-item]")].filter((item) => item.getClientRects().length > 0);
    const current = buttons.indexOf(document.activeElement as HTMLElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    buttons[(current + delta + buttons.length) % buttons.length]?.focus();
  };

  const trialDays = access?.source === "trial" && access.expiresAt
    ? Math.max(0, Math.ceil((Date.parse(access.expiresAt) - Date.now()) / 86_400_000))
    : null;

  return (
    <main id="main" className={`workspace one-path-workspace ${styles.shell} ${v34.site}`} data-surface={surface} data-section={sectionForSurface(surface)} data-stage={stage ?? undefined} data-privacy={privacyMode} data-access={access?.source ?? "unknown"} tabIndex={-1}>
      <aside className={styles.rail} aria-label="Workspace navigation" onKeyDown={moveRailFocus}>
        <Link href="/" className={styles.brand} aria-label="TAVONEL home"><Logomark size={23} /></Link>
        <nav className={styles.nav}>
          {navItems.map((item, index) => {
            const Icon = item.icon;
            const beginsSecondary = item.secondary && !navItems[index - 1]?.secondary;
            return (
              <div key={item.surface} data-mobile-rail={item.rail ? "" : undefined} className={beginsSecondary ? styles.secondaryStart : undefined}>
                <button type="button" data-rail-item aria-current={surface === item.surface ? "page" : undefined}
                  className={surface === item.surface ? styles.current : undefined} onClick={() => onNavigate(item.surface)}
                  title={item.shortcut ? `${item.label} (${item.shortcut})` : item.label}>
                  <Icon size={17} aria-hidden="true" />
                  <span data-mobile-label={item.mobileLabel}>{item.label}</span>
                  {item.surface === "review" && reviewCount ? <b>{reviewCount}</b> : null}
                </button>
              </div>
            );
          })}
          <div data-mobile-rail="">
            <details className="one-path-more" ref={moreRef}>
              <summary data-rail-item aria-label="More workspace tools"><Settings size={17} aria-hidden="true" /><span>More</span></summary>
              <div className="one-path-more-panel" aria-label="More workspace tools">
                <p className="eyebrow">Tools and settings</p>
                {moreItems.map((item) => {
                  const Icon = item.icon;
                  return <button key={item.surface} type="button" data-rail-item
                    aria-current={surface === item.surface ? "page" : undefined}
                    onClick={() => { if (moreRef.current) moreRef.current.open = false; onNavigate(item.surface); }}>
                    <Icon size={16} aria-hidden="true" /><span>{item.label}</span>
                    {item.surface === "review" && reviewCount ? <b>{reviewCount}</b> : null}
                  </button>;
                })}
                {/*
                  BQ-026: this session group used to live in the rail footer, which the bottom
                  bar below 1024px hides -- so a phone had no sign-out and no way back out of
                  privacy mode. It lives in the one panel that exists at every width instead of
                  being duplicated into a second place that can drift from this one.
                */}
                <div className="one-path-more-session">
                  <p className="eyebrow">This session</p>
                  <button type="button" data-rail-item aria-pressed={privacyMode} onClick={() => setPrivacyMode((value) => !value)}>
                    <EyeOff size={16} aria-hidden="true" /><span>{privacyMode ? "Show content" : "Hide content"}</span>
                  </button>
                  <button type="button" data-rail-item onClick={() => { if (moreRef.current) moreRef.current.open = false; onRefresh(); }}>
                    <RefreshCw size={16} aria-hidden="true" /><span>Refresh</span>
                  </button>
                  <button type="button" data-rail-item onClick={onSignOut}>
                    <LogOut size={16} aria-hidden="true" /><span>Sign out</span>
                  </button>
                </div>
              </div>
            </details>
          </div>
        </nav>
      </aside>

      <section className={`workspace-body ${styles.body}`}>
        <header className={styles.topbar}>
          {/* BQ-094: the mark stays in the top bar at every width. Below 1024px the rail (and
              with it the rail's brand) becomes a bottom bar, and the workspace lost its only
              sign of whose product it is. It is also the way out to the site, so below 1024px it is the
              home link (44px target); from 1024px up the rail's brand is that link and this copy folds. */}
          <div className={styles.workspaceIdentity}>
            <Link href="/" className={styles.identityMark} aria-label="TAVONEL home"><Logomark size={20} /></Link>
            <strong>Knowledge workspace</strong>
          </div>
          {activeRevision !== null ? <button type="button" className={styles.topStatus} onClick={() => onNavigate("world")}><small>Published</small><b>v{activeRevision}</b></button> : null}
          {candidateReady ? <button type="button" className={styles.topStatus} data-review="" onClick={() => onNavigate("review")}>{reviewCount ? null : <small>Needs your review</small>}<b>{reviewCount ? `${reviewCount} ${reviewCount === 1 ? "reason" : "reasons"} to review` : "New version"}</b></button> : null}
          <button type="button" className={styles.commandButton} aria-label="Search workspace commands" aria-haspopup="dialog" aria-expanded={paletteOpen} onClick={() => setPaletteOpen(true)}><Search size={15} aria-hidden="true" /><span>Search / Command</span><kbd>Ctrl K</kbd></button>
          <div className={styles.headerAction}>{headerAction}</div>
        </header>

        {access?.source === "unentitled" && trialRefusal ? (
          <div className={styles.accessStrip} role="status">
            <div><strong>Workspace ready</strong><span>No free evaluation</span></div>
            <p>{failureSentence(trialRefusal, 403)}</p>
            <Link href="/contact">Contact us</Link>
          </div>
        ) : access?.source === "unentitled" ? (
          <div className={styles.accessStrip} role="status">
            {/* FUNNEL-SIGNED-IN #5: before consent the one missing step is the terms, which the card
                below offers, so the strip says that instead of "cannot be processed". */}
            <div><strong>Workspace ready</strong><span>{access.customerDataEnabled ? "No active plan" : sourcePending === "workspace_refused" ? "Source processing unavailable" : sourcePending === "terms_acceptance_required" ? "One step left" : "Source access pending"}</span></div>
            <p>{access.customerDataEnabled
              ? "No evaluation or paid compute access is active."
              : sourcePending === "workspace_refused"
                ? "Files cannot be processed in this workspace. Explore a complete public example below."
                : sourcePending === "terms_acceptance_required"
                  ? "Accept the processing terms below to work with your own files."
                  : "Your files cannot be processed here yet. Explore a complete public example below."}</p>
            <Link href={access.customerDataEnabled ? "/pricing" : "/explore"}>{access.customerDataEnabled ? "View access options" : "Explore example"}</Link>
          </div>
        ) : access?.source === "trial" ? (
          <div className={styles.accessStrip} role="status">
            <div><strong>Free evaluation</strong><span>{trialDays} day{trialDays === 1 ? "" : "s"} remaining</span></div>
            <p>{access.limits ? `${access.limits.files} files · ${access.limits.pages} pages · ${access.limits.worlds} World` : "Bounded evaluation access"}</p>
            {/* FUNNEL-SIGNED-IN #3: the upgrade ask belongs at a limit or after the first answer, not in
                the first second of the trial, so the strip keeps only a quiet way to the plans. */}
            <Link className={styles.quietLink} href="/pricing">Plans</Link>
          </div>
        ) : access?.source === "owner" ? (
          /* BQ-133: the strip used to print "billing exempt" for every owner. The exemption is a
             field on the access record, so it is read rather than asserted. */
          <div className={styles.ownerStrip}><span className="state-label">OWNER</span><p>Full workspace access{access.billingExempt ? " · not billed" : ""}</p></div>
        ) : null}

        <div className={`workspace-content ${styles.content}`}>
          {surface === "home" && stateHero ? (
            /* WO-WS-4: the state is the Home screen -- its tag is which World is active, its foot the counted facts. */
            <Screen title="Overview" status={homeWorldScreenStatus(activeRevision, stateMode, activeWorlds)} foot={stateFacts}
              bodyClassName={styles.stateHero} aria-labelledby="workspace-state-title"
              data-activity={activityCount > 0 ? "running" : "quiet"} data-decision={candidateReady && activityCount === 0 ? "1" : undefined}>
              <div>
                {/* BQ-099: "Your knowledge" sat above "Loading your knowledge." / "Your published
                    knowledge · v3" / "Add your knowledge." It restated the heading in every branch,
                    so it is deleted rather than restyled. */}
                <h1 id="workspace-state-title">{stateTitle}</h1>
                <span>{stateDescription}</span>
              </div>
              {/* Founder 2026-10-27 (AUDIT C3): adding a source is one press from the state, in every mode. onUpload
                  keeps the intake-closed guard: a closed workspace gets its closed sentence, not a picker. */}
              <button type="button" className={styles.stateUpload} onClick={onUpload}>Upload sources</button>
              {/* While the workspace state is still resolving there is no honest next action, so
                  the control says so and stays inert rather than offering a guess. */}
              <button type="button" disabled={!nextAction.surface && !nextAction.run} onClick={() => runAction(nextAction)}>{nextAction.label}</button>
            </Screen>
          ) : surface === "home" ? null : (
            <h1 className={styles.surfaceTitle}>{SURFACE_TITLES[surface]}</h1>
          )}
          {/* The only way into a shared workspace. Renders nothing for a person with one workspace;
              waits for bootstrap so a signed-out page asks for no list. */}
          {access && (surface === "home" || surface === "sources") ? (
            <div className={styles.switchSlot}><WorkspaceSwitchNotice ambient getToken={readSessionToken} /></div>
          ) : null}
          {children}
        </div>
      </section>

      {paletteOpen ? (
        <div className={styles.paletteBackdrop} role="presentation" onMouseDown={() => setPaletteOpen(false)}>
          <section ref={paletteRef} className={styles.palette} role="dialog" aria-modal="true" aria-label="Workspace command palette" onMouseDown={(event) => event.stopPropagation()}>
            <PaletteFocus panel={paletteRef} />
            <div className={styles.paletteSearch}><Command size={17} aria-hidden="true" /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Jump to a surface or run an action" aria-label="Search commands" /><button type="button" onClick={() => setPaletteOpen(false)} aria-label="Close command palette"><X size={16} /></button></div>
            <p className="eyebrow">Commands · press ? to open</p>
            <div className={styles.paletteResults}>
              {paletteActions.map((action) => <button key={action.label} type="button" onClick={() => runAction(action)}><span><small>{action.group}</small>{action.label}</span><kbd>{action.hint}</kbd></button>)}
              {paletteActions.length === 0 ? <span>No matching action.</span> : null}
            </div>
            <footer><Upload size={13} /> Commands act on the current workspace only.</footer>
          </section>
        </div>
      ) : null}
    </main>
  );
}
