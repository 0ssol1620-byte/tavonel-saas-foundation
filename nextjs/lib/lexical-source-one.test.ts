import { describe, expect, it } from "vitest";
import { expandedTokens } from "./lexical-tokens";
import {
  asksAboutAssistantTurns,
  frameStrippedQueryTokens,
  roleAwareReorder,
  splitRoleTurns,
  stripTemporalQuantityFrames,
} from "./lexical-source-one";

describe("stripTemporalQuantityFrames", () => {
  it("removes 'how many days', 'N weeks ago' and 'in the past N months' as whole phrases", () => {
    expect(stripTemporalQuantityFrames("How many days passed between my visit to the MoMA and the Ancient Civilizations exhibit?"))
      .toBe("passed between my visit to the MoMA and the Ancient Civilizations exhibit?");
    expect(stripTemporalQuantityFrames("What did I buy 3 weeks ago?")).toBe("What did I buy ?");
    expect(stripTemporalQuantityFrames("Which books did I finish in the past two months?")).toBe("Which books did I finish ?");
    expect(stripTemporalQuantityFrames("I started it several years earlier")).toBe("I started it");
  });

  it("keeps a bare time word that is a content word, and returns the SAME string when nothing matched", () => {
    for (const question of ["I spent three days in Rome last year", "What is the best week to visit Kyoto?", "Where do I keep my passport?"]) {
      expect(stripTemporalQuantityFrames(question)).toBe(question);
    }
  });

  it("is deterministic and idempotent", () => {
    const question = "How many days ago did I start the project 2 weeks ago?";
    const once = stripTemporalQuantityFrames(question);
    expect(stripTemporalQuantityFrames(question)).toBe(once);
    expect(stripTemporalQuantityFrames(once)).toBe(once);
  });
});

describe("frameStrippedQueryTokens", () => {
  it("drops the day/period synonym cluster that a frame phrase drags into the OR query", () => {
    expect(expandedTokens("How many days passed between my visit to the MoMA and the exhibit?")).toContain("period");
    const stripped = frameStrippedQueryTokens("How many days passed between my visit to the MoMA and the exhibit?");
    for (const frameToken of ["many", "days", "period", "term"]) expect(stripped).not.toContain(frameToken);
    expect(stripped).toEqual(expect.arrayContaining(["moma", "visit", "exhibit"]));
  });

  it("is exactly the baseline tokens when no frame phrase is present", () => {
    const question = "Where do I keep my passport?";
    expect(frameStrippedQueryTokens(question)).toEqual(expandedTokens(question));
  });

  it("falls back to the unstripped question when the frame phrase was the whole query", () => {
    expect(frameStrippedQueryTokens("how many days")).toEqual(expandedTokens("how many days"));
    expect(frameStrippedQueryTokens("how many days").length).toBeGreaterThan(0);
  });
});

describe("asksAboutAssistantTurns", () => {
  it.each([
    "You mentioned a bakery in Lisbon last time, what was its name?",
    "Can you remind me what you recommended for the trip?",
    "In our previous conversation we discussed a hiking trail.",
    "What was your last suggestion about the laptop?",
  ])("true for an assistant-directed question: %s", (question) => {
    expect(asksAboutAssistantTurns(question)).toBe(true);
  });

  it.each([
    "What degree did I graduate with?",
    "How many days passed between my two visits?",
    "I'm planning a trip next month, any suggestions?",
  ])("false for a user-fact question: %s", (question) => {
    expect(asksAboutAssistantTurns(question)).toBe(false);
  });
});

