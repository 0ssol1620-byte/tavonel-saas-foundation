import { describe, expect, it } from "vitest";
import {
  isRetrievalTextProjection,
  projectUnitText,
  projectUserTurns,
  RETRIEVAL_TEXT_PROJECTIONS,
} from "./retrieval-text-projection";

const section = (text: string) => ({ unitType: "section" as const, text });

describe("projectUserTurns", () => {
  it("keeps the user's turns, drops the assistant's, and strips the role prefix", () => {
    const text = [
      "user: I just bought a new bike.",
      "assistant: Congratulations! What kind is it?",
      "user: A red gravel bike.",
      "assistant: Nice choice.",
    ].join("\n");
    expect(projectUserTurns(section(text))).toBe("I just bought a new bike.\n\nA red gravel bike.");
  });

  it("never lets assistant text through, even when it echoes the user's words", () => {
    const projected = projectUserTurns(section("user: hello\nassistant: SECRET-ASSISTANT-TEXT hello"));
    expect(projected).toBe("hello");
    expect(projected).not.toContain("SECRET-ASSISTANT-TEXT");
  });

  it("keeps continuation lines with the turn they continue", () => {
    const text = [
      "user: line one",
      "line two of the same user turn",
      "assistant: reply",
      "reply continues",
      "user: second turn",
    ].join("\n");
    expect(projectUserTurns(section(text))).toBe("line one\nline two of the same user turn\n\nsecond turn");
  });

  it("accepts CRLF and role labels in any case, as the longmemeval parser does", () => {
    expect(projectUserTurns(section("User: a\r\nASSISTANT: b\r\nuser: c"))).toBe("a\n\nc");
  });

  it("handles a user turn whose first line is empty and whose body is a continuation", () => {
    expect(projectUserTurns(section("user:\nthe body\nassistant: ok"))).toBe("the body");
  });

  it("ignores a short header before the first turn", () => {
    expect(projectUserTurns(section("Session date: 2023/05/20 (Sat)\nuser: hi\nassistant: yo"))).toBe("hi");
  });

  it("returns null when there is no user turn", () => {
    expect(projectUserTurns(section("assistant: only the assistant spoke"))).toBeNull();
    expect(projectUserTurns(section("assistant: a\nassistant: b"))).toBeNull();
  });

  it("returns null when every user turn is empty", () => {
    expect(projectUserTurns(section("user:   \nassistant: a"))).toBeNull();
  });

  it("returns null for plain prose: no role-labelled line at all", () => {
    expect(projectUserTurns(section("The notice period is 45 days."))).toBeNull();
    expect(projectUserTurns(section("계약 해지 통보 기간은 30일입니다."))).toBeNull();
    expect(projectUserTurns(section(""))).toBeNull();
  });

  it("returns null when a long document merely quotes a user: line far from the top", () => {
    const prose = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} of a contract.`).join("\n");
    expect(projectUserTurns(section(`${prose}\nuser: quoted in an example`))).toBeNull();
  });

  it("returns null for LoCoMo-style named speakers (there is no user side to project)", () => {
    const locomo = "Session 1 — 1:56 pm on 8 May, 2023\nD1:1 Caroline: Hey Mel!\nD1:2 Melanie: Hi!";
    expect(projectUserTurns(section(locomo))).toBeNull();
  });

  it("only projects section units", () => {
    const text = "user: a\nassistant: b";
    for (const unitType of ["claim", "entity", "table", "event", "graph_neighborhood", "summary"] as const) {
      expect(projectUserTurns({ unitType, text })).toBeNull();
    }
    expect(projectUserTurns({ unitType: "section", text })).toBe("a");
  });

  it("is deterministic and does not mutate its input", () => {
    const unit = section("user: x\nassistant: y");
    const frozen = Object.freeze({ ...unit });
    expect(projectUserTurns(frozen)).toBe(projectUserTurns(frozen));
    expect(frozen.text).toBe("user: x\nassistant: y");
  });
});

describe("projectUnitText", () => {
  const unit = section("user: q\nassistant: a");

  it("is the identity for the full projection and for an absent one", () => {
    expect(projectUnitText(unit, undefined)).toBe(unit.text);
    expect(projectUnitText(unit, "full")).toBe(unit.text);
    expect(projectUnitText({ unitType: "claim", text: "plain" }, "full")).toBe("plain");
  });

  it("delegates to projectUserTurns for user_turns", () => {
    expect(projectUnitText(unit, "user_turns")).toBe("q");
    expect(projectUnitText({ unitType: "claim", text: "plain" }, "user_turns")).toBeNull();
  });
});

describe("RETRIEVAL_TEXT_PROJECTIONS", () => {
  it("is exactly full and user_turns, and the guard agrees", () => {
    expect([...RETRIEVAL_TEXT_PROJECTIONS]).toEqual(["full", "user_turns"]);
    expect(isRetrievalTextProjection("user_turns")).toBe(true);
    expect(isRetrievalTextProjection("assistant_turns")).toBe(false);
    expect(isRetrievalTextProjection(undefined)).toBe(false);
  });
});
