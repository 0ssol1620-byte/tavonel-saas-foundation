/**
 * The answer pages: how-tos, failure guides, comparisons and a solution, as plain data.
 *
 * No score is typed here. Every benchmark figure, its condition and its source are read from
 * `lib/compare-benchmarks.ts`; product behaviour is quoted from the modules that already state it
 * (/compare's copy, the guide's snippets, the MCP tool list). A system with no figure in those
 * records is shown as having none. `lib/answer-pages.test.ts` holds both rules.
 *
 * The product comparisons at the end describe other vendors' products. Every such sentence comes from
 * the pages listed in that page's `sources`, read on the date the page prints. A thing those pages
 * do not say is written as not stated, never as absent from the product.
 */
import { LIMITS, TABLE } from "@/components/v34/routes/compare/compare-content";
import { ANSWER_PATHS } from "./answer-paths";
import { BILLING_OFFERS } from "./billing-catalog";
import { COMPILE_MAX_DOCUMENTS, CORPUS_RUN_SENTENCE, PER_FILE_LIMIT_SENTENCE, TRIAL_WORLD_SENTENCE } from "./compile-limits";
import { BENCHMARKS, CHECKED_ON, ourScore, PARSER_PRICES, type Benchmark, type OurRow, type PublishedRow } from "./compare-benchmarks";
import { RESULT_BOARDS, type ResultBoard, type ResultRow } from "./e2e-results";
import { FINANCE_CASE, financeCheck, millions } from "./hardest-cases";
import { QUICKSTART_FLOW, QUICKSTART_LOCAL, QUICKSTART_PROMPTS } from "./guide-content";
import { MCP_LIVE_EXTENSION_TOOL_COUNT, MCP_TOOLS } from "./mcp-tools";
import { TRIAL_ALLOWANCE } from "./site-navigation";
import { WORKFLOW_ONTOLOGY_TOOLS } from "./workflow-mcp";
import { BUILT_IN_WORLD_SCHEMA } from "./workflow-mcp-ontology";

export type AnswerCell = string | { readonly text: string; readonly href: string };

export type AnswerTable = {
  readonly title: string;
  readonly lead?: string;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly AnswerCell[])[];
  /** Printed under the table: what stops the rows being read as more than they are. */
  readonly notes: readonly string[];
};

export type AnswerStep = { readonly title: string; readonly text: string; readonly code?: { readonly label: string; readonly body: string } };

export type AnswerPageContent = {
  readonly path: string;
  readonly eyebrow: string;
  readonly title: string;
  /** The direct answer, first thing under the heading. At most 80 words. */
  readonly answer: string;
  readonly trail: readonly { readonly name: string; readonly path: string }[];
  readonly table: AnswerTable;
  readonly steps?: { readonly title: string; readonly items: readonly AnswerStep[] };
  readonly moreTables?: readonly AnswerTable[];
  readonly qa: readonly { readonly question: string; readonly answer: string }[];
  readonly related: readonly { readonly label: string; readonly href: string }[];
  /** The vendor pages behind what the page says about other products. */
  readonly sources?: readonly { readonly label: string; readonly href: string }[];
  /** What the page does not claim, printed as its own callout before the questions. */
  readonly notShown?: { readonly title: string; readonly items: readonly string[] };
  /** Emit FAQPage JSON-LD for `qa`. The same questions and answers are printed on the page. */
  readonly faqSchema?: boolean;
};

function benchmark(id: string): Benchmark {
  const found = BENCHMARKS.find((entry) => entry.id === id);
  if (!found) throw new Error(`no benchmark ${id}`);
  return found;
}

function published(entry: Benchmark, system: string): PublishedRow {
  const found = entry.published.find((row) => row.system === system);
  if (!found) throw new Error(`no published row ${system} in ${entry.id}`);
  return found;
}

function own(entry: Benchmark, system: string): OurRow {
  const found = entry.ours.find((row) => row.system === system);
  if (!found) throw new Error(`no own row ${system} in ${entry.id}`);
  return found;
}

const percent = (score: number) => `${score.toFixed(1)}%`;
const counted = (row: OurRow) => `${percent(ourScore(row))} (${row.passed} of ${row.total})`;

const publishedCells = (row: PublishedRow, system = row.system.replace("¹", "")): readonly AnswerCell[] => [
  system,
  percent(row.score),
  row.condition,
  { text: "Source", href: row.source },
];

const ownCells = (row: OurRow): readonly AnswerCell[] => [
  row.system.replace("¹", ""),
  counted(row),
  `Our research run, not the shipped product. ${row.condition}`,
  "Our run files",
];

const FIGURE_COLUMNS = ["System", "Score", "Conditions", "Source"] as const;

const longmemeval = benchmark("longmemeval");
const realdoc = benchmark("realdocbench");

const mem0 = published(longmemeval, "Mem0¹");
const supermemory = published(longmemeval, "Supermemory");
const zep = published(longmemeval, "Zep");
const augmem = published(longmemeval, "Augmem");
const memoryOwn = own(longmemeval, "Tavonel C-1, gpt-4o judge");

const reducto = published(realdoc, "Reducto");
const reductoAgentic = published(realdoc, "Reducto (Agentic)");
const extend = published(realdoc, "Extend Parse 2.0");
const llama = published(realdoc, "LlamaParse");
const llamaAgentic = published(realdoc, "LlamaParse (Agentic)");
const parserOwn = own(realdoc, "Tavonel C-1, routed vision");

const price = (system: (typeof PARSER_PRICES.rows)[number]["system"]) =>
  `$${PARSER_PRICES.rows.find((row) => row.system === system)!.usdPer1kPages.toFixed(2)}`;

const tool = (name: string) => {
  const found = MCP_TOOLS.find(([entry]) => entry === name);
  if (!found) throw new Error(`no MCP tool ${name}`);
  return found[1];
};

const snippet = (host: string) => {
  const found = QUICKSTART_LOCAL.find((entry) => entry.host === host);
  if (!found) throw new Error(`no snippet ${host}`);
  return { label: `${found.host}: ${found.label}`, body: found.body };
};

const compareRow = (label: string): readonly AnswerCell[] => {
  const row = TABLE.rows.find((entry) => entry.label === label);
  if (!row) throw new Error(`no comparison row ${label}`);
  return [row.label, row.cells.rag, row.cells.tavonel];
};

const sourceIsNotProof = LIMITS.items.find((item) => item.title === "Whether a source is right")!.text;

const HOW_TO = { name: "Guide", path: "/guide" };
const COMPARE = { name: "Compare", path: "/compare" };
const SOLUTIONS = { name: "Solutions", path: "/solutions" };

export const CLAUDE_CITATIONS: AnswerPageContent = {
  path: ANSWER_PATHS.claudeCitations,
  eyebrow: "Guide · Claude and PDFs",
  title: "How to verify PDF citations in Claude",
  answer:
    "Ask Claude for the exact quoted sentence and its page number, then open the PDF and find that sentence yourself. Treat a quote you cannot find as unverified. With a Tavonel World connected over MCP, Claude can also call get_evidence, which returns each region's source version, page and bounding box.",
  trail: [HOW_TO, { name: "Verify PDF citations in Claude", path: ANSWER_PATHS.claudeCitations }],
  table: {
    title: "By hand, or against a compiled World",
    columns: ["What you check", "By hand, with any PDF", "With a Tavonel World over MCP"],
    rows: [
      ["The quote", "Ask for it word for word, then search the PDF for it.", "ask_world returns a grounded answer with citations, or an abstention."],
      ["The page", "Ask for the page number and open that page.", "get_evidence returns the page of every region."],
      ["The place on the page", "Read the page until you find the sentence.", "get_evidence returns a bounding box in a 0-1000 page frame."],
      ["The file version", "Note which copy of the file you attached.", "Each region names its source version."],
      ["Who opens the page", "You do.", "You do. The fields tell you where to look; they do not check the claim for you."],
    ],
    notes: [sourceIsNotProof],
  },
  steps: {
    title: "Step by step with a World",
    items: [
      { title: "Have an active World", text: `The connection reads only your workspace's active Worlds. ${QUICKSTART_FLOW[0]!.text}` },
      { title: "Connect Claude Desktop", text: "Create an API key with the MCP read-only scopes, paste this block, replace the placeholder and restart the app.", code: snippet("Claude Desktop") },
      { title: "Or connect Claude Code", text: "Set TAVONEL_API_KEY in your environment and add this file to the project.", code: snippet("Claude Code") },
      {
        title: "Ask for quotes, or an abstention",
        text: "Replace the words in angle brackets. A prompt asks Claude to behave this way; it cannot force it.",
        code: { label: "Prompt", body: QUICKSTART_PROMPTS[1]!.prompt },
      },
      { title: "Open the page and compare", text: "Find each quoted sentence on the page it names. Reject any quote that is not there." },
    ],
  },
  qa: [
    { question: "Is a page number from Claude proof?", answer: "No. A page number written in an answer is a claim to check. Open the page and find the sentence." },
    { question: "What does get_evidence return?", answer: tool("get_evidence") },
    { question: "Does a cited region show the statement is true?", answer: sourceIsNotProof },
    { question: "Can the MCP tools change my World?", answer: "No. The tools are read-only, and activating a World stays with a person in a signed-in session." },
    { question: "Can I try this without an account?", answer: "You can inspect the public sample World and its evidence in the browser at /explore. The MCP connection needs an API key and your own active World." },
  ],
  related: [
    { label: "The full product guide", href: "/guide" },
    { label: "Citation-backed RAG", href: ANSWER_PATHS.rag },
    { label: "Evidence regions", href: "/evidence" },
  ],
};

