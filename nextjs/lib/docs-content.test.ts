import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_ERROR_CODES, API_ERROR_GROUPS } from "./api-error-codes";
import { API_VERSION } from "./api-version";
import { COMPILE_MAX_DOCUMENTS, COMPILE_MIN_DOCUMENTS, CORPUS_MAX_DOCUMENTS } from "./compile-limits";
import { DEVELOPER_SCOPES } from "./developer-contracts";
import { COOKBOOKS } from "./cookbook-content";
import { DOCS_GROUPS, DOCS_SECTIONS, DOCS_VERSION, docsSearchIndex, findDocsSection } from "./docs-content";
import { curlFor, pythonFor, readDocsEndpoints, snippetFor, SNIPPET_LANGUAGES, typescriptFor } from "./docs-endpoints";
// The docs table is checked against the tool list of the server people actually download.
import { TOOLS as MCP_TOOLS } from "../public/developer/tavonel-mcp.mjs";
import { REMOTE_MCP_ERROR_CODES } from "./remote-mcp-errors";

/*
  Documentation that cannot drift from the product.

  The failure this guards has happened twice in this repository already, both times quietly:
  the published OpenAPI document said the compile floor was two documents after the product
  moved to one, and the workspace printed an archive ceiling the browser it was printed in
  would have refused. Both were transcriptions of a number that then moved.

  So nothing in `docs-content.ts` writes a limit, a scope or an endpoint shape. It imports the
  constants and it names operation ids, and these tests fail when a name stops resolving or a
  figure stops matching. What they cannot check is whether the prose is true; that is a person's
  job, and `DOCS_REVIEWED` is where they record having done it.
*/

type DocsEndpointLike = Awaited<ReturnType<typeof readDocsEndpoints>> extends Map<string, infer T> ? T : never;

const IA_FROM_MASTERPLAN = [
  "quickstart",
  "concepts",
  "authentication",
  "files-and-formats",
  "upload",
  "collections-and-compile",
  "run-events",
  "review",
  "world-api",
  "search",
  "ask",
  "connections",
  "exports",
  "mcp",
  "cli",
  "billing-and-limits",
  "errors",
  "security",
  "changelog",
];

describe("the information architecture", () => {
  it("covers every section masterplan 13.6 requires", () => {
    const slugs = DOCS_SECTIONS.map((section) => section.slug);
    for (const required of IA_FROM_MASTERPLAN) {
      expect(slugs, `missing docs section: ${required}`).toContain(required);
    }
  });

  it("publishes a dedicated ontology-output guide with format and grounding boundaries", () => {
    const section = findDocsSection("ontology-output");
    expect(section).not.toBeNull();
    const text = JSON.stringify(section);
    expect(text).toContain("ontology/knowledge.jsonld");
    expect(text).toContain("ontology/knowledge.ttl");
    expect(text).toContain("OWL/TBox");
    expect(text).toContain("urn:tavonel:<id>");
    expect(text).toContain("provenance");
  });

  it("has no section that is not reachable and no duplicate slug", () => {
    const slugs = DOCS_SECTIONS.map((section) => section.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const slug of slugs) expect(findDocsSection(slug)).not.toBeNull();
    expect(findDocsSection("not-a-section")).toBeNull();
  });

  it("puts every section in a group the index renders", () => {
    for (const section of DOCS_SECTIONS) {
      expect(DOCS_GROUPS, section.slug).toContain(section.group);
    }
  });

  /*
    The regroup, pinned per section rather than per group.

    The assertion above passes for any grouping at all, including the four that split by
    implementation surface and put "what files can I send" under Operations and "how do I send
    one" under API. This one names where each of the twenty-two sections belongs and in what
    order the index prints it, so moving a section is a deliberate edit here and not a silent
    reshuffle of the documentation a reader has learned.

    Slugs are deliberately not part of the expectation's shape: the group field is the only
    thing this campaign changed, and a renamed slug is a broken URL that fails the
    reachability test above.
  */
  it("groups the sections by what the reader is trying to do", () => {
    const expected: Record<string, string[]> = {
      "Getting started": ["quickstart", "concepts", "authentication"],
      "Input and compile": ["files-and-formats", "upload", "collections-and-compile", "run-events", "review"],
      "World and questions": ["world-api", "search", "ask", "exports"],
      "External AI": ["use-with-ai", "ontology-output", "mcp", "cli", "integration-recipes"],
      "Operations and errors": ["connections", "billing-and-limits", "errors", "security", "changelog"],
    };
    expect([...DOCS_GROUPS]).toEqual(Object.keys(expected));
    for (const group of DOCS_GROUPS) {
      const rendered = DOCS_SECTIONS.filter((section) => section.group === group).map((section) => section.slug);
      expect(rendered, group).toEqual(expected[group]);
    }
    // And nothing fell out of the five while the per-group lists still matched.
    expect(Object.values(expected).flat()).toHaveLength(DOCS_SECTIONS.length);
  });

  /*
    BA-185/201. Every section had zero subheadings, which is three defects wearing one coat: no
    visible structure in a 1,100-word page, no anchor for anyone to link to, and no material for
    an "On this page" rail -- which then indexed code captions because that was all it had.

    What this pins is the shape, not the wording. A section long enough to need dividing has
    three to six of them; a heading is never the last block, because a jump link that lands on a
    blank space is worse than no jump link; and no two headings inside one section repeat, since
    the anchor id is derived from the text.

    The two sections under four blocks are the ones BA-187 says should be merged into a
    neighbour. Headings would not fix a 44-word page, so they are not required to carry three.
  */
  it("divides every substantial section into subheadings that each carry something", () => {
    for (const section of DOCS_SECTIONS) {
      const headings = section.blocks.filter((block) => block.kind === "heading");
      const texts = headings.map((block) => (block.kind === "heading" ? block.text : ""));
      expect(new Set(texts).size, `${section.slug}: two subheadings with the same text collide on one anchor`)
        .toBe(texts.length);
      /*
        Was a flat ceiling of six, which is the right idea measured against the wrong thing.

        The defect it was written for is a page that is all headings -- an outline someone
        stopped writing. Six was a good proxy while every section was prose. It stopped being
        one when the G3 remediation turned Errors into eleven grouped tables, Connections into
        seven documented operations and Concepts into ten defined terms: those pages are longer
        because they answer more, not because they were left as a skeleton.

        So the rule is the property rather than the proxy. Every heading has to carry at least
        one block on average; a page whose headings outnumber its content is still an outline
        and still fails.
      */
      expect(headings.length * 2, `${section.slug}: more headings than content is an outline, not a page`)
        .toBeLessThanOrEqual(section.blocks.length);
      expect(section.blocks.at(-1)?.kind, `${section.slug}: a heading with nothing under it`).not.toBe("heading");
      if (section.blocks.length - headings.length < 4) continue;
      expect(headings.length, `${section.slug}: a section this long needs at least three subheadings`)
        .toBeGreaterThanOrEqual(3);
    }
    // And the check cannot go blind: some section has to carry them.
    expect(DOCS_SECTIONS.flatMap((section) => section.blocks).filter((block) => block.kind === "heading").length)
      .toBeGreaterThan(40);
  });

  /*
    BA-189. Steps 1-4 and 6-7 were six full-height figures -- bash, Python, TypeScript, twice --
    on a page that was 5,176px tall and about 4,000px of code. They are two tab groups now, which
    is the control the endpoint blocks on the same page already used.

    What this pins is that the three languages stayed together and stayed three: a tab group that
    lost a language, or a language that escaped back into a figure of its own, both fail here.
  */
  it("offers the quickstart's three languages as tabs rather than six figures", () => {
    const quickstart = DOCS_SECTIONS.find((section) => section.slug === "quickstart")!;
    const groups = quickstart.blocks.filter((block) => block.kind === "snippets");
    expect(groups.length, "the two step groups are one tab group each").toBe(2);
    for (const group of groups) {
      if (group.kind !== "snippets") continue;
      expect(group.items.map((item) => item.label)).toEqual(["cURL", "Python", "TypeScript"]);
      for (const item of group.items) expect(item.body.length, group.label + "/" + item.label).toBeGreaterThan(80);
    }
    expect(
      quickstart.blocks.filter((block) => block.kind === "code"),
      "a language back in a figure of its own is three times the page again",
    ).toEqual([]);
  });

  it("gives every section a summary long enough to be a description (SEO audit P3-4: at least 70 characters)", () => {
    for (const section of DOCS_SECTIONS) {
      expect(section.summary.length, section.slug).toBeGreaterThanOrEqual(70);
      expect(section.summary.length, section.slug).toBeLessThanOrEqual(200);
      expect(section.blocks.length, section.slug).toBeGreaterThan(0);
    }
  });
});

