import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import EvidenceWorkbench from "./evidence-workbench";
import EvidenceAct from "./evidence-act";
import ChangeAct from "./change-act";
import ChangeDiffBar, { computeDiffSegments } from "./change-diff-bar";
import McpPacketViewer, { tokenizeJson } from "./mcp-packet-viewer";
import WorldGlobeLayer, { buildGlobeGraticule } from "./world-globe-layer";
import { STATE_WORD } from "./parallel-view";
import AskOverlay from "./ask-overlay";
import SourceSheet from "@/components/world-visual/source-sheet";
import { sameSourcePage } from "@/lib/source-page-geometry";
import { resolveEvidenceOwner } from "@/lib/explore-entry-proof";
import { EXPLORE_COPY, answerSegments, buildExploreAnswerViews, buildExploreChangeView, quotedWindow, walkFor, type ExploreAnswerView, tableRows } from "@/lib/explore-story";
import { exploreChangeBaselineDocument, exploreChangeStory, exploreChangeTimeline } from "@/lib/explore-change";
import { buildExploreProofJourney } from "@/lib/explore-proof-journey";
import { exploreSampleAnswers, exploreSampleDocuments, exploreSampleWorld } from "@/lib/explore-sample";
import { layoutVisualWorld, toVisualWorldModel } from "@/lib/visual-world-model";
import type { ExploreProofExchange } from "@/lib/explore-proof-journey";
import type { ExploreTechnicalRecord } from "@/lib/explore-story";

// next/link renders an <a> too, so the mock marks it: a marked anchor is a Link, an unmarked one is plain.
vi.mock("next/link", () => ({
  default: ({ href, className, children, target, rel }: { href: string; className?: string; children: ReactNode; target?: string; rel?: string }) =>
    createElement("a", { href, className, target, rel, "data-next-link": "" }, children),
}));

/* The filter is the one state that starts as "", so a test can render the workbench as if it were typed. */
const filterHarness = vi.hoisted(() => ({ query: "" }));
const copyHarness = vi.hoisted(() => ({ enabled: false, setCopiedPane: vi.fn() }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useCallback: (callback: unknown, dependencies: unknown[]) => copyHarness.enabled
      ? callback : actual.useCallback(callback as (...args: never[]) => unknown, dependencies),
    useState: (initial: unknown) => copyHarness.enabled
      ? [initial, initial === null ? copyHarness.setCopiedPane : vi.fn()] : actual.useState(initial === "" ? filterHarness.query : initial),
  };
});
vi.mock("@/components/world-visual/original-source-page", () => ({default: ({active, spotlight}: {active: {id:string}; spotlight?: boolean}) => <div data-source-id={active.id} data-spotlight-prop={spotlight ? "1" : "0"} />}));
const model = toVisualWorldModel(exploreSampleWorld, exploreSampleDocuments);
const answers = buildExploreAnswerViews(exploreSampleAnswers, model.evidence);
const technical = { documents: [...exploreSampleDocuments] } as ExploreTechnicalRecord;
function markup() { return renderToStaticMarkup(<EvidenceWorkbench model={model} answers={answers} technical={technical} capturedOn="2026-09-01" onOpenRegion={() => {}} onRelations={() => {}} onChanges={() => {}} />); }
describe("source-first workbench", () => {
  it("handles an empty artifact without fabricating a result or source", () => {
    const html = renderToStaticMarkup(<EvidenceWorkbench model={{...model, evidence:[]}} answers={[]} technical={technical} capturedOn="2026-09-01" onOpenRegion={() => {}} onRelations={() => {}} onChanges={() => {}} />);
    expect(html).toContain("No prepared answer is available");
    expect(html).toContain("No source region is available");
    expect(html).not.toContain("data-source-id=");
  });
  it("opens on a real retrieved passage with an explicit demo boundary", () => {
    const html = markup();
    expect(html).toContain("Find a sample question");
    expect(html).toContain("Free-form AI queries are not running");
    // E11. One word for the sample's lifecycle, from the one table the Evidence act reads, and as ONE
    // text node (a split would let React put a comment node inside the string).
    expect(html).toContain("PUBLISHED SAMPLE · inspect evidence");
    expect(STATE_WORD.candidate).toBe("PUBLISHED SAMPLE");
    expect(html).not.toContain("Candidate ·");
    expect(html).toContain("data-source-id=");
    expect(html).toContain("Permanent evidence link");
    expect(html).toContain(encodeURIComponent(answers[0].regions[0].evidenceId));
  });
  it("keeps graph and changes opt-in and offers a readable mobile alternative", () => {
    const html = markup();
    expect(html).toContain("Relations ↗");
    expect(html).toContain("Changes ↗");
    expect(html).toContain('aria-label="Reading pane"');
    expect(html).toContain('aria-label="Original source viewer"');
    expect(html).not.toContain("<canvas");
  });
});