export const MEMORY_COMPARISON: AnswerPageContent = {
  path: ANSWER_PATHS.memory,
  eyebrow: "Compare · LongMemEval-S",
  title: "Mem0 vs Supermemory vs Zep",
  answer: `On LongMemEval-S, a ${longmemeval.questions}-question benchmark, published figures are Mem0 ${percent(mem0.score)}, Supermemory ${percent(supermemory.score)} and Zep ${percent(zep.score)}. They are not a ranking: the runs differ in reader, judge and retrieval settings. Tavonel's research run, not its shipped product, scored ${percent(ourScore(memoryOwn))} with the benchmark's own gpt-4o judge.`,
  trail: [COMPARE, { name: "Mem0 vs Supermemory vs Zep", path: ANSWER_PATHS.memory }],
  table: {
    title: "LongMemEval-S figures, with their conditions",
    lead: `Vendor figures as read on ${CHECKED_ON}. Alphabetical, then our run.`,
    columns: FIGURE_COLUMNS,
    rows: [publishedCells(mem0), publishedCells(supermemory), publishedCells(zep), ownCells(memoryOwn)],
    notes: [longmemeval.note, `Mem0: ${longmemeval.footnote}`, longmemeval.attribution!],
  },
  qa: [
    { question: "Which of the three is the most accurate?", answer: "These figures cannot say. Each run used its own reader, judge or retrieval depth, so a gap between two rows may come from the setup rather than the memory system." },
    { question: "Is there a higher published figure?", answer: `Yes. ${augmem.system} publishes ${percent(augmem.score)} from its own run, above our gpt-4o row. It is listed with the other rows on /compare.` },
    { question: "Does this page compare price, latency or features?", answer: "No. It holds benchmark figures only, because those are what we have sources for. Check each vendor's own documentation for the rest." },
    { question: "What should I do before choosing?", answer: "Run your own questions over your own data with the same reader and judge for every system you are considering." },
  ],
  related: [
    { label: "All published figures and limits", href: "/compare" },
    { label: "Result boards and run conditions", href: "/benchmarks" },
    { label: "Citation-backed RAG", href: ANSWER_PATHS.rag },
  ],
};

export const CITATION_RAG: AnswerPageContent = {
  path: ANSWER_PATHS.rag,
  eyebrow: "Solutions · Citation-backed RAG",
  title: "Citation-backed RAG you can open and check",
  answer:
    "Citation-backed RAG returns each answer with a pointer to the passage it came from, so a reader can open it and check. Tavonel C-1 compiles documents into versioned Worlds whose evidence regions carry source version, page and bounding box, served read-only over MCP and HTTP. It declines when nothing matched.",
  trail: [SOLUTIONS, { name: "Citation-backed RAG", path: ANSWER_PATHS.rag }],
  table: {
    title: "A typical RAG pipeline and a compiled World",
    lead: "The middle column describes a category, not a product.",
    columns: ["Question", "Parser, RAG or unverified graph", "TAVONEL (C-1)"],
    rows: [
      compareRow("What you get back"),
      // Narrower than the /compare cell: the passage is what was read from the file, and the box marks a region, not the words.
      ["Where an answer points", compareRow("Where an answer points")[1]!, "To a passage as read from the file, with its page and bounding box, bound to one version of the source. A box marks a region of the page, which can be wider than the words quoted."],
      compareRow("When a source changes"),
      compareRow("What it refuses to do"),
    ],
    notes: [sourceIsNotProof],
  },
  moreTables: [
    {
      title: "What we have measured",
      lead: "Answer correctness in our research runs. Citation-region placement is a separate question, and these scores do not cover it.",
      columns: ["Benchmark", "Score", "Conditions"],
      rows: (["longmemeval", "financebench", "multihop-rag"] as const).map((id) => {
        const entry = benchmark(id);
        const row = id === "financebench" ? own(entry, "Tavonel C-1, gpt-4o judge") : entry.ours[0]!;
        return [entry.title, counted(row), row.condition.replace("The same oracle-page answers", "Oracle page: the evidence page is given to the reader")];
      }),
      notes: [
        "These are benchmark harnesses, not measurements of the shipped product.",
        `LongMemEval-S: ${longmemeval.note}`,
        `FinanceBench: ${own(benchmark("financebench"), "Tavonel C-1, self-graded").condition}`,
        `MultiHop-RAG ¹: ${benchmark("multihop-rag").footnote}`,
      ],
    },
  ],
  qa: [
    { question: "Does a citation mean the answer is correct?", answer: sourceIsNotProof },
    { question: "How accurate are citation regions?", answer: "We publish no accuracy score for region placement. Each evidence region records its source version, page and bounding box, so open it and compare it with the passage." },
    { question: "What happens when the documents do not cover a question?", answer: "Tavonel declines when nothing matched at all. It does not judge whether the matched regions answer the question, so read them." },
    { question: "How does my application read the World?", answer: "Over read-only MCP tools or the HTTP API, with a developer API key. No key can activate a World." },
    { question: "Where do I see a citation before uploading anything?", answer: "The public sample World at /explore opens each result's evidence in the browser, with no account." },
  ],
  related: [
    { label: "How to verify PDF citations in Claude", href: ANSWER_PATHS.claudeCitations },
    { label: "Source-grounded assistants", href: "/solutions/source-grounded-assistants" },
    { label: "Compare the architectures", href: "/compare" },
  ],
};

export const PARSER_COMPARISON: AnswerPageContent = {
  path: ANSWER_PATHS.parsers,
  eyebrow: "Compare · Document reading",
  title: "Reducto vs LlamaParse vs Tavonel",
  answer: `On RealDoc-Bench, a paper by Extend, itself a parser vendor, reports LlamaParse Agentic at ${percent(llamaAgentic.score)} and Reducto Agentic at ${percent(reductoAgentic.score)}; in standard mode, ${percent(llama.score)} and ${percent(reducto.score)}. Each pair's confidence intervals overlap. Tavonel's research run scored ${percent(ourScore(parserOwn))} on a ${parserOwn.total}-field subset with a different reader, which is not like-for-like.`,
  trail: [COMPARE, { name: "Reducto vs LlamaParse vs Tavonel", path: ANSWER_PATHS.parsers }],
  table: {
    title: "RealDoc-Bench figures, with their conditions",
    lead: `Published figures as read on ${CHECKED_ON}; rows citing the arXiv paper on ${PARSER_PRICES.readOn}.`,
    columns: FIGURE_COLUMNS,
    rows: [
      publishedCells(llama),
      publishedCells(llamaAgentic, "LlamaParse (Agentic)"),
      publishedCells(reducto),
      publishedCells(reductoAgentic),
      publishedCells(extend),
      ...realdoc.ours.map(ownCells),
    ],
    notes: [
      realdoc.note,
      "LlamaParse and Reducto's confidence intervals overlap in both standard and agentic mode, so these figures do not separate them.",
      "The paper gives each parser one fixed prompt and configuration, with no per-system tuning, and names no service version or run date.",
    ],
  },
  moreTables: [
    {
      title: "List price per 1,000 pages",
      lead: `From Table 6 of the same paper, read on ${PARSER_PRICES.readOn}.`,
      columns: ["System", "Price per 1,000 pages", "Source"],
      rows: PARSER_PRICES.rows.map((row) => [row.system, price(row.system), { text: "Source", href: PARSER_PRICES.source }]),
      notes: [
        "Extend, a competing vendor, compiled these from list prices, without enterprise discounts; credit-priced systems are converted to dollars.",
        "The paper gives no pricing date and says actual costs may vary. Check each vendor's pricing page before you budget.",
        "Tavonel is not in this table: the paper does not measure it.",
      ],
    },
  ],
  qa: [
    { question: "Is Tavonel more accurate than Reducto?", answer: "These figures cannot say. Our run covers a small subset with a different reader model, and its image-routing rule was written from errors on the same documents." },
    { question: "Is LlamaParse more accurate than Reducto?", answer: "These figures cannot say. LlamaParse's score is higher in both modes, but the confidence intervals overlap. Run both on your own documents." },
    { question: "Which costs less per page?", answer: `At the list prices in the paper, LlamaParse: ${price("LlamaParse")} against Reducto's ${price("Reducto")} per 1,000 pages, and ${price("LlamaParse (Agentic)")} against ${price("Reducto (Agentic)")} in agentic mode.` },
    { question: "Why is Extend in the table?", answer: `Extend wrote the benchmark and publishes ${percent(extend.score)} for its own parser, the highest figure here. Leaving it out would flatter the rest.` },
    { question: "Is Tavonel a parser?", answer: "Reading a document is one step. Tavonel C-1 compiles what it reads into a versioned World whose records keep their evidence regions." },
  ],
  related: [
    { label: "All published figures and limits", href: "/compare" },
    { label: "Mem0 vs Supermemory vs Zep", href: ANSWER_PATHS.memory },
    { label: "Supported formats and limits", href: "/sources" },
  ],
};

export const VENDOR_DOCS_CHECKED_ON = "2026-12-26";

const CLAUDE_UPLOADS = "https://support.claude.com/en/articles/8241126-uploading-files-to-claude";
const CLAUDE_RAG = "https://support.claude.com/en/articles/11473015-retrieval-augmented-generation-rag-for-projects";
const CLAUDE_API_CITATIONS = "https://platform.claude.com/docs/en/build-with-claude/citations";
const OPENAI_FILE_SEARCH = "https://developers.openai.com/api/docs/guides/tools-file-search";
const OPENAI_RETRIEVAL = "https://developers.openai.com/api/docs/guides/retrieval";
const NOTEBOOK_PLANS = "https://support.google.com/notebooklm/answer/16213268";
const NOTEBOOK_SOURCES = "https://support.google.com/notebooklm/answer/16215270";
const NOTEBOOK_CHAT = "https://support.google.com/notebooklm/answer/16179559";
const NOTEBOOK_ENTERPRISE_API = "https://docs.cloud.google.com/gemini/enterprise/notebooklm-enterprise/docs/api-notebooks";

const AVAILABILITY = "Current availability, including the gate on customer data, is stated with the plans on /pricing.";

