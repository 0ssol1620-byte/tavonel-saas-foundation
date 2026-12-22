"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FocusEvent, ReactNode } from "react";
import {
  buildStories,
  CAMERA_LIMITS,
  clampCamera,
  DEFAULT_CAMERA,
  describeOverview,
  describeParts,
  idsDigest,
  layoutWorld,
  pick,
  projectLayout,
  recordSource,
} from "@/lib/v34/world-geometry";
import type { Camera, CorpusNode, WorldCorpus, WorldKind, WorldLayout, WorldMode } from "@/lib/v34/world-geometry";
import { trackFunnel } from "@/lib/funnel-events";
import { DRIFT_BUDGET, FOCUS_BUDGET } from "@/lib/v34/world-budget";
import { freezeSeedLabel, frozenCamera, parseWorldForce } from "@/lib/v34/world-freeze";
import type { WorldForceState } from "@/lib/v34/world-freeze";
import type { WorldRenderer } from "./renderer-types";
import styles from "./world.module.css";

/*
  The interactive half of the world instrument. The server renders the static SVG (passed in as
  children), the legend and the counts; this island adds the live view on top of them and never
  replaces what they say.

  Nothing loads on mount. The corpus is fetched, with subresource integrity, once the instrument is
  near the viewport, its static image has loaded and the browser has an idle moment (so the live view
  never competes with the LCP image). The home hero under 900px waits longer before that automatic
  load, because the corpus parse, shader chunk and first mesh otherwise land inside the mobile TBT
  window; a pointer or focus still starts it at once, and it draws the same records when it starts.
  Graphics are WebGL, then Canvas2D, then the static image that is already on the page. Save-data and
  2G-class connections stay on the static image until "Explore the layers" is pressed, and that button
  is also the way to retry after a failed load.

  The hero hides the toolbar and the finder (they are /world's) and keeps one small pause/play button
  on the stage. It picks records now: a hover or a tap puts one in the info line with the focus ring; on
  the focused canvas the arrow keys move through the shown records and Enter selects the first one, and
  Escape clears the selection. A Claim opens the page it was read from (the panel the server rendered).
  On /world the selected record is kept in the URL as `?record=<id>`, so a reload or a shared link opens
  the same record, and popstate restores it.

  Three motion layers, all driven by elapsed time and all off together under prefers-reduced-motion, the
  pause control, ?v34-world=freeze, a hidden tab, an off-screen stage, or a lost frame budget:
    L1  camera drift   yaw 0.0025 rad per 25 ms (5.73 deg/s), pitch a hair either side of where it began
    L2  edge flow      a bright head travelling along 8 % of the relationships (shader-side, `time` uniform)
    L3  focus cycle    every 6 s the next story, interleaved so a Claim is never more than a step away
  A pointer interaction holds the cycle for 12 s, and a hover or keyboard focus on the claim panel holds it until the reader leaves; a drag stops the ambient motion for good, as it always did.

  Frames are timed: when the p95 of the last 30 draws is over 4 ms the pixel-ratio cap steps 2 -> 1.5
  -> 1, and if it is still over, the ambient motion stops. The recent average is data-frame-ms.

  Test hooks for the QA harness (documented in the lane receipt):
    data-mode          webgl | canvas2d | static   what is drawing now
    data-node-count    records the active mode drew (particles are not records)
    data-edge-count    relationships the active mode drew
    data-ids-sha       SHA-256 of the sorted ids and a|relation|b lines (absent when crypto.subtle is)
    data-forced        the force switches in effect: no-webgl, no-2d, freeze, seed=<n>
    data-ambient       on | off   whether the loop is running ambient motion right now
    data-focus-id      the record in focus (cycle, hover, tap, key or selection); absent when none
    data-evidence-id   the Claim record whose source page is open; absent when none
    data-freeze-seed   the seed a frozen frame was drawn from (absent unless frozen)
    data-frame-ms      average draw time of the last 30 frames, in ms
    data-save-data     present when save-data or a 2G-class connection keeps the hero static
    data-deferred-load present on the under-900px home hero, whose automatic load waits out the TBT window
    ?v34-world=no-webgl | no-2d | no-webgl,no-2d   (or localStorage "v34-world") force a mode down
    ?v34-world=freeze[,seed=<n>]   stop ambient motion and pin the camera to a seed (visual regression)
    document.documentElement.dataset.v34WorldInstances   live instance count (leak check)
*/

type Gfx = "webgl" | "canvas2d" | "static";
type Load = "idle" | "loading" | "ready" | "error";

/** One Claim's page, from the server: the ProofSurface to draw, and the plain text the island puts in its caption. */
export type WorldClaimPanel = {
  recordId: string;
  panel: ReactNode;
  /** `exploreHref` is the /explore passage for this record, or null when the sample holds none: no link is drawn for null. */
  meta: { label: string; pageLabel: string; bboxLabel: string; excerpt: string; exploreHref: string | null };
};

export type WorldIslandProps = {
  variant: "hero" | "full";
  corpusPath: string;
  corpusIntegrity: string;
  /** What the static SVG on the page draws, computed on the server from the same layout. */
  expected: { records: number; relations: number; idsSha: string };
  overview: string;
  legend: { kind: WorldKind; layer: number; color: string; count: number }[];
  claims: WorldClaimPanel[];
  /** The static SVG `<img>`. It stays on the page until a live mode is drawing. */
  children: ReactNode;
};

