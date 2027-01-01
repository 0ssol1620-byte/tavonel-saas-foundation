import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { PROCESSING_CEILING } from "../../shared/intakeCeiling";
import { qualifiedDocumentInputs } from "../../shared/qualifiedDocumentInputs";
import { MAX_TEXT_UPLOAD_BYTES, MAX_UPLOAD_BYTES, UPLOADABLE_EXTENSIONS } from "../../packages/tavonel-mcp/local-discovery.mjs";

const packaged = (name: string) => fileURLToPath(new URL(`../../packages/tavonel-mcp/${name}`, import.meta.url));
import { MAX_NATIVE_TEXT_SOURCE_BYTES } from "../../shared/nativeTextInputs";

describe("discover_local_sources in the npm package", () => {
  it("counts as uploadable exactly what intake accepts, up to the size intake accepts", () => {
    const accepted = Object.values(qualifiedDocumentInputs).flat().map((extension) => extension.slice(1));
    expect([...UPLOADABLE_EXTENSIONS].sort()).toEqual(accepted.sort());
    expect(MAX_UPLOAD_BYTES).toBe(PROCESSING_CEILING.maxSourceBytes);
    expect(MAX_TEXT_UPLOAD_BYTES).toBe(MAX_NATIVE_TEXT_SOURCE_BYTES);
  });

  // The package has no CI job of its own: this is where its path, link and cap guards run.
  it("passes the package's own guard suite", () => {
    const run = spawnSync(process.execPath, ["--test", packaged("scripts/local-discovery.test.mjs")], { encoding: "utf8", timeout: 60_000 });
    expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
  }, 70_000);
});
