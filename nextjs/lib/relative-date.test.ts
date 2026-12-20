import { describe, expect, it } from "vitest";
import {
  annotateRelativeDates,
  dateRangesOverlap,
  detectTemporalIntent,
  extractAbsoluteDates,
  extractLastReferenceDate,
  extractReferenceDate,
  extractSessionReferences,
  hasUnannotatedRelativeDateExpression,
  matchAllUnlessBehind,
  normalizeTemporalTextWithReferenceDates,
  resolveRelativeDate,
  resolveRelativeDates,
  textMentionsDateInRange,
} from "./relative-date";

// 2023-05-17 is a Wednesday; its Mon-Sun week is 2023-05-15 .. 2023-05-22.
const ANCHOR = "2023-05-17";

describe("resolveRelativeDates", () => {
  it("resolves last/next/this weekday against the anchor, strictly for last/next", () => {
    expect(resolveRelativeDates("What did we do last Tuesday?", ANCHOR)).toEqual([
      { start: "2023-05-16", endExclusive: "2023-05-17", granularity: "day", matchedText: "last Tuesday", kind: "relative" },
    ]);
    expect(resolveRelativeDates("next Tuesday", ANCHOR)[0].start).toBe("2023-05-23");
    // "this Friday" is past-or-coming ambiguous: rejected, not guessed. "Friday this week" is exact.
    expect(resolveRelativeDates("this Friday", ANCHOR)).toEqual([]);
    expect(resolveRelativeDates("Friday this week", ANCHOR)[0].start).toBe("2023-05-19");
    // Spoken on a Tuesday, "last Tuesday" is a week ago, never today.
    expect(resolveRelativeDates("last Tuesday", "2023-05-16")[0].start).toBe("2023-05-09");
    expect(resolveRelativeDates("next Tuesday", "2023-05-16")[0].start).toBe("2023-05-23");
  });

  it("resolves calendar week/month/year periods", () => {
    expect(resolveRelativeDates("last week", ANCHOR)[0]).toMatchObject({ start: "2023-05-08", endExclusive: "2023-05-15", granularity: "week" });
    expect(resolveRelativeDates("this week", ANCHOR)[0]).toMatchObject({ start: "2023-05-15", endExclusive: "2023-05-22" });
    expect(resolveRelativeDates("next month", ANCHOR)[0]).toMatchObject({ start: "2023-06-01", endExclusive: "2023-07-01", granularity: "month" });
    expect(resolveRelativeDates("last year", ANCHOR)[0]).toMatchObject({ start: "2022-01-01", endExclusive: "2023-01-01", granularity: "year" });
  });

  it("resolves N units ago / from now with number words and digits", () => {
    expect(resolveRelativeDates("three days ago", ANCHOR)[0].start).toBe("2023-05-14");
    expect(resolveRelativeDates("2 days ago", ANCHOR)[0].start).toBe("2023-05-15");
    // Two weeks ago: 7-day window centred on 2023-05-03.
    expect(resolveRelativeDates("two weeks ago", ANCHOR)[0]).toMatchObject({ start: "2023-04-30", endExclusive: "2023-05-07", granularity: "week" });
    expect(resolveRelativeDates("a month ago", ANCHOR)[0]).toMatchObject({ start: "2023-04-01", endExclusive: "2023-05-01", granularity: "month" });
    expect(resolveRelativeDates("10 days from now", ANCHOR)[0].start).toBe("2023-05-27");
    // "in 10 days" is a duration as often as a future date: rejected, not guessed.
    expect(resolveRelativeDates("in 10 days", ANCHOR)).toEqual([]);
    expect(resolveRelativeDates("one year ago", ANCHOR)[0]).toMatchObject({ start: "2022-01-01", endExclusive: "2023-01-01" });
  });

  it("resolves fixed day offsets without double-matching the shorter phrase", () => {
    const ranges = resolveRelativeDates("the day before yesterday, not yesterday", ANCHOR);
    expect(ranges.map((range) => [range.matchedText, range.start])).toEqual([
      ["day before yesterday", "2023-05-15"],
      ["yesterday", "2023-05-16"],
    ]);
    expect(resolveRelativeDates("tomorrow", ANCHOR)[0].start).toBe("2023-05-18");
    expect(resolveRelativeDates("today", ANCHOR)[0].start).toBe(ANCHOR);
  });

  it("resolves Korean relative expressions", () => {
    expect(resolveRelativeDates("지난 화요일에 뭐 했어?", ANCHOR)[0].start).toBe("2023-05-16");
    expect(resolveRelativeDates("다음주", ANCHOR)[0]).toMatchObject({ start: "2023-05-22", endExclusive: "2023-05-29" });
    expect(resolveRelativeDates("지난달", ANCHOR)[0]).toMatchObject({ start: "2023-04-01", endExclusive: "2023-05-01" });
    expect(resolveRelativeDates("작년", ANCHOR)[0]).toMatchObject({ start: "2022-01-01", endExclusive: "2023-01-01" });
    expect(resolveRelativeDates("3일 전", ANCHOR)[0].start).toBe("2023-05-14");
    expect(resolveRelativeDates("두 달 전", ANCHOR)[0]).toMatchObject({ start: "2023-03-01", endExclusive: "2023-04-01" });
    expect(resolveRelativeDates("일주일 전", ANCHOR)[0]).toMatchObject({ start: "2023-05-07", endExclusive: "2023-05-14", granularity: "week" });
    expect(resolveRelativeDates("어제와 내일", ANCHOR).map((range) => range.start)).toEqual(["2023-05-16", "2023-05-18"]);
  });

  it("resolves absolute dates in ISO, English and Korean forms, rejecting impossible dates", () => {
    expect(resolveRelativeDates("on 2023-03-03 and March 4, 2023", ANCHOR).map((range) => [range.start, range.kind])).toEqual([
      ["2023-03-03", "absolute"],
      ["2023-03-04", "absolute"],
    ]);
    expect(resolveRelativeDates("2023년 3월 5일", ANCHOR)[0]).toMatchObject({ start: "2023-03-05", kind: "absolute" });
    expect(resolveRelativeDates("2023-02-30", ANCHOR)).toEqual([]);
  });

  it("resolves day-less month-year expressions to the whole calendar month as absolute ranges", () => {
    const expected = { start: "2023-01-01", endExclusive: "2023-02-01", granularity: "month", kind: "absolute" };
    expect(resolveRelativeDates("January 2023", ANCHOR)).toEqual([{ ...expected, matchedText: "January 2023" }]);
    expect(resolveRelativeDates("in the beginning of January 2023", ANCHOR)).toEqual([{ ...expected, matchedText: "January 2023" }]);
    expect(resolveRelativeDates("2023년 1월", ANCHOR)).toEqual([{ ...expected, matchedText: "2023년 1월" }]);
    expect(resolveRelativeDates("Jan. 2023 and January, 2023", ANCHOR).map((range) => range.start)).toEqual(["2023-01-01", "2023-01-01"]);
    expect(resolveRelativeDates("2023년 12월", ANCHOR)[0]).toMatchObject({ start: "2023-12-01", endExclusive: "2024-01-01" });
    // A day-qualified date is still one day, not the whole month (longest match wins).
    expect(resolveRelativeDates("2023년 3월 5일", ANCHOR)[0]).toMatchObject({ start: "2023-03-05", endExclusive: "2023-03-06", granularity: "day" });
    expect(resolveRelativeDates("March 5, 2023", ANCHOR)[0]).toMatchObject({ start: "2023-03-05", endExclusive: "2023-03-06", granularity: "day" });
    // Impossible months/years fail closed instead of overflowing into the next year.
    expect(resolveRelativeDates("2023년 13월 and January 0099", ANCHOR)).toEqual([]);
  });

  it("returns matches in text order and nothing for dateless text", () => {
    expect(resolveRelativeDates("tomorrow or yesterday?", ANCHOR).map((range) => range.matchedText)).toEqual(["tomorrow", "yesterday"]);
    expect(resolveRelativeDates("What is her favourite colour?", ANCHOR)).toEqual([]);
  });

  it("crosses month and leap-year boundaries by calendar arithmetic", () => {
    expect(resolveRelativeDates("yesterday", "2024-03-01")[0].start).toBe("2024-02-29");
    expect(resolveRelativeDates("last month", "2023-01-31")[0]).toMatchObject({ start: "2022-12-01", endExclusive: "2023-01-01" });
  });

  it("throws on a malformed anchor instead of guessing today", () => {
    expect(() => resolveRelativeDates("yesterday", "17/05/2023")).toThrow(/YYYY-MM-DD/);
    expect(() => resolveRelativeDates("yesterday", "2023-02-30")).toThrow(/YYYY-MM-DD/);
  });
});

