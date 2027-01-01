/*
  WO-CN-04 — which routes exist for which file type, derived from the capability manifest and the local engine's own
  capability record. Pure and import-light: it reads `shared/capabilityManifest.ts` and nothing else, so a client panel and
  the Bridge-side quote can share it.

  Rules (DESIGN 9.1):
  - A route exists only where the manifest (cloud) or the local engine record (local) says so. A type neither knows is
    `needs_decision`, never a guess from its name or extension.
  - Routing is a decision per document. No route is the lesser one: a file that needs text recognition goes to the TAVONEL
    cloud route, and the table says what each route does, not which is better.
  - Nothing here prices anything. Pages, credits and USD come from `plan-quote.ts`, which uses the existing quote functions.

  `RouteKind`, `SkipReason` and `RoutePolicy` are the WO-CN-00 contract types (lib/connect/contracts.ts).
*/
import {
  CAPABILITY_MANIFEST,
  DECLARED_INPUT_MANIFEST,
  isAcceptedAtUpload,
  type CapabilityManifest,
} from "../../../shared/capabilityManifest";
import { NATIVE_TEXT_INPUTS_LIVE, nativeTextExtension, nativeTextIntakeFormats, textSourceInputs } from "../../../shared/nativeTextInputs";
import type { RouteKind, RoutePolicy, SkipReason } from "./contracts";

/** The reader the manifest names for text recognition on scans and images. A rename fails the route-table test. */
export const OCR_READER_ID = "foundation_ocr_gpu_v1";

/** What the customer's local routes read today, from DESIGN 9.3 (`local-v0`). Text recognition on this computer: none. */
export const LOCAL_ENGINE_CAPABILITY = {
  mode: "local-v0",
  source: "DESIGN 9.3; the engine ships with WO-CN-13 and the Bridge reports whether it is installed",
  ocr: "none",
  nativeTextMimes: [
    "application/pdf", // text layer only; a scan needs text recognition
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "text/html",
    "text/plain",
    "text/csv",
    "text/markdown",
  ],
} as const;

export type RouteAvailability = "available" | "not_available_yet" | "not_applicable" | "engine_not_installed";

export type TypeRoutes = {
  readonly mime: string;
  readonly extensions: readonly string[];
  /** Whether a scan, an image or an image-only page of this type can need text recognition. */
  readonly textRecognitionCandidate: boolean;
  readonly imageOnly: boolean;
  readonly cloud_native: RouteAvailability;
  readonly cloud_ocr: RouteAvailability;
  readonly local_native: RouteAvailability;
};

/** Shown for a type whose cloud route is not open yet; the local route is offered beside it. */
export const CLOUD_NOT_AVAILABLE_NOTE = "Cloud route not available yet for this type.";

type LocalEngine = { readonly installed: boolean };