describe("every endpoint block resolves to a published operation", () => {
  it("names nothing the contract does not carry", async () => {
    /*
      The check that matters most here. A renamed operationId would otherwise render as an
      absent block -- documentation quietly losing a section rather than breaking.
    */
    const endpoints = await readDocsEndpoints();
    const named = DOCS_SECTIONS.flatMap((section) =>
      section.blocks.filter((block) => block.kind === "endpoint").map((block) => block.operationId));
    expect(named.length).toBeGreaterThan(8);
    for (const operationId of named) {
      expect(endpoints.has(operationId), `no published operation: ${operationId}`).toBe(true);
    }
  });

  it("builds a copyable request from the contract, not from prose", async () => {
    const endpoints = await readDocsEndpoints();
    const compile = endpoints.get("startCompileJob")!;
    expect(compile.method).toBe("POST");
    expect(compile.path).toBe("/compile-jobs");
    // The durable endpoints are not under /v1 and the docs must not imply they are.
    expect(compile.server).toBe("https://tavonel.com/api");
    const curl = curlFor(compile);
    expect(curl).toContain("curl -sS -X POST https://tavonel.com/api/compile-jobs");
    expect(curl).toContain("Authorization: Bearer $TAVONEL_API_KEY");
    expect(curl).toContain("documentIds");
  });

  it("offers the same request in every language 13.2 names, from the same contract", async () => {
    /*
      Three snippets are three chances to be wrong, which is why none of them is written down.
      Each is generated from the `DocsEndpoint`, so the assertion that matters is that all three
      carry the same method, URL and body -- a reader who copies the Python one must be making
      the request the curl one describes.
    */
    const compile = (await readDocsEndpoints()).get("startCompileJob")!;
    expect(SNIPPET_LANGUAGES).toEqual(["curl", "python", "typescript"]);
    for (const language of SNIPPET_LANGUAGES) {
      const snippet = snippetFor(compile, language);
      expect(snippet, language).toContain("https://tavonel.com/api/compile-jobs");
      expect(snippet, language).toContain("TAVONEL_API_KEY");
      expect(snippet, language).toContain("documentIds");
      // The placeholder rule holds in every language: no id anybody could paste and have fail.
      expect(snippet, language).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    }
    expect(snippetFor(compile, "curl")).toBe(curlFor(compile));
  });

  it("writes Python that is Python and TypeScript that is TypeScript", () => {
    // The failure this catches is a JSON body pasted verbatim into a Python snippet, where
    // `true`, `null` and the trailing shape are all syntax errors.
    const listed: DocsEndpointLike = {
      operationId: "example", method: "POST", path: "/example", server: "https://tavonel.com/api",
      scope: null, auth: "key", description: "",
      requestExample: JSON.stringify({ ids: ["<ids>"], strict: true, cursor: null, limit: 12 }, null, 2),
      responses: [],
    };
    const python = pythonFor(listed);
    expect(python).toContain("import requests");
    expect(python).toContain("True");
    expect(python).toContain("None");
    expect(python).not.toMatch(/true|null/);

    const typescript = typescriptFor(listed);
    expect(typescript).toContain("await fetch(");
    expect(typescript).toContain("JSON.stringify(");
    // An example that ignores the status teaches an integration that ignores the status.
    expect(typescript).toContain("response.ok");
  });

  it("puts a placeholder where an id belongs rather than a plausible fake", async () => {
    // A made-up document id in a copyable example is a value somebody pastes, and it fails in
    // a way that looks like the API is broken.
    const endpoints = await readDocsEndpoints();
    const example = endpoints.get("startCompileJob")!.requestExample!;
    expect(example).toContain("<documentIds>");
    expect(example).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
  });
});

