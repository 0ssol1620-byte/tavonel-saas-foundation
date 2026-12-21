// Shared tokenizer for every lexical-matching path in the repo (the excerpt-concatenation
// fallback in grounded-ask.ts today, the Postgres FTS lexical retrieval path in Wave 2).
// Two independent tokenizers drifting apart is exactly the kind of regression Wave 0 found
// and fixed in the chunk schema -- this module exists so that never happens to tokenization
// itself. Anything that needs to decide "does this text match this query" imports from here.
const STOP_WORDS = new Set([
  "and",
  "are",
  "for",
  "from",
  "how",
  "the",
  "this",
  "was",
  "what",
  "when",
  "where",
  "which",
  "with",
  "그리고",
  "대한",
  "무엇",
  "어떻게",
  "에서",
  "으로",
  "있는",
  "있나요",
  "합니다",
]);

const KOREAN_PARTICLES = [
  "으로", "에서", "에게", "까지", "부터", "처럼", "보다",
  "은", "는", "이", "가", "을", "를", "와", "과", "의", "에", "도", "만",
] as const;

const SYNONYM_GROUPS = [
  ["revenue", "sales", "매출", "수익", "売上", "收入"],
  ["increase", "increased", "growth", "증가", "상승", "増加", "增长"],
  ["contract", "agreement", "계약", "契約", "合同"],
  ["termination", "terminate", "cancel", "해지", "종료", "解除", "终止"],
  ["period", "term", "days", "기간", "일", "期間", "天"],
  ["research", "study", "연구", "研究"],
  ["dataset", "data", "데이터셋", "데이터", "データ", "数据"],
  ["policy", "rule", "정책", "규정", "方針", "政策"],
  ["risk", "위험", "리스크", "リスク", "风险"],
] as const;

const SYNONYMS = new Map<string, readonly string[]>();
for (const group of SYNONYM_GROUPS)
  for (const token of group) SYNONYMS.set(token, group);

// The token regex below keeps "FY2019" as one token, while filings write the year as a plain
// number ("2019"). Emit the bare 4-digit year beside the FY form so the existing year tokens in
// search_tokens/search_vector match without recompiling the corpus.
const FINANCIAL_YEAR = /^fy(\d{4})$/u;
// "PP&E" matches as "pp" + "e", the single-character "e" is dropped, and the abbreviation never
// matches the statement line "Property and equipment". Normalize it to the statement's own words.
const PP_AND_E = /\bpp\s*&\s*e\b/gu;
// The same line is abbreviated "PPNE" (net PP&E), "PPE" and "capex" in questions, and none of those tokens occurs in the
// statement ("Property, plant and equipment -- net", "Capital expenditures"). Unlike PP&E they are real words elsewhere
// ("PPE" is also personal protective equipment), so the original token stays and the statement's words are added beside it.
const PPNE = /\bppne\b/gu;
const PPE = /\bppe\b/gu;
const CAPEX = /\bcapex\b/gu;
// Phrase aliases for financial statements: the question names one statement and the filing heads
// it with another ("statement of income" vs "CONSOLIDATED STATEMENTS OF OPERATIONS"). Only extra
// canonical tokens are added; the phrase's own tokens stay in the result.
const FINANCIAL_PHRASE_ALIASES: ReadonlyArray<{ pattern: RegExp; expansion: readonly string[] }> = [
  {
    pattern: /\b(?:statements?\s+of\s+income|income\s+statements?|statements?\s+of\s+operations|operating\s+statements?)\b/u,
    expansion: ["statements", "operations"],
  },
  {
    pattern: /\b(?:statements?\s+of\s+financial\s+position|balance\s+sheets?)\b/u,
    expansion: ["balance", "sheets"],
  },
  {
    pattern: /\bfixed\s+assets?\b/u,
    expansion: ["property", "equipment"],
  },
];

function phraseAliasTokens(normalized: string): string[] {
  return FINANCIAL_PHRASE_ALIASES.flatMap(({ pattern, expansion }) =>
    pattern.test(normalized) ? expansion : []
  );
}

// A comma-grouped integer ("1,577", "1,420,599"): one to three digits, then groups of exactly
// three, not followed by another digit. rawTokens only tries it at the start of a letter/digit
// run (it advances over whole runs), so a figure glued to a letter or to more digits before it
// ("A1,234", "12345,678") is never a figure. No lookbehind: this module reaches the browser.
const COMMA_GROUPED_NUMBER = /\d{1,3}(?:,\d{3})+(?!\p{N})/uy;
const WORD_RUN = /[\p{L}\p{N}]{2,}/uy;

