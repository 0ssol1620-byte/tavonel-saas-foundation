import { describe, expect, it, vi } from "vitest";

/*
  The picker, the type read from a name, the planners and the Connect route table with the native text
  gate mocked on. It is off in the product; the byte check itself is in magic-bytes.test.ts.
*/
vi.mock("../../shared/nativeTextInputs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/nativeTextInputs")>()),
  NATIVE_TEXT_INPUTS_LIVE: true,
}));

import { routeIsOpen, routesForMime } from "./connect/route-table";
import { buildIntakeInventory, resolveUploadMime } from "./intake/inventory";
import { planIntake } from "./intake/split-plan";
import { verifySourceSignature } from "./magic-bytes";
import { uploadAcceptList, uploadDeclaredType } from "./qualified-input";
import { refusalOf } from "./source-fit";
import { prepareWorkspaceSelection } from "./workspace-intake";

const NAMES = [["notes.md", "text/markdown"], ["notes.txt", "text/plain"], ["ledger.csv", "text/csv"], ["data.json", "application/json"]] as const;
const OVER = 5 * 1024 * 1024 + 1;

describe("native text with the gate on", () => {
  it("passes the confirmation byte check by default", () => {
    expect(verifySourceSignature("text/markdown", new TextEncoder().encode("# title\n"))).toEqual({ ok: true, family: "text" });
  });

  it("is offered by the file picker, once each", () => {
    for (const extension of [".md", ".txt", ".csv", ".json"]) {
      expect(uploadAcceptList.filter((entry) => entry === extension), extension).toEqual([extension]);
    }
  });

  it("is typed from its name when the browser says nothing, or names a spreadsheet for .csv", () => {
    for (const [name, mime] of NAMES) {
      expect(resolveUploadMime(name, ""), name).toBe(mime);
      expect(uploadDeclaredType(name, ""), name).toBe(mime);
    }
    expect(resolveUploadMime("ledger.csv", "application/vnd.ms-excel")).toBe("text/csv");
    expect(uploadDeclaredType("ledger.csv", "application/vnd.ms-excel")).toBe("text/csv");
    expect(uploadDeclaredType("notes.md", "text/x-markdown")).toBe("text/x-markdown");
    expect(uploadDeclaredType("scan.pdf", "")).toBe("application/pdf");
    expect(resolveUploadMime("run.exe.md", "")).toBeNull();
  });

  it("keeps a picked .md with no type in the selection", async () => {
    const selection = await prepareWorkspaceSelection(NAMES.map(([name]) => new File(["{}"], name)));
    expect(selection.unsupported).toEqual([]);
    expect(selection.files.map((entry) => entry.file.type)).toEqual(NAMES.map(([, mime]) => mime));
  });

  it("is planned as fitting up to 5 MiB and refused above it with that ceiling", () => {
    for (const [name, mime] of NAMES) {
      expect(planIntake([{ id: name, name, mime, bytes: 100 }]).files[0]!.kind, name).toBe("fits");
    }
    expect(planIntake([{ id: "a", name: "big.md", mime: "text/markdown", bytes: OVER }]).files[0])
      .toMatchObject({ kind: "too_large", code: "SOURCE_TOO_LARGE" });
    const row = buildIntakeInventory([{ id: "a", name: "big.md", mime: "text/markdown", bytes: OVER }]).rows[0]!;
    expect(row.sentence).toContain("5 MiB");
    expect(refusalOf({ id: "a", name: "big.md", mime: "", bytes: OVER })).toBe("size");
  });

  it("has an open cloud route without text recognition in Connect", () => {
    for (const mime of ["text/markdown", "text/x-markdown", "text/plain", "text/csv", "application/json"]) {
      expect(routeIsOpen(mime, "cloud_native"), mime).toBe(true);
      expect(routesForMime(mime)!.cloud_ocr, mime).toBe("not_applicable");
    }
    expect(routesForMime("application/json")!.extensions).toEqual(["json"]);
  });
});