describe("extractAbsoluteDates / textMentionsDateInRange", () => {
  it("extracts deduplicated absolute dates in order", () => {
    expect(extractAbsoluteDates("Met on March 3, 2023; again 2023-03-03 and 2023년 4월 1일")).toEqual(["2023-03-03", "2023-04-01"]);
  });

  it("matches a unit text date inside a resolved relative range, half-open", () => {
    const [range] = resolveRelativeDates("last week", ANCHOR);
    expect(textMentionsDateInRange("Session date: 2023-05-10. We adopted a cat.", range)).toBe(true);
    expect(textMentionsDateInRange("Session date: 2023-05-15. We adopted a cat.", range)).toBe(false);
    expect(textMentionsDateInRange("No date here.", range)).toBe(false);
  });

  it("matches month-year mentions in unit text against a month range, half-open", () => {
    const [january] = resolveRelativeDates("January 2023", ANCHOR);
    expect(textMentionsDateInRange("Jolene worked on it in January 2023.", january)).toBe(true);
    expect(textMentionsDateInRange("Jolene worked on it in 2023년 1월.", january)).toBe(true);
    expect(textMentionsDateInRange("Jolene worked on it in February 2023.", january)).toBe(false);
    expect(textMentionsDateInRange("Jolene worked on it on 2023-01-31.", january)).toBe(true);
    expect(textMentionsDateInRange("Jolene worked on it on 2023-02-01.", january)).toBe(false);
  });
});