/**
 * Splits normalized text into raw letter/digit runs. A comma-grouped integer is emitted as its
 * digit groups of two or more characters (exactly what the plain run splitter produced, so units
 * already compiled into search_tokens keep matching) PLUS the whole figure with the commas
 * removed ("1,577" -> "577", "1577"). Without the whole-figure token a statement figure was never
 * searchable as itself: its leading one-digit group vanished ("1,420,599" -> "420", "599") and
 * unrelated figures collapsed onto the same tokens ("1,577" and "2,577" -> "577"), while the
 * unformatted figure a question writes ("1577") matched nothing.
 */
function rawTokens(text: string): string[] {
  const out: string[] = [];
  let index = 0;
  while (index < text.length) {
    COMMA_GROUPED_NUMBER.lastIndex = index;
    const grouped = COMMA_GROUPED_NUMBER.exec(text);
    if (grouped) {
      const figure = grouped[0];
      for (const group of figure.split(",")) if (group.length >= 2) out.push(group);
      out.push(figure.replace(/,/g, ""));
      index += figure.length;
      continue;
    }
    WORD_RUN.lastIndex = index;
    const word = WORD_RUN.exec(text);
    if (word) {
      out.push(word[0]);
      index += word[0].length;
      continue;
    }
    // Not a token start. A single letter/digit is dropped with the rest of its run, as before.
    index += /[\p{L}\p{N}]/u.test(text[index]!) ? runLength(text, index) : 1;
  }
  return out;
}

function runLength(text: string, from: number): number {
  let end = from;
  while (end < text.length && /[\p{L}\p{N}]/u.test(text[end]!)) end += 1;
  return end - from;
}

export function tokens(value: string): string[] {
  return rawTokens(
    value
      .normalize("NFKC")
      .toLocaleLowerCase("und")
      .replace(PP_AND_E, " property equipment ")
      .replace(PPNE, " ppne property plant equipment net ")
      .replace(PPE, " ppe property plant equipment ")
      .replace(CAPEX, " capex capital expenditures "),
  )
    .map(token => {
      if (!/^[가-힣]{3,}$/u.test(token)) return token;
      const particle = KOREAN_PARTICLES.find(
        suffix => token.endsWith(suffix) && token.length - suffix.length >= 2
      );
      return particle ? token.slice(0, -particle.length) : token;
    })
    .flatMap(token => {
      const year = FINANCIAL_YEAR.exec(token)?.[1];
      return year ? [token, year] : [token];
    })
    .filter(token => !STOP_WORDS.has(token));
}

export function expandedTokens(value: string): string[] {
  const normalized = value.normalize("NFKC").toLocaleLowerCase("und");
  return [
    ...new Set([
      ...tokens(value).flatMap(token => SYNONYMS.get(token) ?? [token]),
      ...phraseAliasTokens(normalized),
    ]),
  ];
}

// Expanded stopword list for SOTA in-memory BM25 / chunk / claim channels.
// Kept separate from STOP_WORDS so baseline tokens() and Postgres search_tokens
// stay byte-for-byte compatible when SOTA flags are OFF.
export const BM25_STOP_WORDS: ReadonlySet<string> = new Set([
  ...STOP_WORDS,
  // Auxiliaries & modals
  "is", "am", "be", "been", "being", "were",
  "do", "does", "did", "done", "doing",
  "have", "has", "had", "having",
  "will", "would", "shall", "should", "can", "could", "may", "might", "must",
  // Pronouns & determiners
  "it", "its", "he", "him", "his", "she", "her", "hers",
  "they", "them", "their", "theirs", "we", "us", "our", "ours",
  "you", "your", "yours", "me", "my", "mine",
  "that", "these", "those", "an", "any", "some", "such",
  // Wh-words
  "who", "whom", "whose", "why",
  // Prepositions, conjunctions & high-frequency adverbs
  "of", "to", "in", "on", "at", "by", "as", "or", "if", "so",
  "up", "out", "into", "onto", "about", "than", "then",
  "but", "not", "no", "nor", "there", "here", "also", "just", "very", "too",
]);

