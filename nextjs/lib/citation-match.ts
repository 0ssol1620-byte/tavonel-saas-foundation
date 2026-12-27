/*
  The matcher behind /tools/citation-checker. Pure and deterministic: no network, no model, no DOM.

  It compares characters and numbers. It does not read meaning: a sentence that reuses the source's
  words and figures to say the opposite is reported as found. The page says so beside the results.

  - exact   : every quoted string (or the whole sentence) is in the source verbatim, and every figure is too.
  - partial : the figures are there but the wording is not, a figure is rounded or written on another scale,
              or a phrase only nearly matches.
  - missing : a figure or a quotation that is not in the source, or a sentence with too little in common with it.
*/

export type ClaimStatus = "exact" | "partial" | "missing";

export type Claim = {
  /** Offsets into the answer as typed, so the page can mark the sentence in place. */
  start: number;
  end: number;
  text: string;
  status: ClaimStatus;
  reasons: string[];
  /** The source passage that shares the most with this claim, as typed. */
  evidence: string | null;
};

export type CheckResult = {
  claims: Claim[];
  counts: Record<ClaimStatus, number>;
};

export const SOURCE_LIMIT = 200_000;
export const ANSWER_LIMIT = 20_000;

type Norm = { text: string; at: number[] };

/** Lowercase, one kind of quote and dash, single spaces; `at[i]` is where character i came from. */
function normalize(input: string): Norm {
  let text = "";
  const at: number[] = [];
  let offset = 0;
  let joining = false;
  for (const raw of input) {
    const start = offset;
    offset += raw.length;
    if (raw === "\u00ad" || raw === "*" || raw === "`") continue;
    if (joining) {
      if (/\s/.test(raw)) continue;
      joining = false;
    }
    let out = raw.normalize("NFKC").toLowerCase()
      .replace(/[‘’‚‛′]/g, "'")
      .replace(/[“”„‟«»″]/g, '"')
      .replace(/[‐-―−]/g, "-");
    if (/^\s+$/.test(out)) {
      if (!text || text.endsWith(" ")) continue;
      // "inter-\nnational" is one word broken across two lines.
      if (raw === "\n" && /\p{L}-$/u.test(text) && /^\s*\p{Ll}/u.test(input.slice(offset))) {
        text = text.slice(0, -1);
        at.pop();
        joining = true;
        continue;
      }
      out = " ";
    }
    for (let i = 0; i < out.length; i++) at.push(start);
    text += out;
  }
  return { text, at };
}

// A decimal is one word, so "31.2" does not share a "2" with "41.2".
const WORD = /\p{N}+(?:\.\p{N}+)+|[\p{L}\p{N}]+/gu;
const STOP = new Set("a an and are as at be been but by for from had has have he her his i in is it its of on or our she so than that the their them they this to was we were will with you your also into over about which while who whom".split(" "));

const words = (normalized: string): string[] => normalized.replace(/(\p{N}),(?=\p{N}{3})/gu, "$1").match(WORD) ?? [];
const content = (list: readonly string[]) => list.filter((word) => !STOP.has(word));

/* ------------------------------------------------------------------ figures */

type Figure = { raw: string; value: number; kind: "percent" | "money" | "plain"; scale: number; decimals: number; negative: boolean };

