import { describe, expect, it } from "vitest";
import { parseConversationTurns } from "./conversation-turns";
import {
  buildExpandedIndexKeys,
  buildRegionExtractionPrompt,
  COMPILE_EXTRACT_RULES,
  compileDualRoleTurnRegions,
  compileLateFilteredRegion,
  isGenericSpeakerName,
  parseFactsDefensively,
  preserveDualRoleSpeakers,
  type LateFilterRegion,
  type NarrativeFact,
} from "./compile-late-filter";

const REGION: LateFilterRegion = {
  verbatim_text: "D1:2 Melanie: I went to the clinic yesterday: 3 shots, ouch.",
  pageNumber1: 4,
  bbox1000: [120, 240, 880, 360],
  sourceVersionId: "a".repeat(64),
};

function fact(overrides: Partial<NarrativeFact> = {}): NarrativeFact {
  return {
    what: "Melanie went to the clinic",
    who: ["Melanie"],
    occurred_start: "2023-05-07",
    occurred_end: null,
    verbatim_span: "I went to the clinic yesterday",
    ...overrides,
  };
}

describe("COMPILE_EXTRACT_RULES", () => {
  it("carries the late-filtering, dual-role and completeness rules from the deep-research patch", () => {
    expect(COMPILE_EXTRACT_RULES).toContain("Extract 2-5 self-contained narrative facts per turn/region from BOTH user and assistant");
    expect(COMPILE_EXTRACT_RULES).toContain("NEVER sacrifice a proper noun, title, number, date, or specific detail for brevity.");
    expect(COMPILE_EXTRACT_RULES).toContain("Resolve relative dates using Observation Date (NOT current date) into ISO YYYY-MM-DD.");
    expect(COMPILE_EXTRACT_RULES).toContain('Always use explicit speaker/entity names (e.g. "Alice", "NVIDIA") instead of generic "user" when named.');
    expect(COMPILE_EXTRACT_RULES).toContain("Keep verbatim_span intact; do NOT paraphrase figures or proper nouns.");
    expect(COMPILE_EXTRACT_RULES).toContain('Return JSON: {"facts": [{"what": ..., "who": [...], "occurred_start": "YYYY-MM-DD|null", "occurred_end": "YYYY-MM-DD|null", "verbatim_span": ...}]}');
  });
});

describe("buildRegionExtractionPrompt", () => {
  it("puts the observation date, known speakers and verbatim region text into the prompt", () => {
    const prompt = buildRegionExtractionPrompt({
      regionText: "D1:2 Melanie: I went to the clinic yesterday.",
      observationDate: "2023-05-08",
      knownSpeakers: ["Melanie", " NVIDIA ", "Melanie"],
    });
    expect(prompt).toContain(COMPILE_EXTRACT_RULES);
    expect(prompt).toContain("\nObservation Date: 2023-05-08\n");
    expect(prompt).toContain("Known speakers/entities: Melanie, NVIDIA");
    expect(prompt.endsWith("Region:\nD1:2 Melanie: I went to the clinic yesterday.")).toBe(true);
  });

  it("omits the speakers line when none are known and keeps Korean region text intact", () => {
    const text = "D1:1 지민: 어제 영화 봤어? 3명이 같이 갔어.";
    const prompt = buildRegionExtractionPrompt({ regionText: text, observationDate: "2023-05-09" });
    expect(prompt).not.toContain("Known speakers/entities:");
    expect(prompt.endsWith(`Region:\n${text}`)).toBe(true);
  });

  it.each(["", "yesterday", "2023-02-30", "2023-13-01", "2023-5-8", "0999-05-08", "2023/05/08"])(
    "fails closed on observation date %j instead of substituting today",
    (observationDate) => {
      expect(() => buildRegionExtractionPrompt({ regionText: "text", observationDate })).toThrow(RangeError);
    },
  );

  it("rejects a non-string region text", () => {
    expect(() => buildRegionExtractionPrompt({ regionText: null as unknown as string, observationDate: "2023-05-08" })).toThrow(TypeError);
  });
});

