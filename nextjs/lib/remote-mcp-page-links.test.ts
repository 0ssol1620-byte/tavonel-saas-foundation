import { describe, expect, it } from "vitest";
import { createPageLinksFacade, nextStep } from "./remote-mcp-page-links";

const WORLD = `collection-${"a".repeat(32)}`;
const DIGEST = `sha256:${"b".repeat(64)}`;
const ORIGIN = "https://tavonel.com";
const url = (evidence: string) => `${ORIGIN}/workspace/world?collection=${WORLD}&manifest=${encodeURIComponent(DIGEST)}&lens=evidence&evidence=${encodeURIComponent(evidence)}`;

const ask = (payload: object) => ({ code: "GROUNDED_ANSWER", activeWorld: { manifestDigest: DIGEST }, citations: [], ...payload });

async function run(name: string, payload: object, options: { structured?: boolean; lensDigest?: string; args?: object } = {}) {
  const text = JSON.stringify(payload);
  const handle = createPageLinksFacade({
    origin: ORIGIN,
    findWorlds: false,
    handle: async () => ({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], ...(options.structured ? { structuredContent: JSON.parse(text) } : {}), isError: false } }),
    call: async () => ({ world: { manifestDigest: options.lensDigest ?? DIGEST }, evidence: [{ id: "ev_1:c1", page: 3 }, { id: "ev_1:c2", page: 4 }] }),
  });
  const reply = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: options.args ?? { collectionId: WORLD } } }) as
    { result: { content: Array<{ text: string }>; structuredContent?: Record<string, unknown> } };
  return { ...reply.result, original: text };
}

const cited = ask({ citations: [{ evidenceId: "ev_1", pageNumber1: 4 }] });

describe("remote MCP page links", () => {
  it("links a citation to its evidence row on the cited page, beside the untouched payload", async () => {
    const out = await run("ask_world", cited, { structured: true });
    expect(out.content).toHaveLength(1);
    expect(JSON.parse(out.content[0]!.text)).toEqual(out.structuredContent);
    expect(out.structuredContent!.page_links).toEqual([{ evidence_id: "ev_1", page: 4, url: url("ev_1:c2") }]);
    // The signed receipt's digest covers citations: nothing is added inside them.
    expect(out.structuredContent!.citations).toEqual((cited as { citations: unknown }).citations);
  });

  it("opens the revision's evidence list when the World has moved", async () => {
    const out = await run("ask_world", cited, { lensDigest: `sha256:${"c".repeat(64)}` });
    const [link] = JSON.parse(out.content[0]!.text).page_links;
    expect(link.url).toContain("lens=evidence");
    expect(link.url).not.toContain("&evidence=");
  });

  it("adds next_step to an abstention, without forceful wording", async () => {
    const out = await run("ask_world", ask({ code: "ANSWER_ABSTAINED" }), { structured: true });
    expect(out.structuredContent!.next_step).toBe(nextStep(false));
    expect(JSON.parse(out.content[0]!.text).next_step).toBe(nextStep(false));
    expect(nextStep(true)).toContain("find_worlds");
    expect(nextStep(true)).not.toMatch(/\b(ALWAYS|IMPORTANT|MUST|NEVER)\b|call this first/);
  });

  it("leaves a closed-schema tool's structuredContent alone", async () => {
    const out = await run("get_source_span", { world_id: WORLD, resolved_revision: DIGEST, evidence_id: "ev_1:c1", page: 3 }, { structured: true });
    expect(out.content[1]!.text).toContain(url("ev_1:c1"));
    expect(out.structuredContent).toEqual(JSON.parse(out.original));
  });
});
