import { describe, expect, it } from "vitest";
import { dateChannel } from "./sota-wiring";
import {
  expandTemporalWindows,
  normalizeAnchorDate,
  propagateReferenceDates,
  resolveTemporalAnchor,
} from "./temporal-anchor";
import { parseQueryTimeRange } from "./temporal-rerank";

// Fixtures mirror real LongMemEval-S temporal rows (question ids in comments); no model, no network.

describe("normalizeAnchorDate", () => {
  it("accepts ISO and every session-date shape, dropping weekday and time", () => {
    expect(normalizeAnchorDate("2023-03-25")).toBe("2023-03-25");
    expect(normalizeAnchorDate("2023/03/25 (Sat) 17:18")).toBe("2023-03-25");
    expect(normalizeAnchorDate("March 25, 2023")).toBe("2023-03-25");
    expect(normalizeAnchorDate("  2023/03/25  ")).toBe("2023-03-25");
  });

  it("fails closed: garbage, impossible days and non-strings are null, never today", () => {
    expect(normalizeAnchorDate("yesterday")).toBeNull();
    expect(normalizeAnchorDate("2023/02/30 (Thu) 01:00")).toBeNull();
    expect(normalizeAnchorDate("")).toBeNull();
    expect(normalizeAnchorDate(undefined)).toBeNull();
    expect(normalizeAnchorDate(20230325)).toBeNull();
  });
});

describe("resolveTemporalAnchor", () => {
  it("prefers the question's own date over the run-level configured anchor and flags disagreement", () => {
    expect(resolveTemporalAnchor({ questionDate: "2023/03/25 (Sat) 17:18", configuredAnchor: "2023-01-01" })).toEqual({
      anchorDate: "2023-03-25", source: "questionDate", disagreement: true, ignoredConfiguredAnchor: "2023-01-01",
    });
    expect(resolveTemporalAnchor({ questionDate: "2023-03-25", configuredAnchor: "2023-03-25" })).toEqual({
      anchorDate: "2023-03-25", source: "questionDate", disagreement: false, ignoredConfiguredAnchor: null,
    });
  });

  it("falls back to the configured anchor only when the question date is absent or unparseable", () => {
    expect(resolveTemporalAnchor({ questionDate: null, configuredAnchor: "2023-01-01" }).source).toBe("configured");
    expect(resolveTemporalAnchor({ questionDate: "last Tuesday", configuredAnchor: "2023-01-01" }).anchorDate).toBe("2023-01-01");
    expect(resolveTemporalAnchor({})).toEqual({ anchorDate: null, source: "none", disagreement: false, ignoredConfiguredAnchor: null });
  });
});

describe("parseQueryTimeRange with a raw LongMemEval question date", () => {
  it("resolves relative expressions instead of silently dropping the anchor", () => {
    // gpt4_8279ba03: asked 2023/03/25, "10 days ago" is 2023-03-15.
    expect(parseQueryTimeRange("What kitchen appliance did I buy 10 days ago?", "2023/03/25 (Sat) 18:26"))
      .toEqual({ start: "2023-03-15", endExclusive: "2023-03-16" });
    expect(parseQueryTimeRange("What kitchen appliance did I buy 10 days ago?", "not a date")).toBeNull();
  });
});

describe("propagateReferenceDates", () => {
  const header = "Session date: 2023/03/15 (Wed) 10:00\nSession ID: s1\n\nuser: hi";
  it("hands the header's date to later chunks of the same document only", () => {
    const dates = propagateReferenceDates([
      { id: "a2", documentId: "A", order: 2, text: "user: I bought a smoker today." },
      { id: "a1", documentId: "A", order: 1, text: header },
      { id: "b1", documentId: "B", order: 1, text: "user: no header at all" },
      { id: "a3", documentId: "A", order: 3, text: "assistant: nice" },
    ]);
    expect(dates.get("a1")).toBe("2023-03-15");
    expect(dates.get("a2")).toBe("2023-03-15");
    expect(dates.get("a3")).toBe("2023-03-15");
    expect(dates.get("b1")).toBeNull();
  });

  it("an own header wins and later chunks follow the newest heading; a chunk before any heading stays null", () => {
    const dates = propagateReferenceDates([
      { id: "c0", documentId: "C", order: 0, text: "user: before any heading" },
      { id: "c1", documentId: "C", order: 1, text: "Session date: 2023-01-10\nuser: a" },
      { id: "c2", documentId: "C", order: 2, text: "Session date: 2023-02-20\nuser: b" },
      { id: "c3", documentId: "C", order: 3, text: "user: c" },
    ]);
    expect(dates.get("c0")).toBeNull();
    expect(dates.get("c1")).toBe("2023-01-10");
    expect(dates.get("c2")).toBe("2023-02-20");
    expect(dates.get("c3")).toBe("2023-02-20");
  });

  it("accepts a pre-hydrated date in any session-date shape", () => {
    const dates = propagateReferenceDates([
      { id: "d1", documentId: "D", order: 1, text: "user: x", referenceDate: "2023/05/20 (Sat) 02:21" },
      { id: "d2", documentId: "D", order: 2, text: "user: y" },
    ]);
    expect(dates.get("d1")).toBe("2023-05-20");
    expect(dates.get("d2")).toBe("2023-05-20");
  });
});