describe("the numbers on the page are the product's numbers", () => {
  const text = DOCS_SECTIONS.flatMap((section) => [
    section.summary,
    ...section.blocks.flatMap((block) => {
      if (block.kind === "prose" || block.kind === "note") return [block.text];
      if (block.kind === "table") return block.rows.flat();
      if (block.kind === "steps") return block.items;
      return [];
    }),
  ]).join("\n");

  it("states the limits the code enforces", () => {
    expect(text).toContain(String(COMPILE_MAX_DOCUMENTS));
    expect(text).toContain(String(CORPUS_MAX_DOCUMENTS));
    expect(text).toContain(`${COMPILE_MIN_DOCUMENTS}–${COMPILE_MAX_DOCUMENTS}`);
  });

  it("publishes the API version from the same constant the contract does", () => {
    expect(DOCS_VERSION).toBe(API_VERSION);
    const spec = readFileSync(resolve(import.meta.dirname, "../app/api/openapi/route.ts"), "utf8");
    expect(spec).toContain("version: API_VERSION");
  });

  it("documents every scope a key can actually hold", () => {
    const scopeRows = DOCS_SECTIONS.find((section) => section.slug === "authentication")!
      .blocks.find((block) => block.kind === "table")!;
    const documented = scopeRows.kind === "table" ? scopeRows.rows.map((row) => row[0]) : [];
    expect(documented).toEqual([...DEVELOPER_SCOPES]);
    // And says something about each, rather than falling through to the placeholder.
    const descriptions = scopeRows.kind === "table" ? scopeRows.rows.map((row) => row[1]) : [];
    expect(descriptions).not.toContain("See the endpoint reference.");
  });
});

describe("what the documentation does not claim", () => {
  const text = JSON.stringify(DOCS_SECTIONS).toLowerCase();

  it("does not promise anything as coming", () => {
    // Masterplan 14: an unbuilt feature is not a bullet. The MCP section says what exists
    // today instead, which is why it can exist at all.
    for (const phrase of ["coming soon", "will be available", "in beta", "when qualified"]) {
      expect(text, phrase).not.toContain(phrase);
    }
  });

  it("documents the MCP server that exists, tool by tool, and the tool it still does not have", () => {
    /*
      This used to assert the sentence "no published MCP server yet", which was the honest thing
      to say while there was none. There is one now, so the check moves to the two claims that
      can go wrong in the other direction: that the tool list on the page is the tool list the
      server exposes, and that the absences are still named rather than quietly filled in.

      One of those absences stopped being true. The page said there was no list_worlds tool
      because the API had no endpoint listing a workspace's collections; audit X01 built
      GET /v1/collections and the tool shipped with it. So the assertion that it is absent is
      gone, and the claim that can now go wrong takes its place: discovery must stay scoped to
      ACTIVE Worlds, never listing candidates nobody promoted. The no-write-tool absence is
      unchanged and still asserted.
    */
    const mcp = findDocsSection("mcp")!;
    const table = mcp.blocks.find((block) => block.kind === "table");
    const documented = table && table.kind === "table" ? table.rows.map((row) => row[0]) : [];
    expect(documented).toEqual(MCP_TOOLS.map((tool: { name: string }) => tool.name));
    expect(documented).toContain("list_worlds");
    const text = JSON.stringify(mcp);
    expect(text).toContain("list_worlds lists only active Worlds");
    expect(text).toContain("no write tool");
  });
});

describe("the pages that render it", () => {
  const hub = readFileSync(resolve(import.meta.dirname, "../app/docs/page.tsx"), "utf8");
  const section = readFileSync(resolve(import.meta.dirname, "../app/docs/[section]/page.tsx"), "utf8");

  it("renders the index from the data rather than a second hand-written list", () => {
    expect(hub).toContain("DOCS_SECTIONS.filter((section) => section.group === group)");
    expect(section).toContain("generateStaticParams");
    expect(section).toContain("DOCS_SECTIONS.map((section) => ({ section: section.slug }))");
  });

  it("carries the required furniture: search, copy, version, reviewed date, llms.txt", () => {
    expect(hub).toContain("<DocsSearch");
    expect(hub).toContain("/llms.txt");
    expect(hub).toContain("/api/openapi");
    expect(hub).toContain("DOCS_REVIEWED");
    expect(section).toContain("DocsCopyButton");
    expect(section).toContain("DOCS_REVIEWED");
    expect(section).toContain("mailto:support@tavonel.com");
  });

  it("404s an unknown section instead of rendering an empty page", () => {
    expect(section).toContain("if (!entry) notFound();");
  });
});

/**
 * Everything one section is matchable by, lower-cased.
 *
 * BQ-105 split the flat `text` field the index used to carry: `chunks` is what a reader is shown
 * and `code` is what is matched and never shown. This is the join of the two, which is exactly
 * what that field held, so the assertions below still ask the question they were asking.
 */
const searchText = (entry: ReturnType<typeof docsSearchIndex>[number]) =>
  [...entry.chunks.map((chunk) => chunk.display), entry.code].join(" ").toLowerCase();

