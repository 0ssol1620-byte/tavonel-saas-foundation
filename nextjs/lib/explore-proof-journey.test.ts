import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EXPLORE_PROOF_COPY,
  EXPLORE_PROOF_STEPS,
  buildExploreProofJourney,
  type ExploreProofExchange,
} from "./explore-proof-journey";
import { buildExploreAnswerViews } from "./explore-story";
import { exploreSampleAnswers, exploreSampleDocuments, exploreSampleWorld } from "./explore-sample";
import { toVisualWorldModel } from "./visual-world-model";

/*
  The Guided Proof Journey's two promises, held to the artifact rather than to a fixture:

  1. Every step has a control, and the control is the stage's own opener -- so a step visited
     from the rail fires the funnel event its act already fires and not a second name beside it.
  2. The MCP reply in step 04 is the sample's own text about the sample's own region. Nothing in
     it is written here: the page, the id, the version and the words all come out of the region
     the answer pane cites, which is why this suite compiles the real sample instead of a stub.
*/

const model = toVisualWorldModel(exploreSampleWorld, exploreSampleDocuments);
const answers = buildExploreAnswerViews(exploreSampleAnswers, model.evidence);
const worldId = exploreSampleWorld.worldId;
const journey = () => buildExploreProofJourney({ worldId, answers, model });
const cited = answers[0].regions[0];

describe("the four steps a visitor is given", () => {
  it("is the order §8-7 asks for: evidence, relations, change, MCP", () => {
    expect(EXPLORE_PROOF_STEPS.map((step) => step.id)).toEqual(["evidence", "world", "change", "mcp"]);
    expect(EXPLORE_PROOF_STEPS.map((step) => step.ordinal)).toEqual(["01", "02", "03", "04"]);
  });

  it("adds up to the three minutes the eyebrow promises, and says 'about' because it is a target", () => {
    const seconds = EXPLORE_PROOF_STEPS.reduce((total, step) => total + step.seconds, 0);
    expect(seconds).toBe(180);
    expect(EXPLORE_PROOF_COPY.eyebrow).toContain("THREE-MINUTE");
    expect(EXPLORE_PROOF_COPY.progress(0, 4)).toBe("0 of 4 walked");
  });

  it("gives every step an action and a body long enough to say what it opens", () => {
    for (const step of EXPLORE_PROOF_STEPS) {
      expect(step.action.length, step.id).toBeGreaterThan(8);
      expect(step.body.length, step.id).toBeGreaterThan(60);
    }
  });
});

/*
  The stage is a client component and cannot be imported here without a DOM, so the wiring is read
  as source, the way `funnel-events.test.ts` reads its own call sites: the fact worth pinning is
  that each step's callback reaches an opener that already existed, in the shipped file.
*/
describe("the stage hands each step its existing opener", () => {
  const stage = readFileSync(join(import.meta.dirname, "../components/explore/explore-stage.tsx"), "utf8");

  it("opens the passage, the World and the comparison through the openers the rail already uses", () => {
    expect(stage).toContain("onEvidence={openRegion}");
    expect(stage).toContain("onWorld={followIntoWorld}");
    expect(stage).toContain('onChange={() => enter("change_compare")}');
    // Step 02 selects through `selectNode` and enters WORLD -- the rail's own destination, not the
    // Evidence act `openNode` opens.
    expect(stage).toMatch(
      /const followIntoWorld = useCallback\(\s*\(nodeId: string\) => \{\s*selectNode\(nodeId\);\s*enter\("world"\);/,
    );
  });

  it("counts completion once, with no detail and no second copy of a step", () => {
    expect(stage).toContain('trackFunnelOnce("explore_proof_completed")');
    expect(stage).toContain("if (walkedProofSteps.length === EXPLORE_PROOF_STEPS.length)");
    const funnel = readFileSync(join(import.meta.dirname, "./funnel-events.ts"), "utf8");
    expect(funnel).toContain('| "explore_proof_completed"');
  });
});

describe("the journey resolves against the World this page shipped", () => {
  it("opens the first citation of the first prepared answer", () => {
    const resolved = journey();
    expect(resolved.region?.id).toBe(cited.evidenceId);
    expect(resolved.region?.filename).toBe(cited.filename);
  });

  it("opens a holder of that region, preferring a Claim, so step 02 lands on an object", () => {
    const resolved = journey();
    const holders = model.nodes.filter((node) => node.evidenceRefs.includes(resolved.region!.id));
    expect(holders.length).toBeGreaterThan(0);
    expect(holders.map((node) => node.id)).toContain(resolved.owner?.id);
    const claim = holders.find((node) => node.kind === "Claim");
    if (claim) expect(resolved.owner?.id).toBe(claim.id);
  });

  it("has nothing to show in an empty artifact, and invents nothing to fill the step", () => {
    const empty = buildExploreProofJourney({ worldId, answers: [], model: { evidence: [], nodes: [] } });
    expect(empty).toEqual({ region: null, owner: null, exchange: null });
  });
});

describe("the recorded MCP reply is the sample's own text", () => {
  const exchange = journey().exchange as ExploreProofExchange;

  it("is a tools/call for the read-only search tool, with the sample World as its collection", () => {
    const request = JSON.parse(exchange.request) as {
      jsonrpc: string;
      method: string;
      params: { name: string; arguments: { collectionId: string; query: string; limit: number } };
    };
    expect(request.jsonrpc).toBe("2.0");
    expect(request.method).toBe("tools/call");
    expect(request.params.name).toBe("search_world");
    expect(request.params.arguments.collectionId).toBe(worldId);
    expect(request.params.arguments.query).toBe(answers[0].question);
    expect(request.params.arguments.limit).toBe(3);
  });

  it("answers with no error, in the tool's own heading-and-one-line-per-region format", () => {
    const response = JSON.parse(exchange.response) as {
      result: { isError: boolean; content: Array<{ type: string; text: string }> };
    };
    expect(response.result.isError).toBe(false);
    const text = response.result.content[0].text;
    const region = journey().region!;
    expect(text.split("\n")[0]).toBe(`World ${worldId}. Question: ${answers[0].question}`);
    expect(text).toContain(`## s1 source ${region.sourceVersionId}`);
    expect(text).toContain(`[p${region.page}.u1 ev=${region.id}]`);
  });

  it("quotes the region rather than paraphrasing it, trimmed on a word boundary", () => {
    const region = journey().region!;
    const normalised = region.excerpt.replaceAll(/\s+/g, " ").trim();
    const quoted = exchange.result.text.replaceAll(/\s+/g, " ").trim();
    expect(normalised.startsWith(quoted)).toBe(true);
    expect(exchange.result.truncated).toBe(region.excerpt.length > 240);
    if (exchange.result.truncated) expect(quoted.endsWith(" ")).toBe(false);
  });

  it("carries the locator the page shows, not a second rendering of it", () => {
    const region = journey().region!;
    expect(exchange.result.page).toBe(region.page);
    expect(exchange.result.region).toEqual(region.bbox1000);
    expect(exchange.result.evidenceId).toBe(region.id);
    expect(exchange.result.sourceVersionId).toBe(region.sourceVersionId);
  });

  it("says what it is not: no live call, no free-form query, no anonymous endpoint", () => {
    expect(EXPLORE_PROOF_COPY.exchangeRecordedNote).toContain("Opening it sends nothing");
    expect(EXPLORE_PROOF_COPY.isNotText).toContain("approved workspaces only");
    expect(EXPLORE_PROOF_COPY.exchangeUnavailable).toContain("Nothing is invented");
  });
});
