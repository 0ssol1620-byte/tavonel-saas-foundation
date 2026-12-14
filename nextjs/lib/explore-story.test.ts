import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  exploreChangeBaselineDocument,
  exploreChangeStory,
  exploreChangeTimeline,
} from "./explore-change";
import {
  exploreSampleAnswers,
  exploreSampleArtifact,
  exploreSampleDocuments,
  exploreSampleWorld,
  type ExploreSampleAnswer,
} from "./explore-sample";
import { EVIDENCE_EXCEEDS_ANSWER_LIMIT } from "./grounded-ask";
import { STATE_WORD } from "../components/explore/parallel-view";
import {
  DEEP_LINK_ACTS,
  EXPLORE_ACTS,
  EXPLORE_COPY,
  actFromQuery,
  buildExploreAnswerViews,
  boundExploreChangeView,
  buildExploreChangeView,
  citedRegionIds,
  evidenceIdFromQuery,
  revisionOf,
  sheetRegions,
  verificationOf,
  walkFor,
  type ExploreAnswerView,
} from "./explore-story";
import { toVisualWorldModel } from "./visual-world-model";
import { readTavonelSheets } from "./tavonel-sheets";

/*
  What the stage is allowed to say, and what it is allowed to open.

  Three separate obligations live here. The first is the state machine: a deep link may only
  reach a state the stage can render, and anything else lands on the entry. The second is that
  the Change act's headline number is the same number the diff produced -- `reached` is
  re-derived here rather than trusted. The third is the copy rule.

  On the copy rule: SPEC 13.3's barred phrases and readiness overclaims are enforced repo-wide by
  `lib/brand-copy.test.ts` over a list of surfaces, and this lane's surfaces are not yet on that
  list -- adding the rows is a one-line edit to a file another lane owns this week. Rather than
  ship public copy that nothing checks, the same two lists are applied here to the files this
  lane added. When the rows land in COPY_SURFACES this block becomes redundant and should be
  deleted, not kept as a second source of truth.
*/

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(`${root}${path}`, "utf8");

const SURFACES = [
  "lib/explore-story.ts",
  "app/explore/page.tsx",
  "components/explore/explore-stage.tsx",
  "components/explore/world-act.tsx",
  "components/explore/evidence-act.tsx",
  "components/explore/change-act.tsx",
  "components/explore/ask-overlay.tsx",
  "components/explore/technical-details.tsx",
  "components/world-visual/world-canvas.tsx",
  "components/world-visual/source-sheet.tsx",
];

const BARRED = ["unlock your data", "second brain", "100% accurate", "never hallucinates", "better than rag", "ai brain"];
const OVERCLAIMS = ["generally available", "production-ready", "fully automated ontology"];

const model = toVisualWorldModel(exploreSampleWorld, exploreSampleDocuments);
const change = buildExploreChangeView(
  exploreChangeStory,
  exploreChangeBaselineDocument,
  exploreChangeTimeline,
);

describe("the act a link may ask for", () => {
  it("accepts the three deep-linkable acts, and the one alias the landing already published", () => {
    // BQ-078: `?act=source` was a live landing CTA that resolved to nothing, so the page's one
    // promise of the source delivered its front door. It resolves to the act that opens a region
    // on its page. This is not a fourth act -- it is a fourth spelling of the second one, which is
    // what the second assertion holds: three states, four ways a URL may name them.
    expect(Object.keys(DEEP_LINK_ACTS)).toEqual(["world", "evidence", "change", "source"]);
    expect(new Set(Object.values(DEEP_LINK_ACTS)).size).toBe(3);
    expect(actFromQuery("source")).toBe("evidence");
    for (const [query, act] of Object.entries(DEEP_LINK_ACTS)) expect(actFromQuery(query)).toBe(act);
  });

  it("resolves every rail entry to the state that rail entry draws", () => {
    // The rail and the URL are two ways into the same six states (§4.2). A rail entry whose
    // query string resolved somewhere else would make `/explore?act=x` and clicking X two
    // different things.
    for (const entry of EXPLORE_ACTS) expect(actFromQuery(entry.query)).toBe(entry.act);
  });

  it("sends everything else to the entry", () => {
    const rejected = [
      undefined,
      "",
      "ask",
      // The internal state names are not link targets; only the three query words are.
      "object_focus",
      "change_compare",
      "entry",
      "WORLD",
      "../admin",
      // A prototype key is a string that resolves on any object literal. It must not name an act.
      "constructor",
      "toString",
      ["change", "world"],
    ];
    for (const value of rejected) {
      expect(actFromQuery(value as string | string[] | undefined), String(value)).toBe(
        Array.isArray(value) ? "change_compare" : "entry",
      );
    }
  });
});

