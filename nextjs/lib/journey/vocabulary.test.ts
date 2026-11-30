import { describe, expect, it } from "vitest";
import { COMPILE_STATES } from "../compile-job-store";
import {
  FORBIDDEN_FOR_HELD_OR_PARTIAL, JOURNEY_WORDS, JOURNEY_WORD_IDS, RETIRED_STAGE_LABELS, RETIRED_STAGE_PHRASES, RETIRED_WORDS,
} from "./vocabulary";
import { JOURNEY_SCENES, NOTES, RAIL_STATES, SCENE_BY_ID, SCENE_ORDER, type RailState } from "./scenes";

/* VOCABULARY.md 1.1, verbatim: the single source this suite pins the module to. */
const PINNED: readonly [id: string, en: string, ko: string, intent: string][] = [
  ["add", "Add", "추가", "Your files go in."],
  ["sort", "Sort", "분류", "TAVONEL checks each file and says what to do with it."],
  ["route", "Route", "경로", "A plan shows how each file will be read and what it costs. You approve it."],
  ["read", "Read", "읽기", "Pages are read into text, each piece with its page and region."],
  ["organize", "Organize", "정리", "Entities and relations are built from what was read."],
  ["review", "Review", "검토", "The result is checked against its evidence."],
  ["activate", "Activate", "활성화", "A person makes one version the World your AI reads."],
  ["use", "Use", "사용", "Ask, search, export, connect your AI, keep it current."],
  ["share", "Share", "공유", "Give or sell a World you own."],
];

/* STATES.md section 2 columns plus `share` (section 1): every scene id has a row there. */
const STATES_MD_SCENES = ["add", "sort", "route", "read", "organize", "review", "activate", "use", "share"];

const words = (text: string) => text.toLowerCase();
const hasRetired = (text: string) => RETIRED_STAGE_PHRASES.find((phrase) => words(text).includes(words(phrase)));

describe("the nine journey words", () => {
  it("are exactly the VOCABULARY.md labels, in order, EN and KO", () => {
    expect(JOURNEY_WORD_IDS).toEqual(PINNED.map(([id]) => id));
    for (const [id, en, ko] of PINNED) expect(JOURNEY_WORDS[id as keyof typeof JOURNEY_WORDS], id).toEqual({ en, ko });
    expect(SCENE_ORDER).toEqual(JOURNEY_WORD_IDS);
  });

  it("give every scene the pinned label, step and intent sentence", () => {
    expect(JOURNEY_SCENES.map((scene) => scene.id)).toEqual(PINNED.map(([id]) => id));
    JOURNEY_SCENES.forEach((scene, index) => {
      const [, en, ko, intent] = PINNED[index]!;
      expect(scene.step).toBe(index + 1);
      expect(scene.label).toEqual({ en, ko });
      expect(scene.intent.en).toBe(intent);
      expect(SCENE_BY_ID[scene.id]).toBe(scene);
    });
    expect(JOURNEY_SCENES.filter((scene) => scene.optional).map((scene) => scene.id)).toEqual(["share"]);
  });

  it("every scene id has a STATES.md row, and every copy key is a real rail state", () => {
    for (const scene of JOURNEY_SCENES) {
      expect(STATES_MD_SCENES, scene.id).toContain(scene.id);
      for (const key of Object.keys(scene.copy)) expect(RAIL_STATES as readonly string[], `${scene.id}.${key}`).toContain(key);
    }
  });

  it("place every compile state in exactly one scene, except the two that sit where they stopped", () => {
    const placed = JOURNEY_SCENES.flatMap((scene) => scene.frontierStates);
    expect(new Set(placed).size).toBe(placed.length);
    expect([...placed, "failed", "cancelled"].sort()).toEqual([...COMPILE_STATES].sort());
  });
});

describe("retired words", () => {
  it("never include a journey word, and never repeat", () => {
    const nine = JOURNEY_SCENES.map((scene) => words(scene.label.en));
    for (const retired of RETIRED_WORDS) expect(nine, retired).not.toContain(words(retired));
    expect(new Set(RETIRED_WORDS).size).toBe(RETIRED_WORDS.length);
    expect(RETIRED_WORDS.length).toBeGreaterThan(20);
  });

  it("are not used by any scene label, intent or state sentence", () => {
    for (const scene of JOURNEY_SCENES) {
      expect(RETIRED_STAGE_LABELS.map(words), scene.id).not.toContain(words(scene.label.en));
      const texts = [scene.label.en, scene.intent.en, ...Object.values(scene.copy)];
      for (const text of texts) expect(hasRetired(text), `${scene.id}: "${text}"`).toBeUndefined();
    }
    for (const [name, text] of Object.entries(NOTES)) expect(hasRetired(text), `NOTES.${name}`).toBeUndefined();
  });
});

describe("copy for a held, partial, stopped or locked state", () => {
  const guarded: readonly RailState[] = ["held", "needs-decision", "skipped", "failed-operational", "failed-semantic", "allowance-exhausted"];

  it("never says ready, active, complete or finished", () => {
    for (const scene of JOURNEY_SCENES) {
      for (const state of guarded) {
        const text = scene.copy[state];
        if (text) expect(text, `${scene.id}.${state}`).not.toMatch(FORBIDDEN_FOR_HELD_OR_PARTIAL);
      }
    }
    for (const note of [NOTES.locked, NOTES.cancelled, NOTES.neutralStop, NOTES.operationalStop, NOTES.sizeLimit, NOTES.noReadableFile, NOTES.decisionExpired, NOTES.allowancePages, NOTES.allowanceGeneric, NOTES.unknownState]) {
      expect(note).not.toMatch(FORBIDDEN_FOR_HELD_OR_PARTIAL);
    }
    expect(SCENE_BY_ID.review.copy.held).toBe("On hold for review.");
  });

  it("the guard is not vacuous: it rejects the words it names", () => {
    for (const bad of ["Ready for AI", "Your World is active", "Completed", "Finished reading"]) expect(bad).toMatch(FORBIDDEN_FOR_HELD_OR_PARTIAL);
    for (const fine of ["A version that was held back cannot be activated from the workspace.", "Only you can activate it."]) expect(fine).not.toMatch(FORBIDDEN_FOR_HELD_OR_PARTIAL);
  });

  it("says Ready for AI, if anywhere, only about an activated World", () => {
    for (const scene of JOURNEY_SCENES) for (const [state, text] of Object.entries(scene.copy)) {
      if (/ready for ai/i.test(text!)) expect(state, scene.id).toBe("done");
    }
  });
});
