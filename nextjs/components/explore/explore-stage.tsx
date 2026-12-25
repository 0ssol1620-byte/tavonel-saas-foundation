"use client";

/*
  The Explore stage: one interactive world in three acts.

  Landing is a film you watch; this is the same world with the camera handed over (§16). So the
  page is the stage -- a header, the acts, an Ask command and one end CTA -- rather than a hero
  with an instrument panel some way down it. Everything the old page showed at once (digest,
  bbox, type filters, lens tabs, relevance decimals, the entity disclaimer) is either gone or in
  the technical drawer, which is what §48 and §49 ask for.

  State machine, §4.2: ENTRY → WORLD → OBJECT_FOCUS → EVIDENCE → CHANGE_COMPARE → ASK. The state
  is on the stage root as `data-world-act`, together with `data-visual-world="explore"` and the
  view-transition name that lets the landing's last frame morph into this one. OBJECT_FOCUS is a
  real state, not a transition: on a wide stage an object opens beside its source in one step,
  and on a narrow one the object is a step of its own before the source arrives.

  Deep links are read from `window.location` after mount rather than from `searchParams`. Taking
  the query as a server prop would make this route dynamic, and a page whose whole performance
  argument is that it ships no film and no PDF reader should not also give up being static for
  three optional link targets.
*/

import Link from "next/link";
import type { Route } from "next";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Search } from "lucide-react";
import { trackFunnel, trackFunnelOnce } from "@/lib/funnel-events";


import WorldAct from "./world-act";
import EvidenceWorkbench from "./evidence-workbench";
import EvidenceAct from "./evidence-act";
import ChangeAct from "./change-act";
import AskOverlay from "./ask-overlay";
import { ExploreSelectionContext, createExploreSelectionStore, type ExploreSelectionActions } from "./selection-store";
import { defaultRegionId, resolveEvidenceOwner } from "@/lib/explore-entry-proof";
import {
  DEEP_LINK_GUARD_SCRIPT,
  DEEP_LINK_PENDING_ATTRIBUTE,
  applySelectionToUrl,
  exploreViewFromQuery,
  objectIdFromQuery,
  type ExploreView,
} from "@/lib/explore-selection";
import { useDialogFocus } from "@/components/world-visual/use-dialog-focus";
import type { ExploreProofExchange } from "@/lib/explore-proof-journey";
import McpPacketViewer from "./mcp-packet-viewer";
import ProofJourney from "./proof-journey";
import type { TechnicalSelection } from "./technical-details";
import styles from "./explore-stage.module.css";
import { useNarrowStage, useReducedMotion } from "@/components/world-visual/use-stage-media";
import { PRIMARY_NAV, SELF_SERVE_CTA, START_FREE_LABEL, TRIAL_ALLOWANCE, type SiteLink } from "@/lib/site-navigation";
import {
  EXPLORE_ACTS,
  EXPLORE_COPY,
  actFromQuery,
  evidenceIdFromQuery,
  verificationOf,
  walkFor,
  type ExploreAct,
  type ExploreAnswerView,
  type ExploreChangeView,
  type ExploreTechnicalRecord,
} from "@/lib/explore-story";
import {
  EXPLORE_PROOF_COPY,
  EXPLORE_PROOF_STEPS,
  buildExploreProofJourney,
  parseWalkedSteps,
  proofStepForAct,
  type ExploreProofStepId,
} from "@/lib/explore-proof-journey";
import type { VisualLayout, VisualState, VisualWorldModel } from "@/lib/visual-world-model";

/*
  `explore_start` / `explore_complete`, once per page session each (`trackFunnelOnce`'s scope).

  Called only from a reader's own action -- the act changer, an object selection, the Ask command --
  and never from `restoreFromUrl`, so arriving on a deep link counts as `explore_entered` and
  nothing more. Start is the first of those actions; complete is the last act of `EXPLORE_ACTS`
  being opened by one. `from` is the enumerated way in, never an id or a question.
*/
export function trackExploreProgress(from: "act" | "object" | "ask", act?: ExploreAct) {
  trackFunnelOnce("explore_start", { from });
  if (act === EXPLORE_ACTS[EXPLORE_ACTS.length - 1].act) trackFunnelOnce("explore_complete");
}

/* The journey's walked steps outlive a reload or a trip to another page, for this tab only. */
const WALKED_KEY = "tavonel.explore.walked";

const TechnicalDetails = dynamic(() => import("./technical-details"), { ssr: false });

/*
  G1-021. The three destinations a visitor who landed here from a search actually needs.

  Read from `PRIMARY_NAV` and the `access` prop rather than typed, so the labels are the site's own
  and a rename reaches this header too. Three, not the whole bar: the stage replaces the site
  chrome on purpose, and reproducing eight links over it would undo what the stage is for.
*/
const NAV_EXITS = PRIMARY_NAV.filter((link) => link.href === "/platform" || link.href === "/pricing");

