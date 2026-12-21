import type { RetrievalUnit } from "./retrieval-units";

// R1 of the real-dense design (s55_real_dense_lme_design_done.md section 3.1): the text a
// *companion* embedding profile embeds instead of the unit's full text.
//
// Why a projection exists at all: the offline LongMemEval-S replay found that dense retrieval over
// the FULL unit text (user + assistant turns) is a zero-gain variant, while dense retrieval over the
// user's own turns only is the gain. The production dense channel embeds `unit.text` whole, so it is
// the zero-gain variant. A projection lets a second profile (`bge-m3-cloudflare-v1-user`) store a
// second vector per unit, in the SAME embedding space, without touching the primary index.
//
// Pure: no I/O, no clock, no model. Deterministic for a given unit.

/** Names the text a profile's embeddings were computed from. Absent on a profile means "full". */
export const RETRIEVAL_TEXT_PROJECTIONS = ["full", "user_turns"] as const;
export type RetrievalTextProjection = (typeof RETRIEVAL_TEXT_PROJECTIONS)[number];

export function isRetrievalTextProjection(value: unknown): value is RetrievalTextProjection {
  return typeof value === "string" && (RETRIEVAL_TEXT_PROJECTIONS as readonly string[]).includes(value);
}

// The longmemeval line contract of conversation-turns.ts (LME_TURN): one turn per `user:` /
// `assistant:` line, any other line continues the previous turn. Case-insensitive on purpose, to
// accept exactly what that parser accepts.
const ROLE_LINE = /^(user|assistant):[ \t]?(.*)$/i;

// A conversation unit may open with a short header the compiler or a session carries before the
// first turn (e.g. "Session date: 2023/05/20"). It is neither user nor assistant text, so it is
// excluded from the projection -- but only up to a small bound, so a prose document that merely
// quotes a "User: ..." line much further down is not mistaken for a transcript.
const MAX_PREAMBLE_LINES = 2;
const MAX_PREAMBLE_CHARS = 200;

/**
 * The user's own turns of a conversational section unit, joined by a blank line with the `user:`
 * prefix removed; or `null` when the unit has no user-turn projection.
 *
 * `null` means "do not embed this unit in the companion profile" (no row is written), so a corpus
 * of plain documents produces no companion rows at all and the channel is simply absent for it.
 * It is returned when:
 *   - the unit is not a `section` unit (claim / entity / table units carry text derived from
 *     assistant statements as often as from the user's, so they are not part of the projection);
 *   - the text is not shaped like a transcript (no role-labelled line, or more than a short header
 *     before the first one);
 *   - the text has no user turn, or the user turns are all empty.
 *
 * Only the `user` / `assistant` role labels are understood. LoCoMo turns carry named speakers
 * ("D1:2 Caroline: ..."), so there is no user side to project and such units yield `null`.
 */
export function projectUserTurns(unit: Pick<RetrievalUnit, "unitType" | "text">): string | null {
  if (unit.unitType !== "section") return null;
  if (typeof unit.text !== "string" || unit.text.length === 0) return null;

  const preamble: string[] = [];
  const userTurns: string[] = [];
  let currentRole: "user" | "assistant" | null = null;
  let sawRole = false;

  for (const line of unit.text.split(/\r?\n/)) {
    const match = ROLE_LINE.exec(line);
    if (match) {
      sawRole = true;
      currentRole = match[1].toLowerCase() === "user" ? "user" : "assistant";
      if (currentRole === "user") userTurns.push(match[2].trim());
      continue;
    }
    if (!sawRole) {
      if (line.trim() !== "") preamble.push(line.trim());
      continue;
    }
    // A continuation line belongs to whichever turn is open.
    if (currentRole === "user" && line.trim() !== "") {
      userTurns[userTurns.length - 1] = `${userTurns[userTurns.length - 1]}\n${line.trim()}`;
    }
  }

  if (!sawRole) return null;
  if (preamble.length > MAX_PREAMBLE_LINES || preamble.join("").length > MAX_PREAMBLE_CHARS) return null;

  const nonEmpty = userTurns.map((turn) => turn.trim()).filter((turn) => turn.length > 0);
  if (nonEmpty.length === 0) return null;
  return nonEmpty.join("\n\n");
}

/**
 * The text a profile embeds for `unit`, or `null` to skip the unit. `full` (and an absent
 * projection) is the identity, so the primary profile's behaviour is byte-for-byte what it was.
 */
export function projectUnitText(
  unit: Pick<RetrievalUnit, "unitType" | "text">,
  projection: RetrievalTextProjection | undefined,
): string | null {
  return projection === "user_turns" ? projectUserTurns(unit) : unit.text;
}