describe("a filter that matches no sample question", () => {
  afterEach(() => { filterHarness.query = ""; });

  it("leaves no earlier answer, source or pane switcher on screen, and offers the reset", () => {
    filterHarness.query = "zzz no such question";
    const html = markup();
    expect(html).toContain("No sample question matches.");
    expect(html).toContain("Show all questions");
    expect(html).not.toContain('aria-label="Selected sample answer"');
    expect(html).not.toContain('aria-label="Original source viewer"');
    expect(html).not.toContain('aria-label="Reading pane"');
    expect(html).not.toContain("data-evidence-inset");
  });

  it("keeps the reading panes while the filter still matches", () => {
    filterHarness.query = answers[0].question.slice(0, 8).toUpperCase();
    const html = markup();
    expect(html).not.toContain("No sample question matches.");
    expect(html).toContain('aria-label="Selected sample answer"');
  });
});

/*
  E5. The selected passage is the current item of a list, not a toggle, so it carries `aria-current`
  (never `aria-pressed`) on both variants; it was a background colour and a pin, which a screen reader
  never hears. Exactly one passage of the page is current, and the others say nothing.
*/
describe("the source sheet exposes the selected passage", () => {
  const first = model.evidence[0];
  const second = model.evidence.find(region => region.id !== first.id && sameSourcePage(first, region))!;
  const sheet = (onSelectRegion?: (id: string) => void) =>
    renderToStaticMarkup(<SourceSheet regions={[first, second]} activeId={first.id} onSelectRegion={onSelectRegion} />);

  it("marks the active passage button, and only it, as the current item", () => {
    expect(second).toBeDefined();
    const html = sheet(() => {});
    expect(html.match(/aria-current="true"/g)).toHaveLength(1);
    expect(html).toMatch(new RegExp(`<button[^>]*data-region-id="${first.id}"[^>]*aria-current="true"`));
    expect(html).not.toMatch(new RegExp(`data-region-id="${second.id}"[^>]*aria-current`));
    expect(html).not.toContain("aria-pressed");
  });

  it("does the same on the read-only variant", () => {
    const html = sheet();
    expect(html.match(/aria-current="true"/g)).toHaveLength(1);
    expect(html).toMatch(new RegExp(`<p[^>]*data-region-id="${first.id}"[^>]*aria-current="true"`));
  });
});

/*
  The source links on the sheet and in the Change act open published files, not Next routes.
  next/link prefetches an `?_rsc=` payload for them -- a 404 in production and a full file
  download from a local server -- so they have to render as plain anchors.
*/
describe("source links open published files without router prefetch", () => {
  const anchors = (html: string) => html.match(/<a\b[^>]*>/g) ?? [];
  const expected = (anchors: string[], href: string) => anchors.filter(anchor => anchor.includes(`href="${href}"`));

  it("renders the SourceSheet's file links as plain anchors in a new tab", () => {
    const reference = model.evidence.find(region => region.representationKind === "reference_render" && region.sourceHref)!;
    expect(reference, "the sample must carry a reference render with an acquired original").toBeDefined();
    const html = renderToStaticMarkup(<SourceSheet regions={[reference]} activeId={reference.id} />);
    for (const href of [reference.href, reference.sourceHref!]) {
      const linked = expected(anchors(html), href);
      expect(linked.length, href).toBeGreaterThan(0);
      for (const anchor of linked) {
        expect(anchor, href).not.toContain("data-next-link");
        expect(anchor, href).toContain('target="_blank"');
        expect(anchor, href).toContain('rel="noreferrer"');
      }
    }
  });

  it("renders the Change act's baseline and arrival links as plain anchors", () => {
    const change = buildExploreChangeView(exploreChangeStory, exploreChangeBaselineDocument, exploreChangeTimeline);
    const html = renderToStaticMarkup(
      <ChangeAct model={model} layout={layoutVisualWorld(model)} states={{}} change={change} reduced settled />,
    );
    const hrefs = [change.baseline.href, ...change.arrivals.map(arrival => arrival.href)];
    expect(hrefs.length).toBeGreaterThanOrEqual(2);
    for (const href of hrefs) {
      const linked = expected(anchors(html), href);
      expect(linked.length, href).toBeGreaterThan(0);
      for (const anchor of linked) {
        expect(anchor, href).not.toContain("data-next-link");
        expect(anchor, href).toContain('target="_blank"');
      }
    }
  });
});

