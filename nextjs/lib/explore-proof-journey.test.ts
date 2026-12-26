import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  EXPLORE_PROOF_COPY,
  EXPLORE_PROOF_STEPS,
  buildExploreProofJourney,
  parseWalkedSteps,
  proofStepForAct,
  type ExploreProofExchange,
  type ExploreProofStepId,
} from "./explore-proof-journey";
import ProofJourney from "@/components/explore/proof-journey";
import { buildExploreAnswerViews, type ExploreAnswerView } from "./explore-story";
import { exploreSampleAnswers, exploreSampleDocuments, exploreSampleWorld } from "./explore-sample";
import { toVisualWorldModel } from "./visual-world-model";

/*
  The Guided Proof Journey's promises, held to the artifact rather than to a fixture:

  1. Every step has a control, and the control is the stage's own opener -- so a step visited from
     the rail fires the funnel event its act already fires and not a second name beside it.
  2. The MCP reply in step 04 is the sample's own text about the sample's own region. Nothing in it
     is written here: the page, the id, the version and the words all come out of the region the
     answer pane cites, which is why this suite compiles the real sample instead of a stub.
  3. The first paint -- the markup a keyboard and a screen reader meet before any JavaScript runs --
     is four ordered targets, a progress line and step 04's panel announced closed.
*/

const model = toVisualWorldModel(exploreSampleWorld, exploreSampleDocuments);
const answers = buildExploreAnswerViews(exploreSampleAnswers, model.evidence);
const worldId = model.worldId;
const cited = answers[0].regions[0];
const journey = () => buildExploreProofJourney({ worldId, answers, model });

const markup = (list: ExploreAnswerView[] = answers, walked: ExploreProofStepId[] = []) =>
  renderToStaticMarkup(
    createElement(ProofJourney, {
      model,
      answers: list,
      worldId,
      walked,
      onEvidence: () => {},
      onWorld: () => {},
      onChange: () => {},
      onWalk: () => {},
    }),
  );
const disabledButtons = (html: string) => (html.match(/<button[^>]*disabled/g) ?? []).length;

describe("the four steps a visitor is given", () => {
  it("is the order §8-7 asks for: evidence, relations, change, MCP", () => {
    expect(EXPLORE_PROOF_STEPS.map((step) => step.id)).toEqual(["evidence", "world", "change", "mcp"]);
    expect(EXPLORE_PROOF_STEPS.map((step) => step.ordinal)).toEqual(["01", "02", "03", "04"]);
  });

  it("adds up to the three minutes the eyebrow promises", () => {
    const seconds = EXPLORE_PROOF_STEPS.reduce((total, step) => total + step.seconds, 0);
    expect(seconds).toBe(180);
    expect(EXPLORE_PROOF_COPY.eyebrow).toContain("THREE MINUTES");
    expect(EXPLORE_PROOF_COPY.progress(0, 4)).toBe("0 of 4 done");
  });

  it("gives every step an action and a body long enough to say what it opens", () => {
    for (const step of EXPLORE_PROOF_STEPS) {
      expect(step.action.length, step.id).toBeGreaterThan(8);
      expect(step.body.length, step.id).toBeGreaterThan(60);
    }
  });
});

