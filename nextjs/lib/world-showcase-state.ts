import {
  connectedEdgeIds,
  filterGraph,
  layoutWorldGraph,
  LOD_NODE_BUDGET,
  projectLod,
  type GraphLayout,
} from "./world-graph-layout";
import type { WorldEvidence, WorldObject, WorldObjectType, WorldReadModel } from "./world-read-model";
import { reconcileWorldSelection, type WorldSelection } from "./world-selection";

export type { WorldSelection };

/*
  WSR PR3 - Interactive World Showcase & WorldExplorer 2.0 state helpers (spec 2026-12-18 s3-1, s4-3, s5).

  Pure state, selection synchronization, LOD tiering, dark-token contracts, and keyboard/accessibility
  helpers for the World showcase. Keeps `app/workspace/page.tsx` untouched so PR-1, PR-2, and PR-3 merge
  cleanly.
*/

/* -------------------------------------------------------------------------- */
/*  Design & Motion Contracts (spec s4-3, s5-1, s5-3, s5-6)                   */
/* -------------------------------------------------------------------------- */

export const WORLD_SHOWCASE_DARK_TOKENS = {
  bg0: "#0B0D10",
  bg1: "#101318",
  bg2: "#151A21",
  surface: "#181E26",
  border: "#303844",
  controlBorder: "#68788D",
  text1: "#F2F5F8",
  text2: "#B8C3CF",
  text3: "#8E9AAA",
  accent: "#11ce89",
  accentText: "#0B0D10",
  success: "#74D8AF",
  warning: "#F5C574",
  conflict: "#FF9EAD",
  focus: "#12e296",
} as const;

export type WorldNodeShape = "rounded-rect" | "circle" | "hexagon" | "diamond" | "dotted-circle";

export type WorldNodeEncoding = {
  type: WorldObjectType;
  color: string;
  shape: WorldNodeShape;
  defaultSizePx: number;
};

export const WORLD_NODE_ENCODINGS: Readonly<Record<WorldObjectType, WorldNodeEncoding>> = {
  Document: { type: "Document", color: "#90c2b0", shape: "rounded-rect", defaultSizePx: 12 },
  Topic: { type: "Topic", color: "#B7A7F5", shape: "circle", defaultSizePx: 14 },
  Entity: { type: "Entity", color: "#74D8AF", shape: "hexagon", defaultSizePx: 14 },
  Claim: { type: "Claim", color: "#F5C574", shape: "diamond", defaultSizePx: 12 },
  Evidence: { type: "Evidence", color: "#11ce89", shape: "dotted-circle", defaultSizePx: 9 },
};

export const WORLD_MOTION_TOKENS = {
  hoverFocus: { durationMs: 140, easing: "ease-out" },
  press: { durationMs: 90, easing: "ease-out" },
  tabSwitch: { durationMs: 140, easing: "ease-out" },
  panelEnter: { durationMs: 240, easing: "cubic-bezier(.22,1,.36,1)" },
  graphFocusMove: { durationMs: 280, easing: "cubic-bezier(.22,1,.36,1)" },
  emphasisSwitch: { durationMs: 180, easing: "ease-out" },
  statusComplete: { durationMs: 300, easing: "ease-out" },
} as const;

export const ASK_SHOWCASE_COPY = {
  placeholder: "Ask your World anything...",
  groundedNote: "Answers grounded in your sources.",
  starterQuestion: "What should I know about my sources?",
  mcpPrompt: "Use this World in Claude or ChatGPT.",
  mcpAction: "Connect your AI",
  mcpConnectedClaude: "Connected to Claude",
  noVerifiedAnswer: "No verified answer in this World.",
} as const;

/* -------------------------------------------------------------------------- */
/*  Shared WorldSelection & Draft/Active Isolation (spec s5-3, s5-4, s7-2)    */
/* -------------------------------------------------------------------------- */

