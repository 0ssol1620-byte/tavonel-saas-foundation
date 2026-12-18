import { isSourceRegionBox } from "./source-region-box";

export type EvidenceBbox1000 = readonly [number, number, number, number];

/**
 * One client-side selection shared by Ask citations, the graph, and source evidence.
 * It deliberately scopes every optional identifier to a concrete World version.
 */
export type WorldSelection = Readonly<{
  worldVersionId: string;
  objectId?: string;
  evidenceId?: string;
  page?: number;
}>;

export type CitationTarget = Readonly<{
  worldVersionId: string;
  objectId?: string;
  evidenceId: string;
  page: number;
  bbox1000?: EvidenceBbox1000 | null;
}>;

/** A single payload keeps the graph focus and source locator from drifting apart. */
export type CitationActivation = Readonly<{
  selection: WorldSelection;
  graph: Readonly<{
    objectId?: string;
    evidenceId: string;
    mode: "reveal-evidence-path";
  }>;
  source: Readonly<{
    evidenceId: string;
    page: number;
    bbox1000?: EvidenceBbox1000;
  }>;
}>;

const presentId = (value: string | undefined): value is string =>
  typeof value === "string" && value.trim().length > 0;

export function isEvidenceBbox1000(value: unknown): value is EvidenceBbox1000 {
  return Array.isArray(value) && isSourceRegionBox(value);
}

/**
 * Runtime input can still be stale or malformed even when its TypeScript producer is sound.
 * Returning null keeps an invalid citation inert instead of focusing the wrong World or page.
 */
export function createCitationActivation(target: CitationTarget): CitationActivation | null {
  if (
    !presentId(target.worldVersionId) ||
    !presentId(target.evidenceId) ||
    !Number.isSafeInteger(target.page) ||
    target.page < 1 ||
    (target.objectId !== undefined && !presentId(target.objectId))
  ) {
    return null;
  }

  const objectId = target.objectId?.trim();
  const bbox1000 = isEvidenceBbox1000(target.bbox1000) ? target.bbox1000 : undefined;
  const selection: WorldSelection = {
    worldVersionId: target.worldVersionId.trim(),
    ...(objectId ? { objectId } : {}),
    evidenceId: target.evidenceId.trim(),
    page: target.page,
  };

  return {
    selection,
    graph: {
      ...(objectId ? { objectId } : {}),
      evidenceId: selection.evidenceId!,
      mode: "reveal-evidence-path",
    },
    source: {
      evidenceId: selection.evidenceId!,
      page: target.page,
      ...(bbox1000 ? { bbox1000 } : {}),
    },
  };
}

export function selectionMatchesEvidence(
  selection: WorldSelection,
  expected: { worldVersionId: string; evidenceId: string; page?: number },
): boolean {
  return (
    selection.worldVersionId === expected.worldVersionId &&
    selection.evidenceId === expected.evidenceId &&
    (expected.page === undefined || selection.page === expected.page)
  );
}

/**
 * Clears a stale selection when the active World version changes so Draft and Active
 * Worlds never share a dangling citation or graph focus.
 */
export function reconcileWorldSelection(
  selection: WorldSelection | null | undefined,
  activeWorldVersionId: string,
): WorldSelection | null {
  if (!selection || !presentId(activeWorldVersionId)) return null;
  return selection.worldVersionId === activeWorldVersionId.trim() ? selection : null;
}

export type ConflictDisplayGate = Readonly<{
  activeWorldVersionId: string;
  accessibleEvidenceIds?: ReadonlySet<string> | readonly string[];
  seenConflictIds?: ReadonlySet<string> | readonly string[];
}>;

function includesId(collection: ReadonlySet<string> | readonly string[], id: string): boolean {
  return "has" in collection ? collection.has(id) : collection.includes(id);
}

/**
 * Appearance gate for the persistent contradiction card:
 * 1. Belongs to the active/reviewable World version.
 * 2. Remains unresolved.
 * 3. References two distinct evidence items accessible to the current user.
 * 4. Has not already been surfaced for this conflict in the current review session.
 */
export function shouldDisplayConflictCard(
  conflict:
    | Readonly<{
        id: string;
        worldVersionId: string;
        status: string;
        evidence: readonly [{ id: string }, { id: string }];
      }>
    | null
    | undefined,
  gate: ConflictDisplayGate,
): boolean {
  if (!conflict || !presentId(conflict.id) || !presentId(conflict.worldVersionId) || !presentId(gate.activeWorldVersionId)) {
    return false;
  }
  if (conflict.worldVersionId !== gate.activeWorldVersionId.trim()) return false;
  if (conflict.status !== "unresolved") return false;

  const [first, second] = conflict.evidence;
  if (!presentId(first.id) || !presentId(second.id) || first.id === second.id) return false;

  if (gate.seenConflictIds && includesId(gate.seenConflictIds, conflict.id)) return false;
  if (
    gate.accessibleEvidenceIds &&
    (!includesId(gate.accessibleEvidenceIds, first.id) || !includesId(gate.accessibleEvidenceIds, second.id))
  ) {
    return false;
  }

  return true;
}