describe("splitRoleTurns", () => {
  it("collects user turns with their continuation lines, ignores assistant turns and any header before the first label", () => {
    const split = splitRoleTurns("Session date: 2023/05/20\n\nuser: I adopted a corgi named Biscuit\nit was a rainy day\n\nassistant: Congrats!\nuser: thanks");
    expect(split.labelled).toBe(true);
    expect(split.user).toBe("I adopted a corgi named Biscuit\nit was a rainy day\n\nthanks");
    expect(split.user).not.toContain("Congrats");
    expect(split.user).not.toContain("Session date");
  });

  it("is labelled:false with no user text for plain documents, and handles CRLF and capitalised labels", () => {
    expect(splitRoleTurns("# Heading\n\nA plain paragraph that mentions user: nothing.")).toEqual({ labelled: false, user: "" });
    expect(splitRoleTurns("User: hello\r\nAssistant: hi")).toEqual({ labelled: true, user: "hello" });
  });

  it("an assistant-only unit is labelled with empty user text", () => {
    expect(splitRoleTurns("assistant: Here is a long answer.")).toEqual({ labelled: true, user: "" });
  });
});

describe("roleAwareReorder", () => {
  const question = "What did I name my corgi?";
  const queryTokens = expandedTokens(question);
  const units = [
    { id: "a", text: "user: any pet advice?\n\nassistant: A corgi needs exercise. Name your corgi something short; corgi names like Biscuit are popular." },
    { id: "b", text: "user: I adopted a corgi and named my corgi Biscuit\n\nassistant: Congrats!" },
    { id: "c", text: "user: what should I cook?\n\nassistant: Try pasta." },
  ];

  it("puts the unit whose USER turn covers the question terms ahead of an assistant-heavy unit", () => {
    expect(roleAwareReorder(question, queryTokens, ["a", "b", "c"], units)).toEqual(["b", "a", "c"]);
  });

  it("leaves the order alone when the question asks what the assistant said", () => {
    const asked = "What did you recommend as a name for my corgi?";
    expect(roleAwareReorder(asked, expandedTokens(asked), ["a", "b", "c"], units)).toEqual(["a", "b", "c"]);
  });

  it("leaves a corpus of plain documents exactly as the database ranked it", () => {
    const docs = [{ id: "a", text: "Corgi corgi corgi handbook." }, { id: "b", text: "I named my corgi Biscuit." }];
    expect(roleAwareReorder(question, queryTokens, ["a", "b"], docs)).toEqual(["a", "b"]);
  });

  it("scores an unlabelled unit on its whole text when mixed with labelled ones", () => {
    const mixed = [{ id: "doc", text: "Notes: named the corgi Biscuit (my corgi)." }, ...units];
    const result = roleAwareReorder(question, queryTokens, ["a", "doc", "b"], mixed);
    expect(result).toHaveLength(3);
    expect(new Set(result)).toEqual(new Set(["a", "doc", "b"]));
    expect(result.indexOf("a")).toBe(2);
  });

  it("keeps ids it has no text for in their slot and permutes only the units it can see", () => {
    expect(roleAwareReorder(question, queryTokens, ["a", "ghost", "b"], units)).toEqual(["b", "ghost", "a"]);
  });

  it("breaks ties on the original Source 1 position, and returns the input order when nothing has user coverage", () => {
    const tie = [{ id: "x", text: "user: my corgi\n\nassistant: ok" }, { id: "y", text: "user: my corgi\n\nassistant: ok" }];
    expect(roleAwareReorder(question, queryTokens, ["y", "x"], tie)).toEqual(["y", "x"]);
    const none = [{ id: "x", text: "user: hello\n\nassistant: corgi corgi" }, { id: "y", text: "user: bye\n\nassistant: corgi" }];
    expect(roleAwareReorder(question, queryTokens, ["x", "y"], none)).toEqual(["x", "y"]);
  });

  it("is total on degenerate input and never mutates its arguments", () => {
    const ids = ["a", "b", "c"];
    const snapshot = [...ids];
    roleAwareReorder(question, queryTokens, ids, units);
    expect(ids).toEqual(snapshot);
    expect(roleAwareReorder(question, [], ids, units)).toEqual(ids);
    expect(roleAwareReorder(question, queryTokens, [], units)).toEqual([]);
    expect(roleAwareReorder(question, queryTokens, ["a"], units)).toEqual(["a"]);
    expect(roleAwareReorder(question, queryTokens, ["a", "b"], [])).toEqual(["a", "b"]);
  });
});