export const BUILT_IN_UPLOADS: AnswerPageContent = {
  path: ANSWER_PATHS.builtInUploads,
  eyebrow: "Compare · Claude Projects and OpenAI file search",
  title: "When built-in uploads stop working",
  answer:
    "For reading and asking about a handful of files, Claude Projects or OpenAI file search is usually enough, and simpler. Consider Tavonel when you must point to the page and region behind an answer, see what changed between versions, or approve content before an AI reads it. It is not a way to upload bigger files.",
  trail: [COMPARE, { name: "Tavonel vs Claude Projects and OpenAI file search", path: ANSWER_PATHS.builtInUploads }],
  table: {
    title: "Side by side, including where the built-in tools are ahead",
    lead: `Vendor documentation as read on ${VENDOR_DOCS_CHECKED_ON}. "Not stated" means the pages we read do not say.`,
    columns: ["Question", "Claude Projects", "OpenAI file search", "TAVONEL (C-1)"],
    rows: [
      ["What it is", "A workspace in the Claude app with its own files and chats.", "A retrieval tool your code calls through the API.", "A compiler that turns source files into a versioned World, read over MCP or HTTP."],
      ["Setup", "Upload files and chat.", "Create a vector store, add files and call the tool.", "Upload, approve a quoted compile, then approve the candidate before it is active."],
      ["Stated file limits", "30 MB per file and up to 2,000 files in classic projects. Newer projects differ.", "512 MB and 5,000,000 tokens per file.", `${PER_FILE_LIMIT_SENTENCE} Usually the smallest of the three.`],
      ["Large collections", "Paid plans switch to retrieval as project knowledge nears the context limit.", "Files are chunked and indexed; you can set the chunk sizes.", CORPUS_RUN_SENTENCE],
      ["What a citation carries", "Page citations are not stated for Projects. Anthropic's API has a separate citations feature that returns PDF page ranges.", "The documented file citation names the file. A page number or region is not stated.", "Source version, page and bounding box of each evidence region."],
      ["When a source changes", "Not stated: no comparison of revisions.", "Not stated: no comparison of revisions.", "A new candidate is compared with the active World, and earlier versions are kept."],
      ["Approval before the AI reads it", "Not stated.", "Not stated. Your code decides what is added.", "A person approves before a candidate becomes active."],
    ],
    notes: [
      "A blank in another product's documentation is not proof the product cannot do it. Check the linked pages; they change.",
      sourceIsNotProof,
      AVAILABILITY,
    ],
  },
  qa: [
    { question: "My file is too large to upload. Will Tavonel take it?", answer: `Probably not. ${PER_FILE_LIMIT_SENTENCE} The vendor pages linked here state higher per-file limits, so splitting the file or using one of them is likely the better route.` },
    { question: "Can Claude or OpenAI cite a PDF page?", answer: "Anthropic's API citations feature returns page ranges for PDFs with extractable text. For OpenAI file search, the documented file citation names the file; we found no page field. We did not find page citations described for Claude Projects." },
    { question: "When should I stay with the built-in upload?", answer: "When the files are few, change rarely, and a person can check an answer by opening the file. It is faster to set up and needs no compile step." },
    { question: "Can I keep using Claude with a Tavonel World?", answer: "Yes. Claude Desktop and Claude Code can read an active World over read-only MCP. The model still writes the answer, so open the cited region before relying on it." },
    { question: "Does a cited region mean the answer is correct?", answer: sourceIsNotProof },
  ],
  related: [
    { label: "All published figures and limits", href: "/compare" },
    { label: "Tavonel vs NotebookLM", href: ANSWER_PATHS.notebooklm },
    { label: "How to verify PDF citations in Claude", href: ANSWER_PATHS.claudeCitations },
    { label: "Supported formats and limits", href: "/sources" },
  ],
  sources: [
    { label: "Claude: uploading files", href: CLAUDE_UPLOADS },
    { label: "Claude: retrieval for projects", href: CLAUDE_RAG },
    { label: "Anthropic API: citations", href: CLAUDE_API_CITATIONS },
    { label: "OpenAI: file search", href: OPENAI_FILE_SEARCH },
    { label: "OpenAI: retrieval limits", href: OPENAI_RETRIEVAL },
  ],
  faqSchema: true,
};

export const NOTEBOOKLM_COMPARISON: AnswerPageContent = {
  path: ANSWER_PATHS.notebooklm,
  eyebrow: "Compare · NotebookLM",
  title: "Personal notebook vs programmable compiled World",
  answer:
    "NotebookLM is a notebook a person reads and chats with, with citations that jump to the quoted passage. Tavonel compiles documents into a versioned World that software reads over MCP or HTTP, with each evidence region tied to a source version, page and bounding box. For personal study, NotebookLM is the easier choice.",
  trail: [COMPARE, { name: "Tavonel vs NotebookLM", path: ANSWER_PATHS.notebooklm }],
  table: {
    title: "A notebook for a person and a World for software",
    lead: `Google documentation as read on ${VENDOR_DOCS_CHECKED_ON}. "Not stated" means the pages we read do not say.`,
    columns: ["Question", "NotebookLM", "TAVONEL (C-1)"],
    rows: [
      ["Made for", "A person studying their own sources in a browser or app.", "Agents and applications that need records with evidence."],
      ["Getting started", "Add sources and ask. There is a free tier.", "Upload, approve a quoted compile, then approve the candidate. Plans are on /pricing."],
      ["Stated source limits", "500,000 words or 200 MB per source; 50 sources per notebook on the free tier, more on paid tiers.", `${PER_FILE_LIMIT_SENTENCE} ${CORPUS_RUN_SENTENCE}`],
      ["Citations", "Show the quoted text and jump to it in the source. Page numbers and bounding boxes are not stated.", "Source version, page and bounding box in a 0-1000 page frame."],
      ["API", "NotebookLM Enterprise has a preview API to manage notebooks and add sources. A query call is not stated. A public API for the consumer product is not stated.", "HTTP API with a developer key."],
      ["MCP", "An official MCP server is not stated.", "Read-only MCP tools, including ask_world, search_world and get_evidence."],
      ["When a source changes", "Not stated: no comparison of revisions.", "A new candidate is compared with the active World, and earlier versions are kept."],
    ],
    notes: [
      "Google's help pages now also call NotebookLM Gemini Notebook. A blank in its documentation is not proof the product cannot do it.",
      sourceIsNotProof,
      AVAILABILITY,
    ],
  },
  qa: [
    { question: "Is Tavonel a replacement for NotebookLM?", answer: "Not for personal study or a quick read of a few sources. It is for work where software, not only a person, has to read the material and point back to its evidence." },
    { question: "Does NotebookLM have an API?", answer: "Google documents a preview API for NotebookLM Enterprise that manages notebooks and sources. We found no public API for the consumer product and no query call on the Enterprise pages we read." },
    { question: "What makes a Tavonel PDF citation verifiable?", answer: "Each evidence region names its source version, page and bounding box, so you can open that page and look. It shows where to check; it does not check the claim for you." },
    { question: "Can an agent change a World over MCP?", answer: "No. The tools are read-only, and activating a World stays with a person in a signed-in session." },
    { question: "Can I look at a World without an account?", answer: "Yes. The public sample World at /explore opens each result's evidence in the browser." },
  ],
  related: [
    { label: "All published figures and limits", href: "/compare" },
    { label: "Tavonel vs Claude Projects and OpenAI file search", href: ANSWER_PATHS.builtInUploads },
    { label: "Evidence regions", href: "/evidence" },
    { label: "Supported formats and limits", href: "/sources" },
  ],
  sources: [
    { label: "NotebookLM: plans and limits", href: NOTEBOOK_PLANS },
    { label: "NotebookLM: adding sources", href: NOTEBOOK_SOURCES },
    { label: "NotebookLM: chat and citations", href: NOTEBOOK_CHAT },
    { label: "NotebookLM Enterprise: notebooks API", href: NOTEBOOK_ENTERPRISE_API },
  ],
  faqSchema: true,
};

const GUIDE_CHECKED_ON = "2026-12-27";

const EXTEND_MEASURE = "https://www.extend.ai/resources/how-to-measure-document-processing-accuracy-beyond-benchmarks";
const EXTEND_REALDOC = "https://www.extend.ai/resources/realdocbench";
const EXTEND_VS_REDUCTO = "https://www.extend.ai/compare/extend-vs-reducto";
const REDUCTO_VS_EXTEND = "https://reducto.ai/compare/reducto-vs-extend";
const REDUCTO_10K = "https://reducto.ai/blog/10k-document";
const REDUCTO_ROUTING = "https://reducto.ai/engineering/posts/pdf-routing/";
const PARSEBENCH_2 = "https://www.llamaindex.ai/blog/introducing-parsebench-v2";
const FINANCEBENCH_PAPER = "https://arxiv.org/abs/2311.11944";
const RETRIEVAL_STUDY = "https://arxiv.org/abs/2602.17981";
const MULTIHOP_PAPER = "https://arxiv.org/abs/2401.15391";
const MULTIHOP_REPO = "https://github.com/yixuantt/MultiHop-RAG";

function board(id: string): ResultBoard {
  const found = RESULT_BOARDS.find((entry) => entry.id === id);
  if (!found) throw new Error(`no result board ${id}`);
  return found;
}

/** Our rows that /benchmarks prints and the comparison records do not: the same counts, never a second copy. */
function boardRow(id: string, name: string): ResultRow {
  const found = board(id).groups.flatMap((group) => group.rows).find((row) => row.name === name);
  if (!found) throw new Error(`no result row ${name} in ${id}`);
  return found;
}

const financebench = benchmark("financebench");
const multihop = benchmark("multihop-rag");
const financeSelf = own(financebench, "Tavonel C-1, self-graded");
const financeStrict = own(financebench, "Tavonel C-1, gpt-4o judge");
const multihopOwn = own(multihop, "Tavonel C-1, with outlet-slot rule¹");
const multihopRule = boardRow("multihop-rag", "Tavonel, rule-graded");
const multihopKeyword = boardRow("multihop-rag", "Tavonel, BM25 top 20");
const multihopBaseline = boardRow("multihop-rag", "Tavonel, baseline");

const boardCells = (system: string, row: ResultRow): readonly AnswerCell[] => [
  system,
  `${row.passed} of ${row.total}`,
  `Our research run, not the shipped product. ${row.detail}.`,
  "Our run files",
];

const RERUNS =
  "Extend's RealDoc-Bench page says of its own board: “Reruns move scores by about a point, so treat small gaps between runs with caution.” We treat one run as one run.";

const COUNT_RULE = "A score without its count, reader, grader and date is hard to compare with another.";