describe("search", () => {
  it("indexes the body, not only the titles", () => {
    const index = docsSearchIndex();
    const runEvents = index.find((entry) => entry.slug === "run-events")!;
    // Somebody searching for this is looking for the paragraph that mentions it.
    expect(searchText(runEvents)).toContain("last-event-id");
    expect(index).toHaveLength(DOCS_SECTIONS.length);
    // The section summary length is pinned above; this pins what the index itself
    // hands the search UI, so a mapping that blanks a field fails here. `code` is
    // deliberately absent: sections without code blocks legitimately carry "".
    for (const entry of index) {
      expect(entry.title.trim(), `${entry.slug}: empty title in the search index`).not.toBe("");
      expect(entry.summary.trim(), `${entry.slug}: empty summary in the search index`).not.toBe("");
      expect(entry.group.trim(), `${entry.slug}: empty group in the search index`).not.toBe("");
      expect(entry.chunks.length, `${entry.slug}: no chunks in the search index`).toBeGreaterThan(0);
      for (const chunk of entry.chunks) {
        expect(chunk.display.trim(), `${entry.slug}: empty chunk display in the search index`).not.toBe("");
      }
    }
  });

  /*
    BQ-105. What a reader is shown is not what the matcher reads, and that is the point: an
    excerpt is prose in its own case with the marks taken out, and a snippet body is matchable
    and never excerpted.
  */
  it("shows prose in its own case, with no marks and no snippet bodies in it", () => {
    for (const entry of docsSearchIndex()) {
      for (const chunk of entry.chunks) {
        expect(chunk.display, `${entry.slug}: a bold mark reached the excerpt`).not.toMatch(/\*\*/);
        expect(chunk.display, `${entry.slug}: a backtick reached the excerpt`).not.toContain("`");
      }
    }
    const quickstart = docsSearchIndex().find((entry) => entry.slug === "quickstart")!;
    const prose = quickstart.chunks.map((chunk) => chunk.display).join(" ");
    expect(prose, "the prose keeps its capitals").toMatch(/[A-Z]/);
    expect(prose, "a curl invocation is not an excerpt").not.toContain("curl -s");
    expect(quickstart.code, "and it is still matchable").toContain("curl");
  });

  it("points a result at the heading its passage sits under", () => {
    const errors = docsSearchIndex().find((entry) => entry.slug === "errors")!;
    // Every chunk after the first opens with a heading and carries that heading's own id.
    expect(errors.chunks.length).toBeGreaterThan(1);
    expect(errors.chunks[0]!.anchor).toBeNull();
    expect(errors.chunks[1]!.anchor).toBe("branch-on-the-code-not-the-status");
  });
});

/*
  The founder-locked phrase lists, applied to the docs.

  `lib/brand-copy.test.ts` holds the binding lists and walks a `COPY_SURFACES` array; neither
  `lib/docs-content.ts` nor the page that renders it is on that array, so every word on
  /docs/* was unguarded -- including the quickstart, cli and exports blocks this campaign
  rewrote. Adding the two paths to `COPY_SURFACES` is the root fix and touches a file another
  lane owns, so it is a cross-lane request; this is the same check, run where the docs live.

  Two differences from the brand-copy version, both deliberate. It scans the rendered body of
  every section through `docsSearchIndex()` as well as the two source files, because a phrase
  assembled from an imported constant is not in either file's text. And `scan` is exercised on
  a planted phrase, because an `it.each` over a list that stopped being populated passes in
  silence -- a guard that cannot fail is not a guard.

  The known limit: these lists are a copy. The assertion below fails if a phrase is renamed or
  removed from `brand-copy.test.ts`, so the copy cannot drift out of the original -- but a
  phrase *added* there will not appear here until someone adds it, which is the reason the
  cross-lane request exists.
*/
/*
  Kept after brand-copy.test.ts took on all three /docs surfaces (stage 2 C23c), because it is not
  redundant: brand-copy scans SOURCE text, and the second test below scans every section as it
  RENDERS. A phrase assembled at render time out of pieces no grep finds in the source is exactly
  what that reaches and a source scan cannot. The third test pins this list to brand-copy.test.ts,
  so the two cannot drift even though both exist.
*/
const BARRED = [
  "unlock your data",
  "second brain",
  "100% accurate",
  "never hallucinates",
  "better than rag",
  "ai brain",
  "supports every file",
  "all files",
  "perfect parsing",
  "best ocr",
  "never stale",
  "always current",
  "industry-leading",
  "every file supported",
  "lossless for every format",
  "fully autonomous truth",
];
const OVERCLAIMS = ["generally available", "production-ready", "fully automated ontology"];

const scan = (text: string) => [...BARRED, ...OVERCLAIMS].filter((phrase) => text.toLowerCase().includes(phrase));

describe("founder-locked copy on the docs surfaces", () => {
  const surfaces = ["lib/docs-content.ts", "app/docs/[section]/page.tsx", "app/docs/page.tsx"];

  it.each(surfaces)("keeps every barred phrase and readiness overclaim out of %s", (surface) => {
    const source = readFileSync(resolve(import.meta.dirname, "..", surface), "utf8");
    expect(scan(source), `${surface} contains founder-locked copy`).toEqual([]);
  });

  it("keeps them out of the rendered body of every section, not only the source text", () => {
    const offenders = docsSearchIndex()
      .map((entry) => ({ slug: entry.slug, hits: scan(searchText(entry)) }))
      .filter((entry) => entry.hits.length > 0);
    expect(offenders).toEqual([]);
  });

  it("fires on a planted phrase, and stays pinned to the list brand-copy.test.ts locks", () => {
    expect(scan("This release is production-ready and 100% accurate.")).toEqual(["100% accurate", "production-ready"]);
    const locked = readFileSync(resolve(import.meta.dirname, "brand-copy.test.ts"), "utf8");
    for (const phrase of [...BARRED, ...OVERCLAIMS]) {
      expect(locked, `"${phrase}" is no longer in the founder-locked list this copy tracks`)
        .toContain(`"${phrase}"`);
    }
  });
});

/*
  EN-0 / ENABLEMENT-GAP 4e. No time-to-first-result figure until one has been measured.

  Competitors print "in 5 minutes" and "~5 minutes" on their quickstarts; those are their claims,
  and TAVONEL has not timed its own first result. The figure goes on the quickstart only with a
  TTFR receipt beside it (lane EN-6), so until then a duration on the getting-started surfaces is
  a number without a receipt. This reads the evaluated section data, the cookbooks and the source
  of every docs-side page, so a template literal cannot hide one.
*/
const TIME_TO_RESULT: readonly RegExp[] = [
  /\b\d+(?:[.,]\d+)?\s*(?:-|–|to)?\s*(?:\d+\s*)?(?:min|mins|minutes?)\b/i,
  /~\s*\d+\s*(?:s|sec|secs|seconds?)\b/i,
  /\b(?:a few|few|several|within|in under|under a|less than a|about a)\s+minutes?\b/i,
  /\btime to (?:complete|first result)\b/i,
  /\d+\s*분/,
];
const durationClaims = (text: string) =>
  TIME_TO_RESULT.flatMap((pattern) => text.match(new RegExp(pattern.source, `${pattern.flags}g`)) ?? []);

