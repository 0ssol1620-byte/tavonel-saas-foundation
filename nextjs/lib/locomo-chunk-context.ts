/*
  Pure helpers to recover LoCoMo chunk provenance lost at OCR region boundaries.

  Indexed LoCoMo chunks are OCR regions, so a turn or session heading can land in a different
  chunk from the text it governs. Two R4 failure shapes follow:

    - locomo_c04_q015 ("Who is Anthony?"): the only evidence is D4:8 John's turn ("...I've got a
      funny story. Anthony and I went to this charity thing..."). The OCR region split the turn
      mid-sentence: the selected chunk opens with "story. Anthony and I went..." and carries no
      speaker label, while the next turn in the chunk is "D4:9 Tim: ...". Without the speaker,
      the reader cannot attribute "Anthony and I" to John and abstains (R4) or answers "the
      speaker" (R3, judged INCORRECT against gold "likely John's friend, colleague or family").
      recoverLeadingTurnSpeaker finds the speaker of the turn immediately before the chunk's
      first turn label (D4:8 -> John) from the document's other section chunks.

    - locomo_c07_q000: a selected chunk carrying D3:1 (the later "robotics project") has no
      session heading of its own, so its date is invisible next to D1:2's January 2023 session
      heading. recoverSessionHeading finds the Session N heading for the chunk's single session
      number from the document's other section chunks.

  Both fail closed: no turn labels, multiple sessions, a turn number of 1, a missing heading,
  or an ambiguous speaker all return null and the packet text is left unchanged. The caller
  applies the recovered context to packet text only (ranking and stored unit text untouched).
*/

import { extractSessionReferences } from "./relative-date";

export type LocomoTurnLabel = {
  turnId: string;
  sessionNumber: number;
  turnNumber: number;
  speaker: string;
  index: number;
};

const TURN_LABEL = /\bD(\d+):(\d+)[ \t]+([A-Z][\p{L}.'’-]*(?:[ \t]+[A-Z][\p{L}.'’-]*){0,2})[ \t]*:/gu;
const TURN_LABEL_LINE = /^D\d+:\d+[ \t]+[A-Z][\p{L}.'’-]*(?:[ \t]+[A-Z][\p{L}.'’-]*){0,2}[ \t]*:/u;
const HEADING_LINE = /^(?:#{1,6}[ \t]+\S|Session[ \t]+\d+[ \t]*[-–—])/u;

/** Every LoCoMo turn label (`D4:9 Tim:`) in `text`, in text order. */
export function locomoTurnLabels(text: string): LocomoTurnLabel[] {
  const labels: LocomoTurnLabel[] = [];
  for (const match of text.matchAll(TURN_LABEL)) {
    const sessionNumber = Number(match[1]);
    const turnNumber = Number(match[2]);
    labels.push({
      turnId: `D${sessionNumber}:${turnNumber}`,
      sessionNumber,
      turnNumber,
      speaker: match[3]!.replace(/[ \t]+/gu, " ").trim(),
      index: match.index ?? 0,
    });
  }
  return labels;
}

/** Distinct session numbers named by turn labels in `text`, ascending. */
export function locomoSessionNumbersFromTurnLabels(text: string): number[] {
  return [...new Set(locomoTurnLabels(text).map((label) => label.sessionNumber))].sort((left, right) => left - right);
}

/**
 * True when the chunk opens with a LoCoMo turn label (`D1:1 Deborah: ...`), allowing leading
 * markdown headings or a `Session N — ...` heading line above it. A chunk that opens mid-turn
 * ("story. Anthony and I went...") returns false.
 */
export function startsWithLocomoTurnLabel(text: string): boolean {
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (HEADING_LINE.test(trimmed)) continue;
    return TURN_LABEL_LINE.test(trimmed);
  }
  return false;
}

export type RecoveredTurnSpeaker = { turnId: string; speaker: string };

/**
 * When `text` opens mid-turn, the leading fragment belongs to the turn immediately before the
 * chunk's first turn label (D4:9 Tim -> the fragment is D4:8). Recover that turn's speaker from
 * `chunks`. Returns null when the chunk already starts with a turn label, carries no label, the
 * first label is turn 1 (no inferable predecessor), or the predecessor's speaker is absent or
 * ambiguous.
 */
export function recoverLeadingTurnSpeaker(
  text: string,
  chunks: readonly { text: string }[],
): RecoveredTurnSpeaker | null {
  if (startsWithLocomoTurnLabel(text)) return null;
  const first = locomoTurnLabels(text)[0];
  if (!first || first.turnNumber <= 1) return null;
  const target = `D${first.sessionNumber}:${first.turnNumber - 1}`;
  const speakers = new Set<string>();
  for (const chunk of chunks) {
    for (const label of locomoTurnLabels(chunk.text)) {
      if (label.turnId === target) speakers.add(label.speaker);
    }
  }
  if (speakers.size !== 1) return null;
  return { turnId: target, speaker: [...speakers][0]! };
}

export type RecoveredSessionHeading = { sessionNumber: number; referenceDate: string };

/**
 * For a chunk whose turn labels all belong to one session N and which carries no Session N
 * heading of its own, find the Session N heading (with its parsed ISO date) in `chunks`.
 * Session numbers are unique per transcript, so the matching heading governs by what it says,
 * not by layout order. Fails closed on zero or multiple sessions, or when no heading matches.
 */
export function recoverSessionHeading(
  text: string,
  chunks: readonly { text: string }[],
): RecoveredSessionHeading | null {
  const sessions = locomoSessionNumbersFromTurnLabels(text);
  if (sessions.length !== 1) return null;
  const sessionNumber = sessions[0]!;
  if (extractSessionReferences(text).some((reference) => reference.sessionNumber === sessionNumber)) return null;
  for (const chunk of chunks) {
    const reference = extractSessionReferences(chunk.text).find((entry) => entry.sessionNumber === sessionNumber);
    if (reference) return { sessionNumber, referenceDate: reference.referenceDate };
  }
  return null;
}
