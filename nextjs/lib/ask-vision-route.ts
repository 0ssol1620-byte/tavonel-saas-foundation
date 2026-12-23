import { ocrCandidate, ocrSchemaUnbound } from "./collection-compile-run";
import { validateCollectionOcrInput } from "./collection-compiler";
import type { ContextPacket } from "./context-packet";
import { trustOf } from "./document-content-trust";
import { groupImmutableDocuments } from "./immutable-keys";
import { getWorkspaceOcrJson, listImmutableWorkspaceObjects } from "./r2-objects";
import { readR2SignerEnv } from "./r2-synthetic-canary";
import { readerInputFromPacket } from "./sota-reader-wiring";

/*
  s56: would the Ask reader need the page image? Default off. MODE=shadow only logs the decision (below);
  MODE=routed hands the same decision to ask-vision-reader.ts, which sends the page images.

  All three must be valid, or nothing is read and nothing is logged:
    TAVONEL_ASK_READER_VISION          "all" or "collections:<id>,<id>"
    TAVONEL_ASK_READER_VISION_MODE     "shadow" or "routed"; anything else is off
    TAVONEL_ASK_READER_VISION_API_KEY  Anthropic key; required by both, shadow never uses it
  and the caller only runs this for a grounded answer the reader was asked for.

  Shadow reads the selected pages' ocr.json and logs one line: {collectionId, mode, reasons, pages}.
  It renders nothing, sends nothing, never reads sanitized.pdf and never changes the response.

  `reasons`: "deny_*" says why a page or the request stays text only; the others say why the image
  would be sent. `pages`: the page numbers that passed every check. An image would be sent only when
  there is at least one page and at least one reason that is not "deny_*".
*/

type Env = Readonly<Record<string, string | undefined>>;

export const VISION_ENV = Object.freeze({
  enable: "TAVONEL_ASK_READER_VISION",
  mode: "TAVONEL_ASK_READER_VISION_MODE",
  apiKey: "TAVONEL_ASK_READER_VISION_API_KEY",
});
export const VISION_SHADOW_LOG = "ask_reader_vision_shadow";
export const VISION_MAX_PAGES = 2;
export const VISION_SHADOW_TIMEOUT_MS = 5_000; // the response waits for the shadow no longer than this

