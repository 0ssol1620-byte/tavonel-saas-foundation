import { expandedTokens, tokens } from "./lexical-tokens";

/*
  Source 1 (Postgres FTS, `ts_rank_cd` over an OR query) shaping, opt-in via `sota.sourceOne`
  (sota-wiring.ts). Two independent, question-phrase-gated general rules from the offline
  LongMemEval-S replay (s55_local_lme_combo_bench, N1 and N6). Nothing here knows a benchmark,
  a question id or a corpus; both rules are deterministic functions of the question text and, for the
  role rule, of the "user:" / "assistant:" line labels a conversation unit already carries.

  frameStrip  Drops temporal/quantity FRAME PHRASES ("how many days", "3 weeks ago", "in the past two
              months") from the Source 1 query. Phrases only: a bare "days" or "ago" elsewhere is a
              content word and stays. Those words occur in nearly every conversation unit, and with no
              IDF in `ts_rank_cd` they dilute the rank. English-only on purpose: no Korean rule was
              measured, so none is shipped.

  roleAware   Source 1 matches a unit's whole text, so a long assistant answer that repeats the
              question's words can outrank the short user turn that actually states the fact. Unless the
              question asks what the ASSISTANT said ("you recommended...", "remind me what you...",
              "our previous conversation"), the Source 1 list is re-ordered so units whose USER turns
              cover more of the query terms come first. Re-order only: the candidate set the database
              returned is unchanged (no migration, no second query), and a unit with no role labels is
              scored on its whole text, so a corpus of plain documents is left exactly as it was.
*/

/** Per-switch resolution of `sota.sourceOne`. */
export type SourceOneConfig = {
  /** Re-order Source 1 by user-turn term coverage unless the question asks about the assistant's turns. Default off. */
  roleAware?: boolean;
  /** Strip temporal/quantity frame phrases from the Source 1 query. Default off. */
  frameStrip?: boolean;
};

export type ResolvedSourceOneConfig = Required<SourceOneConfig>;

const FRAME_PHRASES: readonly RegExp[] = [
  /\bhow (?:many|much|long|often)(?: (?:days?|weeks?|months?|years?|hours?|times?))?\b/gi,
  /\b(?:in|over|during|within|for) the (?:past|last|previous) (?:\w+ )?(?:days?|weeks?|months?|years?)\b/gi,
  /\b(?:\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|few|couple(?: of)?|several) (?:days?|weeks?|months?|years?) (?:ago|earlier|later|before|after|apart)\b/gi,
  /\b(?:days?|weeks?|months?|years?) (?:ago|passed|between|apart|since)\b/gi,
];

/**
 * The question with its temporal/quantity frame phrases removed, whitespace collapsed. Returns the input
 * string itself (===) when no phrase matched, so a caller can tell "nothing to strip" from "stripped".
 */
export function stripTemporalQuantityFrames(question: string): string {
  const normalized = question.normalize("NFKC");
  let stripped = normalized;
  for (const phrase of FRAME_PHRASES) stripped = stripped.replace(phrase, " ");
  if (stripped === normalized) return question;
  return stripped.replace(/\s+/g, " ").trim();
}

/**
 * Source 1 query tokens for `question`: the baseline `expandedTokens` of the frame-stripped text. A question that
 * is nothing but frame phrases would leave no token to search with, so it falls back to the unstripped question.
 */
export function frameStrippedQueryTokens(question: string): string[] {
  const stripped = stripTemporalQuantityFrames(question);
  if (stripped === question) return expandedTokens(question);
  const strippedTokens = expandedTokens(stripped);
  return strippedTokens.length > 0 ? strippedTokens : expandedTokens(question);
}

// "you said", "your previous answer", "did you recommend", "remind me what you ...", "our last conversation".
const ASSISTANT_CUE = /\b(you (?:said|told|mentioned|recommended|suggested|provided|gave|wrote|explained|listed|named|described|shared|suggest|recommend|previously|earlier)|your (?:previous|last|earlier|prior) (?:response|answer|message|reply|suggestion|recommendation)|(?:did|do|can|could|would) you (?:remind|recall|tell|recommend|suggest|mention|remember)|remind me what you|our (?:previous|last|earlier|prior) (?:conversation|chat|discussion))\b/i;