describe("parseFactsDefensively", () => {
  it("parses the canonical {facts: [...]} object and normalises every field", () => {
    const raw = JSON.stringify({
      facts: [
        { what: "Melanie went to the clinic", who: ["Melanie"], occurred_start: "2023-05-07", occurred_end: null, verbatim_span: "I went to the clinic yesterday" },
        { what: "  Caroline met friends  ", who: "Caroline", occurred_start: "2023-05-09", occurred_end: "2023-05-09", verbatim_span: "I met up with friends last Tuesday." },
      ],
    });
    expect(parseFactsDefensively(raw)).toEqual([
      fact(),
      fact({
        what: "Caroline met friends",
        who: ["Caroline"],
        occurred_start: "2023-05-09",
        occurred_end: "2023-05-09",
        verbatim_span: "I met up with friends last Tuesday.",
      }),
    ]);
  });

  it("unwraps a top-level JSON array and drops non-object entries (Hindsight #2543)", () => {
    const raw = JSON.stringify([
      { what: "Alice joined Acme", who: ["Alice"], occurred_start: "2023-05-08", occurred_end: null, verbatim_span: "Alice joined Acme." },
      "not a fact",
      42,
      null,
      ["nested"],
      { what: "   ", who: ["Nobody"] },
      { who: ["NoWhat"] },
    ]);
    expect(parseFactsDefensively(raw)).toEqual([
      fact({ what: "Alice joined Acme", who: ["Alice"], occurred_start: "2023-05-08", occurred_end: null, verbatim_span: "Alice joined Acme." }),
    ]);
  });

  it("falls back to {memories: [...]} when facts is absent or empty, and prefers non-empty facts", () => {
    const memory = { what: "Assistant recommended the March 12 reminder", who: ["assistant"], verbatim_span: "I'll remind you." };
    expect(parseFactsDefensively(JSON.stringify({ memories: [memory] }))).toEqual([
      fact({ what: "Assistant recommended the March 12 reminder", who: ["assistant"], occurred_start: null, occurred_end: null, verbatim_span: "I'll remind you." }),
    ]);
    expect(parseFactsDefensively(JSON.stringify({ facts: [], memories: [memory] }))).toHaveLength(1);
    const factOne = { what: "From facts", who: ["Alice"] };
    expect(parseFactsDefensively(JSON.stringify({ facts: [factOne], memories: [memory] })).map((f) => f.what)).toEqual(["From facts"]);
  });

  it("unwraps a markdown json fence and a leading BOM", () => {
    const raw = '\uFEFF```json\n{"facts": [{"what": "Fenced fact", "who": ["Alice"], "verbatim_span": "raw"}]}\n```';
    expect(parseFactsDefensively(raw)).toEqual([
      fact({ what: "Fenced fact", who: ["Alice"], occurred_start: null, occurred_end: null, verbatim_span: "raw" }),
    ]);
    expect(parseFactsDefensively("```\n[{\"what\": \"Bare fence\", \"who\": [\"Bob\"]}]\n```")).toEqual([
      fact({ what: "Bare fence", who: ["Bob"], occurred_start: null, occurred_end: null, verbatim_span: "" }),
    ]);
  });

  it.each([
    ["empty string", ""],
    ["whitespace", "   \n\t "],
    ["malformed JSON", "{not json"],
    ["truncated object", '{"facts": [{"what": "x"'],
    ["empty fence", "```json\n```"],
    ["null", "null"],
    ["number", "42"],
    ["string", '"facts"'],
    ["empty object", "{}"],
    ["unsupported items key", '{"items": [{"what": "x"}]}'],
    ["facts is not an array", '{"facts": "nope"}'],
    ["facts is an object", '{"facts": {"what": "x"}}'],
    ["memories is not an array", '{"memories": 5}'],
  ])("returns [] without throwing on %s", (_name, raw) => {
    expect(parseFactsDefensively(raw)).toEqual([]);
  });

  it("returns [] for non-string input", () => {
    expect(parseFactsDefensively(null as unknown as string)).toEqual([]);
    expect(parseFactsDefensively(undefined as unknown as string)).toEqual([]);
  });

  it("normalises who: string to array, trims, dedupes case-insensitively and drops non-strings", () => {
    const raw = JSON.stringify({
      facts: [{ what: "People", who: [" Alice ", "alice", "", 7, null, "Bob"], verbatim_span: "x" }],
    });
    expect(parseFactsDefensively(raw)[0].who).toEqual(["Alice", "Bob"]);
    expect(parseFactsDefensively(JSON.stringify({ facts: [{ what: "Missing who" }] }))[0].who).toEqual([]);
    expect(parseFactsDefensively(JSON.stringify({ facts: [{ what: "Object who", who: { name: "Alice" } }] }))[0].who).toEqual([]);
  });

  it("keeps valid ISO dates and turns invalid or impossible dates into null", () => {
    const parsed = parseFactsDefensively(JSON.stringify({
      facts: [
        { what: "Valid", occurred_start: "2023-05-08", occurred_end: " 2023-05-09 " },
        { what: "Impossible", occurred_start: "2023-02-30", occurred_end: "2023-13-01" },
        { what: "Wrong format", occurred_start: "08/05/2023", occurred_end: "yesterday" },
        { what: "Wrong type", occurred_start: 20230508, occurred_end: null },
        { what: "Out of range", occurred_start: "0999-05-09", occurred_end: "9001-05-09" },
      ],
    }));
    expect(parsed.map((f) => [f.occurred_start, f.occurred_end])).toEqual([
      ["2023-05-08", "2023-05-09"],
      [null, null],
      [null, null],
      [null, null],
      [null, null],
    ]);
  });

  it("keeps verbatim_span byte-for-byte (including newlines and Korean) and defaults a missing span to empty", () => {
    const span = "  Line one\n지민: 3명이 같이 갔어.  ";
    expect(parseFactsDefensively(JSON.stringify({ facts: [{ what: "Fact", verbatim_span: span }] }))[0].verbatim_span).toBe(span);
    expect(parseFactsDefensively(JSON.stringify({ facts: [{ what: "No span", verbatim_span: 123 }] }))[0].verbatim_span).toBe("");
  });

  it("keeps every valid fact without capping at five (late filtering never drops extracted clues)", () => {
    const facts = Array.from({ length: 8 }, (_, index) => ({ what: `Fact ${index}`, who: ["Alice"], verbatim_span: `span ${index}` }));
    expect(parseFactsDefensively(JSON.stringify({ facts }))).toHaveLength(8);
  });
});