describe("the region a link may ask for", () => {
  it("resolves a region the shipped World actually holds", () => {
    const region = model.evidence[0].id;
    expect(evidenceIdFromQuery(region, model.evidence)).toBe(region);
    // `?evidence=` and `?act=` are two different requests. A region is always more specific, and
    // the stage reads it that way; this asserts the resolver does not silently drop one for the
    // other by resolving both against the same list.
    expect(actFromQuery("change")).toBe("change_compare");
  });

  it("refuses a region that is not in the composition the page sent", () => {
    // A stale link, a mistyped id, a prototype key and an id from some other World all resolve
    // to null so the stage falls back to its own opening region rather than addressing nothing.
    for (const value of [undefined, "", "constructor", "toString", "region-that-never-existed", "__proto__"]) {
      expect(evidenceIdFromQuery(value, model.evidence), String(value)).toBeNull();
    }
    // The array form a repeated query parameter produces takes the first value, like `act`.
    expect(evidenceIdFromQuery([model.evidence[0].id, "nonsense"], model.evidence)).toBe(model.evidence[0].id);
    expect(evidenceIdFromQuery(["nonsense", model.evidence[0].id], model.evidence)).toBeNull();
  });
});

describe("the Change act's numbers are the diff's numbers", () => {
  it("re-derives the headline count from the three partitions", () => {
    expect(change.reached).toBe(change.counts.added + change.counts.removed + change.counts.rebuilt);
    expect(change.reached).toBe(exploreChangeStory.affectedNodeIds.length);
    expect(change.counts.untouched).toBe(exploreChangeStory.untouchedNodeIds.length);
  });

  it("names the baseline and every arrival by the file that is in the repository", () => {
    expect(change.baseline.filename).toBe(exploreChangeBaselineDocument.filename);
    expect(change.baseline.manifestDigest).not.toBe(change.after.manifestDigest);
    expect(change.arrivals.map((arrival) => arrival.documentId))
      .toEqual(exploreChangeStory.arrivals.map((arrival) => arrival.documentId));
    // One arriving filing is one new source version; the view refuses to build if they disagree.
    expect(change.arrivals.length).toBe(change.sourceRevisions.added);
    for (const arrival of change.arrivals) {
      expect(arrival.filename, arrival.documentId).toBeTruthy();
      expect(arrival.excerpt.length, arrival.documentId).toBeGreaterThan(0);
    }
  });

  it("shows objects named by the full-world diff without requiring a fabricated carry-over", () => {
    const affected = new Set(change.affectedNodeIds);
    expect(model.focus.some((id) => affected.has(id))).toBe(true);
    if (change.untouchedNodeIds.length === 0) expect(change.counts.untouched).toBe(0);
  });

  it("bounds the shipped id lists to the model without moving the totals", () => {
    // The stage and the Change act only intersect these lists with the drawn placements,
    // so the page ships the intersection with the bounded model; `reached`/`counts` keep
    // naming the full diff. The shown counts the act prints must not move.
    const shipped = boundExploreChangeView(change, model.focus);
    const shippedIds = new Set(model.focus);
    expect(shipped.affectedNodeIds.every((id) => shippedIds.has(id))).toBe(true);
    expect(shipped.untouchedNodeIds.every((id) => shippedIds.has(id))).toBe(true);
    expect(shipped.reached).toBe(change.reached);
    expect(shipped.counts).toEqual(change.counts);
    const inFocus = new Set(model.focus);
    expect(shipped.affectedNodeIds.filter((id) => inFocus.has(id)).length)
      .toBe(change.affectedNodeIds.filter((id) => inFocus.has(id)).length);
    expect(shipped.untouchedNodeIds.filter((id) => inFocus.has(id)).length)
      .toBe(change.untouchedNodeIds.filter((id) => inFocus.has(id)).length);
    // The unbounded lists name the whole diff; the shipped ones name at most the model.
    expect(shipped.affectedNodeIds.length + shipped.untouchedNodeIds.length)
      .toBeLessThan(change.affectedNodeIds.length + change.untouchedNodeIds.length);
    expect(shipped.affectedNodeIds.length + shipped.untouchedNodeIds.length)
      .toBeLessThanOrEqual(shippedIds.size);
    // revisionOf reads these lists with `.includes`: for every drawn object (all the Evidence act can
    // select) the bounded view must answer exactly as the unbounded one; an unshipped id reads unknown.
    const drawn = boundExploreChangeView(change, model.nodes.map((node) => node.id));
    for (const node of model.nodes) expect(revisionOf(drawn, node.id), node.id).toBe(revisionOf(change, node.id));
    const dropped = change.affectedNodeIds.find((id) => !model.nodes.some((node) => node.id === id));
    if (dropped) expect(revisionOf(drawn, dropped)).toBe("unknown");
  });
  it("claims no equivalence, shows no PASS and names no absence", () => {
    expect(change.equivalence.state).toBe("not_yet");
    // Comments in the act discuss the badge by name in order to say why it is absent, so the
    // check runs against the source with its own rationale stripped out.
    const rendered = read("components/explore/change-act.tsx")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/^\s*\/\/.*$/gm, " ");
    expect(rendered).not.toMatch(/\bPASS\b/);
    expect(rendered).not.toContain("not_yet");
    /*
      BA-028 tightened this case rather than replacing it. The old assertion let the act publish
      a FULL-REBUILD EQUIVALENCE heading over a NOT ESTABLISHED IN THIS DEPLOYMENT state as long
      as a copy constant said "two complete compiles" somewhere. Now the positive fact has to be
      in the caption, and the named absence and the equivalence vocabulary must not be on the act
      at all -- including through a constant the act could reach for again.
    */
    expect(EXPLORE_COPY.changeCaption).toContain("complete compiles");
    expect(EXPLORE_COPY.changeCaption).toContain("measured");
    expect(EXPLORE_COPY).not.toHaveProperty("equivalenceHeading");
    expect(EXPLORE_COPY).not.toHaveProperty("equivalenceLead");
    for (const phrase of ["EQUIVALEN", "NOT ESTABLISHED", "THIS DEPLOYMENT"]) {
      expect(rendered.toUpperCase(), phrase).not.toContain(phrase);
    }
    for (const surface of ["lib/explore-story.ts", "components/explore/change-act.tsx"]) {
      const copy = read(surface).replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
      expect(copy.toLowerCase(), `${surface} still names the deployment`).not.toContain("this deployment");
    }
  });

  it("leads the act with the three measured figures rather than with a limitation", () => {
    /*
      BA-033. The lead is rendered from props, so this asserts the shape -- that the act reads
      the counts it prints -- rather than the numbers. The numbers are pinned to the two frozen
      compiles by `explore-change.test.ts`; restating them here would be a second source for them.
    */
    const act = read("components/explore/change-act.tsx");
    expect(act).toContain("styles.changeLead");
    expect(act).toContain('count(change.arrivals.length, "filing")');
    expect(act).toContain('count(change.counts.rebuilt, "object")');
    expect(act).toContain("change.counts.untouched.toLocaleString");
    // "1 filings" and "1 retain" were the grammar BA-033 named. Both now branch on the count.
    expect(act).toContain('change.counts.rebuilt === 1 ? "was" : "were"');
    expect(act).toContain('shownUntouched === 1 ? "retains" : "retain"');
    // The word the act may not use about the one real compiled artifact on the site.
    expect(EXPLORE_COPY.changeTimelineNote).not.toMatch(/\bdemo\b/i);
    expect(EXPLORE_COPY.changeCaption).not.toMatch(/\bdemo\b/i);
    // The positive statement of the same fact the removed clause carried.
    expect(EXPLORE_COPY.changeTimelineNote)
      .toContain("a full compile of the corpus as it stood");
  });
});

