import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { readCapabilities } from "./capabilities";
import { CLAIM_STATE } from "./claim-state";
import { MCP_TOOL_COUNT_WORD } from "./mcp-tools";
import {
  CONTRACT_CLAUSES,
  CONTRACT_STATE,
  INTEROP_STANDARDS,
  PACKAGE_FORMATS,
  clause,
  isClaimedCapability,
  type ContractClause,
} from "./compiler-contract";

/*
  The Compiler Contract page makes eight statements about what this product guarantees, and the
  interesting failure is not a crash. It is one adjective moving: a clause quietly going from
  "direction" to "qualified" in a copy pass, on a page whose whole argument is that the two are
  different words. So the states are asserted here, and the one that would be most valuable to
  overstate -- selective recompilation -- is asserted against the live capability grid rather
  than against a copy of its wording.
*/

const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), "utf8");

/** Comments explain what a page may not say and must not themselves count as saying it. */
const stripComments = (source: string) =>
  source
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^[ \t]*\/\/.*$/gm, " ");

describe("compiler contract clauses", () => {
  it("carries the eight clauses of the contract, in contract order", () => {
    expect(CONTRACT_CLAUSES.map((entry) => entry.name)).toEqual([
      "Evidence-preserving",
      "Stable semantic identity",
      "Typed dependencies",
      "Temporal integrity",
      "Selective recompilation",
      "Full-rebuild equivalence",
      "Multi-model verification",
      "Portable World",
    ]);
  });

  it("gives every clause a slug that can be linked to, with no duplicates", () => {
    const ids = CONTRACT_CLAUSES.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id, `${id} is not a URL fragment`).toMatch(/^[a-z][a-z-]*[a-z]$/);
    expect(clause("portable-world").name).toBe("Portable World");
    expect(() => clause("no-such-clause")).toThrow();
  });

  /*
    A clause with no way to check it is an opinion in a table.

    Every clause names a file, a route or a package path. This does not check that the pointer is
    correct -- nothing in a unit test can -- but it does stop a clause being added with nothing
    behind it, which is the shape the fabricated ones take.
  */
  it("points every clause at something in this repository", () => {
    for (const entry of CONTRACT_CLAUSES) {
      expect(entry.evidence.length, `${entry.name} cites nothing`).toBeGreaterThan(20);
      expect(entry.body.length, `${entry.name} has no explanation`).toBeGreaterThan(200);
      expect(entry.promise.length, `${entry.name} has no one-line promise`).toBeGreaterThan(20);
    }
  });

  /*
    Fail closed on the strongest word.

    "Qualified" means qualification evidence exists for a named scope. Nothing on this deployment
    has that, and the way to change it is to attach a receipt -- not to edit the state. A clause
    marked qualified without one fails here rather than shipping.
  */
  it("refuses a qualified clause that names no receipt", () => {
    for (const entry of CONTRACT_CLAUSES) {
      if (entry.state !== "qualified") continue;
      expect(
        typeof entry.receipt === "string" && entry.receipt.length > 0,
        `${entry.name} is marked ${CONTRACT_STATE.qualified.label} but names no receipt`,
      ).toBe(true);
    }
    const withoutReceipt: ContractClause = { ...clause("portable-world"), state: "qualified", receipt: undefined };
    expect(isClaimedCapability(withoutReceipt)).toBe(false);
    expect(isClaimedCapability({ ...withoutReceipt, receipt: "docs/evidence/artifacts/example" })).toBe(true);
  });

  it("claims no qualified capability on this deployment", () => {
    // Not a style rule: no equivalence, benchmark or qualification receipt is published on this
    // branch, so a qualified clause here would be a claim with nothing behind it.
    expect(CONTRACT_CLAUSES.filter(isClaimedCapability)).toEqual([]);
  });

  it("takes its state words from the shared vocabulary instead of inventing new ones", () => {
    expect(CONTRACT_STATE.qualified.label).toBe(CLAIM_STATE.qualified.label);
    expect(CONTRACT_STATE.demonstrated.label).toBe(CLAIM_STATE.demonstrated.label);

    const grid = readCapabilities(null, false);
    const direction = grid.filter((capability) => capability.tone === "direction");
    expect(direction.length, "the capability grid no longer has a Direction row to borrow from")
      .toBeGreaterThan(0);
    expect(CONTRACT_STATE.direction.label).toBe(direction[0]!.state.toUpperCase());
  });

  /*
    The clause the product is most tempted to upgrade.

    The live capability grid says selective recompilation is Direction and not offered as a
    shipped capability. This page says the same thing in its own words, and both files are read
    here so the two cannot drift apart without something failing.
  */
  it("says the same thing about selective recompilation as the live capability grid", () => {
    const grid = readCapabilities(null, false).find((c) => c.name === "Selective recompilation");
    expect(grid, "the capability grid no longer carries a selective recompilation row").toBeTruthy();
    expect(grid!.state).toBe("Direction");
    expect(grid!.note).toContain("Not offered as a shipped capability");

    const selective = clause("selective-recompilation");
    expect(selective.state).toBe("direction");
    expect(selective.body).toContain("Demonstrated on the public sample");
    /*
      The 2026-09-22 copy cleanup restated the clause in a buyer's words: the grid still says
      "Not offered as a shipped capability", and the clause now says the same thing as "is on
      the roadmap and is not available today". Both halves are asserted so neither surface can
      quietly promote the row on its own.
    */
    expect(selective.body).toContain("is not available today");
    expect(selective.body).toContain("a compile rebuilds the collection it is given");
  });

  it("keeps equivalence, identity and second-read verification out of the shipped column", () => {
    for (const id of ["full-rebuild-equivalence", "multi-model-verification", "stable-semantic-identity"]) {
      expect(clause(id).state, `${id} must not be presented as shipped`).toBe("direction");
    }
  });

  /*
    The evidence chain the first clause describes has to be the one the compiler writes.

    An earlier draft of this clause copied the blueprint's aspirational chain -- relation, claim,
    *statement*, block or *table cell* -- into a clause graded DEMONSTRATED. Neither rung exists:
    there is no statement object anywhere in the compiled model, and `blockType` has exactly one
    member, so a table-cell region is rejected by the very validator the clause was citing. Those
    are the details a technical evaluator quotes back, which is what makes them worth a test.
  */
  it("describes only the evidence rungs the compiler actually emits", () => {
    const compiler = read("./collection-compiler.ts");
    // The rung the clause names, in the order the clause names it: a typed relation carrying its
    // own evidence, a claim reaching that evidence, and the region where the coordinates live.
    expect(compiler).toContain('type: "supported_by"');
    expect(compiler).toContain("evidenceIds: [evidenceId]");
    expect(compiler).toContain("sourceVersionId: input.versionKey");
    expect(compiler).toContain("pageNumber1: region.pageNumber1");
    expect(compiler).toContain("bbox1000: region.bbox1000");
    expect(compiler).toContain("claimIds: regionClaimIds");
    // The version key is the sha256 of the bytes that were read, checked against inputSha256.
    expect(compiler).toContain("`sha256:${input.versionKey.toLowerCase()}`");
    // The only block type a region may carry, enforced in validateCollectionOcrInput.
    expect(compiler).toContain('region.blockType !== "paragraph"');
    expect(compiler.toLowerCase()).not.toContain("table cell");
    expect(compiler.toLowerCase()).not.toContain("statement");
    // The abstention the clause promises, at the one place a bad region reaches the compiler.
    expect(read("./collection-compile-run.ts")).toContain('code: "OCR_BINDING_INVALID"');

    const body = clause("evidence-preserving").body.toLowerCase();
    for (const invented of ["statement", "table cell"]) {
      expect(body, `the evidence clause claims a "${invented}" rung the compiler does not build`)
        .not.toContain(invented);
    }
    for (const named of ["supported_by", "ocr_binding_invalid", "bounding box"]) {
      expect(body, `the evidence clause no longer names "${named}", which the test above pins`)
        .toContain(named);
    }
  });

  /*
    The dependency clause has to describe the graph the compiler writes, not the one it wants.

    This is the same defect the test above catches on clause 01, found a second time on clause 03:
    the blueprint's ladder -- region supports claim, claim supports relation, relation projected
    into a retrieval unit -- was pasted verbatim into a clause graded DEMONSTRATED. Three of those
    rungs are absent from the emitter, and the sentence "typed rather than implied by
    co-occurrence" inverted what two of the three edge types actually are. Clause 01 was pinned
    and clause 03 was not, which is exactly why it survived a round of review, so it is pinned
    here in both directions: the edges the compiler emits, and the words the clause may not use.
  */
  it("describes only the dependency edges the compiler actually emits", () => {
    const compiler = read("./collection-compiler.ts");
    // The entire edge vocabulary. A fourth type means the clause is re-derived, not extended.
    expect(compiler).toContain('type: "discusses_topic" | "mentions_entity" | "supported_by";');
    // The live engine's own two, which clause 03 also names (knowledge CROSS-LANE 3). Pinned in
    // the same place as the fallback's, so one vocabulary change fails one test.
    expect(compiler).toContain('type: "mentions" | "supplies" | "purchases_from" | "contradicts";');
    // The one claim edge runs claim -> evidence, and that evidence is a whole document version.
    expect(compiler).toContain('type: "supported_by"');
    expect(compiler).toContain("from: claimId");
    expect(compiler).toContain("to: evidenceId");
    expect(compiler).toContain('const evidenceId = stableId("evidence", input.documentId, input.versionKey)');
    /*
      Both document edges are still co-occurrence, and the clause still says so.

      The topic edge is derived from the whole document text. The entity edge is derived a region
      at a time since gap-matrix row D7-02 -- but it is still emitted once per document per
      entity, from a capitalised-token scan with no read semantics behind it, so "document-level
      co-occurrence" remains the accurate description and the clause is not upgraded.
    */
    expect(compiler).toContain("const text = normalizeText(input.text);");
    expect(compiler).toContain("for (const topic of topicsFor(text))");
    expect(compiler).toContain("for (const entity of entitiesFor(regionText))");
    expect(compiler).toContain('type: "mentions_entity"');
    expect(compiler).toContain("from: documentNodeId");
    // The header the clause quotes, taken from the emitter rather than retyped.
    expect(compiler).toContain('"id,subject_id,predicate,object_id,evidence_ids"');
    // A retrieval unit carries claims and entities and no relation of any kind.
    const chunkType = /export type GroundedChunk = \{[\s\S]*?\n\};/.exec(read("./grounded-ask.ts"))?.[0];
    expect(chunkType, "GroundedChunk is no longer a type literal this test can read").toBeTruthy();
    expect(chunkType!).toContain("claimIds: string[]");
    expect(chunkType!.toLowerCase(), "a retrieval unit now carries a relation; the clause may say so")
      .not.toContain("relation");
    expect(read("./world-gate.ts")).toContain('reason: "NO_EVIDENCE_BOUND"');

    const body = clause("typed-dependencies").body.toLowerCase();
    for (const absent of [
      "a claim supports a relation",
      "a relation is projected into a retrieval unit",
      "rather than implied by co-occurrence",
    ]) {
      expect(body, `the dependency clause claims "${absent}", which the compiler does not do`)
        .not.toContain(absent);
    }
    for (const named of ["discusses_topic", "mentions_entity", "supported_by", "co-occurrence"]) {
      expect(body, `the dependency clause no longer names "${named}", which the test above pins`)
        .toContain(named);
    }
  });

  /*
    The clause may say the validator runs before emission exactly while it does.

    It could not, for one revision: `validateCompiledWorldPackage` was imported by its own test
    and by nothing else, reached otherwise through the `verify:package` CLI, so describing it as
    an emission gate would have promised a runtime check no code performed. Gap-matrix row D7-04
    put it on the emit path -- `collection-compiler.ts` runs it over the package it just built and
    derives the validation record from what it says -- so the sentence moved with the code, in
    that order.

    What the clause still may not say is that a failing package is withheld. It is not: it is
    emitted as `review_required`, with the failing codes in `reviewReasons`, and the download and
    promote gates in collection-download.ts are what refuse it. Promising non-emission would be
    the same defect in the other direction.
  */
  it("says the package validator runs before emission only while it does", () => {
    const importers = ["./collection-compiler.ts", "./collection-download.ts", "./retrieval-compile.ts"]
      .filter((path) => read(path).includes("compiled-world/validate"));
    expect(importers, "the clause says the compiler runs the validator; this is the module that does")
      .toEqual(["./collection-compiler.ts"]);
    expect(read("./collection-compiler.ts"), "the validator is imported but its verdict is not used")
      .toContain("validateCompiledWorldPackage(probePackage)");

    const body = clause("evidence-preserving").body;
    expect(body).toContain("offline check");
    expect(body, "the clause no longer names the state a failing package actually reaches")
      .toContain("review_required");
    expect(body, "the clause promises a refusal the emit path does not perform")
      .not.toContain("is not emitted");
  });
});