describe("buildExpandedIndexKeys", () => {
  const facts: NarrativeFact[] = [
    fact({ what: "Melanie went to the clinic", who: ["Melanie"], occurred_start: "2023-05-07" }),
    fact({ what: "She received 3 shots", who: ["Melanie", "NVIDIA"], occurred_start: null, occurred_end: null }),
  ];

  it("expands only the index text and keeps the reader payload verbatim", () => {
    const keys = buildExpandedIndexKeys(REGION, facts);
    expect(keys.index_text_for_bm25_and_bge_m3).toBe(
      `${REGION.verbatim_text}\n[KEYS] Melanie went to the clinic [2023-05-07] (Melanie) | She received 3 shots [] (Melanie, NVIDIA)`,
    );
    expect(keys.reader_payload_text).toBe(REGION.verbatim_text);
    expect(keys.reader_payload_text).not.toContain("[KEYS]");
    expect(keys.pageNumber1).toBe(4);
    expect(keys.bbox1000).toEqual([120, 240, 880, 360]);
    expect(keys.sourceVersionId).toBe(REGION.sourceVersionId);
  });

  it("leaves the index text equal to the verbatim text when there are no usable facts", () => {
    for (const empty of [[], [fact({ what: "   " })]] as NarrativeFact[][]) {
      const keys = buildExpandedIndexKeys(REGION, empty);
      expect(keys.index_text_for_bm25_and_bge_m3).toBe(REGION.verbatim_text);
      expect(keys.reader_payload_text).toBe(REGION.verbatim_text);
    }
  });

  it("keeps null provenance and copies the bbox instead of aliasing it", () => {
    const region: LateFilterRegion = { ...REGION, pageNumber1: null, bbox1000: [1, 2, 3, 4] };
    const keys = buildExpandedIndexKeys(region, []);
    expect(keys.pageNumber1).toBeNull();
    expect(keys.bbox1000).toEqual([1, 2, 3, 4]);
    expect(keys.bbox1000).not.toBe(region.bbox1000);
    expect(buildExpandedIndexKeys({ ...REGION, bbox1000: null }, []).bbox1000).toBeNull();
  });

  it("preserves long verbatim text without truncation or paraphrase", () => {
    const long = `${"financial figure 478,834 USD. ".repeat(600)}`;
    const keys = buildExpandedIndexKeys({ ...REGION, verbatim_text: long }, facts);
    expect(keys.reader_payload_text).toBe(long);
    expect(keys.index_text_for_bm25_and_bge_m3.startsWith(long)).toBe(true);
    expect(keys.index_text_for_bm25_and_bge_m3.endsWith("[KEYS] Melanie went to the clinic [2023-05-07] (Melanie) | She received 3 shots [] (Melanie, NVIDIA)")).toBe(true);
  });

  it("does not mutate the region or facts", () => {
    const frozenRegion = Object.freeze({ ...REGION, bbox1000: Object.freeze([120, 240, 880, 360]) as unknown as [number, number, number, number] });
    const frozenFacts = Object.freeze([Object.freeze(fact())]);
    const before = JSON.stringify([frozenRegion, frozenFacts]);
    buildExpandedIndexKeys(frozenRegion as LateFilterRegion, frozenFacts as readonly NarrativeFact[]);
    expect(JSON.stringify([frozenRegion, frozenFacts])).toBe(before);
  });

  it("throws a TypeError when verbatim_text is missing or not a string", () => {
    expect(() => buildExpandedIndexKeys({ ...REGION, verbatim_text: undefined as unknown as string }, [])).toThrow(TypeError);
    expect(() => buildExpandedIndexKeys(null as unknown as LateFilterRegion, [])).toThrow(TypeError);
  });
});