/* Text as renderToStaticMarkup escapes it, so a whole answer can be looked for verbatim. */
const escaped = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
/* The inverse of `escaped`, so a quotation's text can be read back out of its markup. */
const unescaped = (text: string) =>
  text.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
/* The text of the first paper inset in `html`, with every tag taken out: what a reader would read. */
const insetText = (html: string) => unescaped(/<blockquote data-evidence-inset="">([\s\S]*?)<\/blockquote>/.exec(html)![1].replace(/<[^>]*>/g, ""));
const SOURCE_VIEWER = 'aria-label="Original source viewer"';
const OVERFLOW = EXPLORE_COPY.askAbstentions.EVIDENCE_EXCEEDS_ANSWER_LIMIT;
const actualCompany = answers.find(view => view.question.includes("Company Background"))!;
/*
  WO-ASK-0: the retriever no longer abstains on long evidence, so no sample view reaches the
  overflow branch any more. The branch still renders whatever an abstention carries; it is held
  here on the Company Background view, its regions unchanged, in the abstained state.
*/
const company: ExploreAnswerView = { ...actualCompany, status: "abstained", answer: "", reason: "EVIDENCE_EXCEEDS_ANSWER_LIMIT" };
const grounded = answers.filter(view => view.status === "grounded");
function workbench(list: ExploreAnswerView[]) {
  return renderToStaticMarkup(<EvidenceWorkbench model={model} answers={list} technical={technical} capturedOn="2026-09-01" onOpenRegion={() => {}} onRelations={() => {}} onChanges={() => {}} />);
}
function ask(list: ExploreAnswerView[], index: number) {
  return renderToStaticMarkup(<AskOverlay answers={list} index={index} onSelectQuestion={() => {}} onOpenRegion={() => {}} onClose={() => {}} access={{ href: "/login", label: "Start free" }} onAccess={() => {}} />);
}