const STATUS = {
  loading: "Loading the interactive view…",
  webgl: "Interactive World · drag to orbit · select a record to inspect",
  canvas2d: "Interactive World · compatible graphics mode · drag to orbit",
  lost: "Graphics context lost · continuing in compatible graphics mode · drag to orbit",
  static: "Static overview · select a record to inspect it",
  error: "Couldn't load the interactive view",
} as const;

const HERO_STATUS: Record<keyof typeof STATUS, string> = {
  ...STATUS,
  webgl: "Interactive World · drag to orbit",
  canvas2d: "Interactive World · compatible graphics mode",
  lost: "Graphics context lost · compatible graphics mode",
  static: "Static overview · every record and relationship",
};

/** The p95 CPU submit time of one draw (performance.now() around draw(), not the frame interval: the rAF cadence is already capped by FRAME_MS). Past the ladder's last step the ambient motion stops. */
const FRAME_BUDGET_MS = 4;
const DPR_LADDER = [1.5, 1] as const;
const FRAME_WINDOW = 30;

const FRAME_MS = { webgl: 25, canvas2d: 45 } as const;
/** How long a pointer, tap or key holds the focus cycle. */
const HOLD_MS = 12_000;
/** The first step of the cycle waits this long, so the hero opens on the whole graph and not on a panel. */
const FIRST_STEP_MS = 2_500;
/** The home hero's narrow layout: the same live World, started later when nobody has asked for it yet. */
const HERO_NARROW_QUERY = "(max-width: 899px)";
/** After the static image loads, the narrow hero's automatic start waits this long, then for idle. */
const HERO_NARROW_AUTO_LOAD_DELAY_MS = 2_600;
const HERO_NARROW_DPR_CAP = 1.5;
const HERO_NARROW_FRAME_MS = 34;

function isNarrowHero(variant: WorldIslandProps["variant"]): boolean {
  return variant === "hero" && window.matchMedia(HERO_NARROW_QUERY).matches;
}

/** Resolves in an idle moment (or at the timeout), and at once when the owning effect is cleaned up. */
function yieldToIdle(signal: AbortSignal, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let idleHandle: number | null = null;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      signal.removeEventListener("abort", done);
      if (idleHandle !== null) window.cancelIdleCallback(idleHandle);
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    };
    const done = () => {
      cleanup();
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    if (typeof window.requestIdleCallback === "function") idleHandle = window.requestIdleCallback(done, { timeout: timeoutMs });
    else timeoutHandle = setTimeout(done, 0);
  });
}

function isWorldCorpus(value: unknown): value is WorldCorpus {
  const v = value as Partial<WorldCorpus> | null;
  return !!v && typeof v === "object" && Array.isArray(v.nodes) && Array.isArray(v.edges) && typeof v.sources === "object" && v.sources !== null;
}

/** The /world selection query key: the focused record's id, kept in sync so a reload or shared link restores it. */
const RECORD_PARAM = "record";

function readRecordParam(): string | null {
  try {
    return new URLSearchParams(window.location.search).get(RECORD_PARAM);
  } catch {
    return null;
  }
}

function writeRecordParam(id: string | null): void {
  try {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set(RECORD_PARAM, id);
    else url.searchParams.delete(RECORD_PARAM);
    window.history.replaceState(window.history.state, "", url);
  } catch {
    /* history is unavailable (sandboxed frame); the selection still works in memory */
  }
}

/** The force switches the QA harness uses; the raw value is read once per mount and parsed by `world-freeze`. */
function readForced(): WorldForceState {
  let raw = "";
  try {
    raw = new URLSearchParams(window.location.search).get("v34-world") ?? "";
  } catch {
    raw = "";
  }
  if (!raw) {
    try {
      raw = window.localStorage.getItem("v34-world") ?? "";
    } catch {
      raw = "";
    }
  }
  return parseWorldForce(raw);
}