type Props = {
  /*
    P2-10 (JOURNEY-MAP D-07, A5): the access action, resolved on the server by
    `primaryCallToAction()` in `app/explore/page.tsx`. It was `ACCESS_CTA` written into this
    client module, so the day live commerce opened, the header, the Home hero and the rest of the
    site would offer "Start with your files" while this page alone still sent a buyer to /contact.
    A client module cannot resolve the posture itself: the commercial flags inline as `undefined`
    here (BA-232). While the gate is closed the server passes `ACCESS_CTA`, so nothing changes.
  */
  access: SiteLink;
  model: VisualWorldModel;
  layout: VisualLayout;
  change: ExploreChangeView;
  answers: ExploreAnswerView[];
  technical: ExploreTechnicalRecord;
  /*
    WG-034, as a prop rather than a constant: the day the sample's sources were captured, read in
    `app/explore/page.tsx` off the acquisition manifest the fetch script wrote.
  */
  capturedOn: string;
};

export default function ExploreStage({ access, model, layout, change, answers, technical, capturedOn }: Props) {
  const exitLinks = [...NAV_EXITS, access];
  // The closing scene's primary action is the same access action, not a second copy of it.
  // Conversion pass 2026-11-09: at the end of the proof, the start action carries its allowance.
  const endActions = EXPLORE_COPY.endActions.map((action) =>
    action.primary
      ? { ...action, label: access.href === SELF_SERVE_CTA.href ? START_FREE_LABEL : access.label, href: access.href }
      : action,
  );
  /*
    PR-8. `explore_to_signup` is the hop from the proof to the access action, and it used to fire only
    for a click on /login -- the OPEN posture. While checkout is closed the one action is /contact, so
    the page's only conversion exit counted zero. It now fires for the access action wherever it is
    drawn (`cta`: the header, the act's next-step control, the closing section), whatever the posture.
    `cta` is an enumerated position and the allowlist's own key; no id and no label leaves.
  */
  const trackAccess = (cta: "header" | "act" | "end") => trackFunnel("explore_to_signup", { cta });
  /*
    Pricing is read, not bought, so it is its own hop and not a second spelling of `explore_to_signup`.
    Two enumerated positions -- the header link and the closing sentence -- and the plain /pricing
    they open: no `checkout` or `offer` parameter is ever put on this link, because on /pricing those
    start a purchase for a signed-in reader.
  */
  const trackPricing = (cta: "header" | "end") => trackFunnel("explore_to_pricing", { cta });
  const reduced = useReducedMotion();
  const narrow = useNarrowStage();

  const opening = useMemo(() => {
    const claim = model.focus.find((id) => model.nodes.find((node) => node.id === id)?.kind === "Claim");
    return claim ?? model.focus[0] ?? model.nodes[0].id;
  }, [model]);

  const [act, setAct] = useState<ExploreAct>("entry");
  const [settled, setSettled] = useState(false);
  /*
    X-02/X-05. Globe, Graph and Table subscribe to one selection store, and the stage is its
    owner. `selectedId`, `evidenceId` and `view` live there rather than in local state so
    selecting an object in any view is the same change everywhere, and the actions below keep it
    in step with the URL query (`?act=…&object=…&evidence=…&view=…`).

    The graph enters unselected. The opening id only seeds the evidence fallback so a direct
    Evidence deep-link has a real region to show; it must not pre-activate a World node before
    the reader clicks one. Otherwise the stage says DIRECTLY CONNECTED on first entry and the
    intended click-to-focus interaction has already happened invisibly.
  */
  const seedEvidence = useMemo(() => {
    const node = model.nodes.find((item) => item.id === opening);
    return node?.evidenceRefs[0] ?? model.evidence[0]?.id ?? "";
  }, [model, opening]);
  const [store] = useState(() =>
    createExploreSelectionStore({ selectedId: null, evidenceId: seedEvidence, view: "globe" }),
  );
  const { selectedId, evidenceId, view } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  /*
    An `evidence` link that names a region this model cannot open. That is not the same as no
    `evidence` parameter: an absent one lets `act` decide, but an explicit ID that does not resolve
    must not be filled with the seeded fallback or a page-mate, because that shows a reader a
    passage they did not ask for as if it were the one they did. The Evidence act says so instead,
    and this clears when the URL is restored to something valid or the reader moves on.

    Foundation 424: a flag, not the ID. The query string is untrusted input, so the stage never
    echoes it back onto the page; the unavailable state is the same generic copy for every link.
  */
  const [evidenceUnavailable, setEvidenceUnavailable] = useState(false);
  /*
    E7. The regions of the answer the open passage came from (its citations, in cited order), or
    null when it came from anywhere else. Every other way of arriving -- an object, an act change, a
    permanent link, Back -- clears it, so the walk never outlives the opening it belongs to.
  */
  const [cited, setCited] = useState<string[] | null>(null);
  const walk = useMemo(() => walkFor(cited, model.evidence), [cited, model.evidence]);
  const [askIndex, setAskIndex] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const returnAct = useRef<ExploreAct>("world");
  /*
    §8-7's Guided Proof Journey: which of its four steps this reader has walked in this page
    session. Presentation state, not the funnel's -- the hops themselves are already counted by
    the openers below (`explore_evidence_opened`, `explore_object_selected`,
    `explore_change_opened`), and this array exists only to say WALKED beside a step and to fire
    the one outcome none of those names can: all four reached without an account.
  */
  const [walkedProofSteps, setWalkedProofSteps] = useState<ExploreProofStepId[]>([]);

  /*
    E1. Where the reader lands when they change act.

    Opening an act from the workbench happens a screen or two down the page (the button that opens it
    is below the fold on a phone), and the act that replaces the workbench is shorter, so the viewport
    was left on the closing section and the footer with the evidence off screen. `enter` -- the one
    function every reader-made act change goes through -- names the act it is opening, and the effect
    below brings the stage's top to the top of the page, under the sticky site bar, once that act is
    drawn.
    Instant, never animated: the site sets `scroll-behavior: smooth` on the root (app/tavonel.css), so
    `behavior: "auto"` would glide here, and a scroll is not a motion that encodes anything in this
    stage; a reduced-motion reader gets the same jump. Focus is not moved.

    Not called for the first render or a deep link (nothing has changed act), for Back/Forward
    (`restoreFromUrl` clears the pending act: the browser restores its own scroll), or for Ask, which
    is an overlay on the act the reader is already looking at.
  */
  const stageRef = useRef<HTMLElement>(null);
  const arriving = useRef<ExploreAct | null>(null);

  const walkProofStep = useCallback((step: ExploreProofStepId) => {
    setWalkedProofSteps((current) => {
      if (current.includes(step)) return current;
      const next = [...current, step];
      try {
        window.sessionStorage.setItem(WALKED_KEY, JSON.stringify(next));
      } catch {
        // Storage can be refused; the count then lasts as long as the page does.
      }
      /*
        The journey's outcome: a reader who reached all four steps without signing in. Fired on the
        step that completes it, so a restored count does not report it again after a reload. No
        detail: which passage, object or question is the reader's business.
      */
      if (next.length === EXPLORE_PROOF_STEPS.length) trackFunnelOnce("explore_proof_completed");
      return next;
    });
  }, []);

  const enter = useCallback((next: ExploreAct) => {
    arriving.current = next;
    // Every act change goes through here -- the rail, the entry CTA, the deep link and the
    // openers -- so the change act is counted once rather than once per way in.
    if (next === "change_compare") trackFunnel("explore_change_opened");
    trackExploreProgress("act", next);
    const url = new URL(window.location.href);
    if (next === "entry") {
      url.searchParams.delete("act");
      url.searchParams.delete("object");
    } else {
      url.searchParams.set("act", next);
    }
    url.searchParams.delete("evidence");
    if (url.href !== window.location.href) window.history.pushState(null, "", url);
    setEvidenceUnavailable(false);
    setCited(null);
    setMcpOpen(false);
    setAct(next);
    setSettled(true);
    const step = proofStepForAct(next);
    if (step) walkProofStep(step);
  }, [walkProofStep]);

  const selectNode = useCallback(
    (id: string) => {
      const node = model.nodes.find((item) => item.id === id);
      // The region the World previews for this object, so the preview and the opened page agree (E01).
      const first = node ? defaultRegionId(node, model.evidence) : null;
      store.setState(first ? { selectedId: id, evidenceId: first } : { selectedId: id });
      setCited(null);
      trackExploreProgress("object");
      // The kind, never the id. Which object a reader opened is the reader's business.
      if (node) trackFunnel("explore_object_selected", { kind: node.kind });
      // X-05: the selection is durable in the link -- `?object=<id>` -- so a reload or a shared
      // URL lands on the same object. A new object clears the previous object's region.
      const url = new URL(window.location.href);
      applySelectionToUrl(url, { objectId: id, evidenceId: null });
      if (url.href !== window.location.href) window.history.replaceState(null, "", url);
    },
    [model.evidence, model.nodes, store],
  );

  const openNode = useCallback(
    (id: string) => {
      selectNode(id);
      trackFunnel("explore_evidence_opened", { from: "object" });
      enter(narrow ? "object_focus" : "evidence");
      const picked = model.nodes.find((item) => item.id === id);
      const first = picked ? defaultRegionId(picked, model.evidence) : null;
      const url = new URL(window.location.href);
      applySelectionToUrl(url, { objectId: id, evidenceId: first });
      if (url.href !== window.location.href) window.history.replaceState(null, "", url);
    },
    [enter, model.evidence, model.nodes, narrow, selectNode],
  );

  // The object a region is opened under: the same rule a restored link follows.
  const ownerOf = useCallback(
    (regionId: string) => {
      const region = model.evidence.find((item) => item.id === regionId);
      return region ? resolveEvidenceOwner(model.nodes, region) : undefined;
    },
    [model.evidence, model.nodes],
  );

  const openRegion = useCallback(
    (regionId: string, citedIds?: string[]) => {
      const owner = ownerOf(regionId);
      store.setState(owner ? { selectedId: owner.id, evidenceId: regionId } : { evidenceId: regionId });
      trackFunnel("explore_evidence_opened", { from: "region" });
      enter("evidence");
      setCited(citedIds ?? null);
      const url = new URL(window.location.href);
      applySelectionToUrl(url, { objectId: owner?.id ?? null, evidenceId: regionId });
      window.history.replaceState(null, "", url);
    },
    [enter, ownerOf, store],
  );

  const selectRegion = useCallback(
    (regionId: string) => {
      store.setState({ evidenceId: regionId });
      const url = new URL(window.location.href);
      applySelectionToUrl(url, { evidenceId: regionId });
      if (url.href !== window.location.href) window.history.replaceState(null, "", url);
    },
    [store],
  );

  const changeView = useCallback(
    (next: ExploreView) => {
      store.setState({ view: next });
      const url = new URL(window.location.href);
      applySelectionToUrl(url, { view: next });
      if (url.href !== window.location.href) window.history.replaceState(null, "", url);
    },
    [store],
  );

  /*
    Step 02 of the Guided Proof Journey.

    The reader has opened the passage and wants the object it supports, so the World opens on that
    object: `selectNode` (the same funnel event the graph fires on a click, carrying the kind and
    never the id) and then `enter("world")`, which is where the rail's own WORLD button goes. Not
    `openNode`, which opens the Evidence act -- this step's destination is the relations around
    the object, not the page again.
  */
  const followIntoWorld = useCallback(
    (nodeId: string) => {
      selectNode(nodeId);
      enter("world");
    },
    [enter, selectNode],
  );

  useEffect(() => {
    // Whatever act this render drew, the pending request is spent: a click on the act already open must not scroll a later change.
    const requested = arriving.current;
    arriving.current = null;
    if (requested === act) stageRef.current?.scrollIntoView({ block: "start", behavior: "instant" });
  }, [act]);

  // Reading a URL must not call the click openers: their pushState would discard the browser's
  // forward entries when an evidence page is re-mounted after Back. Use the same restoration
  // for initial links and popstate; only an explicit user action creates a history entry.
  const restoreFromUrl = useCallback(() => {
    arriving.current = null;
    setCited(null);
    const query = new URLSearchParams(window.location.search);
    const asked = query.get("evidence");
    const found = evidenceIdFromQuery(asked ?? undefined, model.evidence);
    /*
      Only the region the link names counts as resolved; any other answer would be a substitute.
      And the exact region is not enough on its own: it resolves only together with a retained
      owner that holds it, so the source sheet never opens under an object it does not belong to.
      Either half missing is the unavailable state, not a nearby passage.
    */
    const objectParam = objectIdFromQuery(query.get("object"), model.nodes);
    // E03: the object the link names keeps the region when it holds it; only otherwise the default owner.
    const named = asked !== null && found === asked ? model.evidence.find((item) => item.id === found) : undefined;
    const owner = named ? resolveEvidenceOwner(model.nodes, named, objectParam) : undefined;
    const region = owner ? found ?? undefined : undefined;
    /*
      X-05. `?evidence=` and `?object=` may both be present; the region wins (it names the exact
      passage, and its owner is the object shown beside it). `?object=` alone selects an object --
      on the World act when no act is named -- and `?view=` picks Globe, Graph or Table.
    */
    const askedObject = asked === null ? objectParam : null;
    const actParam = query.get("act");
    const requested: ExploreAct =
      asked !== null ? "evidence" : actParam === null && askedObject ? "world" : actFromQuery(actParam ?? undefined);
    const restoredView = exploreViewFromQuery(query.get("view"));
    if (region && owner) {
      store.setState({ selectedId: owner.id, evidenceId: region, view: restoredView });
    } else if (asked !== null) {
      store.setState({ selectedId: null, view: restoredView });
    } else if (askedObject) {
      const node = model.nodes.find((item) => item.id === askedObject);
      store.setState({
        selectedId: askedObject,
        evidenceId: (node ? defaultRegionId(node, model.evidence) : null) ?? store.getState().evidenceId,
        view: restoredView,
      });
    } else {
      store.setState({ selectedId: null, view: restoredView });
    }
    setEvidenceUnavailable(asked !== null && !region);
    setAct(requested);
    setSettled(true);
    // A link to a passage that is not here has not walked the passage step.
    const step = asked !== null && !region ? null : proofStepForAct(requested);
    if (step) walkProofStep(step);
    return { requested, region };
  }, [model.evidence, model.nodes, store, walkProofStep]);

  // A layout effect: a client-side navigation must not paint the entry act before the URL is read.
  useLayoutEffect(() => {
    let stored: string | null = null;
    try {
      stored = window.sessionStorage.getItem(WALKED_KEY);
    } catch {
      // Refused storage restores nothing.
    }
    // Set, not re-walked: restoring a finished journey must not report it as finished again.
    setWalkedProofSteps(parseWalkedSteps(stored));
    const { requested, region } = restoreFromUrl();
    document.documentElement.removeAttribute(DEEP_LINK_PENDING_ATTRIBUTE);
    trackFunnel("explore_entered", { act: requested });
    if (region) trackFunnel("explore_evidence_opened", { from: "region" });
    if (requested === "change_compare") trackFunnel("explore_change_opened");
  }, [restoreFromUrl]);

  useEffect(() => {
    const restore = () => { restoreFromUrl(); };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [restoreFromUrl]);

  useEffect(() => {
    /*
      D7 `world_explore_60s`: a minute actually spent reading this World.

      §30 wants a signal that a reader engaged with the sample rather than glanced at it, and
      `explore_entered` (which D7 keeps as `world_explore_start`) cannot tell those apart. A
      plain 60-second timeout would count the minute a background tab spends on a laptop that
      went to sleep, so what is counted is VISIBLE time: the timer stops when the document is
      hidden, keeps what it had already earned, and resumes when the tab comes back. It fires
      once per page session, which is `trackFunnelOnce`'s own scope, and carries no detail at
      all -- not which act was open, not which question was asked.
    */
    let remaining = 60_000;
    let startedAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      if (timer !== undefined || remaining <= 0) return;
      startedAt = Date.now();
      timer = setTimeout(() => {
        timer = undefined;
        remaining = 0;
        trackFunnelOnce("world_explore_60s");
      }, remaining);
    };
    const stop = () => {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      remaining -= Date.now() - startedAt;
    };
    const onVisibility = () => (document.visibilityState === "visible" ? start() : stop());
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const closeAsk = useCallback(() => setAct(returnAct.current), []);

  const openAsk = useCallback(() => {
    trackFunnel("explore_ask_used");
    trackExploreProgress("ask");
    setAct((current) => {
      if (current === "ask") return current;
      returnAct.current = current === "entry" ? "world" : current;
      return "ask";
    });
    setSettled(true);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      /*
        WO-CI-6B. This listener is on `window`, so it also hears keys the V34 shell above the stage
        has already handled: Escape that closes the More panel or the navigation drawer, "/" typed
        while the drawer is open. Those keys are the shell's, not the workbench's -- without this,
        closing the menu also closed the Evidence act and dropped `evidence=` from the URL. A key
        pressed inside the site header (its More panel and drawer live there), or while a native
        modal <dialog> is open (the page behind it is inert), is not handled here. The stage's own
        overlays are `role="dialog"` elements inside the stage, not <dialog>, so their Escape still is.
        Focus counts as well as the target: Safari does not focus a button on click, so Escape after
        a mouse-opened More panel targets <body>, and the panel has already closed and handed focus
        back to its button (inside the header) by the time the key reaches `window`.

        WO-CI-6C. Where focus sits after a click differs by engine, so focus alone cannot say whose key
        it is: in WebKit, "/" typed with a mouse-opened More panel targeted <body> and opened Ask behind
        the panel. A surface the header has open -- any control in it with `aria-expanded="true"` --
        owns the keyboard as well. `dialog:modal`, not `dialog[open]`: only a modal dialog makes the
        page behind it inert; a non-modal <dialog open> anywhere must not switch the workbench's keys off.
      */
      const inShell = (node: EventTarget | null) => node instanceof Element && node.closest("[data-v34-header]") !== null;
      if (
        inShell(event.target) ||
        inShell(document.activeElement) ||
        document.querySelector('dialog:modal, [data-v34-header] [aria-expanded="true"]')
      ) return;
      if (event.key === "/" && act !== "entry" && act !== "ask") {
        const target = event.target as HTMLElement | null;
        if (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA") return;
        event.preventDefault();
        openAsk();
        return;
      }
      if (event.key !== "Escape") return;
      if (mcpOpen) {
        setMcpOpen(false);
        return;
      }
      if (drawerOpen) {
        setDrawerOpen(false);
        return;
      }
      setAct((current) => {
        if (current === "ask") return returnAct.current;
        if (current === "evidence") return narrow ? "object_focus" : "world";
        if (current === "object_focus") return "world";
        return current;
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [act, drawerOpen, mcpOpen, narrow, openAsk]);

  /*
    Colour appears in exactly one act.

    Every object in this World is a candidate, so the World and Evidence acts are drawn without
    state colour -- there is no state to report. The Change act is the one place a real state
    difference exists, so it is the one place the palette is used: amber on objects named by the
    diff, dimmed only when an object retains the same compiled identity across both Worlds. A
    filing comparison may legitimately have no dimmed objects.
  */
  const worldStates = useMemo<Record<string, VisualState>>(() => ({}), []);
  const changeStates = useMemo<Record<string, VisualState>>(() => {
    const affected = new Set(change.affectedNodeIds);
    return Object.fromEntries(
      layout.placements.map((placement) => [
        placement.id,
        affected.has(placement.id) ? ("affected" as VisualState) : ("dim" as VisualState),
      ]),
    );
  }, [change.affectedNodeIds, layout.placements]);

  /*
    Which act is drawn, as opposed to which state the stage is in.

    ENTRY draws the world behind its own scrim and ASK draws whatever it was opened over, so
    two of the six states have no composition of their own. The rail collapses one step
    further: OBJECT_FOCUS and EVIDENCE are the two halves of one act on a wide screen and two
    steps of it on a narrow one, and both light the same rail entry.
  */
  const scene = act === "entry" ? "world" : act === "ask" ? returnAct.current : act;
  const railAct: ExploreAct = scene === "object_focus" ? "evidence" : scene;
  const actIndex = EXPLORE_ACTS.findIndex((entry) => entry.act === railAct);
  const nextAct = EXPLORE_ACTS[actIndex + 1];
  const selectedNode = model.nodes.find((node) => node.id === selectedId) ?? model.nodes[0];
  const activeRegion =
    evidenceUnavailable ? null : model.evidence.find((item) => item.id === evidenceId) ?? null;
  const mcpExchange = useMemo(
    () => buildExploreProofJourney({ worldId: technical.worldId, answers, model }).exchange,
    [technical.worldId, answers, model],
  );
  const titleScene = act === "entry" ? "entry" : act === "ask" ? returnAct.current : scene;
  const headTitle =
    titleScene === "evidence" || titleScene === "object_focus"
      ? "Inspect the evidence"
      : titleScene === "change_compare"
        ? "Compare revisions"
        : "Explore the World";
  const headHint =
    titleScene === "evidence" || titleScene === "object_focus"
      ? "Match the selected object to its highlighted source passage."
      : titleScene === "change_compare"
        ? "See what each filing added to the sample World."
        : titleScene === "entry"
          ? "A result is only the beginning. Follow it to the source."
          : "Select an object to trace it back to the source.";

  const actions = useMemo<ExploreSelectionActions>(
    () => ({ selectObject: selectNode, openEvidence: openNode, selectRegion, setView: changeView }),
    [changeView, openNode, selectNode, selectRegion],
  );
  const selectionContext = useMemo(() => ({ store, actions }), [store, actions]);

  const selection: TechnicalSelection = {
    objectId: selectedNode.id,
    objectKind: selectedNode.kind,
    evidenceId: activeRegion?.id ?? null,
    sourceVersionId: activeRegion?.sourceVersionId ?? null,
    bbox1000: activeRegion?.bbox1000 ?? null,
    digest: activeRegion?.digest ?? null,
    authority: activeRegion?.authority ?? null,
    verification: verificationOf(selectedNode),
  };

  return (
    <ExploreSelectionContext.Provider value={selectionContext}>
    <main id="main" className={styles.page} data-template="T4">
      {/* Ahead of the stage, so it has run before the prerendered entry act is parsed. */}
      <script dangerouslySetInnerHTML={{ __html: DEEP_LINK_GUARD_SCRIPT }} />
      <header className={styles.head}>
        <div className={styles.headCopy}>
          <p className={styles.eyebrow}>
            <span>WORLD</span>
            <span className={styles.badge}>{EXPLORE_COPY.badge}</span>
          </p>
          <h1>{headTitle}</h1>
          <p className={styles.headHint}>{headHint}</p>
        </div>
        <div className={styles.headTools}>
          <nav className={styles.siteLinks} aria-label="TAVONEL">
            {/* Conversion pass 2026-11-09 (funnel audit fix 3): Pricing and the access action stay on a phone, Product folds. */}
            {exitLinks.map((link) => (
              <Link
                key={link.href}
                href={link.href as Route}
                data-phone={link.href === "/platform" ? undefined : link.href === "/pricing" ? "pricing" : "start"}
                onClick={
                  link.href === access.href ? () => trackAccess("header")
                    : link.href === "/pricing" ? () => trackPricing("header")
                    : undefined
                }
              >
                {link.label}
              </Link>
            ))}
          </nav>
          <button
            type="button"
            className={styles.mcpButton}
            aria-expanded={mcpOpen}
            aria-controls="explore-mcp-packet"
            onClick={() => {
              if (!mcpOpen && mcpExchange) walkProofStep("mcp");
              setMcpOpen((open) => !open);
            }}
          >
            MCP
          </button>
          <button
            type="button"
            className={styles.technicalButton}
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen((open) => !open)}
          >
            {EXPLORE_COPY.technical}
          </button>
          <Link href="/" className={styles.close} aria-label={EXPLORE_COPY.closeLabel}>
            <span aria-hidden="true">←</span>
            <span className={styles.closeLabel}>{EXPLORE_COPY.closeLabel}</span>
          </Link>
        </div>
      </header>

      <section
        ref={stageRef}
        className={styles.stage}
        data-visual-world="explore"
        data-world-act={act}
        data-view={view}
        data-narrow={narrow ? "1" : "0"}
        style={{ viewTransitionName: "world-canvas" }}
        aria-label="Compiled World sample"
      >
        {act === "entry" ? null : (
          <div className={styles.railRow}>
            <nav className={styles.rail} aria-label="Acts">
              <button type="button" onClick={() => enter("entry")}>Content &amp; evidence</button>
              {EXPLORE_ACTS.map((entry) => (
                <button
                  key={entry.act}
                  type="button"
                  aria-current={entry.act === railAct ? "step" : undefined}
                  onClick={() => enter(entry.act === "evidence" && narrow ? "object_focus" : entry.act)}
                >
                  {entry.label}
                </button>
              ))}
            </nav>
            <p className={styles.actCaption}>
              {EXPLORE_ACTS.find((entry) => entry.act === railAct)?.caption}
            </p>
            {/*
              PR-8. One obvious next step per act. The closing CTA is the page's last section, below an
              act that fills the screen, so a reader who finished the Change act had to know to scroll
              for it. The count is the journey's own (four steps, walked), so the rail and the step list
              never print two different totals, and the control does the next thing: the next act, or
              -- at the last one -- the same access action the header and the closing section carry.
            */}
            <div className={styles.nextStep} data-next-step={scene === "object_focus" ? "source" : nextAct ? nextAct.query : "access"}>
              <span className={styles.stepCount}>
                {EXPLORE_PROOF_COPY.progress(walkedProofSteps.length, EXPLORE_PROOF_STEPS.length)}
              </span>
              {scene === "object_focus" ? (
                // A phone's Evidence act is two steps; the proof is the second one, so it comes before CHANGE.
                <button type="button" onClick={() => enter("evidence")}>
                  Next: source <span aria-hidden="true">→</span>
                </button>
              ) : nextAct ? (
                <button type="button" onClick={() => enter(nextAct.act === "evidence" && narrow ? "object_focus" : nextAct.act)}>
                  Next: {nextAct.label.toLowerCase()} <span aria-hidden="true">→</span>
                </button>
              ) : (
                <Link href={endActions[0].href as Route} data-primary="1" onClick={() => trackAccess("act")}>
                  {access.label} <span aria-hidden="true">→</span>
                </Link>
              )}
            </div>
          </div>
        )}

        <div className={styles.acts} hidden={act === "entry"}>
          {scene === "world" && act !== "entry" ? (
            <WorldAct
              model={model}
              layout={layout}
              states={worldStates}
              reduced={reduced}
              settled={settled}
              obscured={act === "ask" || mcpOpen || drawerOpen}
            />
          ) : null}

          {/*
            Foundation 424. Generic copy: the requested ID is never rendered. The recovery action
            reuses `.paneBack` -- the Evidence act's own back control, with its 44px minimum target
            -- and returns through `enter("entry")`, the same sample navigation the rail uses, which
            also clears the unavailable flag.
          */}
          {(scene === "object_focus" || scene === "evidence") && evidenceUnavailable ? (
            <div role="alert" data-evidence-unavailable="1">
              <h2>This passage is not available here</h2>
              <p>
                The link names a source region this sample cannot open. No other passage is shown in
                its place.
              </p>
              <button type="button" className={styles.paneBack} onClick={() => enter("entry")}>
                Browse the evidence in this sample
              </button>
            </div>
          ) : scene === "object_focus" || scene === "evidence" ? (
            <EvidenceAct
              model={model}
              selectedId={selectedNode.id}
              evidenceId={evidenceId}
              onSelectRegion={selectRegion}
              onSelectObject={selectNode}
              onOpenSource={() => enter("evidence")}
              onBack={() => enter(scene === "evidence" && narrow ? "object_focus" : "world")}
              step={scene}
              change={change}
              walk={walk}
            />
          ) : null}

          {scene === "change_compare" ? (
            <ChangeAct
              model={model}
              layout={layout}
              states={changeStates}
              change={change}
              reduced={reduced}
              settled={settled}
            />
          ) : null}
        </div>

        {/*
          The entry act, in the order a first visitor reads it: the artefact (§8-7's result and its
          source), then the four steps that lead on from it.

          The rail is AFTER the workbench on purpose. The page's own first screen is a design the
          entry keeps: the H1, its scope line, the two tabs and the sample-question filter all sit
          above the fold at 390 (e2e/masterplan-workbench.spec.ts holds the filter to a 755px first
          screen), and a four-step rail above them pushed that filter to 948 at 390. Below the
          workbench it costs the first screen nothing and reads as what it is: having seen one
          answer, here is the whole path.

          One wrapper rather than a second grid item beside the workbench, so the entry's rows --
          and the composition the stage's own stylesheet lays out -- are unchanged; the wrapper
          draws no box of its own.
        */}
        {act === "entry" ? (
          <div>
            <EvidenceWorkbench model={model} answers={answers} technical={technical} capturedOn={capturedOn} onOpenRegion={openRegion} onRelations={() => enter("world")} onChanges={() => enter("change_compare")} />
            <ProofJourney
              model={model}
              answers={answers}
              worldId={technical.worldId}
              walked={walkedProofSteps}
              onEvidence={openRegion}
              onWorld={followIntoWorld}
              onChange={() => enter("change_compare")}
              onWalk={walkProofStep}
              access={access}
              onAccess={() => trackAccess("act")}
            />
          </div>
        ) : null}

        {act === "ask" ? (
          <AskOverlay
            answers={answers}
            index={askIndex}
            onSelectQuestion={setAskIndex}
            onOpenRegion={openRegion}
            onClose={closeAsk}
            access={access}
            onAccess={() => trackAccess("act")}
          />
        ) : null}

        {act === "entry" ? null : (
          <button type="button" className={styles.askBar} onClick={openAsk} aria-expanded={act === "ask"}>
            <Search size={14} aria-hidden="true" />
            <span>{EXPLORE_COPY.preparedHeading}</span>
            <kbd>/</kbd>
          </button>
        )}
      </section>

      {drawerOpen ? (
        <TechnicalDetails
          record={technical}
          selection={selection}
          change={change}
          answer={act === "ask" ? answers[askIndex] ?? null : null}
          onClose={() => setDrawerOpen(false)}
        />
      ) : null}

      <section className={styles.next}>
        <h2>{EXPLORE_COPY.endHeading}</h2>
        {/*
          BA-036. Three buttons in one row is the rule 3.4 bars, and the third was the one nobody
          needed as a button: a reader who has finished the sample either brings their own files or
          connects a system. The guide stays one click away as a sentence. Only the sign-in exit is
          the signup step -- counting the other action as a conversion would inflate the last
          funnel row.
        */}
        <div>
          {endActions.map((action) => (
            <Link
              key={action.href}
              href={action.href as Route}
              data-primary={action.primary ? "1" : "0"}
              onClick={action.primary ? () => trackAccess("end") : undefined}
            >
              {action.label}
            </Link>
          ))}
        </div>
        <p className={styles.nextNote}>
          Or read how a compile becomes a World, in the{" "}
          <Link href="/journal/compiler">Knowledge Compiler guide</Link>.
        </p>
        {/*
          2026-11-09 (review N1). Source order is the phone's reading order -- heading, actions, note,
          then the filings -- so a keyboard reaches the primary action before the source footnote.
          The desktop grid areas place the same elements in two columns.
        */}
        <p className={styles.nextLabel}>{EXPLORE_COPY.endSourcesLabel}</p>
        {/*
          BA-029. The closing section was a two-column grid with the whole left column empty below
          the heading, which reads as a layout failure rather than as restraint. What belongs there
          is the thing a reader who has just walked the sample wants named: the filings it was
          compiled from. Every line is read off `technical.documents`, which is the acquisition
          record -- form, filing date and the bytes the compiler read -- so this cannot drift from
          the World above it.
        */}
        <ul className={styles.nextSources} aria-label="The filings this sample is compiled from">
          {technical.documents.map((document) => (
            <li key={document.documentId}>
              <b>{document.form}</b> filed {document.filingDate} ·{" "}
              {document.compiledPageCount === document.pageCount
                ? `${document.pageCount} pages`
                : `${document.compiledPageCount} of ${document.pageCount} pages`}
            </li>
          ))}
        </ul>
        {/*
          G1-023. "36 of 37" and "38 of 40" need their reason beside them, or they read as a compile
          that gave up. Every page went to the compiler; `compiledPageCount` counts the pages a
          region was read out of, so the shortfall is pages with no region. The reason was printed
          under each short row (2026-11-09: the same sentence twice reads as filler), so it is said
          once, under the list, and only when a row needs it.
        */}
        {technical.documents.some((document) =>
          document.compiledPageCount !== undefined && document.compiledPageCount < document.pageCount) ? (
          <p className={styles.nextSourceNote}>
            A page with no region carries nothing in this World.{" "}
            <Link href={"/explore?act=evidence" as Route}>See what a region is</Link>.
          </p>
        ) : null}
      </section>

      <aside className={styles.bridge} aria-labelledby="explore-bridge-heading">
        <div>
          <h2 id="explore-bridge-heading">What would this cost on your files?</h2>
          <p>
            Free evaluation: {TRIAL_ALLOWANCE.files} files, {TRIAL_ALLOWANCE.pages} pages, {TRIAL_ALLOWANCE.days} days.
            Plans and what a run costs are on the pricing page.
          </p>
        </div>
        <Link href="/pricing" onClick={() => trackPricing("end")}>See pricing <span aria-hidden="true">→</span></Link>
      </aside>

      {mcpOpen ? (
        <McpDialog exchange={mcpExchange} access={access} onAccess={() => trackAccess("act")} onClose={() => setMcpOpen(false)} />
      ) : null}
    </main>
    </ExploreSelectionContext.Provider>
  );
}

function McpDialog({ exchange, access, onAccess, onClose }: {
  exchange: ExploreProofExchange | null;
  access: SiteLink;
  onAccess: () => void;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLElement>(null);
  useDialogFocus(panelRef);

  return (
    <section
      ref={panelRef}
      id="explore-mcp-packet"
      className={styles.mcpModal}
      role="dialog"
      aria-modal="true"
      aria-label="Recorded MCP exchange"
      data-mcp-modal="1"
    >
      <header className={styles.mcpModalHead}>
        <div>
          <p className={styles.eyebrow}>READ-ONLY · RECORDED SAMPLE</p>
          <h2>search_world</h2>
        </div>
        <button type="button" className={styles.mcpClose} onClick={onClose} aria-label="Close MCP packet">
          Close
        </button>
      </header>
      {exchange ? (
        <McpPacketViewer exchange={exchange} access={access} onAccess={onAccess} />
      ) : (
        <p className={styles.mcpEmpty}>No recorded exchange is available for this sample.</p>
      )}
    </section>
  );
}
