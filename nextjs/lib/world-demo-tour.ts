import { isPageEvidence } from "../../shared/sourceAnchor";
import type { WorldEvidence, WorldObject, WorldReadModel } from "./world-read-model";
import { isEvidenceBbox1000 } from "./world-selection";
import type { WorkspaceStage } from "./workspace-ia";

/*
  WSR PR3 - O-8 42-second demo tour & shot choreography helpers (spec 2026-12-18 s5-4, s5-5, s5-6, s6; Q62).

  Pure, deterministic state and validation helpers for the O-8 interactive demo tour and hero still.
  This module does not touch `app/workspace/page.tsx` and does not fabricate product data:
  - Beat 3 (`08-11s`) represents an editorial cut between compile start and completion (`"After compilation"`),
    never claiming a 3-second compile and never exposing fake percentages, ETAs, or 6-pass progress animations.
  - Beat 6 (`20-24s` Activate) is included only when review and activation are actually connected.
  - The 2-second contradiction card (`15-20s`) uses 2,000ms for entrance choreography and remains static
    and visible afterward (`visible: true` for all `elapsedInBeatMs >= 0`).
  - Public overlay headlines are marked `approvalGated: true` per Q62(e) founder-copy-approval gating.
*/

export const O8_DEMO_TOTAL_SECONDS = 42;
export const O8_DEMO_TOTAL_MS = O8_DEMO_TOTAL_SECONDS * 1000;

export type DemoTourBeatId =
  | "new-world"
  | "source-list"
  | "compiling"
  | "review"
  | "conflict-card"
  | "activate"
  | "active-world"
  | "answer-citation"
  | "connect-ai"
  | "claude-mcp";

export type DemoTourStage = WorkspaceStage;
export type DemoTourWorldView = "explore" | "review" | "ask" | "ai-drawer";
export type DemoTourMotionRule =
  | "state-transition"
  | "editorial-cut"
  | "static-graph"
  | "conflict-2s"
  | "citation-highlight"
  | "none";

export type DemoOverlayCopy = {
  en: string;
  ko: string;
  /** Q62(e): new public headlines/overlays stay gated until founder copy approval. */
  approvalGated: boolean;
};

export type DemoTourBeat = {
  id: DemoTourBeatId;
  ordinal: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  stage: DemoTourStage;
  worldView: DemoTourWorldView;
  screenState: string;
  interaction: string;
  dataCue: string;
  overlayCopy: DemoOverlayCopy | null;
  motionRule: DemoTourMotionRule;
  /** Spec s6-2: only capture the activation beat when review and activation are connected. */
  requiresConnectedActivation: boolean;
  /** Spec s6-2: editorial cut marker when compile wall-clock time is elided. */
  editorialCutLabel: string | null;
};

