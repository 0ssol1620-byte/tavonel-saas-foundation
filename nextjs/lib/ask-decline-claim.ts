/**
 * What Ask does when it cannot answer, spelled once for /pricing and /compare.
 * A region stops matching on two paths: retrieval finds none that can be cited, or the lexical floor in
 * ask-relevance-gate.ts refuses it. Neither judges meaning, so this never claims that Ask does.
 */
export const ASK_DECLINE_CLAIM =
  "Ask declines when no source region matches the question. Otherwise it cites the matched regions and does not judge whether they answer it.";