describe("preserveDualRoleSpeakers", () => {
  it("replaces generic placeholders with the region's explicit named speaker", () => {
    expect(preserveDualRoleSpeakers([fact({ who: ["user"] })], "Alice")[0].who).toEqual(["Alice"]);
    expect(preserveDualRoleSpeakers([fact({ who: ["the user", "NVIDIA"] })], "Alice")[0].who).toEqual(["Alice", "NVIDIA"]);
    expect(preserveDualRoleSpeakers([fact({ who: ["Alice", "user"] })], "Alice")[0].who).toEqual(["Alice"]);
    expect(preserveDualRoleSpeakers([fact({ who: [] })], "Alice")[0].who).toEqual(["Alice"]);
  });

  it("keeps role speakers and falls back to them when who is empty (assistant turns keep attribution)", () => {
    expect(preserveDualRoleSpeakers([fact({ who: [] })], "assistant")[0].who).toEqual(["assistant"]);
    expect(preserveDualRoleSpeakers([fact({ who: ["Caroline"] })], "assistant")[0].who).toEqual(["Caroline"]);
    expect(preserveDualRoleSpeakers([fact({ who: [] })], "user")[0].who).toEqual(["user"]);
  });

  it("leaves facts untouched when no speaker is known and never mutates inputs", () => {
    const input = Object.freeze([Object.freeze(fact({ who: ["Caroline"] }))]) as readonly NarrativeFact[];
    expect(preserveDualRoleSpeakers(input, undefined)).toEqual([fact({ who: ["Caroline"] })]);
    expect(preserveDualRoleSpeakers(input, "   ")).toEqual([fact({ who: ["Caroline"] })]);
    expect(input[0].who).toEqual(["Caroline"]);
  });

  it("recognises generic role placeholders case-insensitively", () => {
    for (const name of ["user", " The User ", "ASSISTANT", "ai", "speaker", "unknown"]) {
      expect(isGenericSpeakerName(name)).toBe(true);
    }
    for (const name of ["Alice", "Melanie", "NVIDIA", ""]) {
      expect(isGenericSpeakerName(name)).toBe(false);
    }
  });
});