const RAW_O8_DEMO_SHOTS: ReadonlyArray<Omit<DemoTourBeat, "ordinal" | "startSec" | "endSec">> = [
  {
    id: "new-world",
    durationSec: 4,
    stage: "sources",
    worldView: "explore",
    screenState: "New World",
    interaction: "Drag 5 demo PDFs into the dropzone",
    dataCue: "5 demo PDFs",
    overlayCopy: { en: "Start with your sources.", ko: "자료에서 시작", approvalGated: true },
    motionRule: "state-transition",
    requiresConnectedActivation: false,
    editorialCutLabel: null,
  },
  {
    id: "source-list",
    durationSec: 4,
    stage: "build",
    worldView: "explore",
    screenState: "Source list",
    interaction: "Click Build World",
    dataCue: "5 registered sources",
    overlayCopy: null,
    motionRule: "state-transition",
    requiresConnectedActivation: false,
    editorialCutLabel: null,
  },
  {
    id: "compiling",
    durationSec: 3,
    stage: "build",
    worldView: "explore",
    screenState: "Compilation running",
    interaction: "Cursor paused on running state",
    dataCue: "Real execution status",
    overlayCopy: { en: "Compile knowledge.", ko: "지식을 컴파일", approvalGated: true },
    motionRule: "editorial-cut",
    requiresConnectedActivation: false,
    editorialCutLabel: "After compilation",
  },
  {
    id: "review",
    durationSec: 4,
    stage: "build",
    worldView: "review",
    screenState: "Review",
    interaction: "Inspect compiled result",
    dataCue: "Generated object and relation counts",
    overlayCopy: { en: "Automatic ontology.", ko: "자동 온톨로지", approvalGated: true },
    motionRule: "static-graph",
    requiresConnectedActivation: false,
    editorialCutLabel: null,
  },
  {
    id: "conflict-card",
    durationSec: 5,
    stage: "build",
    worldView: "review",
    screenState: "Conflict card",
    interaction: "Compare two sources and confirm decision",
    dataCue: "30 days vs 60 days",
    overlayCopy: null,
    motionRule: "conflict-2s",
    requiresConnectedActivation: false,
    editorialCutLabel: null,
  },
  {
    id: "activate",
    durationSec: 4,
    stage: "build",
    worldView: "review",
    screenState: "Activation",
    interaction: "Verify approval conditions and click Activate",
    dataCue: "Real active version",
    overlayCopy: { en: "You decide what becomes knowledge.", ko: "지식이 될 내용을 직접 결정", approvalGated: true },
    motionRule: "state-transition",
    requiresConnectedActivation: true,
    editorialCutLabel: null,
  },
  {
    id: "active-world",
    durationSec: 5,
    stage: "ask",
    worldView: "ask",
    screenState: "Active World",
    interaction: "Type renewal notice period question",
    dataCue: "Renewal notice period question",
    overlayCopy: null,
    motionRule: "static-graph",
    requiresConnectedActivation: false,
    editorialCutLabel: null,
  },
  {
    id: "answer-citation",
    durationSec: 6,
    stage: "ask",
    worldView: "ask",
    screenState: "Answer & citation",
    interaction: "Click citation chip",
    dataCue: "Verified answer and source page",
    overlayCopy: null,
    motionRule: "citation-highlight",
    requiresConnectedActivation: false,
    editorialCutLabel: null,
  },
  {
    id: "connect-ai",
    durationSec: 4,
    stage: "ask",
    worldView: "ai-drawer",
    screenState: "AI connection",
    interaction: "Click Connect your AI",
    dataCue: "Real MCP connection setup",
    overlayCopy: { en: "Bring your World to your AI.", ko: "AI에 월드를 연결", approvalGated: true },
    motionRule: "state-transition",
    requiresConnectedActivation: false,
    editorialCutLabel: null,
  },
  {
    id: "claude-mcp",
    durationSec: 3,
    stage: "ask",
    worldView: "ai-drawer",
    screenState: "Claude MCP",
    interaction: "Inspect verified answer from connected tool",
    dataCue: "Verified grounded response",
    overlayCopy: { en: "Don't just retrieve. Compile.", ko: "Don't just retrieve. Compile.", approvalGated: true },
    motionRule: "none",
    requiresConnectedActivation: false,
    editorialCutLabel: null,
  },
];

/** Builds a contiguous timeline from the O-8 shot list, omitting disconnected activation when unavailable. */
export function buildDemoTimeline(options: { activationConnected?: boolean } = {}): DemoTourBeat[] {
  const activationConnected = options.activationConnected ?? true;
  const filtered = RAW_O8_DEMO_SHOTS.filter(
    (shot) => activationConnected || !shot.requiresConnectedActivation,
  );
  let cursor = 0;
  return filtered.map((shot, index) => {
    const startSec = cursor;
    const endSec = cursor + shot.durationSec;
    cursor = endSec;
    return {
      ...shot,
      ordinal: String(index + 1).padStart(2, "0"),
      startSec,
      endSec,
    };
  });
}

export const O8_DEMO_SHOTS: readonly DemoTourBeat[] = Object.freeze(buildDemoTimeline({ activationConnected: true }));

export function timelineTotalMs(timeline: readonly DemoTourBeat[]): number {
  const last = timeline[timeline.length - 1];
  return last ? last.endSec * 1000 : 0;
}

export type ActiveShotSlice = {
  index: number;
  beat: DemoTourBeat;
  elapsedInBeatMs: number;
  remainingInBeatMs: number;
  completed: boolean;
};