// Irregular verb/plural lemmas and common 4-letter CVCe/doubled verb forms
// so inflectional normalization yields real words without destructive over-stemming.
const ENGLISH_IRREGULAR_LEMMAS: ReadonlyMap<string, string> = new Map([
  ["braking", "brake"], ["braked", "brake"], ["brakes", "brake"],
  // Irregular verbs
  ["went", "go"], ["gone", "go"], ["going", "go"], ["goes", "go"],
  ["drove", "drive"], ["driven", "drive"], ["driving", "drive"], ["drives", "drive"],
  ["bought", "buy"], ["buying", "buy"], ["buys", "buy"],
  ["chose", "choose"], ["chosen", "choose"], ["choosing", "choose"], ["chooses", "choose"],
  ["wrote", "write"], ["written", "write"], ["writing", "write"], ["writes", "write"],
  ["spoke", "speak"], ["spoken", "speak"], ["speaking", "speak"], ["speaks", "speak"],
  ["ran", "run"], ["running", "run"], ["runs", "run"],
  ["won", "win"], ["winning", "win"], ["wins", "win"],
  ["broke", "break"], ["broken", "break"], ["breaking", "break"], ["breaks", "break"],
  ["made", "make"], ["making", "make"], ["makes", "make"],
  ["took", "take"], ["taken", "take"], ["taking", "take"], ["takes", "take"],
  ["gave", "give"], ["given", "give"], ["giving", "give"], ["gives", "give"],
  ["got", "get"], ["gotten", "get"], ["getting", "get"], ["gets", "get"],
  ["saw", "see"], ["seen", "see"], ["seeing", "see"], ["sees", "see"],
  ["came", "come"], ["coming", "come"], ["comes", "come"],
  ["knew", "know"], ["known", "know"], ["knowing", "know"], ["knows", "know"],
  ["thought", "think"], ["thinking", "think"], ["thinks", "think"],
  ["told", "tell"], ["telling", "tell"], ["tells", "tell"],
  ["said", "say"], ["saying", "say"], ["says", "say"],
  ["found", "find"], ["finding", "find"], ["finds", "find"],
  ["felt", "feel"], ["feeling", "feel"], ["feels", "feel"],
  ["left", "leave"], ["leaving", "leave"], ["leaves", "leave"],
  ["met", "meet"], ["meeting", "meet"], ["meets", "meet"],
  ["built", "build"], ["building", "building"],
  ["caught", "catch"], ["brought", "bring"], ["paid", "pay"], ["sent", "send"],
  ["spent", "spend"], ["sold", "sell"], ["held", "hold"], ["kept", "keep"],
  ["led", "lead"], ["lost", "lose"], ["losing", "lose"], ["loses", "lose"],
  ["sat", "sit"], ["sitting", "sit"], ["sits", "sit"],
  ["stood", "stand"],
  ["swam", "swim"], ["swum", "swim"], ["swimming", "swim"], ["swims", "swim"],
  ["taught", "teach"],
  ["wore", "wear"], ["worn", "wear"],
  ["grew", "grow"], ["grown", "grow"],
  ["flew", "fly"], ["flown", "fly"], ["flying", "fly"], ["flies", "fly"],
  ["fell", "fall"], ["fallen", "fall"],
  ["ate", "eat"], ["eaten", "eat"], ["eating", "eat"], ["eats", "eat"],
  ["drank", "drink"], ["drunk", "drink"],
  ["drew", "draw"], ["drawn", "draw"],
  ["began", "begin"], ["begun", "begin"], ["beginning", "begin"], ["begins", "begin"],
  ["heard", "hear"], ["slept", "sleep"], ["understood", "understand"],
  // Irregular plurals
  ["children", "child"], ["people", "person"], ["men", "man"], ["women", "woman"],
  ["feet", "foot"], ["teeth", "tooth"], ["mice", "mouse"],
  ["indices", "index"], ["matrices", "matrix"], ["analyses", "analysis"],
  ["criteria", "criterion"], ["phenomena", "phenomenon"],
  // Common CVCe & doubled verbs (prevents mining->min, timing->tim, using->us, moving->mov)
  ["used", "use"], ["using", "use"], ["uses", "use"],
  ["moved", "move"], ["moving", "move"], ["moves", "move"],
  ["lived", "live"], ["living", "live"], ["lives", "live"],
  ["loved", "love"], ["loving", "love"], ["loves", "love"],
  ["liked", "like"], ["liking", "like"], ["likes", "like"],
  ["hiked", "hike"], ["hiking", "hike"], ["hikes", "hike"],
  ["biked", "bike"], ["biking", "bike"], ["bikes", "bike"],
  ["baked", "bake"], ["baking", "bake"], ["bakes", "bake"],
  ["shared", "share"], ["sharing", "share"], ["shares", "share"],
  ["cared", "care"], ["caring", "care"], ["cares", "care"],
  ["saved", "save"], ["saving", "save"], ["saves", "save"],
  ["hoped", "hope"], ["hoping", "hope"], ["hopes", "hope"],
  ["named", "name"], ["naming", "name"], ["names", "name"],
  ["dated", "date"], ["dating", "date"], ["dates", "date"],
  ["rated", "rate"], ["rating", "rate"], ["rates", "rate"],
  ["cited", "cite"], ["citing", "cite"], ["cites", "cite"],
  ["filed", "file"], ["filing", "file"], ["files", "file"],
  ["based", "base"], ["basing", "base"], ["bases", "base"],
  ["faced", "face"], ["facing", "face"], ["faces", "face"],
  ["placed", "place"], ["placing", "place"], ["places", "place"],
  ["raced", "race"], ["racing", "race"], ["races", "race"],
  ["danced", "dance"], ["dancing", "dance"], ["dances", "dance"],
  ["raised", "raise"], ["raising", "raise"], ["raises", "raise"],
  ["closed", "close"], ["closing", "close"], ["closes", "close"],
  ["changed", "change"], ["changing", "change"], ["changes", "change"],
  ["created", "create"], ["creating", "create"], ["creates", "create"],
  ["donated", "donate"], ["donating", "donate"], ["donates", "donate"],
  ["decided", "decide"], ["deciding", "decide"], ["decides", "decide"],
  ["timed", "time"], ["timing", "time"], ["times", "time"],
  ["mined", "mine"], ["mining", "mine"], ["mines", "mine"],
  ["planned", "plan"], ["planning", "plan"], ["plans", "plan"],
  ["stopped", "stop"], ["stopping", "stop"], ["stops", "stop"],
  ["dropped", "drop"], ["dropping", "drop"], ["drops", "drop"],
  ["shopped", "shop"], ["shopping", "shop"], ["shops", "shop"],
]);

