import { describe, expect, it } from "vitest";
import {
  locomoSessionNumbersFromTurnLabels,
  locomoTurnLabels,
  recoverLeadingTurnSpeaker,
  recoverSessionHeading,
  startsWithLocomoTurnLabel,
} from "./locomo-chunk-context";

// locomo_c04_q015 shape: the OCR region cut D4:8 John's turn after "I've got a funny", so the
// selected chunk opens mid-sentence with no speaker and the next label is D4:9 Tim.
const C04_PREVIOUS =
  "D4:7 John: That sounds fun!\nD4:8 John: Oh yeah, I remember you telling me about Harry Potter! I've got a funny";
const C04_FRAGMENT =
  "story. Anthony and I went to this charity thing and ended up in this intense Harry Potter trivia contest. We did alright, but there was this one super-nerd there that took home this as a prize.\nD4:9 Tim: That looks great! The signature is sweet! Have you been reading anything?\nD4:10 John: I've been reading this inspiring book, it reminds me to keep dreaming.\nD4:11 Tim: Books can really inspire and";

// locomo_c07_q000 shape: the D3:1 robotics-project chunk carries no session heading of its own.
const C07_SESSION3_HEADING = "D2:17 Jolene: take care!\nSession 3 — 4:21 pm on 16 July, 2023";
const C07_D3_1 =
  "D3:1 Jolene: Hi Deb! How're you? I've been busy. My engineering professor gave us a huge robotics project. It's tough but fun, it's making me get creative and problem-solve.";

describe("locomoTurnLabels", () => {
  it("extracts turn ids and speakers in text order", () => {
    expect(locomoTurnLabels(C04_FRAGMENT).map((label) => ({ turnId: label.turnId, speaker: label.speaker }))).toEqual([
      { turnId: "D4:9", speaker: "Tim" },
      { turnId: "D4:10", speaker: "John" },
      { turnId: "D4:11", speaker: "Tim" },
    ]);
  });

  it("collects distinct session numbers from labels", () => {
    expect(locomoSessionNumbersFromTurnLabels(C07_D3_1)).toEqual([3]);
    expect(locomoSessionNumbersFromTurnLabels("D1:2 Jolene: a\nD2:1 Deborah: b")).toEqual([1, 2]);
    expect(locomoSessionNumbersFromTurnLabels("no turn labels here")).toEqual([]);
  });
});

describe("startsWithLocomoTurnLabel", () => {
  it("is true for a chunk that opens on a turn label, also after a heading line", () => {
    expect(startsWithLocomoTurnLabel(C04_PREVIOUS)).toBe(true);
    expect(startsWithLocomoTurnLabel("Session 1 — 4:06 pm on 23 January, 2023\nD1:1 Deborah: Hey Jolene!")).toBe(true);
    expect(startsWithLocomoTurnLabel("## Conversation 7 — Deborah and Jolene\nD1:1 Deborah: Hey!")).toBe(true);
  });

  it("is false for a chunk that opens mid-turn", () => {
    expect(startsWithLocomoTurnLabel(C04_FRAGMENT)).toBe(false);
  });

  it("is false when the leading line is not a turn label", () => {
    expect(startsWithLocomoTurnLabel("Table of Contents\nD4:9 Tim: hello")).toBe(false);
  });
});

describe("recoverLeadingTurnSpeaker", () => {
  it("recovers D4:8 John for the headless c04_q015 fragment", () => {
    expect(recoverLeadingTurnSpeaker(C04_FRAGMENT, [{ text: C04_PREVIOUS }])).toEqual({
      turnId: "D4:8",
      speaker: "John",
    });
  });

  it("fails closed when the chunk already starts with its own turn label", () => {
    expect(recoverLeadingTurnSpeaker(C04_PREVIOUS, [{ text: C04_PREVIOUS }])).toBeNull();
  });

  it("fails closed when no chunk carries the preceding turn label", () => {
    expect(recoverLeadingTurnSpeaker(C04_FRAGMENT, [{ text: "D4:7 Tim: unrelated." }])).toBeNull();
  });

  it("fails closed when the preceding turn's speaker is ambiguous", () => {
    expect(recoverLeadingTurnSpeaker(C04_FRAGMENT, [
      { text: "D4:8 John: Oh yeah, I've got a funny" },
      { text: "D4:8 Tim: Oh yeah, I've got a funny" },
    ])).toBeNull();
  });

  it("fails closed when the first label is turn 1 (no inferable predecessor)", () => {
    expect(recoverLeadingTurnSpeaker("mid-turn fragment\nD4:1 Tim: hello", [{ text: "D3:9 John: hi" }])).toBeNull();
  });

  it("fails closed when the chunk has no turn labels", () => {
    expect(recoverLeadingTurnSpeaker("Hey John", [{ text: C04_PREVIOUS }])).toBeNull();
  });
});

describe("recoverSessionHeading", () => {
  it("recovers Session 3 (2023-07-16) for the c07_q000 D3:1 chunk from a separate heading chunk", () => {
    expect(recoverSessionHeading(C07_D3_1, [{ text: C07_SESSION3_HEADING }])).toEqual({
      sessionNumber: 3,
      referenceDate: "2023-07-16",
    });
  });

  it("returns null when the chunk carries its own Session N heading", () => {
    const withHeading = `Session 3 — 4:21 pm on 16 July, 2023\n${C07_D3_1}`;
    expect(recoverSessionHeading(withHeading, [{ text: C07_SESSION3_HEADING }])).toBeNull();
  });

  it("fails closed on multi-session chunks and chunks without turn labels", () => {
    expect(recoverSessionHeading("D1:2 Jolene: a\nD2:1 Deborah: b", [{ text: C07_SESSION3_HEADING }])).toBeNull();
    expect(recoverSessionHeading("plain prose without turns yesterday", [{ text: C07_SESSION3_HEADING }])).toBeNull();
  });

  it("fails closed when no chunk carries the matching session heading", () => {
    expect(recoverSessionHeading(C07_D3_1, [{ text: "Session 4 — 9:48 am on 4 February, 2023" }])).toBeNull();
    expect(recoverSessionHeading(C07_D3_1, [])).toBeNull();
  });
});