describe("the getting-started surfaces state no time to a first result", () => {
  const sources = [
    "app/docs/page.tsx",
    "app/docs/[section]/page.tsx",
    "app/developers/page.tsx",
    "app/cookbooks/page.tsx",
    "app/cookbooks/[slug]/page.tsx",
    "components/api-try-it.tsx",
    "components/docs/keyless-try-it.tsx",
    "lib/keyless-read.ts",
    // EN-1: the product guide is a getting-started surface too, in both languages.
    "lib/guide-content.ts",
    "components/guide/guide-page.tsx",
    "public/developer/README.md",
    "public/llms.txt",
  ];

  it("in the evaluated documentation and cookbook data", () => {
    expect(durationClaims(JSON.stringify(DOCS_SECTIONS)), "a duration in docs-content").toEqual([]);
    expect(durationClaims(JSON.stringify(COOKBOOKS)), "a duration in a cookbook").toEqual([]);
  });

  /*
    s56 F4 (2026-12-25): the owner asked for the /guide onboarding track to be titled "5-minute start". No TTFR receipt
    exists, so only that exact title, and only in the two guide files, is let through; any other duration still fails.
  */
  const TITLED = ["lib/guide-content.ts", "components/guide/guide-page.tsx"];

  it.each(sources)("in %s", (surface) => {
    const source = readFileSync(resolve(import.meta.dirname, "..", surface), "utf8");
    expect(durationClaims(TITLED.includes(surface) ? source.replaceAll("5-minute start", "") : source)).toEqual([]);
  });

  it("recognises the competitors' phrasings and leaves the rate-limit window alone", () => {
    for (const planted of [
      "Parse your first document in 5 minutes.",
      "Time to complete: ~5 minutes",
      "about 5 minutes from login",
      "a first answer in under a minute",
      "첫 결과까지 5분",
      "takes 2-3 min",
    ]) expect(durationClaims(planted), planted).not.toEqual([]);
    for (const allowed of [
      "a per-minute allowance held per key",
      "free again at the top of the next minute",
      "Requests per minute, per key",
      "honour Retry-After: 60",
    ]) expect(durationClaims(allowed), allowed).toEqual([]);
  });
});