/** Every type either side knows. Rows are derived on each call: no cache, so a changed manifest cannot be missed. */
export function routeTable(
  live: CapabilityManifest = CAPABILITY_MANIFEST,
  declared: CapabilityManifest = DECLARED_INPUT_MANIFEST,
  local: LocalEngine = { installed: false },
): readonly TypeRoutes[] {
  // With the native text gate on, intake takes these types and the cloud reads them without OCR.
  const nativeMimes: readonly string[] = NATIVE_TEXT_INPUTS_LIVE
    ? nativeTextIntakeFormats.flatMap((format) => textSourceInputs[format].mimeTypes)
    : [];
  const mimes = new Set<string>([...declared.entries.map((e) => e.mime), ...LOCAL_ENGINE_CAPABILITY.nativeTextMimes, ...nativeMimes]);
  const localMimes = new Set<string>(LOCAL_ENGINE_CAPABILITY.nativeTextMimes);
  return [...mimes].map((mime) => {
    const known = declared.entries.find((e) => e.mime === mime) ?? live.entries.find((e) => e.mime === mime);
    const liveEntry = live.entries.find((e) => e.mime === mime);
    const imageOnly = known?.sourceFamily === "image";
    const candidate = imageOnly || mime === "application/pdf";
    const nativeText = nativeMimes.includes(mime);
    const accepted = nativeText || (!!liveEntry && isAcceptedAtUpload(liveEntry.status) && liveEntry.readerPlan.length > 0);
    const reads = !nativeText && accepted && !!liveEntry && liveEntry.readerPlan.includes(OCR_READER_ID);
    return {
      mime,
      extensions: known?.extensions
        ?? (nativeText ? [nativeTextExtension(mime)!.slice(1)] : mime === "text/markdown" ? ["md"] : []),
      textRecognitionCandidate: candidate,
      imageOnly,
      cloud_native: !accepted ? "not_available_yet" : imageOnly ? "not_applicable" : "available",
      cloud_ocr: !candidate ? "not_applicable" : reads ? "available" : "not_available_yet",
      local_native: localMimes.has(mime) ? (local.installed ? "available" : "engine_not_installed") : "not_available_yet",
    } satisfies TypeRoutes;
  });
}

/** `null` means no capability evidence at all: the caller must treat the item as `needs_decision`. */
export function routesForMime(mime: string, local: LocalEngine = { installed: false }): TypeRoutes | null {
  return routeTable(CAPABILITY_MANIFEST, DECLARED_INPUT_MANIFEST, local).find((row) => row.mime === mime.toLowerCase()) ?? null;
}

export type RouteItem = {
  readonly mime: string;
  /** From local classification. `unknown` for a PDF is not guessed. */
  readonly textLayer: "present" | "absent" | "unknown";
  /** A default-deny or policy reason decided by classification, which always wins. */
  readonly blocked?: SkipReason;
};

export type RouteDecision = { readonly route: RouteKind | "needs_decision"; readonly skipReason: SkipReason | null };

const go = (route: RouteDecision["route"], skipReason: SkipReason | null = null): RouteDecision => ({ route, skipReason });

/** The default route for one item. A person's override is applied by the caller and re-checked against `routesForMime`. */
export function defaultRoute(item: RouteItem, policy: RoutePolicy, local: LocalEngine = { installed: false }): RouteDecision {
  if (item.blocked) return go("skipped", item.blocked);
  const row = routesForMime(item.mime, local);
  if (!row) return go("needs_decision");
  if (row.textRecognitionCandidate && !row.imageOnly && item.textLayer === "unknown") return go("needs_decision");
  const needsRecognition = row.textRecognitionCandidate && (row.imageOnly || item.textLayer === "absent");
  const cloud: "cloud_native" | "cloud_ocr" = needsRecognition ? "cloud_ocr" : "cloud_native";
  if (policy === "cloud_allowed" && row[cloud] === "available") return go(cloud);
  // Local needs a reader for the whole file; the local engine has no text recognition.
  if (!needsRecognition && row.local_native !== "not_available_yet") {
    return row.local_native === "available" ? go("local_native") : go("needs_decision");
  }
  if (policy === "local_only" && row[cloud] === "available") {
    return go("skipped", needsRecognition ? "needs_text_recognition_on_this_computer" : "cloud_route_not_chosen");
  }
  return go("skipped", "type_not_accepted");
}

/** True when this type has a local route but no cloud route open yet (md, txt, csv today): the plan says so and offers local. */
export function cloudNotAvailableYet(row: TypeRoutes): boolean {
  return row.cloud_native !== "available" && row.cloud_ocr !== "available" && row.local_native !== "not_available_yet";
}

/** Whether a given route is open for a type right now. Used by the quote and by the approval check. */
export function routeIsOpen(mime: string, route: RouteKind, local: LocalEngine = { installed: false }): boolean {
  const row = routesForMime(mime, local);
  if (!row) return false;
  if (route === "skipped") return true;
  return row[route] === "available";
}