/**
 * Reconciles a WorldSelection against the currently displayed WorldReadModel.
 * Version changes drop stale object/evidence IDs so Draft and Active selections never leak across revisions.
 */
export function reconcileWorldSelectionAgainstModel(
  model: WorldReadModel | null,
  selection: WorldSelection | null,
): WorldSelection | null {
  if (!model || !selection) return null;
  if (!reconcileWorldSelection(selection, model.world.manifestDigest)) {
    return null;
  }

  const objectExists =
    selection.objectId !== undefined &&
    model.objects.some((object) => object.id === selection.objectId);
  const evidence =
    selection.evidenceId !== undefined
      ? model.evidence.find((item) => item.id === selection.evidenceId) ?? null
      : null;

  if (!objectExists && !evidence) {
    return null;
  }

  return {
    worldVersionId: model.world.manifestDigest,
    ...(objectExists && selection.objectId ? { objectId: selection.objectId } : {}),
    ...(evidence ? { evidenceId: evidence.id, ...(evidence.page === null ? {} : { page: evidence.page }) } : {}),
  };
}

export type CitationFocusResolution =
  | {
      resolved: true;
      selection: WorldSelection;
      evidence: WorldEvidence;
      targetObject: WorldObject | null;
      highlightedObjectIds: string[];
      highlightedEdgeIds: string[];
      needsClusterExpand: boolean;
      targetCluster: number | null;
    }
  | {
      resolved: false;
      evidenceId: string;
      reason: "model_unavailable" | "evidence_not_in_world";
    };

/**
 * Links an Ask citation click to the shared WorldSelection, graph highlight path, and LOD cluster expansion.
 * Prefers a Claim bound to the cited evidence when multiple objects reference the same region.
 */
export function resolveCitationFocus(
  model: WorldReadModel | null,
  evidenceId: string,
  options: {
    layout?: GraphLayout;
    typeFilter?: ReadonlySet<WorldObjectType>;
    expandedClusters?: ReadonlySet<number>;
    lodBudget?: number;
  } = {},
): CitationFocusResolution {
  if (!model) {
    return { resolved: false, evidenceId, reason: "model_unavailable" };
  }
  const evidence = model.evidence.find((item) => item.id === evidenceId);
  if (!evidence) {
    return { resolved: false, evidenceId, reason: "evidence_not_in_world" };
  }

  const boundObjects = model.objects.filter(
    (item) => item.id === evidenceId || item.evidenceRefs.includes(evidenceId),
  );
  const targetObject =
    boundObjects.find((item) => item.type === "Claim") ?? boundObjects[0] ?? null;

  const layout = options.layout ?? layoutWorldGraph(model);
  const filtered = filterGraph(layout, {
    query: "",
    types: options.typeFilter ?? new Set<WorldObjectType>(),
    predicates: new Set<string>(),
  });
  const projected = projectLod(filtered, layout, {
    budget: options.lodBudget ?? LOD_NODE_BUDGET,
    expanded: options.expandedClusters ?? new Set<number>(),
  });

  const targetLayoutNode = targetObject
    ? layout.nodes.find((node) => node.id === targetObject.id) ?? null
    : null;
  const targetCluster = targetLayoutNode ? targetLayoutNode.cluster : null;
  const visibleNodeIds = new Set(projected.nodes.map((node) => node.id));
  const needsClusterExpand = Boolean(
    targetObject && targetLayoutNode && !visibleNodeIds.has(targetObject.id),
  );

  const edgeIdsFromEvidence = layout.edges
    .filter((edge) => edge.evidenceRefs.includes(evidenceId))
    .map((edge) => edge.id);
  const edgeIdsFromObject = targetObject
    ? [...connectedEdgeIds(layout.edges, targetObject.id)]
    : [];
  const highlightedEdgeIds = [...new Set([...edgeIdsFromEvidence, ...edgeIdsFromObject])];

  const highlightedObjectIds = [
    ...new Set([
      ...(targetObject ? [targetObject.id] : []),
      ...boundObjects.map((item) => item.id),
    ]),
  ];

  return {
    resolved: true,
    selection: {
      worldVersionId: model.world.manifestDigest,
      ...(targetObject ? { objectId: targetObject.id } : {}),
      evidenceId: evidence.id,
      ...(evidence.page === null ? {} : { page: evidence.page }),
    },
    evidence,
    targetObject,
    highlightedObjectIds,
    highlightedEdgeIds,
    needsClusterExpand,
    targetCluster,
  };
}