/*
  E8. Revision and verification are two attributes. Revision is read from the diff and says "unknown"
  where the diff is silent; verification has no producer, so it cannot say anything else. The
  Change act still draws the complement of `affectedNodeIds` as unchanged (`changeStates`), which is
  only true while the diff places every object of the World on one side or the other -- so that
  partition is pinned here, and a diff that stops covering the World fails here before the act
  starts calling an unplaced object UNCHANGED.
*/
describe("revision and verification are separate attributes", () => {
  const view = { affectedNodeIds: ["a", "b"], untouchedNodeIds: ["c"] };

  it("reads revision from the diff and refuses to infer it from absence", () => {
    expect(revisionOf(view, "a")).toBe("changed");
    expect(revisionOf(view, "c")).toBe("unchanged");
    // Neither list names it: the complement of "changed" is not "unchanged".
    expect(revisionOf(view, "z")).toBe("unknown");
    // A diff that names it on both sides is a contradiction, not a revision.
    expect(revisionOf({ affectedNodeIds: ["a"], untouchedNodeIds: ["a"] }, "a")).toBe("unknown");
    expect(revisionOf({ affectedNodeIds: [], untouchedNodeIds: [] }, "a")).toBe("unknown");
  });

  it("has no producer for a verified or an unresolved object", () => {
    for (const node of model.nodes) expect(verificationOf(node), node.id).toBe("not_evaluated");
    const source = read("lib/explore-story.ts")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/^\s*\/\/.*$/gm, " ");
    const body = /export function verificationOf[\s\S]*?\r?\n\}/.exec(source)?.[0] ?? "";
    expect(body, "the function body was found").toContain("not_evaluated");
    expect(body).not.toMatch(/verified|unresolved/);
  });

  it("keeps the act from printing a verification verdict, and the drawer from skipping it", () => {
    const act = read("components/explore/evidence-act.tsx")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/^\s*\/\/.*$/gm, " ")
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, " ");
    expect(act).not.toMatch(/Verification[\s\S]{0,80}VERIFIED/i);
    expect(act).not.toContain("Verification");
    expect(act).not.toContain("NOT EVALUATED");
    const drawer = read("components/explore/technical-details.tsx");
    expect(drawer).toContain("<dt>Verification</dt>");
    expect(drawer).toContain("selection.verification");
  });

  it("guards the split the Change act's complement relies on: every object of the World is on exactly one side", () => {
    const affected = new Set(change.affectedNodeIds);
    const untouched = new Set(change.untouchedNodeIds);
    const world = new Set(exploreSampleWorld.objects.map((object) => object.id));
    for (const id of affected) expect(untouched.has(id), `${id} is on both sides`).toBe(false);
    for (const id of world) expect(affected.has(id) !== untouched.has(id), `${id} is on neither or both side`).toBe(true);
    // What the diff names beyond the World is only what the arrivals removed from the baseline.
    const beyond = [...affected, ...untouched].filter((id) => !world.has(id)).sort();
    expect(beyond).toEqual(exploreChangeStory.diff.objects.removed.map((object) => object.id).sort());
    // The drawn composition is a subset of the World, so each drawn object has a revision other than "unknown".
    for (const node of model.nodes) expect(revisionOf(change, node.id), node.id).not.toBe("unknown");
  });
});

