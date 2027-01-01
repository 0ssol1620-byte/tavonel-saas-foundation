import { ACCESS_CTA } from "./site-navigation";
import type { ExploreChangeStep, ExploreChangeStory } from "./explore-change";
import type { ExploreSampleAnswer } from "./explore-sample";
import type { ExploreDocument, VisualEvidence, VisualRevision } from "./visual-world-model";

/*
  The script of the Explore stage: what it says, which act it is in, and what the Change act is
  allowed to claim.

  Two rules shape this file. The first is that it holds no compiled data -- the change view is
  built from a story handed in by the server, so a client component can import the copy and the
  state machine without dragging the collection compiler into the browser bundle. The second is
  that every number the Change act shows is read off `ExploreChangeStory`, which read it off two
  complete compiles. There is no arithmetic here that a test in `explore-change.test.ts` has not
  already pinned to an artifact.
*/

/*
  The six states of the stage, spelled as the campaign's frozen interface spells them:
  ENTRY → WORLD → OBJECT_FOCUS → EVIDENCE → CHANGE_COMPARE → ASK. The stage root publishes the
  current one as `data-world-act`, and a second lane reads that attribute, so the vocabulary is
  the contract's rather than a shorter one that reads better in this file.
*/
export type ExploreAct =
  | "entry"
  | "world"
  | "object_focus"
  | "evidence"
  | "change_compare"
  | "ask";

/**
 * The acts a URL may name, and the state each one means.
 *
 * `/explore?act=world|evidence|change` (§57 step 4). The query vocabulary is deliberately the
 * short one -- a link in an email is read by a person -- while the state it resolves to is the
 * contract's.
 */
export const DEEP_LINK_ACTS: Readonly<Record<string, ExploreAct>> = {
  world: "world",
  evidence: "evidence",
  change: "change_compare",
  /*
    BQ-078. The landing has shipped "Inspect the public source" pointing at `?act=source` for long
    enough that the URL is in sitemaps and in whatever anyone bookmarked, and nothing handled it:
    the link fell through to `entry`, so the one CTA on the landing that promises the source
    delivered the page's front door instead. `source` is the reader's word for the evidence act --
    it is the act that opens a region on its page -- so it resolves there, rather than being
    corrected in one caller and left dead everywhere else it has already been published.
  */
  source: "evidence",
};

/**
 * The act a query string asks for.
 *
 * Anything else -- absent, misspelled, an act that is not deep-linkable -- lands on `entry`,
 * which is the state a first visitor should get. A deep link is a convenience, never a way to
 * reach a state the stage cannot render.
 */
export function actFromQuery(value: string | string[] | undefined): ExploreAct {
  const requested = Array.isArray(value) ? value[0] : value;
  // `Object.hasOwn`, not `in` or a bare lookup: `?act=constructor` reaches the prototype and
  // would otherwise resolve to something that is not an act at all.
  return requested !== undefined && Object.hasOwn(DEEP_LINK_ACTS, requested)
    ? DEEP_LINK_ACTS[requested]
    : "entry";
}

/**
 * The source region a query string asks for: `/explore?evidence=<regionId>` (§28 P0).
 *
 * `?act=evidence` lands a reader on the act; it cannot land them on the region a particular claim
 * was compiled from, which is the half of "evidence deep link" that makes a citation quotable
 * outside this page. This resolves the second half.
 *
 * The id is checked against the regions the page actually shipped rather than trusted. A stale,
 * mistyped or invented id returns `null` and the stage opens on its own default region instead of
 * addressing one that does not exist -- the same rule `actFromQuery` follows, and the reason a
 * bare lookup is not used here either.
 */
export function evidenceIdFromQuery(
  value: string | string[] | undefined,
  regions: ReadonlyArray<{ id: string }>,
): string | null {
  const requested = Array.isArray(value) ? value[0] : value;
  if (requested === undefined || requested === "") return null;
  return regions.some((region) => region.id === requested) ? requested : null;
}

/** The three acts the stage offers as a rail, in order. */
export const EXPLORE_ACTS: Array<{ act: ExploreAct; query: string; label: string; caption: string }> = [
  { act: "world", query: "world", label: "WORLD", caption: "The compiled objects and the relations between them." },
  { act: "evidence", query: "evidence", label: "EVIDENCE", caption: "One object, opened to the page region that supports it." },
  { act: "change_compare", query: "change", label: "CHANGE", caption: "The annual World, and the same World after four 2026 filings arrived." },
];

