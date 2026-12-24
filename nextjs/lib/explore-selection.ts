import type { VisualLayout, VisualWorldModel } from "./visual-world-model";

/*
  The shared selection contract for the Explore stage (audit X-01..X-05).

  Globe, Graph and Table are three readings of one composition, so they read one selection:
  which view is showing, which object is selected, and which source region is open. This module
  holds the pure half of that contract -- query parsing, URL writing and the one preview id the
  canvas and the spotlight agree on -- so the client store, the stage and the unit tests share a
  single definition rather than three similar ones.
*/

export const EXPLORE_VIEWS = ["globe", "graph", "table"] as const;
export type ExploreView = (typeof EXPLORE_VIEWS)[number];
export const DEFAULT_EXPLORE_VIEW: ExploreView = "globe";

/** `?view=globe|graph|table`, defaulting to Globe for anything absent or unknown. */
export function exploreViewFromQuery(value: string | string[] | null | undefined): ExploreView {
  const requested = Array.isArray(value) ? value[0] : value;
  return requested !== undefined && requested !== null && (EXPLORE_VIEWS as readonly string[]).includes(requested)
    ? (requested as ExploreView)
    : DEFAULT_EXPLORE_VIEW;
}

/**
 * `?object=<id>`, checked against the nodes the page actually shipped. A stale or invented id
 * resolves to nothing rather than addressing an object that does not exist.
 */
export function objectIdFromQuery(
  value: string | string[] | null | undefined,
  nodes: ReadonlyArray<{ id: string }>,
): string | null {
  const requested = Array.isArray(value) ? value[0] : value;
  if (requested === undefined || requested === null || requested === "") return null;
  return nodes.some((node) => node.id === requested) ? requested : null;
}

/**
 * The object the composition previews before the reader selects one.
 *
 * The spotlight and the canvas's roving tab target both read this id, so the card a reader sees
 * on arrival and the node Tab lands on are the same object. It prefers a non-Document object
 * (a compiled field) over the filings, matching the order the World act has always previewed in.
 */
export function previewObjectId(model: VisualWorldModel, layout: VisualLayout): string | null {
  const nodeById = new Map(model.nodes.map((node) => [node.id, node] as const));
  const drawn = layout.placements
    .map((placement) => nodeById.get(placement.id))
    .filter((node): node is VisualWorldModel["nodes"][number] => Boolean(node));
  const rank = (kind: string) => (kind === "Document" ? 1 : 0);
  const fields = [...drawn].sort((left, right) => rank(left.kind) - rank(right.kind));
  return fields[0]?.id ?? drawn[0]?.id ?? layout.placements[0]?.id ?? null;
}

/**
 * /explore is prerendered, so its HTML is always the entry act (first sample question and all)
 * and the query is only read after hydration. This runs while the HTML is parsed and marks a
 * deep-linked load, so the stylesheet can hold the entry act back until the stage has read the
 * URL. The stage removes the mark.
 */
export const DEEP_LINK_PENDING_ATTRIBUTE = "data-explore-deep-link";
export const DEEP_LINK_GUARD_SCRIPT = `(function(){var q=new URLSearchParams(window.location.search);if(q.has("evidence")||q.has("object")||/^(world|evidence|change)$/.test(q.get("act")||""))document.documentElement.setAttribute("${DEEP_LINK_PENDING_ATTRIBUTE}","")})()`;

export type ExploreSelectionUrlPatch = {
  objectId?: string | null;
  evidenceId?: string | null;
  view?: ExploreView;
};

/**
 * Write the selection into a URL's query string.
 *
 * Only the keys named in the patch are touched: an omitted key is left exactly as the link
 * carried it (e.g. `question=`), and the default Globe view is omitted so ordinary links stay
 * short. `evidence` and `object` can both be present; on restore the region wins (see the stage).
 */
export function applySelectionToUrl(url: URL, patch: ExploreSelectionUrlPatch): URL {
  if ("objectId" in patch) {
    if (patch.objectId) url.searchParams.set("object", patch.objectId);
    else url.searchParams.delete("object");
  }
  if ("evidenceId" in patch) {
    if (patch.evidenceId) url.searchParams.set("evidence", patch.evidenceId);
    else url.searchParams.delete("evidence");
  }
  if ("view" in patch) {
    if (patch.view && patch.view !== DEFAULT_EXPLORE_VIEW) url.searchParams.set("view", patch.view);
    else url.searchParams.delete("view");
  }
  return url;
}
