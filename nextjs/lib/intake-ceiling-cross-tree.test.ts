/**
 * `shared/intakeCeiling.ts` holds the size and page ceiling once, but the processors that enforce
 * it live in trees that cannot import it: the Cloudflare worker, the Cloud Run rasterizer and the
 * GPU reader. Each restates the number as its own constant, and the worker's OCR result check
 * restates the page ceiling inline. Those copies were never compared, so raising the ceiling in
 * one place would have left a refusal hiding in another.
 *
 * This test reads every copy as text (no Python and no worker toolchain needed) and fails when one
 * disagrees with `intakeCeiling.ts`. The bounds downstream of the ceiling -- the rasterizer's
 * output, the reader's input, and the worker's OCR result and storage bounds -- are not derived
 * from `intakeCeiling.ts`; they are sized for an 80-page source and pinned here, so changing one
 * is a deliberate edit to this file rather than a silent drift (table/limits plan 2026-10-17, T1).
 * No number is changed by this test.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  INTAKE_CEILING_STAGE,
  INTAKE_CEILING_STAGES,
  OCR_JSON_MAX_BYTES,
  PROCESSING_CEILING,
  PROCESSING_CEILING_MIB,
  intakeCeilingFor,
} from "../../shared/intakeCeiling";
import { MAX_DERIVED_JSON_BYTES } from "./r2-objects";
import { INTAKE_APPROVAL_ROLLOUT_ENABLED } from "./intake-approval-rollout";
import { LARGE_DOCUMENT_POLICY } from "./operations-p0";
import { CDR_ABORT_MARGIN_SECONDS, CDR_CLOUD_RUN_TIMEOUT_SECONDS, CUSTOMER_PATH_CDR_ABORT_SECONDS, WORKER_CDR_ABORT_SECONDS } from "../scripts/ceiling-stage-1b-measure.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..");
const WORKER_KEYS = "quarantine-sidecar/foundation-cdr-worker/src/keys.ts";
const WORKER_OCR = "quarantine-sidecar/foundation-cdr-worker/src/ocr.ts";
const CDR = "quarantine-sidecar/cdr-cloudrun/app.py";
const GPU = "workers/foundation-ocr-gpu/app.py";
const CEILING = "shared/intakeCeiling.ts";
const READER = "nextjs/lib/r2-objects.ts";
const WORKER_SANITIZE = "quarantine-sidecar/foundation-cdr-worker/src/sanitize.ts";
const WORKER_TEXT_LAYER = "quarantine-sidecar/foundation-cdr-worker/src/text-layer-shadow.ts";
const CDR_SERVICE = "quarantine-sidecar/cdr-cloudrun/service.yaml";
// A public download pinned by sha256 in channel.json: read here, never edited by a ceiling change.
const SOURCE_AGENT = "nextjs/public/developer/tavonel-source-agent.py";
// The local bridge refuses a larger file before upload, with the same "5 MiB a single file may be" sentence.
const BRIDGE = "nextjs/bridge/tavonel-bridge.py";
const BRIDGE_QUOTE = "nextjs/bridge/quote.py";

// A Windows checkout is CRLF (core.autocrlf) and CI is LF; the line anchors must see the same text.
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8").replace(/\r\n/g, "\n");
const tree = new Map([WORKER_KEYS, WORKER_OCR, CDR, GPU, CEILING, READER, WORKER_SANITIZE, WORKER_TEXT_LAYER, CDR_SERVICE, SOURCE_AGENT, BRIDGE, BRIDGE_QUOTE].map((path) => [path, read(path)]));
const fromTree = (path: string) => tree.get(path) ?? "";

/** `80`, `4_000_000`, `5 * 1024 * 1024`. A name, a call or anything else is NaN and never matches. */
function integerLiteral(expression: string): number {
  const factors = expression.split("*").map((factor) => factor.trim());
  if (!factors.every((factor) => /^\d[\d_]*$/.test(factor))) return Number.NaN;
  return factors.reduce((product, factor) => product * Number(factor.replaceAll("_", "")), 1);
}

const declaredInCeiling = (name: string) =>
  integerLiteral(new RegExp(`^const ${name} = (.+);$`, "m").exec(fromTree(CEILING))?.[1] ?? "");

