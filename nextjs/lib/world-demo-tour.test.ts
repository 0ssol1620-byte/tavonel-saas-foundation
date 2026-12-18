import { describe, expect, it } from "vitest";
import { compileCollectionCandidate, type CollectionOcrInput } from "./collection-compiler";
import {
  buildDemoTimeline,
  CONFLICT_ENTRANCE_MS,
  createDemoTourState,
  deriveCitationHighlightPhase,
  deriveConflictCardPhase,
  deriveDemoTourView,
  deriveHeroStillView,
  O8_DEMO_SHOTS,
  O8_DEMO_TOTAL_MS,
  O8_DEMO_TOTAL_SECONDS,
  O8_HERO_STILL_LAYOUT,
  reduceDemoTourState,
  shotAtTime,
  timelineTotalMs,
  validateDemoDatasetReadiness,
} from "./world-demo-tour";
import { buildWorldReadModel, type WorldReadModel } from "./world-read-model";

function ocrInput(documentId: string, digestChar: string, text: string, pageNumber1 = 1): CollectionOcrInput {
  const digest = digestChar.repeat(64);
  return {
    documentId,
    versionKey: digest,
    sanitizedKey: `immutable/ws/ws/documents/${documentId}/${digest}/sanitized.pdf`,
    ocrJsonKey: `immutable/ws/ws/documents/${documentId}/${digest}/ocr.json`,
    pageCount: Math.max(1, pageNumber1),
    text,
    inputSha256: `sha256:${digest}`,
    sourceImmutableKey: `immutable/ws/ws/documents/${documentId}/${digest}/sanitized.pdf`,
    regions: [
      {
        regionId: `${documentId}-p${pageNumber1}-b1`,
        pageIndex0: pageNumber1 - 1,
        pageNumber1,
        order: 0,
        blockType: "paragraph",
        text,
        bbox1000: [80, 120, 920, 320],
        confidence: 0.99,
        authority: "contractual",
      },
    ],
  };
}

function compiledModel(
  documents: ReadonlyArray<[string, string, string, number?]>,
  options: { activeRevision?: number | null } = {},
): WorldReadModel {
  const base = compileCollectionCandidate(
    documents.map(([id, char, text, page]) => ocrInput(id, char, text, page ?? 1)),
  );
  const source = {
    ...base,
    coreExecution: {
      status: "completed" as const,
      runtime: "tavonel-python-core-v2",
      worldStateId: "world-demo-o8",
      receipt: {
        requestId: "o8-demo-test",
        outputSha256: `sha256:${"e".repeat(64)}`,
        candidatePromotion: false as const,
      },
    },
  };
  return buildWorldReadModel(source, source.collectionId, {
    origin: "deterministic_sample",
    activeManifestDigest: options.activeRevision ? source.manifestDigest : null,
    activeRevision: options.activeRevision ?? null,
  })!;
}

const ACTIVE_DEMO_MODEL = compiledModel(
  [
    ["agreement", "a", "ACME Agreement requires 30 days written notice before renewal.", 8],
    ["amendment", "b", "ACME Amendment updates notice period for renewal to 60 days.", 2],
  ],
  { activeRevision: 12 },
);

const CANDIDATE_DEMO_MODEL = compiledModel([
  ["agreement", "a", "ACME Agreement requires 30 days written notice before renewal.", 8],
  ["amendment", "b", "ACME Amendment updates notice period for renewal to 60 days.", 2],
]);