describe("every citation the Ask offers can be opened", () => {
  const views = buildExploreAnswerViews(exploreSampleAnswers, model.evidence);

  it("resolves each cited region to a region the stage can render", () => {
    const ids = new Set(model.evidence.map((item) => item.id));
    expect(views).toHaveLength(exploreSampleAnswers.length);
    for (const view of views) {
      expect(view.regions.length).toBeGreaterThan(0);
      for (const region of view.regions) expect(ids.has(region.evidenceId), region.evidenceId).toBe(true);
    }
  });

  it("carries the retriever's status, complete answer and reason rather than a preview", () => {
    for (const [index, view] of views.entries()) {
      const source = exploreSampleAnswers[index];
      expect(view.question).toBe(source.question);
      expect(view.status, view.question).toBe(source.status);
      expect(view.answer, view.question).toBe(source.answer);
      expect(view.reason, view.question).toBe(source.reason);
      expect(view.regions.map((region) => region.excerpt)).toEqual(source.citations.map((citation) => citation.excerpt));
    }
    // The Company Background question used to abstain on length; since WO-ASK-0 it answers with windows.
    const company = views.find((view) => view.question.includes("Company Background"));
    expect(company?.status).toBe("grounded");
    expect(company?.answer).not.toBe("");
    expect(company?.reason).not.toBe(EVIDENCE_EXCEEDS_ANSWER_LIMIT);
    expect(company!.regions.length).toBeGreaterThan(0);
    expect(views.filter((view) => view.status === "grounded").length).toBe(views.length);
  });

  it("has words for every abstention reason it accepts, keyed by the retriever's own code", () => {
    expect(Object.keys(EXPLORE_COPY.askAbstentions)).toEqual([EVIDENCE_EXCEEDS_ANSWER_LIMIT]);
    const overflow = EXPLORE_COPY.askAbstentions.EVIDENCE_EXCEEDS_ANSWER_LIMIT;
    expect(overflow).toContain("evidence selected");
    expect(overflow).toContain("complete-answer limit");
    expect(overflow).toContain("partial answer is not shown");
    expect(overflow).not.toContain(EVIDENCE_EXCEEDS_ANSWER_LIMIT);
  });

  it("has an object to select for every cited region", () => {
    for (const view of views) {
      for (const region of view.regions) {
        expect(
          model.nodes.some((node) => node.evidenceRefs.includes(region.evidenceId)),
          region.evidenceId,
        ).toBe(true);
      }
    }
  });
});

