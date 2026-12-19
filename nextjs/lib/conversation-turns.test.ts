import { describe, expect, it } from "vitest";
import { ConversationTurnsError, parseConversationTurns, parseSessionDate } from "./conversation-turns";
import { resolveRelativeDate } from "./relative-date";

// Shape written by tavonel-benchmarks/runs_20261213/prep.py (locomo()), real-style LoCoMo lines.
const LOCOMO = [
  "# Conversation 0 — Caroline and Melanie",
  "## Session 1 — 1:56 pm on 8 May, 2023",
  "D1:1 Caroline: Hey Mel! Good to see you! How have you been?",
  "D1:2 Melanie: Hey Caroline! I went to the clinic yesterday: 3 shots, ouch.",
  "",
  "## Session 2 — 9:40 am on 15 May, 2023",
  "D2:1 Caroline: I met up with friends last Tuesday.",
].join("\n");

const KO = [
  "# Conversation 3 — 지민 and 서연",
  "## Session 1 — 2023년 5월 9일",
  "D1:1 지민: 어제 영화 봤어? 3명이 같이 갔어.",
  "D1:2 서연: 응, 지난주 화요일에 예약했어.",
].join("\n");

describe("parseConversationTurns: locomo", () => {
  it("parses sessions, dates, turn ids, speakers, text and document-order ordinals", () => {
    expect(parseConversationTurns({ format: "locomo", text: LOCOMO })).toEqual([
      { sessionId: "session_1", sessionDate: "2023-05-08", turnId: "D1:1", speaker: "Caroline", text: "Hey Mel! Good to see you! How have you been?", ordinal: 0 },
      { sessionId: "session_1", sessionDate: "2023-05-08", turnId: "D1:2", speaker: "Melanie", text: "Hey Caroline! I went to the clinic yesterday: 3 shots, ouch.", ordinal: 1 },
      { sessionId: "session_2", sessionDate: "2023-05-15", turnId: "D2:1", speaker: "Caroline", text: "I met up with friends last Tuesday.", ordinal: 2 },
    ]);
  });

  it("parses Korean speakers, headings and text, and accepts hyphen / en dash headings and CRLF", () => {
    const turns = parseConversationTurns({ format: "locomo", text: KO });
    expect(turns.map((t) => [t.turnId, t.speaker, t.sessionDate])).toEqual([["D1:1", "지민", "2023-05-09"], ["D1:2", "서연", "2023-05-09"]]);
    expect(turns[0].text).toBe("어제 영화 봤어? 3명이 같이 갔어.");
    const dashes = "## Session 1 - 8 May 2023\r\nD1:1 A: x\r\n## Session 2 – May 9, 2023\r\nD2:1 B: y";
    expect(parseConversationTurns({ format: "locomo", text: dashes }).map((t) => t.sessionDate)).toEqual(["2023-05-08", "2023-05-09"]);
  });

  it("accepts bare session headings without the markdown prefix", () => {
    const bare = [
      "Session 5 — 9:52 am on 12 April, 2022",
      "D5:1 James: I adopted a pup from a shelter in Stamford last week.",
      "Session 6 - 8:00 am on 19 April, 2022",
      "D6:1 James: I named it Ned.",
    ].join("\n");
    expect(parseConversationTurns({ format: "locomo", text: bare })).toEqual([
      { sessionId: "session_5", sessionDate: "2022-04-12", turnId: "D5:1", speaker: "James", text: "I adopted a pup from a shelter in Stamford last week.", ordinal: 0 },
      { sessionId: "session_6", sessionDate: "2022-04-19", turnId: "D6:1", speaker: "James", text: "I named it Ned.", ordinal: 1 },
    ]);
  });

  it("feeds a session date straight into relative-date as the anchor", () => {
    const [, , third] = parseConversationTurns({ format: "locomo", text: LOCOMO });
    expect(resolveRelativeDate("last Tuesday", third.sessionDate)).toMatchObject({ start: "2023-05-09", endExclusive: "2023-05-10" });
  });

  it("joins continuation lines onto the previous turn", () => {
    const text = "## Session 1 - 8 May 2023\nD1:1 Ann: first line\nsecond line\n\nthird line\nD1:2 Bob: ok";
    const turns = parseConversationTurns({ format: "locomo", text });
    expect(turns[0].text).toBe("first line\nsecond line\nthird line");
    expect(turns[1].ordinal).toBe(1);
  });

  it.each([
    ["no date", "## Session 1 - \nD1:1 A: x"],
    ["unparseable date", "## Session 1 - sometime in spring\nD1:1 A: x"],
    ["impossible date", "## Session 1 - 1:56 pm on 30 February, 2023\nD1:1 A: x"],
    ["unknown month", "## Session 1 - 8 Smarch 2023\nD1:1 A: x"],
    ["year out of range", "## Session 1 - 8 May 0023\nD1:1 A: x"],
    ["trailing junk after the date", "## Session 1 - 8 May 2023 maybe\nD1:1 A: x"],
    ["non-numeric session", "## Session one - 8 May 2023\nD1:1 A: x"],
    ["duplicate session", "## Session 1 - 8 May 2023\nD1:1 A: x\n## Session 1 - 9 May 2023\nD1:2 A: y"],
    ["turn session disagrees with heading", "## Session 2 - 8 May 2023\nD1:1 A: x"],
    ["turn before any heading", "D1:1 A: x\n## Session 1 - 8 May 2023"],
    ["stray text after a heading", "## Session 1 - 8 May 2023\nnot a turn"],
    ["no turns at all", "## Session 1 - 8 May 2023"],
    ["empty input", ""],
  ])("fails closed: %s", (_name, text) => {
    expect(() => parseConversationTurns({ format: "locomo", text })).toThrow(ConversationTurnsError);
  });

  it("reports the line number and never substitutes today", () => {
    try {
      parseConversationTurns({ format: "locomo", text: "# T\n## Session 1 - 8 May 2023\nD1:1 A: x\n## Session 2 - someday\nD2:1 A: y" });
      throw new Error("expected a throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ConversationTurnsError);
      expect((error as ConversationTurnsError).line).toBe(4);
      expect((error as Error).message).toMatch(/malformed session date for session 2/);
    }
  });
});

describe("parseConversationTurns: longmemeval", () => {
  it("parses one session per call with role speakers, generated turn ids and the caller's date", () => {
    const turns = parseConversationTurns({
      format: "longmemeval",
      sessionId: "answer_4be1b6b4_2",
      sessionDate: "2023/05/20 (Sat) 02:21",
      text: "user: I bought 2 guitars last week.\nassistant: Nice! Which ones?\nuser: A Fender and a Gibson.\nBoth used.",
    });
    expect(turns).toEqual([
      { sessionId: "answer_4be1b6b4_2", sessionDate: "2023-05-20", turnId: "answer_4be1b6b4_2:1", speaker: "user", text: "I bought 2 guitars last week.", ordinal: 0 },
      { sessionId: "answer_4be1b6b4_2", sessionDate: "2023-05-20", turnId: "answer_4be1b6b4_2:2", speaker: "assistant", text: "Nice! Which ones?", ordinal: 1 },
      { sessionId: "answer_4be1b6b4_2", sessionDate: "2023-05-20", turnId: "answer_4be1b6b4_2:3", speaker: "user", text: "A Fender and a Gibson.\nBoth used.", ordinal: 2 },
    ]);
  });

  it("handles a Korean session", () => {
    const [first] = parseConversationTurns({ format: "longmemeval", sessionId: "ko-1", sessionDate: "2023년 5월 20일", text: "user: 지난주에 기타 2대를 샀어요." });
    expect(first).toMatchObject({ speaker: "user", sessionDate: "2023-05-20", text: "지난주에 기타 2대를 샀어요." });
  });

  it.each([
    ["malformed date", { sessionId: "s1", sessionDate: "last Saturday", text: "user: hi" }],
    ["empty date", { sessionId: "s1", sessionDate: "", text: "user: hi" }],
    ["bad session id", { sessionId: "../x", sessionDate: "2023-05-20", text: "user: hi" }],
    ["text before any role", { sessionId: "s1", sessionDate: "2023-05-20", text: "hello\nuser: hi" }],
    ["no turns", { sessionId: "s1", sessionDate: "2023-05-20", text: "\n" }],
  ])("fails closed: %s", (_name, rest) => {
    expect(() => parseConversationTurns({ format: "longmemeval", ...rest })).toThrow(ConversationTurnsError);
  });
});

describe("parseConversationTurns: format is explicit", () => {
  it("rejects an unknown format instead of sniffing", () => {
    expect(() => parseConversationTurns({ format: "auto", text: LOCOMO } as never)).toThrow(/unknown conversation format/);
  });

  it("does not read a LongMemEval session as LoCoMo or the reverse", () => {
    expect(() => parseConversationTurns({ format: "locomo", text: "user: hi" })).toThrow(ConversationTurnsError);
    expect(() => parseConversationTurns({ format: "longmemeval", sessionId: "s", sessionDate: "2023-05-20", text: LOCOMO })).toThrow(ConversationTurnsError);
  });

  it("is pure: the same input gives the same output", () => {
    const a = parseConversationTurns({ format: "locomo", text: LOCOMO });
    expect(parseConversationTurns({ format: "locomo", text: LOCOMO })).toEqual(a);
  });
});

describe("parseSessionDate", () => {
  it.each([
    ["1:56 pm on 8 May, 2023", "2023-05-08"],
    ["12:05 am on 1 Jan, 2024", "2024-01-01"],
    ["8 May 2023", "2023-05-08"],
    ["May 8, 2023", "2023-05-08"],
    ["May 8th, 2023", "2023-05-08"],
    ["2023-05-08", "2023-05-08"],
    ["2023-05-08T13:56:00Z", "2023-05-08"],
    ["2023-05-08 13:56", "2023-05-08"],
    ["2023/05/20 (Sat) 02:21", "2023-05-20"],
    ["2024년 2월 29일", "2024-02-29"],
    ["2024－02－29", "2024-02-29"], // full-width hyphens fold through NFKC
    ["2023-02-29", null],
    ["2023/05-20", null],
    ["yesterday", null],
    ["", null],
    ["8 May", null],
  ])("%s -> %s", (raw, expected) => {
    expect(parseSessionDate(raw)).toBe(expected);
  });
});