describe("expandTemporalWindows", () => {
  const windows = (text: string, anchor: string) => expandTemporalWindows(text, anchor).map(({ start, endExclusive, approximate }) => ({ start, endExclusive, approximate }));

  it("keeps an interval for vague counts (9a707b82: a couple of days before 2022-04-12)", () => {
    expect(windows("I mentioned cooking something for my friend a couple of days ago.", "2022-04-12"))
      .toEqual([{ start: "2022-04-09", endExclusive: "2022-04-12", approximate: true }]);
    expect(windows("a few weeks ago", "2023-03-29")).toEqual([{ start: "2023-03-01", endExclusive: "2023-03-22", approximate: true }]);
  });

  it("resolves a bare month to its most recent occurrence at or before the anchor (gpt4_45189cb4)", () => {
    expect(windows("What is the order of the sports events I watched in January?", "2023-01-30"))
      .toEqual([{ start: "2023-01-01", endExclusive: "2023-02-01", approximate: false }]);
    expect(windows("what did I do in December", "2023-03-02")).toEqual([{ start: "2022-12-01", endExclusive: "2023-01-01", approximate: false }]);
  });

  it("leaves month-year, the modal verb 'may', and unrelated text alone", () => {
    expect(windows("what happened in January 2023", "2023-03-02")).toEqual([]);
    expect(windows("things that may happen in the future", "2023-03-02")).toEqual([]);
    expect(windows("what did I do in may", "2023-03-02")).toEqual([]);
    expect(windows("what did I do in May", "2023-03-02")).toEqual([{ start: "2022-05-01", endExclusive: "2022-06-01", approximate: false }]);
  });

  it("resolves fixed-date holidays to their last occurrence (gpt4_f420262d: Valentine's Day)", () => {
    expect(windows("What was the airline that I flied with on Valentine's day?", "2023-03-02"))
      .toEqual([{ start: "2023-02-14", endExclusive: "2023-02-15", approximate: false }]);
    expect(windows("gifts at Christmas", "2023-03-02")).toEqual([{ start: "2022-12-25", endExclusive: "2022-12-26", approximate: false }]);
  });

  it("resolves a trailing window that includes the anchor day (gpt4_7f6b06db: past three months)", () => {
    expect(windows("the three trips I took in the past three months", "2023-06-01"))
      .toEqual([{ start: "2023-03-01", endExclusive: "2023-06-02", approximate: true }]);
    expect(windows("what did I read in the last 2 weeks", "2023-06-01"))
      .toEqual([{ start: "2023-05-18", endExclusive: "2023-06-02", approximate: true }]);
  });

  it("count-less and one-unit trailing windows: relative-date.ts rejects them, so nothing else resolves them (3a704032, gpt4_5501fe77, 2ce6a0f2)", () => {
    const week = [{ start: "2023-05-25", endExclusive: "2023-06-02", approximate: true }];
    expect(windows("in the past 1 week", "2023-06-01")).toEqual(week);
    expect(windows("in the past week", "2023-06-01")).toEqual(week);
    expect(windows("over the last week", "2023-06-01")).toEqual(week);
    expect(windows("How many plants did I acquire in the last month?", "2023-05-30"))
      .toEqual([{ start: "2023-04-30", endExclusive: "2023-05-31", approximate: true }]);
    expect(windows("Which store did I spend the most at in the past month?", "2023-03-08"))
      .toEqual([{ start: "2023-02-08", endExclusive: "2023-03-09", approximate: true }]);
    expect(windows("what changed during the last year", "2023-03-08"))
      .toEqual([{ start: "2022-03-08", endExclusive: "2023-03-09", approximate: true }]);
    expect(windows("I have been running for the past month", "2023-03-08"))
      .toEqual([{ start: "2023-02-08", endExclusive: "2023-03-09", approximate: true }]);
  });

  it("vague trailing counts keep the generous end of the range (36b9f61e, 2e6d26dc, gpt4_15e38248)", () => {
    expect(windows("how much did I spend in the past few months?", "2023-05-30"))
      .toEqual([{ start: "2023-01-30", endExclusive: "2023-05-31", approximate: true }]);
    expect(windows("babies born in the last few months", "2023-05-13"))
      .toEqual([{ start: "2023-01-13", endExclusive: "2023-05-14", approximate: true }]);
    expect(windows("in the past couple of weeks", "2023-06-01")).toEqual([{ start: "2023-05-11", endExclusive: "2023-06-02", approximate: true }]);
    expect(windows("in the past several days", "2023-06-10")).toEqual([{ start: "2023-06-05", endExclusive: "2023-06-11", approximate: true }]);
  });

  it("clamps a month/year shift to the target month's last day instead of rolling into the next month", () => {
    // Anchors on the 29th-31st are common (LME runs end 2023-05-30): Feb has no 30th, and
    // Date.UTC(2023, 1, 30) is Mar 2, which would silently drop Feb 28 - Mar 1 from the window.
    expect(windows("in the past three months", "2023-05-30")).toEqual([{ start: "2023-02-28", endExclusive: "2023-05-31", approximate: true }]);
    expect(windows("in the past month", "2023-03-31")).toEqual([{ start: "2023-02-28", endExclusive: "2023-04-01", approximate: true }]);
    expect(windows("in the past year", "2024-02-29")).toEqual([{ start: "2023-02-28", endExclusive: "2024-03-01", approximate: true }]);
    expect(windows("in the past 2 months", "2023-12-31")).toEqual([{ start: "2023-10-31", endExclusive: "2024-01-01", approximate: true }]);
  });

  it("fails closed on trailing look-alikes: a position, a possessive, no preposition, an article, a one-day or huge count", () => {
    expect(windows("what happened in the last week of my trip", "2023-06-01")).toEqual([]);
    expect(windows("in the last month of my lease", "2023-06-01")).toEqual([]);
    expect(windows("the last month's budget", "2023-06-01")).toEqual([]);
    expect(windows("the past week was busy", "2023-06-01")).toEqual([]);
    expect(windows("in the past a week", "2023-06-01")).toEqual([]);
    expect(windows("in the past 1 day", "2023-06-01")).toEqual([]);
    expect(windows("in the past 90 days", "2023-06-01")).toEqual([]);
    expect(windows("in the past few minutes", "2023-06-01")).toEqual([]);
  });

  it("resolves last weekend to Saturday-Sunday of the previous Mon-Sun week (gpt4_45189cb4 turn, spoken 2023-01-22)", () => {
    expect(windows("We watched the Chiefs game last weekend.", "2023-01-22"))
      .toEqual([{ start: "2023-01-14", endExclusive: "2023-01-16", approximate: true }]);
  });

  it("throws on a malformed anchor instead of defaulting to today", () => {
    expect(() => expandTemporalWindows("in January", "2023/01/30")).toThrow();
  });
});

