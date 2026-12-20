// B1 of the SOTA1 memory-benchmark design (nextjs/docs/research/SOTA1_MEMORY_DESIGN_2026-12-13.md):
// the parser half of turn/session provenance (decision 5, 2026-12-13: session dates are unit
// provenance, not text injected into the benchmark corpus). Turns a conversation transcript into
// { sessionId, sessionDate, turnId, speaker, text, ordinal } rows. Pure: no I/O, no clock, no model.
// NOT wired: no DB column, no unit metadata and no compile hook exists yet (B2); nothing imports this.
//
// The caller always names the format -- the parser never sniffs it:
//
//   { format: "locomo", text }
//     ONE file per conversation, exactly what runs_20261213/prep.py writes:
//       # Conversation 0 - Caroline and Melanie        (optional title, only before session 1)
//       ## Session 1 - 1:56 pm on 8 May, 2023           (em dash, en dash or hyphen)
//       D1:1 Caroline: Hey Mel! Good to see you.
//       D1:2 Melanie: Hi! I went to the clinic yesterday.
//       ## Session 2 - 9:40 am on 15 May, 2023
//       D2:1 ...
//     sessionId "session_N"; turnId is the dia_id verbatim ("D1:2"), whose session number must equal
//     the heading's.
//
//   { format: "longmemeval", sessionId, sessionDate, text }
//     ONE session per call (LongMemEval haystack sessions are separate documents, and the session id
//     and date live beside the text, not inside it). `text` is one turn per line, "user: ..." or
//     "assistant: ..."; speaker is that lowercase role and turnId is `${sessionId}:${n}` (n from 1).
//     This is a designed shape: prep.py does not emit LongMemEval sessions in it yet, so the harness
//     that does must serialise to exactly this. `sessionDate` accepts the same forms as below plus
//     LongMemEval's own "2023/05/20 (Sat) 02:21".
//
// Shared rules:
//   - A line that is not a heading or a turn continues the previous turn (joined with "\n"). A
//     continuation with no open turn, a turn before any heading (locomo), a duplicate or non-numeric
//     session, a turn whose D<session> disagrees with its heading, and an input with no turns all
//     throw ConversationTurnsError carrying the 1-based line number. Nothing is skipped silently.
//   - sessionDate is an ISO calendar date (YYYY-MM-DD, years 1000-9000), the same granularity and
//     bounds as relative-date.ts so it can be passed straight in as that module's anchor. Accepted
//     inputs: "1:56 pm on 8 May, 2023", "8 May 2023", "May 8, 2023", "2023-05-08" (optionally
//     followed by a time or T-time), "2023/05/08 (Mon) 13:56", "2023년 5월 8일". Anything else, an
//     impossible date (30 Feb), or an empty date THROWS. There is no default and never "today".
//   - ordinal is the 0-based position of the turn in this call's input, in document order, across
//     sessions; a neighbour is the turn with ordinal +/- 1 in the same sessionId.
//   - speaker and text are trimmed; text may be empty. Input and counts are not otherwise bounded
//     here: the caller sizes the document.

export type ConversationTurn = {
  sessionId: string;
  /** ISO calendar date, YYYY-MM-DD. */
  sessionDate: string;
  turnId: string;
  speaker: string;
  text: string;
  ordinal: number;
};

export type ConversationFormat =
  | { format: "locomo"; text: string }
  | { format: "longmemeval"; sessionId: string; sessionDate: string; text: string };

export class ConversationTurnsError extends Error {
  readonly line: number | null;
  constructor(message: string, line: number | null) {
    super(line === null ? message : `${message} (line ${line})`);
    this.name = "ConversationTurnsError";
    this.line = line;
  }
}

const MIN_YEAR = 1000;
const MAX_YEAR = 9000;
const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9,
  october: 10, november: 11, december: 12, jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8,
  sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};
const TIME = "\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s*[ap]m)?";

function isoOrNull(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) return null;
  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);
  // Reject overflow (2023-02-30 rolls into March) instead of shifting.
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