describe("both Ask consumers render the retriever's state", () => {
  it("starts from the actual views: every prepared question grounded, Company Background included", () => {
    expect(actualCompany.status).toBe("grounded");
    expect(actualCompany.answer).not.toBe("");
    expect(company.regions.length).toBeGreaterThan(0);
    expect(grounded.length).toBe(answers.length);
  });

  it("quotes the complete grounded answer in the workbench, apart from the source passage", () => {
    for (const view of grounded) {
      const html = workbench([view]);
      const [article, source] = html.split(SOURCE_VIEWER);
      // E9. Whatever is drawn inside the quotation, once its tags are taken out the text is the answer, its table rows on their own lines.
      expect(insetText(article), view.question).toBe(tableRows(view.answer));
      // The old whole-markup pin, kept: take out only the segment spans E9 may draw, and the inset is the answer in one text run, no other element or attribute.
      const plain = article.replace(/<span data-answer-segment="" data-region-id="[^"]+" data-active="[01]">|<span data-segment-text="">|<\/span>/g, "");
      expect(plain, view.question).toContain('<blockquote data-evidence-inset="">' + escaped(tableRows(view.answer)) + '</blockquote>');
      expect(article).toContain("Retrieval selected this quotation from the source");
      expect(article).not.toContain(OVERFLOW.slice(0, 30));
      // The source viewer still quotes its region, under its own source-evidence label.
      expect(source).toContain("Source evidence · exact selected passage");
      // Both quotations are the source's own words, so each is the one paper inset the sheet draws (dark-theme stage 2.4).
      expect(source).toContain('<blockquote data-evidence-inset="">');
    }
  });

  /*
    E9. The citation selected under the answer lights the words it supplied, in the answer and in the
    source passage. Nothing else changes: same text, no new control.
  */
  it("lights the selected citation's words in the answer and the same words in the source passage", () => {
    for (const view of grounded) {
      const html = workbench([view]);
      const [article, source] = html.split(SOURCE_VIEWER);
      const first = model.evidence.find(region => view.regions.some(cite => cite.evidenceId === region.id))!;
      const cite = view.regions.find(item => item.evidenceId === first.id)!;
      expect(article.match(/data-answer-segment=""/g), view.question).toHaveLength(view.regions.length);
      expect(article.match(/data-active="1"/g), view.question).toHaveLength(1);
      expect(article).toMatch(new RegExp(`<span data-answer-segment="" data-region-id="${first.id}" data-active="1">`));
      expect(article).not.toMatch(/<(mark|button)[^>]*data-answer-segment/);
      // The source passage: the same words, one span, and the passage's own text unchanged.
      expect(source.match(/data-quoted=""/g), view.question).toHaveLength(1);
      expect(source).toContain(`<span data-quoted="">${escaped(tableRows(cite.excerpt))}</span>`);
      expect(insetText(source.split("Source evidence · exact selected passage")[1]), view.question).toBe(tableRows(first.excerpt));
    }
  });

  it("does not split an answer whose pieces do not line up, and the text is the same either way", () => {
    const view = grounded[0];
    const foreign = { ...view, answer: view.answer.replace("\n\n", "\n\nan invented sentence\n\n") };
    const withheld = { ...view, answer: `[Instruction-like document excerpt withheld from the answer text.]\n\n${view.regions.slice(1).map(cite => cite.excerpt).join("\n\n")}` };
    for (const odd of [foreign, withheld]) {
      const [article, source] = workbench([odd]).split(SOURCE_VIEWER);
      expect(article).not.toContain("data-answer-segment");
      expect(source).not.toContain("data-quoted");
      expect(insetText(article)).toBe(tableRows(odd.answer));
    }
  });

  it("marks no words in the source passage when the cited words are not found there exactly once", () => {
    const view = grounded[0];
    const lone = { ...view, answer: "not in the source", regions: [{ ...view.regions[0], excerpt: "not in the source" }] };
    const [article, source] = workbench([lone]).split(SOURCE_VIEWER);
    expect(article.match(/data-answer-segment=""/g)).toHaveLength(1);
    expect(source).not.toContain("data-quoted");
  });

  it("states the overflow in the workbench without an answer quotation, and keeps every source link", () => {
    const html = workbench([company]);
    const [article, source] = html.split(SOURCE_VIEWER);
    expect(article).toContain(escaped(company.question));
    expect(article).not.toContain("<blockquote");
    expect(article).not.toContain("Retrieval selected this quotation from the source");
    expect(article).toContain(`role="status">${escaped(OVERFLOW)}</p>`);
    expect(html).not.toContain("EVIDENCE_EXCEEDS_ANSWER_LIMIT");
    expect(article).toContain('aria-label="Source evidence"');
    for (const region of company.regions) expect(article).toContain(`Page ${region.page} →`);
    expect(company.regions.some(region => article.includes(encodeURIComponent(region.evidenceId)))).toBe(true);
    expect(article).toContain("Open full evidence inspector ↗");
    expect(source).toContain("data-source-id=");
    expect(source).toContain("Source evidence · exact selected passage");
  });

  it("quotes the complete grounded answer in the Ask panel", () => {
    for (const view of grounded) {
      const html = ask(answers, answers.indexOf(view));
      expect(html, view.question).toMatch(new RegExp(`<blockquote[^>]*>${escaped(tableRows(view.answer)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</blockquote>`));
      expect(html).not.toContain(OVERFLOW.slice(0, 30));
    }
  });

  it("states the overflow in the Ask panel without an answer quotation, and keeps every source link", () => {
    const list = answers.map(view => view === actualCompany ? company : view);
    const html = ask(list, list.indexOf(company));
    expect(html).not.toContain("<blockquote");
    expect(html).toContain(`role="status">${escaped(OVERFLOW)}</p>`);
    expect(html).not.toContain("EVIDENCE_EXCEEDS_ANSWER_LIMIT");
    expect(html).toContain(`${company.regions.length} SOURCE REGION`);
    for (const region of company.regions) {
      expect(html).toContain(escaped(region.filename));
      expect(html).toContain(`PAGE ${region.page}`);
    }
    // The question group does not promise every prepared question is answered.
    expect(html).toContain('aria-label="Prepared questions"');
    expect(html).not.toContain("Questions this sample answers");
  });

  it("renders the Ask panel safely with no prepared answers", () => {
    const html = ask([], 0);
    expect(html).toContain("No prepared answer is available");
    expect(html).not.toContain("<blockquote");
    expect(html).not.toContain("SOURCE REGION");
  });
});