/*
  The promise line, which nothing was reading.

  Two rounds of review went into the clause *bodies* -- clause 01's evidence rungs and clause 03's
  edge types are both pinned to `collection-compiler.ts` literal by literal -- while the field
  above them was held by `promise.length > 20`. That is the field the page renders a step larger
  than the body, and it is the sentence a reader who reads one sentence per clause reads. Clause
  01 spent both of those rounds promising that every promoted fact "resolves to a region of a page
  of a source revision" directly above a paragraph explaining that a document read without regions
  emits no region at all -- the page contradicting itself, with the false half in the larger type.

  So the eight promises are frozen here. This is a weaker kind of test than the body pins below it
  and it is worth saying which kind: it does not know whether a promise is true. It makes changing
  one an edit to this file, where the sentence sits next to the code that has to support it, in a
  diff a reviewer sees. The clauses whose truth can be pinned are pinned underneath.
*/
describe("contract promises", () => {
  const PROMISES: ReadonlyArray<readonly [string, string]> = [
    ["evidence-preserving", "Every promoted fact names the exact source version it was read from, and every region names its page and its box."],
    ["stable-semantic-identity", "The same thing named four ways is one object, or it is left unresolved."],
    ["typed-dependencies", "The edges between knowledge units are typed and carry their own evidence."],
    ["temporal-integrity", "A fact that has been replaced cannot be served as current."],
    ["selective-recompilation", "Two changed pages rebuild what depends on them, not the corpus."],
    ["full-rebuild-equivalence", "A selective result must match a full rebuild, or it does not publish."],
    ["multi-model-verification", "A reader's own confidence is not evidence that it read the page correctly."],
    ["portable-world", "A compiled World leaves as a signed package you can verify without us."],
  ];

  it("publishes exactly the eight promise lines this file was reviewed with", () => {
    expect(CONTRACT_CLAUSES.map((entry) => [entry.id, entry.promise])).toEqual(
      PROMISES.map(([id, promise]) => [id, promise]),
    );
  });

  /*
    Clause 01's promise, against the code that would have to keep it.

    A region is optional twice over. `validateCollectionOcrInput` accepts `regions: undefined` as
    a valid input, and the caller only ever passes regions for an OCR v2 or v3 read (v3 is the
    region-scoped conflict contract, which carries regions as v2 does) -- so a v1 document
    compiles to zero region-bound retrieval units, and since gap-matrix row D7-02 made extraction
    per region, to zero Claim nodes as well. What is true of *every* promoted fact is the version
    it was read from: the Claim node's only evidence id is keyed by documentId + versionKey, and
    versionKey is checked against the sha256 of the bytes. The promise says that, and may not say
    more.

    The substring-match caveat that used to stand here went with D7-02: a claim is emitted by the
    region it was read from and carries that binding, so a sentence spanning a region boundary is
    no longer a claim matched to nothing. Both compile paths now read "absent" through one shared
    helper, `regionsOrNone`, which D7-03 added after finding that the production wire read it as
    "invent a page-1 region covering the whole document".
  */
  it("promises a source version for every fact and a region only where one exists", () => {
    const compiler = read("./collection-compiler.ts");
    // Regions are optional at validation, and absent entirely from a v1 read.
    expect(compiler).toContain("if (input.regions !== undefined) {");
    expect(compiler).toContain("for (const region of regionsOrNone(input)) {");
    expect(read("./collection-compile-run.ts"))
      .toContain('regions: json.schemaVersion === "tavonel.ocr_result.v2" || json.schemaVersion === "tavonel.ocr_result.v3" ? json.regions : undefined');
    // A claim's evidence is a whole document version; the page and box live on the region.
    expect(compiler).toContain('const evidenceId = stableId("evidence", input.documentId, input.versionKey)');
    expect(compiler).toContain('nodes.push({ id: claimId, kind: "Claim", label: claim, documentId: input.documentId, evidenceIds: [evidenceId] });');
    expect(compiler).toContain("pageNumber1: region.pageNumber1");
    expect(compiler).toContain("bbox1000: region.bbox1000");
    expect(compiler).toContain("`sha256:${input.versionKey.toLowerCase()}`");

    const promise = clause("evidence-preserving").promise.toLowerCase();
    for (const overclaim of ["resolves to a region", "region of a page of a source revision"]) {
      expect(promise, `the promise claims every fact "${overclaim}", which an OCR v1 read does not produce`)
        .not.toContain(overclaim);
    }
    expect(promise, "the promise no longer names the binding that does hold for every fact")
      .toContain("exact source version");
  });

  /*
    No sentence a visitor reads may name a tool only this repository can run.

    The page told a reader to run `pnpm verify:export` against a downloaded archive. That script
    is `scripts/verify-signed-export.mjs` in the private site repository: it was not in the
    package, not in `public/developer/`, and not a command in the published CLI. It was the only
    pnpm script named in the visible copy of any page in this app, so it was not a convention a
    reader would discount -- it was an instruction that fails. The `evidence` field is exempt on
    purpose: it is declared as a pointer into this repository, and "WHERE TO CHECK IT" is
    addressed to someone reading the source, not to someone holding a zip.

    The rule survives; its second half inverted. Audit 2026-09-11 M07/R4-03 found /docs/cli
    telling every reader to run two scripts that existed only here, which is the same failure on
    a different page. Both verifiers are now published downloads, so what this asserts is that
    they are there -- and the pnpm ban stands, because `pnpm verify:export` is still not a
    command anyone outside this repository has.
  */
  it("names no repository-only script in a sentence addressed to a reader", () => {
    for (const entry of CONTRACT_CLAUSES) {
      expect(entry.promise, `${entry.name} promises a command a reader cannot run`).not.toMatch(/\bpnpm\s/);
      expect(entry.body, `${entry.name} tells a reader to run a repository script`).not.toMatch(/\bpnpm\s/);
    }
    expect(stripComments(read("../app/product/continuous-knowledge/page.tsx")), "the page names a pnpm script")
      .not.toMatch(/\bpnpm\s/);

    // And the verifier a holder is told to run is now one a holder can actually download.
    const shipped = readdirSync(resolve(import.meta.dirname, "../public/developer"));
    expect(shipped.filter((file) => file.toLowerCase().includes("verify")).sort())
      .toEqual(["tavonel-verify-answer.mjs", "tavonel-verify-export.mjs", "tavonel-verify-package.mjs", "tavonel-verify-roundtrip.py"]);
    expect(read("../public/developer/tavonel-cli.mjs")).not.toContain("verify:export");
    expect(read("./collection-download.ts"), "the archive no longer writes the README the clause describes")
      .toContain("Verify manifest/export-manifest.json against signatures/export-manifest.ed25519.json");
  });

  /*
    The published verifier is the repository's verifier, byte for byte.

    Two copies of a checker is how a checker rots: the repository's runs in CI, the customer's
    runs on the download, and the day they differ nobody finds out from either one. So the
    published file is a copy rather than a port, and this asserts the copy. When it fails, the
    fix is to re-copy and re-pin, never to edit the public file:

      cp scripts/verify-signed-export.mjs public/developer/tavonel-verify-export.mjs
      cp scripts/compiled-world/validate.mjs public/developer/tavonel-verify-package.mjs
      # then write the sha256 of each into public/developer/channel.json

    Every import is asserted to be a `node:` built-in, because a verifier whose first step is
    `pnpm install` is not one a customer on a clean machine can run -- which was the defect.
  */
  it("publishes the two verifiers as byte-identical, dependency-free, sha256-pinned downloads", () => {
    const channel = JSON.parse(read("../public/developer/channel.json")) as {
      assets: Record<string, { url: string; sha256: string }>;
    };
    const published = {
      verifyExport: ["tavonel-verify-export.mjs", "../scripts/verify-signed-export.mjs"],
      verifyPackage: ["tavonel-verify-package.mjs", "../scripts/compiled-world/validate.mjs"],
      verifyRoundtrip: ["tavonel-verify-roundtrip.py", "../scripts/compiled-world/verify-external-roundtrip.py"],
    } as const;

    for (const [key, [filename, origin]] of Object.entries(published)) {
      const source = read(`../public/developer/${filename}`);
      expect(source, `${filename} has drifted from ${origin}`).toBe(read(origin));
      expect(channel.assets[key]?.url).toBe(`https://tavonel.com/developer/${filename}`);
      expect(channel.assets[key]?.sha256, `${filename} is not pinned to its own bytes in channel.json`)
        .toBe(`sha256:${createHash("sha256").update(readFileSync(resolve(import.meta.dirname, `../public/developer/${filename}`))).digest("hex")}`);
      if (!filename.endsWith(".mjs")) continue;
      for (const match of source.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gm)) {
        expect(match[1], `${filename} imports ${match[1]}, which a downloaded file cannot resolve`)
          .toMatch(/^node:/);
      }
    }

    /*
      The Python verifier's one third-party import is optional by construction.

      rdflib is a better Turtle parser than the one in that file and is not a dependency a
      customer should have to install to check a download, so it is imported inside a try and
      its absence is printed as a check that did not run. Asserted here because the failure
      mode -- someone hoisting the import to the top during a tidy-up -- turns the verifier into
      one that refuses to start on a clean machine, which is the defect this whole item is about.
    */
    const roundtrip = read("../public/developer/tavonel-verify-roundtrip.py");
    for (const match of roundtrip.matchAll(/^import\s+(\S+)/gm)) {
      expect(
        ["argparse", "csv", "io", "json", "os", "sqlite3", "sys", "zipfile"],
        `tavonel-verify-roundtrip.py imports ${match[1]} at module scope`,
      ).toContain(match[1]);
    }
    expect(roundtrip, "rdflib must be imported inside a guarded branch, not at module scope")
      .toMatch(/try:\n {8}import rdflib/);
    expect(roundtrip).toContain("except ImportError:");
    expect(roundtrip, "a skipped check must never read as a pass")
      .toContain("This check did not pass -- it did not run.");
  });

  /*
    Does the published verifier verify? Run it, on a real archive, from the public copy.

    M07's completion bar is evidence that a machine holding only the public downloads can check
    both halves of an export. The archive here is compiled by `compileCollectionCandidate` from
    two small sources and packaged by the same `buildSignedCollectionZip` a customer download goes
    through, signed with a throwaway key, and handed to the files that are served from /developer
    -- not to the repository scripts. Nothing in the archive is hand-written.

    Two small sources rather than the /explore sample on purpose: the sample compiles five real
    SEC filings on import and costs a minute and a half, which is a minute and a half added to
    every run of the whole suite for no extra coverage of the verifiers. `collection-download.
    test.ts` uses the same two-source fixture for the same reason.

    The failure paths are asserted too, because a verifier that cannot fail is a verifier that
    does not work: the wrong trusted fingerprint is rejected, and running the package validator
    with no arguments exits non-zero rather than printing nothing and passing. That last one is
    not hypothetical -- the repository copy detected "am I the CLI" by matching its own path, so
    the renamed public copy would have loaded, checked nothing and exited 0.

    This is also the only coverage of the archive reader in the package validator, which is the
    path a customer hits and the one nothing exercised while fflate did the reading.
  */
  it("verifies a real signed archive using only the published downloads", async () => {
    const { compileCollectionCandidate } = await import("./collection-compiler");
    const { buildSignedCollectionZip, validateDownloadableCollectionArtifact } = await import("./collection-download");
    const { createExportSigner } = await import("./export-signing");

    const keys = generateKeyPairSync("ed25519");
    const signer = createExportSigner({
      keyId: "devx-published-verifier-probe",
      privateKeyPkcs8DerBase64: keys.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    });
    if (!signer) throw new Error("the export signer refused a freshly generated Ed25519 key");

    const source = (documentId: string, versionKey: string, text: string) => {
      const key = `immutable/pilot-devx/pilot-devx/${documentId}/${versionKey}/sanitized.pdf`;
      return {
        documentId,
        versionKey,
        sanitizedKey: key,
        ocrJsonKey: `immutable/pilot-devx/pilot-devx/${documentId}/${versionKey}/ocr.json`,
        pageCount: 1,
        text,
        inputSha256: `sha256:${versionKey}`,
        sourceImmutableKey: key,
        regions: [{
          regionId: `${documentId}-p1-b1`,
          pageIndex0: 0,
          pageNumber1: 1,
          order: 0,
          blockType: "paragraph" as const,
          text,
          bbox1000: [80, 120, 920, 320] as [number, number, number, number],
          confidence: 0.99,
          authority: "contractual" as const,
        }],
      };
    };
    const compiled = compileCollectionCandidate([
      source("doc-one", "a".repeat(64), "Quarterly revenue increased after the reviewed policy change."),
      source("doc-two", "b".repeat(64), "Security research documented access control evidence."),
    ]);
    const candidate = {
      ...compiled,
      coreExecution: {
        status: "completed",
        runtime: "tavonel-foundation-core-deterministic-v1",
        receipt: { requestId: "devx-verifier-probe", outputSha256: compiled.manifestDigest, candidatePromotion: false },
      },
    };

    const artifact = validateDownloadableCollectionArtifact(candidate, compiled.collectionId);
    if (!artifact) throw new Error("the compiled candidate is not a downloadable artifact");
    const signed = buildSignedCollectionZip(artifact, signer);

    const directory = mkdtempSync(join(tmpdir(), "tavonel-devx-verify-"));
    const archivePath = join(directory, "world.zip");
    writeFileSync(archivePath, signed.archive);
    const asset = (name: string) => resolve(import.meta.dirname, `../public/developer/${name}`);
    const run = (args: string[]) => spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120_000 });

    try {
      const exportOk = run([asset("tavonel-verify-export.mjs"), "--archive", archivePath, "--trusted-fingerprint", signer.publicKeySpkiSha256]);
      expect(exportOk.status, exportOk.stderr).toBe(0);
      expect(JSON.parse(exportOk.stdout)).toEqual(expect.objectContaining({
        ok: true,
        collectionId: compiled.collectionId,
        keyId: "devx-published-verifier-probe",
      }));

      const wrongKey = run([asset("tavonel-verify-export.mjs"), "--archive", archivePath, "--trusted-fingerprint", `sha256:${"0".repeat(64)}`]);
      expect(wrongKey.status).toBe(1);
      expect(wrongKey.stderr).toContain("trusted fingerprint");

      const packageOk = run([asset("tavonel-verify-package.mjs"), "--package", archivePath, "--require-signature", "--json"]);
      expect(packageOk.status, `${packageOk.stdout}${packageOk.stderr}`).toBe(0);
      const report = JSON.parse(packageOk.stdout) as { ok: boolean; files: number; errors: unknown[] };
      expect(report).toEqual(expect.objectContaining({ ok: true, errors: [] }));
      expect(report.files).toBeGreaterThan(10);

      const usage = run([asset("tavonel-verify-package.mjs")]);
      expect(usage.status, "the published validator ran with no arguments and reported nothing").toBe(2);
      expect(usage.stderr).toContain("tavonel-verify-package.mjs --package");

      /*
        The external round trip, when there is a Python to run it with.

        This asserts the claim /docs/cli makes about tavonel-verify-roundtrip.py: the CSV loads
        into SQLite and the ids come back out, and the three formats agree on the id set. The
        failure path is asserted on the same archive with one relationship rewritten to point at
        an id that is not in nodes.csv, because a round-trip check that cannot fail proves
        nothing about the one that passed.

        No Python on the runner is a loud skip, never a quiet pass: Node is a hard requirement of
        this repository and Python 3.12 is a documented requirement of two published assets, so a
        machine without it can still run everything else here.
      */
      const interpreter = ["py", "python3", "python"]
        .find((name) => spawnSync(name, ["--version"], { encoding: "utf8" }).status === 0);
      if (!interpreter) {
        console.warn("SKIPPED: no Python interpreter on PATH, so tavonel-verify-roundtrip.py was not run");
      } else {
        const roundtrip = (pkg: string) => spawnSync(
          interpreter,
          [asset("tavonel-verify-roundtrip.py"), "--package", pkg, "--json"],
          { encoding: "utf8", timeout: 120_000 },
        );
        const ok = roundtrip(archivePath);
        expect(ok.status, `${ok.stdout}${ok.stderr}`).toBe(0);
        const receipt = JSON.parse(ok.stdout) as {
          ok: boolean;
          sqlite: { nodes: number; relationships: number };
          jsonld: { subjects: number };
          turtle: { triples: number };
        };
        expect(receipt.ok).toBe(true);
        expect(receipt.sqlite.nodes).toBeGreaterThan(0);
        expect(receipt.sqlite.relationships).toBeGreaterThan(0);
        expect(receipt.jsonld.subjects).toBe(receipt.sqlite.nodes);
        expect(receipt.turtle.triples).toBeGreaterThan(receipt.sqlite.nodes);

        const brokenPath = join(directory, "broken");
        for (const file of artifact.package.files) {
          const target = join(brokenPath, file.path);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(
            target,
            file.path === "graph/relationships.csv"
              ? file.content.replace(/topic-[a-f0-9]{32}/, `topic-${"0".repeat(32)}`)
              : file.content,
          );
        }
        const broken = roundtrip(brokenPath);
        expect(broken.status, "a relationship pointing at a missing id was accepted").toBe(1);
        expect(broken.stderr).toContain("SQL cannot find in nodes.csv");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    // Compiling the explore sample and running several child processes does not fit the 5 s default.
  }, 300_000);

  /*
    A declared size is a claim, and a downloaded archive is hostile until it has been checked.

    Every other ZIP bound in these three verifiers reads the central directory: the entry count,
    the declared per-entry sizes, their sum, every path. None of that constrains what a deflate
    stream actually produces -- an entry may declare sixty-four bytes and inflate to gigabytes.
    So each verifier caps the decompression itself at the size the directory declared, and a
    stream that keeps going is refused with the same message and the same exit code as any other
    directory mismatch. The two `.mjs` readers are ours and needed the cap added; the Python one
    reads through `zipfile`, which caps at the declared size already -- measured below, not
    assumed, because "the standard library handles it" is exactly the sentence that is wrong half
    the time.

    What this test shows, and what it cannot. The refusal is exercised for real, on a hand-built
    archive whose single entry declares 64 bytes and inflates to 128 MiB. It does not
    *discriminate* the bound from its absence: at 128 MiB an unbounded inflate lands on the same
    size comparison with the same message, and the size where the two genuinely diverge -- past
    `buffer.kMaxLength` -- is not a size any unit test should allocate. The bound itself is
    therefore pinned by reading the published bytes: no inflate call in a published verifier may
    run without a ceiling. Both halves are needed here; neither is sufficient alone.
  */
  it("refuses a ZIP entry that inflates past the size its directory declares", () => {
    const asset = (name: string) => resolve(import.meta.dirname, `../public/developer/${name}`);

    for (const name of ["tavonel-verify-export.mjs", "tavonel-verify-package.mjs"]) {
      const source = read(`../public/developer/${name}`);
      const calls = [...source.matchAll(/inflateRawSync\([^)]*/g)].map((match) => match[0]);
      expect(calls.length, `${name} does not inflate anything any more`).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call, `${name} inflates without a ceiling: ${call}`).toContain("maxOutputLength");
      }
    }

    /*
      One entry, method 8, 128 MiB of zeros, and a central directory that swears it is 64 bytes.

      The CRC is the CRC of the 64 bytes the record claims, not of the 128 MiB the stream holds.
      Neither .mjs reader checks a CRC at all, but `zipfile` checks one at the point it stops
      reading -- so a zero CRC here would have the Python verifier refuse the archive for the
      wrong reason and leave the mismatch under test unexercised. An attacker writes this CRC too.
    */
    const payload = deflateRawSync(Buffer.alloc(128 * 1024 * 1024));
    const truncatedCrc = crc32(Buffer.alloc(64));
    const name = Buffer.from("manifest/export-manifest.json", "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(truncatedCrc, 14);
    local.writeUInt32LE(payload.byteLength, 18);
    local.writeUInt32LE(64, 22);
    local.writeUInt16LE(name.byteLength, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(truncatedCrc, 16);
    central.writeUInt32LE(payload.byteLength, 20);
    central.writeUInt32LE(64, 24);
    central.writeUInt16LE(name.byteLength, 28);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(central.byteLength + name.byteLength, 12);
    eocd.writeUInt32LE(local.byteLength + name.byteLength + payload.byteLength, 16);
    const archive = Buffer.concat([local, name, payload, central, name, eocd]);

    const directory = mkdtempSync(join(tmpdir(), "tavonel-zip-bomb-"));
    try {
      const archivePath = join(directory, "lying.zip");
      writeFileSync(archivePath, archive);
      const run = (args: string[]) => spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120_000 });

      const exportRun = run([asset("tavonel-verify-export.mjs"), "--archive", archivePath, "--trusted-fingerprint", `sha256:${"0".repeat(64)}`]);
      expect(exportRun.status, "a lying directory record was accepted").toBe(1);
      expect(exportRun.stderr).toContain("size disagrees with its directory record");

      const packageRun = run([asset("tavonel-verify-package.mjs"), "--package", archivePath]);
      expect(packageRun.status, "a lying directory record was accepted").toBe(1);
      expect(packageRun.stderr).toContain("size disagrees with its directory record");

      /*
        The Python verifier needs no cap of its own, and this is the measurement that says so.

        `zipfile` bounds decompression by the directory record already: CPython's
        `ZipExtFile._read1` decrements `_left` by what it produced and sets `_eof` the moment it
        reaches zero, so `ZipFile.read` on this entry returns the 64 bytes the record declares
        and the remaining 128 MiB of the deflate stream is never produced. The first assertion
        below is that measurement, taken from the interpreter on this machine rather than from
        the documentation -- 64, not 134217728. The second is the verifier's own behaviour on the
        same archive: it reads the truncated 64 bytes, finds no package in them, and refuses.

        A `len(raw) != info.file_size` guard was written here first and then deleted: with the
        bound in `zipfile`, it can never fire, and a check that cannot fail is a claim of
        protection that is not being provided.
      */
      const interpreter = ["py", "python3", "python"]
        .find((candidate) => spawnSync(candidate, ["--version"], { encoding: "utf8" }).status === 0);
      if (!interpreter) {
        console.warn("SKIPPED: no Python interpreter on PATH, so the bounded ZIP read was not measured");
      } else {
        const produced = spawnSync(interpreter, [
          "-c",
          "import sys, zipfile;"
          + " a = zipfile.ZipFile(sys.argv[1]);"
          + " print(len(a.read(a.infolist()[0])))",
          archivePath,
        ], { encoding: "utf8", timeout: 120_000 });
        expect(produced.status, produced.stderr).toBe(0);
        expect(produced.stdout.trim(), "zipfile produced more than the directory record declared").toBe("64");

        const pythonRun = spawnSync(interpreter, [asset("tavonel-verify-roundtrip.py"), "--package", archivePath], { encoding: "utf8", timeout: 120_000 });
        expect(pythonRun.status, "a 64-byte fragment was accepted as a package").toBe(1);
        expect(pythonRun.stderr).toContain("package is missing");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  /*
    What is left of the portable-world promise once the tool is gone.

    "A signed package you can verify without us" survives only because the archive carries the
    public key the signature was made with and states the algorithm. Both are asserted here, so
    the promise fails with the thing that supports it rather than outliving it.
  */
  it("keeps the archive self-describing enough for the offline check it promises", () => {
    const download = read("./collection-download.ts");
    expect(download).toContain("Every listed file was SHA-256 checked, then the exact export manifest bytes were signed with Ed25519.");
    expect(download).toContain('entries["signatures/export-manifest.ed25519.json"]');
    // The signature object carries the key, not only its fingerprint -- otherwise "without us"
    // would require our endpoint to perform the check at all, rather than to pin the key.
    expect(read("./export-signing.ts")).toContain("publicKeySpkiDerBase64");

    const body = clause("portable-world").body;
    expect(body).toContain("Ed25519");
    expect(body).toContain("EXPORT_SIGNER_NOT_CONFIGURED");
    expect(read("../app/api/collections/[id]/download/route.ts")).toContain("EXPORT_SIGNER_NOT_CONFIGURED");
  });
});

/*
  The three surfaces that say whether this route is public, and the one this lane cannot reach.

  The lane specification asks for the page in the sitemap. A previous revision instead withdrew
  the sitemap row and put `robots: { index: false }` on the page, so that the page would agree
  with the `Disallow: /product/continuous-knowledge` that `app/robots.ts` has carried since this
  route was a `notFound()` stub -- and reported that as three surfaces agreeing. Two of the three
  cannot both act: a crawler that obeys the disallow never fetches the page and never reads its
  meta tag, while `/product` -- indexed, in the sitemap -- keeps publishing a plain link to the
  URL, which is how a bare URL with no title lands in a result page.

  This test holds the two surfaces this lane owns. The third, `app/robots.ts`, belongs to no lane
  in this campaign and is deliberately not asserted here: pinning a line someone else has to
  delete would make the correct fix fail this file.
*/
describe("the crawl surface for the contract route", () => {
  const ROUTE = "/product/continuous-knowledge";

  /*
    V34 (D33 §1.1): `/product/continuous-knowledge` answers 308 to `/changes`, so the sitemap lists the
    destination and not the source. The page file this block reads stays in the tree until batch A has
    moved its content to `app/changes` and `components/v34/routes/changes`; the reads below follow it then.
  */
  it("lists the route's destination in the sitemap, as the lane specification requires, and not the 308 source", async () => {
    const { default: sitemap } = await import("@/app/sitemap");
    const paths = sitemap().map((entry) => new URL(entry.url).pathname);
    expect(paths).toContain("/changes");
    expect(paths).not.toContain(ROUTE);
    // Explicit limit, re-derived from a measurement, not raised to go green. Importing `@/app/sitemap` runs one
    // whole-history `git log` (app/sitemap.ts), so the case costs a git traversal, not a unit of logic.
    // Measured 2026-11-18, this case alone (receipts/WO-CI-26/idle.txt, loaded.txt): idle (heavy lock held) 0.93-0.98 s
    // over 5 runs; while another lane's `next build` ran 35.8 s (cold first run), then 2.9, 1.9, 1.3, 1.0 s. Inside the
    // whole suite it took 32.8 s (receipts/joint-ci-chrome/summary.txt:26). Limit = 110 s, 3x the slowest (35.8 s).
  }, 110_000);

  it("makes no noindex claim the crawler that reaches this page could act on", () => {
    // Stripped, because the comment above the metadata explains the field that used to be here.
    const page = stripComments(read("../app/product/continuous-knowledge/page.tsx"));
    expect(page, "the page is in the sitemap and noindex at once")
      .not.toMatch(/robots:\s*\{[^}]*index:\s*false/);
    expect(page).toContain(`canonical: "${ROUTE}"`);
    expect(page).toContain(`openGraph: { url: "${ROUTE}", type: "website", siteName: "TAVONEL" }`);
  });

  it("is linked from the product index, which is what makes the disallow line matter", () => {
    expect(read("../app/product/page.tsx")).toContain(ROUTE);
  });
});

/*
  The drawing has to agree with the clause list it illustrates.

  A flowchart is the one element a reader looks at instead of reading eight paragraphs, so a
  stage drawn solid under a legend that reads "RUNS TODAY" is a stronger claim than
  any sentence on the page. Each stage belongs to a clause; a stage whose clause is graded a
  direction may not be drawn as built. The diagram is a component, and vitest only collects
  `lib/**`, so it is read as text -- which is enough, because the states are literals.
*/
describe("compiler contract diagram", () => {
  const DIAGRAM = read("../components/compiler-contract-diagram.tsx");

  /** Which clause each drawn stage is an illustration of. Stages absent from the map stand alone. */
  const STAGE_CLAUSE: Record<string, string> = {
    "semantic-diff": "selective-recompilation",
    "dependency-impact": "selective-recompilation",
    preserved: "selective-recompilation",
    recompiled: "selective-recompilation",
    equivalence: "full-rebuild-equivalence",
    pass: "full-rebuild-equivalence",
    refuse: "full-rebuild-equivalence",
    "previous-world": "full-rebuild-equivalence",
  };

  // `title:` is what separates a stage entry from an edge entry; both carry an id and a state.
  const stages = [...DIAGRAM.matchAll(/\{ id: "([a-z-]+)", title: .*?state: "(built|direction)"/g)]
    .map(([, id, state]) => ({ id: id!, state: state! }));

  it("draws the ten stages of the contract", () => {
    expect(stages.map((entry) => entry.id)).toEqual([
      "source-change",
      "semantic-diff",
      "dependency-impact",
      "preserved",
      "recompiled",
      "equivalence",
      "pass",
      "refuse",
      "new-world",
      "previous-world",
    ]);
  });

  it("never draws a stage as built that its own clause grades a direction", () => {
    for (const entry of stages) {
      const owning = STAGE_CLAUSE[entry.id];
      if (!owning || entry.state !== "built") continue;
      expect(
        clause(owning).state,
        `the drawing shows "${entry.id}" as running here while clause "${owning}" is a direction`,
      ).not.toBe("direction");
    }
  });

  /*
    Only two stages run, and the deployment is the reason.

    `lib/pipeline.ts` compiles in four stages and none of them is a diff or an impact resolver,
    and `lib/world-version-diff.ts` compares two worlds that have both already been compiled in
    full. If either changes, this fails and the drawing is re-derived rather than left behind.
  */
  it("draws as built only the two stages this deployment executes", () => {
    expect(stages.filter((entry) => entry.state === "built").map((entry) => entry.id))
      .toEqual(["source-change", "new-world"]);

    const pipeline = read("./pipeline.ts");
    expect(pipeline).toContain('export type StageKey = "quarantine" | "sanitize" | "read" | "compile"');
    expect(read("./world-version-diff.ts")).toContain("derived from two compiled read models");
  });

  it("carries a solid route from the source change to the new World, because a full recompile is what runs", () => {
    expect(DIAGRAM).toContain('{ id: "full-recompile", d: bypass(), state: "built" }');
    expect(DIAGRAM).toContain("FULL RECOMPILE");
    // Every other edge is the contract, not the code path.
    const edges = [...DIAGRAM.matchAll(/\{ id: "([^"]+)", d: [a-z]+\([^)]*\), state: "(built|direction)" \}/g)]
      .map(([, id, state]) => ({ id: id!, state: state! }));
    expect(edges.filter((edge) => edge.state === "built").map((edge) => edge.id)).toEqual(["full-recompile"]);
  });

  it("says in its own description how many stages are solid, and why", () => {
    expect(DIAGRAM).toContain("Two stages are drawn");
    expect(DIAGRAM).toContain("rebuilds the whole collection it is given");
  });
});

describe("portable world formats", () => {
  /*
    Every format named on the page is a path the compiler writes.

    The list on a product page and the list the compiler emits are exactly the two things that
    drift, so the page's list is checked against the emitter rather than against the README.
  */
  it("names only paths the collection compiler actually writes", () => {
    const compiler = read("./collection-compiler.ts");
    for (const [, paths] of PACKAGE_FORMATS) {
      for (const path of paths.split(", ")) {
        const literal = path.replace("obsidian/Sources/*.md", "obsidian/Sources/");
        expect(compiler, `${path} is offered on the page but not written by the compiler`).toContain(literal);
      }
    }
  });

  it("offers the six formats the signed archive documents", () => {
    expect(PACKAGE_FORMATS.map(([name]) => name)).toEqual([
      "JSON",
      "Turtle",
      "JSON-LD",
      "CSV",
      "JSON Lines",
      "Markdown",
    ]);
  });
});

describe("interoperability standards", () => {
  it("describes the published MCP tool count from the server's tool list", () => {
    const mcp = INTEROP_STANDARDS.find((entry) => entry.name === "MCP");
    expect(mcp?.note).toContain(`${MCP_TOOL_COUNT_WORD} tools`);
  });

  it("lists the nine standards of the interoperability section", () => {
    expect(INTEROP_STANDARDS.map((entry) => entry.name)).toEqual([
      "RDF",
      "Turtle",
      "JSON-LD",
      "OWL 2",
      "SHACL",
      "PROV-O",
      "OpenLineage",
      "OpenAPI",
      "MCP",
    ]);
  });

  /*
    A standard is "demonstrated" only when a compile emits it.

    OWL 2, SHACL, PROV-O and OpenLineage are vocabularies this product references or intends to
    speak; none of the four is produced by the emitter. Naming them next to Turtle without that
    distinction is how a reader comes away believing nine standards are supported.
  */
  it("marks as emitted only the standards the compiler writes today", () => {
    const emitted = INTEROP_STANDARDS.filter((entry) => entry.state === "demonstrated").map((entry) => entry.name);
    expect(emitted).toEqual(["RDF", "Turtle", "JSON-LD", "OpenAPI", "MCP"]);

    const compiler = read("./collection-compiler.ts");
    expect(compiler).toContain("ontology/knowledge.ttl");
    expect(compiler).toContain("ontology/knowledge.jsonld");
    expect(compiler).not.toContain("shacl");
    expect(compiler).not.toContain("OpenLineage");
  });

  it("does not let PROV-O be read as an emitted provenance graph", () => {
    const provo = INTEROP_STANDARDS.find((entry) => entry.name === "PROV-O")!;
    expect(provo.state).toBe("direction");
    expect(provo.note).toContain("not emitted");
    // The reference the note describes is real, and is what the note is careful about.
    expect(read("./collection-compiler.ts")).toContain("prov#wasDerivedFrom");
  });

  it("gives every standard a note that says what is and is not there", () => {
    for (const entry of INTEROP_STANDARDS) {
      expect(entry.note.length, `${entry.name} has no note`).toBeGreaterThan(60);
    }
  });
});