const STEM_EXCEPTIONS: ReadonlySet<string> = new Set([
  "series", "species", "news", "business", "process", "access", "status",
  "focus", "basis", "crisis", "thesis", "analysis", "class", "loss", "less",
  "thing", "morning", "evening", "wedding", "building", "sibling", "nothing",
  "something", "during", "need", "seed", "speed", "hundred",
  "chris", "james", "charles", "thomas", "paris", "texas",
]);

function restoreInflectionBase(base: string): string {
  let normalized = base;
  const len = normalized.length;
  if (
    len >= 4
    && normalized[len - 1] === normalized[len - 2]
    && !/[lsz]/.test(normalized[len - 1]!)
  ) {
    normalized = normalized.slice(0, -1);
  }
  if (
    normalized.length >= 4
    && /(?:[^aeiou]at|iz|ic|iv|ur|ud|ag|nc|rc|dg|lv|rv)$/.test(normalized)
  ) {
    return `${normalized}e`;
  }
  return normalized;
}

/**
 * Conservative, deterministic English inflectional stemmer for pure lowercase ASCII words.
 * Preserves Korean/CJK/alphanumeric tokens, protected nouns, and short words untouched.
 */
export function stemEnglishToken(token: string): string {
  if (!/^[a-z]+$/.test(token)) return token;
  const irregular = ENGLISH_IRREGULAR_LEMMAS.get(token);
  if (irregular !== undefined) return irregular;
  if (token.length < 4 || STEM_EXCEPTIONS.has(token)) return token;

  if (token.length >= 6 && token.endsWith("ing")) {
    const base = token.slice(0, -3);
    const hasDoubled = base.length >= 3 && base[base.length - 1] === base[base.length - 2];
    if ((base.length >= 4 || hasDoubled) && /[aeiou]/.test(base)) {
      return restoreInflectionBase(base);
    }
    return token;
  }

  if (token.length >= 5 && token.endsWith("ied")) {
    const base = token.slice(0, -3);
    if (/[aeiouy]/.test(base)) return `${base}y`;
    return token;
  }

  if (token.length >= 5 && token.endsWith("ed")) {
    const base = token.slice(0, -2);
    if (/[aeiou]/.test(base)) return restoreInflectionBase(base);
    return token;
  }

  if (token.length >= 5 && token.endsWith("ies")) {
    const base = token.slice(0, -3);
    if (/[aeiouy]/.test(base)) return `${base}y`;
    return token;
  }

  if (token.length >= 5 && /(ches|shes|xes|zes|sses|uses)$/.test(token)) {
    const base = token.slice(0, -2);
    if (/[aeiou]/.test(base)) return base;
    return token;
  }

  // Deliberately no generic "-s" plural stripping: folding singular/plural noun forms
  // ("wheels" -> "wheel", "projects" -> "project") merges their document frequencies and
  // demotes high-IDF evidence ("wheels 14 and 15") while promoting incidental plural mentions.

  return token;
}

/**
 * Filters expanded English stopwords and applies conservative English inflectional stemming.
 * Intended for symmetric query/document normalization in SOTA in-memory channels.
 */
export function normalizeBm25Tokens(rawTokens: readonly string[]): string[] {
  const out: string[] = [];
  for (const token of rawTokens) {
    if (BM25_STOP_WORDS.has(token)) continue;
    const stemmed = stemEnglishToken(token);
    if (BM25_STOP_WORDS.has(stemmed)) continue;
    out.push(stemmed);
  }
  return out;
}

/** Convenience helper: tokenize text and apply BM25 stopword filtering + English stemming. */
export function bm25Tokens(value: string): string[] {
  return normalizeBm25Tokens(tokens(value));
}
