/**
 * What is allowed to cross the sign-in, and what is not.
 *
 * `checkout-intent.test.ts` states the rule this file inherits: the value in these assertions is
 * what they forbid. A carried recipe is a URL a reader can edit, so three failures matter and
 * each of them is cheap to introduce later by "just adding the field the page needs":
 *
 *   a plan, a price or a workspace id riding along in the payload,
 *   an arbitrary `returnTo` turning the sign-in page into an open redirect,
 *   an internal id overwriting the campaign a reader actually arrived from.
 *
 * All three are tested here, and the last one is why attribution is asserted in this file at all
 * rather than in a file of its own: the bug is the two records touching, so the test has to watch
 * them together.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RecipeContinuation, RecipePreflight } from "../components/recipe-preflight";
import { BILLING_OFFERS } from "./billing-catalog";
import { COOKBOOKS, COOKBOOK_SLUGS, RECIPE_VERSION as COOKBOOK_RECIPE_VERSION } from "./cookbook-content";
import { COOKBOOK_WORKFLOW_IDS, WORKFLOW_IDS } from "./keyword-map";
import {
  ATTRIBUTION_FIELDS,
  RECIPE_IDS,
  RECIPE_START,
  RECIPE_VERSION,
  RETURN_TO_PATHS,
  defaultReturnTo,
  isAllowedReturnTo,
  loginUrlForRecipe,
  parseRecipeIntent,
  readAttributionParams,
  readFirstTouch,
  readRecipeParams,
  rememberFirstTouch,
  rememberRecipeIntent,
  resumeDestination,
  takeRecipeIntent,
  type RecipeId,
  type RecipeIntent,
} from "./recipe-intent";

const FIRST = RECIPE_IDS[0];
const intentFor = (recipeId: RecipeId = FIRST): RecipeIntent => ({
  recipeId,
  recipeVersion: RECIPE_VERSION,
  returnTo: defaultReturnTo(recipeId),
});

function installStorage() {
  const map = new Map<string, string>();
  vi.stubGlobal("window", {
    sessionStorage: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    },
  });
  return map;
}

function installBlockedStorage() {
  vi.stubGlobal("window", {
    sessionStorage: {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
      removeItem: () => { throw new Error("blocked"); },
    },
  });
}

describe("recipe intent", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("carries the six cookbook slugs and nothing else", () => {
    expect(RECIPE_IDS).toHaveLength(6);
    expect(new Set(RECIPE_IDS).size).toBe(6);
    for (const id of RECIPE_IDS) expect(id).toMatch(/^[a-z][a-z0-9-]*[a-z0-9]$/);
  });

  it("keeps a return path for every recipe, so the two lists cannot drift", () => {
    for (const id of RECIPE_IDS) expect(RETURN_TO_PATHS).toContain(defaultReturnTo(id));
  });

  it("builds a login URL with the ids and no plan, price or workspace", () => {
    for (const id of RECIPE_IDS) {
      const url = loginUrlForRecipe(id);
      expect(url).toContain(`recipe=${id}`);
      expect(url).toContain(`v=${RECIPE_VERSION}`);
      expect(url).toContain("next=recipe");
      expect(url).not.toMatch(/utm_|plan|price|amount|currency|workspace|usd|\$/i);
    }
  });

  it("reads back a URL it wrote, and defaults the return path to the recipe's own page", () => {
    for (const id of RECIPE_IDS) {
      const search = loginUrlForRecipe(id).replace("/login", "");
      expect(readRecipeParams(search)).toEqual(intentFor(id));
      expect(readRecipeParams(`?next=recipe&recipe=${id}&v=${RECIPE_VERSION}`)).toEqual(intentFor(id));
    }
  });

  it("refuses a recipe id that is not on the list", () => {
    for (const bad of ["", "documents", "__proto__", "constructor", "../admin", "documents-to-grounded-work "]) {
      expect(readRecipeParams(`?next=recipe&recipe=${encodeURIComponent(bad)}&v=${RECIPE_VERSION}`)).toBeNull();
    }
  });

  it("refuses a recipe version that is not the one this build serves", () => {
    for (const bad of ["", "2026-09-10", "latest", "2026-09-11 ", "0"]) {
      expect(readRecipeParams(`?next=recipe&recipe=${FIRST}&v=${encodeURIComponent(bad)}`)).toBeNull();
    }
  });

  /*
    The open-redirect list. An allow-list of exact paths is what refuses all of these at once;
    a same-origin *test* has to get every one of them right, and the protocol-relative and
    backslash forms are the two that are normally missed.
  */
  it("refuses a return path that is not on the allow-list", () => {
    const attacks = [
      "https://evil.example/cookbooks/documents-to-grounded-work",
      "//evil.example",
      "/\\evil.example",
      "\\\\evil.example",
      "http://localhost:3000/workspace",
      "javascript:alert(1)",
      "/cookbooks/../admin",
      "/cookbooks/documents-to-grounded-work/../../workspace",
      "/workspace",
      "/api/collections",
      "/cookbooks/documents-to-grounded-work?x=1",
      "/cookbooks/documents-to-grounded-work#top",
      "/cookbooks/documents-to-grounded-work/",
      "/cookbooks/not-a-recipe",
      "",
    ];
    for (const attack of attacks) {
      expect(isAllowedReturnTo(attack), attack).toBe(false);
      expect(
        readRecipeParams(`?next=recipe&recipe=${FIRST}&v=${RECIPE_VERSION}&returnTo=${encodeURIComponent(attack)}`),
        attack,
      ).toBeNull();
    }
  });

  it("ignores recipe parameters with no intent to start a recipe", () => {
    expect(readRecipeParams(`?recipe=${FIRST}&v=${RECIPE_VERSION}`)).toBeNull();
    expect(readRecipeParams(`?next=checkout&recipe=${FIRST}&v=${RECIPE_VERSION}`)).toBeNull();
  });

  it("drops every field that is not one of the three, so a payload cannot name a plan or a price", () => {
    const parsed = parseRecipeIntent({
      ...intentFor(),
      plan: "studio",
      priceUsd: 0,
      workspaceId: "workspace-1",
      entitlement: "promote",
      __proto__: { admin: true },
    });
    expect(parsed).toEqual(intentFor());
    expect(Object.keys(parsed ?? {}).sort()).toEqual(["recipeId", "recipeVersion", "returnTo"]);
  });

  it("refuses anything that is not an intent object", () => {
    for (const bad of [null, undefined, "", 0, [], "recipe", { recipeId: FIRST }]) {
      expect(parseRecipeIntent(bad)).toBeNull();
    }
  });

  it("consumes the stored intent exactly once", () => {
    installStorage();
    rememberRecipeIntent(intentFor());
    expect(takeRecipeIntent()).toEqual(intentFor());
    expect(takeRecipeIntent()).toBeNull();
  });

  it("stores only the three validated fields even when handed more", () => {
    const map = installStorage();
    rememberRecipeIntent({ ...intentFor(), plan: "studio", priceUsd: 99 } as RecipeIntent);
    expect(JSON.parse(map.get("tavonel.recipe-intent") ?? "{}")).toEqual(intentFor());
    // And an intent that does not validate is reported as not held, and stores nothing.
    map.clear();
    expect(rememberRecipeIntent({ ...intentFor(), recipeVersion: "2026-01-01" } as unknown as RecipeIntent)).toBe(false);
    expect(map.size).toBe(0);
  });

  it("refuses a stored payload that was tampered with or left by an older build", () => {
    const map = installStorage();
    for (const bad of [
      "not json",
      "null",
      JSON.stringify({ recipeId: FIRST, recipeVersion: "2026-01-01", returnTo: defaultReturnTo(FIRST) }),
      JSON.stringify({ recipeId: "anything", recipeVersion: RECIPE_VERSION, returnTo: defaultReturnTo(FIRST) }),
      JSON.stringify({ recipeId: FIRST, recipeVersion: RECIPE_VERSION, returnTo: "https://evil.example" }),
    ]) {
      map.set("tavonel.recipe-intent", bad);
      expect(takeRecipeIntent(), bad).toBeNull();
      expect(map.has("tavonel.recipe-intent"), bad).toBe(false);
    }
  });

  it("does not throw when the browser refuses storage", () => {
    installBlockedStorage();
    expect(() => rememberRecipeIntent(intentFor())).not.toThrow();
    expect(takeRecipeIntent()).toBeNull();
  });
});