/** Resolves which O-8 beat is active at a given playback timestamp in milliseconds. */
export function shotAtTime(timeline: readonly DemoTourBeat[], elapsedMs: number): ActiveShotSlice | null {
  if (timeline.length === 0) return null;
  const totalMs = timelineTotalMs(timeline);
  const clamped = Math.max(0, Math.min(totalMs, Number.isFinite(elapsedMs) ? elapsedMs : 0));
  if (clamped >= totalMs) {
    const lastIndex = timeline.length - 1;
    const last = timeline[lastIndex]!;
    return {
      index: lastIndex,
      beat: last,
      elapsedInBeatMs: last.durationSec * 1000,
      remainingInBeatMs: 0,
      completed: true,
    };
  }
  for (let index = 0; index < timeline.length; index += 1) {
    const beat = timeline[index]!;
    const startMs = beat.startSec * 1000;
    const endMs = beat.endSec * 1000;
    if (clamped >= startMs && clamped < endMs) {
      return {
        index,
        beat,
        elapsedInBeatMs: clamped - startMs,
        remainingInBeatMs: endMs - clamped,
        completed: false,
      };
    }
  }
  const first = timeline[0]!;
  return { index: 0, beat: first, elapsedInBeatMs: 0, remainingInBeatMs: first.durationSec * 1000, completed: false };
}

/* -------------------------------------------------------------------------- */
/*  2-second Conflict Card choreography (spec s5-5)                           */
/* -------------------------------------------------------------------------- */

export type ConflictCardPhase =
  | "conflict-ring"
  | "card-expand"
  | "evidence-cards"
  | "highlight-difference"
  | "static";

export type ConflictCardPresentation = {
  phase: ConflictCardPhase;
  /** Always true once triggered: 2,000ms is the entrance duration, never a dismissal timeout. */
  visible: true;
  /** Static after 2,000ms or immediately when prefers-reduced-motion is active. */
  settled: boolean;
  animate: boolean;
  ringVisible: boolean;
  cardExpanded: boolean;
  evidenceCardsVisible: boolean;
  differenceHighlighted: boolean;
};

export const CONFLICT_ENTRANCE_MS = 2000;

/**
 * Computes the 2-second conflict card entrance phase without ever dismissing the card.
 * Spec s5-5: 0-180ms ring -> 180-400ms expand -> 400-650ms evidence -> 650-2000ms highlight -> >=2000ms static.
 */
export function deriveConflictCardPhase(elapsedInBeatMs: number, reducedMotion: boolean): ConflictCardPresentation {
  const ms = Math.max(0, Number.isFinite(elapsedInBeatMs) ? elapsedInBeatMs : 0);
  if (reducedMotion || ms >= CONFLICT_ENTRANCE_MS) {
    return {
      phase: "static",
      visible: true,
      settled: true,
      animate: false,
      ringVisible: true,
      cardExpanded: true,
      evidenceCardsVisible: true,
      differenceHighlighted: true,
    };
  }
  if (ms < 180) {
    return {
      phase: "conflict-ring",
      visible: true,
      settled: false,
      animate: true,
      ringVisible: true,
      cardExpanded: false,
      evidenceCardsVisible: false,
      differenceHighlighted: false,
    };
  }
  if (ms < 400) {
    return {
      phase: "card-expand",
      visible: true,
      settled: false,
      animate: true,
      ringVisible: true,
      cardExpanded: true,
      evidenceCardsVisible: false,
      differenceHighlighted: false,
    };
  }
  if (ms < 650) {
    return {
      phase: "evidence-cards",
      visible: true,
      settled: false,
      animate: true,
      ringVisible: true,
      cardExpanded: true,
      evidenceCardsVisible: true,
      differenceHighlighted: false,
    };
  }
  return {
    phase: "highlight-difference",
    visible: true,
    settled: false,
    animate: true,
    ringVisible: true,
    cardExpanded: true,
    evidenceCardsVisible: true,
    differenceHighlighted: true,
  };
}

/* -------------------------------------------------------------------------- */
/*  Citation -> Graph -> Source bbox choreography (spec s5-4)                 */
/* -------------------------------------------------------------------------- */

export type SourceLoadState = "loading" | "ready" | "forbidden";

export type CitationHighlightPhase = {
  evidencePinned: boolean;
  chipSelected: boolean;
  graphHighlightActive: boolean;
  drawerOpen: boolean;
  bboxVisible: boolean;
  pageOnlyCitation: boolean;
  accessDenied: boolean;
  /** Never expose derived text when source access is refused (spec s5-4). */
  derivedTextHidden: boolean;
  statusLabel: string;
  animate: boolean;
};