describe("compileDualRoleTurnRegions", () => {
  it("keeps both user and assistant turns from a LongMemEval transcript with deterministic ids", () => {
    const turns = parseConversationTurns({
      format: "longmemeval",
      sessionId: "session-a",
      sessionDate: "2023/05/08 (Mon) 02:21",
      text: "user: My sister's birthday is on 12 March.\nassistant: I will remind you before 12 March.",
    });
    const regions = compileDualRoleTurnRegions(turns);
    expect(regions).toEqual([
      {
        regionId: "conversation:0:session-a:session-a:1",
        sessionId: "session-a",
        turnId: "session-a:1",
        ordinal: 0,
        speaker: "user",
        role: "user",
        observationDate: "2023-05-08",
        verbatim_text: "My sister's birthday is on 12 March.",
      },
      {
        regionId: "conversation:1:session-a:session-a:2",
        sessionId: "session-a",
        turnId: "session-a:2",
        ordinal: 1,
        speaker: "assistant",
        role: "assistant",
        observationDate: "2023-05-08",
        verbatim_text: "I will remind you before 12 March.",
      },
    ]);
    expect(compileDualRoleTurnRegions(turns, { idPrefix: "lme" })[1].regionId).toBe("lme:1:session-a:session-a:2");
    expect(compileDualRoleTurnRegions(turns)).toEqual(regions);
  });

  it("keeps assistant-only turns and every named-speaker turn from a LoCoMo transcript", () => {
    const locomo = [
      "# Conversation 0 — Caroline and Melanie",
      "## Session 1 — 1:56 pm on 8 May, 2023",
      "D1:1 Caroline: Hey Mel! Good to see you!",
      "D1:2 Melanie: I went to the clinic yesterday: 3 shots, ouch.",
      "## Session 2 — 9:40 am on 15 May, 2023",
      "D2:1 Caroline: I met up with friends last Tuesday.",
    ].join("\n");
    const regions = compileDualRoleTurnRegions(parseConversationTurns({ format: "locomo", text: locomo }));
    expect(regions).toHaveLength(3);
    expect(regions.map((region) => [region.turnId, region.speaker, region.role, region.observationDate])).toEqual([
      ["D1:1", "Caroline", "named", "2023-05-08"],
      ["D1:2", "Melanie", "named", "2023-05-08"],
      ["D2:1", "Caroline", "named", "2023-05-15"],
    ]);
    expect(new Set(regions.map((region) => region.regionId)).size).toBe(3);
    expect(regions[1].verbatim_text).toBe("I went to the clinic yesterday: 3 shots, ouch.");

    const assistantOnly = compileDualRoleTurnRegions(parseConversationTurns({
      format: "longmemeval",
      sessionId: "s1",
      sessionDate: "2023-05-08",
      text: "assistant: The meeting moved to Thursday.",
    }));
    expect(assistantOnly.map((region) => [region.role, region.verbatim_text])).toEqual([["assistant", "The meeting moved to Thursday."]]);
  });

  it("returns [] for an empty turn list", () => {
    expect(compileDualRoleTurnRegions([])).toEqual([]);
  });
});