// intakeCeiling.ts keeps one private copy per processor and exports the minimum, so a processor is
// compared with its own copy: raising one processor and its copy together is not a disagreement.
const WORKER_SOURCE_BYTES = declaredInCeiling("WORKER_MAX_SOURCE_BYTES");
const CDR_INPUT_BYTES = declaredInCeiling("CDR_MAX_INPUT_BYTES");
const PAGES = INTAKE_CEILING_STAGES[0].maxSourcePages;
const STAGE_1_PAGES = INTAKE_CEILING_STAGES[1].maxSourcePages;
const MIB = 1024 * 1024;
const RASTER_HANDOFF_BYTES = 18 * MIB;
// D1 stage 1 bounds below the ceiling are the stage-0 bounds per page times the stage-1 pages.
const perStage1Page = (stage0Bound: number) => (stage0Bound / PAGES) * STAGE_1_PAGES;
const ocrBounds = (stage: 0 | 1, field: string, tail = ",") =>
  new RegExp(`^const STAGE_${stage}_OCR_BOUNDS: OcrBounds = \\{.*?\\b${field}: ([^,}]+?)${tail}`, "gm");

type Site = { file: string; name: string; pattern: RegExp; expected: number; source: string };

const SITES: readonly Site[] = [
  {
    file: WORKER_KEYS, name: "MAX_SOURCE_BYTES", pattern: /^export const MAX_SOURCE_BYTES = (.+);$/gm,
    expected: WORKER_SOURCE_BYTES, source: "intakeCeiling.ts WORKER_MAX_SOURCE_BYTES",
  },
  {
    file: CDR, name: "MAX_INPUT_BYTES", pattern: /^MAX_INPUT_BYTES: Final = (.+)$/gm,
    expected: CDR_INPUT_BYTES, source: "intakeCeiling.ts CDR_MAX_INPUT_BYTES",
  },
  {
    file: CDR, name: "MAX_PAGES", pattern: /^MAX_PAGES: Final = (.+)$/gm,
    expected: PAGES, source: "PROCESSING_CEILING.maxSourcePages",
  },
  {
    file: GPU, name: "MAX_PAGES", pattern: /^MAX_PAGES: Final = (.+)$/gm,
    expected: PAGES, source: "PROCESSING_CEILING.maxSourcePages: the reader reads every page the rasterizer renders",
  },
  {
    file: WORKER_OCR, name: "STAGE_0_OCR_BOUNDS pages", pattern: ocrBounds(0, "pages"),
    expected: PAGES, source: "PROCESSING_CEILING.maxSourcePages: the worker keeps every page the reader returns",
  },
  {
    file: CDR, name: "MAX_OUTPUT_BYTES", pattern: /^MAX_OUTPUT_BYTES: Final = (.+)$/gm,
    expected: RASTER_HANDOFF_BYTES, source: "pinned: the sanitized PDF the GPU reader must admit",
  },
  {
    file: GPU, name: "MAX_INPUT_BYTES", pattern: /^MAX_INPUT_BYTES: Final = (.+)$/gm,
    expected: RASTER_HANDOFF_BYTES, source: "pinned: equal to the rasterizer's MAX_OUTPUT_BYTES",
  },
  {
    // The worker carries the sanitized PDF from the rasterizer to the reader; a smaller bound
    // here retries a paid CDR run into the DLQ (review R1 M1).
    file: WORKER_SANITIZE, name: "MAX_SANITIZED_BYTES", pattern: /^const MAX_SANITIZED_BYTES = (.+);$/gm,
    expected: RASTER_HANDOFF_BYTES, source: "pinned: equal to the rasterizer's MAX_OUTPUT_BYTES",
  },
  {
    // The compile reads what the worker stored (#189): below the worker's bound, an accepted
    // source reads, stores, and then fails at structuring on size alone (cjob-1e8b7a0e).
    file: WORKER_OCR, name: "STAGE_0_OCR_BOUNDS persistedBytes", pattern: ocrBounds(0, "persistedBytes", " \\};"),
    expected: intakeCeilingFor(0).OCR_JSON_MAX_BYTES, source: "intakeCeiling.ts OCR_JSON_MAX_BYTES at stage 0: ocr.json for an 80-page source",
  },
  {
    file: WORKER_SANITIZE, name: "MAX_RECEIPT_BYTES", pattern: /^const MAX_RECEIPT_BYTES = (.+);$/gm,
    expected: 16 * 1024, source: "pinned: the ocr-review.json receipt the worker writes",
  },
  {
    file: READER, name: "MAX_OCR_REVIEW_JSON_BYTES", pattern: /^export const MAX_OCR_REVIEW_JSON_BYTES = (.+);$/gm,
    expected: 16 * 1024, source: "pinned: equal to the worker's MAX_RECEIPT_BYTES",
  },
  {
    file: WORKER_OCR, name: "STAGE_0_OCR_BOUNDS textChars", pattern: ocrBounds(0, "textChars"),
    expected: 4_000_000, source: "pinned: OCR text for an 80-page source",
  },
  {
    file: WORKER_OCR, name: "STAGE_0_OCR_BOUNDS regions", pattern: ocrBounds(0, "regions"),
    expected: 50_000, source: "pinned: OCR regions for an 80-page source",
  },
  {
    // The agent skips a larger file locally, so a stale copy is the "refused before upload" half of
    // the accepted-then-dropped failure. It is the ACTIVE stage's number: a flip that does not
    // republish the agent (and its channel.json hash) fails here, not in a customer's folder scan.
    file: SOURCE_AGENT, name: "FOUNDATION_MAX_SOURCE_BYTES", pattern: /^FOUNDATION_MAX_SOURCE_BYTES = (.+)$/gm,
    expected: PROCESSING_CEILING.maxSourceBytes, source: "PROCESSING_CEILING.maxSourceBytes (the active stage)",
  },
  {
    // Same reason as the agent: the bridge's local refusal is the customer-visible "5 MiB" until it is republished.
    file: BRIDGE, name: "MAX_FILE_BYTES", pattern: /^MAX_FILE_BYTES = (.+)$/gm,
    expected: PROCESSING_CEILING.maxSourceBytes, source: "PROCESSING_CEILING.maxSourceBytes (the active stage)",
  },
  {
    // The production call path bounds a CDR render at the worker's abort, not the CDR's own request
    // timeout; the measurement thresholds (scripts/ceiling-stage-1b-measure.mjs) derive from this number.
    file: WORKER_SANITIZE, name: "CDR request abort ms", pattern: /^ {6}signal: AbortSignal\.timeout\((.+)\),$/gm,
    expected: CUSTOMER_PATH_CDR_ABORT_SECONDS * 1000, source: "ceiling-stage-1b-measure.mjs CUSTOMER_PATH_CDR_ABORT_SECONDS (the customer path: Cloud Run's 300 s less a 20 s margin)",
  },
  {
    // The request timeout the abort above must stay CDR_ABORT_MARGIN_SECONDS below (asserted in the next describe).
    file: CDR_SERVICE, name: "Cloud Run request timeoutSeconds", pattern: /^ {6}timeoutSeconds: (.+)$/gm,
    expected: CDR_CLOUD_RUN_TIMEOUT_SECONDS, source: "ceiling-stage-1b-measure.mjs CDR_CLOUD_RUN_TIMEOUT_SECONDS",
  },
  {
    file: WORKER_TEXT_LAYER, name: "CDR request abort ms", pattern: /^ {6}signal: AbortSignal\.timeout\((.+)\),$/gm,
    expected: WORKER_CDR_ABORT_SECONDS * 1000, source: "ceiling-stage-1b-measure.mjs WORKER_CDR_ABORT_SECONDS",
  },
  {
    file: SOURCE_AGENT, name: "FOUNDATION_MAX_SOURCE_PAGES", pattern: /^FOUNDATION_MAX_SOURCE_PAGES = (.+)$/gm,
    expected: PROCESSING_CEILING.maxSourcePages, source: "PROCESSING_CEILING.maxSourcePages (the active stage)",
  },
  // D1 stage 1 (PROGRAM-2026-11-04 §4.D, 25 MiB / 200 pages): the copies a processor reads when it
  // runs with TAVONEL_INTAKE_CEILING_STAGE=1. Bytes and pages are §4.D's; the rest is derived.
  {
    file: WORKER_KEYS, name: "STAGE_1_MAX_SOURCE_BYTES", pattern: /^export const STAGE_1_MAX_SOURCE_BYTES = (.+);$/gm,
    expected: declaredInCeiling("WORKER_STAGE_1_MAX_SOURCE_BYTES"), source: "intakeCeiling.ts WORKER_STAGE_1_MAX_SOURCE_BYTES",
  },
  {
    file: CDR, name: "STAGE_1_MAX_INPUT_BYTES", pattern: /^STAGE_1_MAX_INPUT_BYTES: Final = (.+)$/gm,
    expected: declaredInCeiling("CDR_STAGE_1_MAX_INPUT_BYTES"), source: "intakeCeiling.ts CDR_STAGE_1_MAX_INPUT_BYTES",
  },
  {
    file: CDR, name: "STAGE_1_MAX_PAGES", pattern: /^STAGE_1_MAX_PAGES: Final = (.+)$/gm,
    expected: STAGE_1_PAGES, source: "INTAKE_CEILING_STAGES[1].maxSourcePages",
  },
  {
    file: CDR, name: "STAGE_1_MAX_OUTPUT_BYTES", pattern: /^STAGE_1_MAX_OUTPUT_BYTES: Final = (.+)$/gm,
    expected: perStage1Page(RASTER_HANDOFF_BYTES), source: "derived: the stage-0 output bound per page times the stage-1 pages",
  },
  {
    file: CDR, name: "STAGE_1_RASTER_RANGE_PAGES", pattern: /^STAGE_1_RASTER_RANGE_PAGES: Final = (.+)$/gm,
    expected: 8, source: "pinned: the worker's OCR range size (wrangler.jsonc FOUNDATION_OCR_PAGE_RANGE_SIZE)",
  },
  {
    file: GPU, name: "STAGE_1_MAX_PAGES", pattern: /^STAGE_1_MAX_PAGES: Final = (.+)$/gm,
    expected: STAGE_1_PAGES, source: "INTAKE_CEILING_STAGES[1].maxSourcePages: the reader reads every page the rasterizer renders",
  },
  {
    file: GPU, name: "STAGE_1_MAX_INPUT_BYTES", pattern: /^STAGE_1_MAX_INPUT_BYTES: Final = (.+)$/gm,
    expected: perStage1Page(RASTER_HANDOFF_BYTES), source: "derived: equal to the rasterizer's STAGE_1_MAX_OUTPUT_BYTES",
  },
  {
    file: WORKER_SANITIZE, name: "STAGE_1_MAX_SANITIZED_BYTES", pattern: /^const STAGE_1_MAX_SANITIZED_BYTES = (.+);$/gm,
    expected: perStage1Page(RASTER_HANDOFF_BYTES), source: "derived: equal to the rasterizer's STAGE_1_MAX_OUTPUT_BYTES",
  },
  {
    // The D2 shadow reads the ocr.json the worker wrote at either stage, so it takes the larger.
    file: WORKER_TEXT_LAYER, name: "MAX_OCR_JSON_BYTES", pattern: /^const MAX_OCR_JSON_BYTES = (.+);$/gm,
    expected: intakeCeilingFor(1).OCR_JSON_MAX_BYTES, source: "intakeCeiling.ts OCR_JSON_MAX_BYTES at stage 1",
  },
  {
    file: WORKER_TEXT_LAYER, name: "MAX_TEXT_LAYER_BYTES", pattern: /^const MAX_TEXT_LAYER_BYTES = (.+);$/gm,
    expected: intakeCeilingFor(0).OCR_JSON_MAX_BYTES, source: "intakeCeiling.ts OCR_JSON_MAX_BYTES at stage 0",
  },
  {
    file: WORKER_OCR, name: "STAGE_1_OCR_BOUNDS pages", pattern: ocrBounds(1, "pages"),
    expected: STAGE_1_PAGES, source: "INTAKE_CEILING_STAGES[1].maxSourcePages",
  },
  {
    file: WORKER_OCR, name: "STAGE_1_OCR_BOUNDS textChars", pattern: ocrBounds(1, "textChars"),
    expected: perStage1Page(4_000_000), source: "derived: the stage-0 text bound per page times the stage-1 pages",
  },
  {
    file: WORKER_OCR, name: "STAGE_1_OCR_BOUNDS regions", pattern: ocrBounds(1, "regions"),
    expected: perStage1Page(50_000), source: "derived: the stage-0 region bound per page times the stage-1 pages",
  },
  {
    file: WORKER_OCR, name: "STAGE_1_OCR_BOUNDS persistedBytes", pattern: ocrBounds(1, "persistedBytes", " \\};"),
    expected: intakeCeilingFor(1).OCR_JSON_MAX_BYTES, source: "intakeCeiling.ts OCR_JSON_MAX_BYTES at stage 1",
  },
];