const VENDORS_DISAGREE: AnswerTable = {
  title: "Vendor benchmarks disagree, so read the conditions",
  lead: `Two document parser vendors comparing the same two products, as read on ${GUIDE_CHECKED_ON}.`,
  columns: ["Page", "What it says", "What it rests on"],
  rows: [
    [{ text: "Extend vs Reducto, updated 2026-11-12", href: EXTEND_VS_REDUCTO }, "Extend is more accurate than Reducto on difficult, real-world documents.", "RealDoc-Bench, which Extend wrote. The page calls Reducto's LongExtractBench “highly biased”."],
    [{ text: "Reducto vs Extend, updated 2026-12-05", href: REDUCTO_VS_EXTEND }, "Reducto outperforms Extend on published parsing and extraction benchmarks.", "For extraction, LongExtractionBench, which the page says Reducto commissioned and micro1 published."],
  ],
  notes: ["Both are vendor pages, and the benchmarks use different tasks and documents. We did not re-run either vendor's system and cite neither as neutral."],
};

const VENDORS_QUESTION = {
  question: "Why do two vendors publish different accuracy results for the same kind of task?",
  answer:
    "Each can run a different benchmark, on different documents, with a different grader. A benchmark a vendor commissioned is still tied to that vendor. Ask which documents, which reader, which scorer and which date.",
} as const;

const VENDOR_SOURCES = [
  { label: "Extend: Extend vs Reducto", href: EXTEND_VS_REDUCTO },
  { label: "Reducto: Reducto vs Extend", href: REDUCTO_VS_EXTEND },
  { label: "Extend: RealDoc-Bench", href: EXTEND_REALDOC },
] as const;

const PRODUCT_LIMITS = `${PER_FILE_LIMIT_SENTENCE} ${CORPUS_RUN_SENTENCE} ${TRIAL_WORLD_SENTENCE}`;

export const TEN_K_TABLES: AnswerPageContent = {
  path: ANSWER_PATHS.tenKTables,
  eyebrow: "Guide · Financial filings",
  title: "Why RAG gets 10-K tables wrong, and what to check first",
  answer: `RAG fails on 10-K tables when parsing drops units or signs, retrieval lands on the wrong page or year, or the calculation slips. On FinanceBench, with the evidence page given, our research run scored ${percent(ourScore(financeSelf))} self-judged and ${percent(ourScore(financeStrict))} with a gpt-4o judge. It was not held-out.`,
  trail: [HOW_TO, { name: "Why RAG fails on 10-K tables", path: ANSWER_PATHS.tenKTables }],
  table: {
    title: "What we measured: FinanceBench, 150 questions",
    lead: `The evidence page is handed to the reader in our rows. Published figures as read on ${CHECKED_ON}.`,
    columns: FIGURE_COLUMNS,
    rows: [ownCells(financeSelf), ownCells(financeStrict), ...financebench.published.map((row) => publishedCells(row))],
    notes: [...board("financebench").notes, financebench.note, RERUNS, financebench.attribution!],
  },
  steps: {
    title: "Five ways a 10-K table goes wrong",
    items: [
      { title: "Units and signs are lost at parsing", text: "Filings write negative values in parentheses, such as (1,234), and declare the scale once in the table header. Reducto's article on parsing 10-Ks puts it this way: if the scale declaration is dropped during parsing or chunking, every downstream value is wrong." },
      { title: "The right filing, the wrong page", text: "A 2026 study of FinanceBench retrieval reports page recall at five of 46 in 100 for its best baseline (BGE-M3 with Multi-HyDE and a reranker), and 60 in 100 when the right document was given." },
      { title: "The right table, the wrong year", text: "Statements repeat the same line names every year. A retriever that matches on wording has little to tell one year's balance sheet from another's, so check the column, not only the row." },
      { title: "A table split from its header", text: "A balance sheet can run over several pages, with the header on one and rows on the next, and management's discussion is often set in two or three columns. Reducto's note on PDF routing is a useful reminder: “A text layer tells you about the content represented in that layer.”" },
      { title: "Errors that survive the right page", text: "In the FinanceBench paper, GPT-4-Turbo with the evidence pages in front of it answered 128 of 150 correctly, not all of them. Finding the page does not finish the job." },
    ],
  },
  moreTables: [
    {
      title: "Same answer, four graders",
      lead: `One case: ${FINANCE_CASE.source}. ${millions(FINANCE_CASE.gross)} − ${millions(FINANCE_CASE.depreciation)} = ${millions(FINANCE_CASE.net)}. The answer key writes ${FINANCE_CASE.gold} billion, ${financeCheck().gapMillions} million lower.`,
      columns: ["Grader", "Verdict on the same answer"],
      rows: FINANCE_CASE.verdicts.map(({ judge, verdict }) => [judge, verdict]),
      notes: [`${FINANCE_CASE.id}. A single case, not a rate.`],
    },
    {
      title: "Correct value in the wrong format, wrong value in the right one",
      lead: "Examples from Extend's article on scoring. It is a parser vendor writing about benchmarks, and these are its scores, not ours.",
      columns: ["What the output got", "Example", "Score in Extend's example"],
      rows: [
        ["Right day, other format", "Label “January 18, 2005”, output “2005-01-18”", "0 of 100"],
        ["Wrong day, label's format", "Label “January 18, 2005”, output “January 19, 2005”", "94 of 100"],
        ["Every amount right, no thousands separator", "A receipt with amounts written like “24000”", "40 of 100"],
        ["Wrong total, everything else copied", "A total of 28,000 changed to 38,000", "90 of 100"],
        ["Right amount, written bare", "A dollar amount of 1,200 written as “1200”", "87 of 100"],
        ["Two numbers inflated tenfold", "Two values in a table", "98 of 100"],
      ],
      notes: [`Extend's scores run from 0 to 1 and are restated here out of 100. Read on ${GUIDE_CHECKED_ON}; we did not reproduce them.`],
    },
    {
      title: "What to check on your own filing",
      columns: ["Check", "It passes when"],
      rows: [
        ["Scale and sign", "The cited row still carries its unit (such as in millions) and its sign."],
        ["Year", "The column used is the year the question asked for."],
        ["Citation", "It opens to the table and row on a page, not only to the filing."],
        ["Missing page", "The system abstains, or says so, when the page was not retrieved."],
      ],
      notes: [sourceIsNotProof],
    },
    {
      title: "How to read a benchmark claim",
      lead: "The first five follow what Extend's article says to look for; the last two are ours. The second column applies each to our FinanceBench run.",
      columns: ["Ask", "Our run"],
      rows: [
        ["Are the dataset and the scoring published?", "The dataset is public. A complete downloadable receipt for our run is not."],
        ["Do the documents resemble yours?", "US company filings. Test your own documents before relying on it."],
        ["Are cost and latency reported with accuracy?", "Not for this run."],
        ["Is the task measured, not only an extraction metric?", "Yes: answers to questions were graded."],
        ["How is the total computed, and do failures count?", `Questions passed out of all ${financeStrict.total}.`],
        ["Was the evidence page given, or found?", "Given. Finding it was not tested."],
        ["Was the run held-out?", "No. The reader prompt was revised after reviewing errors on these questions."],
      ],
      notes: [COUNT_RULE],
    },
    VENDORS_DISAGREE,
    {
      title: "What we have not shown",
      columns: ["Not shown", "What that means for you"],
      rows: [
        ["Finding the page inside a filing", "Our scores measure reading a known page."],
        ["A score for 10-Q or 8-K filings alone", "We report one figure over the question set, with no split by filing type."],
        ["A held-out run, or a complete receipt", "Treat the figures as research results you cannot yet re-run from our files."],
        ["The shipped product on your filing", PRODUCT_LIMITS],
      ],
      notes: [`Figures are read from our benchmark records; this page was checked on ${GUIDE_CHECKED_ON}.`],
    },
  ],
  qa: [
    { question: "Does a high FinanceBench score mean Tavonel finds the right page in a 10-K?", answer: "No. In our FinanceBench run the gold evidence page was given to the reader, so it measures reading a known page, not finding it inside a filing." },
    { question: "Why are there two scores for the same FinanceBench answers?", answer: `The model that wrote the answers passed ${financeSelf.passed} of ${financeSelf.total} of them when it also graded them. A gpt-4o-2024-08-06 judge passed ${financeStrict.passed} of the same answers. 8 of the ${financeSelf.passed - financeStrict.passed} differences are rounding.` },
    { question: "Is vector RAG hopeless on 10-K filings?", answer: "No. In the FinanceBench paper, GPT-4-Turbo answered 14 of 150 with no filing, 75 with one vector store per filing, 118 with the filing in context and 128 with the evidence pages given. Retrieval helps a great deal and still leaves a gap." },
    { question: "What is the first thing to check when a 10-K number is wrong?", answer: "Open the cited page and confirm the table header's units and sign convention, then the year column." },
    { question: "Are 10-Q and 8-K filings covered by this result?", answer: "We publish one score over the question set and no split by filing type, so do not read it as a 10-Q or 8-K result." },
    VENDORS_QUESTION,
  ],
  related: [
    { label: "FinanceBench result board and conditions", href: "/benchmarks#financebench" },
    { label: "Two judges, one set of FinanceBench answers", href: "/journal/financebench-self-vs-strict-judge" },
    { label: "Hard cases, opened up", href: "/benchmarks/cases" },
    { label: "Multi-hop RAG accuracy", href: ANSWER_PATHS.multiHopRag },
    { label: "Reducto vs LlamaParse vs Tavonel", href: ANSWER_PATHS.parsers },
    { label: "Citation-backed RAG", href: ANSWER_PATHS.rag },
  ],
  sources: [
    { label: "FinanceBench paper (arXiv 2311.11944)", href: FINANCEBENCH_PAPER },
    { label: "Retrieval failures in financial RAG (arXiv 2602.17981)", href: RETRIEVAL_STUDY },
    { label: "Reducto: parsing the 10-K", href: REDUCTO_10K },
    { label: "Reducto: PDF routing is hard", href: REDUCTO_ROUTING },
    { label: "Extend: measuring accuracy beyond benchmarks", href: EXTEND_MEASURE },
    ...VENDOR_SOURCES,
  ],
  faqSchema: true,
};

