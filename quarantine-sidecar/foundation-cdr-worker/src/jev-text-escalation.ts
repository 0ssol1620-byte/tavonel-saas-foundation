/**
 * Jev classification and escalation for native-text pages on the Mistral path. Off unless
 * TAVONEL_JEV_TEXT_ESCALATION is "1".
 *
 * The sanitized PDF is image-only, so Mistral OCRs every page and no reader on this path ever sees
 * native text. The native text of a source exists only in the D2 text-layer shadow
 * (text-layer-shadow.ts). This step joins that receipt with the gate receipts of the Jev leg
 * (ocr.ts dispatchJevShadowLeg, which already runs only behind the control plane's admission and
 * daily cap) and records, per page, which of the two stored texts an escalate-only policy would take:
 * the text layer, or the Mistral OCR already in ocr.json when Jev says SURE "ocr".
 *
 * It selects nothing that is served. ADR-2026-11-02 §3.5 forbids the text layer replacing OCR before
 * a same-document OCR witness agrees above a founder-set threshold, so ocr.json is never read or
 * written here (servedPages 0). `charDice` on each page is that witness measurement. No extra OCR
 * call is made: the escalated text is the champion's own read of the page.
 *
 * Every failure keeps the champion as it is and writes nothing. Never throws.
 */
import { textLayerSiblingKey, type TextLayerShadowReceipt } from "./text-layer-shadow";

export const JEV_TEXT_ESCALATION_FLAG = "TAVONEL_JEV_TEXT_ESCALATION";
export const JEV_TEXT_ESCALATION_SCHEMA = "tavonel.jev_text_escalation.v1";
/** Same bound as the reader's ACTIVE_MAX_ESCALATED_PAGES (workers/foundation-ocr-gpu/app.py). */
export const JEV_ESCALATION_MAX_PAGES = 16;
/** jev_gate.py NATIVE_INSUFFICIENT_MIN_P. Uncalibrated. */
const NATIVE_INSUFFICIENT_MIN_P = 0.5;
/** The D2 receipt holds counts only; 500 pages of it are far under this. */
const MAX_SHADOW_RECEIPT_BYTES = 4 * 1024 * 1024;
const HOLD_VERDICTS = new Set(["V_UNREADABLE", "V_NON_TEXT", "OTHER"]);

export type JevTextEscalationEnv = {
  FOUNDATION_QUARANTINE: {
    get(key: string): Promise<{ size?: number; arrayBuffer(): Promise<ArrayBuffer> } | null>;
    put(key: string, value: Uint8Array, options: {
      httpMetadata: { contentType: string }; customMetadata: { stage: string }; onlyIf: { etagDoesNotMatch: string };
    }): Promise<unknown>;
  };
  TAVONEL_JEV_TEXT_ESCALATION?: string;
};

export type EscalationReason =
  | "NOT_NATIVE_TEXT" | "JEV_NOT_SCORED" | "JEV_UNSURE" | "JEV_HOLD" | "NATIVE_SUFFICIENT"
  | "ESCALATION_PAGE_BOUND" | "ESCALATION_OCR_UNAVAILABLE" | "ESCALATION_OCR_SELECTED";

export type EscalationPage = {
  pageNumber1: number;
  textSource: "textlayer" | "ocr";
  reasonCodes: EscalationReason[];
  verdict: string | null;
  marginState: "SURE" | "UNSURE" | null;
  nativeInsufficientP: number | null;
  nativeChars: number;
  ocrChars: number;
  charDice: number | null;
};

type ShadowPageInput = TextLayerShadowReceipt["pages"][number];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function jevTextEscalationEnabled(env: object): boolean {
  return ((env as JevTextEscalationEnv).TAVONEL_JEV_TEXT_ESCALATION ?? "").trim() === "1";
}

export function jevTextEscalationKey(immutablePdfKey: string): string {
  return textLayerSiblingKey(immutablePdfKey, "text-layer-shadow.json").replace(/text-layer-shadow\.json$/u, "jev-escalation.json");
}

export function jevEscalationLog(outcome: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ log: "jev_text_escalation", outcome, ...fields }));
}

/**
 * The reader's receipts by page, or null. A receipt counts only under this dispatch's reservation:
 * a refused context answers with a null id.
 */
function receiptsByPage(value: unknown, capReservationId: string): Map<number, Record<string, unknown>> | null {
  if (!Array.isArray(value)) return null;
  const pages = new Map<number, Record<string, unknown>>();
  for (const item of value) {
    if (!isRecord(item) || item.capReservationId !== capReservationId || !Number.isSafeInteger(item.pageIndex0)
      || pages.has(item.pageIndex0 as number)) return null;
    pages.set(item.pageIndex0 as number, item);
  }
  return pages;
}

/**
 * The recommendation is derived here from the receipt's raw answers, with the text layer as the
 * champion (jev_gate.recommend_route for a "native" champion). The receipt's own recommendedRoute is
 * for the image-only PDF the reader saw, where every SURE page says "ocr".
 */
