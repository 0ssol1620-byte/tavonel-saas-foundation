"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  buildStories,
  CAMERA_LIMITS,
  cameraMatrix,
  CINEMATIC,
  cinematicCamera,
  clampCamera,
  DEFAULT_CAMERA,
  describeOverview,
  describeParts,
  idsDigest,
  layoutWorld,
  pick,
  projectLayout,
  projectPoint,
  recordSource,
  stageAt,
  storyAt,
} from "@/lib/v34/world-geometry";
import type { Camera, CorpusNode, Stories, WorldCorpus, WorldKind, WorldLayout, WorldMode } from "@/lib/v34/world-geometry";
import { WORLD_BUDGET } from "@/lib/v34/world-budget";
import { freezeSeedLabel, frozenCamera, NO_FORCE, parseWorldForce } from "@/lib/v34/world-freeze";
import type { WorldForceState } from "@/lib/v34/world-freeze";
import type { Stage, WorldRenderer } from "./renderer-types";
import styles from "./world.module.css";

/*
  The interactive half of the world instrument. The server renders the static SVG (passed in as
  children), the legend and the counts; this island adds the live view on top of them and never
  replaces what they say.

  Nothing loads on mount. The corpus is fetched, with subresource integrity, once the instrument is
  near the viewport, its static image has loaded and the browser has an idle moment (so the live view
  never competes with the LCP image), at every width and on every pointer. Graphics are WebGL, then
  Canvas2D, then the static image that is already on the page. Save-data and 2G-class connections stay
  on the static image until "Explore the layers" is pressed, and that button is also the way to retry
  after a failed load.

  The hero hides the toolbar and the finder (they are /world's) and keeps one small pause/play button
  on the stage. It picks records now: a hover, a tap or the arrow keys put one in the info line with the
  focus ring, and a Claim opens the page it was read from (the panel the server rendered).

  Three motion layers, all driven by elapsed time and all off together under prefers-reduced-motion, the
  pause control, ?v34-world=freeze, a hidden tab, an off-screen stage, or a lost frame budget:
    L1  camera drift   yaw 0.0025 rad per 25 ms (5.73 deg/s), pitch a hair either side of where it began
    L2  edge flow      a bright head travelling along 8 % of the relationships (shader-side, `time` uniform)
    L3  focus cycle    every 6 s the next story, interleaved so a Claim is never more than a step away
  A pointer interaction holds the cycle for 12 s; a drag stops the ambient motion for good, as it always did.

  Frames are timed: when the p95 of the last 30 draws is over 4 ms the pixel-ratio cap steps 2 -> 1.5
  -> 1, and if it is still over, the ambient motion stops. The recent average is data-frame-ms.

  The hero also plays one cinematic per tab session (world-geometry `stageAt`): 9.2 s on a desktop, 6.4 s on a phone,
  the one real world condensing into its five layers, then the camera drawing back from 1 to 3 to 7 to 19 worlds that
  copy its mesh, then a settled scale model. It owns the camera while it runs, so the drift, the focus cycle and picking
  are off (a copy is never a record), and it ends on a drag, a wheel, the pause control, reduced motion or a slow
  frame ladder. The settled frame is what a returning tab and reduced motion see; an arrow key goes back to the one
  real world. Under it the loop stops: nothing drifts 19 worlds.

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
    data-cinematic     run | done | off   (hero only) the cinematic is playing, settled, or not in use (Canvas2D, /world)
    data-worlds        1 | 3 | 7 | 19   (hero only) how many worlds the scale model shows now
    data-scene-scale   1.000 .. 0.125   (hero only) the scene's scale; the camera itself stays at distance 9
    data-frame-ms      average draw time of the last 30 frames, in ms
    data-save-data     present when save-data or a 2G-class connection keeps the hero static
    ?v34-world=no-webgl | no-2d | no-webgl,no-2d   (or localStorage "v34-world") force a mode down
    ?v34-world=freeze[,seed=<n>]   stop ambient motion and pin the camera to a seed (visual regression)
    ?v34-world=cinematic            play the cinematic again even if this tab has seen it
    ?v34-world=cinematic,at=<s>     one still frame of the cinematic, s seconds into this device's playback (deterministic)
    document.documentElement.dataset.v34WorldInstances   live instance count (leak check)
*/