export const EXPLORE_COPY = {
  badge: "INTERACTIVE SAMPLE",
  hero: "Step inside a Compiled World.",
  sub: "Tavonel C-1 keeps knowledge, relationships and answers bound to the exact source region that supports them.",
  enter: "ENTER WORLD",
  worldHint: "Select an object",
  /*
    §11.6's user-facing sentence, word for word.

    Everything else in the Evidence act is machinery -- the page, the box, two digests, the
    accession. This is the one line that says what all of it means, and it says it in language
    that needs no explanation, which is why it is a constant rather than something a component
    rephrases.
  */
  evidenceLead: "This object is supported by this exact source region.",
  /*
    E02. The honest sentence for an object none of whose shipped passages names it: the compiler
    bound it to the whole filing, so the page shown is the document-level link, not its proof.
  */
  documentLevelLead:
    "Document-level link: no shipped passage states this object. The page below is from the filing it was extracted from, not direct evidence.",
  evidenceHint: "The page, the region and the version this object was compiled from.",
  changeHint: "Apple's 2025 Form 10-K, then the same World after the four 2026 filings arrived.",
  /*
    The public SEC sample is a full-world diff, not an incremental-recompile receipt.

    BA-028: this caption is now the only place the act describes the comparison. The act used to
    close on a FULL-REBUILD EQUIVALENCE heading whose state read NOT ESTABLISHED IN THIS
    DEPLOYMENT, so the last thing a reader met before the sign-up action was a named absence and
    the wiring state of an internal check. The fact it protected -- that both sides are complete
    compiles and nothing selective is implied -- is said here once, positively, and the
    equivalence check itself stays where it is already published: /product/continuous-knowledge
    and the receipt inside a downloaded package.
  */
  changeCaption:
    "Both snapshots are complete compiles of the corpus as it stood, compared object by object. Every count below is measured from that comparison.",
  changeCountsNote:
    "A content-addressed object keeps its identity while its compiled fields hold and gets a new one when they do not, so an arriving filing both adds objects and rebuilds objects the annual filing already carried.",
  changeArrivalsHeading: "FILINGS THAT ARRIVED",
  changeTimelineHeading: "HOW THIS WORLD WAS REACHED",
  /*
    The sentence that keeps the timeline from implying selective recompilation.

    A five-step temporal view is exactly the shape a reader expects incremental compilation to
    have, so the step that says otherwise has to be on the same screen as the steps. The Core's
    selective recompilation is a different execution with its own receipt (§25.3) and this page
    has none, so a timeline that quietly let the reader assume one would be the most convenient
    untruth available in this act.

    BA-033 rewrote the opening: the fact now leads with what the steps are ("every object in the
    World is rebuilt at every step") rather than with the internal wiring state it used to lead
    with, and it no longer names the deployment.
  */
  changeTimelineNote:
    "Each step is a full compile of the corpus as it stood, compared with the one before it. Steps run in reporting-period order.",
  /*
    Not "Ask": nothing here takes a free-form question. The bar opens the prepared ones, and the field
    inside filters them.
  */
  preparedHeading: "Prepared questions",
  preparedFilter: (count: number) => `Filter the ${count} prepared questions`,
  ownQuestions: "Your own questions",
  askNote:
    "Choose from the prepared questions above. An answer is source text the retriever selected, not a rewrite of it: from each cited region, the part that matches the question, word for word. “…” marks where a region goes on; open the region to read it whole.",
  /*
    What the stage says when the retriever abstained, keyed by the retriever's own reason code.
    An abstention keeps its citations and shows no partial text, so the sentence says that and
    points at them. `buildExploreAnswerViews` refuses a reason with no entry here, so a code is
    never printed at a reader.
  */
  askAbstentions: {
    EVIDENCE_EXCEEDS_ANSWER_LIMIT:
      "No answer is shown for this question. The evidence selected for it is longer than the complete-answer limit, and a partial answer is not shown in its place. Open the source regions below to read it in full.",
  },
  /*
    BA-034. What the object, relation and region counts of this sample are counts *of*.

    The gap is real and is recorded in `explore-sample.ts`: /explore is compiled by
    `compileCollectionCandidate` in this repository, and the Core a customer's compile is
    dispatched to does not emit the same number of objects over the same bytes. Until the sample
    is recompiled by the customer engine -- a run, not a copy edit -- the figure must not be
    published as though it were what a customer's own compile would report, so the qualifier
    travels with the figure instead of sitting two clicks away on /product/compiled-world.

    One string, because the figure is used in both the Explore technical drawer and the landing
    recompile scene. Separately worded labels could let one of them lose the engine caveat. It
    lives here rather than in `explore-sample.ts` because that module pulls the compiler and
    `node:crypto` into code reached by the client bundle.
  */
  countsQualifier: "from the public sample compiler; customer workspace counts may differ",
  /* BQ-132: sentence case. Shouting a label does not make the drawer behind it more technical. */
  technical: "Technical details",
  /*
    The Entity qualifier, moved here from the object list by §49.

    It reads as it always did, word for word, because two tests read it word for word: the
    measured figure has to match `entity-extraction-eval.json`, and the heuristic must never be
    described as a resolver. Moving a disclosure is allowed; softening one on the way is not.

    The figure moved from "3 of 15" to "3 of 16" on 2026-09-06, and it moved down. Gap-matrix row
    D7-01 removed the extractor's per-document cap of eight entities, so the manual's ninth
    candidate -- MPa, a pressure unit -- reached the label set for the first time. The heuristic
    did not change; the 15 was measured through the cap. Re-deriving the published number from
    its receipt is the rule, and it applies in the direction that flatters nothing.
  */
  entityDisclaimer:
    "Entity labels in this fixed sample come from a simple capitalised-token heuristic, not by a resolver. In the recorded evaluation, 3 of 16 baseline labels were true positives. Unreviewed entities are shown only as sample structure; Claims and page-bound evidence are the parts to judge here.",
  /*
    The same caveat in one sentence, for the one surface that has room for one (F3, 2026-09-19).

    The hero prints its Entity chips in a 245px column beside the claim and the region they were
    read from. The paragraph above -- 45 words carrying a measurement of its own -- was the
    tallest block in that column and read there as a footnote rather than as a qualifier on the
    two chips next to it. The long form stays exactly as it is on /explore, where the drawer that
    prints it is ABOUT the measurement and the figure belongs beside its receipt.

    Shortening a disclosure is only allowed while it still says the two things that make the chip
    honest: the labels are a heuristic, and the parts to judge are the Claims and the evidence
    bound to a page. Both are here, and nothing softer replaced them.
  */
  entityCaveatShort:
    "Entity labels in this sample are heuristic; judge the Claims and their page-bound evidence.",
  /* BA-029: the exit names where it goes. It was an unlabelled X with this only as an aria-label. */
  /*
    G1-047. The sample's five filings are TAVONEL's own, and the label over them said YOUR SOURCES
    -- on the one page whose whole argument is that a reader can check what is actually there. The
    heading under it already makes the "your own" offer; the label says whose these are.
  */
  endSourcesLabel: "THIS WORLD'S SOURCES",
  endHeading: "Try the same path with your own knowledge.",
  /*
    BA-036: two, not three. "How compilation works" was a third sibling button in one row -- the
    arrangement 3.4 bars -- and it is the one of the three that is reading rather than doing, so
    it moved into the sentence under the row and takes the global label for its destination.

    Both labels that remain are the site's own. "Connect a source" is /integrations' own button,
    and the primary one is `ACCESS_CTA` from `lib/site-navigation.ts` -- the same object the header
    and the phone sheet render -- rather than a third spelling of the site's access action.

    G1-001: it was "Start with your files" pointing at /login, which is `SELF_SERVE_CTA`, and this
    module is reachable from the client bundle, where the unprefixed commercial flags inline as
    `undefined` -- so it could not resolve the posture here and hard-coded the open one. It names
    the closed one instead, and `lib/brand-copy.test.ts` fails if `activationPolicy.customerData`
    opens while this still points at /contact, which is the day it has to be resolved server-side.
  */
  endActions: [
    { label: ACCESS_CTA.label, href: ACCESS_CTA.href, primary: true },
    { label: "Connect a source", href: "/connect", primary: false },
  ],
} as const;

