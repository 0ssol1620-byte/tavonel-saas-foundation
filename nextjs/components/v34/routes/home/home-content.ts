import type { Route } from "next";
import { EXPLORE_CTA } from "@/lib/site-navigation";
import { v34Route, type V34RouteKey } from "@/lib/v34/routes";

/*
  The words of the home page that are not the shared pieces' own. Plain data, so the guard test can
  read every sentence in one place.

  Two rules hold for everything here:
  - A destination is a registry key, never a typed path. `to()` resolves it, and the test fails if
    the route it names is held, so a link cannot point at a page that answers 404.
  - There is no number in this file. Counts come from the corpus snapshot at render time, and the
    ordinals ("01", "02") are counted from the list position.
*/

/** The path of a registered route. */
const to = (key: V34RouteKey): Route => v34Route(key).path;

export const HERO = {
  eyebrow: "Tavonel C1 · Evidence for your AI",
  titleLead: "Sources your AI can cite, ",
  titleAccent: "page by page.",
  lead: "Tavonel turns PDFs, scans and Office files into versioned, citable context for your AI.",
  secondary: "See the proof ↓",
  /** The id the secondary action scrolls to: the evidence bridge. */
  secondaryAnchor: "proof-trace",
  worldLink: { href: to("world"), label: "Explore sample World →" },
} as const;

/** The anchor the secondary hero action scrolls to. */
export const WALKTHROUGH_ANCHOR = "walkthrough";

/* The one "How it works" band. The four steps' own words are in lib/v34/walkthrough.ts. */
export const WALKTHROUGH = {
  title: "How it works",
  /** The one-line definition of a World, at the top of the band. */
  lead: "A World is your documents compiled into versioned records, each linked to its source.",
  actions: {
    primary: { href: EXPLORE_CTA.href as Route, label: "Walk the three-minute proof →", analytics: "how-explore" },
    secondary: { href: to("pricing"), label: "See plans →", analytics: "how-pricing" },
    tertiary: { href: to("compare"), label: "Compare with a plain file upload →", analytics: "how-compare" },
  },
} as const;

/** The window under the hero: a worked example prepared in advance, not a run of the product. */
export const PROOF_TRACE = {
  title: "Worked example",
  regionLabel: "Worked example",
  scope: "Prepared in advance · open the sources",
  openLabel: "Open the cited page",
} as const;

/**
 * The corpus architecture under the walkthrough: the five record layers and how a claim is checked
 * against its source region. It states no count. Which layers exist, and in what order, is checked
 * against the verified corpus by lib/v34/home-page.test.ts, so this list cannot drift from the data.
 */
export const ARCHITECTURE = {
  title: "Corpus architecture",
  lead: "Every record in the public reference corpus belongs to a layer, from the original source to what changed.",
  layersLabel: "Record layers, source to change",
  layers: [
    { kind: "Source", name: "Sources", text: "The original document, read as one exact version." },
    { kind: "Entity", name: "Entities", text: "The named things a source describes, each with a stable identity." },
    { kind: "Concept", name: "Concepts", text: "The terms, controls and ideas a source defines." },
    { kind: "Claim", name: "Claims", text: "A statement tied to its evidence and to one exact source version." },
    { kind: "Change", name: "Changes", text: "What a new version altered, shown before it becomes current." },
  ],
  verify: {
    title: "Source-backed bbox verification",
    lead: "A claim is checked against the page it was read from, at the region the compiler recorded.",
    stepsLabel: "How a claim is checked against its source region",
    steps: [
      { label: "Read", text: "The compiler records the page and the region of each passage it reads, as a bbox1000 box in per mille of the page." },
      { label: "Cite", text: "A claim keeps that page and region, bound to the one source version it was read from." },
      { label: "Verify", text: "Open the cited region and compare the claim with the source's own text." },
    ],
  },
  explainer: "A fixed, hash-verified snapshot of public sources. Open the World to inspect every record and the original it cites.",
  summary: "See how sample records trace back to sources",
  link: { href: to("compiler"), label: "How the compiler builds these layers →" },
  releaseSummary: "Filing context",
} as const;

export interface HomeCase {
  readonly label: string;
  readonly title: string;
  readonly text: string;
  readonly tag: string;
  readonly href: Route;
}

/* The band over the three recorded cases; their own words live with the component and lib/hardest-cases.ts. */
export const HARD_CASES = {
  id: "hardest-cases",
  title: "The hardest cases, opened up.",
  lead: "Questions where a shortcut breaks. Pick one, try it, and see what was recorded and what is still open.",
} as const;

