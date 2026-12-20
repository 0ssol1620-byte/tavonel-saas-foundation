import { bm25Tokens } from "./lexical-tokens";

// Only a final metric fallback instruction, never a condition inside the question.
const fallback = /(?:[?!.]\s+|;\s*)if\s+[a-z-]+(?:\s+[a-z-]+){0,7}\s+is\s+not\s+(?:a\s+)?(?:useful|meaningful)\b[^.!?;]*?\b(?:state\s+that(?:\s+and\s+explain\s+why)?|explain\s+why)[.?]\s*$/i;

export function stripMetricFallback(question: string): string {
  const match = fallback.exec(question);
  if (!match) return question;
  const end = match.index + (question[match.index] === ";" ? 0 : 1);
  const core = question.slice(0, end).trimEnd();
  return core.includes("?") && bm25Tokens(core).length >= 4 ? core : question;
}
