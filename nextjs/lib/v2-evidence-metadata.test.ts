import { describe, expect, it } from "vitest";
import { canonicalValue } from "./v2-cross-world-verdict";
import { comparisonSides, extractEvidenceMetadata, issuerOf } from "./v2-evidence-metadata";

const apple = issuerOf(["Apple Inc. — Form 10-K FY2025"])!;
const tsmc = issuerOf(["Taiwan Semiconductor Manufacturing Company Limited - Annual Report"])!;
const read = (text: string) => extractEvidenceMetadata(text, apple, [apple, tsmc]);

describe("canonicalValue", () => {
  it.each([
    ["36", "36"], ["36.00", "36"], ["-4.5", "-4.5"], ["1,000", "1000"], ["$416,161 million", "416161000000"],
    ["$1.5B", "1500000000"], ["1,500M", "1500000000"], ["NT$ 2.5 billion", "2500000000"], ["12K", "12000"],
    ["46.9%", "46.9"], ["US$-3", "-3"], ["0.000", "0"],
  ])("reads %s", (printed, expected) => expect(canonicalValue(printed)).toBe(expected));

  it.each(["about 90", "1,00", "10,00,000", "12%B", "-$-3", "1.2.3", "$", "", "36 units"])(
    "does not read %j", (printed) => expect(canonicalValue(printed)).toBeNull());
});

describe("issuerOf", () => {
  it("takes only a name with a legal form, and only one company", () => {
    expect(apple.entityId).toBe("apple");
    expect(tsmc.aliases).toContain("tsmc");
    expect(issuerOf(["FEDERAL RESERVE press release", "Secret Apple plan"])).toBeNull();
    expect(issuerOf(["Apple Inc.", "NVIDIA Corporation"])).toBeNull();
  });
});

describe("extractEvidenceMetadata", () => {
  it("reads a plain statement", () => {
    expect(read("Apple Inc.'s total net sales for fiscal 2025 were $416,161 million.")).toEqual({
      entityId: "apple", metric: "revenue", unit: "USD", value: "$416,161 million", denominator: null,
      period: { start: "label:apple", endExclusive: "FY2025" },
    });
    expect(read("In calendar year 2025, revenue was NT$ 3 billion.")).toMatchObject({
      unit: "TWD", period: { start: "2025-01-01", endExclusive: "2026-01-01" },
    });
    expect(read("Net income for the year ended September 27, 2025 was $5.")).toMatchObject({
      metric: "net_income", period: { start: "year-ended", endExclusive: "2025-09-28" },
    });
    expect(read("Gross margin was 46.9%.")).toMatchObject({ metric: "gross_margin", unit: "percent", period: null });
  });

  it("reads a share with its explicit base", () => {
    expect(read("Customer A accounted for 22% of total revenue in fiscal 2025.")).toMatchObject({
      metric: "share:customer a", unit: "percent", value: "22%", denominator: "apple:total_revenue",
    });
  });

  it.each([
    "Data Center revenue was $5 billion.", "Revenue was about $5 billion.", "Revenue was $5 billion, up 6%.",
    "Revenue was not $5 billion.", "Revenue increased $5 billion.", "Revenue was $5 billion", "Revenue guidance was $5.",
    "Revenue was $5. Net income was $1.", "One customer accounted for 22% of revenue.",
    "Revenue for fiscal 2025 compared with fiscal 2024 was $5.",
  ])("leaves the figure unread: %s", (text) => {
    expect(read(text)).toMatchObject({ metric: null, value: null, period: null });
  });

  it("names no company when there is no issuer or the text names another one", () => {
    expect(extractEvidenceMetadata("Revenue was $5.", null).entityId).toBeNull();
    expect(read("TSMC's revenue was $5.")).toMatchObject({ entityId: null, metric: null });
  });
});

describe("comparisonSides", () => {
  it("needs a comparing word and two known companies", () => {
    expect(comparisonSides("Compare Apple and TSMC revenue", [apple, tsmc]).map((side) => side.entityId))
      .toEqual(["apple", "taiwan semiconductor manufacturing"]);
    expect(comparisonSides("What were Apple and TSMC revenue?", [apple, tsmc])).toEqual([]);
    expect(comparisonSides("Compare Apple and Samsung revenue", [apple, tsmc])).toEqual([]);
  });
});