/** A session heading/date string to an ISO calendar date, or null. Never guesses, never "today". */
export function parseSessionDate(raw: string): string | null {
  const text = raw.normalize("NFKC").trim();
  let match: RegExpExecArray | null;
  if ((match = new RegExp(`^(?:${TIME}\\s+on\\s+)?(\\d{1,2})\\s+([A-Za-z]+)\\.?,?\\s+(\\d{4})$`, "i").exec(text))) {
    const month = MONTHS[match[2].toLowerCase()];
    return month ? isoOrNull(Number(match[3]), month, Number(match[1])) : null;
  }
  if ((match = new RegExp(`^(?:${TIME}\\s+on\\s+)?([A-Za-z]+)\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})$`, "i").exec(text))) {
    const month = MONTHS[match[1].toLowerCase()];
    return month ? isoOrNull(Number(match[3]), month, Number(match[2])) : null;
  }
  if ((match = new RegExp(`^(\\d{4})([-/])(\\d{2})\\2(\\d{2})(?:\\s*\\([A-Za-z]{3,9}\\))?(?:(?:T|\\s+)${TIME}(?:Z)?)?$`, "i").exec(text))) {
    return isoOrNull(Number(match[1]), Number(match[3]), Number(match[4]));
  }
  if ((match = new RegExp(`^(\\d{4})년\\s*(\\d{1,2})월\\s*(\\d{1,2})일(?:\\s*${TIME})?$`, "i").exec(text))) {
    return isoOrNull(Number(match[1]), Number(match[2]), Number(match[3]));
  }
  return null;
}

type Draft = Omit<ConversationTurn, "ordinal">;

// Same heading shapes as relative-date.ts's SESSION_HEADING_DATE: the `## ` prefix is optional
// because indexed LoCoMo chunks carry bare `Session N — ...` lines.
const LOCOMO_HEADING = /^(?:#{1,6}[ \t]+)?Session[ \t]+(\S+)[ \t]*[-–—][ \t]*(.*)$/;
const LOCOMO_TURN = /^(D(\d+):(\d+))[ \t]+([^:\n]+?):[ \t]?(.*)$/;
const LME_TURN = /^(user|assistant):[ \t]?(.*)$/i;
const LME_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

function parseLocomo(text: string): Draft[] {
  const turns: Draft[] = [];
  const seen = new Set<number>();
  let session: { number: number; id: string; date: string } | null = null;
  let open: Draft | null = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    const heading = LOCOMO_HEADING.exec(line);
    if (heading) {
      if (!/^\d+$/.test(heading[1])) throw new ConversationTurnsError(`session number is not numeric: ${heading[1]}`, lineNo);
      const number = Number(heading[1]);
      if (seen.has(number)) throw new ConversationTurnsError(`duplicate session ${number}`, lineNo);
      const date = parseSessionDate(heading[2]);
      if (date === null) throw new ConversationTurnsError(`malformed session date for session ${number}: ${JSON.stringify(heading[2])}`, lineNo);
      seen.add(number);
      session = { number, id: `session_${number}`, date };
      open = null;
      continue;
    }
    if (line.trim() === "") continue;
    if (session === null) {
      if (/^#[ \t]/.test(line)) continue; // the conversation title, only allowed before session 1
      throw new ConversationTurnsError("content before the first session heading", lineNo);
    }
    const turn = LOCOMO_TURN.exec(line);
    if (turn) {
      if (Number(turn[2]) !== session.number) {
        throw new ConversationTurnsError(`turn ${turn[1]} is under session ${session.number}`, lineNo);
      }
      open = { sessionId: session.id, sessionDate: session.date, turnId: turn[1], speaker: turn[4].trim(), text: turn[5].trim() };
      turns.push(open);
      continue;
    }
    if (open === null) throw new ConversationTurnsError("line is neither a turn nor a continuation of one", lineNo);
    open.text = `${open.text}\n${line.trim()}`;
  }
  return turns;
}

function parseLongMemEval(sessionId: string, sessionDate: string, text: string): Draft[] {
  if (!LME_SESSION_ID.test(sessionId)) throw new ConversationTurnsError(`invalid session id: ${JSON.stringify(sessionId)}`, null);
  const date = parseSessionDate(sessionDate);
  if (date === null) throw new ConversationTurnsError(`malformed session date for ${sessionId}: ${JSON.stringify(sessionDate)}`, null);
  const turns: Draft[] = [];
  let open: Draft | null = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;
    const turn = LME_TURN.exec(line);
    if (turn) {
      open = { sessionId, sessionDate: date, turnId: `${sessionId}:${turns.length + 1}`, speaker: turn[1].toLowerCase(), text: turn[2].trim() };
      turns.push(open);
      continue;
    }
    if (open === null) throw new ConversationTurnsError("line is neither a turn nor a continuation of one", i + 1);
    open.text = `${open.text}\n${line.trim()}`;
  }
  return turns;
}

export function parseConversationTurns(input: ConversationFormat): ConversationTurn[] {
  const drafts =
    input.format === "locomo" ? parseLocomo(input.text)
    : input.format === "longmemeval" ? parseLongMemEval(input.sessionId, input.sessionDate, input.text)
    : null;
  if (drafts === null) throw new ConversationTurnsError(`unknown conversation format: ${JSON.stringify((input as { format?: unknown }).format)}`, null);
  if (drafts.length === 0) throw new ConversationTurnsError("no turns found", null);
  return drafts.map((draft, ordinal) => ({ ...draft, ordinal }));
}