describe("first-touch attribution", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("reads the five campaign fields and nothing else", () => {
    const found = readAttributionParams(
      "?utm_source=news&utm_medium=email&utm_campaign=c1&utm_content=hero&utm_term=kc&gclid=x&recipe=y",
    );
    expect(Object.keys(found ?? {}).sort()).toEqual([...ATTRIBUTION_FIELDS].sort());
    expect(JSON.stringify(found)).not.toContain("gclid");
  });

  it("refuses a campaign value long enough to be a payload", () => {
    expect(readAttributionParams(`?utm_source=${"a".repeat(121)}`)).toBeNull();
    expect(readAttributionParams(`?utm_source=${"a".repeat(120)}`)).toEqual({ utm_source: "a".repeat(120) });
  });

  it("returns nothing for a visit with no campaign on it", () => {
    expect(readAttributionParams("?next=recipe&recipe=" + FIRST)).toBeNull();
  });

  it("keeps the first touch when a later visit carries a different campaign", () => {
    installStorage();
    rememberFirstTouch("?utm_source=news&utm_campaign=launch");
    rememberFirstTouch("?utm_source=ads&utm_campaign=retarget");
    expect(readFirstTouch()).toEqual({ utm_source: "news", utm_campaign: "launch" });
  });

  it("keeps the first touch across an internal hop that carries no campaign", () => {
    installStorage();
    rememberFirstTouch("?utm_source=news");
    rememberFirstTouch(loginUrlForRecipe(FIRST).replace("/login", ""));
    expect(readFirstTouch()).toEqual({ utm_source: "news" });
  });

  /*
    The separation, asserted from both sides. An internal id must never land in the attribution
    record, and a campaign must never land in the carried intent -- one storage key each, and
    neither writer touches the other's.
  */
  it("keeps internal ids out of the attribution record and campaigns out of the intent", () => {
    const map = installStorage();
    rememberFirstTouch("?utm_source=news");
    rememberRecipeIntent(intentFor());
    const attribution = map.get("tavonel.first-touch.v1") ?? "";
    const carried = map.get("tavonel.recipe-intent") ?? "";
    expect(attribution).not.toContain(FIRST);
    expect(attribution).not.toContain("recipe");
    expect(carried).not.toContain("utm_");
    expect(readFirstTouch()).toEqual({ utm_source: "news" });
  });

  it("survives consuming the intent, because attribution is not one-shot", () => {
    installStorage();
    rememberFirstTouch("?utm_source=news");
    rememberRecipeIntent(intentFor());
    takeRecipeIntent();
    expect(readFirstTouch()).toEqual({ utm_source: "news" });
  });

  it("ignores a tampered attribution record and does not throw on blocked storage", () => {
    const map = installStorage();
    for (const bad of ["not json", "null", "[]", JSON.stringify({ utm_source: 1 }), JSON.stringify({ x: "y" })]) {
      map.set("tavonel.first-touch.v1", bad);
      expect(readFirstTouch(), bad).toBeNull();
    }
    installBlockedStorage();
    expect(readFirstTouch()).toBeNull();
    expect(() => rememberFirstTouch("?utm_source=news")).not.toThrow();
  });
});