/**
 * Computes the Citation -> Graph -> Source bbox progression (spec s5-4):
 * 0ms pin evidence & chip -> 0..140ms graph path highlight -> 120..360ms drawer open -> page/bbox on source ready.
 */
export function deriveCitationHighlightPhase(
  elapsedInBeatMs: number,
  options: {
    reducedMotion: boolean;
    sourceState: SourceLoadState;
    sourceFilename?: string;
    page?: number | null;
    hasBbox: boolean;
  },
): CitationHighlightPhase {
  const ms = Math.max(0, Number.isFinite(elapsedInBeatMs) ? elapsedInBeatMs : 0);
  const immediate = options.reducedMotion;
  const graphHighlightActive = immediate || ms >= 0;
  const drawerOpen = immediate || ms >= 120;

  if (options.sourceState === "forbidden") {
    return {
      evidencePinned: true,
      chipSelected: true,
      graphHighlightActive,
      drawerOpen,
      bboxVisible: false,
      pageOnlyCitation: false,
      accessDenied: true,
      derivedTextHidden: true,
      statusLabel: "Source access restricted.",
      animate: !immediate,
    };
  }

  if (options.sourceState === "loading") {
    return {
      evidencePinned: true,
      chipSelected: true,
      graphHighlightActive,
      drawerOpen,
      bboxVisible: false,
      pageOnlyCitation: false,
      accessDenied: false,
      derivedTextHidden: false,
      statusLabel: "Loading source page...",
      animate: !immediate,
    };
  }

  const label =
    options.sourceFilename && typeof options.page === "number" && options.page >= 1
      ? `${options.sourceFilename} — ${options.page}`
      : options.sourceFilename ?? "Source ready";

  return {
    evidencePinned: true,
    chipSelected: true,
    graphHighlightActive,
    drawerOpen,
    bboxVisible: options.hasBbox,
    pageOnlyCitation: !options.hasBbox,
    accessDenied: false,
    derivedTextHidden: false,
    statusLabel: label,
    animate: !immediate,
  };
}

/* -------------------------------------------------------------------------- */
/*  Interactive Demo Tour State Machine                                       */
/* -------------------------------------------------------------------------- */

export type DemoTourState = {
  timeline: readonly DemoTourBeat[];
  playing: boolean;
  elapsedMs: number;
  reducedMotion: boolean;
  loop: boolean;
};

export type DemoTourAction =
  | { type: "play" }
  | { type: "pause" }
  | { type: "toggle" }
  | { type: "tick"; deltaMs: number }
  | { type: "seekMs"; ms: number }
  | { type: "selectBeat"; beatId: DemoTourBeatId }
  | { type: "selectIndex"; index: number }
  | { type: "nextBeat" }
  | { type: "prevBeat" }
  | { type: "setReducedMotion"; reducedMotion: boolean }
  | { type: "reset" };

export function createDemoTourState(options: {
  activationConnected?: boolean;
  reducedMotion?: boolean;
  loop?: boolean;
  initialBeatId?: DemoTourBeatId;
} = {}): DemoTourState {
  const timeline = buildDemoTimeline({ activationConnected: options.activationConnected });
  const initialIndex = options.initialBeatId
    ? timeline.findIndex((beat) => beat.id === options.initialBeatId)
    : 0;
  const beat = timeline[Math.max(0, initialIndex)];
  return {
    timeline,
    playing: false,
    elapsedMs: beat ? beat.startSec * 1000 : 0,
    reducedMotion: options.reducedMotion ?? false,
    loop: options.loop ?? false,
  };
}