/* --------------------------------------------------------------- change view */

/** One filing the Act shows, with the source region it opens on. */
export type ExploreChangeArrivalView = ExploreChangeStory["arrivals"][number];

export type ExploreChangeView = {
  /** The World the arrivals landed on, named by its snapshot label and its one committed file. */
  baseline: {
    label: string;
    manifestDigest: string;
    filename: string;
    href: string;
    digest: string;
    /** The file's own page count, so "region on page N of M" states M rather than assuming it. */
    pageCount: number;
  };
  after: { label: string; manifestDigest: string };
  arrivals: ExploreChangeArrivalView[];
  /** Objects the arrivals reached: added, removed or rebuilt in place. Derived, never summed by hand. */
  reached: number;
  counts: ExploreChangeStory["counts"];
  relations: { added: number; removed: number; changed: number };
  evidenceRegions: { added: number; removed: number; changed: number };
  sourceRevisions: { added: number; removed: number; unchanged: number };
  /** W0 → W1 → W2 → W3 → W4, one entry per arriving filing (§24). Oldest first. */
  timeline: ExploreChangeStep[];
  affectedNodeIds: string[];
  untouchedNodeIds: string[];
  equivalence: ExploreChangeStory["equivalence"];
};

export function buildExploreChangeView(
  story: ExploreChangeStory,
  baselineFile: ExploreDocument,
  timeline: readonly ExploreChangeStep[],
): ExploreChangeView {
  const reached = story.affectedNodeIds.length;
  if (reached !== story.counts.added + story.counts.removed + story.counts.rebuilt) {
    // The two are derived from the same diff by different routes; if they ever disagree the Act
    // would be showing two incompatible readings of one comparison.
    throw new Error("explore_change_view_reached_disagrees_with_counts");
  }
  if (story.arrivals.length !== story.diff.sourceRevisions.added.length) {
    // One arriving filing is one new source version. If the two ever disagree, the Act's list of
    // filings and its count of source versions are describing different events.
    throw new Error("explore_change_view_arrivals_disagree_with_source_revisions");
  }
  if (timeline.length !== story.arrivals.length) {
    // The timeline walks one step per arriving filing. A shorter one would draw a path that
    // skips a World the corpus actually passed through.
    throw new Error("explore_change_view_timeline_disagrees_with_arrivals");
  }
  if (timeline[timeline.length - 1]?.toDigest !== story.after.manifestDigest) {
    // The last step has to land on the World the rest of the Act is describing.
    throw new Error("explore_change_view_timeline_does_not_reach_after");
  }
  return {
    baseline: {
      label: story.before.label,
      manifestDigest: story.before.manifestDigest,
      filename: baselineFile.filename,
      href: baselineFile.href,
      digest: baselineFile.digest,
      pageCount: baselineFile.pageCount,
    },
    after: { label: story.after.label, manifestDigest: story.after.manifestDigest },
    arrivals: story.arrivals.map((arrival) => ({ ...arrival })),
    reached,
    counts: story.counts,
    relations: {
      added: story.diff.relations.added.length,
      removed: story.diff.relations.removed.length,
      changed: story.diff.relations.changed.length,
    },
    evidenceRegions: {
      added: story.diff.evidence.added.length,
      removed: story.diff.evidence.removed.length,
      changed: story.diff.evidence.changed.length,
    },
    sourceRevisions: {
      added: story.diff.sourceRevisions.added.length,
      removed: story.diff.sourceRevisions.removed.length,
      unchanged: story.diff.sourceRevisions.unchanged,
    },
    timeline: timeline.map((step) => ({ ...step })),
    affectedNodeIds: [...story.affectedNodeIds],
    untouchedNodeIds: [...story.untouchedNodeIds],
    equivalence: story.equivalence,
  };
}