describe("O-8 42-second demo tour timeline", () => {
  it("keeps a contiguous 10-beat timeline totaling exactly 42 seconds", () => {
    expect(O8_DEMO_TOTAL_SECONDS).toBe(42);
    expect(O8_DEMO_TOTAL_MS).toBe(42_000);
    expect(O8_DEMO_SHOTS).toHaveLength(10);
    expect(timelineTotalMs(O8_DEMO_SHOTS)).toBe(42_000);

    let cursor = 0;
    for (const beat of O8_DEMO_SHOTS) {
      expect(beat.startSec).toBe(cursor);
      expect(beat.endSec).toBe(beat.startSec + beat.durationSec);
      cursor = beat.endSec;
    }
    expect(cursor).toBe(42);
  });

  it("enforces honesty and Q62 copy constraints across all beats", () => {
    const serialized = JSON.stringify(O8_DEMO_SHOTS);
    expect(serialized).not.toMatch(/live\s*compile|%|\bETA\b/i);

    const compiling = O8_DEMO_SHOTS.find((beat) => beat.id === "compiling");
    expect(compiling?.editorialCutLabel).toBe("After compilation");
    expect(compiling?.motionRule).toBe("editorial-cut");

    for (const beat of O8_DEMO_SHOTS) {
      if (beat.overlayCopy) {
        expect(beat.overlayCopy.approvalGated).toBe(true);
      }
    }
  });

  it("omits the activation beat cleanly when review and activation are disconnected", () => {
    const withoutActivate = buildDemoTimeline({ activationConnected: false });
    expect(withoutActivate.some((beat) => beat.id === "activate")).toBe(false);
    expect(withoutActivate).toHaveLength(9);
    expect(timelineTotalMs(withoutActivate)).toBe(38_000);

    let cursor = 0;
    for (const beat of withoutActivate) {
      expect(beat.startSec).toBe(cursor);
      cursor = beat.endSec;
    }
  });

  it("resolves exact beats and beat-relative offsets via shotAtTime", () => {
    expect(shotAtTime(O8_DEMO_SHOTS, 0)).toMatchObject({
      index: 0,
      beat: { id: "new-world" },
      elapsedInBeatMs: 0,
      completed: false,
    });
    expect(shotAtTime(O8_DEMO_SHOTS, 15_500)).toMatchObject({
      index: 4,
      beat: { id: "conflict-card" },
      elapsedInBeatMs: 500,
      remainingInBeatMs: 4_500,
      completed: false,
    });
    expect(shotAtTime(O8_DEMO_SHOTS, 42_000)).toMatchObject({
      index: 9,
      beat: { id: "claude-mcp" },
      remainingInBeatMs: 0,
      completed: true,
    });
  });

  it("supports play, tick, beat stepping, seek, and completion without auto-looping by default", () => {
    let state = createDemoTourState();
    state = reduceDemoTourState(state, { type: "play" });
    expect(state.playing).toBe(true);

    state = reduceDemoTourState(state, { type: "tick", deltaMs: 16_000 });
    expect(deriveDemoTourView(state).beat?.id).toBe("conflict-card");

    state = reduceDemoTourState(state, { type: "nextBeat" });
    expect(deriveDemoTourView(state).beat?.id).toBe("activate");

    state = reduceDemoTourState(state, { type: "prevBeat" });
    expect(deriveDemoTourView(state).beat?.id).toBe("conflict-card");

    state = reduceDemoTourState(state, { type: "seekMs", ms: 41_500 });
    state = reduceDemoTourState(state, { type: "tick", deltaMs: 1_000 });
    const doneView = deriveDemoTourView(state);
    expect(doneView.completed).toBe(true);
    expect(doneView.playing).toBe(false);
    expect(doneView.elapsedSeconds).toBe(42);

    // Playing from completed resets to 0ms cleanly.
    state = reduceDemoTourState(state, { type: "play" });
    expect(state.playing).toBe(true);
    expect(state.elapsedMs).toBe(0);

    state = reduceDemoTourState(state, { type: "reset" });
    expect(state.playing).toBe(false);
    expect(state.elapsedMs).toBe(0);
  });
});

describe("2-second conflict card choreography (spec s5-5)", () => {
  it("walks the 0-2000ms entrance phases and remains static and visible afterward", () => {
    expect(CONFLICT_ENTRANCE_MS).toBe(2000);
    expect(deriveConflictCardPhase(50, false)).toMatchObject({
      phase: "conflict-ring",
      visible: true,
      settled: false,
      animate: true,
      ringVisible: true,
      cardExpanded: false,
    });
    expect(deriveConflictCardPhase(250, false)).toMatchObject({
      phase: "card-expand",
      visible: true,
      cardExpanded: true,
      evidenceCardsVisible: false,
    });
    expect(deriveConflictCardPhase(500, false)).toMatchObject({
      phase: "evidence-cards",
      visible: true,
      evidenceCardsVisible: true,
      differenceHighlighted: false,
    });
    expect(deriveConflictCardPhase(1200, false)).toMatchObject({
      phase: "highlight-difference",
      visible: true,
      settled: false,
      differenceHighlighted: true,
    });
    expect(deriveConflictCardPhase(2000, false)).toMatchObject({
      phase: "static",
      visible: true,
      settled: true,
      animate: false,
      differenceHighlighted: true,
    });
    // Still visible well after 2 seconds (never an auto-dismiss timer).
    expect(deriveConflictCardPhase(120_000, false).visible).toBe(true);
  });

  it("collapses entrance motion immediately under prefers-reduced-motion", () => {
    expect(deriveConflictCardPhase(0, true)).toEqual({
      phase: "static",
      visible: true,
      settled: true,
      animate: false,
      ringVisible: true,
      cardExpanded: true,
      evidenceCardsVisible: true,
      differenceHighlighted: true,
    });
  });
});