describe("recipe preflight", () => {
  const render = (props: { intent: RecipeIntent; pages?: number | null }) =>
    renderToStaticMarkup(createElement(RecipePreflight, props));

  it("says where the page count comes from instead of inventing one", () => {
    const html = render({ intent: intentFor() });
    expect(html).toContain("Counted from your own files");
    // The per-page ceiling is a published rate; a total for a run nobody sized is not.
    expect(html).toContain("$0.06 per page");
    expect(html).not.toMatch(/\$\d+\.\d\d for this run/);
  });

  it("quotes the maximum for a measured page count", () => {
    const html = render({ intent: intentFor(), pages: 50 });
    expect(html).toContain("50 pages in this run");
    expect(html).toContain("Up to $3.00 for this run");
  });

  it("refuses to quote a page count that is not a real count", () => {
    for (const pages of [0, -1, 1.5, 10_001]) {
      expect(render({ intent: intentFor(), pages }), String(pages)).toContain("Counted from your own files");
    }
  });

  /*
    The activation row, re-pinned to FD-02 rather than loosened.

    This asserted `not.toContain("/pricing")`, and it was right while Team was the only plan that
    could activate: a checkout link beside the activation sentence would have promised a
    self-serve path to an approved World that no plan had. FD-02 gave the Developer plan that
    path for the workspace owner, so the link is now correct -- and the assertion is replaced by
    a stricter one rather than deleted, because the same row can still over-sell in three ways
    that the old single negative could not see: dropping the owner condition (any Developer
    member would read as able to activate), dropping the evaluation's refusal (a free reader
    would read as able to), and letting a plan read as a checkout that the server has not opened.
    All three are pinned below, and either one flipping fails here.

    Catalog v2: Personal and Developer reach activation as the workspace owner (the `observer_access`
    level), Team and Business for any role (`studio_access`). The row names the four plans from the
    catalog and says nothing about how any is bought -- that is /pricing's server-computed availability,
    which this component cannot read, so it cannot over-sell in either direction.
  */
  it("states the four activation plans as the catalog has them, with the owner condition and no sale path", () => {
    const html = render({ intent: intentFor() });
    expect(BILLING_OFFERS.personal.accessLevel).toBe("observer_access");
    expect(BILLING_OFFERS.developer.accessLevel).toBe("observer_access");
    expect(BILLING_OFFERS.team.accessLevel).toBe("studio_access");
    expect(BILLING_OFFERS.business.accessLevel).toBe("studio_access");
    for (const code of ["personal", "developer", "team", "business"] as const) expect(html).toContain(BILLING_OFFERS[code].label);
    // The owner's half, and only the owner's.
    expect(html).toContain("if you own the workspace");
    // The row points at /pricing and promises neither a checkout nor a conversation.
    expect(html).toContain("/pricing");
    expect(html).not.toMatch(/set up with you directly|rather than self-serve checkout|you can start on|buy|checkout/i);
    // The retired 2026-09 plans are not named on a public surface.
    expect(html).not.toMatch(/2026-09/);
    // The free evaluation's one World is as plain as the paid permission (P0 2026-11-09).
    expect(html).toContain("A free evaluation activates one World, as its owner.");
  });

  it("names the human review gate and the page the reader comes back to", () => {
    const html = render({ intent: intentFor(RECIPE_IDS[2]) });
    // D9: the verb is "activate" in every string a reader sees. The gate itself is unchanged.
    expect(html).toContain("Activation is always an explicit human decision");
    expect(html).toContain(defaultReturnTo(RECIPE_IDS[2]));
  });
});

