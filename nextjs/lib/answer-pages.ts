/**
 * The four answer pages: a how-to, two comparisons and a solution, as plain data.
 *
 * No score is typed here. Every benchmark figure, its condition and its source are read from
 * `lib/compare-benchmarks.ts`; product behaviour is quoted from the modules that already state it
 * (/compare's copy, the guide's snippets, the MCP tool list). A system with no figure in those
 * records is shown as having none. `lib/answer-pages.test.ts` holds both rules.
 */
import { LIMITS, TABLE } from "@/components/v34/routes/compare/compare-content";
import { ANSWER_PATHS } from "./answer-paths";
import { BENCHMARKS, CHECKED_ON, ourScore, PARSER_PRICES, type Benchmark, type OurRow, type PublishedRow } from "./compare-benchmarks";
import { QUICKSTART_FLOW, QUICKSTART_LOCAL, QUICKSTART_PROMPTS } from "./guide-content";
import { MCP_TOOLS } from "./mcp-tools";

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

export const ANSWER_PAGES: readonly AnswerPageContent[] = [CLAUDE_CITATIONS, MEMORY_COMPARISON, CITATION_RAG, PARSER_COMPARISON];
