/** Where the answer pages (s56) live. Apart from their words, so the sitemap and /compare need no more than this. */
export const ANSWER_PATHS = {
  claudeCitations: "/guide/verify-pdf-citations-in-claude",
  memory: "/compare/mem0-vs-supermemory-vs-zep",
  rag: "/solutions/citation-backed-rag",
  parsers: "/compare/reducto-vs-llamaparse-vs-tavonel",
  builtInUploads: "/compare/tavonel-vs-claude-projects-openai-file-search",
  notebooklm: "/compare/tavonel-vs-notebooklm",
  tenKTables: "/guide/why-rag-fails-on-10-k-tables",
  multiHopRag: "/guide/multi-hop-rag-accuracy",
  tavonelVsMem0: "/compare/tavonel-vs-mem0",
  tavonelVsZep: "/compare/tavonel-vs-zep",
  aiOntology: "/guide/what-is-an-ai-ontology",
  tavonelVsSupermemory: "/compare/tavonel-vs-supermemory",
} as const;
