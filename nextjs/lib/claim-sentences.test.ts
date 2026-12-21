import { describe, expect, it } from "vitest";
import { splitClaimSentences } from "./claim-sentences";

describe("splitClaimSentences", () => {
  it("keeps a figure reference with its number (Wave 2 R5 q-a10)", () => {
    const text = "Referring to FIG. 1, the system has a brake pedal 1 and a master cylinder 2. This condition is shown in FIG. 2. When the pedal is released the pressure drops.";
    expect(splitClaimSentences(text)).toEqual([
      "Referring to FIG. 1, the system has a brake pedal 1 and a master cylinder 2.",
      "This condition is shown in FIG. 2.",
      "When the pedal is released the pressure drops.",
    ]);
  });

  it("never emits a claim that ends in a dangling figure abbreviation", () => {
    const text = "The wheels are as shown in FIG. 2a) and the valve in FIG. 3. FIGS. 4 and 5 show the pump. See Fig. IV for detail.";
    const sentences = splitClaimSentences(text);
    expect(sentences).toEqual([
      "The wheels are as shown in FIG. 2a) and the valve in FIG. 3.",
      "FIGS. 4 and 5 show the pump.",
      "See Fig. IV for detail.",
    ]);
    for (const sentence of sentences) expect(sentence).not.toMatch(/\b(?:FIGS?|Figs?)\.$/u);
  });

  it("joins numbered references, titles and inline Latin abbreviations", () => {
    expect(splitClaimSentences("Claim 1 is amended at col. 7, line 52. Patent No. 5,456,789 issued in 1995. Dr. Kim reviewed it."))
      .toEqual([
        "Claim 1 is amended at col. 7, line 52.",
        "Patent No. 5,456,789 issued in 1995.",
        "Dr. Kim reviewed it.",
      ]);
    expect(splitClaimSentences("Other valves, e.g. a check valve, may be used. Smith et al. report this."))
      .toEqual(["Other valves, e.g. a check valve, may be used.", "Smith et al. report this."]);
  });

  it("splits ordinary prose exactly as the plain regex does", () => {
    const prose = "Revenue grew 4%. Costs fell! Did margins improve? They did. Net income rose to $2.1 million. Amcor Inc. Is a packaging company. Nothing else. 2023 was strong. 매출이 늘었다。 이익도 늘었다.";
    expect(splitClaimSentences(prose)).toEqual(prose.split(/(?<=[.!?。])\s+/u));
  });

  it("does not treat the pronoun I or a capitalised sentence start as an identifier", () => {
    expect(splitClaimSentences("The answer is on p. 4. I think so. See Ref. I agree with that.")).toEqual([
      "The answer is on p. 4.",
      "I think so.",
      "See Ref.",
      "I agree with that.",
    ]);
  });

  it("looks only at the tail of a piece, so a huge region is cheap and a long word ending in 'fig' is not an abbreviation", () => {
    const hugeSentence = `${"word ".repeat(200_000)}shown in FIG.`;
    expect(splitClaimSentences(`${hugeSentence} 3 follows.`)).toEqual([`${hugeSentence} 3 follows.`]);
    const longWord = `${"configuration".repeat(10)}fig.`;
    expect(splitClaimSentences(`${longWord} 2 is next.`)).toEqual([longWord, "2 is next."]);
  });

  it("returns a single sentence unchanged and an empty text as one empty piece like split()", () => {
    expect(splitClaimSentences("One sentence only.")).toEqual(["One sentence only."]);
    expect(splitClaimSentences("")).toEqual([""]);
  });

  it("keeps a patent citation together: U.S. Pat. No. / Ser. No. / Appl. No. (40Q audit F3, q-a11 q-a16 q-b02)", () => {
    expect(splitClaimSentences("The valve is exemplified by U.S. Pat. No. 5,004,302 and U.S. Pat. Nos. 4,915,459 and 5,094,512. It opens."))
      .toEqual([
        "The valve is exemplified by U.S. Pat. No. 5,004,302 and U.S. Pat. Nos. 4,915,459 and 5,094,512.",
        "It opens.",
      ]);
    expect(splitClaimSentences("This is a continuation of application Ser. No. 294,690, filed on Aug. 1, 1988, which is the national phase of PCT/US88/01. It seals."))
      .toEqual([
        "This is a continuation of application Ser. No. 294,690, filed on Aug. 1, 1988, which is the national phase of PCT/US88/01.",
        "It seals.",
      ]);
    expect(splitClaimSentences("Appl. No.: 07/123,456 filed Jun. 3, 1991. Next sentence."))
      .toEqual(["Appl. No.: 07/123,456 filed Jun. 3, 1991.", "Next sentence."]);
    // OCR drops the period after "No" and keeps a comma.
    expect(splitClaimSentences("See Ser. No, 294,690 for details. Done."))
      .toEqual(["See Ser. No, 294,690 for details.", "Done."]);
  });

  it("joins a month abbreviation only before a day or year, and U.S. only inside a citation or before a lowercase word", () => {
    expect(splitClaimSentences("It was disclosed by Pollock, Aug. 28, 1973. A second patent issued Jul. 1971 to Lee. Done."))
      .toEqual(["It was disclosed by Pollock, Aug. 28, 1973.", "A second patent issued Jul. 1971 to Lee.", "Done."]);
    expect(splitClaimSentences("Sales grew in the U.S. companies reported more. Sales fell in the U.S. The company paused."))
      .toEqual(["Sales grew in the U.S. companies reported more.", "Sales fell in the U.S.", "The company paused."]);
  });

  it("still splits where the abbreviation really ends a sentence", () => {
    // A month, "Pat." or "Ser." followed by a capitalised new sentence is a sentence end.
    expect(splitClaimSentences("The filing is due in Dec. The auditor signs it.")).toEqual(["The filing is due in Dec.", "The auditor signs it."]);
    expect(splitClaimSentences("Ask Pat. Then leave.")).toEqual(["Ask Pat.", "Then leave."]);
    // "May" is an ordinary word and is never treated as an abbreviation.
    expect(splitClaimSentences("It may rain in May. 5 people left.")).toEqual(["It may rain in May.", "5 people left."]);
  });
});