describe("the answer adapter carries the retriever's state and refuses a malformed one", () => {
  /*
    Bounded fixtures over one real shipped region, so the binding is the stage's own and only the
    answer state varies. The qualifier sits past character 417 -- exactly what a clipped preview
    loses -- so a view that fell back to the preview would drop it.
  */
  const region = model.evidence[0];
  const FULL = `${"Net sales rose in every reportable segment during the quarter. ".repeat(7)}except Greater China, where net sales declined 3% to $15.4 billion in the three months ended December 27, 2025.`;
  const PREVIEW = `${FULL.slice(0, 417)}...`;
  const citation = (overrides: Partial<ExploreSampleAnswer["citations"][number]> = {}) => ({
    evidenceId: "evidence-fixture",
    sourceId: region.sourceId,
    sourceVersionId: region.sourceVersionId,
    pageNumber1: region.page,
    bbox1000: [...region.bbox1000] as [number, number, number, number],
    authority: "official",
    relevance: 1,
    claimIds: [],
    entityIds: [],
    authorityTier: "official",
    relevanceBreakdown: { lexical: 1, graph: 0, temporal: 0, authority: 1 },
    excerpt: PREVIEW,
    // The citation shape since WO-ASK-0; the view builder under test does not read it.
    window: { start: 0, end: 417, regionLength: FULL.length },
    // Since 2026-12-12 every excerpt carries the untrusted-content label; not read here either.
    trust: { untrustedContent: true as const, instructionLike: false },
    ...overrides,
  });
  const fixture = (overrides: Partial<ExploreSampleAnswer>): ExploreSampleAnswer => ({
    question: "Fixture question?",
    status: "grounded",
    answer: FULL,
    reason: null,
    citations: [citation()],
    ...overrides,
  });

  it("shows a grounded answer whole, with the qualifier the preview cut off", () => {
    expect(FULL.indexOf("except Greater China")).toBeGreaterThan(417);
    const [view] = buildExploreAnswerViews([fixture({})], model.evidence);
    expect(view.status).toBe("grounded");
    expect(view.reason).toBeNull();
    expect(view.answer).toBe(FULL);
    expect(view.answer).toContain("except Greater China, where net sales declined 3% to $15.4 billion");
    expect(view.answer).toContain("December 27, 2025");
    expect(view.regions[0].excerpt).toBe(PREVIEW);
    expect(view.regions[0].excerpt).not.toContain("except Greater China");
    expect(view.regions[0].evidenceId).toBe(region.id);
  });

  it("carries an overflow abstention with no answer text and its source links still resolved", () => {
    const [view] = buildExploreAnswerViews(
      [fixture({ status: "abstained", answer: "", reason: EVIDENCE_EXCEEDS_ANSWER_LIMIT })],
      model.evidence,
    );
    expect(view.status).toBe("abstained");
    expect(view.answer).toBe("");
    expect(view.reason).toBe(EVIDENCE_EXCEEDS_ANSWER_LIMIT);
    expect(view.regions).toEqual([
      {
        evidenceId: region.id,
        sourceId: region.sourceId,
        filename: region.filename,
        page: region.page,
        excerpt: PREVIEW,
        relevance: 1,
      },
    ]);
  });

  it.each([
    ["grounded with no answer text", { answer: "" }],
    ["grounded with whitespace only", { answer: "  \n " }],
    ["grounded with a reason", { reason: EVIDENCE_EXCEEDS_ANSWER_LIMIT }],
    ["abstained with a preview standing in as the answer", { status: "abstained", answer: PREVIEW, reason: EVIDENCE_EXCEEDS_ANSWER_LIMIT }],
    ["abstained without a reason", { status: "abstained", answer: "", reason: null }],
    ["abstained for a reason the stage cannot say", { status: "abstained", answer: "", reason: "NO_REGION_BOUND_EVIDENCE_MATCH" }],
    ["abstained for a prototype key", { status: "abstained", answer: "", reason: "constructor" }],
    ["an unknown status", { status: "maybe" }],
    ["a missing answer", { answer: undefined }],
  ] as unknown as Array<[string, Partial<ExploreSampleAnswer>]>)("refuses a view that is %s", (_label, overrides) => {
    expect(() => buildExploreAnswerViews([fixture(overrides)], model.evidence)).toThrow(/explore_answer_state_invalid/);
  });

  it("refuses an unresolved citation and an answer with nothing to cite", () => {
    const unresolved = fixture({ citations: [citation({ sourceId: "source-that-is-not-shipped" })] });
    expect(() => buildExploreAnswerViews([unresolved], model.evidence)).toThrow(/explore_answer_citation_unresolved/);
    const abstainedUnresolved = fixture({
      status: "abstained",
      answer: "",
      reason: EVIDENCE_EXCEEDS_ANSWER_LIMIT,
      citations: [citation({ bbox1000: [0, 0, 1, 1] })],
    });
    expect(() => buildExploreAnswerViews([abstainedUnresolved], model.evidence)).toThrow(/explore_answer_citation_unresolved/);
    expect(() => buildExploreAnswerViews([fixture({ citations: [] })], model.evidence)).toThrow(/explore_answer_has_no_regions/);
    expect(() => buildExploreAnswerViews([fixture({ citations: [] })], [])).toThrow(/explore_answer_has_no_regions/);
  });
});