/*
  The typed ontology, as one claim drawn in four steps. Kinds and relation names are the built-in vocabulary
  (lib/workflow-mcp-ontology.ts) and lib/v34/home-page.test.ts holds them to it. The document name and page
  come from the proof trace's own source at render time.
*/
export const ONTOLOGY = {
  id: "ontology",
  eyebrow: "Typed ontology",
  title: "Every claim has a type, a relation and a page.",
  lead: "A compiled World keeps kinds of things, the named links between them and the evidence behind each claim.",
  entity: "Apple · net sales",
  relation: "supported_by",
  steps: [
    { label: "Source document", text: "A filing, spec or PDF, read as one exact version.", chips: ["Document"] },
    { label: "Typed node", text: "The company is an Entity; the figure it states is a Claim.", chips: ["Entity", "Claim"] },
    { label: "Typed relation", text: "The claim links to its Evidence. Other named links join claims and companies.", chips: ["mentions", "contradicts", "supplies"] },
    { label: "Cited page and status", text: "The answer opens the exact page. A disagreement is flagged for a person, and missing evidence ends in an abstention.", chips: ["Cited", "Conflict", "Abstain"] },
  ],
  note: "Illustration built on a public filing. Which relations appear depends on what the compiler reads in your documents. In a pilot, MCP tools read the schema and save ontology drafts for a person to review.",
  linkLabel: "How the ontology output works →",
} as const;

/*
  Three live pages. The prototype's fourth case (real estate) points at a held route, and its
  "right procedure" and "without hindsight" lines name behaviour that is not shipped, so each case
  below says only what the page it opens shows today.
*/
export const CASES = {
  eyebrow: "Built around the decision",
  title: "Expertise, without the missing context.",
  lead: "Start where incomplete, outdated or disconnected information costs you time.",
  all: { href: to("solutions"), label: "All workflows →" },
  items: [
    {
      label: "Engineering",
      title: "Your standard changed. Did your answer?",
      text: "See which controls a new revision changed and follow each requirement to the source that states it.",
      tag: "Revision / exact source",
      href: to("engineering"),
    },
    {
      label: "Markets",
      title: "Every figure has a filing behind it.",
      text: "Follow a figure to the filing that states it and compare reporting periods side by side.",
      tag: "Filing / reporting period",
      href: to("markets"),
    },
    {
      label: "Research",
      title: "A claim stays tied to its evidence.",
      text: "Follow a claim to the observation behind it and see where the evidence is still uncertain.",
      tag: "Claim / evidence / limitation",
      href: to("research"),
    },
  ] satisfies readonly HomeCase[],
} as const;

/* The two ways to read a World that ship today: the stdio MCP server and the HTTP API. */
export const CONNECT = {
  eyebrow: "Bring your own AI",
  title: "Use the AI you already work with.",
  lead: "Add your World to Claude, Cursor or ChatGPT over remote MCP, or call the versioned HTTP API from your own code.",
  eligibility: "Paid plans include MCP connections and API keys, and the free evaluation includes one remote MCP connection and one read-only key. Your AI app's own plan and workspace settings also decide whether it can add a remote MCP server.",
  primary: { href: to("connect"), label: "Connect your AI →" },
  secondary: { href: to("developers"), label: "Build with the API →" },
  origin: { name: "Your World", detail: "Versioned records with their evidence" },
  toolsLabel: "MCP tools on the remote connector",
  hosts: [
    { name: "Claude", detail: "Connects over remote MCP" },
    { name: "Cursor", detail: "Connects over remote MCP" },
    { name: "ChatGPT", detail: "Connects over remote MCP" },
    { name: "HTTP API", detail: "Calls the versioned API" },
  ],
} as const;

export const TRUST = {
  title: "Trust is something you can inspect.",
  lead: "TAVONEL does not use your documents to train shared models. That covers TAVONEL's own use: model-training terms are not confirmed for every provider on the Subprocessors page. You control which version becomes active.",
  items: [
    { kicker: "Provenance", title: "Follow the source.", text: "Inspect the evidence behind a claim and what remains unresolved.", label: "Explore evidence →", href: to("evidence") },
    { kicker: "Time", title: "Keep the history.", text: "Compare two versions of a World and see what changed between them.", label: "Explore changes →", href: to("changes") },
    { kicker: "Control", title: "Control the access.", text: "Create API keys for your tools and revoke one whenever you choose.", label: "Explore security →", href: to("security") },
  ],
} as const;

export const JOURNAL = {
  eyebrow: "TAVONEL Journal",
  title: "What is a knowledge compiler?",
  href: to("journal-compiler"),
  label: "Read the field guide",
} as const;

export const FINAL = {
  title: "Make what you know work for you.",
  secondary: { href: to("pricing"), label: "Compare plans →" },
} as const;

/** Every internal destination the page can render, for the release guard. */
export const HOME_DESTINATIONS: readonly Route[] = [
  HERO.worldLink.href,
  WALKTHROUGH.actions.secondary.href,
  WALKTHROUGH.actions.tertiary.href,
  ARCHITECTURE.link.href,
  CASES.all.href,
  ...CASES.items.map((c) => c.href),
  CONNECT.primary.href,
  CONNECT.secondary.href,
  ...TRUST.items.map((t) => t.href),
  JOURNAL.href,
  FINAL.secondary.href,
];