/** Every site must be declared exactly once: a second copy is one more hidden limit, not a refactor. */
function disagreements(sites: readonly Site[], text: (file: string) => string): string[] {
  return sites.flatMap((site) => {
    const source = text(site.file);
    const found = [...source.matchAll(site.pattern)];
    if (found.length !== 1) {
      return [`${site.file} ${site.name}: ${found.length} declarations found, expected exactly one`];
    }
    const [match] = found;
    if (integerLiteral(match[1]) === site.expected) return [];
    const line = source.slice(0, match.index).split("\n").length;
    return [`${site.file}:${line} ${site.name} = ${match[1]}, expected ${site.expected} (${site.source})`];
  });
}

/** The tree with one site's declaration rewritten, everything else as read from disk. */
function withSite(site: Site, rewrite: (declaration: string, value: string) => string) {
  return (file: string) => {
    const source = fromTree(file);
    if (file !== site.file) return source;
    const [match] = [...source.matchAll(site.pattern)];
    const start = match.index ?? 0;
    return source.slice(0, start) + rewrite(match[0], match[1]) + source.slice(start + match[0].length);
  };
}

describe("hidden copies of the intake ceiling", () => {
  it("parses the same copies intakeCeiling.ts computes its ceiling from", () => {
    // "1b" is stage 1's bytes with stage 0's pages, and takes stage 1's copies: min(worker, rasterizer)
    // is computed from the literals that stage reads, not from the stage-0 defaults beside them.
    const stageOne = INTAKE_CEILING_STAGES[INTAKE_CEILING_STAGE].maxSourceBytes > INTAKE_CEILING_STAGES[0].maxSourceBytes;
    const workerBytes = declaredInCeiling(stageOne ? "WORKER_STAGE_1_MAX_SOURCE_BYTES" : "WORKER_MAX_SOURCE_BYTES");
    const cdrBytes = declaredInCeiling(stageOne ? "CDR_STAGE_1_MAX_INPUT_BYTES" : "CDR_MAX_INPUT_BYTES");
    expect(Number.isInteger(workerBytes) && Number.isInteger(cdrBytes)).toBe(true);
    expect(PROCESSING_CEILING.maxSourceBytes).toBe(Math.min(workerBytes, cdrBytes));
    expect(PROCESSING_CEILING.maxSourcePages).toBe(declaredInCeiling(INTAKE_CEILING_STAGE === 1 ? "CDR_STAGE_1_MAX_PAGES" : "CDR_MAX_PAGES"));
  });

  it("agree with intakeCeiling.ts and the pinned downstream bounds in every tree", () => {
    expect(disagreements(SITES, fromTree)).toEqual([]);
  });

  it("keeps the customer-path CDR abort at least 20 s below the Cloud Run request timeout, as deployed", () => {
    const abortMs = integerLiteral(/^ {6}signal: AbortSignal\.timeout\((.+)\),$/m.exec(fromTree(WORKER_SANITIZE))?.[1] ?? "");
    const timeoutSeconds = integerLiteral(/^ {6}timeoutSeconds: (.+)$/m.exec(fromTree(CDR_SERVICE))?.[1] ?? "");
    expect(abortMs).toBe(280_000);
    expect(timeoutSeconds).toBe(300);
    expect(abortMs / 1000).toBeLessThanOrEqual(timeoutSeconds - CDR_ABORT_MARGIN_SECONDS);
    // The 1b gate and the text-layer shadow stay on their own, measured 60 s.
    expect(WORKER_CDR_ABORT_SECONDS).toBe(60);
  });

  it("fail at the one site whose value changed, for every site", () => {
    for (const site of SITES) {
      const found = disagreements(SITES, withSite(site, (declaration, value) =>
        declaration.replace(value, String(site.expected + 1))));
      expect(found, site.name).toHaveLength(1);
      expect(found[0]).toMatch(new RegExp(`^${site.file}:\\d+ ${site.name} = ${site.expected + 1}, expected ${site.expected} `));
    }
  });

  it("fail when a copy disappears, doubles or stops being a literal", () => {
    const gpuPages = SITES.find((site) => site.file === GPU && site.name === "MAX_PAGES");
    if (!gpuPages) throw new Error("the GPU page site is missing from SITES");

    const renamed = disagreements([gpuPages], withSite(gpuPages, (declaration) =>
      declaration.replace("MAX_PAGES", "PAGE_LIMIT")));
    expect(renamed).toEqual([`${GPU} MAX_PAGES: 0 declarations found, expected exactly one`]);

    const doubled = disagreements([gpuPages], (file) => `${fromTree(file)}\nMAX_PAGES: Final = ${PAGES}\n`);
    expect(doubled).toEqual([`${GPU} MAX_PAGES: 2 declarations found, expected exactly one`]);

    const computed = disagreements([gpuPages], withSite(gpuPages, (declaration, value) =>
      declaration.replace(value, 'int(os.environ["MAX_PAGES"])')));
    expect(computed).toHaveLength(1);
    expect(computed[0]).toContain(`MAX_PAGES = int(os.environ["MAX_PAGES"]), expected ${PAGES}`);
  });

  /*
    D1 stage 1 (PROGRAM-2026-11-04 §4.D). The rasterizer and the reader accept measurement
    overrides of the literals above, for a revision or endpoint deployed for measurement only.
    What keeps that from becoming a hidden production limit: the literals stay the defaults (the
    site checks above), the overrides are capped at the stage-2 target, and no definition a
    production deploy is built or applied from sets one.
  */
  it("caps the measurement overrides at stage 2 and keeps them out of every deploy definition", () => {
    const cdr = fromTree(CDR);
    const gpu = fromTree(GPU);
    const cap = (source: string, name: string) =>
      integerLiteral(new RegExp(`^${name}: Final = (.+)$`, "m").exec(source)?.[1] ?? "");
    expect(cap(cdr, "MEASUREMENT_HARD_MAX_PAGES")).toBe(500);
    expect(cap(cdr, "MEASUREMENT_HARD_MAX_INPUT_BYTES")).toBe(50 * MIB);
    expect(cap(gpu, "MEASUREMENT_HARD_MAX_PAGES")).toBe(500);
    for (const name of ["TAVONEL_CDR_MAX_INPUT_BYTES", "TAVONEL_CDR_MAX_PAGES", "TAVONEL_CDR_MAX_OUTPUT_BYTES", "TAVONEL_CDR_RASTER_RANGE_PAGES"]) {
      expect(cdr, name).toContain(`"${name}"`);
    }
    for (const name of ["TAVONEL_OCR_MAX_INPUT_BYTES", "TAVONEL_OCR_MAX_PAGES"]) expect(gpu, name).toContain(`"${name}"`);
    const definitions = [
      "quarantine-sidecar/cdr-cloudrun/service.yaml", "quarantine-sidecar/cdr-cloudrun/Dockerfile",
      "workers/foundation-ocr-gpu/Dockerfile", "workers/foundation-ocr-gpu/cloudbuild.yaml",
      "quarantine-sidecar/foundation-cdr-worker/wrangler.jsonc",
    ];
    for (const file of definitions) {
      expect(read(file), file).not.toMatch(/TAVONEL_(CDR|OCR)_(MAX_[A-Z_]+|RASTER_RANGE_PAGES)/);
    }
  });

  it("read the compile's ocr.json bound from the active stage, never a literal of its own", () => {
    expect(fromTree(READER)).toMatch(/^export const MAX_DERIVED_JSON_BYTES = OCR_JSON_MAX_BYTES;$/m);
    expect(MAX_DERIVED_JSON_BYTES).toBe(OCR_JSON_MAX_BYTES);
    expect(OCR_JSON_MAX_BYTES).toBe(intakeCeilingFor(INTAKE_CEILING_STAGE).OCR_JSON_MAX_BYTES);
    expect([intakeCeilingFor(0).OCR_JSON_MAX_BYTES, intakeCeilingFor(1).OCR_JSON_MAX_BYTES]).toEqual([24 * MIB, 60 * MIB]);
  });

  /*
    WO-CEILING-3, 2026-12-14: the stage intake admits is "1" (25 MiB / 200 pages), an owner
    decision for the Jev benchmark window (it was "1b" from 2026-12-09, WO-CEILING-2). The
    processors run ahead of intake (RELEASE_ORDER.md, "W2-D"). Behaviour at 81-200 pages is
    UNMEASURED end to end: this assertion pins which stage is in force, not that 200 pages work.
  */
  it("ship intake at stage 1, with stage 1 at the section 4.D numbers", () => {
    expect(INTAKE_CEILING_STAGE).toBe(1);
    expect(PROCESSING_CEILING).toEqual(INTAKE_CEILING_STAGES[1]);
    expect(INTAKE_CEILING_STAGES).toEqual({
      0: { maxSourceBytes: 5 * MIB, maxSourcePages: 80 },
      1: { maxSourceBytes: 25 * MIB, maxSourcePages: 200 },
      "1b": { maxSourceBytes: 25 * MIB, maxSourcePages: 80 },
    });
  });

  /*
    WO-CEILING-2, stage "1b": 25 MiB / 80 pages. It has no copies of its own to compare: bytes are
    the stage-1 copies (compared above), pages and every downstream bound are stage 0's (compared
    above). What this pins is that each processor reads 1b as exactly that, so a processor that
    reads "1b" as stage 1 (200 pages, 45 MiB output) or as stage 0 (5 MiB) is a failure here.
  */
  describe("stage 1b, the bytes-only stage", () => {
    const keys = fromTree(WORKER_KEYS);
    const sanitize = fromTree(WORKER_SANITIZE);
    const ocr = fromTree(WORKER_OCR);
    const cdr = fromTree(CDR);
    const cdrRow = /^ {4}"1b": Limits\(STAGE_1_MAX_INPUT_BYTES, MAX_PAGES, MAX_OUTPUT_BYTES, 0\),$/m;

    it("is stage 1's bytes with stage 0's pages, and stage 0's ocr.json bound", () => {
      expect(INTAKE_CEILING_STAGES["1b"]).toEqual({ maxSourceBytes: INTAKE_CEILING_STAGES[1].maxSourceBytes, maxSourcePages: PAGES });
      expect(INTAKE_CEILING_STAGES["1b"].maxSourceBytes).toBe(25 * MIB);
      expect(intakeCeilingFor("1b").OCR_JSON_MAX_BYTES).toBe(intakeCeilingFor(0).OCR_JSON_MAX_BYTES);
      expect(intakeCeilingFor("1b").PROCESSING_CEILING_LIMITATIONS).toEqual(["at_most_25_mib_per_source", "at_most_80_pages_per_source"]);
    });

    it("is named by the worker and the rasterizer, and read as stage 1's bytes with stage 0's everything else", () => {
      expect(keys).toMatch(/raw === "1b"/);
      expect(keys).toMatch(/export type IntakeCeilingStage = "0" \| "1" \| "1b";/);
      expect(cdr).toMatch(cdrRow);
      // One row per stage in a Record keyed by IntakeCeilingStage: a stage added later does not compile until it names its bounds.
      expect(sanitize).toMatch(/const STAGE_BOUNDS: Record<IntakeCeilingStage, { maxSourceBytes: number; maxSanitizedBytes: number }> = {/);
      expect(sanitize).toMatch(/"0": { maxSourceBytes: MAX_SOURCE_BYTES, maxSanitizedBytes: MAX_SANITIZED_BYTES },/);
      expect(sanitize).toMatch(/"1": { maxSourceBytes: STAGE_1_MAX_SOURCE_BYTES, maxSanitizedBytes: STAGE_1_MAX_SANITIZED_BYTES },/);
      expect(sanitize).toMatch(/"1b": { maxSourceBytes: STAGE_1_MAX_SOURCE_BYTES, maxSanitizedBytes: MAX_SANITIZED_BYTES },/);
      expect(sanitize).toMatch(/const { maxSourceBytes, maxSanitizedBytes } = STAGE_BOUNDS\[stage\];/);
      expect(ocr).toMatch(/return stage === "1" \? STAGE_1_OCR_BOUNDS : STAGE_0_OCR_BOUNDS;/);
    });

    it("moves no handoff bound: the reader needs no 1b release, if 18 MiB holds (measured, not shown here)", () => {
      // The reader's input bound is the rasterizer's output bound, and the output bound did not move.
      // 18 MiB is also under Cloud Run's 32 MiB non-streaming response cap.
      const handoff = SITES.filter((site) => site.expected === RASTER_HANDOFF_BYTES).map((site) => `${site.file}:${site.name}`).sort();
      expect(handoff).toEqual([`${CDR}:MAX_OUTPUT_BYTES`, `${GPU}:MAX_INPUT_BYTES`, `${WORKER_SANITIZE}:MAX_SANITIZED_BYTES`].sort());
      expect(RASTER_HANDOFF_BYTES).toBeLessThan(32 * MIB);
    });

    it("keeps the approval lineage off while its SQL pattern admits only seven-digit byte lengths", () => {
      // supabase/migrations/20261003120000 checks byteLength with ^[0-9]{1,7}$, so a 25 MiB (8-digit) approval entry
      // fails foundation_intake_approval_invalid. The lineage is off in production; a ceiling above 9,999,999 bytes
      // with the lineage on needs that function rebuilt first (with its predecessor hash), not a flipped constant.
      const lineageSql = read("supabase/migrations/20261003120000_intake_approval_budget_invariants.sql");
      expect(lineageSql).toContain("'^[0-9]{1,7}$'");
      if (PROCESSING_CEILING.maxSourceBytes > 9_999_999) expect(INTAKE_APPROVAL_ROLLOUT_ENABLED).toBe(false);
    });

    it("fails when the rasterizer reads 1b as stage 1", () => {
      const asStage1 = cdr.replace(
        'Limits(STAGE_1_MAX_INPUT_BYTES, MAX_PAGES, MAX_OUTPUT_BYTES, 0)',
        'Limits(STAGE_1_MAX_INPUT_BYTES, STAGE_1_MAX_PAGES, STAGE_1_MAX_OUTPUT_BYTES, STAGE_1_RASTER_RANGE_PAGES)',
      );
      expect(asStage1).not.toBe(cdr);
      expect(asStage1).not.toMatch(cdrRow);
    });
  });

  it("states the bridge's refusal sentence with the active ceiling", () => {
    expect(fromTree(BRIDGE_QUOTE)).toContain(`larger than the ${PROCESSING_CEILING_MIB} MiB a single file may be`);
  });

  it("keeps the large-document policy's direct and part numbers equal to the active ceiling", () => {
    // operations-p0.ts states them as literals (plain-Node scripts import it); this is the pin.
    expect(LARGE_DOCUMENT_POLICY.directUploadMaxBytes).toBe(PROCESSING_CEILING.maxSourceBytes);
    expect(LARGE_DOCUMENT_POLICY.splitPartMaxBytes).toBe(PROCESSING_CEILING.maxSourceBytes);
    expect(LARGE_DOCUMENT_POLICY.directUploadMaxPages).toBe(PROCESSING_CEILING.maxSourcePages);
    expect(LARGE_DOCUMENT_POLICY.splitPartMaxPages).toBe(PROCESSING_CEILING.maxSourcePages);
  });

  it("fail when intakeCeiling.ts stops stating a processor copy as a literal", () => {
    expect(integerLiteral("5 * 1024 * 1024")).toBe(5 * MIB);
    expect(integerLiteral("4_000_000")).toBe(4_000_000);
    expect(integerLiteral("WORKER_MAX_SOURCE_BYTES")).toBeNaN();
    expect(integerLiteral("")).toBeNaN();
    const site = { ...SITES[0], expected: integerLiteral("") };
    expect(disagreements([site], fromTree)).toHaveLength(1);
  });
});