/*
  Phase 4 follow-up (b), REVIEW-ENABLEMENT-2026-10-17 founder hands: /docs/mcp printed the Claude
  Desktop path as `%APPDATA%\\Claude\\…` -- two backslashes per separator, because the data
  escaped them twice -- and in running prose, whose sans stack falls back to Malgun Gothic, a face
  that draws U+005C as a won sign. A backslash belongs inside backticks, where it renders as code
  in the site's mono face (`app/product-polish.css`), and a path writes one per separator.
*/
describe("backslashes in the documentation", () => {
  const BACKSLASH = String.fromCharCode(92);
  const outsideCode = (text: string) => text.split(/`[^`]+`/g).join(" ");
  const rendered = DOCS_SECTIONS.flatMap((section) => section.blocks.flatMap((block) => {
    switch (block.kind) {
      case "prose":
      case "note":
        return [{ slug: section.slug, text: block.text }];
      case "steps":
        return block.items.map((text) => ({ slug: section.slug, text }));
      case "table":
        return [...block.head, ...block.rows.flat()].map((text) => ({ slug: section.slug, text }));
      case "table-filter":
        return [{ slug: section.slug, text: block.label }];
      default:
        return [];
    }
  }));

  it("sits inside inline code wherever prose prints one", () => {
    const offenders = rendered.filter(({ text }) => outsideCode(text).includes(BACKSLASH));
    expect(offenders.map(({ slug, text }) => `${slug}: ${text.slice(0, 80)}`)).toEqual([]);
    expect(outsideCode(`reads %APPDATA%${BACKSLASH}Claude on Windows`)).toContain(BACKSLASH);
    expect(outsideCode(`reads \`%APPDATA%${BACKSLASH}Claude\` on Windows`)).not.toContain(BACKSLASH);
  });

  it("separates a Windows path with one backslash, on /docs/mcp and the integration recipes alike", () => {
    const windowsPaths = rendered.flatMap(({ slug, text }) => [...text.matchAll(/%APPDATA%[^\s`]*/g)].map((match) => ({ slug, path: match[0] })));
    expect(windowsPaths.map(({ slug }) => slug).sort()).toEqual(["integration-recipes", "mcp"]);
    for (const { slug, path } of windowsPaths) {
      expect(path, slug).toBe(`%APPDATA%${BACKSLASH}Claude${BACKSLASH}claude_desktop_config.json`);
    }
  });

  it("is drawn in the code face, never the generic monospace a Korean-locale browser maps to GulimChe", () => {
    const polish = readFileSync(resolve(import.meta.dirname, "../app/product-polish.css"), "utf8");
    const stack = (/\.scene\.doc code \{ font-family: ([^;]+); \}/.exec(polish)?.[1] ?? "").split(",").map((family) => family.trim());
    expect(stack[0], "the stack leads with IBM Plex Mono").toBe('"IBM Plex Mono"');
    // var(--font-mono) carries next/font's "IBM Plex Mono Fallback", which is local("Arial"): proportional.
    expect(stack.filter((family) => /font-mono|Fallback|Arial/.test(family))).toEqual([]);
    expect(stack.at(-1), "the generic family is the last resort, not the first").toBe("monospace");
    // Plex is display: optional; on Windows and Linux the next named face has to be a real one.
    expect(stack.indexOf("Consolas")).toBeGreaterThan(0);
    expect(stack.indexOf('"Liberation Mono"')).toBeGreaterThan(0);
    expect(stack.filter((family) => family === "monospace")).toHaveLength(1);
  });

  it("shows an MCP args placeholder that is not a machine path", async () => {
    // WO-REL-4: the remote configs exist only with the switch on, so the sections are read in that state.
    vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
    vi.resetModules();
    const { DOCS_SECTIONS: sections } = await import("./docs-content");
    vi.unstubAllEnvs();
    vi.resetModules();
    const configs = sections.flatMap((section) => section.blocks.flatMap((block) => (block.kind === "code" && block.body.includes("mcpServers") ? [block.body] : [])));
    // A stdio config launches the downloaded file, or the npm package (2026-12-10) by name. A remote config (2026-11-09) names the hosted URL instead.
    const stdio = configs.filter((body) => body.includes('"command"'));
    const remote = configs.filter((body) => !body.includes('"command"'));
    const fromNpm = stdio.filter((body) => body.includes('"command": "npx"'));
    expect(stdio.length).toBeGreaterThan(1);
    expect(fromNpm.length).toBeGreaterThan(0);
    expect(remote.length).toBeGreaterThan(0);
    for (const body of fromNpm) expect(body).toContain('"args": ["-y", "tavonel-mcp"]');
    for (const body of stdio.filter((entry) => !fromNpm.includes(entry))) expect(body).toContain('"args": ["/absolute/path/to/tavonel-mcp.mjs"]');
    for (const body of remote) expect(body).toContain('"url": "https://tavonel.com/api/mcp"');
    for (const body of configs) {
      expect(body).not.toMatch(/\b[A-Za-z]:[\\/]|\/Users\/|\/home\//);
    }
  });
});

describe("/docs/mcp says what this deployment serves", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  const mcpText = async (value: string) => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", value);
    vi.resetModules();
    const { findDocsSection } = await import("./docs-content");
    return JSON.stringify(findDocsSection("mcp")!.blocks);
  };
  /*
    The docs are built with the deployment's env, the same TAVONEL_REMOTE_MCP_ENABLED the endpoint reads.
    WO-REL-4 (lead ruling 2026-11-18) replaces the 2026-11-10 pins: switched off, the page describes the
    stdio server with an API key and nothing of the remote endpoint, and has no "not yet" sentence.
  */
  for (const value of ["", "false", "TRUE", "1"]) {
    it(`TAVONEL_REMOTE_MCP_ENABLED=${JSON.stringify(value)} renders no remote MCP subsection`, async () => {
      const text = await mcpText(value);
      for (const absent of ["Remote MCP endpoint", "/api/mcp", "PKCE", "OAuth", "Add custom connector", "Not available on this site", "answers 404"]) {
        expect(text, `${JSON.stringify(value)}: ${absent}`).not.toContain(absent);
      }
      expect(text).toContain("tavonel-mcp.mjs");
      expect(text).toContain("TAVONEL_API_KEY");
      expect(text).toContain("Two ways to install the stdio server, both supported.");
      expect(text).toContain("npx -y tavonel-mcp");
    });
  }
  it("TAVONEL_REMOTE_MCP_ENABLED=\"true\" renders the remote subsection through the OAuth flow", async () => {
    const text = await mcpText("true");
    for (const present of ["Remote MCP endpoint", "https://tavonel.com/api/mcp", "Bearer ${TAVONEL_API_KEY}", "Authorization code with PKCE S256", "The OAuth flow"]) {
      expect(text).toContain(present);
    }
    expect(text).not.toContain("Not available on this site");
  });
});

describe("/docs/mcp retry guidance matches the facade", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  it("offers the smaller-limit retry for search only, never for fetch", async () => {
    // search and fetch are served at the remote endpoint, so their guidance is read with the switch on.
    vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
    vi.resetModules();
    const { findDocsSection } = await import("./docs-content");
    const text = JSON.stringify(findDocsSection("mcp")!.blocks);
    expect(text).toContain("search answers DELIVERY_OVER_TOOL_RESULT_BUDGET, and a smaller limit is the retry");
    expect(text).toContain("fetch takes only the result id and answers FETCH_OVER_BUDGET");
    expect(text).not.toContain("DELIVERY_OVER_TOOL_RESULT_BUDGET or FETCH_OVER_BUDGET");
  });
});

describe("/docs/mcp names the canonical tool-failure codes", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  it("lists every code lib/remote-mcp-errors.ts can attach, under its _meta key", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
    vi.resetModules();
    const { findDocsSection } = await import("./docs-content");
    const text = JSON.stringify(findDocsSection("mcp")!.blocks);
    expect(text).toContain("When a tool call fails");
    expect(text).toContain("tavonel/error");
    for (const code of REMOTE_MCP_ERROR_CODES) expect(text, code).toContain(code);
  });
});

/*
  MCP audit 2026-12-11. The MCP story on this page is three surfaces, each with its own tools, and the install story is two paths.
  What these pin is what code can say: the package's name and version are the manifests', its bytes are the ones the channel
  pins, every count is a sum over the tables lib/remote-mcp.ts enforces, the limits are the agent route's own, and every tool the
  page names exists. What they cannot pin is a live count: the page does not print one, and a test asserts it does not.
*/
describe("/docs/mcp is true about the package and the three connectors", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  const root = resolve(import.meta.dirname, "../..");
  const json = (path: string) => JSON.parse(readFileSync(resolve(root, path), "utf8")) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- manifests are read by path
  const sectionText = async (slug: string) => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
    vi.resetModules();
    const { findDocsSection: find } = await import("./docs-content");
    return JSON.stringify(find(slug)!.blocks);
  };

  it("names the package by its manifest's name and version, never a scoped one, and says both install paths", async () => {
    const pkg = json("packages/tavonel-mcp/package.json");
    const server = json("server.json");
    expect(pkg.name).toBe("tavonel-mcp");
    expect(server.packages[0]).toMatchObject({ registryType: "npm", identifier: pkg.name, version: pkg.version });
    // The docs name what npm serves, which can trail the repository version until that is published.
    const npmLatest = "0.1.5";
    const text = await sectionText("mcp");
    expect(text).toContain(`\`${pkg.name}\` (${npmLatest}, npm's latest since 2026-12-24; 0.1.0 published 2026-12-10)`);
    expect(text).toContain("**If you pinned 0.1.4, move to 0.1.5:**");
    expect(text).toContain(`npx -y ${pkg.name}`);
    expect(text).toContain(server.name);
    expect(text).toContain("The audited path stays as it was: download tavonel-mcp.mjs");
    for (const section of DOCS_SECTIONS) {
      const all = JSON.stringify(section.blocks);
      expect(all, section.slug).not.toContain("@tavonel/mcp");
      expect(all, section.slug).not.toMatch(/There is no npm/i);
      expect(all, section.slug).not.toContain("npm and PyPI publishing is pending");
    }
  });

  it("keeps the repository's package copy equal to the file the channel pins, for the next publish", () => {
    const channel = json("nextjs/public/developer/channel.json");
    const bytes = readFileSync(resolve(root, "packages/tavonel-mcp/tavonel-mcp.mjs"));
    expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(channel.assets.mcp.sha256);
  });

  it("derives how many tools the remote read-only connector can serve from the tables it enforces, and prints no live count", async () => {
    const remote = await import("./remote-mcp");
    const most = MCP_TOOLS.length + Object.keys(remote.REMOTE_MCP_CANONICAL_TOOL_SCOPES).length + Object.keys(remote.REMOTE_MCP_STAGE2_TOOL_SCOPES).length + Object.keys(remote.REMOTE_MCP_STAGE3_TOOL_SCOPES).length + Object.keys((await import("./remote-mcp-limits")).REMOTE_MCP_V2_TOOL_LIMITS).length + 3; // discover_sources, get_review, propose_worlds: one flag each
    const text = await sectionText("mcp");
    expect(text).toContain(`up to ${most} in all`);
    expect(text).toContain(`plus up to ${Object.keys(remote.REMOTE_MCP_CANONICAL_TOOL_SCOPES).length} (search and fetch)`);
    expect(text).toContain("each group only where the operator has enabled it");
    // A figure for this deployment's live tool list cannot be derived here, so none is printed.
    expect(text).not.toMatch(/currently serves|serves \d+ tools|\b16 tools\b/i);
    expect(text).not.toMatch(/workflow connector[^"]{0,200}\b\d+ tools\b/i);
  });

  it("says the five read scopes wherever it names what a key needs, and the old two-scope claim is gone", async () => {
    const five = ["documents:read", "collections:read", "worlds:read", "ask:read", "collections:download"];
    const mcp = await sectionText("mcp");
    expect(mcp).toContain(`the five read scopes, ${five.slice(0, 4).join(", ")} and ${five[4]}`);
    const recipes = await sectionText("integration-recipes");
    expect(recipes).toContain(`a key with the five read scopes: ${five.slice(0, 4).join(", ")} and ${five[4]}`);
    for (const section of DOCS_SECTIONS) expect(JSON.stringify(section.blocks), section.slug).not.toMatch(/worlds:read \+ ask:read/);
    // The five are the ones the bridge's tools use, no more and no fewer.
    const remote = await import("./remote-mcp");
    expect([...new Set(Object.values(remote.REMOTE_MCP_TOOL_SCOPES))].sort()).toEqual([...five].sort());
  });

  it("describes the workflow connector with the agent route's own limits, and what a person does that an agent cannot", async () => {
    const access = await import("./agent-access");
    const { CLEARANCE_NOTE_MAX, CLEARANCE_NOTE_MIN } = await import("./review-clearance");
    const route = readFileSync(resolve(import.meta.dirname, "../app/api/agent-mcp/route.ts"), "utf8");
    expect(route).toMatch(/export const maxDuration = 60;/);
    const text = await sectionText("mcp");
    for (const present of [
      "https://tavonel.com/api/agent-mcp", "tvnl_agt_", `lasts ${access.AGENT_OAUTH_TOKEN_TTL_SECONDS / 60} minutes`,
      "only a workspace owner or admin can connect it", "behind flags and a cohort",
      "within 60 seconds", `body over ${access.AGENT_MCP_MAX_BODY_BYTES.toLocaleString("en-US")} bytes`,
      "Nothing it offers uploads a file, approves a compile plan, activates a World or resolves a contradiction.",
      "/workspace/sources", "/workspace/compile-plan/<digest>", "/workspace/review",
      `a note of ${CLEARANCE_NOTE_MIN} to ${CLEARANCE_NOTE_MAX} characters`,
      "POST /api/compile-jobs with a key that holds collections:compile starts a compile directly, without an approval receipt",
    ]) expect(text, present).toContain(present);
  });

  it("names only agent tools that exist", async () => {
    const text = await sectionText("mcp");
    const named = ["get_upload_instructions", "list_documents", "get_review_status"];
    for (const name of named) expect(text, name).toContain(name);
    const { AGENT_MCP_TOOLS } = await import("./agent-mcp-tools");
    const { WORKFLOW_AGENT_TOOLS } = await import("./agent-mcp-tools-workflow");
    const all = new Set([...AGENT_MCP_TOOLS, ...WORKFLOW_AGENT_TOOLS].map((tool) => tool.name));
    for (const name of named) expect(all.has(name), `${name} is an agent tool`).toBe(true);
  });

  it("describes the workflow control endpoint from lib/workflow-mcp.ts, and no longer counts three surfaces", async () => {
    const workflow = await import("./workflow-mcp");
    const text = await sectionText("mcp");
    const scopes = [...workflow.WORKFLOW_SCOPES, ...workflow.WORKFLOW_SOURCE_SCOPES, ...workflow.WORKFLOW_ONTOLOGY_SCOPES].sort();
    expect(scopes).toHaveLength(9);
    for (const present of ["https://tavonel.com/api/mcp-workflow", scopes.join(", "), workflow.WORKFLOW_WRITE_SCOPES.join(", "), `at most ${workflow.WORKFLOW_COHORT_MAX} workspaces`]) {
      expect(text, present).toContain(present);
    }
    expect(text).not.toMatch(/three MCP surfaces|Three connectors/);
  });

  it("keeps llms.txt's MCP line equal to the page's summary, and its Connect line on the three surfaces", () => {
    const llms = readFileSync(resolve(import.meta.dirname, "../public/llms.txt"), "utf8");
    const summary = findDocsSection("mcp")!.summary;
    expect(llms).toContain(`- [MCP](https://tavonel.com/docs/mcp): ${summary}`);
    const connect = llms.split(/\r?\n/).find((line) => line.startsWith("- [Connect](https://tavonel.com/connect):"))!;
    for (const present of ["tavonel-mcp", "/api/mcp on tavonel.com", "OAuth", "/api/agent-mcp on tavonel.com"]) expect(connect, present).toContain(present);
    // "The two the server deliberately does not offer" are the first note under that heading: no write tool and no activation tool.
    expect(summary).toContain("the two the server deliberately does not offer");
    const notes = JSON.stringify(findDocsSection("mcp")!.blocks);
    expect(notes).toContain("There is no write tool and there is no activation tool.");
  });

  /*
    O-5 (directory submission, 2026-12-12). The connection guide has one heading per client so a listing can deep-link it. The anchor
    is the documentation's own slugify of the heading, so these ids are what the rendered page carries.
  */
  it("gives each client its own heading, with the anchors a listing can link to", async () => {
    const { tocEntries } = await import("../components/docs/page-toc");
    vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
    vi.resetModules();
    const { findDocsSection: find } = await import("./docs-content");
    const ids = tocEntries(find("mcp")!.blocks.flatMap((block) => (block.kind === "heading" ? [block.text] : []))).map((entry) => entry.id);
    for (const id of [
      "connecting-claude-chatgpt-or-a-web-agent", "before-you-connect", "connect-claude", "connect-chatgpt",
      "what-the-consent-page-shows", "what-you-should-see-after-connecting", "claude-code-and-cursor", "the-oauth-flow", "when-a-connection-fails",
    ]) expect(ids, id).toContain(id);
    expect(new Set(ids).size, "every anchor is unique").toBe(ids.length);
  });

  it("quotes the consent page as the page itself words it", async () => {
    const page = readFileSync(resolve(import.meta.dirname, "../app/oauth/authorize/page.tsx"), "utf8").replace(/\s+/g, " ");
    const blocks = JSON.parse(await sectionText("mcp")) as Array<{ kind: string; text?: string }>;
    const prose = blocks.filter((block) => block.kind === "prose").map((block) => block.text).join("\n");
    for (const shown of [
      "Connect an AI client.", "asks to read this workspace through the read-only MCP endpoint",
      "It can list sources and active Worlds, search, ask and read evidence. It cannot upload, compile, activate, roll back or change billing.",
      "The client chose its own name. Check the address above before you allow it.",
      "Allow read-only access", "Deny", "Choose Worlds", "No active World yet.", "Connect anyway",
      "Sign in to connect an AI client.", "Sign in in a new tab", "I have signed in", "Nothing was granted.",
    ]) expect(page, `the page says: ${shown}`).toContain(shown);
    for (const quoted of [
      "Connect an AI client", "asks to read this workspace through the read-only MCP endpoint", "Name not verified", "Allow read-only access",
      "Choose Worlds", "No active World yet.", "Connect anyway", "Sign in to connect an AI client.", "Nothing was granted",
    ]) expect(prose, `the guide quotes: ${quoted}`).toContain(quoted);
  });

  it("lists the tools by name from the code, prints no count of them, and never says a client was connected or verified", async () => {
    const remote = await import("./remote-mcp");
    const blocks = JSON.parse(await sectionText("mcp")) as Array<{ kind: string; text?: string; items?: string[] }>;
    const see = blocks.find((block) => block.kind === "prose" && block.text?.startsWith("The client lists the tools the token's scopes reach."))!.text!;
    const served = [
      ...Object.keys(remote.REMOTE_MCP_TOOL_SCOPES), ...Object.keys(remote.REMOTE_MCP_CANONICAL_TOOL_SCOPES),
      ...Object.keys(remote.REMOTE_MCP_STAGE2_TOOL_SCOPES), ...Object.keys(remote.REMOTE_MCP_STAGE3_TOOL_SCOPES),
      ...Object.keys((await import("./remote-mcp-limits")).REMOTE_MCP_V2_TOOL_LIMITS), "discover_sources", "get_review", "propose_worlds",
    ];
    for (const name of served) expect(see, name).toContain(name);
    expect(see).toContain("depends on which groups the operator has switched on and on the scopes the token holds");
    expect(see).not.toMatch(/\b\d+\b/);
    // A spelled-out count is a count too: "the nine tools", "up to twenty-three tools", "sixteen listed".
    expect(see).not.toMatch(/\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?\s+(?:read-only\s+)?(?:tools?|listed)\b/i);
    const guide = JSON.stringify(blocks);
    // A registration and a directory's own test are reported as such; neither is a completed vendor session.
    expect(guide).toContain("no completed sign-in and tool call from Claude, ChatGPT or Cursor is recorded");
    expect(guide).not.toContain("no real client has been connected yet");
    // Vendor UI steps stay at the wording the page already carried; none has been run.
    for (const added of ["turn the TAVONEL connector on", "needs a plan that offers it", "choose Developer mode, add the connector"]) expect(guide, added).not.toContain(added);
    expect(guide).toContain("Settings › Connectors › Add custom connector, name TAVONEL, URL https://tavonel.com/api/mcp, then Connect.");
    expect(guide).toContain("ChatGPT on the web: open Plugins, select the plus button, then Add custom MCP server. Under Connection enter the URL https://tavonel.com/api/mcp, set authentication to OAuth");
    expect(guide).not.toMatch(/(has|have|was|were) (been )?(tested|verified|confirmed) (with|in|against)|verified (in|with) (Claude|ChatGPT)|works (in|with) (Claude|ChatGPT)/i);
  });
});

describe("the error catalogue on a phone", () => {
  const blocks = findDocsSection("errors")!.blocks;
  const tables = blocks.flatMap((block) => (block.kind === "table" ? [block] : []));

  it("collapses every code group and searches them with one box ahead of the first", () => {
    expect(tables.map((table) => table.collapsible)).toEqual(API_ERROR_GROUPS.map((group) => group.title));
    const filters = blocks.flatMap((block, position) => (block.kind === "table-filter" ? [position] : []));
    expect(filters).toHaveLength(1);
    expect(filters[0]!).toBeLessThan(blocks.findIndex((block) => block.kind === "table"));
  });

  it("still carries every code once, each with its own anchor", () => {
    const codes = tables.flatMap((table) => table.rows.map((row) => row[0]));
    expect(codes).toEqual(API_ERROR_CODES.map((entry) => `\`${entry.code}\``));
    expect(new Set(codes).size).toBe(codes.length);
    expect(tables.every((table) => table.rowAnchors)).toBe(true);
  });
});
