import { describe, expect, it } from "vitest";
import { extractAbsoluteDates, matchAllUnlessBehind, resolveRelativeDate, resolveRelativeDates, textMentionsDateInRange } from "./relative-date";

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
