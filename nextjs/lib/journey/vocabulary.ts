/*
  The journey vocabulary: the nine words a customer sees for the pipeline, and the stage names
  that were retired in their favour (WO-EXP-A0; R:WO-EXPERIENCE/VOCABULARY.md sections 1 and 3).

  A plain module with no imports, safe on a server and in a client bundle. Labels are
  literal: the Korean is a literal translation of the English word, not a second claim
  (the rule `lib/pipeline-vocabulary.ts` already states for the older four-beat strip).
*/

export const JOURNEY_WORD_IDS = ["add", "sort", "route", "read", "organize", "review", "activate", "use", "share"] as const;
export type JourneyWordId = (typeof JOURNEY_WORD_IDS)[number];

export const JOURNEY_WORDS: Readonly<Record<JourneyWordId, { en: string; ko: string }>> = {
  add: { en: "Add", ko: "추가" },
  sort: { en: "Sort", ko: "분류" },
  route: { en: "Route", ko: "경로" },
  read: { en: "Read", ko: "읽기" },
  organize: { en: "Organize", ko: "정리" },
  review: { en: "Review", ko: "검토" },
  activate: { en: "Activate", ko: "활성화" },
  use: { en: "Use", ko: "사용" },
  /* Optional and flag-gated: absent from a rail whose flag is off, never a disabled promise. */
  share: { en: "Share", ko: "공유" },
};

/*
  Nouns that are not renamed (VOCABULARY.md 1.2). `compile` names the job and is not a scene.
  "Ready for AI" is not a stage name: it labels an activated World and nothing else.
*/
export const PINNED_NOUNS = ["World", "candidate", "active", "evidence", "compile"] as const;
export const READY_FOR_AI_LABEL = "Ready for AI";
export const HELD_LABEL = "On hold for review";

/*
  Stage lists that used to tell the pipeline differently. Each is a *list* signature: a file is
  drifting when several of a list's phrases sit together as string literals, which is how a stage
  list is written. A single word ("Connect", "Update") is far too common to be evidence by itself,
  so a list needs `min` distinct phrases within the scan window to count.

  `row` is the row of R:WO-EXPERIENCE/VOCABULARY.md section 3. Read and Organize are canonical
  scene words, so lists that contain them still need a retired phrase to match.
*/
export type RetiredStageList = {
  id: string; row: number; min: number; phrases: readonly string[];
  /** Lines the phrases may be spread over (default 16). */
  window?: number;
  /** The phrases are object keys (`drop: 0`), not string literals. */
  bare?: true;
};

export const RETIRED_STAGE_LISTS: readonly RetiredStageList[] = [
  { id: "chapter-strip", row: 1, min: 2, phrases: ["Source", "Ready for AI", "원본", "AI 준비 완료"] },
  { id: "pipeline-board", row: 2, min: 3, phrases: ["UPLOAD", "PREPARE", "READ", "COMPILE"] },
  { id: "landing-films", row: 3, min: 3, phrases: ["Files", "Updates", "Use with AI"] },
  { id: "extract-link-update-use", row: 4, min: 3, phrases: ["Extract", "Link", "Update", "Use", "추출", "연결", "업데이트", "사용"] },
  { id: "four-tab-walkthrough", row: 5, min: 3, window: 48, phrases: ["Connect", "Compile", "Keep current", "Use with AI"] },
  { id: "record-kinds", row: 6, min: 4, phrases: ["Source", "Entity", "Concept", "Claim", "Change"] },
  { id: "film-frames", row: 7, min: 4, phrases: ["Source files", "Compile", "Evidence", "A World", "Change", "A cited answer"] },
  { id: "lifecycle-nouns", row: 10, min: 4, phrases: ["Source", "Candidate", "Active", "Evidence"] },
  { id: "film-acts", row: 11, min: 4, bare: true, phrases: ["drop", "classify", "ocr", "markdown", "directory", "world", "change"] },
  { id: "how-it-works-steps", row: 8, min: 3, phrases: ["Bring your sources", "Read the document", "Bind the evidence", "Review a World", "Connect your AI", "Compile the next version"] },
  { id: "compiler-four-stages", row: 9, min: 3, phrases: ["Sanitize", "Read", "Compile", "Check"] },
  { id: "workspace-nine-stops", row: 12, min: 3, phrases: ["Choose a purpose", "Add sources", "Check and start", "Processing", "Organizing", "First World", "Connect to AI", "Ongoing changes", "Control and exit"] },
  { id: "source-stage-labels", row: 14, min: 3, phrases: ["Waiting to be converted", "Handed to the reader", "Reading", "Read", "Needs your decision"] },
  { id: "compile-stage-titles", row: 15, min: 3, window: 40, phrases: ["Preparing sources", "Reading sources", "Organizing knowledge", "Waiting to compile", "Knowledge is active"] },
  { id: "first-use-checklist", row: 13, min: 3, phrases: ["Add a source", "Compile a candidate", "Review", "Activate World", "Ask a grounded question", "Connect to AI"] },
];

/*
  Phrases no scene's label, intent or state sentence may contain (case-insensitive substring).
  Only phrases specific enough to be stage names: "connect" and "current" appear in the intent of
  Use ("connect your AI, keep it current") and are legitimate English there.
*/
export const RETIRED_STAGE_PHRASES: readonly string[] = [
  "Keep current", "Choose a purpose", "Add sources", "Check and start", "First World", "Connect to AI",
  "Ongoing changes", "Control and exit", "Bring your sources", "Read the document", "Bind the evidence",
  "Review a World", "Compile the next version", "Add a source", "Compile a candidate", "Activate World",
  "Ask a grounded question", "Source files", "A cited answer", "Sanitize",
];

/* Single words that were stage names: no scene label may equal one (exact, case-insensitive). */
export const RETIRED_STAGE_LABELS: readonly string[] = [
  "Source", "Connect", "Compile", "Extract", "Link", "Update", "Check", "Processing", "Organizing",
  "Upload", "Prepare", "Files", "Updates", "Evidence", "Change", "Scan", "Classify", "Quote", "Approve", "Transfer",
];

/* The retired list as one flat set: every phrase and label that is no longer a journey stage name. */
export const RETIRED_WORDS: readonly string[] = [...new Set([...RETIRED_STAGE_PHRASES, ...RETIRED_STAGE_LABELS])];

/* Words that must never appear in the copy of a held or partial state (CLAUDE.md: never show review_required or partial as ready/active). */
export const FORBIDDEN_FOR_HELD_OR_PARTIAL = /\b(ready|active|complete|completed|finished|success|successful)\b/i;
