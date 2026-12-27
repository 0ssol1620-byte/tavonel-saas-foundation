import type { Route } from "next";
import { ANSWER_PATHS } from "@/lib/answer-paths";
import { ASK_DECLINE_CLAIM } from "@/lib/security-claims";
import { CORPUS_RUN_SENTENCE, PER_FILE_LIMIT_SENTENCE } from "@/lib/compile-limits";
import { EXPLORE_CTA } from "@/lib/site-navigation";
import { v34Route, type V34RouteKey } from "@/lib/v34/routes";
import { sharedAcceptedLimitationLabels } from "../../../../../shared/capabilityManifest";

/*
  The words of /compare that are not the shared pieces' own. Plain data, so the guard test reads
  every sentence in one place.

  Rules for everything here:
  - In the comparison table, the first two columns describe a category, not a product. They say "typically" or "depends on
    the product", name no competitor and carry no number, price or result.
  - The TAVONEL column says only what the product ships, in the words the pages it points to use:
    evidence regions and source versions (/evidence), a candidate compared before it changes
    anything (/changes, /platform), the approval step (/security), read-only MCP connectors and the HTTP API
    (/connect), abstention when no region matches (the docs).
  - The limits are the compile-limits module's own sentence and the capability manifest's own list,
    so a limit is never typed twice.
  - Named systems and figures appear only in the benchmark section (lib/compare-benchmarks).
  - A destination is a registry key, except the compiled sample and the Sources page, which are
    retained pages.
*/

const to = (key: V34RouteKey): Route => v34Route(key).path;

/** The compiled public sample (a retained page, whose address the site navigation owns). */
const SAMPLE: Route = EXPLORE_CTA.href as Route;

/** The per-format list of limits, a retained page. */
const SOURCES: Route = "/sources";

export const HERO = {
  eyebrow: "Tavonel C-1 · Compare",
  lead: "A chat app's file upload, a parser pipeline using retrieval-augmented generation (RAG) or an unverified graph, and the Tavonel C-1 knowledge compiler, compared on what each takes in, what it hands back and where an answer points. The first two columns describe a category, not a product. Published benchmark figures follow in their own section.",
} as const;

export const COLUMNS = {
  subject: "Question",
  upload: "A chat app's file upload",
  rag: "Parser, RAG or unverified graph",
  tavonel: "TAVONEL (C-1)",
} as const;

export type CompareColumn = "upload" | "rag" | "tavonel";

export interface CompareRow {
  readonly label: string;
  readonly cells: Readonly<Record<CompareColumn, string>>;
}

export const TABLE = {
  eyebrow: "Side by side",
  title: "Where the three differ.",
  lead: "Read across a row to compare architectures. The first two columns say what is typical, because it depends on the product. The TAVONEL (C-1) column says what the compiler ships today.",
  label: "A file upload, a parser, RAG or unverified graph pipeline, and Tavonel C-1 compared, one row per question",
  rows: [
    {
      label: "What you hand it",
      cells: {
        upload: "Typically a file or a few of them, attached to one conversation and re-read from scratch in the prompt.",
        rag: "Typically a set of documents that is parsed into text chunks or unverified graph triples and indexed.",
        tavonel: "Source files in the formats the Sources page lists. The original upload is preserved untouched and read from a sanitized copy.",
      },
    },
    {
      label: "What you get back",
      cells: {
        upload: "Typically a written answer in the conversation, with raw document text occupying the context window.",
        rag: "Typically raw text chunks or graph nodes closest to the question, which a model then writes from without a verification gate.",
        tavonel: "A compiled World of typed records, claims and relationships, each bound to its evidence regions, served as compact compiled context over read-only MCP connectors and the HTTP API.",
      },
    },
    {
      label: "Where an answer points",
      cells: {
        upload: "Depends on the product. Some name the file and some do not say which page or passage.",
        rag: "Typically to a chunk of text or an extracted node. Whether a claim maps to a page and bounding box depends on how the pipeline was built.",
        tavonel: "To the exact raw snippet, page and bounding box in its evidence regions, bound to one version of the source.",
      },
    },
    {
      label: "When a source changes",
      cells: {
        upload: "Typically you attach the new file and ask again. Earlier answers and revisions are not compared.",
        rag: "Typically the index or graph is rebuilt or overwritten. Whether you can inspect what changed depends on the pipeline.",
        tavonel: "The C-1 compiler builds a new candidate and records a version and supersede timeline compared with the active World before anything changes for your AI. Earlier versions are kept.",
      },
    },
    {
      label: "Who approves a compile",
      cells: {
        upload: "Depends on the product. There is usually nothing to approve before processing.",
        rag: "Depends on the pipeline. Parsing and graph ingestion typically run without a cost ceiling or human activation gate.",
        tavonel: "A person approves the quoted pages and maximum charge before a compile starts, and a candidate stays inactive until an authorized person approves it.",
      },
    },
    {
      label: "What it refuses to do",
      cells: {
        upload: "Depends on the product. Many chat interfaces still generate a plausible reply when the file does not cover the question.",
        rag: "Depends on how it is built. A retriever typically returns the closest passages even when none of them back the question.",
        tavonel: `${ASK_DECLINE_CLAIM} The public MCP read connectors only read and cannot write or activate a World. The HTTP API also has operations that change state, including a separate compile endpoint, and activating a World requires a signed-in person.`,
      },
    },
  ] satisfies readonly CompareRow[],
} as const;