describe("compileLateFilteredRegion", () => {
  it("compiles a parsed extraction into an expanded index text and verbatim reader payload", () => {
    const raw = JSON.stringify({
      facts: [{ what: "Melanie went to the clinic yesterday", who: ["Melanie"], occurred_start: "2023-05-07", occurred_end: null, verbatim_span: "I went to the clinic yesterday" }],
    });
    const compiled = compileLateFilteredRegion(REGION, raw);
    expect(compiled.extraction).toBe("parsed");
    expect(compiled.facts).toEqual([fact({ what: "Melanie went to the clinic yesterday" })]);
    expect(compiled.index_text_for_bm25_and_bge_m3).toBe(
      `${REGION.verbatim_text}\n[KEYS] Melanie went to the clinic yesterday [2023-05-07] (Melanie)`,
    );
    expect(compiled.reader_payload_text).toBe(REGION.verbatim_text);
    expect(compiled.pageNumber1).toBe(4);
    expect(compiled.bbox1000).toEqual([120, 240, 880, 360]);
    expect(compiled.sourceVersionId).toBe(REGION.sourceVersionId);
  });

  it("accepts a top-level JSON list and a memories key without dropping the region's clues", () => {
    const list = compileLateFilteredRegion(REGION, JSON.stringify([{ what: "Clinic visit: 3 shots", who: ["Melanie"] }]));
    expect(list.extraction).toBe("parsed");
    expect(list.facts.map((f) => f.what)).toEqual(["Clinic visit: 3 shots"]);
    expect(list.index_text_for_bm25_and_bge_m3).toContain("[KEYS] Clinic visit: 3 shots [] (Melanie)");

    const memories = compileLateFilteredRegion(REGION, JSON.stringify({ memories: [{ what: "Remembered: 3 shots", who: ["Melanie"] }] }));
    expect(memories.extraction).toBe("parsed");
    expect(memories.facts.map((f) => f.what)).toEqual(["Remembered: 3 shots"]);
  });

  it("fails open on malformed JSON: verbatim text stays in both index and reader, extraction is malformed", () => {
    const compiled = compileLateFilteredRegion(REGION, "{broken json");
    expect(compiled.extraction).toBe("malformed");
    expect(compiled.facts).toEqual([]);
    expect(compiled.index_text_for_bm25_and_bge_m3).toBe(REGION.verbatim_text);
    expect(compiled.reader_payload_text).toBe(REGION.verbatim_text);
    expect(compiled.pageNumber1).toBe(4);
  });

  it("reports an empty extraction when valid JSON carries no usable facts", () => {
    const compiled = compileLateFilteredRegion(REGION, JSON.stringify({ facts: [] }));
    expect(compiled.extraction).toBe("empty");
    expect(compiled.facts).toEqual([]);
    expect(compiled.index_text_for_bm25_and_bge_m3).toBe(REGION.verbatim_text);
    expect(compiled.reader_payload_text).toBe(REGION.verbatim_text);
  });

  it("applies named-speaker preservation to the expanded keys when the model says 'user'", () => {
    const region: LateFilterRegion = {
      ...REGION,
      speaker: "Melanie",
      verbatim_text: "D1:2 Melanie: I went to the clinic yesterday: 3 shots, ouch.",
    };
    const raw = JSON.stringify({
      facts: [{ what: "Melanie went to the clinic yesterday", who: ["user"], occurred_start: "2023-05-07", occurred_end: null, verbatim_span: "I went to the clinic yesterday" }],
    });
    const compiled = compileLateFilteredRegion(region, raw);
    expect(compiled.facts[0].who).toEqual(["Melanie"]);
    expect(compiled.index_text_for_bm25_and_bge_m3).toBe(
      `${region.verbatim_text}\n[KEYS] Melanie went to the clinic yesterday [2023-05-07] (Melanie)`,
    );
    expect(compiled.reader_payload_text).toBe(region.verbatim_text);
    expect(compiled.index_text_for_bm25_and_bge_m3).not.toContain("[KEYS] Melanie went to the clinic yesterday [2023-05-07] (user)");
  });

  it("keeps assistant attribution for empty who on an assistant turn", () => {
    const region: LateFilterRegion = { ...REGION, speaker: "assistant", verbatim_text: "assistant: I will remind you before 12 March." };
    const compiled = compileLateFilteredRegion(region, JSON.stringify({ facts: [{ what: "Reminder promised before 12 March" }] }));
    expect(compiled.facts[0].who).toEqual(["assistant"]);
    expect(compiled.index_text_for_bm25_and_bge_m3).toContain("Reminder promised before 12 March [] (assistant)");
  });

  it("never truncates or alters a long verbatim reader payload", () => {
    const long = "Section 3.2 Payment Terms. ".repeat(700);
    const compiled = compileLateFilteredRegion({ ...REGION, verbatim_text: long }, JSON.stringify([{ what: "Payment terms", who: ["Acme"] }]));
    expect(compiled.reader_payload_text).toBe(long);
    expect(compiled.index_text_for_bm25_and_bge_m3).toBe(`${long}\n[KEYS] Payment terms [] (Acme)`);
  });
});
