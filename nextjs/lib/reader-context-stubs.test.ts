import { describe, expect, it } from "vitest";
import { isReaderContextStub, preferSubstantiveReaderCandidates } from "./reader-context-stubs";

describe("isReaderContextStub", () => {
  it.each([
    ["entity", "OI"],
    ["entity", "Activision Blizzard"],
    ["entity", "Compensation Committee"],
    ["entity", "  " ],
  ])("flags label-only entity-view unit %j (%j)", (unitType, text) => {
    expect(isReaderContextStub(unitType, text)).toBe(true);
  });

  it.each(["Hey John", "Hey Tim", "Hey Jolene", "Hi Deb!", "hello Sam"])(
    "flags a bare greeting section fragment %j",
    (text) => {
      expect(isReaderContextStub("section", text)).toBe(true);
    },
  );

  it.each([
    ["entity", "Entity profile: Caroline Smith leads procurement."],
    ["entity", "Compensation and Leadership Development Committee"],
    ["section", "D1:1 Deborah: Hey Jolene, nice to meet you! How's your week going?"],
    ["section", "Hey John, what did you do last weekend? Tell me everything."],
    ["section", "far passage"],
    ["section", "FIG"],
    ["claim", "The fee is 10%."],
    ["table", "Vendor contract terms table."],
  ])("keeps substantive unit %s %j", (unitType, text) => {
    expect(isReaderContextStub(unitType, text)).toBe(false);
  });

  it("never flags non-entity/non-section unit types, however short", () => {
    expect(isReaderContextStub("claim", "OI")).toBe(false);
    expect(isReaderContextStub("", "Hey John")).toBe(false);
  });

  it("flags a short claim or section whose figure number was cut off (Wave 2 R5 q-a10)", () => {
    expect(isReaderContextStub("claim", "This condition is shown in FIG.")).toBe(true);
    expect(isReaderContextStub("section", "2 shows the apparatus of FIG.")).toBe(true);
    expect(isReaderContextStub("claim", "Refer to Fig.")).toBe(true);
    expect(isReaderContextStub("claim", "As defined in col.")).toBe(true);
  });

  it("keeps a longer sentence that merely ends on the abbreviation, because it still carries evidence", () => {
    expect(isReaderContextStub(
      "claim",
      "When the first and second wheels 14 and 15 are in the normal braking operation without any slipping, the system is as shown in FIG.",
    )).toBe(false);
    expect(isReaderContextStub("claim", "2a), the components of the system are positioned as shown in FIG.")).toBe(false);
  });

  it("does not flag complete short evidence or sentences ending in words that merely look like abbreviations", () => {
    expect(isReaderContextStub("claim", "The fee is 10%.")).toBe(false);
    expect(isReaderContextStub("claim", "The answer is no.")).toBe(false);
    expect(isReaderContextStub("claim", "Heat for 5 sec.")).toBe(false);
    expect(isReaderContextStub("claim", "This condition is shown in FIG. 2.")).toBe(false);
    expect(isReaderContextStub("section", "Brake pedal 1\nMaster cylinder 2\nsee FIG.")).toBe(false);
    expect(isReaderContextStub("entity", "See FIG.")).toBe(false);
  });
});

describe("preferSubstantiveReaderCandidates", () => {
  const describeUnit = (entry: { unitType: string; text: string }) => entry;
  const candidate = (id: string, unitType: string, text: string) => ({ id, unitType, text });

  it("drops stubs while preserving the surviving order", () => {
    const candidates = [
      candidate("oi", "entity", "OI"),
      candidate("a", "section", "Total net revenues were 6,489 million in 2019."),
      candidate("hey", "section", "Hey John"),
      candidate("b", "section", "Property and equipment, net was 259 million in 2019."),
      candidate("ab", "entity", "Activision Blizzard"),
    ];
    expect(preferSubstantiveReaderCandidates(candidates, describeUnit).map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("returns the input unchanged when every candidate is a stub", () => {
    const candidates = [candidate("oi", "entity", "OI"), candidate("hey", "section", "Hey John")];
    expect(preferSubstantiveReaderCandidates(candidates, describeUnit)).toEqual(candidates);
  });

  it("is an identity on an empty list", () => {
    expect(preferSubstantiveReaderCandidates([], describeUnit)).toEqual([]);
  });
});

describe("isReaderContextStub: dangling citation and date abbreviations (40Q audit stub rule)", () => {
  it.each([
    "Methods are exemplified by U.S.",
    "As disclosed in U.S.",
    "See U.S.",
    "The sensor is disclosed in U.S. Pat.",
    "Cited in Pat.",
    "A continuation of application Ser.",
    "filed on Aug.",
    "No, 294,690, filed on Aug.",
    "The patent issued on Jan.",
    "Published in Vol.",
    "See Appl.",
  ])("flags %j on a claim and on a section", (text) => {
    expect(isReaderContextStub("claim", text)).toBe(true);
    expect(isReaderContextStub("section", text)).toBe(true);
  });

  it.each([
    "Sales grew in the U.S.",
    "Revenue was highest in the U.S.",
    "Canada and U.S.",
    "He moved to the U.S.",
    "I met Pat.",
    "Hello Pat.",
    "Tom and Pat.",
    "It happened in May.",
    "Heat for 5 sec.",
    "The answer is no.",
    "Disclosed in U.S. Pat. No. 3,754,303.",
    "Filed on Aug. 1, 1988.",
    "Exemplified by U.S. companies.",
  ])("keeps complete or number-bearing %j", (text) => {
    expect(isReaderContextStub("claim", text)).toBe(false);
  });

  it("keeps a longer sentence that merely ends on the abbreviation, and multi-line text", () => {
    expect(isReaderContextStub(
      "claim",
      "The heat exchanger of the preferred embodiment operates as described in the earlier filing which was disclosed in U.S.",
    )).toBe(false);
    expect(isReaderContextStub("section", "Assignee: Band-It-Idex\nfiled on Aug.")).toBe(false);
  });

  it("drops a citation stub from the reader packet while keeping substantive units", () => {
    const candidates = [
      { id: "stub", unitType: "claim", text: "As exemplified by U.S." },
      { id: "real", unitType: "claim", text: "The clamp tightens around the hose when the band is pulled." },
    ];
    expect(preferSubstantiveReaderCandidates(candidates, (c) => c).map((c) => c.id)).toEqual(["real"]);
  });
});