export interface CompareStep {
  readonly label: string;
  /** `candidate` is not active yet, `gate` is a person's approval, `active` is what follows it. */
  readonly kind?: "candidate" | "gate" | "active";
}

export interface CompareLane {
  readonly column: CompareColumn;
  /** Set on the two category lanes, so a path that varies by product never reads as a fact about one. */
  readonly hedge?: string;
  readonly steps: readonly CompareStep[];
}

/** The same three paths as the table's first two rows and approval row, drawn as steps. */
export const LANES: { readonly label: string; readonly paths: readonly CompareLane[] } = {
  label: "The three paths, step by step",
  paths: [
    {
      column: "upload",
      hedge: "typically",
      steps: [{ label: "A file or a few" }, { label: "Prompt context" }, { label: "Written answer" }],
    },
    {
      column: "rag",
      hedge: "typically",
      steps: [{ label: "Documents" }, { label: "Chunks or triples, indexed" }, { label: "Closest passages" }, { label: "Answer" }],
    },
    {
      column: "tavonel",
      steps: [
        { label: "Sources" },
        { label: "Compile" },
        { label: "Candidate, inactive", kind: "candidate" },
        { label: "A person approves", kind: "gate" },
        { label: "Active World", kind: "active" },
        { label: "MCP read tools / HTTP API", kind: "active" },
        { label: "Snippet · page · bounding box (bbox)", kind: "active" },
      ],
    },
  ],
};

/** What the reader should not assume, from the limits the product already states elsewhere. */
export const LIMITS = {
  eyebrow: "What we do not claim",
  title: "The limits, said plainly.",
  lead: `These are the limits the product already documents. ${CORPUS_RUN_SENTENCE} Nothing on this page adds to them.`,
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

/** The narrower questions this page leads on to, each a page of its own. */
export const RELATED: readonly { readonly label: string; readonly href: Route }[] = [
  { label: "Claude Projects and OpenAI file search: when built-in uploads stop working →", href: ANSWER_PATHS.builtInUploads as Route },
  { label: "NotebookLM: personal notebook or compiled World →", href: ANSWER_PATHS.notebooklm as Route },
  { label: "Mem0 vs Supermemory vs Zep: published LongMemEval-S figures →", href: ANSWER_PATHS.memory as Route },
  { label: "Tavonel vs Mem0: document evidence or conversation memory →", href: ANSWER_PATHS.tavonelVsMem0 as Route },
  { label: "Tavonel vs Zep and Graphiti: document revisions or conversation timeline →", href: ANSWER_PATHS.tavonelVsZep as Route },
  { label: "Tavonel vs Supermemory: document evidence or agent memory →", href: ANSWER_PATHS.tavonelVsSupermemory as Route },
  { label: "Document reading: published RealDoc-Bench figures →", href: ANSWER_PATHS.parsers as Route },
  { label: "Citation-backed RAG →", href: ANSWER_PATHS.rag as Route },
  { label: "Why RAG gets financial filing tables wrong →", href: ANSWER_PATHS.tenKTables as Route },
  { label: "Multi-hop RAG accuracy: what one score hides →", href: ANSWER_PATHS.multiHopRag as Route },
];

export const FINAL = {
  title: "See it on your own documents.",
  note: "Current availability, including the gate on customer data, is stated with the plans.",
  cta: { href: to("pricing"), label: "See plans" },
  secondary: { href: SAMPLE, label: "Walk the three-minute proof →" },
} as const;

/** Every registry destination the page can render, for the release guard. */
export const COMPARE_DESTINATIONS: readonly Route[] = [FINAL.cta.href];

/** The retained destinations the page can render, which the guard checks against the file system. */
export const COMPARE_RETAINED: readonly Route[] = [SOURCES, SAMPLE, ...RELATED.map((link) => link.href)];