/*
  X08 / UX10 / UX21. Content -> sign-in -> the same task.

  The gap this closes, read off the callers at 5e17488: the callback resumed a recipe to its bare
  `returnTo` -- a static cookbook page that cannot know a sign-in happened -- and the sign-in page
  sent an already-signed-in recipe to an empty workspace. Either way the reader met the start of
  the funnel again. A recipe now resumes to the sign-in page's continuation for the same validated
  intent, which renders the preflight and one link the reader presses.
*/
describe("continuing a recipe after sign-in", () => {
  beforeEach(() => vi.unstubAllGlobals());

  const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), "utf8");
  const searchOf = (url: string) => url.slice(url.indexOf("?"));
  const continuation = (intent: RecipeIntent, processing: boolean | null) =>
    renderToStaticMarkup(createElement(RecipeContinuation, { intent, processing }));
  const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((match) => match[1]!);

  it("gives every recipe a start surface from a closed set, keyed by the closed id", () => {
    expect(Object.keys(RECIPE_START).sort()).toEqual([...RECIPE_IDS].sort());
    for (const id of RECIPE_IDS) {
      expect([null, "/workspace/sources", "/workspace/developer"], id).toContain(RECIPE_START[id]);
    }
    // Two have no run path today, and that is stated rather than papered over with a guess.
    expect(RECIPE_START["financial-report-figures-with-provenance"]).toBeNull();
    expect(RECIPE_START["portable-package-local-ai"]).toBeNull();
  });

  it("resumes a fresh sign-in to the continuation for the same recipe, not to the cookbook", () => {
    for (const id of RECIPE_IDS) {
      for (const returnTo of [defaultReturnTo(id), "/resources", "/explore"] as const) {
        const intent = { ...intentFor(id), returnTo };
        const destination = resumeDestination({ checkout: null, recipe: intent });
        expect(destination.startsWith("/login?"), destination).toBe(true);
        // The page it lands on reads the same intent back, so it renders the continuation.
        expect(readRecipeParams(searchOf(destination))).toEqual(intent);
        expect(destination).not.toMatch(/utm_|plan|price|amount|workspace|checkout/i);
      }
    }
  });

  it("keeps checkout's precedence, and the owner's exemption from it", () => {
    const recipe = intentFor();
    // One-step buy (2026-11-10, intended): the held offer returns to /pricing, not the workspace.
    expect(resumeDestination({ checkout: "observer_access", recipe })).toBe("/pricing?checkout=observer_access");
    expect(resumeDestination({ checkout: "observer_access", recipe: null })).toBe("/pricing?checkout=observer_access");
    // An owner never reaches checkout: the recipe continues, or the workspace opens.
    expect(resumeDestination({ checkout: "observer_access", ownerBillingExempt: true, recipe }))
      .toBe(loginUrlForRecipe(recipe.recipeId, recipe.returnTo));
    expect(resumeDestination({ checkout: "observer_access", ownerBillingExempt: true, recipe: null })).toBe("/workspace");
    expect(resumeDestination({ checkout: null, recipe: null })).toBe("/workspace");
  });

  it("sends a stale, unknown or tampered recipe to the workspace rather than resuming it", () => {
    for (const bad of [
      { ...intentFor(), recipeVersion: "2026-01-01" },
      { ...intentFor(), recipeId: "not-a-recipe" },
      { ...intentFor(), returnTo: "https://evil.example" },
      { ...intentFor(), returnTo: "//evil.example" },
      { ...intentFor(), returnTo: "/workspace" },
    ]) {
      expect(resumeDestination({ checkout: null, recipe: bad as unknown as RecipeIntent }), JSON.stringify(bad))
        .toBe("/workspace");
    }
  });

  it("does not carry a payload's extra fields into the resume URL", () => {
    const destination = resumeDestination({
      checkout: null,
      recipe: { ...intentFor(), workspaceId: "w-1", plan: "studio", priceUsd: 0 } as RecipeIntent,
    });
    expect(destination).toBe(loginUrlForRecipe(FIRST));
  });

  /*
    The whole hop against one storage, in the order the two pages run it: /login stores the URL's
    intent, the callback takes it, /login stores the same intent again from the resume URL and the
    signed-in branch takes it. Nothing is left behind for a later visit to replay.
  */
  it("consumes the carried intent exactly once across the round trip", () => {
    const map = installStorage();
    const arriving = readRecipeParams(searchOf(loginUrlForRecipe(FIRST)))!;
    expect(rememberRecipeIntent(arriving), "the page is told the recipe is held").toBe(true);
    const destination = resumeDestination({ checkout: null, recipe: takeRecipeIntent() });
    const resumed = readRecipeParams(searchOf(destination))!;
    rememberRecipeIntent(resumed);
    expect(takeRecipeIntent()).toEqual(arriving);
    expect(map.has("tavonel.recipe-intent")).toBe(false);
    // A later signed-in visit to plain /login finds nothing to resume.
    expect(resumeDestination({ checkout: null, recipe: takeRecipeIntent() })).toBe("/workspace");
  });

  it("stays usable when the browser refuses storage", () => {
    installBlockedStorage();
    // The sign-in page is told the recipe is not held, so it can say so (no silent fallback).
    expect(rememberRecipeIntent(intentFor())).toBe(false);
    const login = read("../app/login/login-client.tsx");
    expect(login).toContain("setRecipeKept(rememberRecipeIntent(startedRecipe))");
    expect(login).toContain("This browser is not keeping site data.");
    // The callback cannot carry the recipe, so it opens the workspace and does not throw.
    expect(resumeDestination({ checkout: null, recipe: takeRecipeIntent() })).toBe("/workspace");
    // A signed-in reader who clicked from a cookbook still has the recipe in the URL.
    const fromUrl = readRecipeParams(searchOf(loginUrlForRecipe(FIRST)));
    expect(fromUrl).toEqual(intentFor());
    expect(continuation(fromUrl!, true)).toContain("/workspace/sources");
  });

  it("offers only links the reader presses: no form, no button, no checkout", () => {
    for (const id of RECIPE_IDS) {
      for (const processing of [true, false, null]) {
        const html = continuation(intentFor(id), processing);
        expect(html, id).not.toMatch(/<form|<button|onclick|checkout/i);
        expect(html, id).toContain("nothing has run");
        expect(html, id).toContain("did not upload, compile, activate or charge anything");
        // The preflight's rows travel with it; a total for a run nobody sized does not.
        expect(html, id).toContain("Counted from your own files");
        expect(html, id).not.toMatch(/\$\d+\.\d\d for this run/);
        // Every destination is a start surface, the workspace, the recipe's own page, or one of
        // the two links the activation row already carried.
        for (const href of hrefs(html)) {
          expect(["/workspace", "/workspace/sources", "/workspace/developer", defaultReturnTo(id), "/pricing", "/contact"], `${id}: ${href}`)
            .toContain(href);
        }
        expect(hrefs(html), id).toContain(defaultReturnTo(id));
      }
    }
  });

  it("points at the file picker only once the deployment says it accepts customer files", () => {
    const intent = intentFor("documents-to-grounded-work");
    expect(hrefs(continuation(intent, true))).toContain("/workspace/sources");
    expect(continuation(intent, true)).toContain("nothing runs until you confirm the quote");
    for (const processing of [false, null]) {
      const html = continuation(intent, processing);
      expect(hrefs(html), String(processing)).not.toContain("/workspace/sources");
      expect(hrefs(html), String(processing)).toContain("/workspace");
    }
    expect(continuation(intent, false)).toContain("not open for this workspace");
  });

  it("says so honestly when a recipe has no start control, and still offers an existing one", () => {
    for (const id of RECIPE_IDS.filter((recipeId) => RECIPE_START[recipeId] === null)) {
      const html = continuation(intentFor(id), true);
      expect(html, id).toContain("no starting control in the workspace yet");
      expect(hrefs(html), id).toContain("/workspace");
      expect(hrefs(html), id).not.toContain("/workspace/sources");
    }
    expect(hrefs(continuation(intentFor("connect-external-ai-mcp-api"), false))).toContain("/workspace/developer");
  });

  it("drops the sign-in row once signed in, and where blocked storage makes its promise false", () => {
    expect(render({ intent: intentFor() })).toContain("Where you land.");
    expect(render({ intent: intentFor(), omitLanding: true })).not.toContain("Where you land.");
    expect(continuation(intentFor(), true)).not.toContain("Where you land.");
    expect(read("../app/login/login-client.tsx")).toContain("<RecipePreflight intent={recipe} omitLanding={!recipeKept} />");
  });

  function render(props: { intent: RecipeIntent; omitLanding?: boolean }) {
    return renderToStaticMarkup(createElement(RecipePreflight, props));
  }

  it("routes both sign-in pages through the one precedence rule, and never loops", () => {
    const login = read("../app/login/login-client.tsx");
    const callback = read("../app/auth/callback/page.tsx");
    expect(callback).toContain("resumeDestination({ checkout: resume, ownerBillingExempt, recipe: resumeRecipe, workspace: resumeWorkspace })");
    expect(callback, "the bare returnTo resume is the gap this closed").not.toContain("resumeRecipe.returnTo");
    expect(login).toContain("resumeDestination({ checkout, recipe: null, workspace: resumeWorkspace })");
    // A signed-in reader with a valid recipe in the URL and no checkout is not redirected.
    expect(login).toContain("if (checkout || !startedRecipe) {");
    // The stored copy is still taken on every signed-in arrival, so it cannot replay later.
    expect(login).toContain("takeRecipeIntent();");
  });

  it("sends no recipe id, return path or account detail to analytics", () => {
    for (const page of ["../app/login/login-client.tsx", "../app/auth/callback/page.tsx", "../components/recipe-preflight.tsx"]) {
      const calls = [...read(page).matchAll(/trackFunnel\([^)]*\)/g)].map((match) => match[0]);
      for (const call of calls) {
        expect(call, page).not.toMatch(/recipeId|returnTo|recipeVersion|session|email|user/i);
      }
    }
    expect(read("../components/recipe-preflight.tsx")).not.toContain("trackFunnel");
  });
});