/** True when the question asks what the assistant said, recommended or listed (so the user-turn rule must not apply). */
export function asksAboutAssistantTurns(question: string): boolean {
  return ASSISTANT_CUE.test(question);
}

const ROLE_LINE = /^(user|assistant):[ \t]?/i;

export type RoleSplitText = {
  /** True when at least one "user:" / "assistant:" line label was found. */
  labelled: boolean;
  /** Text of the user turns only (continuation lines included); "" when none. */
  user: string;
};

/**
 * Splits a conversation unit into its user turns. A line starting `user:` / `assistant:` opens a turn; any other
 * line continues the open turn (conversation-turns.ts shape). Text before the first label (a "Session date:"
 * header) belongs to no turn. A unit without a single label is `labelled: false` and carries no user text.
 */
export function splitRoleTurns(text: string): RoleSplitText {
  const user: string[] = [];
  let labelled = false;
  let open: "user" | "assistant" | null = null;
  for (const line of text.split(/\r?\n/)) {
    const label = ROLE_LINE.exec(line);
    if (label) {
      labelled = true;
      open = label[1].toLowerCase() === "user" ? "user" : "assistant";
      if (open === "user") user.push(line.slice(label[0].length));
    } else if (open === "user") {
      user.push(line);
    }
  }
  return { labelled, user: user.join("\n") };
}

type Coverage = { distinct: number; occurrences: number };

function coverage(terms: ReadonlySet<string>, unitText: string): Coverage {
  // `distinct` mirrors what the index can see: search_tokens is expandedTokens() (a de-duplicated set), so a
  // unit's ts_rank_cd cannot reward a repeated word. Raw occurrences only break ties between equal coverage.
  const present = new Set(expandedTokens(unitText));
  let distinct = 0;
  for (const term of terms) if (present.has(term)) distinct += 1;
  let occurrences = 0;
  for (const token of tokens(unitText)) if (terms.has(token)) occurrences += 1;
  return { distinct, occurrences };
}

export type RoleAwareUnit = { id: string; text: string };

/**
 * Source 1 ids re-ordered by user-turn query-term coverage (distinct terms, then occurrences, then the original
 * Source 1 position). Returns `ids` unchanged when the question asks about the assistant's turns, when no unit
 * carries role labels, or when no unit has any user-turn coverage. Ids missing from `units` keep their slot;
 * only the units present are permuted among the slots they already held. A unit with no role labels competes on
 * the coverage of its whole text. Pure and total: never throws on odd text.
 */
export function roleAwareReorder(
  question: string,
  queryTokens: readonly string[],
  ids: readonly string[],
  units: readonly RoleAwareUnit[],
): string[] {
  const original = [...ids];
  if (original.length < 2 || asksAboutAssistantTurns(question)) return original;
  const terms = new Set(queryTokens);
  if (terms.size === 0) return original;
  const textOf = new Map(units.map((unit) => [unit.id, unit.text]));
  const scored: Array<{ id: string; slot: number; coverage: Coverage }> = [];
  let anyLabelled = false;
  original.forEach((id, slot) => {
    const text = textOf.get(id);
    if (text === undefined) return;
    const split = splitRoleTurns(text);
    anyLabelled ||= split.labelled;
    scored.push({ id, slot, coverage: coverage(terms, split.labelled ? split.user : text) });
  });
  if (!anyLabelled || scored.length < 2) return original;
  if (scored.every((entry) => entry.coverage.distinct === 0)) return original;
  const ordered = [...scored].sort((a, b) =>
    b.coverage.distinct - a.coverage.distinct
    || b.coverage.occurrences - a.coverage.occurrences
    || a.slot - b.slot);
  const slots = scored.map((entry) => entry.slot);
  const result = [...original];
  ordered.forEach((entry, index) => { result[slots[index]] = entry.id; });
  return result;
}