describe("public copy on this lane's surfaces", () => {
  it("describes the answers the page actually shows: verbatim windows marked with …, not whole regions or nothing", () => {
    // WO-ASK-0: at least one prepared answer is a window of a longer region, so the note may not
    // claim complete text or that a long answer is withheld; it has to name the marker it shows.
    expect(exploreSampleAnswers.some((answer) => answer.status === "grounded" && answer.answer.includes("…"))).toBe(true);
    expect(EXPLORE_COPY.askNote).toContain("…");
    expect(EXPLORE_COPY.askNote).toMatch(/word for word/);
    expect(EXPLORE_COPY.askNote).not.toMatch(/complete text|no answer is shown|too long to show/i);
  });

  it.each(SURFACES)("keeps every barred phrase out of %s", (surface) => {
    const source = read(surface).toLowerCase();
    for (const phrase of BARRED) expect(source, `SPEC 13.3 bars "${phrase}"`).not.toContain(phrase);
  });

  it.each(SURFACES)("makes no readiness overclaim in %s", (surface) => {
    const source = read(surface).toLowerCase();
    for (const phrase of OVERCLAIMS) expect(source, phrase).not.toContain(phrase);
  });

  it("labels the sample once, in the header", () => {
    // Masterplan 13.9: a sample says so once. Twice is the defensiveness that made the strongest
    // page on the site read as the weakest, so the words exist in exactly one place and are
    // rendered from exactly one reference.
    expect(EXPLORE_COPY.badge).toBe("INTERACTIVE SAMPLE");
    const literals = SURFACES.reduce(
      (total, surface) => total + (read(surface).match(/INTERACTIVE SAMPLE/g) ?? []).length,
      0,
    );
    expect(literals).toBe(1);
    expect(read("components/explore/explore-stage.tsx").match(/EXPLORE_COPY\.badge/g)).toHaveLength(1);
  });

  it("says TAVONEL and never the campaign name", () => {
    for (const surface of SURFACES) expect(read(surface)).not.toContain("FOLYNTA");
  });

  it("opens with the copy the blueprint asks for", () => {
    expect(EXPLORE_COPY.hero).toBe("Step inside a Compiled World.");
    expect(EXPLORE_COPY.enter).toBe("ENTER WORLD");
    expect(EXPLORE_COPY.worldHint).toBe("Select an object");
    expect(EXPLORE_COPY.endHeading).toBe("Try the same path with your own knowledge.");
  });

  /*
    BA-032. /knowledge-compiler publishes the glossary entry: a CANDIDATE is "a compiled result
    that has not been promoted ... nothing answers from it". Every object in this fixture is one,
    so the badge told a reader in our own words that the Ask act beside it answers from a World
    that answers nothing. The lifecycle is deliberately unchanged -- that is a product decision,
    not a copy one -- so this asserts both halves: the visitor-facing word changed and the
    artifact's own lifecycle did not.
  */
  it("labels the sample's objects for a visitor, not with the lifecycle enum", () => {
    expect(STATE_WORD.candidate).toBe("PUBLISHED SAMPLE");
    expect(exploreSampleArtifact.lifecycle, "the lifecycle itself is untouched").toBe("candidate");
    for (const surface of ["components/explore/parallel-view.tsx", "components/explore/evidence-act.tsx", "components/explore/evidence-workbench.tsx"]) {
      const rendered = read(surface).replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
      expect(rendered, `${surface} prints the enum at a visitor`).not.toContain('"CANDIDATE"');
      // E11. The workbench header printed `Candidate · inspect evidence`: the enum, title-cased, which
      // the quoted-constant check above cannot see.
      expect(rendered, `${surface} prints the enum at a visitor, title-cased`).not.toMatch(/Candidate\s*·/);
    }
  });

  /*
    BA-034. /explore is compiled by this repository's TypeScript collection compiler and the Core
    a customer's compile is dispatched to does not emit the same object count over the same bytes.
    The figure may be published; it may not be published bare, as though it were what a customer's
    compile would report. The qualifier is one shared string so the two public points of use
    cannot drift.
  */
  it("labels the sample's object count with the engine that produced it", () => {
    expect(EXPLORE_COPY.countsQualifier).toContain("public sample compiler");
    expect(EXPLORE_COPY.countsQualifier).toContain("customer workspace counts may differ");
    expect(EXPLORE_COPY.countsQualifier).not.toContain("repository");
    const drawer = read("components/explore/technical-details.tsx");
    expect(drawer).toContain("EXPLORE_COPY.countsQualifier");
    expect(drawer.replace(/\s+/g, " ")).toContain("Customer workspaces use the Core runtime");
    // Named beside the count, not in a paragraph somewhere under it.
    expect(drawer).toMatch(/<dt>Objects[^<]*<small>\{EXPLORE_COPY\.countsQualifier\}<\/small><\/dt>/);
  });
});
/*
  E3. The Change act's source links open the same verification surfaces the Evidence sheet's do, so
  they are the same link: `link-verify` (the verified-link grammar in app/tavonel.css: an underlined
  44px row), not a bare 14px green word. Every `styles.sourceLink` in change-act.tsx carries it.
*/
describe("the Change act's source links use the verified-link grammar", () => {
  const source = read("components/explore/change-act.tsx");
  it("gives every sourceLink the link-verify class", () => {
    const links = source.match(/styles\.sourceLink/g) ?? [];
    const verified = source.match(/link-verify \$\{styles\.sourceLink\}/g) ?? [];
    expect(links.length).toBeGreaterThanOrEqual(2);
    expect(verified.length).toBe(links.length);
  });
});
/*
  E1. Changing act (or opening the source on a phone) lands the reader at the top of what they opened.
  The stage and the workbench each call `scrollIntoView({ block: "start", behavior: "instant" })` from an
  effect that only a reader-made change arms: never for the first render or a deep link, never for
  Back/Forward, never animated. A site bar is sticky above the stage; the root's scroll-padding clears it.
*/
describe("an act change scrolls to its arrival point", () => {
  const stage = read("components/explore/explore-stage.tsx");
  const workbench = read("components/explore/evidence-workbench.tsx");
  const code = (source: string) => source.replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it("scrolls instantly to the top of the stage and of the pane switcher", () => {
    for (const source of [stage, workbench]) {
      // "instant", not "auto": the root's `scroll-behavior: smooth` (app/tavonel.css) makes "auto" glide.
      expect(source).toContain('scrollIntoView({ block: "start", behavior: "instant" })');
      expect(code(source)).not.toMatch(/behavior:\s*"(smooth|auto)"/);
      expect(code(source)).not.toContain(".focus(");
    }
  });

  it("is armed by enter() and disarmed by restoring from the URL, so a deep link or Back never scrolls", () => {
    const body = (name: string) => code(stage).slice(code(stage).indexOf(name));
    expect(body("const enter = useCallback")).toMatch(/^[^]*?arriving\.current = next;/);
    expect(body("const restoreFromUrl = useCallback")).toMatch(/^[^]*?arriving\.current = null;/);
    expect(code(stage)).toMatch(/if \(requested === act\) stageRef\.current\?\.scrollIntoView/);
    // openAsk / closeAsk are overlays on the act already in view: neither arms the scroll.
    expect(body("const openAsk = useCallback").slice(0, body("const openAsk = useCallback").indexOf("useEffect"))).not.toContain("arriving");
  });

  it("scrolls the workbench only from a citation tap, and only where the switcher is drawn", () => {
    expect(code(workbench)).toContain("arrivingAtSource.current = mobilePane !== \"source\"");
    expect(code(workbench)).toContain("switcher.current.offsetParent !== null");
  });

  it("leaves room for the sticky site bar through the root's scroll-padding, not a second margin", () => {
    // app/tavonel.css: `html { scroll-padding-top: calc(var(--header) + 16px) }` already clears the bar (84px at 1440 and 390);
    // a scroll-margin-top on the target would be counted twice and push the stage's top under the bar.
    expect(readTavonelSheets()).toMatch(/html \{[^}]*scroll-padding-top:\s*calc\(var\(--header\) \+ 16px\)/);
    expect(read("components/explore/explore-stage.module.css")).not.toContain("scroll-margin-top");
    expect(read("components/explore/evidence-workbench.module.css")).not.toContain("scroll-margin-top");
  });
});