/* -------------------------------------------------------------------------- */
/*  LOD, Minimap & Accessibility Helpers (spec s5-3, s5-6)                    */
/* -------------------------------------------------------------------------- */

export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 4.0;

export type WorldLodTier = "clusters" | "core" | "nodes" | "detail";

/** Clamps zoom to the spec's 0.25x-4.0x envelope and maps it to its LOD display band. */
export function clampShowcaseZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, zoom));
}

export function deriveLodTier(zoom: number): WorldLodTier {
  const clamped = clampShowcaseZoom(zoom);
  if (clamped < 0.6) return "clusters";
  if (clamped < 1.2) return "core";
  if (clamped < 2.5) return "nodes";
  return "detail";
}

export type RectBox = { minX: number; minY: number; maxX: number; maxY: number };

/** Spec s5-3: show the minimap only when the graph extends outside the current viewport. */
export function shouldShowMinimap(viewport: RectBox, contentBounds: RectBox): boolean {
  if (
    !Number.isFinite(contentBounds.minX) ||
    !Number.isFinite(contentBounds.maxX) ||
    contentBounds.maxX <= contentBounds.minX
  ) {
    return false;
  }
  return (
    contentBounds.minX < viewport.minX ||
    contentBounds.maxX > viewport.maxX ||
    contentBounds.minY < viewport.minY ||
    contentBounds.maxY > viewport.maxY
  );
}

/** Spec s5-6 & WorldGraphCanvas rule: user choice wins; otherwise narrow or reduced-motion opens table view. */
export function shouldUseTableFallback(input: {
  narrow: boolean;
  reducedMotion: boolean;
  userChoice: boolean | null;
}): boolean {
  return input.userChoice ?? (input.narrow || input.reducedMotion);
}

/* -------------------------------------------------------------------------- */
/*  WorldExplorer 2.0 Interactive Showcase State                              */
/* -------------------------------------------------------------------------- */

export type WorldShowcaseViewMode = "explore" | "ask" | "review";
export type WorldBrowseTab = "directory" | "ontology";
export type WorldTypeFilter = "All" | WorldObjectType;

export type WorldShowcaseState = {
  viewMode: WorldShowcaseViewMode;
  selection: WorldSelection | null;
  typeFilter: WorldTypeFilter;
  searchQuery: string;
  zoom: number;
  expandedClusters: number[];
  browseOpen: boolean;
  browseTab: WorldBrowseTab;
  technicalDetailsOpen: boolean;
  evidenceDrawerOpen: boolean;
  connectAiDrawerOpen: boolean;
  tableChoice: boolean | null;
  askQuestion: string;
};

export type WorldShowcaseAction =
  | { type: "setViewMode"; viewMode: WorldShowcaseViewMode }
  | { type: "selectObject"; model: WorldReadModel; objectId: string | null }
  | { type: "selectCitation"; model: WorldReadModel; evidenceId: string }
  | { type: "clearSelection" }
  | { type: "reconcileModel"; model: WorldReadModel | null }
  | { type: "setTypeFilter"; typeFilter: WorldTypeFilter }
  | { type: "setSearchQuery"; query: string }
  | { type: "setZoom"; zoom: number }
  | { type: "expandCluster"; cluster: number }
  | { type: "openBrowse"; tab?: WorldBrowseTab }
  | { type: "closeBrowse" }
  | { type: "toggleTechnicalDetails"; open?: boolean }
  | { type: "toggleEvidenceDrawer"; open?: boolean }
  | { type: "toggleConnectAiDrawer"; open?: boolean }
  | { type: "setTableChoice"; choice: boolean | null }
  | { type: "setAskQuestion"; question: string }
  | { type: "escape" };

