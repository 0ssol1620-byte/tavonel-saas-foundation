import type { Route } from "next";
import { COMPILE_MAX_DOCUMENTS, CORPUS_MAX_DOCUMENTS, PER_FILE_LIMIT_SENTENCE } from "@/lib/compile-limits";
import { EXPLORE_CTA } from "@/lib/site-navigation";
import { v34Route, type V34RouteKey } from "@/lib/v34/routes";
import { sharedAcceptedLimitationLabels } from "../../../../../shared/capabilityManifest";

/*
  The words of /compare that are not the shared pieces' own. Plain data, so the guard test reads
  every sentence in one place.

  Rules for everything here:
  - The first two columns describe a category, not a product. They say "typically" or "depends on
    the product", name no competitor and carry no number, price or result.
  - The TAVONEL column says only what the product ships, in the words the pages it points to use:
    evidence regions and source versions (/evidence), a candidate compared before it changes
    anything (/changes, /platform), the approval step (/security), read-only MCP and API tools
    (/connect), abstention when no region matches (the docs).
  - The limits are the compile-limits module's own sentence and the capability manifest's own list,
    so a limit is never typed twice.
  - A destination is a registry key, except the compiled sample and the Sources page, which are
    retained pages.
*/

const to = (key: V34RouteKey): Route => v34Route(key).path;

/** The compiled public sample (a retained page, whose address the site navigation owns). */
const SAMPLE: Route = EXPLORE_CTA.href as Route;

/** The per-format list of limits, a retained page. */
const SOURCES: Route = "/sources";

export const HERO = {
  eyebrow: "Compare",
  lead: "A chat app's file upload, a simple RAG pipeline and TAVONEL, compared on what each takes in, what it hands back and where an answer points. The first two columns describe a category, not a product.",
} as const;

export const COLUMNS = {
  subject: "Question",
  upload: "A chat app's file upload",
  rag: "A simple RAG pipeline",
  tavonel: "TAVONEL",
} as const;

export type CompareColumn = "upload" | "rag" | "tavonel";

export interface CompareRow {
  readonly label: string;
  readonly cells: Readonly<Record<CompareColumn, string>>;
}

export const TABLE = {
  eyebrow: "Side by side",
  title: "Where the three differ.",
  lead: "Read across a row to compare. The first two columns say what is typical, because it depends on the product. The TAVONEL column says what the product does today.",
  label: "A file upload, a simple RAG pipeline and TAVONEL compared, one row per question",
  rows: [
    {
      label: "What you hand it",
      cells: {
        upload: "Typically a file or a few of them, attached to one conversation.",
        rag: "Typically a set of documents that is split into chunks and indexed.",
        tavonel: "Source files in the formats the Sources page lists. The original is kept as you sent it.",
      },
    },
    {
      label: "What you get back",
      cells: {
        upload: "Typically a written answer in the conversation.",
        rag: "Typically the passages closest to the question, which a model then writes from.",
        tavonel: "A World of records and relationships, each with its evidence regions, and answers that cite them.",
      },
    },
    {
      label: "Where an answer points",
      cells: {
        upload: "Depends on the product. Some name the file and some do not say which page.",
        rag: "Typically to a chunk of text. Whether a chunk maps to a page depends on how the pipeline was built.",
        tavonel: "To a page and a region on it, bound to one version of the source.",
      },
    },
    {
      label: "When a source changes",
      cells: {
        upload: "Typically you attach the new file and ask again. Earlier answers are not compared.",
        rag: "Typically the index is rebuilt or updated. Whether you can see what changed depends on the pipeline.",
        tavonel: "A new candidate is compiled and compared with the active World before anything changes for your AI. Earlier versions are kept.",
      },
    },
    {
      label: "Who approves a compile",
      cells: {
        upload: "Depends on the product. There is usually nothing to approve.",
        rag: "Depends on the pipeline. Ingestion typically runs without a review step.",
        tavonel: "A person approves the quoted pages and maximum charge before a compile starts, and a candidate stays inactive until an authorized person approves it.",
      },
    },
    {
      label: "What it refuses to do",
      cells: {
        upload: "Depends on the product.",
        rag: "Depends on how it is built. A retriever typically returns the closest passages even when none of them fit.",
        tavonel: "It abstains when no region matches a question. Its MCP and API tools only read.",
      },
    },
  ] satisfies readonly CompareRow[],
} as const;

/** What the reader should not assume, from the limits the product already states elsewhere. */
export const LIMITS = {
  eyebrow: "What we do not claim",
  title: "The limits, said plainly.",
  lead: `These are the limits the product already documents. Up to ${CORPUS_MAX_DOCUMENTS} sources per run, compiled in parts of ${COMPILE_MAX_DOCUMENTS}. Nothing on this page adds to them.`,
  items: [
    { title: "Length of a file", text: PER_FILE_LIMIT_SENTENCE },
    {
      title: "Formats",
      text: `Only the formats on the Sources page are accepted. Every accepted format shares these limits: ${sharedAcceptedLimitationLabels().join("; ")}.`,
    },
    {
      title: "Whether a source is right",
      text: "A cited region shows where a statement came from. It does not show that the source is correct.",
    },
    {
      title: "Activation",
      text: "A compile produces a candidate. It does not activate itself, and no API key can activate one.",
    },
  ],
  link: { href: SOURCES, label: "Limits for each format →" },
} as const;

export const FINAL = {
  title: "See it on your own documents.",
  note: "Current availability, including the gate on customer data, is stated with the plans.",
  cta: { href: to("pricing"), label: "See plans" },
  secondary: { href: SAMPLE, label: "Walk the three-minute proof →" },
} as const;

/** Every registry destination the page can render, for the release guard. */
export const COMPARE_DESTINATIONS: readonly Route[] = [FINAL.cta.href];

/** The retained destinations the page can render, which the guard checks against the file system. */
export const COMPARE_RETAINED: readonly Route[] = [SOURCES, SAMPLE];