/*
  E7. The Evidence act's previous/next range: the answer's own cited regions when the passage was
  opened from an answer, the object's regions (the line it always had) when it was opened from an object.
*/
describe("the Evidence act's position line", () => {
  const view = grounded[0];
  const cited = view.regions.map(region => region.evidenceId);
  const walk = walkFor(cited, model.evidence)!;
  const owner = resolveEvidenceOwner(model.nodes, walk[0])!;
  const change = { baseline: { label: "baseline" }, affectedNodeIds: [], untouchedNodeIds: [] } as unknown as ComponentProps<typeof EvidenceAct>["change"];
  const act = (evidenceId: string, walkList: typeof walk | null) => renderToStaticMarkup(
    <EvidenceAct model={model} selectedId={owner.id} evidenceId={evidenceId} walk={walkList} step="evidence" change={change}
      onSelectRegion={() => {}} onSelectObject={() => {}} onOpenSource={() => {}} onBack={() => {}} />,
  );
  const line = (html: string) => /<span aria-live="polite">(.*?)<\/span>/.exec(html)?.[1].replace(/<[^>]*>/g, "");

  it("reads Region N of M over the answer's citations, in cited order, and names whose they are", () => {
    expect(cited.length).toBeGreaterThan(1);
    cited.forEach((id, index) => expect(line(act(id, walk)), id).toBe(`Region ${index + 1} of ${cited.length} · cited by this answer`));
    // The group is named for what it walks: the answer's citations, not the object.
    const html = act(cited[0], walk);
    expect(html).toContain('aria-label="Source regions cited by this answer"');
    expect(html).not.toContain('aria-label="Source regions for this object"');
    // A one-citation answer has nothing to step through: no switch and no position line, and no hole where they were.
    const single = act(cited[0], walk.slice(0, 1));
    expect(line(single)).toBeUndefined();
    expect(single).not.toContain("Previous");
    expect(single).not.toContain("Next");
    expect(single).not.toContain("cited by this answer");
  });

  it("keeps the object's own line when the passage was opened from an object", () => {
    const text = line(act(cited[0], null))!;
    expect(text).toMatch(/^Region \d+ of \d+( shown · \d+ compiled)?$/);
    expect(text).not.toContain("cited by this answer");
    const html = act(cited[0], null);
    expect(html).toContain('aria-label="Source regions for this object"');
    expect(html).not.toContain('aria-label="Source regions cited by this answer"');
  });

  it("leaves the walk, and says the object's range again, when the open passage is not one the answer cited", () => {
    const other = owner.evidenceRefs.find(id => !cited.includes(id))!;
    expect(other).toBeDefined();
    expect(line(act(other, walk))).not.toContain("cited by this answer");
    expect(act(other, walk)).toContain('aria-label="Source regions for this object"');
    expect(act(other, walk)).not.toContain('aria-label="Source regions cited by this answer"');
  });
});

describe("finding an answer's pieces and a quotation's place", () => {
  const regions = [{ evidenceId: "a", excerpt: "alpha one" }, { evidenceId: "b", excerpt: "beta two" }];
  const text = (parts: ReturnType<typeof answerSegments>) => parts?.map(part => part.text).join("");

  it("accepts pieces separated by blank lines and cut marks, in order, and keeps every character", () => {
    for (const answer of ["alpha one\n\nbeta two", "… alpha one …\n\n… beta two …", "alpha one …\n\n… beta two"]) {
      const parts = answerSegments(answer, regions);
      expect(parts?.filter(part => part.regionId).map(part => part.regionId), answer).toEqual(["a", "b"]);
      expect(text(parts), answer).toBe(answer);
    }
  });

  it("refuses the whole answer when a piece is missing, out of order, or other text sits between or around them", () => {
    for (const answer of ["alpha one\n\nbeta", "beta two\n\nalpha one", "alpha one\n\nsaid so\n\nbeta two", "intro alpha one\n\nbeta two", "alpha one\n\nbeta two. more", ""]) {
      expect(answerSegments(answer, regions), answer).toBeNull();
    }
    expect(answerSegments("alpha one", [])).toBeNull();
    expect(answerSegments("alpha one", [{ evidenceId: "a", excerpt: "" }])).toBeNull();
  });

  it("finds a quotation only where it occurs exactly once, byte for byte", () => {
    expect(quotedWindow("see alpha one here", "alpha one")).toEqual(["see ", " here"]);
    expect(quotedWindow("alpha one", "alpha one")).toEqual(["", ""]);
    expect(quotedWindow("alpha one and alpha one", "alpha one")).toBeNull();
    expect(quotedWindow("alpha  one", "alpha one")).toBeNull();
    expect(quotedWindow("alpha one", "")).toBeNull();
  });
});