export const MULTIHOP_ACCURACY: AnswerPageContent = {
  path: ANSWER_PATHS.multiHopRag,
  eyebrow: "Guide · Multi-hop",
  title: "Multi-hop RAG accuracy: what one score hides",
  answer: `On a ${multihopOwn.total}-question sample of MultiHop-RAG, our research run scored ${percent(ourScore(multihopOwn))} (${multihopOwn.passed} of ${multihopOwn.total}) with a gpt-4o judge and ${multihopRule.passed} of ${multihopRule.total} by rule match. The dataset paper's GPT-4 scored 56 of 100 on retrieved chunks. Our run was not held-out.`,
  trail: [HOW_TO, { name: "Multi-hop RAG accuracy", path: ANSWER_PATHS.multiHopRag }],
  table: {
    title: "Our sample and published figures, with their conditions",
    lead: `Published figures as read on ${CHECKED_ON}. Methods and samples differ, so this is not a ranking.`,
    columns: FIGURE_COLUMNS,
    rows: [
      ownCells(multihopOwn),
      boardCells("Same answers, rule-graded", multihopRule),
      boardCells("Keyword retrieval only", multihopKeyword),
      boardCells("Earlier baseline", multihopBaseline),
      ...multihop.published.map((row) => publishedCells(row)),
    ],
    notes: [multihop.footnote!, multihop.note, "Errors on these questions were reviewed after an earlier run, so no row of ours is held-out.", RERUNS, multihop.attribution!],
  },
  steps: {
    title: "One accuracy figure hides three choices",
    items: [
      { title: "Retrieval or generation", text: "A multi-hop question needs evidence from more than one document. In the dataset paper, GPT-4 answered 56 of 100 with retrieved chunks (voyage-02 with bge-reranker-large, top six) and 89 of 100 with the ground-truth evidence. Our reading: retrieval was the bottleneck. The paper's best Hits@10 was about 75 of 100." },
      { title: "Judge or rule", text: `Our same answers pass ${multihopOwn.passed} with a model judge and ${multihopRule.passed} by strict rule match. Ask which one a figure used.` },
      { title: "Configuration", text: `Both rule-graded: keyword retrieval alone passed ${multihopKeyword.passed} of ${multihopKeyword.total}, and keyword plus dense retrieval with a reranker passed ${multihopRule.passed}. Our configuration also reserves retrieval slots for any news outlet the question names, which leans on how this dataset words its questions.` },
    ],
  },
  moreTables: [
    {
      title: "Why the metric comes first",
      lead: "A document parsing example, not a multi-hop one: LlamaIndex's account of one table scored by two versions of its ParseBench benchmark.",
      columns: ["Change to the table", "ParseBench-1", "ParseBench-2"],
      rows: [
        ["One number flipped, 75 to 57", "Lost less than 1 point out of 100", "Loses 10 points"],
        ["Correct table returned as Markdown instead of HTML", "Score fell to zero", "Loses nothing"],
      ],
      notes: [`LlamaIndex sells a parser; as read on ${GUIDE_CHECKED_ON}. Its page lists six main dimensions for ParseBench-2: text, tables, formatting, charts, layout and forms.`],
    },
    {
      title: "How to read a benchmark claim",
      columns: ["Ask", "Our run"],
      rows: [
        ["Full set or sample? How many?", `A sample of ${multihopOwn.total} of the dataset's 2,556 queries.`],
        ["Which reader answered?", "claude-opus-5-6."],
        ["Which judge or rule?", "A gpt-4o-2024-08-06 judge, and a strict rule match reported beside it."],
        ["Was retrieval tuned to the dataset?", "Yes: the outlet-slot rule."],
        ["Was it held-out?", "No."],
        ["Are cost and latency reported?", "Not for this run."],
      ],
      notes: [COUNT_RULE],
    },
    VENDORS_DISAGREE,
    {
      title: "What we have not shown",
      columns: ["Not shown", "What that means for you"],
      rows: [
        ["The full query set", "A sample can differ from the whole."],
        ["A held-out run, or a complete receipt", "Treat the figures as research results you cannot yet re-run from our files."],
        ["The same method on your documents", "The outlet-slot rule fits news articles whose outlets the question names."],
        ["Any other system re-run by us", "Published rows are their authors' runs."],
        ["The shipped product", `These runs used a retrieval pipeline built for the benchmark. ${PRODUCT_LIMITS}`],
      ],
      notes: [`Figures are read from our benchmark records; this page was checked on ${GUIDE_CHECKED_ON}.`],
    },
  ],
  qa: [
    { question: "What is multi-hop RAG?", answer: "Question answering that has to combine evidence from more than one document or passage. MultiHop-RAG splits its queries into inference, comparison, temporal and null types." },
    { question: "Why did the MultiHop-RAG paper report only 56 of 100 for GPT-4?", answer: "That row used retrieved chunks. With the ground-truth evidence given, the same model reached 89 of 100." },
    { question: `Is ${percent(ourScore(multihopOwn))} an official MultiHop-RAG leaderboard score?`, answer: `No. It is our own ${multihopOwn.total}-question sample of the 2,556 queries with a gpt-4o judge, and it was not held-out.` },
    { question: "What does the outlet-slot rule change?", answer: "It reserves retrieval slots for any news outlet the question names. It relies on how MultiHop-RAG words its questions, so treat it as a dataset-specific setting, not a general method." },
    { question: "How does Tavonel compare with fine-tuned systems like SPA and EntiGraph?", answer: "Not like-for-like. They are fine-tuned models answering without retrieval, on their own samples and methods; our row uses retrieval and a general-purpose reader." },
    VENDORS_QUESTION,
  ],
  related: [
    { label: "MultiHop-RAG result board and conditions", href: "/benchmarks#multihop-rag" },
    { label: "Why RAG fails on 10-K tables", href: ANSWER_PATHS.tenKTables },
    { label: "LongMemEval-S, the 13 misses", href: "/journal/longmemeval-13-misses" },
    { label: "Citation-backed RAG", href: ANSWER_PATHS.rag },
    { label: "Knowledge graph solutions", href: "/solutions/knowledge-graph" },
  ],
  sources: [
    { label: "MultiHop-RAG paper (arXiv 2401.15391)", href: MULTIHOP_PAPER },
    { label: "MultiHop-RAG dataset", href: MULTIHOP_REPO },
    { label: "LlamaIndex: introducing ParseBench-2", href: PARSEBENCH_2 },
    ...VENDOR_SOURCES,
  ],
  faqSchema: true,
};

/** When the Mem0, Zep and Graphiti pages were read. Apart from the date above, which covers other pages. */
export const MEMORY_DOCS_CHECKED_ON = "2026-12-27";

const MEM0_HOW = "https://docs.mem0.ai/core-concepts/how-it-works";
const MEM0_ADD = "https://docs.mem0.ai/core-concepts/memory-operations/add";
const MEM0_MULTIMODAL = "https://docs.mem0.ai/platform/features/multimodal-support";
const MEM0_GRAPH = "https://docs.mem0.ai/platform/features/graph-memory";
const MEM0_MCP = "https://docs.mem0.ai/platform/mem0-mcp";
const MEM0_PRICING = "https://mem0.ai/pricing";
const MEM0_RESEARCH = "https://mem0.ai/research";
const GRAPHITI_BLOG = "https://www.getzep.com/blog/graphiti-knowledge-graphs-for-agents/";
const GRAPHITI_TEMPORAL = "https://www.getzep.com/blog/beyond-static-knowledge-graphs/";
const ZEP_AGENT_MEMORY = "https://www.getzep.com/blog/stop-using-rag-for-agent-memory/";
const GRAPHITI_README = "https://github.com/getzep/graphiti";
const GRAPHITI_EPISODES = "https://help.getzep.com/graphiti/core-concepts/adding-episodes";
const GRAPHITI_MCP = "https://help.getzep.com/graphiti/getting-started/mcp-server";
const ZEP_SURVEY = "https://caura.ai/blog/zep-alternatives/";
const LONGMEMEVAL_PAPER = "https://arxiv.org/abs/2410.10813";

const REMOTE_TOOL_COUNT = MCP_TOOLS.length + MCP_LIVE_EXTENSION_TOOL_COUNT;
const OUR_ACCESS = `HTTP API, and read-only MCP: ${REMOTE_TOOL_COUNT} tools on the remote server, ${MCP_TOOLS.length} in the local one.`;
const NOT_A_RANKING = "Published figures are each system's own run under its own reader, judge and retrieval setting. Not a ranking.";
const PERSONAL = BILLING_OFFERS.personal;

const MEM0_VS_ZEP_POST = "https://mem0.ai/compare/mem0-vs-zep";
const ZEP_VS_MEM0_POST = "https://www.getzep.com/mem0-alternative/";

const vendorClaims = longmemeval.vendorClaims!;

const VENDOR_CLAIMS_TABLE: AnswerTable = {
  title: "What Mem0 and Zep say about each other",
  lead: `Claims from each vendor's own comparison page, checked on ${MEMORY_DOCS_CHECKED_ON}. We ran neither Mem0 nor Zep.`,
  columns: ["Whose page and measure", "About itself", "About the other", "Source and date"],
  rows: vendorClaims.rows.map((claim) => [claim.page, claim.itself, claim.other, { text: `Source, ${claim.dated}`, href: claim.source }]),
  notes: [
    "Both sides are vendor-run posts and they conflict. Neither page prints passed-of-total counts. Zep's page gives the question counts (500 and 1,540), not how many each system passed.",
    "Read the reader, judge, retrieval depth and date before any of these numbers. Neither comparison page says whether its settings were held out.",
  ],
};

const CHECKLIST_TABLE: AnswerTable = {
  title: "How to read a memory-benchmark number",
  lead: "Five checks, each answered for our own run.",
  columns: ["Check", "Our LongMemEval-S run"],
  rows: [
    ["Which reader answered?", "claude-opus-5-6"],
    ["Which judge graded?", "gpt-4o-2024-08-06, the benchmark's own"],
    ["How much was retrieved?", "Ten sessions per question, reranked with bge-reranker-v2-m3"],
    ["Was the setting held out?", "No. The reranker and session count were chosen after inspecting retrieval results on these questions."],
    ["Is there a denominator and a receipt?", `${memoryOwn.passed} of ${memoryOwn.total}. The misses are published; a complete run receipt is not.`],
  ],
  notes: [],
};