/* ------------------------------------------------- revision and verification */

/*
  E8. Two attributes, kept apart on purpose.

  REVISION is whether an object's compiled identity moved between the baseline World and this one.
  It is a fact about two compiles, and the diff already says it. VERIFICATION is whether someone or
  something checked what the object asserts. Nothing in this product evaluates that yet, so it has no
  producer: `verified` and `unresolved` exist as words the type reserves, and no code path returns
  them. Folding the two into one enum (as `VisualState` does) is how a reader ends up reading
  "unchanged" as "checked".
*/
export type ExploreRevision = "changed" | "unchanged" | "unknown";
export type ExploreVerification = "verified" | "unresolved" | "not_evaluated";

/**
 * `unknown` is the answer for an object the diff does not place, and for one it places on both sides:
 * the complement of "changed" is not "unchanged", and a contradiction is not evidence of either.
 */
export function revisionOf(
  change: Pick<ExploreChangeView, "affectedNodeIds" | "untouchedNodeIds">,
  nodeId: string,
): ExploreRevision {
  const changed = change.affectedNodeIds.includes(nodeId);
  const unchanged = change.untouchedNodeIds.includes(nodeId);
  if (changed === unchanged) return "unknown";
  return changed ? "changed" : "unchanged";
}

/** No evaluation exists yet, so no object is ever anything else. The default surface prints nothing for this. */
export function verificationOf(_node: { id: string }): ExploreVerification {
  return "not_evaluated";
}