export function reduceDemoTourState(state: DemoTourState, action: DemoTourAction): DemoTourState {
  const totalMs = timelineTotalMs(state.timeline);
  const clampMs = (ms: number) => Math.max(0, Math.min(totalMs, Number.isFinite(ms) ? ms : 0));

  switch (action.type) {
    case "play": {
      if (totalMs === 0) return state;
      const elapsedMs = state.elapsedMs >= totalMs ? 0 : state.elapsedMs;
      return { ...state, playing: true, elapsedMs };
    }
    case "pause":
      return state.playing ? { ...state, playing: false } : state;
    case "toggle":
      return state.playing
        ? { ...state, playing: false }
        : reduceDemoTourState(state, { type: "play" });
    case "tick": {
      if (!state.playing || totalMs === 0) return state;
      const delta = Math.max(0, Number.isFinite(action.deltaMs) ? action.deltaMs : 0);
      const next = state.elapsedMs + delta;
      if (next >= totalMs) {
        return state.loop
          ? { ...state, elapsedMs: next % totalMs }
          : { ...state, elapsedMs: totalMs, playing: false };
      }
      return { ...state, elapsedMs: next };
    }
    case "seekMs":
      return { ...state, elapsedMs: clampMs(action.ms) };
    case "selectBeat": {
      const target = state.timeline.find((beat) => beat.id === action.beatId);
      if (!target) return state;
      return { ...state, elapsedMs: target.startSec * 1000 };
    }
    case "selectIndex": {
      if (state.timeline.length === 0) return state;
      const clampedIndex = Math.max(0, Math.min(state.timeline.length - 1, Math.floor(action.index)));
      return { ...state, elapsedMs: state.timeline[clampedIndex]!.startSec * 1000 };
    }
    case "nextBeat": {
      const active = shotAtTime(state.timeline, state.elapsedMs);
      if (!active) return state;
      const nextIndex = Math.min(state.timeline.length - 1, active.index + 1);
      return { ...state, elapsedMs: state.timeline[nextIndex]!.startSec * 1000 };
    }
    case "prevBeat": {
      const active = shotAtTime(state.timeline, state.elapsedMs);
      if (!active) return state;
      const prevIndex = Math.max(0, active.index - 1);
      return { ...state, elapsedMs: state.timeline[prevIndex]!.startSec * 1000 };
    }
    case "setReducedMotion":
      return state.reducedMotion === action.reducedMotion
        ? state
        : { ...state, reducedMotion: action.reducedMotion };
    case "reset":
      return { ...state, playing: false, elapsedMs: 0 };
  }
}

export type DemoTourView = {
  totalSeconds: number;
  elapsedSeconds: number;
  playing: boolean;
  completed: boolean;
  beatCount: number;
  activeIndex: number;
  beat: DemoTourBeat | null;
  conflictCard: ConflictCardPresentation | null;
  citationHighlight: CitationHighlightPhase | null;
  canPrev: boolean;
  canNext: boolean;
};

/** Projects pure UI state for the O-8 tour controls, conflict card, and citation highlight. */
export function deriveDemoTourView(
  state: DemoTourState,
  citationSource: {
    sourceState?: SourceLoadState;
    sourceFilename?: string;
    page?: number | null;
    hasBbox?: boolean;
  } = {},
): DemoTourView {
  const totalSeconds = timelineTotalMs(state.timeline) / 1000;
  const active = shotAtTime(state.timeline, state.elapsedMs);
  if (!active) {
    return {
      totalSeconds,
      elapsedSeconds: 0,
      playing: false,
      completed: false,
      beatCount: 0,
      activeIndex: -1,
      beat: null,
      conflictCard: null,
      citationHighlight: null,
      canPrev: false,
      canNext: false,
    };
  }

  return {
    totalSeconds,
    elapsedSeconds: state.elapsedMs / 1000,
    playing: state.playing,
    completed: active.completed,
    beatCount: state.timeline.length,
    activeIndex: active.index,
    beat: active.beat,
    conflictCard:
      active.beat.id === "conflict-card"
        ? deriveConflictCardPhase(active.elapsedInBeatMs, state.reducedMotion)
        : null,
    citationHighlight:
      active.beat.id === "answer-citation"
        ? deriveCitationHighlightPhase(active.elapsedInBeatMs, {
            reducedMotion: state.reducedMotion,
            sourceState: citationSource.sourceState ?? "ready",
            sourceFilename: citationSource.sourceFilename,
            page: citationSource.page ?? null,
            hasBbox: citationSource.hasBbox ?? false,
          })
        : null,
    canPrev: active.index > 0,
    canNext: active.index < state.timeline.length - 1,
  };
}

/* -------------------------------------------------------------------------- */
/*  O-8 Hero Still Frame Contract (spec s6-4)                                 */
/* -------------------------------------------------------------------------- */

export const O8_HERO_STILL_LAYOUT = {
  graphSharePercent: 60,
  evidenceSharePercent: 40,
  shellContrast: "low" as const,
} as const;

