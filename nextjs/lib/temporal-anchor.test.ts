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
    // A single unit is the previous period (relative-date.ts), not a trailing window.
    expect(windows("in the past 1 week", "2023-06-01")).toEqual([]);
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