/*
  E7. A passage opened from an answer walks that answer's cited regions. The owner object is not
  changed: the sample's three answers are all held by the same topic, and only the walk's range moves.
*/
describe("an opened answer walks its own cited regions", () => {
  const views = buildExploreAnswerViews(exploreSampleAnswers, model.evidence);
  const stage = read("components/explore/explore-stage.tsx").replace(/\r\n/g, "\n");
  const act = read("components/explore/evidence-act.tsx").replace(/\r\n/g, "\n");
  const body = (name: string) => stage.slice(stage.indexOf(name), stage.indexOf("\n  );\n", stage.indexOf(name)));

  it("hands over a grounded answer's citations in the order it quotes them, and nothing for an abstention", () => {
    for (const view of views) expect(citedRegionIds(view), view.question).toEqual(view.regions.map((region) => region.evidenceId));
    const abstained = { ...views[0], status: "abstained", answer: "", reason: "EVIDENCE_EXCEEDS_ANSWER_LIMIT" } as ExploreAnswerView;
    expect(citedRegionIds(abstained)).toBeUndefined();
    expect(citedRegionIds(undefined)).toBeUndefined();
  });

  it("walks exactly the cited regions in cited order, each once", () => {
    for (const view of views) {
      const cited = citedRegionIds(view)!;
      expect(walkFor(cited, model.evidence)?.map((region) => region.id), view.question).toEqual(cited);
    }
    const [a, b] = [model.evidence[0].id, model.evidence[1].id];
    expect(walkFor([b, a, b], model.evidence)?.map((region) => region.id)).toEqual([b, a]);
  });

  it("fails closed: nothing to walk, or one id the model does not carry, is no walk -- never a shorter one", () => {
    expect(walkFor(null, model.evidence)).toBeNull();
    expect(walkFor(undefined, model.evidence)).toBeNull();
    expect(walkFor([], model.evidence)).toBeNull();
    expect(walkFor([model.evidence[0].id, "region-that-never-existed"], model.evidence)).toBeNull();
  });

  it("draws the owner's regions plus every cited one the owner does not hold, owner's first", () => {
    const walk = walkFor(citedRegionIds(views[0]), model.evidence)!;
    const owned = [model.evidence.find((region) => !walk.some((item) => item.id === region.id))!, walk[1]];
    const sheet = sheetRegions(owned, walk);
    expect(sheet.map((region) => region.id)).toEqual([owned[0].id, walk[1].id, walk[0].id, ...walk.slice(2).map((region) => region.id)]);
    expect(new Set(sheet.map((region) => region.id)).size).toBe(sheet.length);
    expect(sheetRegions(owned, null).map((region) => region.id)).toEqual(owned.map((region) => region.id));
  });

  it("changes the range of the walk and nothing else: the owner rule and the object path stand", () => {
    expect(stage).toMatch(/node\.kind === "Claim" && node\.evidenceRefs\.includes\(regionId\)\) \?\?\s+model\.nodes\.find\(\(node\) => node\.evidenceRefs\.includes\(regionId\)\)/);
    // Only the answer openers hand a list over; the proof journey, the object paths and the URL do not.
    expect(read("components/explore/proof-journey.tsx")).toContain("onEvidence(region.id)");
    expect(read("components/explore/evidence-workbench.tsx")).toContain("onOpenRegion(active.id, citedRegionIds(answer))");
    expect(read("components/explore/ask-overlay.tsx")).toContain("onOpenRegion(region.evidenceId, citedRegionIds(answer))");
    for (const opener of ["const enter = useCallback", "const selectNode = useCallback", "const restoreFromUrl = useCallback"]) {
      expect(body(opener), opener).toContain("setCited(null)");
    }
    expect(body("const openRegion = useCallback")).toContain("setCited(citedIds ?? null)");
    // The two position lines: the object's own is untouched, the answer's is the proposal's words.
    expect(act).toContain('` shown · ${node.evidenceCount} compiled`');
    expect(act).toContain('" · cited by this answer"');
  });
});