export type HeroStillView =
  | {
      ready: true;
      layout: typeof O8_HERO_STILL_LAYOUT;
      worldId: string;
      worldStatus: "active";
      manifestDigest: string;
      claim: Pick<WorldObject, "id" | "label">;
      evidence: Pick<WorldEvidence, "id" | "sourceId" | "page" | "bbox" | "excerpt">;
      highlightedEdgeIds: string[];
      highlightedNodeIds: string[];
      answerText: string;
    }
  | {
      ready: false;
      layout: typeof O8_HERO_STILL_LAYOUT;
      reason:
        | "world_not_active"
        | "claim_not_found"
        | "evidence_not_found"
        | "claim_evidence_unlinked"
        | "missing_answer";
    };

/**
 * Derives the O-8 hero still frame (60% graph / 40% verified answer & evidence) strictly
 * from a real active WorldReadModel without inventing nodes, paths, or excerpts.
 */
export function deriveHeroStillView(input: {
  model: WorldReadModel | null;
  claimId: string;
  evidenceId: string;
  answerText: string;
}): HeroStillView {
  const layout = O8_HERO_STILL_LAYOUT;
  const { model, claimId, evidenceId } = input;
  const answerText = input.answerText.trim();
  if (!model || model.world.status !== "active") {
    return { ready: false, layout, reason: "world_not_active" };
  }
  if (!answerText) {
    return { ready: false, layout, reason: "missing_answer" };
  }
  const claim = model.objects.find((item) => item.id === claimId && item.type === "Claim");
  if (!claim) {
    return { ready: false, layout, reason: "claim_not_found" };
  }
  const evidence = model.evidence.filter(isPageEvidence).find((item) => item.id === evidenceId);
  if (!evidence) {
    return { ready: false, layout, reason: "evidence_not_found" };
  }

  const evidenceNodeIds = new Set(
    model.objects
      .filter((item) => item.id === evidenceId || item.evidenceRefs.includes(evidenceId))
      .map((item) => item.id),
  );
  const directEdges = model.relations.filter(
    (relation) =>
      relation.evidenceRefs.includes(evidenceId) &&
      (relation.subject === claim.id || relation.object === claim.id),
  );
  const pathEdges =
    directEdges.length > 0
      ? directEdges
      : model.relations.filter(
          (relation) =>
            (relation.subject === claim.id && evidenceNodeIds.has(relation.object)) ||
            (relation.object === claim.id && evidenceNodeIds.has(relation.subject)),
        );

  const claimBindsEvidence = claim.evidenceRefs.includes(evidenceId);
  if (!claimBindsEvidence && pathEdges.length === 0) {
    return { ready: false, layout, reason: "claim_evidence_unlinked" };
  }

  const highlightedNodeIds = [
    ...new Set([
      claim.id,
      ...pathEdges.flatMap((edge) => [edge.subject, edge.object]),
      ...(model.objects.some((item) => item.id === evidence.id) ? [evidence.id] : []),
    ]),
  ];

  return {
    ready: true,
    layout,
    worldId: model.world.id,
    worldStatus: "active",
    manifestDigest: model.world.manifestDigest,
    claim: { id: claim.id, label: claim.label },
    evidence: {
      id: evidence.id,
      sourceId: evidence.sourceId,
      page: evidence.page,
      bbox: [...evidence.bbox],
      excerpt: evidence.excerpt,
    },
    highlightedEdgeIds: pathEdges.map((edge) => edge.id),
    highlightedNodeIds,
    answerText,
  };
}

/* -------------------------------------------------------------------------- */
/*  O-8 Demo Data Readiness Validator (spec s6-3)                             */
/* -------------------------------------------------------------------------- */

export const O8_DEMO_TARGETS = {
  sourcesCount: 5,
  minPages: 15,
  maxPages: 30,
  minObjects: 60,
  maxObjects: 120,
  minContradictions: 1,
  minEvidenceSources: 2,
} as const;

export type DemoDatasetReadinessInput = {
  sourcesCount: number;
  totalPages: number;
  selfOwned: boolean;
  piiExcluded: boolean;
  internalOpsExcluded: boolean;
  model: WorldReadModel | null;
  activeRevision: number | null;
  reviewableContradictions: number;
  mcpVerified: boolean;
};

