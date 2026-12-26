"use client";

import { Suspense, lazy, useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import {
  CLARITY_PROJECT_ID,
  CONSENT_ANCHOR_ATTRIBUTE,
  CONSENT_EDIT_EVENT,
  CONSENT_KEY,
  GA_ID,
  NAV_OPEN_EVENT,
  analyticsBoundaryNavigation,
  consentCopy,
  consentSurface,
  marketingEventPayload,
  publicPageLocation,
  readConsent,
  referralOrigin,
} from "@/lib/marketing-analytics";
import styles from "./marketing-consent.module.css";

/**
 * The reopen control, for the footer's standing link row (G1-033).
 *
 * `components/public-site-chrome.tsx` renders it beside the other legal links. It is a button and
 * not a link because it opens a choice rather than navigating, and it carries the anchor
 * attribute so the banner below knows a footer control exists on this page and does not draw a
 * second one over the page.
 *
 * It renders on every measured public page rather than only after a choice has been made: a
 * reader who has not answered yet sees the bar, and a reader who has sees one link where they
 * already look for privacy links. A control that appears and disappears from the footer is harder
 * to find than one that is always in it.
 */
export function MarketingConsentLink() {
  const pathname = usePathname();
  if (!publicPageLocation(pathname)) return null;
  return (
    <>
      {/*
        BQ-051. The separator belongs to the link, not to the row that holds it.

        The footer wrote `{" · "}<MarketingConsentLink />`, and this component returns null on an
        unmeasured path -- /404 and every workspace and auth route -- so the legal row rendered
        the security address running straight into the next label with no separator between them.
        Four separate review lenses reported the same run-on string. Owning the separator here
        means it cannot outlive the thing it separates -- and the label itself still comes from
        `consentCopy`, never from a word typed into this file.

        Release 2: the separator is its own aria-hidden span, between two items, so the footer can
        drop it where the legal row becomes a grid (no line may start with a stray dot).
      */}
      <span className="site-footer-legal-sep" aria-hidden="true">·</span>
      <span className="site-footer-legal-pair">
        <button
          type="button"
          className={styles.settings}
          {...{ [CONSENT_ANCHOR_ATTRIBUTE]: "" }}
          onClick={() => window.dispatchEvent(new CustomEvent(CONSENT_EDIT_EVENT))}
        >
          {consentCopy(pathname).settings}
        </button>
      </span>
    </>
  );
}

type AnalyticsWindow = Window & {
  dataLayer?: unknown[];
  gtag?: (...args: unknown[]) => void;
  clarity?: ((...args: unknown[]) => void) & { q?: unknown[] };
  "ga-disable-G-XQ6Z2RJME7"?: boolean;
};
/**
 * Release 2 (orchestrator decision, 2026-10-15): the first-time prompt is not on the first paint.
 * It appears after the first scroll past `scrollPx` or `delayMs` after load, whichever comes first,
 * and at once when the footer's reopen control asks for it. Nothing loads before a
 * choice either way -- the vendor gate below reads `consent`, not this.
 */
export const CONSENT_REVEAL = { scrollPx: 200, delayMs: 8000 } as const;

/*
  Fix round 3 (judge gap 3). On a Home phone the revealed card is a bottom sheet that never opens
  over the hero film: at 8 s with no scroll the film fills the foot of a 360-430px first screen,
  which is exactly where the sheet sits. The sheet's zone is its 96px two-row cap plus the 8px
  inset; while the film is in that zone the prompt waits, and it shows as soon as a scroll moves
  the film out of it (the 200px scroll path is always clear). Desktop keeps the row under the
  header, which already clears the film.
*/
const PHONE_SHEET_ZONE_PX = 104;
const PHONE = "(max-width: 899.98px)";
/* The desktop card is up to 360px wide and about 123px tall, 16px off the bottom edge. */
const CARD_ZONE_PX = 144;

/*
  S56 H7: on V34 Home the card opened on the first scroll, over the Proof trace's figures, "Enlarge the region" and
  "Open the cited page". Once the reader has scrolled, the prompt waits while the Proof trace window is in the card's
  zone and shows when it has left. At scroll 0 nothing changes (the 8 s path keeps its place).
*/
export function proofTraceClear(box: { top: number; bottom: number }, viewportHeight: number, scrollY: number, zonePx: number): boolean {
  return scrollY <= 0 || box.bottom <= viewportHeight - zonePx || box.top >= viewportHeight;
}

/*
  Fix round 4 (M3). What the sheet keeps clear of is the frame AND the stage's reading line: at 430
  the sheet cleared the frame but covered the line under it, and on a phone in Fit the line now sits
  above the frame. The clear-of region runs from the higher top to the lower bottom of the two
  boxes; the sheet may show when that region ends above its zone or starts below the screen.

  P2-08 / UX-L4 (UX-PLAN-2026-10-17 §3.3): and the specimen strip's crop and reader text, when Home
  renders one. The strip sits above the film, so the region now runs from the crop's top. A strip box
  with no size (a cell that is not laid out) is not a place the sheet could cover, and is left out.
*/
export function homeSheetClear(boxes: readonly { top: number; bottom: number }[], viewportHeight: number): boolean {
  if (boxes.length === 0) return true;
  const top = Math.min(...boxes.map(box => box.top));
  const bottom = Math.max(...boxes.map(box => box.bottom));
  return bottom <= viewportHeight - PHONE_SHEET_ZONE_PX || top >= viewportHeight;
}

const denied = { analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" };

/*
  The first-party cookies the two vendors write on this site, and the only ones a withdrawal
  clears. `_ga`/`_ga_<property>` are Google Analytics; `_clck`/`_clsk` are Microsoft Clarity's
  visitor id and session id (1 year and 1 day). Clarity's advertising storage is denied below, so
  that is the whole of what it writes here -- no `MUID`, no advertising cookie.
*/
const ANALYTICS_COOKIES = new Set(["_ga", `_ga_${GA_ID.slice(2)}`, "_clck", "_clsk"]);

function disableAnalytics() {
  const win = window as AnalyticsWindow;
  win[`ga-disable-${GA_ID}`] = true;
}

function analyticsTagLoaded() {
  return Boolean(document.getElementById("tavonel-google-tag") || document.getElementById("tavonel-clarity-tag"));
}

/*
  Neither vendor runtime has an unload that stops it observing this document: GA4 has a disable
  flag, but Clarity keeps recording the page it loaded into. Reloading is the unload, and it is
  also the fallback for a transition the click boundary below cannot see (history navigation, a
  programmatic route change, or consent withdrawn in another tab).
*/
function unloadAnalytics() {
  if (analyticsTagLoaded()) window.location.reload();
}

/*
  Microsoft Clarity, on the same choice and in the same effect as GA4.

  The consent call goes out on the tag's `load`, not before it. A queued call was the first
  implementation and it does not survive contact with the real tag: `clarity.ms/tag/` installs its
  own queue and replaces whatever `window.clarity` was, so a call pushed into a stub ahead of it is
  dropped -- measured on tavonel.com, where the tag loaded, uploaded its start beacon, and held no
  consent state at all. After `load` the runtime is the one that answers.

  `consentv2` is the current API (the version-1 `consent` call is being deprecated), and advertising
  storage is denied: that is the setting that keeps `MUID` and the rest of Microsoft's advertising
  cookies off a public page. A tag that fails to load leaves Clarity without a consent signal,
  which is the closed state rather than a granted one.

  Nothing here decides whether it may load: the caller is already inside the effect that runs only
  for a stored yes on a listed path of tavonel.com. Leaving that path set unloads the document
  (see `analyticsBoundaryNavigation`), so this runtime never carries into the workspace.
*/
const CLARITY_CONSENT = { ad_Storage: "denied", analytics_Storage: "granted" } as const;

function loadClarity() {
  const win = window as AnalyticsWindow;
  /*
    The stub is not optional, even though this function sends the consent call later: measured on
    tavonel.com, a tag inserted with no `window.clarity` in place answers its `load` event but never
    boots `clarity.js`, so it records nothing at all. With the stub, the tag installs its own queue,
    `clarity.js` loads, and the call below reaches the runtime.
  */
  if (!win.clarity) {
    const queued: unknown[] = [];
    const stub = Object.assign(function (...args: unknown[]) { queued.push(args); }, { q: queued });
    win.clarity = stub;
  }
  const grant = () => win.clarity?.("consentv2", CLARITY_CONSENT);
  if (document.getElementById("tavonel-clarity-tag")) { grant(); return; }
  const script = document.createElement("script");
  script.id = "tavonel-clarity-tag";
  script.async = true;
  script.src = `https://www.clarity.ms/tag/${CLARITY_PROJECT_ID}`;
  script.addEventListener("load", grant, { once: true });
  document.head.appendChild(script);
}

/*
  P2-07 (ANALYTICS-ACTIVATION-2026-10-17 §4.4 G1, §5 step 1): the Vercel collector, fetched only
  once it may run -- the flag on, storage read, a stored yes, a listed page.

  A lazy import rather than a static one, because a static import of the SDK from here or from the
  root layout puts it in the script of every page, whether it renders or not, and that broke the
  §22 ratchet on / (P2-07's receipt). A chunk that fails to load leaves the page without the
  collector, which is the closed state, and says so in the console rather than reaching the page's
  error boundary.
*/
const VercelCollector = lazy(() => import("@/components/vercel-collector").catch((error: unknown) => {
  console.warn("[TAVONEL] the Vercel collector did not load; nothing is collected by it", error);
  return { default: () => null };
}));

export default function MarketingConsent() {
  const pathname = usePathname();
  const location = publicPageLocation(pathname);
  // The banner's own sentences in the language of the page. Behaviour is identical either way --
  // the same two choices, the same storage, the same vendor gate; only these strings differ.
  const copy = consentCopy(pathname);
  const [consent, setConsent] = useState<boolean | null>(null);
  const [ready, setReady] = useState(false);
  const [editing, setEditing] = useState(false);
  // BA-245: the phone menu is modal while it is open, and this banner is not drawn over it.
  const [navOpen, setNavOpen] = useState(false);
  // G1-033: whether this page renders the footer's reopen link. Read from the DOM rather than
  // passed down, because the footer is a server component several trees away and the only thing
  // this component needs to know about it is whether it is there.
  const [anchored, setAnchored] = useState(false);
  // Release 2: whether the first-time prompt may show yet (see CONSENT_REVEAL).
  const [revealed, setRevealed] = useState(false);
  // Fix round 3: whether a Home phone's bottom sheet is clear of the hero film (see PHONE_SHEET_ZONE_PX).
  const [filmClear, setFilmClear] = useState(true);
  // S56 H7: whether the card's zone is clear of Home's Proof trace (see proofTraceClear).
  const [proofClear, setProofClear] = useState(true);

  /*
    The server and the first client render draw nothing: the prompt is a fixed card that reserves
    no document-flow space, so mounting it later shifts nothing.
  */
  useEffect(() => {
    try { setConsent(readConsent(window.localStorage)); } catch { /* storage denied: no stored answer, so only cookieless page views run, and a decline lasts until the next full load */ }
    setReady(true);
    const sync = () => {
      try { setConsent(readConsent(window.localStorage)); } catch { setConsent(null); }
    };
    window.addEventListener("storage", sync);
    const onNav = (event: Event) => setNavOpen(Boolean((event as CustomEvent).detail?.open));
    window.addEventListener(NAV_OPEN_EVENT, onNav);
    const onEdit = () => { setEditing(true); setRevealed(true); };
    window.addEventListener(CONSENT_EDIT_EVENT, onEdit);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(NAV_OPEN_EVENT, onNav);
      window.removeEventListener(CONSENT_EDIT_EVENT, onEdit);
    };
  }, []);

  useEffect(() => {
    if (revealed) return;
    const reveal = () => setRevealed(true);
    const onScroll = () => { if (window.scrollY > CONSENT_REVEAL.scrollPx) reveal(); };
    const timer = window.setTimeout(reveal, CONSENT_REVEAL.delayMs);
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll(); // a restored scroll position already counts
    return () => { window.clearTimeout(timer); window.removeEventListener("scroll", onScroll); };
  }, [revealed]);

  useEffect(() => {
    /* Founder 2026-11-10: the hero film is the tabbed compile slot's stage. The recorded walkthrough left s1 for
       #walkthrough below the fold and is not watched: homeSheetClear reads one block's envelope, and two blocks a
       screen apart would hold the sheet back for the whole page. */
    const film = document.querySelector("[data-home-ia] #s1 [data-testid=\"hero-compile-tabs\"] [role=\"tabpanel\"]");
    const strip = document.querySelector("[data-home-ia] #s1 [data-specimen-strip]");
    if (!film && !strip) { setFilmClear(true); return; }
    const line = document.querySelector("[data-home-ia] #s1 [data-film-reading]");
    const specimen = strip ? [...strip.querySelectorAll("[data-specimen-crop], [data-specimen-text]")] : [];
    const phone = window.matchMedia(PHONE);
    const check = () => {
      const boxes = [
        ...[film, line].flatMap(node => (node ? [node.getBoundingClientRect()] : [])),
        ...specimen.map(node => node.getBoundingClientRect()).filter(box => box.width > 0 && box.height > 0),
      ];
      setFilmClear(!phone.matches || homeSheetClear(boxes, window.innerHeight));
    };
    check();
    window.addEventListener("scroll", check, { passive: true });
    window.addEventListener("resize", check);
    // A stage change or a Focus press moves the frame and the line without a scroll.
    // So does "Show full text", which lengthens the strip and moves the film under it.
    const resize = new ResizeObserver(check);
    if (film) resize.observe(film);
    if (strip) resize.observe(strip);
    return () => { window.removeEventListener("scroll", check); window.removeEventListener("resize", check); resize.disconnect(); };
  }, [pathname]);

  useEffect(() => {
    const trace = document.querySelector("[data-proof-trace] [data-hero-window]");
    if (!trace) { setProofClear(true); return; }
    const phone = window.matchMedia(PHONE);
    const check = () => setProofClear(proofTraceClear(
      trace.getBoundingClientRect(), window.innerHeight, window.scrollY, phone.matches ? PHONE_SHEET_ZONE_PX : CARD_ZONE_PX,
    ));
    check();
    window.addEventListener("scroll", check, { passive: true });
    window.addEventListener("resize", check);
    return () => { window.removeEventListener("scroll", check); window.removeEventListener("resize", check); };
  }, [pathname]);

  // Per navigation: a route with the site footer and a route without it are different answers,
  // and a client-side navigation between them changes nothing else this component watches.
  useEffect(() => {
    setAnchored(document.querySelector(`[${CONSENT_ANCHOR_ATTRIBUTE}]`) !== null);
  }, [pathname]);

  /*
    The public-page boundary, enforced before the unlisted page renders. Once a vendor tag is in
    this document, a plain same-tab click to an unlisted path becomes a document navigation;
    Next's client-side transition would otherwise carry the Clarity runtime into /workspace or
    /login. Modified clicks and new-tab links open a fresh document that loads no tag, so they
    are left alone, as are listed-to-listed and external links.
  */
  useEffect(() => {
    if (consent !== true || !location) return;
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (!analyticsTagLoaded()) return;
      const anchor = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor || (anchor.target && anchor.target !== "_self") || anchor.hasAttribute("download")) return;
      const target = analyticsBoundaryNavigation(window.location.href, anchor.href);
      if (!target) return;
      event.preventDefault();
      window.location.assign(target);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [consent, location]);

  useEffect(() => {
    if (!ready || consent !== true || !location || window.location.hostname !== "tavonel.com") {
      disableAnalytics();
      if (ready) unloadAnalytics();
      return;
    }
    const win = window as AnalyticsWindow;
    win[`ga-disable-${GA_ID}`] = false;
    if (!win.gtag) {
      win.dataLayer = [];
      // Google expects the arguments object, not an array, for queued gtag calls.
      // eslint-disable-next-line prefer-rest-params
      win.gtag = function () { win.dataLayer!.push(arguments); };
      win.gtag("consent", "default", denied);
      win.gtag("js", new Date());
    }
    win.gtag("consent", "update", { ...denied, analytics_storage: "granted" });
    win.gtag("config", GA_ID, {
      send_page_view: false, allow_google_signals: false, allow_ad_personalization_signals: false,
      page_location: location, page_title: "TAVONEL", page_referrer: referralOrigin(document.referrer),
      cookie_expires: 60 * 60 * 24 * 180, cookie_update: false,
    });
    win.gtag("event", "page_view", { page_location: location, page_title: "TAVONEL" });
    if (!document.getElementById("tavonel-google-tag")) {
      const script = document.createElement("script");
      script.id = "tavonel-google-tag";
      script.async = true;
      script.src = `https://www.googletagmanager.com/gtag/js?id=${GA_ID}`;
      document.head.appendChild(script);
    }
    // Same consent, same page set, same effect. Clarity replays how a public page was used (clicks,
    // scrolling, pointer movement); it starts only here, and the boundary above unloads this
    // document before an unlisted page can render under the same runtime.
    loadClarity();
    // UX08: what reaches the vendor is decided by `marketingEventPayload` -- an allowlisted name and
    // the current page's canonical location, never a field of the incoming detail.
    const record = (event: Event) => {
      const payload = marketingEventPayload(consent, window.location.pathname, (event as CustomEvent)?.detail);
      if (payload) win.gtag?.("event", payload.name, payload.params);
    };
    window.addEventListener("tavonel:funnel", record);
    return () => { disableAnalytics(); window.removeEventListener("tavonel:funnel", record); };
  }, [consent, location, ready]);

  function choose(allowed: boolean) {
    if (!allowed) {
      disableAnalytics();
      // Clear only this site's analytics cookies, never authentication or other cookies.
      for (const cookie of document.cookie.split(";")) {
        const name = cookie.split("=")[0].trim();
        if (!ANALYTICS_COOKIES.has(name)) continue;
        for (const domain of ["", `; domain=${window.location.hostname}`, "; domain=.tavonel.com"]) {
          document.cookie = `${name}=; max-age=0; path=/${domain}; SameSite=Lax; Secure`;
        }
      }
    }
    try { window.localStorage.setItem(CONSENT_KEY, JSON.stringify({ allowed, expires: Date.now() + 180 * 24 * 60 * 60 * 1000 })); } catch { /* this page choice still works */ }
    setConsent(allowed);
    setEditing(false);
    // On withdrawal reload: the reload is what unloads the Google runtime, and it takes the
    // Clarity tag and its session with it. The Vercel collector needs no reload: it unmounts
    // here, it sends a page view only when its component asks, and its `beforeSend` reads the
    // stored refusal before every send (GX-03, components/vercel-collector.tsx).
    if (!allowed) unloadAnalytics();
  }

  function consentPanel() {
    const surface = consentSurface({ measured: Boolean(location), ready, consent, editing, navOpen });
    if (surface === "nothing") return null;
    if (surface === "prompt" && (!revealed || !filmClear || (!editing && !proofClear))) return null;
    /*
      G1-033. After a choice the reopen control is the footer's, so this draws nothing -- unless the
      page has no footer to carry it, in which case the old floating pill is the only withdrawal
      path there is and it stays. Never both.
    */
    if (surface === "settings") {
      if (anchored) return null;
      return <button className={`${styles.settings} ${styles.floating}`} onClick={() => setEditing(true)}>{copy.settings}</button>;
    }
    // Escape closes the card as the refuse button does; reopened from the footer, it only closes.
    const onKeyDown = (event: React.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (consent === null) choose(false);
      else setEditing(false);
    };
    return <section className={styles.panel} aria-label={copy.region} data-marketing-consent-panel="" onKeyDown={onKeyDown}>
      <div className={styles.inner}>
        <p>{copy.prompt} <a href="/privacy">{copy.privacy}</a></p>
        <div className={styles.actions}>
          <button onClick={() => choose(false)}>{copy.refuse}</button>
          <button onClick={() => choose(true)}>{copy.allow}</button>
        </div>
      </div>
    </section>;
  }

  // One stable tree: the collector is always the first child, so a change of surface (the prompt
  // revealing, the phone menu opening) never remounts it -- every mount sends a page view.
  // GX-03 (founder, 2026-11-09): cookieless page views run before a choice and stop at a refusal,
  // so the gate is `consent !== false`. Interaction events still need a yes (relayToVercel).
  return <>
    {process.env.NEXT_PUBLIC_TAVONEL_ANALYTICS_ENABLED === "1" && ready && consent !== false && location
      ? <Suspense fallback={null}><VercelCollector ready={ready} consent={consent} location={location} /></Suspense> : null}
    {consentPanel()}
  </>;
}
