import { describe, expect, it } from "vitest";
import { CAPABILITY_MANIFEST, DECLARED_INPUT_MANIFEST, type CapabilityManifest } from "../../../shared/capabilityManifest";
import {
  CLOUD_NOT_AVAILABLE_NOTE,
  LOCAL_ENGINE_CAPABILITY,
  OCR_READER_ID,
  cloudNotAvailableYet,
  defaultRoute,
  routeIsOpen,
  routeTable,
  routesForMime,
} from "./route-table";

const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const ODT = "application/vnd.oasis.opendocument.text";
const PNG = "image/png";
const installed = { installed: true };

const brief = (rows = routeTable()) =>
  Object.fromEntries(rows.map((r) => [r.mime, `${r.cloud_native}|${r.cloud_ocr}|${r.local_native}`]));

describe("route table pinned to the capability manifest", () => {
  // This is the test that fails when the manifest changes: the live accepted set and every row it yields are written out.
  it("pins the live accepted types (17 extensions) so a manifest change is a visible edit here", () => {
    const accepted = CAPABILITY_MANIFEST.entries.filter((e) => e.status !== "UNSUPPORTED");
    expect(accepted.map((e) => e.mime).sort()).toEqual([
      "application/json",
      "application/pdf",
      "application/vnd.oasis.opendocument.presentation",
      "application/vnd.oasis.opendocument.spreadsheet",
      "application/vnd.oasis.opendocument.text",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "image/gif",
      "image/jpeg",
      "image/png",
      "image/tiff",
      "text/csv",
      "text/markdown",
      "text/plain",
    ]);
    expect(accepted.flatMap((e) => e.extensions)).toHaveLength(17);
    // Every accepted row is read by OCR except the four native text rows, which are never OCRed.
    const withoutOcr = accepted.filter((e) => !(e.readerPlan as readonly string[]).includes(OCR_READER_ID));
    expect(withoutOcr.map((e) => [e.mime, ...e.readerPlan])).toEqual(
      ["text/markdown", "text/plain", "text/csv", "application/json"].map((mime) => [mime, "cdr_text_sanitizer_v1"]),
    );
  });

  it("derives exactly these rows today (engine not installed)", () => {
    expect(brief()).toEqual({
      "application/pdf": "available|available|engine_not_installed",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "available|not_applicable|engine_not_installed",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "available|not_applicable|engine_not_installed",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation": "available|not_applicable|engine_not_installed",
      "application/vnd.oasis.opendocument.text": "available|not_applicable|not_available_yet",
      "application/vnd.oasis.opendocument.spreadsheet": "available|not_applicable|not_available_yet",
      "application/vnd.oasis.opendocument.presentation": "available|not_applicable|not_available_yet",
      "image/jpeg": "not_applicable|available|not_available_yet",
      "image/png": "not_applicable|available|not_available_yet",
      "image/tiff": "not_applicable|available|not_available_yet",
      "image/gif": "not_applicable|available|not_available_yet",
      "application/zip": "not_available_yet|not_applicable|not_available_yet",
      "text/plain": "available|not_applicable|engine_not_installed",
      "text/csv": "available|not_applicable|engine_not_installed",
      "text/html": "not_available_yet|not_applicable|engine_not_installed",
      "text/markdown": "available|not_applicable|engine_not_installed",
      "text/x-markdown": "available|not_applicable|not_available_yet",
      "application/json": "available|not_applicable|not_available_yet",
    });
  });

  it("opens the local route only when the Bridge says the engine is installed", () => {
    expect(brief(routeTable(undefined, undefined, installed))["text/csv"]).toBe("available|not_applicable|available");
  });

  it("follows a changed manifest rather than a cached copy (an entry that stops being accepted loses its cloud route)", () => {
    const withdrawn: CapabilityManifest = {
      ...CAPABILITY_MANIFEST,
      entries: CAPABILITY_MANIFEST.entries.map((e) => (e.mime === PDF ? { ...e, status: "UNSUPPORTED" as const, readerPlan: [] } : e)),
    };
    expect(brief(routeTable(withdrawn, DECLARED_INPUT_MANIFEST))[PDF]).toBe("not_available_yet|not_available_yet|engine_not_installed");
  });

  it("gives the local engine record no text recognition", () => {
    expect(LOCAL_ENGINE_CAPABILITY.ocr).toBe("none");
  });
});

