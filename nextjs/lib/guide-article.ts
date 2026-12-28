import { AI_ONTOLOGY } from "./answer-pages";

/*
  The article dressing of /guide/what-is-an-ai-ontology (audit s56 S7, P1-10): byline dates, one
  fragment id per h2 (which the "On this page" list links to) and the TechArticle node.

  The dates come from the git history of this page: first published by #744 on 2026-12-27, revised
  on 2026-12-28. Change `modified` when the words change; never put a date here that did not happen.
*/

const ORIGIN = "https://tavonel.com";

export type ArticleHeading = { readonly id: string; readonly text: string };

/** One id per h2 slot an answer page can draw. `moreTables` is in the order of the page's own tables. */
export type ArticleAnchors = {
  readonly figure: ArticleHeading;
  readonly table: string;
  readonly flow: string;
  readonly steps: string;
  readonly moreTables: readonly string[];
  readonly limits: string;
  readonly qa: string;
  readonly sources: string;
};

export type GuideArticle = {
  readonly author: string;
  /** ISO dates, YYYY-MM-DD. */
  readonly published: string;
  readonly modified: string;
  readonly anchors: ArticleAnchors;
  readonly jsonLd: Readonly<Record<string, unknown>>;
};

const published = "2026-12-27";
const modified = "2026-12-28";
const url = `${ORIGIN}${AI_ONTOLOGY.path}`;
const organization = { "@id": `${ORIGIN}/#organization` };

export const ONTOLOGY_ARTICLE: GuideArticle = {
  author: "TAVONEL",
  published,
  modified,
  anchors: {
    figure: { id: "typed-ontology-tiers", text: "A typed ontology in three tiers" },
    table: "vector-rag-vs-knowledge-graph-vs-ontology",
    flow: "how-a-citation-is-made",
    steps: "how-the-ontology-layer-works",
    moreTables: ["built-in-ontology-links"],
    limits: "what-we-have-not-shown",
    qa: "questions-and-answers",
    sources: "sources",
  },
  jsonLd: {
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: AI_ONTOLOGY.title,
    description: AI_ONTOLOGY.answer,
    image: `${url}/opengraph-image`,
    mainEntityOfPage: url,
    datePublished: published,
    dateModified: modified,
    inLanguage: "en",
    author: organization,
    publisher: organization,
    citation: AI_ONTOLOGY.sources?.map((source) => source.href),
  },
};