describe("weekday math across every anchor weekday", () => {
  // 2023-05-15 (Mon) .. 2023-05-21 (Sun). "last Monday" is never the anchor itself.
  const week = ["2023-05-15", "2023-05-16", "2023-05-17", "2023-05-18", "2023-05-19", "2023-05-20", "2023-05-21"];
  it("last/next <weekday> is strictly before/after the anchor and exactly 1-7 days away", () => {
    const names = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
    for (const anchor of week) {
      for (const name of names) {
        const last = resolveRelativeDate(`last ${name}`, anchor)!;
        const next = resolveRelativeDate(`next ${name}`, anchor)!;
        const dayDiff = (a: string, b: string) => (Date.parse(a) - Date.parse(b)) / 86_400_000;
        expect(dayDiff(anchor, last.start)).toBeGreaterThanOrEqual(1);
        expect(dayDiff(anchor, last.start)).toBeLessThanOrEqual(7);
        expect(dayDiff(next.start, anchor)).toBeGreaterThanOrEqual(1);
        expect(dayDiff(next.start, anchor)).toBeLessThanOrEqual(7);
        expect(new Date(`${last.start}T00:00:00Z`).getUTCDay()).toBe((names.indexOf(name) + 1) % 7);
        expect(new Date(`${next.start}T00:00:00Z`).getUTCDay()).toBe((names.indexOf(name) + 1) % 7);
      }
    }
  });

  it("<weekday> last/next week sits inside the Mon-Sun calendar week, even for a Sunday anchor", () => {
    expect(resolveRelativeDate("Tuesday last week", "2023-05-21")!.start).toBe("2023-05-09"); // Sunday anchor: week is 05-15..05-21
    expect(resolveRelativeDate("Sunday last week", "2023-05-21")!.start).toBe("2023-05-14");
    expect(resolveRelativeDate("Monday next week", "2023-05-21")!.start).toBe("2023-05-22");
    expect(resolveRelativeDate("last week", "2023-05-21")).toMatchObject({ start: "2023-05-08", endExclusive: "2023-05-15" });
    expect(resolveRelativeDate("last week", "2023-05-15")).toMatchObject({ start: "2023-05-08", endExclusive: "2023-05-15" });
  });
});

describe("month, year and leap-year boundaries", () => {
  it("crosses year boundaries for days, weeks, months and years", () => {
    expect(resolveRelativeDate("yesterday", "2023-01-01")!.start).toBe("2022-12-31");
    expect(resolveRelativeDate("tomorrow", "2023-12-31")!.start).toBe("2024-01-01");
    expect(resolveRelativeDate("next month", "2023-12-15")).toMatchObject({ start: "2024-01-01", endExclusive: "2024-02-01" });
    expect(resolveRelativeDate("last month", "2023-01-15")).toMatchObject({ start: "2022-12-01", endExclusive: "2023-01-01" });
    expect(resolveRelativeDate("14 months ago", "2023-05-17")).toMatchObject({ start: "2022-03-01", endExclusive: "2022-04-01" });
    expect(resolveRelativeDate("3 weeks ago", "2023-01-10")).toMatchObject({ start: "2022-12-17", endExclusive: "2022-12-24" });
  });

  it("handles leap days and February month lengths", () => {
    expect(resolveRelativeDate("tomorrow", "2024-02-28")!.start).toBe("2024-02-29");
    expect(resolveRelativeDate("tomorrow", "2024-02-29")!.start).toBe("2024-03-01");
    expect(resolveRelativeDate("tomorrow", "2023-02-28")!.start).toBe("2023-03-01");
    expect(resolveRelativeDate("last month", "2024-03-31")).toMatchObject({ start: "2024-02-01", endExclusive: "2024-03-01" });
    expect(resolveRelativeDate("a year ago", "2024-02-29")).toMatchObject({ start: "2023-01-01", endExclusive: "2024-01-01" });
    expect(resolveRelativeDate("365 days ago", "2024-12-31")!.start).toBe("2024-01-01"); // 2024 has 366 days
    expect(resolveRelativeDate("365 days ago", "2023-12-31")!.start).toBe("2022-12-31");
  });

  it("rejects an impossible or out-of-range anchor", () => {
    expect(() => resolveRelativeDates("today", "2023-02-29")).toThrow(/YYYY-MM-DD/);
    expect(() => resolveRelativeDates("today", "0099-01-01")).toThrow(/YYYY-MM-DD/);
    expect(() => resolveRelativeDates("today", "2023-5-17")).toThrow(/YYYY-MM-DD/);
  });
});