export type DemoReadinessCheck = {
  id:
    | "sources"
    | "pages"
    | "graph-objects"
    | "relations"
    | "contradiction"
    | "evidence-bbox"
    | "active-world"
    | "mcp"
    | "data-hygiene";
  passed: boolean;
  blocking: boolean;
  summary: string;
};

export type DemoReadinessReport = {
  ready: boolean;
  checks: DemoReadinessCheck[];
  blockers: string[];
  warnings: string[];
};

/**
 * Checks whether a candidate demo World meets the O-8 capture requirements (spec s6-3).
 * Distinguishes hard blockers (not active, missing evidence/bbox, unverified MCP, PII/internal docs)
 * from soft target-range warnings (e.g. page or object count outside ideal 15-30 / 60-120 band).
 */
export function validateDemoDatasetReadiness(input: DemoDatasetReadinessInput): DemoReadinessReport {
  const objectCount = input.model?.objects.length ?? 0;
  const relationCount = input.model?.relations.length ?? 0;
  const validEvidence = (input.model?.evidence ?? []).filter(
    (item) => isPageEvidence(item) && item.page >= 1 && isEvidenceBbox1000(item.bbox),
  );
  const distinctEvidenceSources = new Set(validEvidence.map((item) => item.sourceId)).size;
  const worldActive =
    input.model?.world.status === "active" &&
    input.activeRevision !== null &&
    Number.isInteger(input.activeRevision) &&
    input.activeRevision >= 1;

  const checks: DemoReadinessCheck[] = [
    {
      id: "data-hygiene",
      passed: input.selfOwned && input.piiExcluded && input.internalOpsExcluded,
      blocking: true,
      summary: "Sources must be self-owned demo material with customer PII and internal ops excluded.",
    },
    {
      id: "sources",
      passed: input.sourcesCount === O8_DEMO_TARGETS.sourcesCount,
      blocking: input.sourcesCount < 1,
      summary: `${input.sourcesCount} demo sources (target ${O8_DEMO_TARGETS.sourcesCount}).`,
    },
    {
      id: "pages",
      passed:
        input.totalPages >= O8_DEMO_TARGETS.minPages &&
        input.totalPages <= O8_DEMO_TARGETS.maxPages,
      blocking: input.totalPages < 1,
      summary: `${input.totalPages} total pages (target ${O8_DEMO_TARGETS.minPages}-${O8_DEMO_TARGETS.maxPages}).`,
    },
    {
      id: "graph-objects",
      passed:
        objectCount >= O8_DEMO_TARGETS.minObjects && objectCount <= O8_DEMO_TARGETS.maxObjects,
      blocking: objectCount < 1,
      summary: `${objectCount} compiled objects (target ${O8_DEMO_TARGETS.minObjects}-${O8_DEMO_TARGETS.maxObjects}).`,
    },
    {
      id: "relations",
      passed: relationCount > 0,
      blocking: true,
      summary: `${relationCount} real compiled relations.`,
    },
    {
      id: "contradiction",
      passed: input.reviewableContradictions >= O8_DEMO_TARGETS.minContradictions,
      blocking: true,
      summary: `${input.reviewableContradictions} reviewable contradiction(s) available.`,
    },
    {
      id: "evidence-bbox",
      passed: distinctEvidenceSources >= O8_DEMO_TARGETS.minEvidenceSources,
      blocking: true,
      summary: `${distinctEvidenceSources} source(s) with valid page and bbox evidence (min ${O8_DEMO_TARGETS.minEvidenceSources}).`,
    },
    {
      id: "active-world",
      passed: worldActive,
      blocking: true,
      summary: worldActive
        ? `Active World revision ${input.activeRevision}.`
        : "World must be approved and active before O-8 showcase.",
    },
    {
      id: "mcp",
      passed: input.mcpVerified,
      blocking: true,
      summary: input.mcpVerified
        ? "Claude MCP authentication and read-only query verified."
        : "Claude MCP auth and query must pass before capture.",
    },
  ];

  const blockers = checks.filter((check) => !check.passed && check.blocking).map((check) => check.summary);
  const warnings = checks.filter((check) => !check.passed && !check.blocking).map((check) => check.summary);
  return {
    ready: blockers.length === 0,
    checks,
    blockers,
    warnings,
  };
}