type Gfx = "webgl" | "canvas2d" | "static";
type Load = "idle" | "loading" | "ready" | "error";

/** One Claim's page, from the server: the ProofSurface to draw, and the plain text the island puts in its caption. */
export type WorldClaimPanel = {
  recordId: string;
  panel: ReactNode;
  meta: { label: string; pageLabel: string; bboxLabel: string; excerpt: string; href: string };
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
  loading: STATUS.loading,
  webgl: "Interactive World · drag to orbit",
  canvas2d: "Interactive World · compatible graphics mode",
  lost: "Graphics context lost · compatible graphics mode",
  static: "Static overview · every record and relationship",
  error: STATUS.error,
};

/** The p95 CPU submit time of one draw (performance.now() around draw(), not the frame interval: the rAF cadence is already capped by FRAME_MS). Past the ladder's last step the ambient motion stops. */
const FRAME_BUDGET_MS = 4;
const DPR_LADDER = [1.5, 1] as const;
const FRAME_WINDOW = 30;
/** While the cinematic runs the frame interval is held to 25 ms too (40 fps), and a miss drops the worlds drawn, 19 -> 13 -> 7 -> 1, as well as the pixel ratio. */
const GAP_BUDGET_MS = 25;
const WORLD_LADDER = [13, 7, 1] as const;
/** sessionStorage: set when a tab's cinematic starts; a returning tab shows the settled frame. */
const CINEMATIC_KEY = "v34-world-cinematic";
const p95 = (values: number[]) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] ?? 0;

const CAPTION = ["", "", "Multi-world architecture preview", "Scale topology model", "Built from a real reference corpus. World expansion is a scale model."] as const;

const FRAME_MS = { webgl: 25, canvas2d: 45 } as const;
/** How long a pointer, tap or key holds the focus cycle. */
const HOLD_MS = 12_000;
/** The most the focus may turn the camera in one step of the cycle: a nudge toward the record, never a spin. */
const NUDGE_MAX = 0.12;