describe("Korean expressions", () => {
  it("resolves weekday, week and period forms", () => {
    expect(resolveRelativeDate("지난 화요일", ANCHOR)!.start).toBe("2023-05-16");
    expect(resolveRelativeDate("다음 화요일", ANCHOR)!.start).toBe("2023-05-23");
    expect(resolveRelativeDate("지난주 화요일", "2023-05-21")!.start).toBe("2023-05-09");
    expect(resolveRelativeDate("이번 주 금요일", ANCHOR)!.start).toBe("2023-05-19");
    expect(resolveRelativeDate("다음 주 월요일", ANCHOR)!.start).toBe("2023-05-22");
    expect(resolveRelativeDate("지난 주", ANCHOR)).toMatchObject({ start: "2023-05-08", endExclusive: "2023-05-15" });
    expect(resolveRelativeDate("이번 달", ANCHOR)).toMatchObject({ start: "2023-05-01", endExclusive: "2023-06-01" });
    expect(resolveRelativeDate("내년", ANCHOR)).toMatchObject({ start: "2024-01-01", endExclusive: "2025-01-01" });
    expect(resolveRelativeDate("재작년", ANCHOR)).toMatchObject({ start: "2021-01-01", endExclusive: "2022-01-01" });
  });

  it("resolves counted expressions before and after the anchor, including native-Korean day words", () => {
    expect(resolveRelativeDate("2주 전", ANCHOR)).toMatchObject({ start: "2023-04-30", endExclusive: "2023-05-07" });
    expect(resolveRelativeDate("3개월 후", ANCHOR)).toMatchObject({ start: "2023-08-01", endExclusive: "2023-09-01" });
    expect(resolveRelativeDate("한 달 전", ANCHOR)).toMatchObject({ start: "2023-04-01", endExclusive: "2023-05-01" });
    expect(resolveRelativeDate("이틀 전", ANCHOR)!.start).toBe("2023-05-15");
    expect(resolveRelativeDate("사흘 후", ANCHOR)!.start).toBe("2023-05-20");
    expect(resolveRelativeDate("그저께", ANCHOR)!.start).toBe("2023-05-15");
    expect(resolveRelativeDate("모레", ANCHOR)!.start).toBe("2023-05-19");
  });

  it("matches inside a sentence with particles", () => {
    expect(resolveRelativeDates("어제는 비가 왔고 내일부터 맑아요", ANCHOR).map((range) => range.start)).toEqual(["2023-05-16", "2023-05-18"]);
    expect(resolveRelativeDates("작년에 이사했어요", ANCHOR)[0].matchedText).toBe("작년");
  });
});

describe("fail-closed: ambiguous or unsupported input resolves to nothing", () => {
  it.each([
    "this Tuesday", "on Tuesday", "Tuesday", "the last week of March", "in the last week", "last week's meeting",
    "last weekend", "last night's game ended late", // second is still "last night" -> see below
    "in 3 days", "3 days later", "half a year ago", "1.5 weeks ago", "1,000 days ago", "a few days ago",
    "a couple of weeks ago", "recently", "the other day", "a while ago", "0 days ago", "1001 days ago",
    "이번 화요일", "화요일", "지난주말", "이번 주말", "오늘날", "어제오늘", "내일모레", "엊그제", "5월 3일 전", "2023년 전반",
  ])("%s", (text) => {
    const ranges = resolveRelativeDates(text, ANCHOR);
    // "last night's game" legitimately contains "last night"; every other phrase must be empty.
    expect(ranges.map((range) => range.matchedText)).toEqual(text.startsWith("last night") ? ["last night"] : []);
  });

  it("resolveRelativeDate returns null unless the whole input is exactly one expression", () => {
    expect(resolveRelativeDate("last Tuesday", ANCHOR)).not.toBeNull();
    expect(resolveRelativeDate("  Last Tuesday?  ", ANCHOR)).not.toBeNull();
    expect(resolveRelativeDate("what did we do last Tuesday", ANCHOR)).toBeNull();
    expect(resolveRelativeDate("yesterday and tomorrow", ANCHOR)).toBeNull();
    expect(resolveRelativeDate("this Tuesday", ANCHOR)).toBeNull();
    expect(resolveRelativeDate("", ANCHOR)).toBeNull();
    expect(resolveRelativeDate("soon", ANCHOR)).toBeNull();
  });

  it("returns null near the supported year bounds instead of a wrong century", () => {
    expect(resolveRelativeDate("1000 years ago", "1500-06-01")).toBeNull();
    expect(resolveRelativeDate("next year", "9000-06-01")).toBeNull();
    expect(resolveRelativeDate("last year", "1000-06-01")).toBeNull();
    expect(resolveRelativeDate("March 3, 0099", ANCHOR)).toBeNull();
    expect(extractAbsoluteDates("March 3, 0099 and 0099-03-03")).toEqual([]);
  });

  it("is pure: the same input always gives the same output", () => {
    expect(resolveRelativeDates("last Tuesday and 2 weeks ago", ANCHOR)).toEqual(resolveRelativeDates("last Tuesday and 2 weeks ago", ANCHOR));
  });
});