const SCALES: Record<string, number> = { thousand: 1e3, k: 1e3, million: 1e6, mn: 1e6, m: 1e6, billion: 1e9, bn: 1e9, b: 1e9, trillion: 1e12, tn: 1e12 };
// No lookbehind: older Safari cannot parse one. What stands before a match is checked in `figures`.
const FIGURE = /([-(]?)\s?((?:us)?[$€£¥₩]\s?)?(-?)(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(?:\s?(%|percent\b|per cent\b)|\s?(thousand|million|billion|trillion|mn|bn|tn)\b|([kmb])\b)?/gu;
const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

function figures(normalized: string): Figure[] {
  const found: Figure[] = [];
  for (const match of normalized.matchAll(FIGURE)) {
    const [raw, lead, currency, sign, whole, fraction = "", percent, longScale, shortScale] = match;
    // The digits of "q3" or the tail of a longer number are not a figure of their own.
    if (/^\d/.test(raw) && /[\p{L}\p{N}.,]/u.test(normalized[match.index - 1] ?? "")) continue;
    // "5 m" is five metres; a one-letter scale counts only when it follows money.
    const scaleWord = longScale ?? (currency ? shortScale : undefined);
    const scale = scaleWord ? SCALES[scaleWord]! : 1;
    // A hyphen after a digit or letter is a range or a code ("10-20"), never a minus sign.
    const before = normalized[match.index - 1] ?? " ";
    const negative = sign === "-" || (lead === "-" && !/[\p{L}\p{N}]/u.test(before)) || (lead === "(" && normalized[match.index + raw.length] === ")");
    found.push({
      raw: raw.replace(/^[-(\s]+/, "").trim(),
      value: Number(whole!.replaceAll(",", "") + fraction) * scale,
      kind: percent ? "percent" : currency ? "money" : "plain",
      scale,
      decimals: Math.max(0, fraction.length - 1),
      negative,
    });
  }
  return found;
}

const same = (a: number, b: number) => Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * 1e-9;

type FigureVerdict = { status: ClaimStatus; note: string | null };

function matchFigure(claim: Figure, source: readonly Figure[]): FigureVerdict {
  let best: FigureVerdict = { status: "missing", note: `"${claim.raw}" is not in the source` };
  for (const other of source) {
    const kindClash = claim.kind !== other.kind && claim.kind !== "plain" && other.kind !== "plain";
    if (kindClash) continue;
    const percentOnOneSide = (claim.kind === "percent") !== (other.kind === "percent");
    if (same(claim.value, other.value)) {
      if (!percentOnOneSide && claim.negative === other.negative) return { status: "exact", note: null };
      best = { status: "partial", note: percentOnOneSide ? `"${claim.raw}": the same number appears without the same % sign` : `"${claim.raw}": the sign differs in the source` };
      continue;
    }
    if (percentOnOneSide) continue;
    // Rounding: only where the claim shows its own precision (a decimal or a scale word).
    if (claim.decimals > 0 || claim.scale > 1) {
      const step = claim.scale / 10 ** claim.decimals;
      if (Math.abs(claim.value - other.value) <= step / 2) {
        best = { status: "partial", note: `"${claim.raw}" looks like a rounding of "${other.raw}"` };
        continue;
      }
    }
    // A table printed "in millions" carries 4,213 where prose says $4,213 million. Two spelled-out scales that disagree are not this.
    if (claim.scale > 1 !== other.scale > 1) {
      const scaled = claim.scale > 1 ? claim : other;
      const bare = claim.scale > 1 ? other : claim;
      const tables = [1e3, 1e6, 1e9];
      if (tables.some((unit) => Math.abs(scaled.value - bare.value * unit) <= (scaled.scale / 10 ** scaled.decimals) / 2)) {
        best = { status: "partial", note: `"${claim.raw}" matches "${other.raw}" only on another scale; check the units` };
      }
    }
  }
  return best;
}

/* ------------------------------------------------------------------ phrases */

/** Whole-word containment: "rose 4" must not be found inside "rose 45". */
function containsPhrase(haystack: string, needle: string): boolean {
  if (!needle) return false;
  const letter = /[\p{L}\p{N}]/u;
  for (let from = haystack.indexOf(needle); from !== -1; from = haystack.indexOf(needle, from + 1)) {
    const before = haystack[from - 1] ?? "";
    const after = haystack[from + needle.length] ?? "";
    const next = haystack[from + needle.length + 1] ?? "";
    const openLeft = !letter.test(before) || !letter.test(needle[0]!);
    const openRight = !letter.test(after) || !letter.test(needle.at(-1)!);
    // "4" inside "4.5" or "4,000" is another number.
    const cutsNumber = /\d$/.test(needle) && /[.,]/.test(after) && /\d/.test(next);
    if (openLeft && openRight && !cutsNumber) return true;
  }
  return false;
}

/** Longest common subsequence of words, as a share of the claim's words. */
function inOrder(claim: readonly string[], passage: readonly string[]): number {
  if (claim.length === 0) return 0;
  const row = new Array<number>(passage.length + 1).fill(0);
  for (const word of claim) {
    let diagonal = 0;
    for (let j = 1; j <= passage.length; j++) {
      const above = row[j]!;
      row[j] = word === passage[j - 1] ? diagonal + 1 : Math.max(above, row[j - 1]!);
      diagonal = above;
    }
  }
  return row[passage.length]! / claim.length;
}

/* ------------------------------------------------------------------ sentences */

const ABBREVIATION = /(?:^|[\s(])(?:mr|mrs|ms|dr|prof|inc|ltd|co|corp|no|fig|vs|etc|approx|e\.g|i\.e|u\.s|st|sec|art)\.$/i;

export function sentences(text: string): { start: number; end: number; text: string }[] {
  const out: { start: number; end: number; text: string }[] = [];
  const push = (from: number, to: number) => {
    let start = from;
    let end = to;
    // A bullet or list number is layout, not part of the claim.
    start += /^\s*(?:(?:[-*•·]|#{1,6}|\d{1,2}[.)])\s+)?/.exec(text.slice(start, end))![0].length;
    while (end > start && /\s/.test(text[end - 1]!)) end--;
    if (end > start) out.push({ start, end, text: text.slice(start, end) });
  };
  const boundary = /\n+|[.!?。？！]+["'”’)\]]*(?:\s*\[\d+(?:\s*,\s*\d+)*\])*(?=\s|$)/g;
  let from = 0;
  for (const match of text.matchAll(boundary)) {
    const end = match.index + match[0].length;
    if (match[0].startsWith(".")) {
      const head = text.slice(from, match.index + 1);
      if (ABBREVIATION.test(head) || /^\s*\d{1,2}\.$/.test(head)) continue;
      // "approx. three" runs on; a sentence does not start in lower case.
      if (/^\s+\p{Ll}/u.test(text.slice(end))) continue;
    }
    push(from, end);
    from = end;
  }
  push(from, text.length);
  return out;
}

const CITATION_MARK = /\[\^?\d+(?:\s*[,-]\s*\d+)*\]|【[^】]*】|\((?:source|page|p\.)\s*[^)]*\)/gi;
const QUOTED = /"([^"]+)"/g;

type Passage = { start: number; end: number; words: string[]; set: Set<string>; handicap: number };

export function checkCitations(sourceInput: string, answerInput: string): CheckResult {
  const source = sourceInput.slice(0, SOURCE_LIMIT);
  const answer = answerInput.slice(0, ANSWER_LIMIT);
  const counts: Record<ClaimStatus, number> = { exact: 0, partial: 0, missing: 0 };
  if (!source.trim() || !answer.trim()) return { claims: [], counts };

  const flat = normalize(source).text;
  const sourceFigures = figures(flat);
  for (const word of words(flat)) {
    if (Object.hasOwn(NUMBER_WORDS, word)) sourceFigures.push({ raw: word, value: NUMBER_WORDS[word]!, kind: "plain", scale: 1, decimals: 0, negative: false });
  }
  // One sentence, and each sentence with its neighbour: a claim often joins two.
  const single = sentences(source).map((sentence) => ({ ...sentence, words: words(normalize(sentence.text).text) }));
  const passages: Passage[] = single.flatMap((sentence, index) => {
    const next = single[index + 1];
    const alone = { start: sentence.start, end: sentence.end, words: sentence.words, handicap: 0 };
    const pair = next ? [{ start: sentence.start, end: next.end, words: [...sentence.words, ...next.words], handicap: 0.26 }] : [];
    return [alone, ...pair].map((passage) => ({ ...passage, set: new Set(passage.words) }));
  });

  /** The passage sharing the most content words. Two sentences must beat one clearly, not by a stray word; a tie goes to the rarer words, then the shorter passage. */
  const uses = new Map<string, number>();
  for (const sentence of single) for (const word of new Set(sentence.words)) uses.set(word, (uses.get(word) ?? 0) + 1);

  const nearest = (needles: readonly string[]) => {
    let best: Passage | undefined;
    let score = 0;
    let rank = 0;
    let rarity = 0;
    const wanted = [...new Set(needles)];
    for (const passage of passages) {
      let hit = 0;
      let rare = 0;
      for (const word of wanted) {
        if (!passage.set.has(word)) continue;
        hit++;
        rare += 1 / (uses.get(word) ?? 1);
      }
      const share = wanted.length ? hit / wanted.length : 0;
      const ranked = share - passage.handicap;
      const closer = rare > rarity || (rare === rarity && best !== undefined && passage.words.length < best.words.length);
      if (ranked > rank || (ranked === rank && ranked > 0 && closer)) {
        best = passage;
        score = share;
        rank = ranked;
        rarity = rare;
      }
    }
    return { passage: best, share: score };
  };

  const claims: Claim[] = [];
  for (const sentence of sentences(answer)) {
    const bare = normalize(sentence.text.replace(CITATION_MARK, " ")).text.trim();
    const claimWords = words(bare);
    const claimContent = content(claimWords);
    const quotes = [...bare.matchAll(QUOTED)].map((match) => match[1]!.replace(/^[\s.,;:]+|[\s.,;:!?]+$/g, "")).filter((quote) => words(quote).length >= 2);
    const claimFigures = figures(bare);
    // A heading or a lead-in ("Here are the key points:") claims nothing that can be looked up.
    if (quotes.length === 0 && claimFigures.length === 0 && (claimContent.length < 3 || bare.endsWith(":"))) continue;

    const reasons: string[] = [];
    let missing = false;
    let partial = false;
    const { passage, share } = nearest(claimContent.length ? claimContent : claimWords);
    const whole = bare.replace(/[\s.!?;:。？！]+$/, "");
    const verbatim = containsPhrase(flat, whole);

    let quotesExact = 0;
    for (const quote of quotes) {
      if (containsPhrase(flat, quote)) {
        quotesExact++;
        reasons.push(`Quote found word for word: "${quote}"`);
        continue;
      }
      const quoteWords = words(quote);
      const near = nearest(content(quoteWords)).passage;
      if (near && quoteWords.length >= 4 && inOrder(quoteWords, near.words) >= 0.75) {
        partial = true;
        reasons.push(`Quote is close but not word for word: "${quote}"`);
      } else {
        missing = true;
        reasons.push(`Quote not found in the source: "${quote}"`);
      }
    }

    let figuresExact = 0;
    for (const figure of claimFigures) {
      const verdict = matchFigure(figure, sourceFigures);
      if (verdict.status === "exact") figuresExact++;
      else if (verdict.status === "partial") partial = true;
      else missing = true;
      if (verdict.note) reasons.push(verdict.note);
    }
    if (figuresExact > 0) reasons.push(figuresExact === claimFigures.length ? "Every figure is in the source" : `${figuresExact} of ${claimFigures.length} figures are in the source`);

    // "Q4" is not a figure, but a label the source never uses is worth a second look.
    for (const code of new Set(words(bare).filter((word) => /^[a-z]{1,3}\d+$/.test(word)))) {
      if (containsPhrase(flat, code)) continue;
      partial = true;
      reasons.push(`The label "${code.toUpperCase()}" is not in the source`);
    }

    let status: ClaimStatus;
    if (missing) status = "missing";
    else if (verbatim) status = "exact";
    else if (partial) status = "partial";
    else if (quotes.length > 0 && quotesExact === quotes.length) status = "exact";
    else if (claimFigures.length > 0) {
      status = "partial";
      reasons.push("The sentence itself is worded differently");
    } else if (claimContent.length >= 3 && passage && (share >= 0.6 || inOrder(claimWords, passage.words) >= 0.7)) {
      status = "partial";
      reasons.push("Similar wording found, not word for word");
    } else {
      status = "missing";
      reasons.push("No passage shares enough wording with this sentence");
    }
    if (verbatim && status === "exact") reasons.unshift("Sentence found word for word");

    counts[status]++;
    claims.push({
      ...sentence,
      status,
      reasons,
      evidence: passage && share >= 0.25 ? source.slice(passage.start, passage.end) : null,
    });
  }
  return { claims, counts };
}
