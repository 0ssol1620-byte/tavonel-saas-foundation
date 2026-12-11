/*
  The five decisions the 2026-12-11 UI/UX overhaul opens with, written where a reviewer and a test can both
  read them (the long form, with evidence, is the overhaul plan: deliverables/tavonel-web-design-overhaul-plan-2026-12-11.md).

  Each decision names what was chosen, what was refused, why, and what fails if a later change quietly undoes it.
  The alternative would be a prose memo nobody greps: the two rules that matter most — where ambient motion is
  allowed and whether a generated photograph may stand in for a product — are also pinned as data in
  `lib/visual-motion.ts` and the route render tests as those land.
*/

export type DesignDecisionId = "D1" | "D2" | "D3" | "D4" | "D5";

export type DesignDecision = {
  readonly id: DesignDecisionId;
  readonly question: string;
  /** What this program does, in the present tense. */
  readonly choice: string;
  /** The options this decision did not take, named so a later reversal is an argument rather than a drift. */
  readonly refused: readonly string[];
  readonly because: string;
  /** What would fail if the choice were undone: suites, gates or scripts by their real names. */
  readonly enforcedBy: readonly string[];
};

/* D1 keeps the repository's oldest visual rule but narrows its wording to the truth: ambient loop motion is
   allowed on exactly two surfaces, and nowhere else. The surfaces are a closed list, not a category. */
export const AMBIENT_SURFACES: readonly string[] = Object.freeze(["/", "/world"]);

export const DESIGN_DECISIONS: readonly DesignDecision[] = Object.freeze([
  Object.freeze({
    id: "D1",
    question: "Does the site keep its \"no loop motion\" rule?",
    choice: "Ambient loop motion is allowed on / and /world only, inside a frame budget, with a stop control and a full stop under prefers-reduced-motion.",
    refused: ["Keep the rule everywhere (the hero would stay a still image)", "Allow loop motion across the site"],
    because:
      "The hero is the one place a visitor watches before reading, and /world is the product surface itself. Everywhere else motion competes with text, and the rule was written for exactly that.",
    enforcedBy: ["lib/visual-motion.test.ts", "lib/v34/world-budget.test.ts", "components/v34/world/world-island.tsx (data-ambient, data-mode)"],
  }),
  Object.freeze({
    id: "D2",
    question: "Do the five generated photographs stay on the marketing routes?",
    choice: "All five leave the marketing routes; the files and their manifest stay in the repository so the integrity test keeps its subject.",
    refused: ["Keep one", "Keep all five behind the concept-image label"],
    because:
      "A generated image labelled as a concept still reads as \"this team had nothing real to show\". The routes that used them now carry product components the repository already owns.",
    enforcedBy: ["lib/v34/blueprint-art.test.ts", "public/art/MANIFEST.json", "lib/v34/routes-*.test.ts"],
  }),
  Object.freeze({
    id: "D3",
    question: "Does the home hero run the live World on a phone?",
    choice: "Yes: the same 567 records in WebGL under 900px, with a device-pixel-ratio ladder (2 -> 1.5 -> 1) and a stop when the frame budget is missed.",
    refused: ["Keep the static image under 900px", "Draw a smaller LOD graph on phones"],
    because:
      "The island is already in the / bundle, so a phone paying for the code and seeing a still image is the worst of both. A different graph on a phone would make the \"same data\" claim false.",
    enforcedBy: ["components/v34/world/world-island.tsx (HERO_LIVE_QUERY, data-node-count)", "lib/client-route-weight.test.ts", "lib/v34/world-budget.test.ts"],
  }),
  Object.freeze({
    id: "D4",
    question: "Re-shoot the 72-second film now, or keep the current cut?",
    choice: "Keep the current 72-second cut and add six chapter markers (Scan, Approve, Compile, Ask, Evidence, Changes); a re-shoot is its own later track.",
    refused: ["Re-shoot before the page changes", "Drop the film"],
    because:
      "The film is already the honest record of the product; re-shooting it delays every page that would carry its chapters, and the chapters are what make it navigable.",
    enforcedBy: ["components/compile-stage-player.tsx", "lib/v34/film-quiet-proof.test.ts", "components/v34/routes/home/film-slot.tsx"],
  }),
  Object.freeze({
    id: "D5",
    question: "Where do the evidence bands get a document for each persona?",
    choice: "Compile three synthetic samples (a financial filing, a property register, a personal note) through the real compiler, labelled as synthetic inside the frame.",
    refused: ["Show the research paper on every route", "Leave the bands to the four archetypes without persona samples"],
    because:
      "A TRAPPIST-1 page under /trading reads as more fake than no picture at all; and a band on every route would make /trading and /realestate pictureless pages.",
    enforcedBy: ["lib/signed-product-demo.ts", "components/sample-world-frame.tsx", "lib/v34/persona-samples.ts (PR-6)"],
  }),
]);

export const designDecision = (id: DesignDecisionId): DesignDecision => {
  const found = DESIGN_DECISIONS.find((decision) => decision.id === id);
  if (!found) throw new Error(`No design decision ${id}`);
  return found;
};
