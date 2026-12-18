import { describe, expect, it } from "vitest";
import { closeValidity, filterValidAt, isValidAt, overlapsDateRange } from "./temporal-validity";

describe("isValidAt", () => {
  it("is half-open: true on validFrom, false on validTo", () => {
    const interval = { validFrom: "2023-01-10", validTo: "2023-06-01" };
    expect(isValidAt(interval, "2023-01-09")).toBe(false);
    expect(isValidAt(interval, "2023-01-10")).toBe(true);
    expect(isValidAt(interval, "2023-05-31")).toBe(true);
    expect(isValidAt(interval, "2023-06-01")).toBe(false);
  });

  it("treats null bounds as unbounded", () => {
    expect(isValidAt({ validFrom: null, validTo: null }, "1999-01-01")).toBe(true);
    expect(isValidAt({ validFrom: null, validTo: "2023-06-01" }, "2023-06-01")).toBe(false);
    expect(isValidAt({ validFrom: "2023-01-10", validTo: null }, "2999-01-01")).toBe(true);
  });

  it("rejects malformed and empty intervals", () => {
    expect(() => isValidAt({ validFrom: "2023-06-01", validTo: "2023-06-01" }, "2023-06-01")).toThrow(/must be after/);
    expect(() => isValidAt({ validFrom: "2023-02-30", validTo: null }, "2023-06-01")).toThrow(/not a real calendar date/);
    expect(() => isValidAt({ validFrom: null, validTo: null }, "June 1")).toThrow(/YYYY-MM-DD/);
  });
});

describe("overlapsDateRange", () => {
  it("composes with a resolved relative-date range, half-open on both sides", () => {
    const range = { start: "2023-05-08", endExclusive: "2023-05-15" }; // "last week" from 2023-05-17
    expect(overlapsDateRange({ validFrom: "2023-05-14", validTo: null }, range)).toBe(true);
    expect(overlapsDateRange({ validFrom: "2023-05-15", validTo: null }, range)).toBe(false);
    expect(overlapsDateRange({ validFrom: null, validTo: "2023-05-08" }, range)).toBe(false);
    expect(overlapsDateRange({ validFrom: null, validTo: "2023-05-09" }, range)).toBe(true);
  });
});

describe("closeValidity", () => {
  it("closes an open interval without mutating the original", () => {
    const open = { validFrom: "2023-01-10", validTo: null };
    expect(closeValidity(open, "2023-06-01")).toEqual({ validFrom: "2023-01-10", validTo: "2023-06-01" });
    expect(open.validTo).toBeNull();
  });

  it("refuses to re-close or close at/before the start", () => {
    expect(() => closeValidity({ validFrom: null, validTo: "2023-06-01" }, "2023-07-01")).toThrow(/already closed/);
    expect(() => closeValidity({ validFrom: "2023-06-01", validTo: null }, "2023-06-01")).toThrow(/must be after/);
  });
});

describe("filterValidAt", () => {
  it("keeps the fact that was true on the as-of date after a knowledge update", () => {
    const facts = [
      { label: "lives in Seoul", validity: { validFrom: "2022-01-01", validTo: "2023-06-01" } },
      { label: "lives in Busan", validity: { validFrom: "2023-06-01", validTo: null } },
    ];
    expect(filterValidAt(facts, "2023-05-01").map((fact) => fact.label)).toEqual(["lives in Seoul"]);
    expect(filterValidAt(facts, "2023-06-01").map((fact) => fact.label)).toEqual(["lives in Busan"]);
  });
});