describe("explore redesign components", () => {
  it("enables spotlight BBox mode on EvidenceWorkbench and EvidenceAct", () => {
    const html = markup();
    expect(html).toContain('data-spotlight-prop="1"');
  });

  it("renders proportional Change diff bar segments and guards zero totals", () => {
    const { total, segments } = computeDiffSegments({ added: 20, rebuilt: 10, removed: 5, untouched: 65 });
    expect(total).toBe(100);
    expect(segments.map((s) => s.percent)).toEqual([20, 10, 5, 65]);

    const html = renderToStaticMarkup(
      <ChangeDiffBar added={20} rebuilt={10} removed={5} untouched={65} label="Test diff" />,
    );
    expect(html).toContain('data-change-diff-bar=""');
    expect(html).toContain('data-diff-segment="added"');
    expect(html).toContain('data-diff-segment="rebuilt"');
    expect(html).toContain('data-diff-segment="removed"');
    expect(html).toContain('data-diff-segment="untouched"');
    expect(html).toContain("Test diff: 20 added, 10 rebuilt in place, 5 removed, 65 unchanged");

    const compact = renderToStaticMarkup(
      <ChangeDiffBar added={4} rebuilt={0} removed={0} untouched={96} compact label="Compact diff" />,
    );
    expect(compact).toContain('data-compact="1"');
    expect(compact).not.toContain('aria-label="Change diff breakdown"');

    const empty = renderToStaticMarkup(
      <ChangeDiffBar added={0} rebuilt={0} removed={0} untouched={0} label="Empty diff" />,
    );
    expect(empty).toBe("");
  });

  it("tokenizes JSON verbatim and renders the recorded MCP packet viewer with honesty boundaries", () => {
    const sample = '{"name": "search_world", "limit": 5, "isError": false, "meta": null}';
    const tokens = tokenizeJson(sample);
    expect(tokens.map((t) => t.text).join("")).toBe(sample);
    expect(tokens.some((t) => t.kind === "key" && t.text === '"name"')).toBe(true);
    expect(tokens.some((t) => t.kind === "string" && t.text === '"search_world"')).toBe(true);
    expect(tokens.some((t) => t.kind === "number" && t.text === "5")).toBe(true);
    expect(tokens.some((t) => t.kind === "boolean" && t.text === "false")).toBe(true);
    expect(tokens.some((t) => t.kind === "null" && t.text === "null")).toBe(true);

    const journey = buildExploreProofJourney({ worldId: "world-sample", answers, model });
    expect(journey.exchange).not.toBeNull();
    const html = renderToStaticMarkup(<McpPacketViewer exchange={journey.exchange!} />);
    expect(html).toContain('data-proof-exchange="recorded"');
    expect(html).toContain('data-mcp-packet-viewer="1"');
    expect(html).toContain("RECORDED RESPONSE");
    expect(html).toContain("tools/call");
    expect(html).toContain("isError: false");
    expect(html).toContain("Opening it sends nothing to TAVONEL");
    expect(html).toContain("approved workspaces only");
    expect(html).toContain('data-json-token="key"');
  });

  it("renders pure-SVG 3D globe wireframe and packet-pulse layer with zero canvas", () => {
    const graticule = buildGlobeGraticule(1600, 1000);
    expect(graticule.latitudes.length).toBeGreaterThan(0);
    expect(graticule.meridians.length).toBeGreaterThan(0);

    const layout = layoutVisualWorld(model);
    const firstId = layout.placements[0]?.id ?? null;
    const html = renderToStaticMarkup(<WorldGlobeLayer layout={layout} selectedId={firstId} reduced={false} />);
    expect(html).toContain('data-world-globe="1"');
    expect(html).toContain("<svg");
    expect(html).not.toContain("<canvas");
    expect(html).toContain('data-packet-layer="1"');
    // The sphere sits on the layout midpoint: layoutVisualWorld puts the columns at 20% and 80%
    // (single column 50%), so this keeps the gap to DOCUMENT and ENTITY equal.
    expect(html).toContain(`transform="translate(${layout.width * 0.5} ${layout.height * 0.5})"`);

    const reducedHtml = renderToStaticMarkup(<WorldGlobeLayer layout={layout} selectedId={firstId} reduced={true} />);
    expect(reducedHtml).toContain('data-reduced="1"');
  });
});