// Pungsol decisions 2026-12-13 (SOTA1 design doc section 7, items 1-3). Each assertion changes
// only if the decision changes, so a refactor cannot silently flip a default.
describe("decided defaults (2026-12-13)", () => {
  it("1. weeks are ISO Monday-start: a Sunday anchor's 'this week' ends on it, Monday's starts on it", () => {
    expect(resolveRelativeDate("this week", "2023-05-21")).toMatchObject({ start: "2023-05-15", endExclusive: "2023-05-22" });
    expect(resolveRelativeDate("this week", "2023-05-15")).toMatchObject({ start: "2023-05-15", endExclusive: "2023-05-22" });
    expect(resolveRelativeDate("지난주", "2023-05-21")).toMatchObject({ start: "2023-05-08", endExclusive: "2023-05-15" });
    expect(new Date(`${resolveRelativeDate("last week", "2023-05-17")!.start}T00:00:00Z`).getUTCDay()).toBe(1);
  });

  it("2. 'last <weekday>' is the most recent past occurrence, never the anchor day, and differs from '<weekday> last week'", () => {
    // Anchor Wednesday 2023-05-17: last Monday is 2 days back (this week), Monday last week is 9 days back.
    expect(resolveRelativeDate("last Monday", ANCHOR)!.start).toBe("2023-05-15");
    expect(resolveRelativeDate("Monday last week", ANCHOR)!.start).toBe("2023-05-08");
    // Anchor on the weekday itself: a full week back.
    expect(resolveRelativeDate("last Wednesday", ANCHOR)!.start).toBe("2023-05-10");
    expect(resolveRelativeDate("지난 월요일", ANCHOR)!.start).toBe("2023-05-15");
  });

  it("3. 'N weeks ago' is a 7-day window centred on anchor-7N, not the calendar week containing it", () => {
    // 2 weeks before Wed 2023-05-17 is Wed 2023-05-03; window [04-30, 05-07) is Sun..Sat, not Mon-Sun.
    expect(resolveRelativeDate("2 weeks ago", ANCHOR)).toMatchObject({ start: "2023-04-30", endExclusive: "2023-05-07", granularity: "week" });
    expect(new Date("2023-04-30T00:00:00Z").getUTCDay()).toBe(0);
    // Centre day is always the 4th day of the window, for every anchor weekday.
    for (const anchor of ["2023-05-15", "2023-05-17", "2023-05-21"]) {
      const range = resolveRelativeDate("1 week ago", anchor)!;
      expect(Date.parse(range.endExclusive) - Date.parse(range.start)).toBe(7 * 86_400_000);
      expect(Date.parse(anchor) - Date.parse(range.start)).toBe(10 * 86_400_000);
    }
    expect(resolveRelativeDate("일주일 전", ANCHOR)).toMatchObject({ start: "2023-05-07", endExclusive: "2023-05-14" });
  });
});

describe("matchAllUnlessBehind", () => {
  // The helper replaces lookbehinds (unsupported before Safari 16.4); it must agree with one, including where a rejected match resumes.
  const cases: Array<[string, RegExp, RegExp, RegExp]> = [
    ["xAbc Def Ghi and Jkl Mno", /\p{Lu}\p{Ll}+(?:[ ]+\p{Lu}\p{Ll}+)+/gu, /\p{L}$/u, /(?<!\p{L})\p{Lu}\p{Ll}+(?:[ ]+\p{Lu}\p{Ll}+)+/gu],
    ["3 1.5 a2 12 -7 _9 \u{1d7d8}5 x 44", /\p{Nd}+/gu, /[\p{Script=Latin}\p{N}.,_-]$/u, /(?<![\p{Script=Latin}\p{N}.,_-])\p{Nd}+/gu],
    ["the last week, last week, half 3 days ago", /\b(last|next)\s+week\b/giu, /\bthe\s+$/iu, /(?<!\bthe\s+)\b(last|next)\s+week\b/giu],
  ];
  it("returns exactly the matches the equivalent lookbehind regex returns", () => {
    for (const [text, core, behind, withLookbehind] of cases) {
      expect([...matchAllUnlessBehind(text, core, behind)].map((m) => [m.index, m[0]])).toEqual([...text.matchAll(withLookbehind)].map((m) => [m.index, m[0]]));
    }
    expect([...matchAllUnlessBehind(cases[0][0], cases[0][1], cases[0][2])].map((m) => m[0])).toEqual(["Def Ghi", "Jkl Mno"]);
  });
});

