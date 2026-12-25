import type { ExploreAct, ExploreAnswerView } from "./explore-story";
import type { VisualEvidence, VisualWorldModel } from "./visual-world-model";
import { excerptPreview, resolveEvidenceOwner } from "./explore-entry-proof";

/*
  The Guided Proof Journey -- the four steps a visitor walks before being asked to sign up.

  /explore has always shipped the parts: a prepared answer that cites a page region, the compiled
  World those regions became, a comparison of two complete compiles, and a read-only MCP tool
  table. What it did not ship is the ORDER to meet them in, so a reader arriving from a link met a
  result pane with no statement of what to try, and the page's one explicit boundary was the flat
  sentence "Free-form AI queries are not running in this public demo."

  This module is that order, and the recorded MCP exchange step 04 opens. Two rules hold it:

  -- Every step names a control that already exists. The journey does not add a second way into
     an act; it hands the reader the same openers the rail and the workbench already use, so a
     step visited from here is counted by the funnel events those openers already fire and not by
     a second name beside them.

  -- The exchange in step 04 is RECORDED FROM THE SAMPLE, and is bounded by the same policy as
     everything else anonymous here: it is assembled on the client from data the page already
     shipped, from the same retrieval the answer pane quotes, and opening it sends no request.
     Nothing here gives a visitor a free-form query, a token, or a call against `lib/remote-mcp-limits.ts`
     — the public surfaces there exist for registration and metadata fetches, and a demo query box
     would be neither.
*/

export type ExploreProofStepId = "evidence" | "world" | "change" | "mcp";

export type ExploreProofStep = {
  id: ExploreProofStepId;
  /** "01" -- printed, so the reader can say which step they are on. */
  ordinal: string;
  /** The time the step should take, in seconds. The four add up to the three minutes on the label. */
  seconds: number;
  title: string;
  /** The button's own words. An action says what it does, not where it goes. */
  action: string;
  body: string;
};

/*
  The four steps, in the order §8-7 gives them: evidence, relations, change, MCP consumption.

  The seconds are a UX target, not a measurement -- the eyebrow says "THE THREE-MINUTE PROOF" and
  the progress line counts steps, not minutes -- and each body states what the reader will be able
  to check afterwards: a page region, a relation, an object-level difference, a protocol reply.
  A tour that promises a feeling instead of an artefact is the shape of the thing this page is
  trying not to be.
*/
export const EXPLORE_PROOF_STEPS: readonly ExploreProofStep[] = Object.freeze([
  {
    id: "evidence",
    ordinal: "01",
    seconds: 30,
    title: "Open the passage",
    action: "Open the source passage",
    body:
      "An answer here is a quotation from the filing, not a rewrite of it. Open the page region the first prepared answer was read from, and read the same words in the source.",
  },
  {
    id: "world",
    ordinal: "02",
    seconds: 40,
    title: "Follow it into the World",
    action: "Follow it into the World",
    body:
      "That passage was compiled into objects and relations. Open the object it supports and see what the compiler connected it to.",
  },
  {
    id: "change",
    ordinal: "03",
    seconds: 50,
    title: "See what four filings changed",
    action: "See what four filings changed",
    body:
      "Four 2026 filings arrived after the annual report. The comparison is object by object, and every count on it is measured from two complete compiles.",
  },
  {
    id: "mcp",
    ordinal: "04",
    seconds: 60,
    title: "Read the MCP reply",
    action: "Read the recorded MCP reply",
    body:
      "A connected client reads this World through read-only tools. Open the request and the response this sample produced for step 01 — recorded when this page was built, not called now.",
  },
]);

/**
 * The journey step an act is, so a step reached by the rail, a workbench button or a link counts the
 * same as one reached from the step list. `object_focus` is the phone's half-way point: no passage yet.
 */
export function proofStepForAct(act: ExploreAct): ExploreProofStepId | null {
  if (act === "evidence" || act === "world") return act;
  return act === "change_compare" ? "change" : null;
}

/** The walked steps as stored for the tab. Anything unreadable or unknown is dropped. */
export function parseWalkedSteps(raw: string | null): ExploreProofStepId[] {
  try {
    const stored: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(stored)) return [];
    return EXPLORE_PROOF_STEPS.map((step) => step.id).filter((id) => stored.includes(id));
  } catch {
    return [];
  }
}