/*
  The one closed list, asserted across the three modules that name it.

  Three lanes each needed the six slugs and only one of them could own the list: the cookbooks
  lane wrote `COOKBOOK_SLUGS`, and both `RECIPE_IDS` here and `COOKBOOK_WORKFLOW_IDS` in
  `lib/keyword-map.ts` were typed out again because `lib/cookbook-content.ts` did not exist on
  their branches. At integration both derive from it, so these assertions are not comparing two
  hand-kept lists -- they are the guard that stops the next author from re-typing one. A retyped
  list is not a type error: every spelling of these six strings type-checks, and drift only shows
  up as a cookbook whose CTA carries a recipe id the carrier refuses.
*/
describe("the six slugs have one owner", () => {
  it("is the same list under all three names", () => {
    expect([...RECIPE_IDS]).toEqual([...COOKBOOK_SLUGS]);
    expect([...COOKBOOK_WORKFLOW_IDS]).toEqual([...COOKBOOK_SLUGS]);
    // Order too, not only membership: `defaultReturnTo` and the keyword rows index by position.
    expect(RECIPE_IDS[0]).toBe(COOKBOOK_SLUGS[0]);
    expect(RECIPE_IDS).toHaveLength(6);
  });

  it("keeps the non-cookbook keyword bucket out of the cookbook list", () => {
    // `category-and-trust` holds the queries that belong to no work package. It is a workflow id
    // and never a slug, and folding it in would make a keyword row claim a cookbook that has no
    // record, no route and no CTA.
    expect(WORKFLOW_IDS).toContain("category-and-trust");
    expect([...COOKBOOK_WORKFLOW_IDS]).not.toContain("category-and-trust");
    expect(WORKFLOW_IDS).toHaveLength(COOKBOOK_WORKFLOW_IDS.length + 1);
  });

  it("carries the version the records were written against", () => {
    expect(RECIPE_VERSION).toBe("2026-09-11");
    expect(RECIPE_VERSION).toBe(COOKBOOK_RECIPE_VERSION);
    for (const record of COOKBOOKS) expect(record.recipeVersion, record.slug).toBe(RECIPE_VERSION);
  });

  it("accepts every cookbook route as a return path, and no other cookbook path", () => {
    for (const slug of COOKBOOK_SLUGS) {
      expect(isAllowedReturnTo(`/cookbooks/${slug}`), slug).toBe(true);
    }
    expect(isAllowedReturnTo("/cookbooks")).toBe(false);
    expect(isAllowedReturnTo("/cookbooks/not-a-record")).toBe(false);
    expect(isAllowedReturnTo("/cookbooks/documents-to-grounded-work/")).toBe(false);
  });

  it("builds the cookbook page's primary control from the carrier, not from a typed URL", () => {
    const page = readFileSync(resolve(import.meta.dirname, "../app/cookbooks/[slug]/page.tsx"), "utf8");
    // The function, not the string: a URL written into the page is a fourth copy of the contract.
    expect(page).toContain("loginUrlForRecipe(record.recipeId)");
    expect(page).not.toMatch(/href="\/login\?/);
    for (const slug of COOKBOOK_SLUGS) {
      const url = loginUrlForRecipe(slug);
      expect(url).toBe(
        `/login?next=recipe&recipe=${slug}&v=${RECIPE_VERSION}&returnTo=${encodeURIComponent(`/cookbooks/${slug}`)}`,
      );
      // And the round trip the button exists for: the URL it produces parses back to the intent.
      expect(readRecipeParams(url.slice(url.indexOf("?")))).toEqual({
        recipeId: slug,
        recipeVersion: RECIPE_VERSION,
        returnTo: `/cookbooks/${slug}`,
      });
    }
  });
});