describe("extended absolute dates and annotated range overlap", () => {
  it("extracts day-first English dates (LoCoMo) and YYYY/MM/DD dates (LongMemEval), rejecting impossible dates", () => {
    expect(extractAbsoluteDates("1:56 pm on 8 May, 2023 and 2023/05/20 (Sat) 02:21 and 15th June 2023")).toEqual([
      "2023-05-08",
      "2023-05-20",
      "2023-06-15",
    ]);
    expect(extractAbsoluteDates("30 Feb, 2023 and 2023/02/30")).toEqual([]);
  });

  it("matches compile-time annotated ISO ranges (YYYY-MM-DD..YYYY-MM-DD) by half-open overlap", () => {
    const queryDay = resolveRelativeDate("2023-05-10", ANCHOR)!;
    expect(textMentionsDateInRange("I bought 2 guitars last week [2023-05-08..2023-05-14].", queryDay)).toBe(true);
    expect(textMentionsDateInRange("I bought 2 guitars last week [2023-05-01..2023-05-07].", queryDay)).toBe(false);
    expect(dateRangesOverlap({ start: "2023-05-08", endExclusive: "2023-05-15" }, queryDay)).toBe(true);
    expect(dateRangesOverlap({ start: "2023-05-08", endExclusive: "2023-05-10" }, queryDay)).toBe(false);
  });
});