// The experiment's detector.py expressions, unchanged.
const PLACEHOLDER = /!\[img-\d+/;
const BOX = /[\u2610\u2611\u2612\u25a1\u25a0\u2713\u2714\u2717]|\[[ xX]\]|\\(?:square|boxtimes|checkmark|Box)/;
const VISUAL_Q = /check ?box|checked|check mark|selected|selection|circled|crossed|handwritten|initials|signature|stamp|diagram|flowchart|figure|chart|graph\b|\bmap\b|shaded|legend|drawing|photo/i;
// Not from the experiment: the English expression cannot judge such a question, so it would be sent.
const NON_LATIN_LETTER = /(?!\p{Script=Latin})\p{L}/u;

function visionModeEnabled(env: Env, collectionId: string, mode: "shadow" | "routed"): boolean {
  if (env[VISION_ENV.mode]?.trim() !== mode || !env[VISION_ENV.apiKey]?.trim()) return false;
  const flag = env[VISION_ENV.enable]?.trim() ?? "";
  return flag === "all" || (flag.startsWith("collections:")
    && flag.slice("collections:".length).split(",").map((id) => id.trim()).includes(collectionId));
}

export function visionShadowEnabled(env: Env, collectionId: string): boolean {
  return visionModeEnabled(env, collectionId, "shadow");
}

export function visionRoutedEnabled(env: Env, collectionId: string): boolean {
  return visionModeEnabled(env, collectionId, "routed");
}

/** Why the image would be sent. Empty means text only. `pageText` is the whole text of the selected pages. */
export function visionSignals(question: string, pageText: string): string[] {
  return [
    ...(PLACEHOLDER.test(pageText) ? ["ocr_image"] : []),
    ...(BOX.test(pageText) ? ["checkbox_glyph"] : []),
    ...(VISUAL_Q.test(question) ? ["visual_question"] : []),
    ...(NON_LATIN_LETTER.test(question) ? ["non_latin_question"] : []),
  ];
}

export type VisionPage = { sourceVersionId: string; pageNumber1: number };

/** The first two distinct pages of the citable evidence, best rerank score first; unscored items last. */
export function selectVisionPages(items: ContextPacket["items"]): VisionPage[] {
  const score = (item: ContextPacket["items"][number]) => item.retrieval.rerankerScore ?? -Number.MAX_VALUE;
  const pages = new Map<string, VisionPage>();
  for (const item of [...items].sort((left, right) => score(right) - score(left))) {
    const { sourceVersionId, pageNumber1, evidenceIds } = item;
    if (evidenceIds.length === 0 || !sourceVersionId || pageNumber1 === null || pageNumber1 < 1) continue;
    pages.set(`${sourceVersionId}\n${pageNumber1}`, { sourceVersionId, pageNumber1 });
    if (pages.size === VISION_MAX_PAGES) break;
  }
  return [...pages.values()];
}

/**
 * Every region of each page, not only the retrieved ones, or null where it cannot be read and bound.
 * `documentIds` are the sources the route has already authorized (and projected) for this viewer.
 */
async function loadPageTexts(
  workspaceKey: string, documentIds: readonly string[], pages: readonly VisionPage[],
): Promise<({ text: string; sanitizedKey: string } | null)[]> {
  const unreadable = pages.map(() => null);
  const signer = readR2SignerEnv();
  if (!signer) return unreadable;
  const listed = await listImmutableWorkspaceObjects(signer, workspaceKey);
  if (!listed.ok) return unreadable;
  const admitted = new Set(documentIds);
  const documents = groupImmutableDocuments(workspaceKey, listed.objects)
    .filter((document) => admitted.has(document.documentId) && document.sanitizedKey && document.ocrJsonKey);
  const read = new Map<string, Promise<{ pageNumber1: number; text: string }[] | null>>();
  const regionsOf = async (versionKey: string) => {
    const document = documents.find((item) => item.versionKey === versionKey);
    if (!document) return null;
    const fetched = await getWorkspaceOcrJson(signer, workspaceKey, document.ocrJsonKey!);
    if (!fetched.ok || !fetched.json || typeof fetched.json !== "object") return null;
    const body = fetched.json as Record<string, unknown>;
    if (ocrSchemaUnbound(body)) return null;
    // The compile's own binding check: digest, page range and region shape.
    return validateCollectionOcrInput(ocrCandidate(document, body))?.regions ?? null;
  };
  return Promise.all(pages.map(async ({ sourceVersionId, pageNumber1 }) => {
    if (!read.has(sourceVersionId)) read.set(sourceVersionId, regionsOf(sourceVersionId));
    const onPage = (await read.get(sourceVersionId)!)?.filter((region) => region.pageNumber1 === pageNumber1) ?? [];
    if (!onPage.length) return null;
    // Same documentId/versionKey directory as the ocr.json whose digest was just bound.
    const { sanitizedKey } = documents.find((item) => item.versionKey === sourceVersionId)!;
    return { text: onPage.map((region) => region.text).join("\n"), sanitizedKey: sanitizedKey! };
  }));
}

export type VisionDecisionInput = {
  collectionId: string;
  workspaceKey: string;
  documentIds: readonly string[];
  question: string;
  packet: ContextPacket;
};

export type VisionDecision = {
  reasons: string[];
  pages: number[];
  /** The pages that passed every check, with the object to render; same order as `pages`. */
  targets: (VisionPage & { sanitizedKey: string })[];
};

export async function decideVisionPages(input: VisionDecisionInput): Promise<VisionDecision> {
  // A page image would show what the World Gate or the instruction filter kept out of the text.
  const denied = [
    ...(input.packet.heldConflicts.length > 0 ? ["deny_held_conflicts"] : []),
    ...(readerInputFromPacket(input.packet).withheld > 0 ? ["deny_withheld"] : []),
  ];
  if (denied.length) return { reasons: denied, pages: [], targets: [] };
  const selected = selectVisionPages(input.packet.items);
  if (!selected.length) return { reasons: ["deny_no_page"], pages: [], targets: [] };
  const texts = await loadPageTexts(input.workspaceKey, input.documentIds, selected);
  const reasons = new Set<string>();
  const pages: number[] = [];
  const targets: VisionDecision["targets"] = [];
  const eligible: string[] = [];
  selected.forEach((page, index) => {
    const loaded = texts[index] ?? null;
    if (loaded === null) reasons.add("deny_page_unavailable");
    else if (trustOf(loaded.text).instructionLike) reasons.add("deny_page_instruction_like");
    else {
      pages.push(page.pageNumber1);
      targets.push({ ...page, sanitizedKey: loaded.sanitizedKey });
      eligible.push(loaded.text);
    }
  });
  if (pages.length) for (const signal of visionSignals(input.question, eligible.join("\n"))) reasons.add(signal);
  return { reasons: [...reasons], pages, targets };
}

/** Never throws, returns nothing: the shadow cannot reach the response. */
export async function recordAskVisionShadow(input: VisionDecisionInput, env: Env = process.env): Promise<void> {
  if (!visionShadowEnabled(env, input.collectionId)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const decision = await Promise.race([
      decideVisionPages(input),
      new Promise<{ reasons: string[]; pages: number[] }>((resolve) => {
        timer = setTimeout(resolve, VISION_SHADOW_TIMEOUT_MS, { reasons: ["deny_timeout"], pages: [] });
      }),
    ]).catch(() => ({ reasons: ["deny_shadow_failed"], pages: [] }));
    console.info(VISION_SHADOW_LOG, JSON.stringify({
      collectionId: input.collectionId, mode: "shadow", reasons: decision.reasons, pages: decision.pages,
    }));
  } catch { /* telemetry never changes an answer */ } finally {
    clearTimeout(timer);
  }
}