const notShown = (other: string): AnswerTable => ({
  title: "What we have not shown",
  columns: ["Not shown", "What that means for you"],
  rows: [
    ["A held-out score", "Our reranker and session count were chosen on the same questions we report."],
    ["A head-to-head run", `We ran neither Mem0 nor Zep, so nothing here shows which answers your questions better, ours or ${other}.`],
    ["A complete receipt", `One partial file is published: the ${memoryOwn.total - memoryOwn.passed} LongMemEval-S questions the gpt-4o judge marked wrong.`],
    ["The shipped product", "The figure comes from a research harness, not from the product you would sign up for."],
    ["Conversation memory", "The product compiles uploaded files. It does not record chat turns."],
  ],
  notes: [],
});

const WHY_DIFFER = {
  question: "Why do Mem0 and Zep publish different scores for the same benchmark?",
  answer: `${vendorClaims.whyDiffer} Our ${percent(ourScore(memoryOwn))} (${memoryOwn.passed} of ${memoryOwn.total}) uses the official gpt-4o-2024-08-06 judge and is not held-out. We ran neither system.`,
};

export const TAVONEL_VS_MEM0: AnswerPageContent = {
  path: ANSWER_PATHS.tavonelVsMem0,
  eyebrow: "Compare · Mem0",
  title: "Tavonel vs Mem0: document evidence or conversation memory",
  answer: `Mem0 is a memory layer for conversations. Tavonel compiles documents into a versioned World whose records cite a page and region. On LongMemEval-S our research run scored ${percent(ourScore(memoryOwn))} (${memoryOwn.passed} of ${memoryOwn.total}, official gpt-4o judge); it is not a like-for-like comparison.`,
  trail: [COMPARE, { name: "Tavonel vs Mem0", path: ANSWER_PATHS.tavonelVsMem0 }],
  table: {
    title: "LongMemEval-S figures, with their conditions",
    lead: `Published figures as read on ${CHECKED_ON}. Alphabetical, then our run.`,
    columns: FIGURE_COLUMNS,
    rows: [publishedCells(augmem), publishedCells(published(longmemeval, "Hindsight")), publishedCells(mem0), publishedCells(supermemory), publishedCells(zep), ownCells(memoryOwn)],
    notes: [NOT_A_RANKING, longmemeval.note, "Our run was not held-out.", `Mem0: ${longmemeval.footnote}`, vendorClaims.differ, longmemeval.attribution!],
  },
  moreTables: [
    {
      title: "What each one is built to remember",
      lead: `Mem0 documentation as read on ${MEMORY_DOCS_CHECKED_ON}. "Not stated" means the pages we read do not say.`,
      columns: ["Question", "Mem0", "TAVONEL (C-1)"],
      rows: [
        ["Input", "Conversation turns. Its platform also accepts images and documents, PDFs included, as part of a message.", "Files you upload, in the formats the Sources page lists, including PDF, scans and Office files."],
        ["What is stored", "By default, facts extracted from messages rather than a verbatim transcript. The platform links shared entities in a graph.", "Compiled records: entities, claims and relations, bound to evidence regions."],
        ["Provenance", "Memories carry metadata. A page number or bounding box is not stated.", "Each evidence region names its source version, page and bounding box."],
        ["When something changes", "New memories are added without overwriting old ones. Update and delete are separate operations.", "A new source version goes into a candidate World, which is compared with the active one and waits for a person to approve it."],
        ["Access", "API and SDKs, and a hosted MCP server whose tools can add, update and delete memories.", OUR_ACCESS],
        ["Tokens per retrieval call", "Mem0's research page prints about 6,900, against 25,000+ for full context.", "Not compared. Our run reports no token figure here."],
        ["Free use", "A free plan with monthly request limits, and custom plans.", `${TRIAL_ALLOWANCE.days} days, up to ${TRIAL_ALLOWANCE.files} files and ${TRIAL_ALLOWANCE.pages} standard pages, one World, no card.`],
      ],
      notes: [
        "Mem0's pricing and packaging change; check the vendor's page. A blank in its documentation is not proof the product cannot do it.",
        sourceIsNotProof,
        AVAILABILITY,
      ],
    },
    VENDOR_CLAIMS_TABLE,
    {
      title: "Which one fits",
      columns: ["Choose TAVONEL when", "Stay with Mem0 when"],
      rows: [
        ["Your knowledge is in PDFs, scans and Office files.", "Your knowledge is what users say in conversation."],
        ["An answer has to open to a page and region.", "You need preferences, corrections and user profiles that carry across sessions."],
        ["A revised document needs a person's approval before it answers.", "Memory should be added and updated as the agent runs, with no review step."],
      ],
      notes: ["The two can be used together: Mem0 for conversation state, Tavonel for documents."],
    },
    CHECKLIST_TABLE,
    notShown("Mem0"),
  ],
  qa: [
    { question: "Is Tavonel a drop-in Mem0 alternative?", answer: "Only if your knowledge lives in documents. Mem0 remembers conversations and facts extracted from them. Tavonel compiles PDFs and Office files into a World you query over MCP or HTTP, with evidence regions tied to a page. It does not record chat turns on its own." },
    { question: `Is ${percent(ourScore(memoryOwn))} on LongMemEval-S better than Mem0's ${percent(mem0.score)}?`, answer: "Not as a controlled comparison. Mem0's figure is its own run at top-50 retrieval, with reader and judge not stated in the table we took it from. Ours is a research run, not the shipped product, with a claude-opus-5-6 reader and the benchmark's gpt-4o judge on ten retrieved sessions, and it was not held-out." },
    WHY_DIFFER,
    { question: "Does Mem0 cite the PDF page an answer came from?", answer: `The Mem0 pages we read on ${MEMORY_DOCS_CHECKED_ON} do not state a page number or bounding box for a memory, which is not proof it cannot be done. Its platform accepts PDFs as part of a message. In TAVONEL, each evidence region names its source version, page and bounding box.` },
    { question: "Where does Mem0 fit better?", answer: "Live conversation memory, such as preferences, corrections and user profiles across sessions, where there is no source PDF to cite. If you need both, you can use Mem0 for conversation state and Tavonel for documents." },
    { question: "Does Tavonel remember conversations between Claude Code sessions?", answer: `No. Tavonel compiles the files you upload. One compile takes up to ${COMPILE_MAX_DOCUMENTS} files. ${CORPUS_RUN_SENTENCE} The parts become separate Worlds that are not merged.` },
    { question: "What does Tavonel cost?", answer: `The evaluation is free for ${TRIAL_ALLOWANCE.days} days with up to ${TRIAL_ALLOWANCE.files} files and ${TRIAL_ALLOWANCE.pages} standard pages, one World, one read-only API key and one remote MCP connection, with no card. ${TRIAL_WORLD_SENTENCE} ${PERSONAL.label} is $${PERSONAL.priceUsd} per month for ${PERSONAL.includedPages} standard pages.` },
  ],
  related: [
    { label: "Mem0 vs Supermemory vs Zep", href: ANSWER_PATHS.memory },
    { label: "Tavonel vs Zep and Graphiti", href: ANSWER_PATHS.tavonelVsZep },
    { label: "Result boards and run conditions", href: "/benchmarks#longmemeval-s" },
    { label: "All 13 misses from our LongMemEval-S run", href: "/journal/longmemeval-13-misses" },
    { label: "Supported formats and limits", href: "/sources" },
  ],
  sources: [
    { label: "Mem0: Mem0 vs Zep (vendor comparison)", href: MEM0_VS_ZEP_POST },
    { label: "Zep: the Mem0 alternative (vendor comparison)", href: ZEP_VS_MEM0_POST },
    { label: "Mem0: how it works", href: MEM0_HOW },
    { label: "Mem0: adding memories", href: MEM0_ADD },
    { label: "Mem0: multimodal support", href: MEM0_MULTIMODAL },
    { label: "Mem0: graph memory", href: MEM0_GRAPH },
    { label: "Mem0: MCP server", href: MEM0_MCP },
    { label: "Mem0: pricing", href: MEM0_PRICING },
    { label: "Mem0: research", href: MEM0_RESEARCH },
    { label: "LongMemEval paper", href: LONGMEMEVAL_PAPER },
  ],
  faqSchema: true,
};

