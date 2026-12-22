import type { ExploreAnswerView } from "./explore-story";
import type { VisualEvidence, VisualNode } from "./visual-world-model";

/*
  Front matter is never a passage about an object: a table of contents, a meeting notice, a cover.
  A compiler that binds an Entity to every region of the filing it was read from has bound it to
  these too, so they must not be offered as the text that supports it.
*/
const FRONT_MATTER =
  /^(?:table of contents|notice of (?:the )?(?:annual|special) (?:general )?meeting|annual (?:general )?meeting of (?:share|stock)holders|proxy statement|united states securities|form 10-[kq])\b/i;

export function isFrontMatterExcerpt(excerpt: string): boolean {
  return FRONT_MATTER.test(excerpt.trim().replace(/\s+/g, " "));
}

/** Presentation selection only: never rewrite an answer, source excerpt or locator. */
export function chooseExploreEntryProof(
  evidence: readonly VisualEvidence[],
  answers: readonly ExploreAnswerView[],
): VisualEvidence | null {
  const cited = new Set(answers.flatMap((answer) => answer.regions.map((region) => region.evidenceId)));
  const candidates = evidence.filter((region) =>
    region.page > 2 && region.excerpt.trim().length >= 100 &&
    region.excerpt.trim().length <= 1_600 &&
    !/[●•]/.test(region.excerpt) &&
    !isFrontMatterExcerpt(region.excerpt),
  );
  // The opening is a declared presentation choice: the annual filing's own
  // Company Background is easier to inspect than a cover or interleaved table.
  // Prefer an already-bound prepared-question citation next, then source text.
  // This ranking is not a confidence, correctness or model-quality score.
  const preferred = candidates.find((region) => region.form === "10-K" && /\bCompany Background\b/.test(region.excerpt))
    ?? candidates.find((region) => cited.has(region.id)) ?? candidates[0];
  return preferred ?? null;
}

export function excerptPreview(text: string, limit = 360): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const prefix = text.slice(0, limit);
  const space = prefix.lastIndexOf(" ");
  return { text: prefix.slice(0, space > limit / 2 ? space : limit), truncated: true };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Does this region itself state the object? Documents and Evidence (source) nodes ARE their
 * regions, so their regions are direct. A Claim, Entity or Topic is supported only by a passage
 * that contains its own label (whole word, case-insensitive) and is not front matter. Anything
 * else is linked to the object only through the document it was read from.
 */
export function regionSupportsObject(
  node: Pick<VisualNode, "label" | "kind">,
  region: Pick<VisualEvidence, "excerpt">,
): boolean {
  if (node.kind === "Document" || node.kind === "Evidence") return true;
  const label = node.label.replace(/\s+/g, " ").trim();
  if (!label || isFrontMatterExcerpt(region.excerpt)) return false;
  const text = region.excerpt.replace(/\s+/g, " ");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(label)}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

export type ObjectEvidence = {
  region: VisualEvidence | null;
  /** `direct`: the passage names the object. `document`: only the filing it came from is linked. */
  support: "direct" | "document";
};

/**
 * The one region an object opens on, shared by the World preview, the Open-evidence action and
 * deep-link restoration so they can never name different pages. Prefers a passage that states the
 * object; otherwise falls back to the entry-proof choice and says it is only a document-level link.
 */
export function chooseObjectEvidence(
  node: Pick<VisualNode, "label" | "kind" | "evidenceRefs">,
  evidence: readonly VisualEvidence[],
): ObjectEvidence {
  const byId = new Map(evidence.map((item) => [item.id, item] as const));
  const regions = node.evidenceRefs.map((id) => byId.get(id)).filter((item): item is VisualEvidence => Boolean(item));
  const direct = regions.filter((item) => regionSupportsObject(node, item));
  if (direct.length > 0) return { region: chooseExploreEntryProof(direct, []) ?? direct[0], support: "direct" };
  return { region: chooseExploreEntryProof(regions, []) ?? regions[0] ?? null, support: "document" };
}

/** The region id an object opens on; the compiler's first ref only if the model shipped no region. */
export function defaultRegionId(
  node: Pick<VisualNode, "label" | "kind" | "evidenceRefs">,
  evidence: readonly VisualEvidence[],
): string | null {
  return chooseObjectEvidence(node, evidence).region?.id ?? node.evidenceRefs[0] ?? null;
}

/**
 * Who owns a restored `?evidence=` region. The `?object=` the link names wins when it holds that
 * region; otherwise a Claim holding it, else any holder (many objects hold the same region).
 */
export function resolveEvidenceOwner<N extends Pick<VisualNode, "id" | "kind" | "evidenceRefs">>(
  nodes: readonly N[],
  regionId: string,
  preferredObjectId: string | null,
): N | undefined {
  const preferred = preferredObjectId ? nodes.find((node) => node.id === preferredObjectId) : undefined;
  if (preferred?.evidenceRefs.includes(regionId)) return preferred;
  return nodes.find((node) => node.kind === "Claim" && node.evidenceRefs.includes(regionId))
    ?? nodes.find((node) => node.evidenceRefs.includes(regionId));
}