describe("Citation -> Graph -> Source bbox choreography (spec s5-4)", () => {
  it("opens the drawer at 120ms and shows page + bbox only when source is ready", () => {
    const initial = deriveCitationHighlightPhase(0, {
      reducedMotion: false,
      sourceState: "loading",
      sourceFilename: "Agreement.pdf",
      page: 8,
      hasBbox: true,
    });
    expect(initial).toMatchObject({
      evidencePinned: true,
      chipSelected: true,
      graphHighlightActive: true,
      drawerOpen: false,
      bboxVisible: false,
      statusLabel: "Loading source page...",
    });

    const ready = deriveCitationHighlightPhase(200, {
      reducedMotion: false,
      sourceState: "ready",
      sourceFilename: "Agreement.pdf",
      page: 8,
      hasBbox: true,
    });
    expect(ready).toMatchObject({
      drawerOpen: true,
      bboxVisible: true,
      pageOnlyCitation: false,
      statusLabel: "Agreement.pdf — 8",
    });

    const noBbox = deriveCitationHighlightPhase(200, {
      reducedMotion: false,
      sourceState: "ready",
      sourceFilename: "Agreement.pdf",
      page: 8,
      hasBbox: false,
    });
    expect(noBbox.bboxVisible).toBe(false);
    expect(noBbox.pageOnlyCitation).toBe(true);
  });

  it("hides derived text and bbox when source access is refused", () => {
    const forbidden = deriveCitationHighlightPhase(50, {
      reducedMotion: true,
      sourceState: "forbidden",
      sourceFilename: "Agreement.pdf",
      page: 8,
      hasBbox: true,
    });
    expect(forbidden).toMatchObject({
      drawerOpen: true,
      bboxVisible: false,
      accessDenied: true,
      derivedTextHidden: true,
      animate: false,
    });
  });
});

describe("O-8 Hero still frame & demo dataset readiness (spec s6-3, s6-4)", () => {
  it("builds the 60/40 hero still from real active Claim -> Evidence data", () => {
    const claim = ACTIVE_DEMO_MODEL.objects.find((item) => item.type === "Claim")!;
    const evidenceId = claim.evidenceRefs[0]!;
    const still = deriveHeroStillView({
      model: ACTIVE_DEMO_MODEL,
      claimId: claim.id,
      evidenceId,
      answerText: "60 days' notice",
    });
    expect(O8_HERO_STILL_LAYOUT).toEqual({
      graphSharePercent: 60,
      evidenceSharePercent: 40,
      shellContrast: "low",
    });
    expect(still.ready).toBe(true);
    if (still.ready) {
      expect(still.worldStatus).toBe("active");
      expect(still.claim.id).toBe(claim.id);
      expect(still.evidence.id).toBe(evidenceId);
      expect(still.highlightedNodeIds).toContain(claim.id);
    }
  });

  it("refuses to invent a hero still for non-active worlds or unlinked claims", () => {
    const claim = CANDIDATE_DEMO_MODEL.objects.find((item) => item.type === "Claim")!;
    const evidenceId = claim.evidenceRefs[0]!;
    expect(
      deriveHeroStillView({
        model: CANDIDATE_DEMO_MODEL,
        claimId: claim.id,
        evidenceId,
        answerText: "60 days",
      }),
    ).toMatchObject({ ready: false, reason: "world_not_active" });

    expect(
      deriveHeroStillView({
        model: ACTIVE_DEMO_MODEL,
        claimId: "missing-claim",
        evidenceId,
        answerText: "60 days",
      }),
    ).toMatchObject({ ready: false, reason: "claim_not_found" });
  });

  it("validates demo dataset readiness blockers vs soft target warnings", () => {
    const scaledObjects = Array.from({ length: 65 }, (_, index) => ({
      ...ACTIVE_DEMO_MODEL.objects[0]!,
      id: `obj-${index}`,
      stableKey: `obj-${index}`,
    }));
    const readyModel: WorldReadModel = {
      ...ACTIVE_DEMO_MODEL,
      objects: scaledObjects,
    };

    const passing = validateDemoDatasetReadiness({
      sourcesCount: 5,
      totalPages: 22,
      selfOwned: true,
      piiExcluded: true,
      internalOpsExcluded: true,
      model: readyModel,
      activeRevision: 12,
      reviewableContradictions: 1,
      mcpVerified: true,
    });
    expect(passing.ready).toBe(true);
    expect(passing.blockers).toEqual([]);
    expect(passing.warnings).toEqual([]);

    const blocked = validateDemoDatasetReadiness({
      sourcesCount: 2,
      totalPages: 10,
      selfOwned: true,
      piiExcluded: false,
      internalOpsExcluded: true,
      model: CANDIDATE_DEMO_MODEL,
      activeRevision: null,
      reviewableContradictions: 0,
      mcpVerified: false,
    });
    expect(blocked.ready).toBe(false);
    expect(blocked.blockers.length).toBeGreaterThanOrEqual(4);
    expect(blocked.warnings.length).toBeGreaterThanOrEqual(2);
  });
});
