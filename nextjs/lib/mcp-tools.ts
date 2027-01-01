/*
  The MCP server's tools and the developer distribution's files, named once.

  G3-006: three pages said "eight tools" and the shipped server registers nine -- `list_worlds`
  was added and never counted, and the wrong number propagated from one changelog entry to
  /developers, /docs/integration-recipes and the MCP download tile. G3-016: the same shape again,
  a typed count of published files on three surfaces against a longer list in `channel.json`.

  Both counts are now `.length` over the list below, and `lib/developer-distribution.test.ts`
  pins the list against the artifacts themselves -- `public/developer/tavonel-mcp.mjs` for the
  tools and `public/developer/channel.json` for the files, digests included. That is the second
  half of rule 2: a number that cannot be read from its source at render time is pinned by a test
  that compares against it.

  The descriptions are editorial and live here; the names and the count are not.
*/

export const MCP_TOOLS: ReadonlyArray<readonly [string, string]> = [
  ["list_sources", "The workspace's documents, with processing state and version key."],
  ["list_worlds", "The workspace's active Compiled Worlds, with manifest digest and revision. Pages with limit and cursor."],
  ["get_world", "One Compiled World: status, contract, freshness, objects, relations, evidence, history."],
  ["search_world", "Retrieved regions with provenance and ranks. No generated prose."],
  ["ask_world", "A grounded answer with citations, or an abstention."],
  ["get_object", "The objects lens, or one object by stable id. Pages with limit and cursor."],
  ["get_relation", "The relations lens, or one relation by stable id. Pages the same way."],
  ["get_evidence", "Every region with its source version, page and bbox in the 0-1000 page frame. Pages the same way."],
  ["download_package", "Where the signed package is, how large, and what its manifest hashes to."],
];

export const MCP_TOOL_NAMES: readonly string[] = MCP_TOOLS.map(([name]) => name);

/** Spelled out, because "9 read-only tools" reads like a version number in running prose. */
const NUMBERS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty", "twenty-one", "twenty-two", "twenty-three", "twenty-four", "twenty-five", "twenty-six", "twenty-seven", "twenty-eight", "twenty-nine"];

export function spellNumber(value: number): string {
  const word = NUMBERS[value];
  if (!word) throw new Error(`no spelling for ${value}`);
  return word;
}

export const MCP_TOOL_COUNT_WORD = spellNumber(MCP_TOOLS.length);

/*
  Launch audit (2026-12-13): the live remote endpoint serves the nine core reads plus twenty
  extension reads (canonical search/fetch, the five stage-2, seven stage-3 and three v2 reads, then discover_sources,
  get_review and propose_worlds), so
  copy that said only "nine" understated the live surface. The extension count cannot be read
  from lib/remote-mcp.ts here -- that module carries node:crypto and the developer store into
  every page that prints a count -- so it is named once here and pinned against the enforced
  scope tables by lib/mcp-server-card.test.ts, the same shape as the tool list above.
  /connect lists the twenty by name, so the count is the length of that list.
*/
export const MCP_LIVE_EXTENSION_TOOLS: ReadonlyArray<readonly [string, string]> = [
  ["search", "Matching source regions across active Worlds, each with an id to fetch."],
  ["fetch", "The cited regions behind one search result, with source version, page and bbox."],
  ["get_world_context", "One World in summary: revision, freshness, counts and version history."],
  ["get_revision_diff", "What was added, removed or changed between two revisions."],
  ["compare_vintages", "The World active at two instants, and what differs between them."],
  ["explore_graph", "Relations one or two hops around an object, with evidence ids."],
  ["query_facts", "Subject, predicate and object facts, filtered, with evidence ids."],
  ["get_changes", "Objects, relations and evidence that differ between two revisions."],
  ["trace_relationship", "Shortest relation paths between two objects."],
  ["get_source_span", "The source region behind an evidence id, at a pinned revision."],
  ["get_compile_status", "State and progress of one compile job."],
  ["list_recent_changes", "The latest activations of a World, with change counts."],
  ["get_knowledge_freshness", "When a World was observed, processed, reviewed and activated."],
  ["explain_answer", "The source regions and objects behind an answer's evidence ids."],
  ["find_worlds", "The Worlds whose names fit a query, an entity and a period, best first."],
  ["ask_across_worlds", "One question to several Worlds, with each one's cited regions side by side."],
  ["list_compile_jobs", "Recent compile jobs, with each one's state and counts."],
  ["discover_sources", "Counts of the sources you may list, by status, size and OCR signal. No names or text."],
  ["get_review", "One candidate's review and activation gate, with the link to the review screen."],
  ["propose_worlds", "A draft of which sources go into which Worlds, for a signed-in person to approve."],
];
export const MCP_LIVE_EXTENSION_TOOL_COUNT = MCP_LIVE_EXTENSION_TOOLS.length;
export const MCP_LIVE_EXTENSION_COUNT_WORD = spellNumber(MCP_LIVE_EXTENSION_TOOL_COUNT);
export const MCP_LIVE_TOOL_COUNT_WORD = spellNumber(MCP_TOOLS.length + MCP_LIVE_EXTENSION_TOOL_COUNT);

/**
 * The published distribution, keyed by the `assets` key in `public/developer/channel.json`.
 *
 * The key order is the order the CLI page introduces them. A file added to the channel and not
 * described here fails `lib/developer-distribution.test.ts`, which is the check that was missing
 * when an added asset went uncounted on three surfaces.
 */
export const DEVELOPER_FILES: ReadonlyArray<{ key: string; file: string; purpose: string }> = [
  // S6-17 item 4 (G1-COPY, SERVICE-DEFINITION C12): the CLI has no upload command; uploads go through the API or the source agent.
  { key: "cli", file: "tavonel-cli.mjs", purpose: "The read and compile path from a terminal." },
  { key: "mcp", file: "tavonel-mcp.mjs", purpose: "The read-only MCP bridge, with a --doctor preflight." },
  { key: "consumerContext", file: "consumer-context.mjs", purpose: "The shared context sidecar a context-enabled CLI or MCP server loads from beside itself." },
  { key: "sourceAgent", file: "tavonel-source-agent.py", purpose: "Walks a folder or an S3-compatible bucket and pushes what it finds." },
  { key: "sourceAgentService", file: "tavonel-source-agent.service", purpose: "The systemd user unit that runs the source agent as a service, with its hardening keys." },
  { key: "verifyExport", file: "tavonel-verify-export.mjs", purpose: "Checks an archive's signature, its file digests and that nothing was added." },
  { key: "verifyPackage", file: "tavonel-verify-package.mjs", purpose: "Checks what is inside: relations resolve, regions sit inside their page, the graph formats agree." },
  { key: "verifyAnswer", file: "tavonel-verify-answer.mjs", purpose: "Checks a signed answer receipt: the signature, the scope, and that the answer beside it is the one signed." },
  { key: "verifyRoundtrip", file: "tavonel-verify-roundtrip.py", purpose: "Loads the export into SQLite and queries the ids back, outside our tools." },
  { key: "recipePublicSample", file: "tavonel-public-sample.py", purpose: "Recipe 2, runnable: reads the public sample World, recomputes its digest and follows every claim to its evidence." },
  { key: "recipeSmoke", file: "tavonel-recipe-smoke.mjs", purpose: "Runs all three recipes against a deployment. Every request it makes is an unauthenticated GET." },
];

export const DEVELOPER_FILE_COUNT_WORD = spellNumber(DEVELOPER_FILES.length);
