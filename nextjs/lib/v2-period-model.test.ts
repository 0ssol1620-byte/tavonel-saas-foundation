import { describe, expect, it } from "vitest";
import { comparePeriods, parsePeriod, PERIOD_BASES, PERIOD_KINDS, type Period } from "./v2-period-model";

const period = (start: string, endExclusive: string, extra: Partial<Period> = {}): Period =>
  ({ kind: "duration", basis: "calendar", label: "p", start, endExclusive, ...extra });

// Apple's fiscal 2025 ended 2025-09-27; NVIDIA's fiscal 2025 and 2026 ended 2025-01-26 and 2026-01-25.
const appleFy2025 = period("2024-09-29", "2025-09-28", { basis: "fiscal", label: "FY2025" });
const nvidiaFy2025 = period("2024-01-29", "2025-01-27", { basis: "fiscal", label: "FY2025" });
const nvidiaFy2026 = period("2025-01-27", "2026-01-26", { basis: "fiscal", label: "FY2026" });

describe("comparePeriods", () => {
  it("finds Apple FY2025 and NVIDIA FY2026 overlapping", () => {
    expect(comparePeriods(appleFy2025, nvidiaFy2026)).toBe("overlaps");
    expect(comparePeriods(nvidiaFy2026, appleFy2025)).toBe("overlaps");
  });

  it("does not treat the same fiscal label as the same period", () => {
    expect(comparePeriods(appleFy2025, nvidiaFy2025)).toBe("overlaps");
  });

  it("reads equality from the dates, whatever the label, kind or basis", () => {
    const relabelled = period("2024-09-29", "2025-09-28", { label: "Fiscal year 2025", basis: "calendar", kind: "event" });
    expect(comparePeriods(appleFy2025, relabelled)).toBe("equal");
  });

  it("reports containment in both directions", () => {
    const year = period("2025-01-01", "2026-01-01");
    const november = period("2025-11-01", "2025-12-01");
    expect(comparePeriods(year, november)).toBe("contains");
    expect(comparePeriods(november, year)).toBe("within");
    // A shared boundary is still containment.
    expect(comparePeriods(year, period("2025-01-01", "2025-04-01"))).toBe("contains");
    expect(comparePeriods(year, period("2025-10-01", "2026-01-01"))).toBe("contains");
  });

  it("treats adjacent periods as disjoint", () => {
    expect(comparePeriods(period("2025-10-01", "2025-11-01"), period("2025-11-01", "2025-12-01"))).toBe("disjoint");
    expect(comparePeriods(period("2027-01-01", "2027-02-01"), period("2025-01-01", "2025-02-01"))).toBe("disjoint");
  });

  it("places an instant and an event inside the period that covers them", () => {
    const balanceSheet = period("2025-09-27", "2025-09-28", { kind: "instant", basis: "fiscal" });
    const fomc = period("2025-12-09", "2025-12-11", { kind: "event", basis: "event", label: "FOMC 2025-12" });
    expect(comparePeriods(appleFy2025, balanceSheet)).toBe("contains");
    expect(comparePeriods(fomc, appleFy2025)).toBe("disjoint");
    expect(comparePeriods(fomc, nvidiaFy2026)).toBe("within");
  });

  it("answers unknown when either side is missing or invalid", () => {
    for (const bad of [null, undefined, "FY2025", {}, period("2025-02-30", "2025-03-02"), period("2025-03-01", "2025-03-01")]) {
      expect(comparePeriods(bad, appleFy2025)).toBe("unknown");
      expect(comparePeriods(appleFy2025, bad)).toBe("unknown");
    }
  });
});

describe("parsePeriod", () => {
  it("accepts every kind and basis", () => {
    for (const kind of PERIOD_KINDS) {
      for (const basis of PERIOD_BASES) {
        const value = period("2025-09-27", "2025-09-28", { kind, basis });
        expect(parsePeriod(value)).toEqual(value);
      }
    }
  });

  it("refuses an instant that spans more than one day", () => {
    expect(parsePeriod(period("2025-09-27", "2025-09-29", { kind: "instant" }))).toBeNull();
    expect(parsePeriod(period("2024-02-29", "2024-03-01", { kind: "instant" }))).not.toBeNull();
  });

  it("refuses unknown kinds, bases, date shapes and a non-string calendar owner", () => {
    const valid = period("2025-01-01", "2025-02-01");
    for (const patch of [{ kind: "quarter" }, { basis: "lunar" }, { label: 1 }, { start: "2025-1-1" },
      { endExclusive: "2025-02-01T00:00:00Z" }, { calendarOf: 7 }]) {
      expect(parsePeriod({ ...valid, ...patch }), JSON.stringify(patch)).toBeNull();
    }
    expect(parsePeriod([valid])).toBeNull();
  });
});