export function createWorldShowcaseState(
  initial: Partial<WorldShowcaseState> = {},
): WorldShowcaseState {
  return {
    viewMode: initial.viewMode ?? "explore",
    selection: initial.selection ?? null,
    typeFilter: initial.typeFilter ?? "All",
    searchQuery: initial.searchQuery ?? "",
    zoom: clampShowcaseZoom(initial.zoom ?? 1),
    expandedClusters: initial.expandedClusters ? [...initial.expandedClusters] : [],
    browseOpen: initial.browseOpen ?? false,
    browseTab: initial.browseTab ?? "directory",
    technicalDetailsOpen: initial.technicalDetailsOpen ?? false,
    evidenceDrawerOpen: initial.evidenceDrawerOpen ?? false,
    connectAiDrawerOpen: initial.connectAiDrawerOpen ?? false,
    tableChoice: initial.tableChoice ?? null,
    askQuestion: initial.askQuestion ?? "",
  };
}

export function reduceWorldShowcaseState(
  state: WorldShowcaseState,
  action: WorldShowcaseAction,
): WorldShowcaseState {
  switch (action.type) {
    case "setViewMode":
      return { ...state, viewMode: action.viewMode };
    case "selectObject": {
      if (!action.objectId) {
        return { ...state, selection: null, evidenceDrawerOpen: false };
      }
      const object = action.model.objects.find((item) => item.id === action.objectId);
      if (!object) return state;
      const firstEvidence = object.evidenceRefs
        .map((ref) => action.model.evidence.find((item) => item.id === ref))
        .find((item): item is WorldEvidence => Boolean(item));
      return {
        ...state,
        selection: {
          worldVersionId: action.model.world.manifestDigest,
          objectId: object.id,
          ...(firstEvidence ? { evidenceId: firstEvidence.id, ...(firstEvidence.page === null ? {} : { page: firstEvidence.page }) } : {}),
        },
      };
    }
    case "selectCitation": {
      const resolution = resolveCitationFocus(action.model, action.evidenceId, {
        typeFilter: state.typeFilter === "All" ? new Set() : new Set([state.typeFilter]),
        expandedClusters: new Set(state.expandedClusters),
      });
      if (!resolution.resolved) return state;
      const expandedClusters =
        resolution.targetCluster !== null &&
        !state.expandedClusters.includes(resolution.targetCluster)
          ? [...state.expandedClusters, resolution.targetCluster]
          : state.expandedClusters;
      return {
        ...state,
        selection: resolution.selection,
        evidenceDrawerOpen: true,
        expandedClusters,
      };
    }
    case "clearSelection":
      return { ...state, selection: null, evidenceDrawerOpen: false };
    case "reconcileModel": {
      const selection = reconcileWorldSelectionAgainstModel(action.model, state.selection);
      return {
        ...state,
        selection,
        evidenceDrawerOpen: selection?.evidenceId ? state.evidenceDrawerOpen : false,
      };
    }
    case "setTypeFilter":
      return { ...state, typeFilter: action.typeFilter };
    case "setSearchQuery":
      return { ...state, searchQuery: action.query };
    case "setZoom":
      return { ...state, zoom: clampShowcaseZoom(action.zoom) };
    case "expandCluster":
      return state.expandedClusters.includes(action.cluster)
        ? state
        : { ...state, expandedClusters: [...state.expandedClusters, action.cluster] };
    case "openBrowse":
      return { ...state, browseOpen: true, browseTab: action.tab ?? state.browseTab };
    case "closeBrowse":
      return state.browseOpen ? { ...state, browseOpen: false } : state;
    case "toggleTechnicalDetails":
      return {
        ...state,
        technicalDetailsOpen: action.open ?? !state.technicalDetailsOpen,
      };
    case "toggleEvidenceDrawer":
      return {
        ...state,
        evidenceDrawerOpen: action.open ?? !state.evidenceDrawerOpen,
      };
    case "toggleConnectAiDrawer":
      return {
        ...state,
        connectAiDrawerOpen: action.open ?? !state.connectAiDrawerOpen,
      };
    case "setTableChoice":
      return { ...state, tableChoice: action.choice };
    case "setAskQuestion":
      return { ...state, askQuestion: action.question };
    case "escape": {
      if (state.connectAiDrawerOpen) return { ...state, connectAiDrawerOpen: false };
      if (state.evidenceDrawerOpen) return { ...state, evidenceDrawerOpen: false };
      if (state.technicalDetailsOpen) return { ...state, technicalDetailsOpen: false };
      if (state.browseOpen) return { ...state, browseOpen: false };
      if (state.selection) return { ...state, selection: null };
      return state;
    }
  }
}