function isWorldCorpus(value: unknown): value is WorldCorpus {
  const v = value as Partial<WorldCorpus> | null;
  return !!v && typeof v === "object" && Array.isArray(v.nodes) && Array.isArray(v.edges) && typeof v.sources === "object" && v.sources !== null;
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
  const storiesRef = useRef<Stories | null>(null);
  const rendererRef = useRef<WorldRenderer | null>(null);
  const motionRef = useRef(false);
  const visibleRef = useRef(false);
  const dirtyRef = useRef(false);
  const loop = useRef({ frame: 0, last: 0, clock: 0, anchor: null as { pitch: number; t0: number } | null, step: 0, next: 0, nudge: 0 });
  const meter = useRef({ samples: [] as number[], gaps: [] as number[], skip: 0, cap: 2 });
  /** The cinematic: `on` while the stage is drawn (running or settled), `run` while the clock advances; `u` is its time in desktop seconds, `of` the renderer it was decided for. */
  const cine = useRef({ on: false, run: false, u: 0, last: 0, speed: 1, phone: false, reduced: false, limit: CINEMATIC.worlds as number, stage: null as Stage | null, of: null as WorldRenderer | null });
  /** Who owns the focus: a pointer, tap or key (`user`), else the cycle. `hold` is the time (performance.now) the cycle waits for; `shown`, `easeFrom` and `at` time the ease between two foci. */
  const who = useRef({ user: null as string | null, cycle: null as string | null, hold: 0, over: false, hovered: false, easeFrom: null as string | null, shown: null as string | null, at: -1e9, instant: false });

  const [hydrated, setHydrated] = useState(false);
  const [wantLoad, setWantLoad] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [saveData, setSaveData] = useState(false);
  const [load, setLoad] = useState<Load>("idle");
  const [corpus, setCorpus] = useState<WorldCorpus | null>(null);
  const [gfx, setGfx] = useState<Gfx>("webgl");
  const [forced, setForced] = useState<WorldForceState>(NO_FORCE);
  const [renderer, setRenderer] = useState<WorldRenderer | null>(null);
  const [lost, setLost] = useState(false);
  const [mode, setMode] = useState<WorldMode>("layers");
  const [focus, setFocus] = useState<{ id: string | null; user: boolean }>({ id: null, user: false });
  const [query, setQuery] = useState("");
  const [motion, setMotion] = useState(false);
  /** 0 off, 1..3 the acts playing, 4 settled. */
  const [act, setAct] = useState(0);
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

  /* The focus the scene shows is the visitor's if there is one, else the cycle's. */
  const sync = useCallback(() => {
    const w = who.current;
    const next = { id: w.user ?? w.cycle, user: w.user !== null };
    setFocus((was) => (was.id === next.id && was.user === next.user ? was : next));
  }, []);
  /** A pointer, tap, key or selection took the focus (null gives it back): the cycle waits HOLD_MS. */
  const choose = useCallback(
    (next: string | null) => {
      who.current.user = next;
      who.current.hold = performance.now() + HOLD_MS;
      sync();
    },
    [sync],
  );

  /* The cinematic at `u` desktop seconds: its stage, its own camera, and the three data attributes. Draws nothing; the caller marks the scene dirty. */
  const frame = useCallback((u: number) => {
    const c = cine.current;
    const stage = (c.stage = stageAt(u, c.phone, c.limit));
    c.u = u;
    cameraRef.current = cinematicCamera(u);
    const shown = stage.worlds.filter((w) => w.a > 0).length;
    rootRef.current?.setAttribute("data-worlds", String([19, 7, 3].find((n) => shown >= n) ?? 1));
    rootRef.current?.setAttribute("data-scene-scale", stage.scale.toFixed(3));
    setAct(u >= CINEMATIC.seconds ? 4 : u < CINEMATIC.actTwo ? 1 : u < CINEMATIC.actThree ? 2 : 3);
  }, []);
  /** Ends a running cinematic on its last frame. */
  const finish = useCallback(() => {
    const c = cine.current;
    c.run = false;
    if (c.on) frame(CINEMATIC.seconds);
    dirtyRef.current = true;
  }, [frame]);
  /** Back to the one real world at the camera it stands in: the ladder ran out, or an arrow key asked for a record. */
  const exit = useCallback(() => {
    cine.current.on = cine.current.run = false;
    cine.current.stage = null;
    setAct(0);
    rootRef.current?.setAttribute("data-worlds", "1");
    rootRef.current?.setAttribute("data-scene-scale", "1.000");
    dirtyRef.current = true;
  }, []);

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
      const { drift, focus: fx } = WORLD_BUDGET;
      const w = who.current;
      const c = cine.current;
      let again = false;
      if (c.run && visibleRef.current && !document.hidden) {
        again = true;
        // Every frame, not the ambient cadence. A stretch with the tab hidden or the stage off screen is capped, so it cannot eat the timeline.
        const dt = Math.min(t - (c.last || t), 100);
        if (c.last && t - c.last <= 100) meter.current.gaps.push(t - c.last);
        c.last = t;
        s.clock += dt;
        if (c.u + (dt / 1000) * c.speed >= CINEMATIC.seconds) finish();
        else frame(c.u + (dt / 1000) * c.speed);
        dirtyRef.current = true;
      } else c.last = 0;
      // No drift, no cycle while the stage is up: it owns the camera, and 19 worlds are never drifted.
      if (!c.on && motionRef.current && visibleRef.current && !document.hidden) {
        again = true;
        if (t - s.last >= FRAME_MS[r.kind]) {
          // Elapsed time, not a fixed step: 60 Hz, 120 Hz and a janky frame drift the same distance per second.
          const dt = Math.min(t - (s.last || t - drift.frameMs), 100);
          s.last = t;
          s.clock += dt;
          const c = cameraRef.current;
          // The pitch swings around where the camera was when motion began, so a drag is never snapped back from.
          s.anchor ??= { pitch: c.pitch, t0: s.clock };
          let yaw = c.yaw + drift.yawRadiansPerFrame * (dt / drift.frameMs);
          const lay = layoutRef.current;
          const at = lay && !w.user && w.cycle ? lay.nodes.find((n) => n.id === w.cycle) : null;
          const rect = stageRef.current?.getBoundingClientRect();
          if (at && rect && s.nudge < NUDGE_MAX) {
            // Ease the camera a little toward the record in focus: its screen offset from the middle, turned into a bounded yaw.
            const p = projectPoint(cameraMatrix(c, rect.width / rect.height), at.x, at.y, at.z, 1, 1);
            if (p) {
              const d = Math.max(-0.01, Math.min(0.01, (p[0] - 0.5) * dt * 0.0006));
              yaw += d;
              s.nudge += Math.abs(d);
            }
          }
          // sin(t / 17 s), as the plan writes it: a slow swing of a few thousandths of a radian, not a 17-second period.
          cameraRef.current = clampCamera({ yaw, pitch: s.anchor.pitch + drift.pitchAmplitude * Math.sin((s.clock - s.anchor.t0) / drift.pitchPeriodMs), distance: c.distance });
          dirtyRef.current = true;
          if (t >= w.hold) {
            // A tap or key lets go after HOLD_MS; a hover keeps its record while the pointer stays on it.
            if (w.user && !w.over) choose(null);
            else if (!w.user && s.clock >= s.next && storiesRef.current) {
              w.cycle = storyAt(storiesRef.current, s.step++);
              s.next = s.clock + fx.cycleMs;
              s.nudge = 0;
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
        r.draw(cameraRef.current, s.clock / 1000, ease, c.on ? (c.stage ?? undefined) : undefined);
        const m = meter.current;
        // ponytail: CPU time of draw(); a GPU-bound stall shows as a late frame, not here. Add a timer query if that matters.
        if (m.skip > 0) m.skip--;
        else if (m.samples.push(performance.now() - started) >= FRAME_WINDOW) {
          rootRef.current?.setAttribute("data-frame-ms", (m.samples.reduce((a, b) => a + b, 0) / m.samples.length).toFixed(1));
          // A slow submit, or (running the cinematic) a slow frame interval: step down, never back up during the same playback.
          const slow = p95(m.samples) > FRAME_BUDGET_MS || (c.run && m.gaps.length >= FRAME_WINDOW / 2 && p95(m.gaps) > GAP_BUDGET_MS);
          m.samples = [];
          m.gaps = [];
          if (slow) {
            const next = DPR_LADDER.find((cap) => cap < m.cap);
            const fewer = c.run && c.limit > 1;
            if (fewer) {
              c.limit = WORLD_LADDER.find((n) => n < c.limit) ?? 1;
              if (c.limit === 1) exit();
              else frame(c.u);
            }
            if (next) {
              m.cap = next;
              m.skip = 5;
              r.setDprCap(next);
              dirtyRef.current = true;
            } else if (!fewer) {
              motionRef.current = false;
              setMotion(false);
            }
          }
        }
      }
      if (again) s.frame = requestAnimationFrame(step);
    };
    s.frame = requestAnimationFrame(step);
  }, [choose, sync, frame, finish, exit]);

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

  /* A drag, a wheel or the pause control during the cinematic: straight to the settled frame. After it, `settle` does nothing. */
  const settle = useCallback(() => {
    if (!cine.current.run) return;
    finish();
    invalidate();
  }, [finish, invalidate]);
  const replay = useCallback(() => {
    const c = cine.current;
    c.on = c.run = true;
    c.last = 0;
    frame(0);
    invalidate();
  }, [frame, invalidate]);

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

    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    const lean = connection?.saveData === true || /2g$/.test(connection?.effectiveType ?? "");
    setSaveData(lean);
    meter.current.cap = Math.min(window.devicePixelRatio || 1, 2);
    // A frozen frame is the state with no time in it: the seed's camera, drawn once, and no loop.
    if (f.freeze) cameraRef.current = frozenCamera(f.seed ?? 0);
    // No ambient motion under reduced motion, or when a frozen frame was asked for; the frame meter stops it on a slow device.
    const startMotion = !reduce.matches && !f.freeze;
    motionRef.current = startMotion;
    who.current.instant = !startMotion;
    setMotion(startMotion);
    cine.current.reduced = reduce.matches;
    const onReduce = () => {
      if (reduce.matches) {
        cine.current.reduced = true;
        motionRef.current = false;
        who.current.instant = true;
        setMotion(false);
        settle();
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
            requestAnimationFrame(() => {
              if (!mounted) return;
              if (typeof window.requestIdleCallback === "function") idleHandle = window.requestIdleCallback(() => setWantLoad(true), { timeout: 1200 });
              else timeoutHandle = setTimeout(() => setWantLoad(true), 150);
            });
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
      reduce.removeEventListener("change", onReduce);
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      if (idleHandle !== null) window.cancelIdleCallback(idleHandle);
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
      cancelAnimationFrame(state.frame);
      state.frame = 0;
    };
  }, [kick, variant, settle]);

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
        layoutWorld(data, "layers");
        setCorpus(data);
        setLoad("ready");
      } catch {
        if (!controller.signal.aborted) setLoad("error");
      }
    })();
    return () => controller.abort();
  }, [wantLoad, attempt, corpusPath, corpusIntegrity]);

  /* Graphics: the effect owns one canvas, its renderer and its listeners, and releases all of them. A failure
     moves one step down the chain on a fresh canvas, because a canvas that has held a GL context cannot give a 2D one. */
  useEffect(() => {
    const stage = stageRef.current;
    if (load !== "ready" || gfx === "static" || !stage) return;
    const canvas = document.createElement("canvas");
    canvas.className = styles.canvas;
    canvas.setAttribute("data-v34-layer", "");
    canvas.setAttribute("role", "img");
    canvas.setAttribute(
      "aria-label",
      variant === "hero"
        ? "Interactive projection of the public reference corpus. Arrow keys step through records."
        : "Interactive projection of the public reference corpus. Arrow keys step through records, or use the record finder below.",
    );
    canvas.tabIndex = 0;
    stage.append(canvas);
    // A portrait stage looks down on the layers a little more, so the graph fills its height as well as its width.
    const box = stage.getBoundingClientRect();
    if (!forced.freeze && box.width < box.height * 1.2 && cameraRef.current.pitch === DEFAULT_CAMERA.pitch) cameraRef.current = { ...cameraRef.current, pitch: 0.5 };

    let cancelled = false;
    let made: WorldRenderer | null = null;
    const fallback = (from: Gfx): Gfx => (from === "webgl" && !forced.no2d ? "canvas2d" : "static");

    const pointers = new Map<number, { x: number; y: number }>();
    let travel = 0;
    let startX = 0;
    let startY = 0;
    const orbit = (dx: number, dy: number) => {
      settle();
      const c = cameraRef.current;
      setCamera({ ...c, yaw: c.yaw + dx * 0.008, pitch: c.pitch + dy * 0.008 });
    };
    const zoom = (ratio: number) => {
      settle();
      setCamera({ ...cameraRef.current, distance: cameraRef.current.distance * ratio });
    };
    const pickAt = (e: PointerEvent): string | null => {
      const rect = canvas.getBoundingClientRect();
      // A scale model has nothing to pick: the real world is one of nineteen and an eighth of its size, and a copy is not a record.
      return layoutRef.current && !cine.current.on ? pick(projectLayout(layoutRef.current, cameraRef.current, rect.width, rect.height), e.clientX - rect.left, e.clientY - rect.top) : null;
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
      // The stage has no ambient motion to stop (and a touch that only scrolls the page must not cost the visitor the replay).
      if (!cine.current.on) stopMotion();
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
            choose(hit);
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
        choose(null);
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
      const stories = storiesRef.current;
      const step = ["ArrowRight", "ArrowDown"].includes(e.key) ? 1 : ["ArrowLeft", "ArrowUp"].includes(e.key) ? -1 : 0;
      if (!step || !stories) return;
      // Selecting a record from the scale model brings back the one real world to select it in.
      if (cine.current.on) {
        exit();
        invalidate();
      }
      // The arrow keys walk the same stories the cycle does: the Claims, then the Changes and the busiest Entities.
      const all = [...stories.claims, ...stories.others];
      const at = all.indexOf(who.current.user ?? who.current.cycle ?? "");
      e.preventDefault();
      choose(all[(at + step + all.length) % all.length] ?? null);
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
          made = m.createWebglRenderer(canvas, {
            onContextLost: () => {
              setLost(true);
              setGfx(fallback("webgl"));
            },
          });
        } else {
          const m = await import("./canvas2d-renderer");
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
  }, [load, gfx, forced.no2d, forced.freeze, invalidate, setCamera, stopMotion, choose, variant, settle, exit]);

  useLayoutEffect(() => {
    layoutRef.current = layout;
    storiesRef.current = layout ? buildStories(layout) : null;
  }, [layout]);

  /* Scene: drawn synchronously on change so the static image is never swapped for a blank canvas. A change of
     focus keeps the old one for the shader to ease away from (900 ms; none under reduced motion or a freeze). */
  useLayoutEffect(() => {
    if (!renderer || !layout) return;
    const w = who.current;
    const c = cine.current;
    if (c.of !== renderer) {
      // Once per renderer, before its first frame, so the picture never shows the flat sheet's wrong state first. Canvas2D has no stage, and a plain `freeze` stays the one frozen world the regression harness knows.
      c.of = renderer;
      if (variant === "hero" && renderer.kind === "webgl" && (!forced.freeze || forced.at !== null)) {
        const box = stageRef.current?.getBoundingClientRect();
        c.phone = !!box && box.width < box.height * 1.2;
        c.speed = c.phone ? CINEMATIC.seconds / CINEMATIC.phoneSeconds : 1;
        c.limit = Math.min(c.limit, c.phone ? CINEMATIC.phoneWorlds : CINEMATIC.worlds);
        if (c.phone) meter.current.cap = Math.min(meter.current.cap, 1.5);
        let seen = false;
        try {
          seen = window.sessionStorage.getItem(CINEMATIC_KEY) !== null;
        } catch {
          /* storage can be blocked; then every load plays once, which is the safe side */
        }
        c.on = true;
        // `at` is playback seconds on this device, so a phone's `at=6.4` is its settled frame.
        if (forced.at !== null) frame(forced.at * c.speed);
        else if (c.reduced || (seen && !forced.cinematic)) frame(CINEMATIC.seconds);
        else {
          c.run = true;
          try {
            window.sessionStorage.setItem(CINEMATIC_KEY, "1");
          } catch {
            /* as above */
          }
          frame(0);
        }
      } else if (c.on) exit();
    }
    if (w.shown !== focusId) {
      w.easeFrom = w.shown;
      w.shown = focusId;
      w.at = performance.now();
    }
    renderer.setDprCap(meter.current.cap);
    renderer.setScene(layout, focusId, w.easeFrom);
    renderer.draw(cameraRef.current, loop.current.clock / 1000, w.instant ? 1 : 0, c.on ? (c.stage ?? undefined) : undefined);
    meter.current.skip = 5;
    kick();
  }, [renderer, layout, focusId, kick, variant, forced.freeze, forced.at, forced.cinematic, frame, exit]);

  /* What the active mode actually drew, and the digest of it, for the QA data attributes. */
  useEffect(() => {
    if (!renderer || !layout) return;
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
  }, [renderer, layout]);

  const requestLoad = () => setWantLoad(true);
  // Save-data keeps the static image until the button is pressed; a stray tap or focus does not spend the data.
  const requestOnTouch = () => {
    if (!saveData) requestLoad();
  };
  // Anything the visitor does inside the instrument (the finder, the select, the buttons) holds the cycle too.
  const hold = () => {
    who.current.hold = performance.now() + HOLD_MS;
  };

  const active: Gfx = renderer ? renderer.kind : "static";
  const text = variant === "hero" ? HERO_STATUS : STATUS;
  // The cinematic's honesty line replaces the status while it plays and once it has settled; the hero's box already holds two lines.
  const caption = variant === "hero" && renderer && CAPTION[act] ? CAPTION[act] : null;
  const status =
    caption ??
    (load === "error"
      ? text.error
      : load === "loading" || (load === "ready" && gfx !== "static" && !renderer)
        ? text.loading
        : renderer?.kind === "webgl"
          ? text.webgl
          : renderer?.kind === "canvas2d"
            ? lost
              ? text.lost
              : text.canvas2d
            : text.static);

  const focusNode: CorpusNode | undefined = focusId ? byId.get(focusId) : undefined;
  const parts = focusNode && corpus ? describeParts(focusNode, corpus) : null;
  const source = focusNode && corpus ? recordSource(corpus, focusNode) : null;
  const live = renderer !== null;
  // The page of a Claim opens while that Claim is the focus. The cycle never runs under reduced motion, so there it only ever follows a hover, a tap or a key.
  const claim = live ? claims.find((c) => c.recordId === focusId) : undefined;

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
      data-node-count={rendered ? rendered.nodes : expected.records}
      data-edge-count={rendered ? rendered.edges : expected.relations}
      data-ids-sha={rendered ? (rendered.sha ?? undefined) : expected.idsSha}
      data-animating={(act ? act < 4 && !forced.freeze : motion) && live ? "true" : undefined}
      data-ambient={live && motion && !act ? "on" : "off"}
      data-cinematic={variant === "hero" ? (act === 0 ? "off" : act < 4 ? "run" : "done") : undefined}
      data-worlds={variant === "hero" ? 1 : undefined}
      data-scene-scale={variant === "hero" ? "1.000" : undefined}
      data-focus-id={focusId ?? undefined}
      data-evidence-id={claim?.recordId}
      data-freeze-seed={freezeSeedLabel(forced)}
      onPointerDownCapture={() => {
        requestOnTouch();
        hold();
      }}
      onFocusCapture={() => {
        requestOnTouch();
        hold();
      }}
    >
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
            aria-label={(act ? act < 4 : live && motion) ? "Pause camera" : "Play camera"}
            disabled={!live || (act === 4 && !motion)}
            onClick={() => (act === 0 ? setMotion((m) => !m) : act < 4 ? settle() : replay())}
          >
            {/* No svg here: the proof-surface crawl counts every svg/img/video/canvas outside a ProofSurface, so the state is drawn in CSS. */}
          </button>
        ) : null}
      </div>

      {/* The page a Claim was read from. The space is reserved (a fixed slot below the stage on a phone, an overlay on a wide one), so it appearing moves nothing. */}
      <div className={styles.claimSlot} data-claim-slot="" data-open={claim ? "true" : "false"}>
        {claim ? claim.panel : <p className={styles.claimIdle} aria-hidden="true">A Claim opens the page it was read from, here.</p>}
        <div className={styles.claimText} aria-live="polite" aria-atomic="true">
          {claim ? (
            <>
              <p className={styles.claimHead}>
                <strong>{claim.meta.label}</strong> · {claim.meta.pageLabel}
                <span className={styles.visuallyHidden}> · {claim.meta.bboxLabel}</span>
              </p>
              <p className={styles.claimExcerpt}>{claim.meta.excerpt}</p>
              <a className={styles.source} href={claim.meta.href}>
                Inspect source →
              </a>
            </>
          ) : null}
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
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <p id={`${id}-count`} className={styles.count}>
          {corpus ? `${shown.length.toLocaleString("en-US")} ${query.trim() ? "matching " : ""}records` : load === "loading" ? "Loading records…" : "Records load when you search"}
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

      {/* The cycle moves this line every 6 s, so it is announced only when a person chose the record. */}
      <div className={styles.info} aria-live={focus.user ? "polite" : "off"} aria-atomic="true" data-world-info="">
        {parts ? (
          <p className={styles.infoLine}>
            <strong>{parts.title}</strong> {parts.body}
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
    </div>
  );
}