/*
  The stage is a client component and cannot be imported here without a DOM, so the wiring is read as
  source, the way `funnel-events.test.ts` reads its own call sites: the fact worth pinning is that
  each step's callback reaches an opener that already existed, in the shipped file.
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
    expect(stage).toContain('if (next.length === EXPLORE_PROOF_STEPS.length) trackFunnelOnce("explore_proof_completed")');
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

describe("the journey's first paint", () => {
  it("introduces four steps and says how far the reader has got", () => {
    const html = markup();
    expect(html).toContain("GUIDED TOUR · ABOUT THREE MINUTES");
    expect(html).toContain("Check one answer in four steps. No account needed.");
    expect(html).toContain("Tour progress");
    expect(html).toContain("0 of 4 done");
  });

  it("is an ordered list of the four steps, in order", () => {
    const html = markup();
    expect(html).toContain("<ol");
    expect(html.match(/<li/g)?.length).toBe(EXPLORE_PROOF_STEPS.length);
    const positions = EXPLORE_PROOF_STEPS.map((step) => html.indexOf(`data-proof-step="${step.id}"`));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("gives each step a target named for what it does, and every target is pressable", () => {
    const html = markup();
    for (const step of EXPLORE_PROOF_STEPS) expect(html).toContain(step.action);
    expect(disabledButtons(html)).toBe(0);
  });

  it("opens step 01 on the passage the answer cites, named by its file and page", () => {
    const html = markup();
    expect(html).toContain(cited.filename);
    expect(html).toContain(`page ${cited.page}`);
  });

  it("keeps the sentences one press away rather than open on the first screen", () => {
    const html = markup();
    expect(html).toContain("<details");
    expect(html).toContain("What each step shows");
    for (const step of EXPLORE_PROOF_STEPS) expect(html).toContain(step.body);
  });

  it("announces step 04's panel as collapsed and does not render it", () => {
    const html = markup();
    expect(html).toContain('aria-controls="proof-journey-exchange"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-proof-exchange="recorded"');
    expect(html).not.toContain("One example question and the reply your AI receives");
  });

  it("shows the steps already walked, and says which of them", () => {
    const html = markup(answers, ["evidence", "world"]);
    expect(html).toContain("2 of 4 done");
    expect(html).toContain('data-proof-step="evidence" data-walked="1"');
    expect(html).toContain('data-proof-step="change" data-walked="0"');
    expect(html).toContain("DONE");
  });

  it("leaves a step unpressed only while the sample has nothing behind it", () => {
    const empty = markup([]);
    expect(empty).toContain("This sample has no prepared answer to replay, so no exchange is shown.");
    // The passage, the object and the recorded reply all come out of a prepared answer, so with none
    // the three of them are disabled. The comparison is the two compiles' own, and stays.
    expect(disabledButtons(empty)).toBe(3);
  });

  it("keeps the machinery off the entry: no digest, no coordinates label, no absolute promise", () => {
    const html = markup();
    expect(html).not.toMatch(/sha256/i);
    expect(html).not.toMatch(/bbox/i);
    expect(html).not.toMatch(/100%|unlimited|free forever/i);
  });
});

describe("every conversion exit of the stage is counted", () => {
  const stage = readFileSync(join(import.meta.dirname, "../components/explore/explore-stage.tsx"), "utf8");

  it("fires explore_to_signup for the access action wherever it is drawn, in either posture", () => {
    // Not `action.href === "/login"`: while checkout is closed the access action is /contact and used to count zero.
    expect(stage).not.toContain('action.href === "/login"');
    expect(stage).toContain('trackFunnel("explore_to_signup", { cta })');
    for (const place of ["header", "act", "end"]) expect(stage).toContain(`trackAccess("${place}")`);
  });

  it("counts the two Pricing links as explore_to_pricing, and gives that link no purchase parameter", () => {
    expect(stage).toContain('trackFunnel("explore_to_pricing", { cta })');
    for (const place of ["header", "end"]) expect(stage).toContain(`trackPricing("${place}")`);
    expect(stage).toContain('(cta: "header" | "end") => trackFunnel("explore_to_pricing"');
    // The closing Pricing link is its own card under the closing section, not a third action beside the two buttons.
    const card = stage.slice(stage.indexOf("<aside className={styles.bridge}"), stage.indexOf("</aside>"));
    expect(card).toContain('<Link href="/pricing" onClick={() => trackPricing("end")}>See pricing');
    expect(card).not.toMatch(/checkout|offer=|next=/);
    expect(stage).not.toMatch(/\/pricing\?/);
    expect(stage).not.toMatch(/href="\/pricing[^"]+"/);
  });

  it("starts and completes the experience only from a reader's own action, never from a link", () => {
    expect(stage).toContain('trackExploreProgress("act", next);');
    expect(stage).toContain('trackExploreProgress("object");');
    expect(stage).toContain('trackExploreProgress("ask");');
    expect(stage).toContain("act === EXPLORE_ACTS[EXPLORE_ACTS.length - 1].act");
    // Deep-link restoration (load and popstate) reports explore_entered and nothing of the two new names.
    const restore = stage.slice(stage.indexOf("const restoreFromUrl"), stage.indexOf("const restore = () =>"));
    expect(restore).toContain('trackFunnel("explore_entered"');
    expect(restore).not.toContain("trackExploreProgress");
    expect(restore).not.toMatch(/explore_start|explore_complete/);
  });

  it("walks the acts with one next-step control and ends it on the access action", () => {
    expect(stage).toContain("data-next-step=");
    expect(stage).toContain("const nextAct = EXPLORE_ACTS[actIndex + 1]");
    // The phone's object step hands over to the source, not past it to the Change act.
    expect(stage).toMatch(/scene === "object_focus" \? \(\s*\/\/[^\n]*\n\s*<button type="button" onClick=\{\(\) => enter\("evidence"\)\}/);
  });
});

describe("a step counts however it was reached", () => {
  it("maps each act to its step, and the phone's half-way object view to none", () => {
    expect(["entry", "ask", "object_focus"].map((act) => proofStepForAct(act as "entry"))).toEqual([null, null, null]);
    expect(proofStepForAct("world")).toBe("world");
    expect(proofStepForAct("evidence")).toBe("evidence");
    expect(proofStepForAct("change_compare")).toBe("change");
  });

  it("restores only known steps from storage, once each, and nothing from a broken value", () => {
    expect(parseWalkedSteps('["mcp","evidence","evidence","nope"]')).toEqual(["evidence", "mcp"]);
    for (const raw of [null, "", "{", '"evidence"', "{}"]) expect(parseWalkedSteps(raw)).toEqual([]);
  });
});