export type WorldShowcaseView = {
  viewMode: WorldShowcaseViewMode;
  lodTier: WorldLodTier;
  zoom: number;
  selectedObject: WorldObject | null;
  selectedEvidence: WorldEvidence | null;
  inspectorOpen: boolean;
  evidenceDrawerOpen: boolean;
  connectAiDrawerOpen: boolean;
  browseOpen: boolean;
  browseTab: WorldBrowseTab;
  technicalDetailsOpen: boolean;
  useTableFallback: boolean;
  statusBadge: string;
  draftSeparated: boolean;
  /** Spec s3-1: WorldExplorer 2.0 absorbs Studio; never render both panels simultaneously. */
  singleUnifiedExplorer: true;
};

/** Derives the unified WorldExplorer 2.0 showcase view from state, model, and viewport media flags. */
export function deriveWorldShowcaseView(
  state: WorldShowcaseState,
  model: WorldReadModel | null,
  media: { narrow: boolean; reducedMotion: boolean; activeRevision?: number | null },
): WorldShowcaseView {
  const reconciled = reconcileWorldSelectionAgainstModel(model, state.selection);
  const selectedObject =
    reconciled?.objectId && model
      ? model.objects.find((item) => item.id === reconciled.objectId) ?? null
      : null;
  const selectedEvidence =
    reconciled?.evidenceId && model
      ? model.evidence.find((item) => item.id === reconciled.evidenceId) ?? null
      : null;

  const isActive = model?.world.status === "active";
  const revision = media.activeRevision ?? (model?.world.revision.state === "read" ? model.world.revision.value : null);
  const statusBadge = !model
    ? "No World"
    : isActive && revision !== null
      ? `Active · v${revision}`
      : isActive
        ? "Active"
        : "Draft";

  return {
    viewMode: state.viewMode,
    lodTier: deriveLodTier(state.zoom),
    zoom: state.zoom,
    selectedObject,
    selectedEvidence,
    inspectorOpen: Boolean(selectedObject || selectedEvidence),
    evidenceDrawerOpen: Boolean(selectedEvidence && state.evidenceDrawerOpen),
    connectAiDrawerOpen: state.connectAiDrawerOpen,
    browseOpen: state.browseOpen,
    browseTab: state.browseTab,
    technicalDetailsOpen: state.technicalDetailsOpen,
    useTableFallback: shouldUseTableFallback({
      narrow: media.narrow,
      reducedMotion: media.reducedMotion,
      userChoice: state.tableChoice,
    }),
    statusBadge,
    draftSeparated: model?.freshness.candidateAwaitingActivation ?? false,
    singleUnifiedExplorer: true,
  };
}
