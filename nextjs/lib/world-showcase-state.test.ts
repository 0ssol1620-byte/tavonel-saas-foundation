import { describe, expect, it } from "vitest";
import { compileCollectionCandidate, type CollectionOcrInput } from "./collection-compiler";
import { buildWorldReadModel, type WorldReadModel } from "./world-read-model";
import {
  ASK_SHOWCASE_COPY,
  clampShowcaseZoom,
  createWorldShowcaseState,
  deriveLodTier,
  deriveWorldShowcaseView,
  reconcileWorldSelectionAgainstModel,
  reduceWorldShowcaseState,
  resolveCitationFocus,
  shouldShowMinimap,
  shouldUseTableFallback,
  WORLD_MOTION_TOKENS,
  WORLD_NODE_ENCODINGS,
  WORLD_SHOWCASE_DARK_TOKENS,
  ZOOM_MAX,
  ZOOM_MIN,
} from "./world-showcase-state";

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
      worldStateId: "world-showcase-test",
      receipt: {
        requestId: "showcase-test",
        outputSha256: `sha256:${"f".repeat(64)}`,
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

const MODEL_V12 = compiledModel(
  [
    ["agreement", "a", "ACME Corporation requires 30 days notice before renewal.", 8],
    ["amendment", "b", "ACME Corporation amends renewal notice to 60 days.", 2],
  ],
  { activeRevision: 12 },
);

const MODEL_DRAFT = compiledModel([
  ["amendment", "c", "ACME Corporation sets notice period for termination to 45 days.", 3],
]);

describe("World showcase design tokens and copy contracts", () => {
  it("matches the spec s5-1 dark tokens and s5-3 node encodings", () => {
    expect(WORLD_SHOWCASE_DARK_TOKENS.bg0).toBe("#0B0D10");
    expect(WORLD_SHOWCASE_DARK_TOKENS.surface).toBe("#181E26");
    expect(WORLD_SHOWCASE_DARK_TOKENS.accent).toBe("#11ce89");
    expect(WORLD_SHOWCASE_DARK_TOKENS.accentText).toBe("#0B0D10");
    expect(WORLD_SHOWCASE_DARK_TOKENS.conflict).toBe("#FF9EAD");

    expect(WORLD_NODE_ENCODINGS.Document).toEqual({
      type: "Document",
      color: "#90c2b0",
      shape: "rounded-rect",
      defaultSizePx: 12,
    });
    expect(WORLD_NODE_ENCODINGS.Claim).toEqual({
      type: "Claim",
      color: "#F5C574",
      shape: "diamond",
      defaultSizePx: 12,
    });
    expect(WORLD_NODE_ENCODINGS.Evidence).toEqual({
      type: "Evidence",
      color: "#11ce89",
      shape: "dotted-circle",
      defaultSizePx: 9,
    });
    expect(WORLD_MOTION_TOKENS.graphFocusMove.durationMs).toBe(280);
  });

  it("keeps Ask & 1-line MCP copy free of ungrounded Live Compile phrasing", () => {
    expect(ASK_SHOWCASE_COPY.placeholder).toBe("Ask your World anything...");
    expect(ASK_SHOWCASE_COPY.mcpAction).toBe("Connect your AI");
    expect(ASK_SHOWCASE_COPY.noVerifiedAnswer).toBe("No verified answer in this World.");
    expect(JSON.stringify(ASK_SHOWCASE_COPY)).not.toMatch(/live\s*compile|%|\bETA\b/i);
  });
});

describe("WorldSelection isolation and Citation -> Graph focus sync", () => {
  it("drops stale selections when switching between Active and Draft world versions", () => {
    const claim = MODEL_V12.objects.find((item) => item.type === "Claim")!;
    const ev = MODEL_V12.evidence.find((item) => item.id === claim.evidenceRefs[0])!;
    const valid = reconcileWorldSelectionAgainstModel(MODEL_V12, {
      worldVersionId: MODEL_V12.world.manifestDigest,
      objectId: claim.id,
      evidenceId: ev.id,
      page: ev.page!,
    });
    expect(valid).toEqual({
      worldVersionId: MODEL_V12.world.manifestDigest,
      objectId: claim.id,
      evidenceId: ev.id,
      page: ev.page,
    });

    // Version change clears selection so Draft never leaks Active selection or vice versa.
    expect(reconcileWorldSelectionAgainstModel(MODEL_DRAFT, valid)).toBeNull();
    // Missing object/evidence on same version drops only invalid fields or returns null.
    expect(
      reconcileWorldSelectionAgainstModel(MODEL_V12, {
        worldVersionId: MODEL_V12.world.manifestDigest,
        objectId: "missing-object",
        evidenceId: ev.id,
      }),
    ).toEqual({
      worldVersionId: MODEL_V12.world.manifestDigest,
      evidenceId: ev.id,
      page: ev.page,
    });
  });

  it("resolves a citation click to its Claim, connected edges, and LOD cluster expansion", () => {
    const claim = MODEL_V12.objects.find((item) => item.type === "Claim")!;
    const evidenceId = claim.evidenceRefs[0]!;
    const fullLod = resolveCitationFocus(MODEL_V12, evidenceId);
    expect(fullLod.resolved).toBe(true);
    if (fullLod.resolved) {
      expect(fullLod.targetObject?.type).toBe("Claim");
      expect(fullLod.selection.evidenceId).toBe(evidenceId);
      expect(fullLod.selection.worldVersionId).toBe(MODEL_V12.world.manifestDigest);
      expect(fullLod.highlightedEdgeIds.length).toBeGreaterThan(0);
      expect(fullLod.needsClusterExpand).toBe(false);
    }

    // With a tight LOD budget and no expanded clusters, target cluster is flagged for expansion.
    const tightLod = resolveCitationFocus(MODEL_V12, evidenceId, {
      lodBudget: 1,
      expandedClusters: new Set(),
    });
    expect(tightLod.resolved).toBe(true);
    if (tightLod.resolved) {
      expect(tightLod.needsClusterExpand).toBe(true);
      expect(tightLod.targetCluster).not.toBeNull();
    }

    expect(resolveCitationFocus(MODEL_V12, "nonexistent-ev")).toEqual({
      resolved: false,
      evidenceId: "nonexistent-ev",
      reason: "evidence_not_in_world",
    });
  });
});

describe("LOD tiers, minimap visibility, and accessibility fallbacks", () => {
  it("clamps zoom to [0.25, 4.0] and maps to the four LOD tiers", () => {
    expect(clampShowcaseZoom(0.1)).toBe(ZOOM_MIN);
    expect(clampShowcaseZoom(10)).toBe(ZOOM_MAX);
    expect(clampShowcaseZoom(Number.NaN)).toBe(1);

    expect(deriveLodTier(0.4)).toBe("clusters");
    expect(deriveLodTier(0.9)).toBe("core");
    expect(deriveLodTier(1.8)).toBe("nodes");
    expect(deriveLodTier(3.0)).toBe("detail");
  });

  it("shows the minimap only when content extends beyond the viewport", () => {
    const viewport = { minX: 0, minY: 0, maxX: 800, maxY: 600 };
    expect(shouldShowMinimap(viewport, { minX: 20, minY: 20, maxX: 400, maxY: 300 })).toBe(false);
    expect(shouldShowMinimap(viewport, { minX: -50, minY: 20, maxX: 400, maxY: 300 })).toBe(true);
    expect(shouldShowMinimap(viewport, { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity })).toBe(false);
  });

  it("defaults to table fallback on narrow viewports or reduced motion unless overridden", () => {
    expect(shouldUseTableFallback({ narrow: true, reducedMotion: false, userChoice: null })).toBe(true);
    expect(shouldUseTableFallback({ narrow: false, reducedMotion: true, userChoice: null })).toBe(true);
    expect(shouldUseTableFallback({ narrow: false, reducedMotion: false, userChoice: null })).toBe(false);
    expect(shouldUseTableFallback({ narrow: true, reducedMotion: true, userChoice: false })).toBe(false);
  });
});

describe("WorldShowcaseState reducer and view projection", () => {
  it("opens Evidence drawer and expands cluster on selectCitation, and unwinds via Escape", () => {
    const claim = MODEL_V12.objects.find((item) => item.type === "Claim")!;
    const evidenceId = claim.evidenceRefs[0]!;

    let state = createWorldShowcaseState();
    state = reduceWorldShowcaseState(state, {
      type: "selectCitation",
      model: MODEL_V12,
      evidenceId,
    });
    expect(state.evidenceDrawerOpen).toBe(true);
    expect(state.selection?.evidenceId).toBe(evidenceId);

    state = reduceWorldShowcaseState(state, { type: "toggleConnectAiDrawer", open: true });
    expect(state.connectAiDrawerOpen).toBe(true);

    // Escape closes Connect AI drawer first, then Evidence drawer, then clears selection.
    state = reduceWorldShowcaseState(state, { type: "escape" });
    expect(state.connectAiDrawerOpen).toBe(false);
    expect(state.evidenceDrawerOpen).toBe(true);

    state = reduceWorldShowcaseState(state, { type: "escape" });
    expect(state.evidenceDrawerOpen).toBe(false);
    expect(state.selection).not.toBeNull();

    state = reduceWorldShowcaseState(state, { type: "escape" });
    expect(state.selection).toBeNull();
  });

  it("derives Active vs Draft status badges and unified Explorer view", () => {
    const state = createWorldShowcaseState({ viewMode: "ask", zoom: 1.5 });
    const activeView = deriveWorldShowcaseView(state, MODEL_V12, {
      narrow: false,
      reducedMotion: false,
      activeRevision: 12,
    });
    expect(activeView.statusBadge).toBe("Active · v12");
    expect(activeView.lodTier).toBe("nodes");
    expect(activeView.singleUnifiedExplorer).toBe(true);
    expect(activeView.useTableFallback).toBe(false);

    const draftView = deriveWorldShowcaseView(state, MODEL_DRAFT, {
      narrow: false,
      reducedMotion: true,
      activeRevision: null,
    });
    expect(draftView.statusBadge).toBe("Draft");
    expect(draftView.useTableFallback).toBe(true);
  });
});