export function WorldIsland({ variant, corpusPath, corpusIntegrity, expected, overview, legend, claims, children }: WorldIslandProps) {
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const cameraRef = useRef<Camera>({ ...DEFAULT_CAMERA });
  const layoutRef = useRef<WorldLayout | null>(null);
  const storiesRef = useRef<string[]>([]);
  const rendererRef = useRef<WorldRenderer | null>(null);
  const sceneForRef = useRef<{ renderer: WorldRenderer; layout: WorldLayout } | null>(null);
  const sceneReadyRef = useRef(false);
  const narrowHeroRef = useRef(false);
  const motionRef = useRef(false);
  const visibleRef = useRef(false);
  const dirtyRef = useRef(false);
  const loop = useRef({ frame: 0, last: 0, clock: 0, anchor: null as { pitch: number; t0: number } | null, step: 0, next: FIRST_STEP_MS });
  const meter = useRef({ samples: [] as number[], skip: 0, cap: 2 });
  /** Who owns the focus: a pointer, tap or key (`user`), else the cycle. `hold` is the time (performance.now) the cycle waits for; `shown`, `easeFrom` and `at` time the ease between two foci. */
  const who = useRef({ user: null as string | null, cycle: null as string | null, hold: 0, over: false, hovered: false, easeFrom: null as string | null, shown: null as string | null, at: -1e9, instant: false });

  const [hydrated, setHydrated] = useState(false);
  const [wantLoad, setWantLoad] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [saveData, setSaveData] = useState(false);
  const [deferredLoad, setDeferredLoad] = useState(false);
  const [sceneReady, setSceneReady] = useState(false);
  const [load, setLoad] = useState<Load>("idle");
  const [corpus, setCorpus] = useState<WorldCorpus | null>(null);
  const [gfx, setGfx] = useState<Gfx>("webgl");
  const [forced, setForced] = useState<WorldForceState>({ noWebgl: false, no2d: false, freeze: false, seed: null, label: "" });
  const [renderer, setRenderer] = useState<WorldRenderer | null>(null);
  const [lost, setLost] = useState(false);
  const [mode, setMode] = useState<WorldMode>("layers");
  const [claimOverlay, setClaimOverlay] = useState(false);
  const [focus, setFocus] = useState<{ id: string | null; user: boolean }>({ id: null, user: false });
  const [query, setQuery] = useState("");
  const [motion, setMotion] = useState(false);
  const [rendered, setRendered] = useState<{ nodes: number; edges: number; sha: string | null } | null>(null);
  const focusId = focus.id;

  const layout = useMemo(() => (corpus ? layoutWorld(corpus, mode) : null), [corpus, mode]);
  const byId = useMemo(() => new Map((corpus?.nodes ?? []).map((n) => [n.id, n])), [corpus]);
  const records = useMemo(
    () => [...(corpus?.nodes ?? [])].sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label)),
    [corpus],
  );
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? records.filter((n) => [n.label, n.domain, n.kind, n.note].join(" ").toLowerCase().includes(q)) : records;
  }, [records, query]);
  /** The records the arrow keys walk: the same filtered list the finder shows. */
  const shownRef = useRef<CorpusNode[]>([]);
  useEffect(() => {
    shownRef.current = shown;
  }, [shown]);

  /* The focus the scene shows is the visitor's if there is one, else the cycle's. */
  const sync = useCallback(() => {
    const w = who.current;
    const next = { id: w.user ?? w.cycle, user: w.user !== null };
    setFocus((was) => (was.id === next.id && was.user === next.user ? was : next));
  }, []);
  /** A pointer, tap, key or selection took the focus (null gives it back): the cycle waits HOLD_MS. `commit` mirrors it to the URL on /world. */
  const choose = useCallback(
    (next: string | null, commit = true) => {
      who.current.user = next;
      who.current.hold = performance.now() + HOLD_MS;
      sync();
      if (commit && variant === "full") writeRecordParam(next);
    },
    [sync, variant],
  );

  /**
    The claim panel holds the cycle while it is read: a hover or keyboard focus inside the slot
    pauses the 6 s step, so the panel never swaps under the reader (Q4). Leaving gives the cycle
    HOLD_MS before it steps again, the same wait a pointer, tap or key gets.
  */
  const holdClaimCycle = useCallback(() => {
    who.current.hold = Number.POSITIVE_INFINITY;
  }, []);
  const releaseClaimCycle = useCallback(() => {
    who.current.hold = performance.now() + HOLD_MS;
  }, []);
  const releaseClaimCycleOnBlur = useCallback((e: FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) releaseClaimCycle();
  }, [releaseClaimCycle]);

  /* The render loop runs only while something is moving. A drag, a mode switch or a resize marks the
     scene dirty and takes one frame; ambient motion keeps the loop going while the instrument is
     on screen, the tab is visible and the camera is not paused; a focus ease keeps it going for 900 ms. */
  const kick = useCallback(() => {
    const s = loop.current;
    if (s.frame) return;
    const step = (t: number) => {
      s.frame = 0;
      const r = rendererRef.current;
      if (!r) return;
      const [drift, fx] = [DRIFT_BUDGET, FOCUS_BUDGET];
      const w = who.current;
      let again = false;
      if (motionRef.current && visibleRef.current && !document.hidden) {
        again = true;
        const frameMs = narrowHeroRef.current && r.kind === "webgl" ? HERO_NARROW_FRAME_MS : FRAME_MS[r.kind];
        if (t - s.last >= frameMs) {
          // Elapsed time, not a fixed step: 60 Hz, 120 Hz and a janky frame drift the same distance per second.
          const dt = Math.min(t - (s.last || t - drift.frameMs), 100);
          s.last = t;
          s.clock += dt;
          const c = cameraRef.current;
          // The pitch swings around where the camera was when motion began, so a drag is never snapped back from.
          s.anchor ??= { pitch: c.pitch, t0: s.clock };
          const yaw = c.yaw + drift.yawRadiansPerFrame * (dt / drift.frameMs);

          // sin(t / 17 s), as the plan writes it: a slow swing of a few thousandths of a radian, not a 17-second period.
          cameraRef.current = clampCamera({ yaw, pitch: s.anchor.pitch + drift.pitchAmplitude * Math.sin((s.clock - s.anchor.t0) / drift.pitchPeriodMs), distance: c.distance });
          dirtyRef.current = true;
          if (t >= w.hold) {
            // A tap or key lets go after HOLD_MS; a hover keeps its record while the pointer stays on it.
            if (w.user && !w.over) choose(null);
            else if (!w.user && s.clock >= s.next && storiesRef.current.length) {
              w.cycle = storiesRef.current[s.step++ % storiesRef.current.length]!;
              s.next = s.clock + fx.cycleMs;
              sync();
            }
          }
        }
      } else {
        s.anchor = null;
        s.last = 0;
      }
      const ease = w.instant ? 1 : Math.min(1, (t - w.at) / fx.easeMs);
      if (ease < 1) {
        again = true;
        dirtyRef.current = true;
      }
      if (dirtyRef.current) {
        dirtyRef.current = false;
        const started = performance.now();
        r.draw(cameraRef.current, s.clock / 1000, ease);
        const m = meter.current;
        // ponytail: CPU time of draw(); a GPU-bound stall shows as a late frame, not here. Add a timer query if that matters.
        if (m.skip > 0) m.skip--;
        else if (m.samples.push(performance.now() - started) >= FRAME_WINDOW) {
          const sorted = [...m.samples].sort((a, b) => a - b);
          rootRef.current?.setAttribute("data-frame-ms", (m.samples.reduce((a, b) => a + b, 0) / m.samples.length).toFixed(1));
          m.samples = [];
          if (sorted[Math.ceil(FRAME_WINDOW * 0.95) - 1]! > FRAME_BUDGET_MS) {
            const next = DPR_LADDER.find((cap) => cap < m.cap);
            if (next) {
              m.cap = next;
              m.skip = 5;
              r.setDprCap(next);
              dirtyRef.current = true;
            } else {
              motionRef.current = false;
              setMotion(false);
            }
          }
        }
      }
      if (again) s.frame = requestAnimationFrame(step);
    };
    s.frame = requestAnimationFrame(step);
  }, [choose, sync]);

  const invalidate = useCallback(() => {
    dirtyRef.current = true;
    kick();
  }, [kick]);

  /* A camera the user set. Drops the ambient anchor so the drift resumes from here instead of snapping back. */
  const setCamera = useCallback(
    (next: Camera) => {
      cameraRef.current = clampCamera(next);
      loop.current.anchor = null;
      invalidate();
    },
    [invalidate],
  );

  const stopMotion = useCallback(() => {
    motionRef.current = false;
    setMotion(false);
  }, []);

  /* Mount: counters, force switches, motion preference, visibility, and the lazy-load trigger. */
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const dataset = document.documentElement.dataset;
    const state = loop.current;
    dataset.v34WorldInstances = String(Number(dataset.v34WorldInstances ?? "0") + 1);
    const f = readForced();
    setForced(f);
    const startGfx: Gfx = f.noWebgl ? (f.no2d ? "static" : "canvas2d") : "webgl";
    setGfx(startGfx);
    // The controls appear once the faces have settled: a face arriving after they show would resize them in view.
    let mounted = true;
    void document.fonts.ready.then(() => {
      if (mounted) setHydrated(true);
    });

    const wide = window.matchMedia("(min-width: 900px)");
    const syncClaimOverlay = () => setClaimOverlay(wide.matches);
    syncClaimOverlay();
    wide.addEventListener("change", syncClaimOverlay);
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    const lean = connection?.saveData === true || /2g$/.test(connection?.effectiveType ?? "");
    const narrowHero = isNarrowHero(variant);
    narrowHeroRef.current = narrowHero;
    setDeferredLoad(narrowHero);
    setSaveData(lean);
    meter.current.cap = Math.min(window.devicePixelRatio || 1, narrowHero ? HERO_NARROW_DPR_CAP : 2);
    // A frozen frame is the state with no time in it: the seed's camera, drawn once, and no loop.
    if (f.freeze) cameraRef.current = frozenCamera(f.seed ?? 0);
    // No ambient motion under reduced motion, or when a frozen frame was asked for; the frame meter stops it on a slow device.
    const startMotion = !reduce.matches && !f.freeze;
    motionRef.current = startMotion;
    who.current.instant = !startMotion;
    setMotion(startMotion);
    const onReduce = () => {
      if (reduce.matches) {
        motionRef.current = false;
        who.current.instant = true;
        setMotion(false);
      }
    };
    reduce.addEventListener("change", onReduce);

    let requested = false;
    let idleHandle: number | null = null;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((e) => e.isIntersecting);
        visibleRef.current = visible;
        if (visible) kick();
        if (visible && !lean && !requested) {
          requested = true;
          // After the LCP image has loaded and been given a frame, then an idle moment: the live view never delays it.
          const img = root.querySelector("img");
          const loaded =
            !img || img.complete
              ? Promise.resolve()
              : new Promise<void>((done) => {
                  img.addEventListener("load", () => done(), { once: true });
                  img.addEventListener("error", () => done(), { once: true });
                });
          void loaded.then(() => {
            if (!mounted) return;
            // Two frames and a beat. The hero image is the LCP element, and starting the corpus fetch, layout and mesh on the
            // next frame held its paint to ~3 s on a throttled phone (Lighthouse: render delay 2,004 ms). The live view can wait.
            requestAnimationFrame(() => requestAnimationFrame(() => {
              if (!mounted) return;
              timeoutHandle = setTimeout(
                () => {
                  if (!mounted) return;
                  if (typeof window.requestIdleCallback === "function") {
                    idleHandle = window.requestIdleCallback(() => setWantLoad(true), { timeout: narrowHero ? 1000 : 2000 });
                  } else setWantLoad(true);
                },
                narrowHero ? HERO_NARROW_AUTO_LOAD_DELAY_MS : 200,
              );
            }));
          });
        }
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(stageRef.current ?? root);

    const onVisibility = () => {
      if (!document.hidden) kick();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      mounted = false;
      dataset.v34WorldInstances = String(Math.max(0, Number(dataset.v34WorldInstances ?? "1") - 1));
      if (dataset.v34WorldInstances === "0") delete dataset.v34WorldInstances;
      wide.removeEventListener("change", syncClaimOverlay);
      reduce.removeEventListener("change", onReduce);
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      if (idleHandle !== null) window.cancelIdleCallback(idleHandle);
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
      cancelAnimationFrame(state.frame);
      state.frame = 0;
    };
  }, [kick, variant]);

  useEffect(() => {
    motionRef.current = motion;
    if (motion) kick();
  }, [motion, kick]);

  /* Corpus: fetched once, verified by the browser against the SRI token, never retried silently. */
  useEffect(() => {
    if (!wantLoad) return;
    const controller = new AbortController();
    setLoad("loading");
    (async () => {
      try {
        const response = await fetch(corpusPath, { integrity: corpusIntegrity, cache: "force-cache", signal: controller.signal });
        if (!response.ok) throw new Error(`corpus request failed with ${response.status}`);
        const data: unknown = await response.json();
        if (!isWorldCorpus(data)) throw new Error("corpus has an unexpected shape");
        // The narrow hero yields between parsing the corpus and the layout/render it triggers, so the
        // two do not stack into one long task. The layout itself is built once, by the useMemo below.
        if (isNarrowHero(variant)) await yieldToIdle(controller.signal, 500);
        if (controller.signal.aborted) return;
        setCorpus(data);
        setLoad("ready");
      } catch {
        if (!controller.signal.aborted) setLoad("error");
      }
    })();
    return () => controller.abort();
  }, [wantLoad, attempt, corpusPath, corpusIntegrity, variant]);

  /* Graphics: the effect owns one canvas, its renderer and its listeners, and releases all of them. A failure
     moves one step down the chain on a fresh canvas, because a canvas that has held a GL context cannot give a 2D one. */
  useEffect(() => {
    const stage = stageRef.current;
    if (load !== "ready" || gfx === "static" || !stage) return;
    const canvas = document.createElement("canvas");
    canvas.className = styles.canvas;
    canvas.setAttribute("data-v34-layer", "");
    canvas.setAttribute("role", "application");
    canvas.setAttribute("aria-roledescription", "interactive World");
    canvas.setAttribute(
      "aria-label",
      variant === "hero"
        ? "Interactive projection of the public reference corpus. Use the arrow keys to move between records and Escape to clear the selection."
        : "Interactive projection of the public reference corpus. Use the arrow keys to move between records, Enter to select the first record and Escape to clear the selection. The record finder below lists the same records.",
    );
    canvas.tabIndex = 0;
    stage.append(canvas);
    // A portrait stage looks down on the layers a little more, so the graph fills its height as well as its width.
    const box = stage.getBoundingClientRect();
    if (!forced.freeze && box.width < box.height * 1.2 && cameraRef.current.pitch === DEFAULT_CAMERA.pitch) cameraRef.current = { ...cameraRef.current, pitch: 0.5 };

    let cancelled = false;
    const controller = new AbortController();
    const narrowHero = isNarrowHero(variant);
    let made: WorldRenderer | null = null;
    const fallback = (from: Gfx): Gfx => (from === "webgl" && !forced.no2d ? "canvas2d" : "static");

    const pointers = new Map<number, { x: number; y: number }>();
    let travel = 0;
    let startX = 0;
    let startY = 0;
    const orbit = (dx: number, dy: number) => {
      const c = cameraRef.current;
      setCamera({ ...c, yaw: c.yaw + dx * 0.008, pitch: c.pitch + dy * 0.008 });
    };
    const zoom = (ratio: number) => setCamera({ ...cameraRef.current, distance: cameraRef.current.distance * ratio });
    const pickAt = (e: PointerEvent): string | null => {
      const rect = canvas.getBoundingClientRect();
      return layoutRef.current ? pick(projectLayout(layoutRef.current, cameraRef.current, rect.width, rect.height), e.clientX - rect.left, e.clientY - rect.top) : null;
    };
    const onDown = (e: PointerEvent) => {
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        /* a pointer that is already gone cannot be captured; the gesture just ends */
      }
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 1) {
        startX = e.clientX;
        startY = e.clientY;
        travel = 0;
      }
      stopMotion();
      who.current.hold = performance.now() + HOLD_MS;
      canvas.focus({ preventScroll: true });
    };
    const onMove = (e: PointerEvent) => {
      const prev = pointers.get(e.pointerId);
      if (!prev) {
        // No button down: a hover. It names the nearest record, and leaving the canvas gives the cycle its focus back.
        if (e.pointerType === "mouse" || e.pointerType === "pen") {
          who.current.over = true;
          const hit = pickAt(e);
          if (hit !== who.current.user) {
            who.current.hovered = hit !== null;
            choose(hit, false);
          }
        }
        return;
      }
      const cur = { x: e.clientX, y: e.clientY };
      if (e.pointerType === "touch") {
        // One finger belongs to the page (vertical scroll); two fingers orbit and pinch.
        if (pointers.size === 2) {
          const other = [...pointers].find(([pid]) => pid !== e.pointerId)?.[1];
          if (other) {
            const before = Math.hypot(prev.x - other.x, prev.y - other.y);
            const after = Math.hypot(cur.x - other.x, cur.y - other.y);
            orbit((cur.x - prev.x) / 2, (cur.y - prev.y) / 2);
            if (before > 0 && after > 0) zoom(before / after);
          }
        }
      } else if (pointers.size === 1) {
        orbit(cur.x - prev.x, cur.y - prev.y);
      }
      pointers.set(e.pointerId, cur);
      travel = Math.max(travel, Math.hypot(cur.x - startX, cur.y - startY));
    };
    const onUp = (e: PointerEvent) => {
      // A tap (under 5 px of travel) picks; a drag never does.
      if (pointers.size === 1 && pointers.has(e.pointerId) && travel < 5) {
        who.current.hovered = false;
        choose(pickAt(e));
      }
      pointers.delete(e.pointerId);
    };
    const onLeave = () => {
      who.current.over = false;
      // Off the canvas the cycle's own record comes back at once; a tap or a key keeps its record for HOLD_MS.
      if (who.current.hovered) {
        who.current.hovered = false;
        choose(null, false);
      }
    };
    const onCancel = (e: PointerEvent) => void pointers.delete(e.pointerId);
    // The wheel zooms only with ctrl/pinch or once the canvas has focus; otherwise it scrolls the page.
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && document.activeElement !== canvas) return;
      e.preventDefault();
      zoom(Math.exp(e.deltaY * 0.0015));
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        choose(null);
        canvas.blur();
        return;
      }
      const list = shownRef.current;
      if (!list.length) return;
      if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1;
        const current = who.current.user ?? who.current.cycle;
        const at = current ? list.findIndex((n) => n.id === current) : -1;
        const next = at === -1 ? (step > 0 ? 0 : list.length - 1) : (at + step + list.length) % list.length;
        who.current.over = false;
        who.current.hovered = false;
        choose(list[next]!.id);
        return;
      }
      if (e.key === "Enter") {
        // A focused record already opens its Claim panel; with none focused, Enter picks the first shown record.
        if (who.current.user ?? who.current.cycle) return;
        e.preventDefault();
        choose(list[0]!.id);
      }
    };
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointerleave", onLeave);
    canvas.addEventListener("pointercancel", onCancel);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("keydown", onKey);
    const resize = new ResizeObserver(() => invalidate());
    resize.observe(stage);

    (async () => {
      try {
        if (gfx === "webgl") {
          const m = await import("./webgl-renderer");
          if (cancelled) return;
          // Split the lazy chunk's parse from shader compilation on the narrow hero.
          if (narrowHero) await yieldToIdle(controller.signal, 500);
          if (cancelled) return;
          made = m.createWebglRenderer(canvas, {
            onContextLost: () => {
              setLost(true);
              setGfx(fallback("webgl"));
            },
          });
        } else {
          const m = await import("./canvas2d-renderer");
          if (cancelled) return;
          if (narrowHero) await yieldToIdle(controller.signal, 500);
          if (cancelled) return;
          made = m.createCanvas2dRenderer(canvas);
        }
        rendererRef.current = made;
        setRenderer(made);
      } catch {
        if (!cancelled) setGfx(fallback(gfx));
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      resize.disconnect();
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("pointercancel", onCancel);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("keydown", onKey);
      made?.dispose();
      if (rendererRef.current === made) rendererRef.current = null;
      setRenderer(null);
      setRendered(null);
      canvas.remove();
    };
  }, [load, gfx, forced.no2d, forced.freeze, invalidate, setCamera, stopMotion, choose, variant]);

  useLayoutEffect(() => {
    layoutRef.current = layout;
    storiesRef.current = layout ? buildStories(layout) : [];
  }, [layout]);

  /* Scene: drawn synchronously on change so the static image is never swapped for a blank canvas. A change of
     focus keeps the old one for the shader to ease away from (900 ms; none under reduced motion or a freeze).
     The narrow hero's first scene for a renderer/layout pair is the exception: building and uploading the mesh
     waits for idle, while the transparent canvas leaves the static image visible. Later focus changes are
     synchronous again. */
  useLayoutEffect(() => {
    if (!renderer || !layout) return;
    const w = who.current;
    if (w.shown !== focusId) {
      w.easeFrom = w.shown;
      w.shown = focusId;
      w.at = performance.now();
    }
    const run = () => {
      renderer.setDprCap(meter.current.cap);
      renderer.setScene(layout, focusId, w.easeFrom);
      renderer.draw(cameraRef.current, loop.current.clock / 1000, w.instant ? 1 : 0);
      sceneForRef.current = { renderer, layout };
      if (!sceneReadyRef.current) {
        sceneReadyRef.current = true;
        setSceneReady(true);
      }
      meter.current.skip = 5;
      kick();
    };
    const built = sceneForRef.current?.renderer === renderer && sceneForRef.current.layout === layout;
    if (built || !isNarrowHero(variant)) {
      run();
      return;
    }
    if (sceneReadyRef.current) {
      sceneReadyRef.current = false;
      setSceneReady(false);
    }
    const controller = new AbortController();
    void yieldToIdle(controller.signal, 500).then(() => {
      if (!controller.signal.aborted) run();
    });
    return () => controller.abort();
  }, [renderer, layout, focusId, kick, variant]);

  /* /world: the record in `?record=` is selected once the corpus is here, and a popstate (back/forward or a
     pasted link) applies the same rule. An id the corpus does not hold leaves the selection empty. */
  useEffect(() => {
    if (variant !== "full") return;
    const applyFromUrl = () => {
      const id = readRecordParam();
      if (id && byId.has(id)) {
        who.current.hold = performance.now() + HOLD_MS;
        choose(id);
      } else if (!id && who.current.user !== null) {
        choose(null);
      }
    };
    if (corpus) applyFromUrl();
    window.addEventListener("popstate", applyFromUrl);
    return () => window.removeEventListener("popstate", applyFromUrl);
  }, [variant, corpus, byId, choose]);

  /* What the active mode actually drew, and the digest of it, for the QA data attributes. */
  useEffect(() => {
    if (!renderer || !layout || !sceneReady) return;
    let stale = false;
    const { nodes, edges } = renderer.stats();
    idsDigest(layout)
      .catch(() => null)
      .then((sha) => {
        if (!stale) setRendered({ nodes, edges, sha });
      });
    return () => {
      stale = true;
    };
  }, [renderer, layout, sceneReady]);

  const requestLoad = () => setWantLoad(true);
  // Save-data keeps the static image until the button is pressed; a stray tap or focus does not spend the data.
  const requestOnTouch = () => {
    if (!saveData) requestLoad();
  };

  const active: Gfx = renderer && sceneReady ? renderer.kind : "static";
  const text = variant === "hero" ? HERO_STATUS : STATUS;
  const status =
    load === "error"
      ? text.error
      : load === "loading" || (load === "ready" && gfx !== "static" && (!renderer || !sceneReady))
        ? text.loading
        : renderer?.kind === "webgl"
          ? text.webgl
          : renderer?.kind === "canvas2d"
            ? lost
              ? text.lost
              : text.canvas2d
            : text.static;

  const focusNode: CorpusNode | undefined = focusId ? byId.get(focusId) : undefined;
  const parts = focusNode && corpus ? describeParts(focusNode, corpus) : null;
  const source = focusNode && corpus ? recordSource(corpus, focusNode) : null;
  const live = renderer !== null && sceneReady;
  // Only the wide overlay can open automatically without moving the controls below the graph.
  const claim = live && (focus.user || claimOverlay) ? claims.find((c) => c.recordId === focusId) : undefined;

  const reset = () => {
    who.current.cycle = null;
    choose(null);
    setQuery("");
    setCamera(forced.freeze ? frozenCamera(forced.seed ?? 0) : { ...DEFAULT_CAMERA });
  };
  const zoomBy = (step: number) => setCamera({ ...cameraRef.current, distance: cameraRef.current.distance + step });

  return (
    <div
      ref={rootRef}
      className={styles.root}
      data-world-root=""
      data-variant={variant}
      data-hydrated={hydrated}
      data-load={load}
      data-ready={live}
      data-measured={rendered !== null}
      data-mode={active}
      data-forced={forced.label || undefined}
      data-save-data={saveData || undefined}
      data-deferred-load={deferredLoad || undefined}
      data-node-count={rendered ? rendered.nodes : expected.records}
      data-edge-count={rendered ? rendered.edges : expected.relations}
      data-ids-sha={rendered ? (rendered.sha ?? undefined) : expected.idsSha}
      data-animating={motion && live ? "true" : undefined}
      data-ambient={live && motion ? "on" : "off"}
      data-focus-id={focusId ?? undefined}
      data-evidence-id={claim?.recordId}
      data-freeze-seed={freezeSeedLabel(forced)}
      onPointerDownCapture={requestOnTouch}
      onFocusCapture={requestOnTouch}
    >
      {/* The stage and the Claim page share one box, so a wide overlay is bounded by the stage and can never reach the controls below it. */}
      <div className={styles.stageFrame}>
        <div ref={stageRef} className={styles.stageCrop}>
          <div className={styles.fallback} data-v34-layer="">{children}</div>
          <button
            type="button"
            className={styles.explore}
            data-v34-layer=""
            onClick={() => (load === "error" ? setAttempt((n) => n + 1) : requestLoad())}
            disabled={load === "loading" || load === "ready"}
          >
            Explore the layers
          </button>
          {variant === "hero" ? (
            <button
              type="button"
              className={styles.heroPlay}
              data-v34-layer=""
              data-pause={live && motion ? "" : undefined}
              aria-label={live && motion ? "Pause camera" : "Play camera"}
              disabled={!live}
              onClick={() => setMotion((m) => !m)}
            />
          ) : null}
        </div>

        {/* The page a Claim was read from. It sits below the stage on phones and overlays wide stages. */}
        <div
          className={styles.claimSlot}
          data-claim-slot=""
          data-open={claim ? "true" : "false"}
          onMouseEnter={holdClaimCycle}
          onMouseLeave={releaseClaimCycle}
          onFocusCapture={holdClaimCycle}
          onBlurCapture={releaseClaimCycleOnBlur}
        >
          {claim ? claim.panel : <p className={styles.claimIdle} aria-hidden="true">Select a Claim to see the page it was read from.</p>}
          <div className={styles.claimText} aria-live="polite" aria-atomic="true">
            {claim ? (
              <>
                <p className={styles.claimHead} title={claim.meta.bboxLabel}>
                  <strong>{claim.meta.label}</strong> · {claim.meta.pageLabel}
                </p>
                <p className={styles.claimExcerpt}>{claim.meta.excerpt}</p>
                {claim.meta.exploreHref ? (
                  <a className={styles.claimSource} href={claim.meta.exploreHref} onClick={() => trackFunnel("world_to_explore", { from: "claim" })}>
                    Open the source passage in the compiled sample →
                  </a>
                ) : null}
              </>
            ) : null}
          </div>
        </div>
      </div>

      {variant === "full" ? (
        <div className={styles.toolbar} role="group" aria-label="World view controls" data-world-tools="">
          <div className={styles.segment} role="group" aria-label="Arrangement">
            {(["layers", "world"] as const).map((m) => (
              <button key={m} type="button" className={styles.control} aria-pressed={mode === m} disabled={!live} onClick={() => setMode(m)} data-world-mode={m}>
                {m === "layers" ? "Layers" : "World"}
              </button>
            ))}
          </div>
          <button type="button" className={styles.control} aria-label="Zoom in" disabled={!live} onClick={() => zoomBy(-CAMERA_LIMITS.zoomStep)}>
            +
          </button>
          <button type="button" className={styles.control} aria-label="Zoom out" disabled={!live} onClick={() => zoomBy(CAMERA_LIMITS.zoomStep)}>
            −
          </button>
          <button type="button" className={styles.control} disabled={!live} onClick={reset}>
            Reset
          </button>
          {/* Both labels share one cell, so the button keeps one width when the camera starts or stops. */}
          <button type="button" className={`${styles.control} ${styles.swap}`} aria-pressed={live && motion} disabled={!live} onClick={() => setMotion((m) => !m)}>
            <span>{live && motion ? "Pause camera" : "Play camera"}</span>
            <span className={styles.statusSizer} aria-hidden="true">
              {live && motion ? "Play camera" : "Pause camera"}
            </span>
          </button>
        </div>
      ) : null}

      {/* /world: every status this variant can say sits invisibly in the same cell, so the box is as tall as the longest of them and a change of state never moves what follows. The hero's are short and its box has a fixed height. */}
      <div className={styles.statusBox}>
        <p className={styles.status} role="status" data-world-status="">
          {status}
        </p>
        {variant === "full"
          ? Object.values(text).map((t) => (
              <span key={t} className={`${styles.status} ${styles.statusSizer}`} aria-hidden="true">
                {t}
              </span>
            ))
          : null}
      </div>

      {variant === "full" ? (
      <div className={styles.finder}>
        <label className={styles.field} htmlFor={`${id}-search`}>
          <span>Find a record</span>
          <input
            id={`${id}-search`}
            type="search"
            className={styles.input}
            value={query}
            placeholder="Search by name, domain or kind"
            autoComplete="off"
            aria-describedby={`${id}-count`}
            onChange={(e) => {
              setQuery(e.target.value);
              // Typing is an explicit request for the records, even on save-data: the search starts the load.
              if (!wantLoad) setWantLoad(true);
            }}
          />
        </label>
        <p id={`${id}-count`} className={styles.count}>
          {corpus
            ? `${shown.length.toLocaleString("en-US")} ${query.trim() ? "matching " : ""}records`
            : load === "loading"
              ? "Loading records…"
              : load === "error"
                ? "Records failed to load. Press Explore the layers to try again."
                : saveData
                  ? "Press Explore the layers to load records"
                  : "Records load when you search"}
        </p>
        <label className={styles.field} htmlFor={`${id}-select`}>
          <span>Record</span>
          <select id={`${id}-select`} className={styles.input} value={focusId ?? ""} onChange={(e) => choose(e.target.value || null)} data-world-select="">
            <option value="">Choose a record</option>
            {focusNode && !shown.some((n) => n.id === focusNode.id) ? (
              <option value={focusNode.id}>
                {focusNode.kind} · {focusNode.label} (selected)
              </option>
            ) : null}
            {shown.map((n) => (
              <option key={n.id} value={n.id}>
                {n.kind} · {n.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      ) : null}

      {/* The cycle moves this line every 6 s, so it is announced only when a person chose the record. */}
      <div className={styles.info} aria-live={focus.user ? "polite" : "off"} aria-atomic="true" data-world-info="">
        {parts && focusNode && corpus ? (
          <p className={styles.infoLine}>
            <strong>{parts.title}</strong> {variant === "hero" ? `${focusNode.kind} record · ${corpus.sources[focusNode.source]?.[0] ?? focusNode.source}` : parts.body}
          </p>
        ) : (
          <p className={styles.infoLine}>{corpus ? describeOverview(corpus, mode) : overview}</p>
        )}
        {source ? (
          <a className={styles.source} href={source.url} target="_blank" rel="noopener noreferrer">
            Inspect source →<span className={styles.visuallyHidden}> (opens in a new tab)</span>
          </a>
        ) : null}
      </div>

      {variant === "full" ? (
      <ul className={styles.legend} aria-label="Record kinds, one layer each">
        {legend.map((item) => (
          <li key={item.kind} className={styles.legendItem}>
            <svg className={styles.swatch} viewBox="0 0 10 10" aria-hidden="true" focusable="false">
              <circle cx="5" cy="5" r="5" fill={item.color} />
            </svg>
            <span className={styles.layerNumber}>{String(item.layer).padStart(2, "0")}</span> {item.kind} <span className={styles.legendCount}>{item.count.toLocaleString("en-US")}</span>
          </li>
        ))}
      </ul>
      ) : null}
    </div>
  );
}