describe("dateChannel extended (session-date propagation + today)", () => {
  // gpt4_8279ba03: asked 2023/03/25, "10 days ago" = 2023-03-15; the smoker is bought "today" on Mar 15.
  const question = "What kitchen appliance did I buy 10 days ago?";
  const anchor = normalizeAnchorDate("2023/03/25 (Sat) 18:26")!;
  const units = [
    { id: "headerless-today", text: "user: I finally bought a smoker today.", referenceDate: "2023-03-15" },
    { id: "same-day-no-event", text: "user: tell me about pizza dough.", referenceDate: "2023-03-15" },
    { id: "other-day-today", text: "user: I bought a blender today.", referenceDate: "2023-03-02" },
    { id: "orphan", text: "user: I bought a smoker today." },
  ];
  const lexical = new Map([["orphan", 1], ["other-day-today", 2], ["same-day-no-event", 3], ["headerless-today", 4]]);

  it("without an explicit reference date a chunk's 'today' resolves to nothing; with it, to the session date", () => {
    const channel = dateChannel(question, anchor, units, lexical);
    expect(channel.mode).toBe("range");
    expect(channel.matchedUnitIds).toEqual(["headerless-today"]);
  });

  it("extended mode adds the session-date tier after explicit mentions, never before", () => {
    const channel = dateChannel(question, anchor, units, lexical, { extended: true, sessionTier: true });
    expect(channel.matchedUnitIds).toEqual(["headerless-today", "same-day-no-event"]);
    // Without the opt-in, extended mode still resolves 'today' through the propagated date but adds no second tier.
    expect(dateChannel(question, anchor, units, lexical, { extended: true }).matchedUnitIds).toEqual(["headerless-today"]);
    expect(channel.matchedUnitIds).not.toContain("other-day-today");
    expect(channel.matchedUnitIds).not.toContain("orphan");
  });

  it("default behaviour is byte-identical with and without the options argument", () => {
    expect(dateChannel(question, anchor, units, lexical)).toEqual(dateChannel(question, anchor, units, lexical, {}));
    expect(dateChannel(question, anchor, units, lexical, { extended: false }).matchedUnitIds).toEqual(["headerless-today"]);
  });

  it("window question: a session inside 'in January' is credited by its own date (gpt4_45189cb4)", () => {
    const channel = dateChannel(
      "What is the order of the sports events I watched in January?",
      "2023-01-30",
      [
        { id: "jan22-chiefs", text: "user: We watched the Chiefs game last weekend.", referenceDate: "2023-01-22" },
        { id: "jan05-quiet", text: "user: any tips for budgeting?", referenceDate: "2023-01-05" },
        { id: "feb14", text: "user: we went bowling last weekend.", referenceDate: "2023-02-14" },
      ],
      new Map(),
      { extended: true, sessionTier: true },
    );
    expect(channel.ranges.map((range) => range.matchedText)).toContain("in January");
    expect(channel.matchedUnitIds).toEqual(["jan22-chiefs", "jan05-quiet"]);
  });

  it("holiday question: matches the unit that states the resolved day, and the session-date tier follows", () => {
    const channel = dateChannel(
      "What was the airline that I flied with on Valentine's day?",
      "2023-03-02",
      [
        { id: "flight-feb14", text: "Session date: 2023-02-14\nuser: my American Airlines flight was delayed." },
        { id: "other", text: "Session date: 2023-02-28\nuser: planning a trip." },
      ],
      new Map(),
      { extended: true },
    );
    expect(channel.matchedUnitIds).toEqual(["flight-feb14"]);
  });

  it("count-less trailing question: opt-in extended grounds the window, default stays as before (3a704032)", () => {
    const question = "How many plants did I acquire in the last month?";
    const units = [
      { id: "in-window", text: "user: I picked up a snake plant on 2023-05-12." },
      { id: "too-old", text: "user: I bought a fern on 2023-02-10." },
      { id: "no-date", text: "user: plants are nice." },
    ];
    const extended = dateChannel(question, "2023-05-30", units, new Map(), { extended: true });
    expect(extended.ranges.map((range) => range.matchedText)).toEqual(["in the last month"]);
    expect(extended.matchedUnitIds).toEqual(["in-window"]);
    const baseline = dateChannel(question, "2023-05-30", units, new Map());
    expect(baseline.ranges).toEqual([]);
    expect(baseline.matchedUnitIds).toEqual([]);
  });

  it("a session-tier window that admits most of the dated pool stays silent (uninformative filter)", () => {
    const wide = Array.from({ length: 10 }, (_, i) => ({ id: `u${i}`, text: "user: hello", referenceDate: `2023-01-${String(i + 3).padStart(2, "0")}` }));
    const channel = dateChannel("what did I do in January", "2023-01-30", wide, new Map(), { extended: true, sessionTier: true });
    expect(channel.matchedUnitIds).toEqual([]);
    const narrow = dateChannel("what did I do in January", "2023-01-30", [...wide, ...Array.from({ length: 30 }, (_, i) => ({ id: `o${i}`, text: "user: hi", referenceDate: "2022-11-05" }))], new Map(), { extended: true, sessionTier: true });
    expect(narrow.matchedUnitIds).toHaveLength(10);
  });

  it("a propagated reference date resolves relative text but is not grounding by itself (intent mode stays selective)", () => {
    const pool = [
      { id: "chunk0", text: "Session date: 2023-03-15\nuser: hi" },
      { id: "chunk1", text: "user: plain chat", referenceDate: "2023-03-15" },
      { id: "chunk2", text: "user: we met on 2023-03-14", referenceDate: "2023-03-15" },
    ];
    const plain = dateChannel("When did we meet?", "2023-03-25", pool, new Map());
    expect(plain.mode).toBe("intent");
    expect(plain.matchedUnitIds).toContain("chunk1");
    const extended = dateChannel("When did we meet?", "2023-03-25", pool, new Map(), { extended: true });
    expect(extended.matchedUnitIds.sort()).toEqual(["chunk0", "chunk2"]);
  });
});