export const TAVONEL_VS_ZEP: AnswerPageContent = {
  path: ANSWER_PATHS.tavonelVsZep,
  eyebrow: "Compare · Zep and Graphiti",
  title: "Tavonel vs Zep and Graphiti: document revisions or conversation timeline",
  answer: `Zep and Graphiti model time-changing facts in a temporal knowledge graph. Tavonel compiles document revisions into versioned Worlds with page-level evidence. On LongMemEval-S, Zep's published run is ${percent(zep.score)} (${zep.passed} of ${zep.total}) and our research run is ${percent(ourScore(memoryOwn))} (${memoryOwn.passed} of ${memoryOwn.total}, official gpt-4o judge); the runs differ.`,
  trail: [COMPARE, { name: "Tavonel vs Zep and Graphiti", path: ANSWER_PATHS.tavonelVsZep }],
  table: {
    title: "LongMemEval-S figures, with their conditions",
    lead: `Zep's figure as read on ${CHECKED_ON}, then our run.`,
    columns: FIGURE_COLUMNS,
    rows: [publishedCells(zep), ownCells(memoryOwn)],
    notes: [NOT_A_RANKING, longmemeval.note, "Our run was not held-out.", vendorClaims.differ, longmemeval.attribution!],
  },
  moreTables: [
    {
      title: "What each one tracks",
      lead: `Zep and Graphiti pages as read on ${MEMORY_DOCS_CHECKED_ON}. "Not stated" means the pages we read do not say.`,
      columns: ["Question", "Zep and Graphiti", "TAVONEL (C-1)"],
      rows: [
        ["Unit", "Entities and facts with validity windows, built from text, chat messages and JSON data. Each fact traces back to the episodes it came from.", "Compiled records from documents: entities, claims and relations, bound to evidence regions."],
        ["Where an answer points", "To source episodes. A page number or bounding box is not stated.", "Source version, page and bounding box of each evidence region."],
        ["Time model", "Bi-temporal edges: when a fact was true in the world, and when the system recorded or expired it (valid_at and invalid_at, created_at and expired_at). Past states can be queried.", "Source versions and World revisions: a new source version goes to a candidate, then review, then activation. Two revisions can be compared."],
        ["Updates", "A new episode can invalidate an existing fact. The old fact is kept, not deleted.", "A new file revision goes into a candidate World. The previous active World keeps answering until a person approves the new one."],
        ["Storage and hosting", "Graphiti is open source and runs on Neo4j, FalkorDB or Amazon Neptune. Zep is the managed service.", "Hosted World, with a signed export: Turtle and JSON-LD ontology, graph CSVs, retrieval chunks, evidence and a manifest."],
        ["Access", "SDKs and APIs. Graphiti has an MCP server, described as experimental, that can add and manage graph data.", OUR_ACCESS],
      ],
      notes: [
        "A blank in another product's documentation is not proof the product cannot do it. Check the linked pages; they change.",
        "Caura, a competing vendor, reported on 5 October 2026 that Zep deprecated its self-hosted Community Edition in April 2025 and that Graphiti needs a graph database.",
        sourceIsNotProof,
        AVAILABILITY,
      ],
    },
    VENDOR_CLAIMS_TABLE,
    {
      title: "Which one fits",
      columns: ["Choose TAVONEL when", "Stay with Zep or Graphiti when"],
      rows: [
        ["Answers must stand on an approved document revision.", "Facts about a person or account change across conversations, as in CRM or support history."],
        ["A reader has to open the page and region behind an answer.", "You need to ask what was true at an earlier time."],
        ["A person should approve a change before it answers.", "Old facts should be invalidated automatically as new episodes arrive."],
      ],
      notes: ["Zep's temporal invalidation is automatic. Ours needs a person to activate a revision."],
    },
    CHECKLIST_TABLE,
    notShown("Zep"),
  ],
  qa: [
    { question: "Is Tavonel a Zep alternative?", answer: "For document knowledge with page-level evidence, it can be. Zep and Graphiti build a temporal graph of changing facts from conversations and business data. Tavonel compiles document revisions into versioned Worlds whose evidence regions name a page and box." },
    { question: "Does Tavonel invalidate old facts automatically like Graphiti?", answer: "No. A revised document creates a new source version and a candidate World, and a person reviews and activates it. The previous active World keeps answering until then." },
    { question: `Why is our LongMemEval-S score higher than Zep's ${percent(zep.score)}?`, answer: `These figures cannot say, because the runs differ. Zep's ${percent(zep.score)} is its own run under its own reader and judge, named in the table. Ours is a research run, not the shipped product, with a claude-opus-5-6 reader and the official gpt-4o judge on ten retrieved sessions, and it was not held-out. Do not read it as a head-to-head win.` },
    { question: "Which should I use for a CRM or customer-support history?", answer: "Zep or Graphiti, where facts about a person change across conversations and must be reconciled. For answers that must stand on an approved document revision and open to a page, consider Tavonel." },
    WHY_DIFFER,
    { question: "Does Zep cite the page of a source document?", answer: `The Zep and Graphiti pages we read on ${MEMORY_DOCS_CHECKED_ON} say each fact traces back to its source episodes, and do not state a page number or bounding box. In TAVONEL, each evidence region names its source version, page and bounding box.` },
    { question: "Can I run Tavonel on my own infrastructure?", answer: "No. Tavonel is hosted, with no self-hosted, private-cloud or air-gapped installation. A compiled World can be exported as a signed package and verified without us." },
  ],
  related: [
    { label: "Mem0 vs Supermemory vs Zep", href: ANSWER_PATHS.memory },
    { label: "Tavonel vs Mem0", href: ANSWER_PATHS.tavonelVsMem0 },
    { label: "Result boards and run conditions", href: "/benchmarks#longmemeval-s" },
    { label: "What changed in a NIST control catalog revision", href: "/journal/revision" },
    { label: "How revisions are compared", href: "/changes" },
    { label: "All 13 misses from our LongMemEval-S run", href: "/journal/longmemeval-13-misses" },
  ],
  sources: [
    { label: "Zep: the Mem0 alternative (vendor comparison)", href: ZEP_VS_MEM0_POST },
    { label: "Mem0: Mem0 vs Zep (vendor comparison)", href: MEM0_VS_ZEP_POST },
    { label: "Zep: Graphiti, knowledge graphs for agents", href: GRAPHITI_BLOG },
    { label: "Zep: beyond static knowledge graphs", href: GRAPHITI_TEMPORAL },
    { label: "Zep: stop using RAG for agent memory", href: ZEP_AGENT_MEMORY },
    { label: "Graphiti: repository", href: GRAPHITI_README },
    { label: "Graphiti: adding episodes", href: GRAPHITI_EPISODES },
    { label: "Graphiti: MCP server", href: GRAPHITI_MCP },
    { label: "Caura: Zep alternatives (a competing vendor)", href: ZEP_SURVEY },
    { label: "LongMemEval paper", href: LONGMEMEVAL_PAPER },
  ],
  faqSchema: true,
};

/* Who writes each built-in link today. The names and their ends come from the schema the MCP tool returns; /docs/ontology-output states the engines. */
const LINK_WRITERS: Record<string, string> = {
  supported_by: "Live engine and fallback engine",
  mentions: "Live engine",
  contradicts: "Live engine, as a pair for a person to review",
  supplies: "Live engine, only from the publisher's own sentence",
  purchases_from: "Live engine, only from the publisher's own sentence",
  discusses_topic: "Fallback engine only",
  mentions_entity: "Fallback engine only",
};

export const AI_ONTOLOGY: AnswerPageContent = {
  path: ANSWER_PATHS.aiOntology,
  eyebrow: "Guide · AI ontology",
  title: "What is an AI ontology?",
  answer:
    "An AI ontology is an agreed list of the kinds of things in your documents and the ways they may connect, such as a claim that is supported by a piece of evidence. It gives an AI system named links to follow, instead of only passages that look similar to the question.",
  trail: [HOW_TO, { name: "What is an AI ontology", path: ANSWER_PATHS.aiOntology }],
  table: {
    title: "Vector RAG, knowledge graph and typed ontology compared",
    lead: "Retrieval-augmented generation (RAG) means fetching material for a model before it answers. The middle two columns describe categories, not products.",
    columns: ["Question", "Vector RAG", "LLM-built knowledge graph", "Typed ontology World (Tavonel C-1)"],
    rows: [
      ["What is stored", "Text chunks and their embeddings", "Things and links a model pulled out of text", "Records of fixed kinds with named links, compiled into a versioned World"],
      ["What a connection means", "Closeness to the question, not a stated link", "Often whatever label the model wrote; depends on the tool", "A named relation from a fixed list, carrying evidence ids"],
      ["Where an answer points", "A chunk; page and region only if the pipeline kept them", "A node or an edge; source links depend on the tool", "An evidence region with source version, page and bounding box"],
      ["Two sources disagree", "Both chunks may come back, unmarked", "Depends on the tool", "Some disagreements on a number or a yes or no are flagged for a person, not decided"],
      ["Nothing relevant is there", "Usually still returns the nearest chunks", "Depends on the tool", "Declines when nothing matched at all"],
      ["What it costs you", "The least setup", "A model pass to extract the graph", "A compile step, and a person approves a World before it is used"],
    ],
    notes: ["A particular vector or graph tool may do more than its column says. None of these rows is a measurement, and none says one approach answers more accurately."],
  },
  steps: {
    title: "How Tavonel's ontology layer works",
    items: [
      {
        title: "A compile writes typed records and links",
        text: `The built-in vocabulary has these kinds: ${BUILT_IN_WORLD_SCHEMA.classes.join(", ")}. It is a fixed list, not one invented per file. Each engine writes only some of the links, listed below.`,
      },
      {
        title: "An assistant can read the vocabulary and propose a change",
        text: "Four tools on the Workflow Control MCP, a separate connector, read the built-in vocabulary, check a list of changes, save it as a draft and read drafts back. Document, Claim, Evidence and supported_by cannot be changed, so claims stay traceable. That connector is limited to a small pilot group, and these tools sit behind their own switch, off by default.",
        code: { label: "Ontology tools on the Workflow Control MCP", body: WORKFLOW_ONTOLOGY_TOOLS.map((tool) => tool.name).join("\n") },
      },
      {
        title: "A draft changes nothing",
        text: "A saved draft waits for a person. No compile reads it, and no tool, route or screen approves or applies it today.",
      },
      {
        title: "Questions and label fixes go to a person",
        text: "On the Workflow connector, another separate connector, an assistant can record a question about a World's ontology for you to answer in the app, list earlier questions, or suggest correcting one label. A confirmed correction makes a new candidate; the Active World is untouched. These tools are served only where the operator has turned them on.",
        code: { label: "Related tools on the Workflow connector", body: "ask_ontology_question\nlist_ontology_questions\npropose_label_correction" },
      },
    ],
  },
  moreTables: [
    {
      title: "The built-in links, and what writes each one",
      lead: "A link in the vocabulary is not a promise that your documents will produce it.",
      columns: ["Link", "Connects", "Written by"],
      rows: BUILT_IN_WORLD_SCHEMA.relations.map((relation) => [relation.name, `${relation.from} to ${relation.to}`, LINK_WRITERS[relation.name]!]),
      notes: ["The live engine has no Topic kind. The public sample at /explore is built by the fallback engine."],
    },
  ],
  notShown: {
    title: "What we have not shown",
    items: [
      "That typed links make answers more accurate than vector retrieval. We have published no measurement of the ontology layer on its own.",
      "How often a link is wrong or missing. We publish no precision or recall figure for relations.",
      "That every conflict is found. The contradiction check is narrow: it does not understand jurisdiction, units or exception clauses.",
      "A custom schema in use. Drafts can be saved, but no compile reads one.",
      "A hand-authored OWL ontology. The Turtle and JSON-LD export is a projection of what was compiled.",
    ],
  },
  qa: [
    { question: "Knowledge graph vs ontology for LLMs: what is the difference?", answer: "The ontology is the rulebook: which kinds of things exist and which links are allowed between them. The knowledge graph is the content: the actual things and links found in your data. A graph can exist without a written ontology, but then its link names may drift from one document to the next." },
    { question: "What is ontology RAG?", answer: "It is retrieval-augmented generation where the material handed to the model is organised by an ontology, so retrieval can follow named links as well as text similarity. The term is used loosely, so ask any vendor which links are stored and what evidence each one carries." },
    { question: "Does an ontology replace vector search?", answer: "No. Similarity search still finds passages that word things differently. Typed links add a second route: from a claim to its evidence, or from a claim to the things it mentions." },
    { question: "Does an ontology stop a model from making things up?", answer: "No. It can show where a claim came from, so you can open the page and check it. The model can still read it wrongly." },
    { question: "What is a typed ontology over MCP?", answer: "The Model Context Protocol (MCP) lets an assistant call tools. A typed ontology over MCP means those tools expose named kinds and links, not only text search. Which Tavonel tools exist, and the switches they sit behind, are listed above." },
  ],
  related: [
    { label: "Use the ontology output", href: "/docs/ontology-output" },
    { label: "Connect over MCP", href: "/docs/mcp" },
    { label: "Citation-backed RAG", href: ANSWER_PATHS.rag },
    { label: "Multi-hop RAG accuracy", href: ANSWER_PATHS.multiHopRag },
  ],
  // Background reading on the public standards and research. None of them is about Tavonel.
  sources: [
    { label: "W3C: OWL 2 Web Ontology Language, Document Overview", href: "https://www.w3.org/TR/owl2-overview/" },
    { label: "W3C: RDF Concepts and Abstract Syntax", href: "https://www.w3.org/TR/rdf11-concepts/" },
    { label: "Schema.org: Data model", href: "https://schema.org/docs/datamodel.html" },
    { label: "Sharma, Kumar and Li: OG-RAG, ontology-grounded retrieval-augmented generation (EMNLP 2025)", href: "https://aclanthology.org/2025.emnlp-main.1674/" },
  ],
  faqSchema: true,
};

