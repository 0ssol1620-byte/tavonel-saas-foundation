/*
  Claim length policy for the compiler's claim channel (40Q audit F5).

  `claimsFor` in collection-compiler.ts used to keep only 20..500-character sentences and drop the
  rest without a trace. Two shapes of real evidence fell out:
    - A patent claim is one sentence, and it routinely runs past 500 characters (q-a01 p100 had four,
      three of them carrying answer-key tokens; q-a12, q-b04 and q-b07 one each). A claim that long
      did not become a long claim, it became no claim.
    - A short complete statement ("The fee is 10%.", "Valve 14 is closed.") under 20 characters
      vanished the same way.

  This module keeps both, without loosening what a claim unit is:
    - An over-long sentence is cut at clause boundaries into pieces of at most MAX_CLAIM_CHARS. The
      pieces cover the whole sentence in order, so nothing is lost, and none is shorter than
      MIN_CLAIM_CHARS (the cut leaves room for the tail).
    - A sentence between SHORT_MIN_CHARS and MIN_CLAIM_CHARS is kept only when it reads as a
      statement of fact: it carries a digit and at least SHORT_MIN_LOWERCASE_WORDS lowercase words
      ("The fee is 10%."). Measured on the public W4 sample, the plain "10+ chars, 3+ words" floor
      admitted 39 short strings and every one was a heading, a table-of-contents row, a signature
      line or a cut-off name ("PART I Item 1.", "Table of Contents", "I, Timothy D."), and one of
      them became the landing page's first sample claim. A statement with no number, or no verb-ish
      lowercase word, is not worth a claim slot.
    - A dangling stub ("... as shown in FIG.", "... disclosed in U.S.") is never emitted. The
      reader-time filter (reader-context-stubs.ts) already ignores those in worlds compiled earlier;
      compiling them in the first place only spends a claim slot.

  Pure code: no I/O, no clock.
*/
import { isReaderContextStub } from "./reader-context-stubs";

export const MIN_CLAIM_CHARS = 20;
export const MAX_CLAIM_CHARS = 500;
export const SHORT_MIN_CHARS = 10;
export const SHORT_MIN_LOWERCASE_WORDS = 2;

// Prefer the strongest clause boundary that still leaves a reasonably large first piece.
const MIN_PIECE_CHARS = 200;
const BOUNDARIES: readonly RegExp[] = [/;\s/gu, /:\s/gu, /,\s/gu, /\s/gu];

function lowercaseWordCount(text: string): number {
  return text.split(/\s+/u).filter((word) => /^\p{Ll}{2,}/u.test(word)).length;
}

/** A cut right after "FIG." / "No." / "U.S." that lands before the number it belongs to is not a boundary. */
function splitsReference(left: string, right: string): boolean {
  return /\.$/u.test(left) && /^\p{N}/u.test(right);
}

/**
 * Index just after the best boundary in `text.slice(0, limit)`, or -1 when none leaves a piece of
 * at least `minPiece` characters.
 */
function cutPoint(text: string, limit: number, minPiece: number): number {
  for (const boundary of BOUNDARIES) {
    let best = -1;
    for (const match of text.slice(0, limit).matchAll(boundary)) {
      const end = match.index + match[0].length;
      const left = text.slice(0, end).trimEnd();
      if (left.length < minPiece) continue;
      if (splitsReference(left, text.slice(end))) continue;
      best = end;
    }
    if (best > 0) return best;
  }
  return -1;
}

/** Cut one sentence longer than MAX_CLAIM_CHARS into ordered pieces, each within MIN..MAX. */
export function splitOverlongClaim(sentence: string): string[] {
  const pieces: string[] = [];
  let rest = sentence.trim();
  while (rest.length > MAX_CLAIM_CHARS) {
    // Leave at least MIN_CLAIM_CHARS behind so the tail is a claim too.
    const limit = Math.min(MAX_CLAIM_CHARS, rest.length - MIN_CLAIM_CHARS);
    let cut = cutPoint(rest, limit, MIN_PIECE_CHARS);
    if (cut < 0) cut = cutPoint(rest, limit, MIN_CLAIM_CHARS);
    if (cut < 0) cut = limit; // no whitespace at all (a long token run): hard cut, still lossless
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest.length > 0) pieces.push(rest);
  return pieces;
}

function isShortClaim(sentence: string): boolean {
  return sentence.length >= SHORT_MIN_CHARS
    && /\p{N}/u.test(sentence)
    && lowercaseWordCount(sentence) >= SHORT_MIN_LOWERCASE_WORDS;
}

/** Apply the claim length policy to already-split sentences. Order is kept, duplicates are dropped. */
export function claimsFromSentences(sentences: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of sentences) {
    const sentence = raw.trim();
    if (sentence.length === 0) continue;
    const candidates = sentence.length > MAX_CLAIM_CHARS ? splitOverlongClaim(sentence) : [sentence];
    for (const claim of candidates) {
      if (claim.length < MIN_CLAIM_CHARS && !isShortClaim(claim)) continue;
      if (isReaderContextStub("claim", claim)) continue;
      if (seen.has(claim)) continue;
      seen.add(claim);
      out.push(claim);
    }
  }
  return out;
}