const exchange = {
  protocolVersion: "2025-03-26",
  tool: "search_world",
  request: '{"request":true}',
  response: '{"response":true}',
} as ExploreProofExchange;

function findButton(node: ReactNode, label: string): ReactElement<{ onClick: () => void }> | undefined {
  if (!node || typeof node !== "object" || !("props" in node)) return;
  const element = node as ReactElement<{ children?: ReactNode; "aria-label"?: string; onClick?: () => void }>;
  if (element.props["aria-label"] === label && element.props.onClick) {
    return element as ReactElement<{ onClick: () => void }>;
  }
  for (const child of Array.isArray(element.props.children) ? element.props.children : [element.props.children]) {
    const match = findButton(child, label);
    if (match) return match;
  }
}

afterEach(() => {
  copyHarness.enabled = false;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("MCP packet copy", () => {
  beforeEach(() => { copyHarness.enabled = true; });
  it.each([undefined, {}])("does not claim success when clipboard writeText is unavailable: %s", (clipboard) => {
    vi.stubGlobal("navigator", { clipboard });
    vi.stubGlobal("window", { setTimeout: vi.fn() });
    findButton(McpPacketViewer({ exchange }), "Copy search_world request JSON")!.props.onClick();
    expect(copyHarness.setCopiedPane).not.toHaveBeenCalled();
    expect(window.setTimeout).not.toHaveBeenCalled();
  });

  it("does not claim success when clipboard writing rejects", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
    vi.stubGlobal("window", { setTimeout: vi.fn() });
    findButton(McpPacketViewer({ exchange }), "Copy search_world reply JSON")!.props.onClick();
    await Promise.resolve();
    expect(copyHarness.setCopiedPane).not.toHaveBeenCalled();
    expect(window.setTimeout).not.toHaveBeenCalled();
  });

  it.each([ ["request", exchange.request], ["reply", exchange.response] ])("only reports %s copied after writing its payload", async (label, payload) => {
    let resolveWrite!: () => void;
    const writeText = vi.fn(() => new Promise<void>((resolve) => { resolveWrite = resolve; }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("window", { setTimeout: vi.fn() });
    findButton(McpPacketViewer({ exchange }), `Copy search_world ${label} JSON`)!.props.onClick();
    expect(writeText).toHaveBeenCalledWith(payload);
    expect(copyHarness.setCopiedPane).not.toHaveBeenCalled();
    resolveWrite();
    await Promise.resolve();
    expect(copyHarness.setCopiedPane).toHaveBeenCalledWith(label === "reply" ? "response" : "request");
    expect(window.setTimeout).toHaveBeenCalledOnce();
  });
});

describe("tableRows", () => {
  it("only turns a space into a line break, at the end of a row of figures", () => {
    const flat = "Operating expenses: Research and development 10,887 8,268 Selling, general 8% 7% Total $ 18,379 $ 15,443 Change";
    expect(tableRows(flat)).toBe("Operating expenses: Research and development 10,887 8,268\nSelling, general 8% 7%\nTotal $ 18,379 $ 15,443\nChange");
    for (const { answer } of answers) expect(tableRows(answer).replace(/\n/g, " ")).toBe(answer.replace(/\n/g, " "));
  });
  it("leaves prose alone", () => {
    const prose = "The Company was founded in 1977 and in 2025 Apple designed products. Net sales for December 27, 2025 and December 28, 2024, were as follows.";
    expect(tableRows(prose)).toBe(prose);
  });
});