describe("compile-time relative date resolution and annotation", () => {
  it("extractReferenceDate reads LoCoMo headings and explicit EN/KO date headers, failing closed otherwise", () => {
    expect(extractReferenceDate("## Session 1 - 1:56 pm on 8 May, 2023")).toBe("2023-05-08");
    expect(extractReferenceDate("## Session 2 — 9:40 am on 15 May, 2023")).toBe("2023-05-15");
    expect(extractReferenceDate("Document date: 2023/05/20 (Sat) 02:21")).toBe("2023-05-20");
    expect(extractReferenceDate("작성일: 2023년 5월 9일")).toBe("2023-05-09");
    expect(extractReferenceDate("No heading or date here.")).toBeNull();
    expect(extractReferenceDate("Date: 2023-02-30")).toBeNull();
  });

  it("extractReferenceDate also reads bare LoCoMo session headings without a markdown prefix", () => {
    // Indexed LoCoMo chunks carry these lines without "## " (locomo_c06_q010 / locomo_c08_q013).
    expect(extractReferenceDate("Session 3 — 3:55 pm on 6 June, 2023")).toBe("2023-06-06");
    expect(extractReferenceDate("Session 5 — 9:52 am on 12 April, 2022")).toBe("2022-04-12");
    expect(extractReferenceDate("Session 1 - 1:56 pm on 8 May, 2023")).toBe("2023-05-08");
    expect(extractReferenceDate("# Session 2 – 9:40 am on 15 May, 2023")).toBe("2023-05-15");
    expect(extractReferenceDate("Session 5 — sometime in spring")).toBeNull();
  });

  it("annotateRelativeDates annotates unambiguous relative expressions inline, leaves absolute dates untouched, and is idempotent", () => {
    const first = annotateRelativeDates("I went to the clinic yesterday and saw a doctor on 2023-05-01.", "2023-05-08");
    expect(first.text).toBe("I went to the clinic yesterday [2023-05-07] and saw a doctor on 2023-05-01.");
    expect(first.annotations).toEqual([
      {
        start: "2023-05-07",
        endExclusive: "2023-05-08",
        endInclusive: "2023-05-07",
        granularity: "day",
        matchedText: "yesterday",
        kind: "relative",
        anchorDate: "2023-05-08",
        canonicalDate: "2023-05-07",
      },
    ]);
    expect(first.resolvedDates).toEqual(["2023-05-07", "2023-05-01"]);

    // Idempotent on repeat call
    const second = annotateRelativeDates(first.text, "2023-05-08");
    expect(second.text).toBe(first.text);
  });

  it("annotateRelativeDates handles multi-day ranges and Korean expressions, failing closed on ambiguous text", () => {
    const week = annotateRelativeDates("I bought 2 guitars last week.", "2023-05-20");
    expect(week.text).toBe("I bought 2 guitars last week [2023-05-08..2023-05-14].");

    const ko = annotateRelativeDates("어제 병원에 갔고 다음 주에 다시 가요.", "2023-05-08");
    expect(ko.text).toBe("어제 [2023-05-07] 병원에 갔고 다음 주 [2023-05-15..2023-05-21]에 다시 가요.");

    const ambiguous = annotateRelativeDates("See you this Tuesday or in 3 days.", "2023-05-08");
    expect(ambiguous.text).toBe("See you this Tuesday or in 3 days.");
    expect(ambiguous.annotations).toEqual([]);
  });

  it("normalizeTemporalTextWithReferenceDates tracks session headings across a multi-session transcript", () => {
    const transcript = [
      "# Conversation 0 - Caroline and Melanie",
      "## Session 1 - 1:56 pm on 8 May, 2023",
      "D1:2 Melanie: I went to the clinic yesterday.",
      "## Session 2 - 9:40 am on 15 May, 2023",
      "D2:1 Caroline: I met up with friends last Tuesday.",
    ].join("\n");
    const normalized = normalizeTemporalTextWithReferenceDates(transcript);
    expect(normalized.text).toContain("D1:2 Melanie: I went to the clinic yesterday [2023-05-07].");
    expect(normalized.text).toContain("D2:1 Caroline: I met up with friends last Tuesday [2023-05-09].");
    expect(normalized.referenceDatesUsed).toEqual(["2023-05-08", "2023-05-15"]);
    expect(normalized.resolvedDates).toEqual(["2023-05-08", "2023-05-07", "2023-05-15", "2023-05-09"]);
  });

  it("normalizeTemporalTextWithReferenceDates resolves bare session headings: 'last week' in Session 5 lands in early April 2022", () => {
    // locomo_c06_q010: indexed headless heading, adopted pup "last week" -> 2022-04-04..2022-04-10.
    const transcript = [
      "Session 5 — 9:52 am on 12 April, 2022",
      "D5:1 James: I adopted a pup from a shelter in Stamford last week.",
    ].join("\n");
    const normalized = normalizeTemporalTextWithReferenceDates(transcript);
    expect(normalized.text).toBe([
      "Session 5 — 9:52 am on 12 April, 2022",
      "D5:1 James: I adopted a pup from a shelter in Stamford last week [2022-04-04..2022-04-10].",
    ].join("\n"));
    expect(normalized.referenceDatesUsed).toEqual(["2022-04-12"]);
    expect(normalized.annotations).toEqual([
      expect.objectContaining({ matchedText: "last week", start: "2022-04-04", endInclusive: "2022-04-10", anchorDate: "2022-04-12" }),
    ]);
  });

  it("normalizeTemporalTextWithReferenceDates splits an inline session boundary: D3 relative dates use Session 3, not the Session 2 fallback (locomo_c04_q015 shape)", () => {
    const transcript = [
      "D2:17 Melanie: I saw the doctor yesterday Session 3 — 3:55 pm on 6 June, 2023 D3:1 Evan: I had a health scare last week – a sudden heart palpitation incident.",
    ].join("\n");
    const normalized = normalizeTemporalTextWithReferenceDates(transcript, "2023-05-15");
    expect(normalized.text).toBe(
      "D2:17 Melanie: I saw the doctor yesterday [2023-05-14] Session 3 — 3:55 pm on 6 June, 2023 D3:1 Evan: I had a health scare last week [2023-05-29..2023-06-04] – a sudden heart palpitation incident.",
    );
    expect(normalized.referenceDatesUsed).toEqual(["2023-05-15", "2023-06-06"]);
    expect(normalized.annotations.map((entry) => [entry.matchedText, entry.anchorDate])).toEqual([
      ["yesterday", "2023-05-15"],
      ["last week", "2023-06-06"],
    ]);
  });

  it("normalizeTemporalTextWithReferenceDates accepts a session heading immediately followed inline by its turn", () => {
    const transcript = "Session 3 — 3:55 pm on 6 June, 2023 D3:1 Evan: I had a health scare last week.";
    const normalized = normalizeTemporalTextWithReferenceDates(transcript);
    expect(normalized.text).toBe(
      "Session 3 — 3:55 pm on 6 June, 2023 D3:1 Evan: I had a health scare last week [2023-05-29..2023-06-04].",
    );
    expect(normalized.referenceDatesUsed).toEqual(["2023-06-06"]);
  });

  it("extracts an inline session heading and the turn ids around it", () => {
    const inline = "D2:17 Melanie: okay Session 3 — 3:55 pm on 6 June, 2023 D3:1 Evan: hi";
    expect(extractReferenceDate(inline)).toBe("2023-06-06");
    expect(extractLastReferenceDate(inline)).toBe("2023-06-06");
    expect(extractSessionReferences(inline)).toEqual([{ sessionNumber: 3, referenceDate: "2023-06-06" }]);
  });

  it("extractLastReferenceDate returns the latest valid heading or metadata date in text order", () => {
    const chunk = [
      "Session 4 — 2:13 pm on 4 April, 2022",
      "D4:25 John: Let me know how it goes.",
      "Session 5 — 9:52 am on 12 April, 2022",
    ].join("\n");
    expect(extractLastReferenceDate(chunk)).toBe("2022-04-12");
    expect(extractLastReferenceDate("Document date: 2023-05-08\nbody text")).toBe("2023-05-08");
    expect(extractLastReferenceDate("Session 5 — sometime in spring\nD5:1 James: hi")).toBeNull();
    expect(extractLastReferenceDate("")).toBeNull();
  });

  it("extractSessionReferences keeps the session number with each parsed heading, failing closed on malformed or unlabeled dates", () => {
    expect(extractSessionReferences([
      "D4:25 John: bye",
      "Session 5 — 9:52 am on 12 April, 2022",
      "Session 6 — 9:32 pm on 20 April, 2022",
    ].join("\n"))).toEqual([
      { sessionNumber: 5, referenceDate: "2022-04-12" },
      { sessionNumber: 6, referenceDate: "2022-04-20" },
    ]);
    expect(extractSessionReferences("## Session 3 - 3:55 pm on 6 June, 2023")).toEqual([
      { sessionNumber: 3, referenceDate: "2023-06-06" },
    ]);
    expect(extractSessionReferences("Document date: 2023-05-08")).toEqual([]);
    expect(extractSessionReferences("Session 5 — sometime in spring")).toEqual([]);
    expect(extractSessionReferences("")).toEqual([]);
  });

  it("hasUnannotatedRelativeDateExpression detects only relative expressions still lacking an inline ISO annotation", () => {
    // locomo_c06_q010: the pre-#496 D5:1 chunk carries "last week" with no anchor annotation.
    expect(hasUnannotatedRelativeDateExpression(
      "D5:1 James: Hey John! Long time no chat - I adopted a pup from a shelter in Stamford last week and my days have been so much happier with him in the fam. I named it",
    )).toBe(true);
    // What #496 compile-time annotation writes needs no query-time backfill.
    expect(hasUnannotatedRelativeDateExpression(
      "D5:1 James: I adopted a pup from a shelter in Stamford last week [2022-04-04..2022-04-10].",
    )).toBe(false);
    expect(hasUnannotatedRelativeDateExpression("D2:1 Melanie: I saw the doctor yesterday [2023-05-07].")).toBe(false);
    // One annotated and one unannotated expression: the unannotated one still needs a heading.
    expect(hasUnannotatedRelativeDateExpression("I went yesterday [2023-05-07] and will go again tomorrow.")).toBe(true);
    // Absolute dates and ambiguous expressions do not qualify.
    expect(hasUnannotatedRelativeDateExpression("Session 3 — 3:55 pm on 6 June, 2023")).toBe(false);
    expect(hasUnannotatedRelativeDateExpression("See you this Tuesday or in 3 days.")).toBe(false);
    expect(hasUnannotatedRelativeDateExpression("")).toBe(false);
  });

  it("normalizeTemporalTextWithReferenceDates uses fallbackReferenceDate and throws on a malformed fallback", () => {
    const result = normalizeTemporalTextWithReferenceDates("user: I bought a bike yesterday.", "2023-05-20");
    expect(result.text).toBe("user: I bought a bike yesterday [2023-05-19].");
    expect(result.referenceDatesUsed).toEqual(["2023-05-20"]);
    expect(() => normalizeTemporalTextWithReferenceDates("user: hi", "2023-02-30")).toThrow(/YYYY-MM-DD/);
  });
});

describe("detectTemporalIntent", () => {
  it.each([
    "When did Caroline go to the clinic?",
    "What date did they meet?",
    "What year was the company founded?",
    "How long ago did she move?",
    "Which happened first, the concert or the trip?",
    "What was the most recent visit?",
    "Did she visit before the conference?",
    "What kind of project was Jolene working on in the beginning of January 2023?",
    "2023년 1월에 무엇을 했어?",
    "캐롤라인이 병원에 언제 갔어?",
    "며칠에 만났나요?",
    "가장 최근에 산 기타는 무엇인가요?",
  ])("detects temporal intent in: %s", (q) => {
    expect(detectTemporalIntent(q)).toBe(true);
  });

  it.each([
    "What did Caroline do?",
    "What did they do?",
    "What happened in 3 days?",
    "Who founded Acme Corporation?",
    "What is her favourite colour?",
    "",
  ])("does not falsely flag non-temporal question: %s", (q) => {
    expect(detectTemporalIntent(q)).toBe(false);
  });
});