/*
  The shipped form of the change view: the id lists cut to the objects the bounded model
  actually sent. The stage colours placements and the Change act counts shown objects by
  intersecting these lists with the layout -- nothing on the client reads an id that was
  not shipped -- while the compiled totals travel separately in `reached` and `counts`,
  so bounding the lists never becomes a smaller published number (the same rule
  `boundVisualWorld` applies to the model itself). Unbounded, the two lists named every
  object in the 6,310-object diff and cost ~261KB of the /explore RSC payload, a third
  of the page, to colour twelve placements.
*/
export function boundExploreChangeView(
  change: ExploreChangeView,
  shippedNodeIds: Iterable<string>,
): ExploreChangeView {
  const shipped = new Set(shippedNodeIds);
  return {
    ...change,
    affectedNodeIds: change.affectedNodeIds.filter((id) => shipped.has(id)),
    untouchedNodeIds: change.untouchedNodeIds.filter((id) => shipped.has(id)),
  };
}

/* ----------------------------------------------------------------- ask views */

export type ExploreAnswerRegion = {
  /** The region id in `VisualWorldModel.evidence`, so a citation can open the Evidence act. */
  evidenceId: string;
  sourceId: string;
  filename: string;
  page: number;
  excerpt: string;
  /** Kept for the technical drawer. §49 takes the relevance decimal off the default surface. */
  relevance: number;
};

export type ExploreAbstentionReason = keyof typeof EXPLORE_COPY.askAbstentions;

type ExploreAnswerState =
  /** The retriever's answer: a verbatim window of each cited region, "…" where a region goes on. */
  | { status: "grounded"; answer: string; reason: null }
  /** No answer text at all; the regions are still there to open. */
  | { status: "abstained"; answer: ""; reason: ExploreAbstentionReason };

export type ExploreAnswerView = {
  question: string;
  regions: ExploreAnswerRegion[];
} & ExploreAnswerState;

/**
 * Bind each cited region to the region the stage can actually open.
 *
 * The retriever cites a source, a page and a box; the renderer addresses a compiled region by
 * id. Matching them here rather than in the component means a citation that no longer resolves
 * fails the build instead of rendering a button that does nothing.
 *
 * The status, answer and reason are carried as the retriever returned them, and checked: a
 * grounded answer has text and no reason, an abstention has no text and a reason the stage can
 * say in words. Anything else fails the build rather than rendering a guess.
 */
export function buildExploreAnswerViews(
  answers: ReadonlyArray<ExploreSampleAnswer>,
  evidence: ReadonlyArray<VisualEvidence>,
): ExploreAnswerView[] {
  return answers.map((answer) => {
    let state: ExploreAnswerState;
    if (
      answer.status === "grounded" &&
      answer.reason === null &&
      typeof answer.answer === "string" &&
      answer.answer.trim() !== ""
    ) {
      state = { status: "grounded", answer: answer.answer, reason: null };
    } else if (
      answer.status === "abstained" &&
      answer.answer === "" &&
      typeof answer.reason === "string" &&
      Object.hasOwn(EXPLORE_COPY.askAbstentions, answer.reason)
    ) {
      state = { status: "abstained", answer: "", reason: answer.reason as ExploreAbstentionReason };
    } else {
      throw new Error(`explore_answer_state_invalid: ${answer.question}`);
    }
    const regions = answer.citations.map((citation) => {
      const region = evidence.find(
        (item) =>
          item.sourceId === citation.sourceId &&
          item.bbox1000.join(",") === citation.bbox1000?.join(","),
      );
      if (!region) {
        throw new Error(`explore_answer_citation_unresolved: ${answer.question} / ${citation.sourceId}`);
      }
      return {
        evidenceId: region.id,
        sourceId: region.sourceId,
        filename: region.filename,
        page: region.page,
        excerpt: citation.excerpt,
        relevance: citation.relevance,
      };
    });
    if (regions.length === 0) throw new Error(`explore_answer_has_no_regions: ${answer.question}`);
    return { question: answer.question, regions, ...state };
  });
}

/*
  E7. A passage opened from an answer walks that answer's own cited regions, not the 137 its owner
  object happens to hold. `citedRegionIds` is what the opener hands over (a grounded answer's
  citations, in the order the answer quotes them; an abstention quotes nothing, so it opens a
  passage the way an object does), and `walkFor` is what the Evidence act walks.
*/
export function citedRegionIds(answer: ExploreAnswerView | undefined): string[] | undefined {
  return answer?.status === "grounded" ? answer.regions.map((region) => region.evidenceId) : undefined;
}