/** Reader-facing strings for the journey. Kept here so the copy guard and the tests read one module. */
export const EXPLORE_PROOF_COPY = {
  eyebrow: "THE THREE-MINUTE PROOF",
  heading: "Four steps, no account.",
  lede:
    "One prepared answer, followed all the way: to the page region it was read from, to the objects it became, to what four later filings changed, and to the reply a connected client receives.",
  progressLabel: "Journey progress",
  /** `walked` is a count of distinct steps visited in this page session. */
  progress: (walked: number, total: number) => `${walked} of ${total} walked`,
  walkedMark: "WALKED",
  explainSummary: "What each step shows",
  opens: "Opens",
  recordedBadge: "RECORDED RESPONSE",
  exchangeHeading: "One read-only call, answered from this sample",
  exchangeIntro:
    "The request shape below is `search_world`'s own: a collection id, a question and a limit. The response is what this World returned for the question in step 01, in the tool's text format — a heading line, then one line per region, headed by its page and evidence id.",
  exchangeRecordedNote:
    "Recorded when this page was built from the five public filings. Opening it sends nothing to TAVONEL, and no free-form query box runs in this public demo.",
  exchangeTrimNote:
    "Trimmed to what this page carries: the live tool's heading also reports the World version and the retrieval profile, and its packet is also returned as structured content. The id in the box is this sample World's own.",
  exchangeUnavailable:
    "This sample has no prepared answer to replay, so no exchange is shown. Nothing is invented to fill the step.",
  isHeading: "This is",
  isText:
    "The argument list the read-only `search_world` tool accepts, and the reply this sample's retrieval produced for a prepared question — the same region the answer above cites.",
  isNotHeading: "This is not",
  isNotText:
    "A live call, a free-form query, or an offer of anonymous access to the endpoint. The hosted MCP endpoint answers approved workspaces only; this panel is a recording of one reply.",
} as const;

/* ------------------------------------------------------------ recorded exchange */

export type ExploreProofExchange = {
  tool: string;
  /** The protocol revision the shipped tool table speaks. */
  protocolVersion: string;
  /** The request, pretty-printed, exactly as the panel shows it. */
  request: string;
  /** The reply, pretty-printed. */
  response: string;
  result: {
    worldId: string;
    question: string;
    evidenceId: string;
    sourceVersionId: string;
    filename: string;
    page: number;
    /** The region on the page, per mille of its width and height: [left, top, right, bottom]. */
    region: readonly [number, number, number, number];
    text: string;
    truncated: boolean;
  };
};

export type ExploreProofJourney = {
  /** The region step 01 opens -- the first citation of the first prepared answer. */
  region: VisualEvidence | null;
  /** The object that region supports, which step 02 opens. A Claim when one holds it. */
  owner: { id: string; label: string; kind: string } | null;
  /** The recorded MCP exchange, or null when this sample has nothing to replay. */
  exchange: ExploreProofExchange | null;
};

/** The protocol revision `public/developer/tavonel-mcp.mjs` and `lib/remote-mcp.ts` both speak. */
const PROTOCOL_VERSION = "2025-06-18";

/** One delivery line is one line: the tool's own format breaks a region's whitespace, and so does this. */
const oneLine = (text: string) => text.replaceAll(/\s+/g, " ").trim();

/**
 * The journey's four targets, resolved against the World this page actually shipped.
 *
 * Fail-soft rather than fail-closed, unlike `buildExploreChangeView`: an empty artifact is a
 * state this component must render (the workbench already has copy for it), while a citation
 * that does not resolve to a region is a build bug the tests reject. So a missing region leaves
 * the journey's steps present and their openers disabled, and never invents a passage.
 */
export function buildExploreProofJourney(input: {
  worldId: string;
  answers: readonly ExploreAnswerView[];
  model: Pick<VisualWorldModel, "evidence" | "nodes">;
  limit?: number;
}): ExploreProofJourney {
  const answer = input.answers.find((view) => view.regions.length > 0) ?? input.answers[0];
  const cited = answer?.regions[0];
  const region = cited ? input.model.evidence.find((item) => item.id === cited.evidenceId) ?? null : null;
  if (!region) return { region: null, owner: null, exchange: null };

  /*
    The object step 02 opens, by the same rule the stage's own `ownerOf` applies when a region is
    opened from the rail.
  */
  const holder = resolveEvidenceOwner(input.model.nodes, region);
  const owner = holder ? { id: holder.id, label: holder.label, kind: holder.kind } : null;

  return { region, owner, exchange: buildExchange(input.worldId, answer!.question, region, input.limit ?? 3) };
}

function buildExchange(
  worldId: string,
  question: string,
  region: VisualEvidence,
  limit: number,
): ExploreProofExchange {
  const preview = excerptPreview(region.excerpt, 240);
  const text = [
    `World ${worldId}. Question: ${question}`,
    `## s1 source ${region.sourceVersionId}`,
    `[p${region.page}.u1 ev=${region.id}] ${oneLine(preview.text)}`,
  ].join("\n");
  const request = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "search_world",
      arguments: { collectionId: worldId, query: question, limit },
    },
  };
  const response = {
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text }], isError: false },
  };
  return {
    tool: "search_world",
    protocolVersion: PROTOCOL_VERSION,
    request: JSON.stringify(request, null, 2),
    response: JSON.stringify(response, null, 2),
    result: {
      worldId,
      question,
      evidenceId: region.id,
      sourceVersionId: region.sourceVersionId,
      filename: region.filename,
      page: region.page,
      region: region.bbox1000,
      text: preview.text,
      truncated: preview.truncated,
    },
  };
}