describe("no capability evidence means needs_decision", () => {
  it("does not read a name: an unknown mime is unknown whatever its file looks like", () => {
    expect(routesForMime("application/octet-stream")).toBeNull();
    expect(defaultRoute({ mime: "application/octet-stream", textLayer: "present" }, "cloud_allowed")).toEqual({ route: "needs_decision", skipReason: null });
    expect(routeIsOpen("application/octet-stream", "cloud_native")).toBe(false);
  });

  it("does not guess the text layer of a PDF", () => {
    expect(defaultRoute({ mime: PDF, textLayer: "unknown" }, "cloud_allowed")).toEqual({ route: "needs_decision", skipReason: null });
  });
});

describe("default route per item", () => {
  it("sends native text to cloud_native and scans and images to cloud_ocr when cloud is allowed", () => {
    expect(defaultRoute({ mime: DOCX, textLayer: "present" }, "cloud_allowed").route).toBe("cloud_native");
    expect(defaultRoute({ mime: ODT, textLayer: "present" }, "cloud_allowed").route).toBe("cloud_native");
    expect(defaultRoute({ mime: PDF, textLayer: "present" }, "cloud_allowed").route).toBe("cloud_native");
    expect(defaultRoute({ mime: PDF, textLayer: "absent" }, "cloud_allowed").route).toBe("cloud_ocr");
    expect(defaultRoute({ mime: PNG, textLayer: "absent" }, "cloud_allowed").route).toBe("cloud_ocr");
  });

  it("md, txt, csv and json take the cloud native route without OCR", () => {
    for (const mime of ["text/markdown", "text/x-markdown", "text/plain", "text/csv", "application/json"]) {
      expect(defaultRoute({ mime, textLayer: "present" }, "cloud_allowed").route).toBe("cloud_native");
      expect(routeIsOpen(mime, "cloud_ocr")).toBe(false);
      expect(cloudNotAvailableYet(routesForMime(mime)!)).toBe(false);
    }
  });

  it("html has no cloud route yet and offers the local one; without the engine the person decides", () => {
    for (const mime of ["text/html"]) {
      expect(defaultRoute({ mime, textLayer: "present" }, "cloud_allowed", installed).route).toBe("local_native");
      expect(defaultRoute({ mime, textLayer: "present" }, "cloud_allowed").route).toBe("needs_decision");
      expect(cloudNotAvailableYet(routesForMime(mime)!)).toBe(true);
    }
    expect(CLOUD_NOT_AVAILABLE_NOTE).toBe("Cloud route not available yet for this type.");
    expect(cloudNotAvailableYet(routesForMime(PDF)!)).toBe(false);
  });

  it("local_only lists a scan as skipped with the reason and keeps native files local", () => {
    expect(defaultRoute({ mime: PNG, textLayer: "absent" }, "local_only", installed)).toEqual({ route: "skipped", skipReason: "needs_text_recognition_on_this_computer" });
    expect(defaultRoute({ mime: PDF, textLayer: "absent" }, "local_only", installed)).toEqual({ route: "skipped", skipReason: "needs_text_recognition_on_this_computer" });
    expect(defaultRoute({ mime: DOCX, textLayer: "present" }, "local_only", installed).route).toBe("local_native");
    // A type the local engine does not read is listed, not dropped, and the cloud route stays a choice.
    expect(defaultRoute({ mime: ODT, textLayer: "present" }, "local_only", installed)).toEqual({ route: "skipped", skipReason: "cloud_route_not_chosen" });
  });

  it("a type no route reads is skipped as not accepted, and a blocked item stays blocked", () => {
    expect(defaultRoute({ mime: "application/zip", textLayer: "present" }, "cloud_allowed")).toEqual({ route: "skipped", skipReason: "type_not_accepted" });
    expect(defaultRoute({ mime: DOCX, textLayer: "present", blocked: "encrypted" }, "cloud_allowed")).toEqual({ route: "skipped", skipReason: "encrypted" });
  });

  it("answers whether a route is open for the approval check", () => {
    expect(routeIsOpen(DOCX, "cloud_native")).toBe(true);
    expect(routeIsOpen(DOCX, "cloud_ocr")).toBe(false);
    expect(routeIsOpen("text/csv", "cloud_native")).toBe(true);
    expect(routeIsOpen("text/html", "cloud_native")).toBe(false);
    expect(routeIsOpen("text/csv", "local_native", installed)).toBe(true);
    expect(routeIsOpen("text/csv", "local_native")).toBe(false);
  });
});