export function planTextEscalation(
  shadowPages: readonly ShadowPageInput[], receipts: ReadonlyMap<number, Record<string, unknown>>,
): EscalationPage[] {
  let escalations = 0;
  return shadowPages.map((shadow, index) => {
    const receipt = receipts.get(index);
    const scored = receipt?.state === "SCORED";
    const verdict = scored && typeof receipt.verdict === "string" ? receipt.verdict : null;
    const marginState = scored && (receipt.marginState === "SURE" || receipt.marginState === "UNSURE") ? receipt.marginState : null;
    const answer = scored && isRecord(receipt.answers) ? receipt.answers.native_insufficient : null;
    const nativeInsufficientP = isRecord(answer) && typeof answer.pYes === "number" ? answer.pYes : null;
    const nativeChars = shadow.layerChars ?? 0;
    const native = shadow.path === "textlayer" && nativeChars > 0;
    const page = (textSource: EscalationPage["textSource"], reason: EscalationReason): EscalationPage => ({
      pageNumber1: index + 1, textSource, reasonCodes: [reason], verdict, marginState, nativeInsufficientP,
      nativeChars, ocrChars: shadow.ocrChars, charDice: shadow.charDice,
    });
    if (!native) return page("ocr", "NOT_NATIVE_TEXT");
    if (!verdict || !marginState) return page("textlayer", "JEV_NOT_SCORED");
    if (marginState !== "SURE") return page("textlayer", "JEV_UNSURE");
    if (HOLD_VERDICTS.has(verdict)) return page("textlayer", "JEV_HOLD");
    if (verdict !== "V_TABLE_DENSE" && !(nativeInsufficientP !== null && nativeInsufficientP >= NATIVE_INSUFFICIENT_MIN_P)) {
      return page("textlayer", "NATIVE_SUFFICIENT");
    }
    if (escalations >= JEV_ESCALATION_MAX_PAGES) return page("textlayer", "ESCALATION_PAGE_BOUND");
    escalations += 1;
    // Mistral read nothing on this page: the native text stays.
    if (shadow.ocrChars < 1) return page("textlayer", "ESCALATION_OCR_UNAVAILABLE");
    return page("ocr", "ESCALATION_OCR_SELECTED");
  });
}

export type JevTextEscalationInput = {
  env: object;
  immutablePdfKey: string;
  /** Digest of the sanitized PDF the reader was sent. */
  inputSha256: string;
  capReservationId: string;
  gateReceipts: unknown;
};

/** Writes `jev-escalation.json` create-once beside ocr.json. Returns what happened; never throws. */
export async function runJevTextEscalation(input: JevTextEscalationInput): Promise<"off" | "skipped" | "recorded"> {
  if (!jevTextEscalationEnabled(input.env)) return "off";
  const skip = (reason: string) => { jevEscalationLog("skipped", { reason }); return "skipped" as const; };
  try {
    const bucket = (input.env as JevTextEscalationEnv).FOUNDATION_QUARANTINE;
    const object = await bucket.get(textLayerSiblingKey(input.immutablePdfKey, "text-layer-shadow.json"));
    if (!object) return skip("text_layer_receipt_missing");
    if ((object.size ?? 0) > MAX_SHADOW_RECEIPT_BYTES) return skip("text_layer_receipt_too_large");
    const shadow = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await object.arrayBuffer())) as TextLayerShadowReceipt;
    if (shadow.status !== "compared" || !Array.isArray(shadow.pages) || shadow.pages.length < 1) return skip("text_layer_not_compared");
    const receipts = receiptsByPage(input.gateReceipts, input.capReservationId);
    // One receipt per page of the same document, or none of them is trusted.
    if (!receipts || receipts.size !== shadow.pages.length
      || shadow.pages.some((_page, index) => !receipts.has(index))) return skip("gate_receipts_mismatch");
    const pages = planTextEscalation(shadow.pages, receipts);
    const count = (reason: EscalationReason) => pages.filter((page) => page.reasonCodes.includes(reason)).length;
    const summary = {
      pages: pages.length,
      nativePages: pages.length - count("NOT_NATIVE_TEXT"),
      escalatedPages: count("ESCALATION_OCR_SELECTED"),
      boundedPages: count("ESCALATION_PAGE_BOUND"),
      ocrUnavailablePages: count("ESCALATION_OCR_UNAVAILABLE"),
    };
    await bucket.put(jevTextEscalationKey(input.immutablePdfKey), new TextEncoder().encode(JSON.stringify({
      schemaVersion: JEV_TEXT_ESCALATION_SCHEMA,
      servedPages: 0,
      calibration: "UNCALIBRATED",
      // The reader saw the image-only PDF, so native_insufficient was asked with native_char_count 0.
      classifierSawNativeText: false,
      maxEscalatedPages: JEV_ESCALATION_MAX_PAGES,
      inputSha256: input.inputSha256,
      ocrJsonSha256: shadow.ocrJsonSha256,
      textLayerSha256: shadow.textLayerSha256,
      capReservationId: input.capReservationId,
      summary,
      pages,
    })), {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { stage: "jev-escalation" },
      onlyIf: { etagDoesNotMatch: "*" },
    });
    jevEscalationLog("recorded", summary);
    return "recorded";
  } catch {
    return skip("escalation_failed");
  }
}