/**
 * The cited regions as the model carries them, in cited order and each once; `null` when there is
 * nothing to walk or when ANY id is not in the model. A position line saying "of 3" over two
 * regions it could find would be a count it does not have, so a miss is no walk, never a shorter one.
 */
export function walkFor(
  cited: readonly string[] | null | undefined,
  evidence: readonly VisualEvidence[],
): VisualEvidence[] | null {
  if (!cited || cited.length === 0) return null;
  const walk = [...new Set(cited)].map((id) => evidence.find((item) => item.id === id));
  return walk.every((item) => item !== undefined) ? (walk as VisualEvidence[]) : null;
}

/** What the source sheet draws: the owner's regions, then any cited region the owner does not hold (the sheet falls back to its first region, so a missing one would open the wrong passage). */
export function sheetRegions(owned: readonly VisualEvidence[], walk: readonly VisualEvidence[] | null): VisualEvidence[] {
  return walk ? [...owned, ...walk.filter((item) => !owned.some((own) => own.id === item.id))] : [...owned];
}

/*
  E9. Which words of a grounded answer are which citation, and which words of the cited passage the
  answer quoted. Both are found, never assumed: the answer is the citations' excerpts joined by
  blank lines with "…" where a region goes on (lib/grounded-ask.ts), so each excerpt is looked for
  in order with `indexOf`, and the pieces are accepted only if what lies between them is
  whitespace and cut marks. ANY piece that is not found, or any other text between pieces (an
  instruction-like excerpt is replaced in the answer by a pointer sentence), and the answer is not
  split at all. Pieces are slices of the answer, so their text joined is the answer, unchanged.
*/
export type AnswerSegment = { text: string; regionId: string | null };

export function answerSegments(
  answer: string,
  regions: ReadonlyArray<Pick<ExploreAnswerRegion, "evidenceId" | "excerpt">>,
): AnswerSegment[] | null {
  const between = /^[\s…]*$/;
  const parts: AnswerSegment[] = [];
  let cursor = 0;
  for (const region of regions) {
    const at = region.excerpt === "" ? -1 : answer.indexOf(region.excerpt, cursor);
    if (at < 0 || !between.test(answer.slice(cursor, at))) return null;
    if (at > cursor) parts.push({ text: answer.slice(cursor, at), regionId: null });
    parts.push({ text: region.excerpt, regionId: region.evidenceId });
    cursor = at + region.excerpt.length;
  }
  if (parts.length === 0 || !between.test(answer.slice(cursor))) return null;
  if (cursor < answer.length) parts.push({ text: answer.slice(cursor), regionId: null });
  return parts;
}

/** The text before and after the one place `quote` occurs in `source`; `null` when it occurs nowhere or twice (no whitespace folding: a near match is not the quote). */
export function quotedWindow(source: string, quote: string): [before: string, after: string] | null {
  const at = quote === "" ? -1 : source.indexOf(quote);
  if (at < 0 || source.indexOf(quote, at + 1) >= 0) return null;
  return [source.slice(0, at), source.slice(at + quote.length)];
}

/* --------------------------------------------------------- technical drawer */

export type ExploreTechnicalRecord = {
  worldId: string;
  worldStatus: string;
  manifestDigest: string;
  runtime: string;
  receipt: { requestId: string; inputSha256: string; outputSha256: string; manifestDigest: string };
  sourceDirectory: string;
  documents: ExploreDocument[];
  revisions: VisualRevision[];
  /** What the compiler emitted for this World. */
  counts: { objects: number; relations: number; regions: number };
  /** What the page actually sent to the browser -- a bounded projection of the above (§24). */
  shipped: { objects: number; relations: number; regions: number };
};

/*
  A statement table's text layer arrives as one run: "... 10,887 8,268 Selling, general and ...". For display only,
  the space after a row's figures (two or more columns) becomes a line break. No character of the quotation is added,
  dropped or moved, so offsets still match, and prose with a single figure ("in 2025 Apple") is left alone.
*/
const FIGURE = String.raw`\(?\$?\s?\d(?:[\d,.]*\d)?\)?(?:\s?%)?`;
const ROW_END = new RegExp(String.raw`(${FIGURE}\s+(?:\$\s+)?${FIGURE}) (?=[A-Z])`, "g");
export const tableRows = (text: string): string => text.replace(ROW_END, "$1\n");