/** When the Supermemory pages were read. Apart from the date above, which covers other pages. */
export const SUPERMEMORY_DOCS_CHECKED_ON = "2026-12-27";

const SM_DOCS_INDEX = "https://supermemory.ai/docs/llms.txt";
const SM_CONTENT = "https://supermemory.ai/docs/concepts/content-types.md";
const SM_GRAPH = "https://supermemory.ai/docs/concepts/graph-memory.md";
const SM_SECURITY = "https://supermemory.ai/docs/overview/security.md";
const SM_PRICING = "https://supermemory.ai/pricing";
const SM_REPOSITORY = "https://github.com/supermemoryai/supermemory";

export const TAVONEL_VS_SUPERMEMORY: AnswerPageContent = {
  path: ANSWER_PATHS.tavonelVsSupermemory,
  eyebrow: "Compare · Supermemory",
  title: "Tavonel vs Supermemory: document evidence or agent memory",
  answer: `Supermemory is a memory API for AI agents. Tavonel compiles documents into a versioned World whose records cite a page and region. On LongMemEval-S, Supermemory publishes ${percent(supermemory.score)} and our research run, not the shipped product, scored ${percent(ourScore(memoryOwn))}; the setups differ, so this is not a ranking.`,
  trail: [COMPARE, { name: "Tavonel vs Supermemory", path: ANSWER_PATHS.tavonelVsSupermemory }],
  table: {
    title: "LongMemEval-S figures, with their conditions",
    lead: `Supermemory's figure as read on ${CHECKED_ON}, then our run.`,
    columns: FIGURE_COLUMNS,
    rows: [publishedCells(supermemory), ownCells(memoryOwn)],
    notes: ["Each figure is that system's own run under its own reader and retrieval setting. Not a ranking.", longmemeval.note, longmemeval.attribution!],
  },
  moreTables: [
    {
      title: "Side by side",
      lead: `Supermemory pages as read on ${SUPERMEMORY_DOCS_CHECKED_ON}. "Not stated" means the pages we read do not say.`,
      columns: ["Question", "Supermemory", "TAVONEL (C-1)"],
      rows: [
        ["Made for", "Memory, search and user profiles for AI apps and agents.", "Compiled records with evidence, read by agents and applications."],
        ["Input", "Text, conversations, URLs, PDFs, Office and Google Workspace files, code, images, audio, video, JSON and CSV, with 50 MB stated per text, file or URL.", `Files from uploads or source connections. ${PER_FILE_LIMIT_SENTENCE}`],
        ["What is stored", "Your documents, plus memories extracted from them, a graph linking them and user profiles.", "Entities, claims and relations bound to evidence regions."],
        ["Where an answer points", "A memory can return its source document, and a document its chunks. A page number or bounding box is not stated.", "Source version, page and bounding box of each evidence region."],
        ["When something changes", "A new fact replaces the old one for search and history can remain. Temporary facts expire.", "A new source version goes into a candidate World, compared with the active one."],
        ["Approval before an AI reads it", "Not stated. A review queue for low-confidence inferred memories is listed for older API routes.", "A person approves a candidate before it becomes active."],
        ["Access", "REST API, TypeScript and Python SDKs, a hosted MCP server that can save, forget and recall, and plugins for Claude Code, Cursor, Codex and others.", `HTTP API and read-only MCP with ${MCP_TOOLS.length} tools in the local server.`],
        ["Price", "A free plan, then monthly plans at $19, $100 and $399, and custom enterprise pricing, with usage metered in credits. Verify on vendor site.", `${TRIAL_ALLOWANCE.days}-day evaluation with no card; ${BILLING_OFFERS.personal.label} is $${BILLING_OFFERS.personal.priceUsd} per month. Details on /pricing.`],
      ],
      notes: [
        "A blank in another product's documentation is not proof the product cannot do it. Features, limits and prices change: verify on the vendor site.",
        "The two price lines buy different units, so they do not compare cost per page or per query.",
        AVAILABILITY,
      ],
    },
    {
      title: "Where Supermemory wins",
      columns: ["Area", "What its pages state"],
      rows: [
        ["Conversation memory", "It learns from conversations and keeps a profile per user. Tavonel compiles files and does not record chat turns."],
        ["Kinds of input", "Audio, video and web pages are listed beside documents and images."],
        ["Keeping memory current", "Updates, contradictions and expiry are handled without a review step."],
        ["Agent integrations", "Plugins for several coding agents, and MCP tools that can write memory. Our MCP tools only read."],
        ["Running it yourself", "A free local binary for up to 10,000 stored documents, not open source; own-cloud deployment on Scale and Enterprise. Tavonel is hosted only."],
        ["Compliance paperwork", "Its security page lists third-party audit and health-data terms that we do not offer. Read it and verify on vendor site."],
      ],
      notes: [],
    },
    {
      title: "Where Tavonel wins",
      lead: "Differences in what each product documents, not a measured result.",
      columns: ["Area", "What you get with TAVONEL"],
      rows: [
        ["Opening the source", "Each evidence region names its source version, page and bounding box, so a reader can open that spot and check."],
        ["Approval", "A revised document does not answer until a person activates the candidate World."],
        ["Comparing revisions", "A candidate is compared with the active World, and earlier versions are kept."],
        ["Read-only access for agents", "No MCP tool or API key can activate a World."],
        ["Taking it with you", "A compiled World exports as a signed package that can be verified without us."],
      ],
      notes: [sourceIsNotProof],
    },
    {
      title: "What we have not shown",
      columns: ["Not shown", "What that means for you"],
      rows: [
        ["A held-out score", "Our reranker and session count were chosen on the same questions we report."],
        ["A head-to-head run", "We did not run Supermemory, so nothing here shows which answers your questions better."],
        ["A complete receipt", `A complete run receipt is not published for our ${memoryOwn.passed} of ${memoryOwn.total}.`],
        ["The shipped product", "Our figure comes from a research harness, not from the product you would sign up for."],
        ["Speed and token use", "Supermemory publishes latency and token figures for its run. We publish none to set beside them."],
        ["Citation-region accuracy", "We publish no score for how well a box matches the passage."],
      ],
      notes: [],
    },
  ],
  qa: [
    { question: "Is Tavonel a Supermemory alternative?", answer: "For knowledge that lives in documents and must open to a page, it can be. For memory of what users say in conversation, Supermemory is built for that and Tavonel is not." },
    { question: `Is ${percent(ourScore(memoryOwn))} better than Supermemory's ${percent(supermemory.score)}?`, answer: "These figures cannot say. Both used the gpt-4o judge, but the readers, retrieval settings and tuning differ. Supermemory states its prompts were tuned on 31 of the questions; our reranker and session count were also chosen on the questions we report." },
    { question: "Does Supermemory cite the PDF page an answer came from?", answer: `The pages we read on ${SUPERMEMORY_DOCS_CHECKED_ON} say a memory can return its source document and a document its chunks. They do not state a page number or bounding box, which is not proof it cannot be done. Verify on vendor site.` },
    { question: "Can I self-host either one?", answer: "Supermemory states a free local binary for up to 10,000 stored documents and own-cloud options on higher tiers. Tavonel is hosted, with no self-hosted, private-cloud or air-gapped installation." },
    { question: "Can I use both?", answer: "Yes. An agent can keep conversation memory in Supermemory and read an approved document World from Tavonel over MCP. We have not built or tested a combined setup." },
    { question: "What should I do before choosing?", answer: "Run your own questions over your own data with the same reader and judge for both, and open the sources behind the answers." },
  ],
  related: [
    { label: "Mem0 vs Supermemory vs Zep", href: ANSWER_PATHS.memory },
    { label: "All published figures and limits", href: "/compare" },
    { label: "Result boards and run conditions", href: "/benchmarks" },
    { label: "Supported formats and limits", href: "/sources" },
  ],
  sources: [
    { label: "Supermemory: documentation index", href: SM_DOCS_INDEX },
    { label: "Supermemory: content types and limits", href: SM_CONTENT },
    { label: "Supermemory: graph memory", href: SM_GRAPH },
    { label: "Supermemory: security and compliance", href: SM_SECURITY },
    { label: "Supermemory: pricing", href: SM_PRICING },
    { label: "Supermemory: repository", href: SM_REPOSITORY },
  ],
  faqSchema: true,
};

export const ANSWER_PAGES: readonly AnswerPageContent[] = [CLAUDE_CITATIONS, MEMORY_COMPARISON, CITATION_RAG, PARSER_COMPARISON, BUILT_IN_UPLOADS, NOTEBOOKLM_COMPARISON, TEN_K_TABLES, MULTIHOP_ACCURACY, TAVONEL_VS_MEM0, TAVONEL_VS_ZEP, AI_ONTOLOGY, TAVONEL_VS_SUPERMEMORY];
