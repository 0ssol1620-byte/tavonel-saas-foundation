import { primaryCallToAction } from "../lib/commercial-state";
const playwrightPackage = process.env.PLAYWRIGHT_TEST_PACKAGE ?? "@playwright/test";
const playwrightModule = await import(playwrightPackage);
const { expect, test } = "test" in playwrightModule ? playwrightModule : playwrightModule.default;

type Page = import("@playwright/test").Page;

/*
  The Explore stage, act by act.

  The unit tests own the arithmetic: `explore-change.test.ts` proves the counts came from two
  compiles, `visual-world-model.test.ts` proves the composition was chosen from the read model.
  What only a browser can answer is whether any of it reaches the screen -- whether the world is
  drawn, whether an object opens onto its own page region, whether the machine detail is really
  absent until it is asked for, and whether a phone gets a stacked flow instead of a squeezed
  desktop.
*/

const STAGE = '[data-visual-world="explore"]';
const NODE = "[data-visual-node]";

/*
  Narrow is a breakpoint, not a list of project names.

  These tests used to branch on `project.name === "390" || "360"`, which is only the same
  question as "is this the stacked flow?" for the two projects someone happened to think of. The
  stage's breakpoint is `NARROW_STAGE_QUERY` in `components/world-visual/use-stage-media.ts` --
  `(max-width: 820px)` -- so the 768 project was on the phone path while every desktop-only
  assertion in this file still ran against it, and five tests failed for a reason none of them
  was about: no inline edge labels, an object that stops on the object step, no Previous/Next
  until the step after that.

  The viewport width is the part a `test.skip` can read before the page exists. `Act 1` asserts
  below that the stage's own `data-narrow` agrees with it, so this constant cannot drift away
  from the stylesheet without a test saying so.
*/
const NARROW_STAGE_MAX = 820;
const isNarrow = (page: Page) => (page.viewportSize()?.width ?? 1440) <= NARROW_STAGE_MAX;

async function enterWorld(page: Page) {
  await page.goto("/explore");
  await page.getByRole("button", { name: "Relations ↗" }).click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "world");
}

test("the entry offers source evidence before graph navigation", async ({ page }) => {
  // Release 2: the consent card appears 8 s after mount and could cover a target mid-test; this
  // case also walks the proof journey below, so it starts with a stored refusal.
  await page.addInitScript(() => localStorage.setItem("tavonel.analytics-consent.v1", JSON.stringify({ allowed: false, expires: Date.now() + 86_400_000 })));
  await page.goto("/explore");
  // The tagline is under the H1 and nowhere else (P2 polish): once, not twice.
  await expect(page.getByRole("heading", { name: "Explore the World" })).toBeVisible();
  await expect(page.getByText(/Follow it to the source/)).toHaveCount(1);
  await expect(
    page.getByLabel("Find a sample question"),
  ).toBeVisible();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "entry");
  await expect(page.getByText(/Read-only sample · sources captured/)).toBeVisible();
  // §49: none of this is on the default surface.
  await expect(page.locator("body")).not.toContainText(/sha256:/);
  await expect(page.locator("body")).not.toContainText(/BBOX|not_yet/i);
  await expect(page.locator("body")).not.toContainText(/trusted by|customer success|certified/i);

  /*
    §8-7's Guided Proof Journey (2026-12-09): the four steps, walked in order, with no account.

    Walked in this case rather than a new one because it is the same story -- what the entry offers
    and where each offer goes -- and because the Product QA shards are sized by a pinned total of
    listed tests (`.github/workflows/launch-qa.yml`), which a new case cannot move from here.

    The unit suite owns the data: `lib/explore-proof-journey.test.ts` proves every step's callback
    is an opener the stage already had, and that the recorded reply is the sample's own text about
    the sample's own region. What only a browser can answer is whether a reader can get from step
    01 to step 04 without signing in, whether returning to the tour keeps the step marked, and
    whether the MCP panel says it is a recording where it is read.
  */
  const journey = page.locator("[data-proof-journey]");
  const step = (id: string) => page.locator(`[data-proof-step="${id}"]`);
  const toTour = () => page.locator(`${STAGE} nav[aria-label="Acts"] button`).first().click();
  await expect(journey.getByRole("heading", { name: "Check one answer in four steps. No account needed." })).toBeVisible();
  await expect(journey).toContainText("0 of 4 done");

  // 01: the passage opens in the Evidence act, on the region the answer cites.
  await step("evidence").getByRole("button", { name: "Open the source passage" }).click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "evidence");
  await expect(page.locator(`${STAGE} [data-source-locator]`).first()).toBeVisible();

  // Back to the tour through the rail's own entry button: the step stays marked walked.
  await toTour();
  await expect(step("evidence")).toHaveAttribute("data-walked", "1");

  // 02: the World opens on the object that passage supports.
  await step("world").getByRole("button", { name: "See what it connects to" }).click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "world");

  // 03: the comparison of two complete compiles, with its measured counts.
  await toTour();
  await step("change").getByRole("button", { name: "See what four filings changed" }).click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "change_compare");
  await expect(page.getByText("Objects reached", { exact: true })).toBeVisible();

  // 04: the recorded MCP reply, opened in place and announced as collapsed first.
  await toTour();
  const mcp = step("mcp").getByRole("button", { name: "See what your AI receives" });
  await expect(mcp).toHaveAttribute("aria-expanded", "false");
  await mcp.click();
  await expect(mcp).toHaveAttribute("aria-expanded", "true");
  const exchange = page.locator('[data-proof-exchange="recorded"]');
  await expect(exchange).toBeVisible();
  await expect(exchange).toContainText("RECORDED RESPONSE");
  await expect(exchange).toContainText('"name": "search_world"');
  await expect(exchange).toContainText("isError");
  // The boundary travels with the panel, not two clicks away.
  await expect(exchange).toContainText("Opening it sends nothing to TAVONEL");
  await expect(exchange).toContainText("approved workspaces only");
  await expect(journey).toContainText("4 of 4 done");
});

test("Act 1 draws a curated composition of compiled objects", async ({ page }) => {
  await enterWorld(page);
  // The stage's own answer to "am I the stacked flow?", pinned against the width this file
  // branches on. If the stylesheet's breakpoint moves, this is where it is noticed.
  await expect(page.locator(STAGE)).toHaveAttribute("data-narrow", isNarrow(page) ? "1" : "0");
  const nodes = page.locator(`${STAGE} ${NODE}`);
  const count = await nodes.count();
  // §18: 7-12 curated objects, never a hairball.
  expect(count).toBeGreaterThanOrEqual(7);
  expect(count).toBeLessThanOrEqual(12);

  // Every drawn node names the object it is, and every drawn edge joins two drawn nodes.
  const drawn = await page.evaluate(([stage, node]) => {
    const root = document.querySelector(stage)!;
    const ids = new Set(Array.from(root.querySelectorAll(node)).map((el) => el.getAttribute("data-node-id")));
    const edges = Array.from(root.querySelectorAll("[data-visual-edge]"));
    return {
      ids: [...ids],
      kinds: Array.from(root.querySelectorAll(node)).map((el) => el.getAttribute("data-node-kind")),
      states: Array.from(root.querySelectorAll(node)).map((el) => el.getAttribute("data-node-state")),
      danglingEdges: edges.filter((edge) =>
        !ids.has(edge.getAttribute("data-edge-from")) || !ids.has(edge.getAttribute("data-edge-to"))).length,
      edgeCount: edges.length,
    };
  }, [STAGE, NODE]);

  expect(drawn.ids.length).toBe(count);
  expect(drawn.danglingEdges, "an edge must join two drawn objects").toBe(0);
  expect(drawn.edgeCount).toBeGreaterThan(0);
  // §11.4's declared presentation subset: one node per compiled filing, plus the objects named
  // in `PRESENTATION_OBJECTS`. Anything else in the opening frame means the subset stopped being
  // one; `visual-world-model.test.ts` is what proves each of those names still resolves.
  expect(drawn.kinds).toContain("Document");
  expect(drawn.kinds).toContain("Entity");
  expect([...new Set(drawn.kinds)].sort()).toEqual(["Document", "Entity"]);
  // The opening composition is colourless: nothing here is claimed as an active fact.
  expect([...new Set(drawn.states)]).toEqual(["candidate"]);

  await expect(page.getByText("Select an object", { exact: true })).toBeVisible();
  await expect(page.getByText(/^Showing \d+ of \d+ graph nodes$/)).toBeVisible();

  const firstFiling = page.locator(`${STAGE} ${NODE}[data-node-kind="Document"]`).first();
  await firstFiling.click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "world");
  await expect(firstFiling).toHaveAttribute("data-selected", "1");
  if (isNarrow(page)) {
    // The narrow composition hides inline SVG edge labels rather than shrinking a desktop
    // hairball, and dims unrelated nodes in place instead of removing them (X-09). The same
    // compiled predicates remain readable in the selected object's Direct relations list.
    await expect(page.locator('[aria-label="Direct relations"]')).toBeVisible();
    await expect(page.locator(`${STAGE} ${NODE}[data-focus-dimmed="1"]`).first()).toBeVisible();
  } else {
    await expect(page.locator(`${STAGE} [data-relation-label]`).first()).toBeVisible();
    await expect(page.locator(`${STAGE} ${NODE}[data-focus-dimmed="1"]`).first()).toBeVisible();
  }
  await expect(page.getByRole("button", { name: "Open source evidence" })).toBeVisible();
});

/*
  Review MINOR-4 (film R3): a dimmed object was dimmed with opacity on the whole button, so its box went
  translucent and the relation lines behind it ran across its label. The box stays opaque now and only its
  contents dim: no node box is see-through, and at the centre of every label the node is what is on top.
*/
test("relation lines never show through an object's label", async ({ page }) => {
  test.skip(isNarrow(page));
  await page.goto("/explore?act=world");
  // The unanswered consent bar covers the foot of the screen; answer it so the hit test reads the stage.
  await page.getByRole("button", { name: "No thanks", exact: true }).click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "world");
  await page.locator(`${STAGE} ${NODE}[data-node-kind="Entity"]`).first().click();
  await expect(page.locator(`${STAGE} ${NODE}[data-focus-dimmed="1"]`).first()).toBeVisible();
  await expect(page.locator(`${STAGE} [data-visual-edge]`).first()).toBeAttached();
  // Let the 260ms entry/selection transitions finish before reading opacities.
  await page.waitForTimeout(600);
  const nodes = await page.$$eval(`${STAGE} ${NODE}`, (elements) => elements.map((element) => {
    const style = getComputedStyle(element);
    const alpha = /rgba?\(([^)]+)\)/.exec(style.backgroundColor)?.[1].split(",")[3];
    const label = element.querySelector("span:nth-child(2)")!.getBoundingClientRect();
    const top = document.elementFromPoint(label.x + label.width / 2, label.y + label.height / 2);
    return {
      dimmed: element.getAttribute("data-focus-dimmed") === "1" || element.getAttribute("data-node-state") === "dim",
      opacity: Number(style.opacity),
      backgroundAlpha: alpha === undefined ? 1 : Number(alpha),
      onTop: Boolean(top && element.contains(top)),
      childOpacity: Number(getComputedStyle(element.firstElementChild!).opacity),
    };
  }));
  expect(nodes.filter(node => node.dimmed).length, "selecting an entity dims the objects outside it").toBeGreaterThan(0);
  for (const node of nodes) {
    expect(node.opacity, "a node box is never translucent").toBe(1);
    expect(node.backgroundAlpha, "a node box is never see-through").toBe(1);
    expect(node.onTop, "the node, not a line, is on top at its label").toBe(true);
  }
  // Still dimmed, not deleted (BQ-132): the contents of a dimmed node carry the dimming.
  expect(Math.max(...nodes.filter(node => node.dimmed).map(node => node.childOpacity))).toBeLessThan(1);
});

/*
  Pausing the World has to pause all of it. The globe layer folded `paused` into `reduced`, but the
  canvas kept its edge packets flowing (`edgePacketFlow`, one infinite CSS animation per edge), so
  the control said "paused" while the main thread kept animating 26 paths (WCAG 2.2.2).
*/
test("Pause motion stops the World's edge packets as well as the globe", async ({ page }, testInfo) => {
  // Under `prefers-reduced-motion: reduce` the loops are already off before Pause is pressed.
  test.skip(testInfo.project.name === "reduced-motion");
  await page.goto("/explore?act=world");
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "world");
  const canvas = page.locator(`${STAGE} [role="group"][aria-label="Compiled World, selected objects"]`);
  await expect(canvas).toHaveAttribute("data-reduced", "0");
  // Infinite loops only: the two-beat `nodePulse` on changed objects is finite by design.
  // Next's CSS Modules scope `@keyframes` names, so the computed animationName carries the module
  // prefix and suffix (`world-visual_edgePacketFlow__CJtya`); match on the keyframe name itself.
  const runningAnimations = () => page.$$eval(`${STAGE} svg *`, (elements) => elements
    .map((element) => getComputedStyle(element))
    .filter((style) => style.animationName !== "none" && style.animationIterationCount === "infinite")
    .map((style) => style.animationName));
  const packetAnimations = () => page.$$eval(`${STAGE} svg *`, (elements) => elements
    .filter((element) => getComputedStyle(element).animationName.includes("edgePacketFlow")).length);
  const runningKeyframe = async (keyframe: string) => (await runningAnimations()).some((name) => name.includes(keyframe));
  await expect.poll(packetAnimations, { message: "edge packets animate before pausing" }).toBeGreaterThan(0);
  expect(await runningKeyframe("globeSpin")).toBe(true);

  await page.getByRole("button", { name: "Pause motion" }).click();
  await expect(page.getByRole("button", { name: "Resume motion" })).toHaveAttribute("aria-pressed", "true");
  await expect(canvas).toHaveAttribute("data-reduced", "1");
  expect(await runningAnimations(), "no CSS animation keeps running while paused").toEqual([]);
  expect(await packetAnimations()).toBe(0);

  await page.getByRole("button", { name: "Resume motion" }).click();
  await expect(page.getByRole("button", { name: "Pause motion" })).toHaveAttribute("aria-pressed", "false");
  await expect(canvas).toHaveAttribute("data-reduced", "0");
  await expect.poll(packetAnimations, { message: "resuming restores the edge packets" }).toBeGreaterThan(0);
  expect(await runningKeyframe("globeSpin")).toBe(true);
});

test("Act 1 offers the same composition as an accessible list", async ({ page }) => {
  // §20: the canvas is not the only reading. Every drawn object, its relations and its evidence
  // link have to be reachable as text, on every width -- 1440 and 390 both run this.
  await enterWorld(page);
  const list = page.locator("[data-parallel-view]");
  await list.locator("summary").click();
  const objects = list.locator("[data-parallel-object]");
  const drawn = await page.locator(`${STAGE} ${NODE}`).count();
  expect(await objects.count()).toBe(drawn);
  await expect(list.getByRole("button", { name: /^Open evidence · \d+ source regions?$/ }).first()).toBeVisible();

  // Every target is a real button; a clickable div would not be in the button role (§20).
  expect(await objects.evaluateAll((nodes) => nodes.every((node) => node.tagName === "BUTTON"))).toBe(true);
  /*
    State is a word, never colour alone.

    BA-032 changed which word: every object in this fixture is lifecycle `candidate`, and our own
    glossary defines a CANDIDATE as something nothing answers from, so the badge contradicted the
    Ask act beside it. The assertion is tighter than the `[A-Z]+` it replaces -- the state has to
    be one of the six words `STATE_WORD` publishes, so a seventh cannot appear here unnoticed.
  */
  await expect(objects.first().locator("small"))
    .toHaveText(/^[A-Z]+ · (PUBLISHED SAMPLE|CURRENT|CHANGED|AFFECTED|UNRESOLVED|UNCHANGED)$/);
  // Every relation between two drawn objects is named in text.
  const relations = await list.locator("li li").count();
  expect(relations).toBeGreaterThan(0);

  await objects.first().click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "world");
  await expect(page.locator(`${STAGE} ${NODE}[data-selected="1"]`)).toHaveCount(1);
});

test("the list is reachable and operable from the keyboard alone", async ({ page }) => {
  /*
    §20's parallel representation is only a parallel representation if it can be driven without a
    pointer: the summary takes focus and Enter opens it, and the objects inside are ordinary
    buttons that Tab reaches and Enter activates.
  */
  await enterWorld(page);
  const list = page.locator("[data-parallel-view]");
  await list.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(list).toHaveAttribute("open", "");

  await page.keyboard.press("Tab");
  const focused = await page.evaluate(() => document.activeElement?.getAttribute("data-parallel-object"));
  expect(focused, "Tab from the summary lands on the first object in the list").not.toBeNull();
  await page.keyboard.press("Enter");
  await expect(page.locator(`${STAGE} ${NODE}[data-node-id="${focused}"]`)).toHaveAttribute("data-selected", "1");
});

test("Act 3 names each object's state in words, not only in colour", async ({ page }) => {
  // §20: the Change act is the one place a state difference exists, and the canvas draws it as
  // amber against dim. The list has to say AFFECTED or UNCHANGED.
  await page.goto("/explore?act=change");
  const list = page.locator("[data-parallel-view]");
  await list.locator("summary").click();
  const words = await list.locator("[data-parallel-object] small").allInnerTexts();
  expect(words.length).toBeGreaterThan(0);
  expect(words.some((word) => /AFFECTED|UNCHANGED/.test(word))).toBe(true);
});

test("a dialog keeps focus and gives it back", async ({ page }) => {
  // §20: focus enters the drawer, Tab does not walk the world behind it, Escape returns focus to
  // the control that opened it.
  await enterWorld(page);
  const opener = page.getByRole("button", { name: "Technical details" });
  await opener.click();
  const drawer = page.getByRole("dialog", { name: "Technical details" });
  await expect(drawer).toBeVisible();

  for (let step = 0; step < 6; step += 1) {
    await page.keyboard.press("Tab");
    expect(
      await drawer.evaluate((panel) => panel.contains(document.activeElement)),
      "Tab must not leave an open dialog",
    ).toBe(true);
  }

  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(opener).toBeFocused();
});

test("Act 2 opens an object onto the page region it was compiled from", async ({ page }) => {
  test.skip(isNarrow(page));
  await enterWorld(page);
  await page.locator(`${STAGE} ${NODE}[data-node-kind="Document"]`).first().click();
  await page.getByRole("button", { name: "Open source evidence" }).click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "evidence");

  // The source sheet names the file, not the relation list that happens to name it too.
  const sheet = page.locator("[data-source-sheet]");
  await expect(sheet.getByText(/^apple-\d{4}(-\d+)?-.*\.pdf$/i).first()).toBeVisible();
  // BQ-014: the page is the first and largest thing in the sheet, and the passage read from it
  // is below rather than behind a tab, so the source is never mistaken for a typeset
  // reconstruction and never hidden behind a click either.
  await expect(sheet.locator("[data-original-source]")).toBeVisible();
  await expect(sheet.locator("[data-parsed-source-page]")).toBeVisible();
  await expect(page.getByText("This object is supported by this exact source region.")).toBeVisible();
  await expect(page.getByRole("link", { name: /Verify on SEC/ })).toBeVisible();
  // The marked line is the region the object came from, and it is one line, not the page.
  await expect(page.locator("[data-active-region]")).toHaveCount(1);
  // BQ-018: the relationship is stated at both ends -- one ring, one locator -- not drawn
  // between them by a curve that vanishes on scroll.
  await expect(page.locator(`${STAGE} svg path[pathLength="1"]`)).toHaveCount(0);
  await expect(page.locator("[data-source-locator]")).toHaveCount(2);
  // E8. Revision is its own attribute beside State.
  await expect(page.locator("[data-object-card] dt", { hasText: /^Revision$/ })).toHaveCount(1);

  /*
    §11.3 and §11.6, and the one deliberate exception to "no machine detail on the default
    surface".

    The evidence view is the single place a digest belongs on screen, because it is the single
    place the distinction can be misread: for a 2026 filing the page shown is a reference render
    of an SEC EDGAR HTML primary document, and a reader given a rendered page and one hash would
    reasonably take it for the original. So the sheet prints filing, source, representation, both
    digests, page, bbox, accession and authority -- and everything else about the compile stays
    behind TECHNICAL DETAILS.
  */
  const provenance = page.locator("[data-source-provenance]");
  await expect(provenance).toBeVisible();
  /*
    The two nouns are `sourcePageQualifier`'s, from `lib/source-page-rasters.ts` -- the one place
    the representation is named, so a surface cannot invent a third spelling of it. They read as
    running words now ("reference render", "original PDF") rather than the sentence-cased labels
    this pinned; what the line has to say is unchanged.
  */
  await expect(provenance.getByText(/^(reference render|original PDF) · apple-/)).toBeVisible();
  // `proofCopy().bbox` spells the unit out for a reader on this surface; the parenthesised form
  // is the technical drawer's label and is still asserted there. Same four numbers either way.
  await expect(provenance.getByText(/bbox, per mille of the page · \d+, \d+, \d+, \d+/)).toBeVisible();
  await expect(provenance.getByText(/^\d{10}-\d{2}-\d{6}$/)).toBeVisible();
  await expect(provenance.getByText("official")).toBeVisible();
  const digests = await provenance.getByText(/^sha256:[a-f0-9]{64}$/).count();
  expect(digests, "an original and its representation are two digests, never one").toBeGreaterThan(0);
});

test("a reference render never presents itself as the acquired original", async ({ page }) => {
  test.skip(isNarrow(page));
  /*
    The single most convenient untruth available on this page. The 2026 filings' acquired sources
    are HTML; the committed PDFs are deterministic renders of them. Opening one of those filings
    has to say so, in words, and offer both files.
  */
  await enterWorld(page);
  await page.locator(`${STAGE} ${NODE}[data-node-kind="Document"]`).nth(1).click();
  await page.getByRole("button", { name: "Open source evidence" }).click();
  const provenance = page.locator("[data-source-provenance]");
  await expect(provenance.locator('[data-representation="reference_render"]'))
    // `sourcePageQualifier` again: the noun is lower case in running text, the claim is the same.
    .toContainText(/^reference render · apple-2026-.*\.pdf/);
  await expect(provenance.locator("[data-acquired-original]"))
    .toContainText(/^SEC EDGAR primary document · apple-2026-.*\.html/);
  await expect(provenance.getByText(/^sha256:[a-f0-9]{64}$/)).toHaveCount(2);
  await expect(page.getByRole("link", { name: /Open the reference render/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Open the acquired original/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Open the original PDF/ })).toHaveCount(0);
});

test("an object with many regions is walked with previous and next", async ({ page }) => {
  test.skip(isNarrow(page));
  // §19.1: a twenty-region object cannot be navigated by a row of twenty numbered chips.
  await enterWorld(page);
  await page.locator(`${STAGE} ${NODE}[data-node-kind="Document"]`).first().click();
  await page.getByRole("button", { name: "Open source evidence" }).click();
  const group = page.getByRole("group", { name: "Source regions for this object" });
  /*
    The counter says how many regions this browser was sent and, when the compiler bound more
    than that, how many it bound. §24 bounds the payload; it does not get to shrink the number.
  */
  // The act opens on the previewed region, not necessarily the first: walk back to the start.
  await expect(group.getByText(/^Region \d+ of \d+( shown · \d+ compiled)?$/)).toBeVisible();
  const previous = group.getByRole("button", { name: "← Previous" });
  for (let step = 0; step < 100 && await previous.isEnabled(); step += 1) await previous.click();
  await expect(group.getByText(/^Region 1 of \d+( shown · \d+ compiled)?$/)).toBeVisible();
  await expect(previous).toBeDisabled();
  await group.getByRole("button", { name: "Next →" }).click();
  await expect(group.getByText(/^Region 2 of \d+( shown · \d+ compiled)?$/)).toBeVisible();
  await expect(group.getByRole("button", { name: "← Previous" })).toBeEnabled();
  await group.getByRole("button", { name: "← Previous" }).click();
  await expect(group.getByText(/^Region 1 of \d+( shown · \d+ compiled)?$/)).toBeVisible();
});

/*
  Round 3 (visuals review R2): a read line can carry one unbroken token -- the proxy filing's regions 8-11 hold a URL --
  and it pushed the passage panel, and at 390 the whole evidence sheet, past its column. Every region the evidence act
  steps through keeps its text inside its box (overflow-wrap: anywhere and min-width: 0 on the panel and the line).
*/
test("every read line stays inside the evidence panel, region by region", async ({ page }) => {
  await page.goto("/explore?act=evidence");
  // The panel the reader's text is printed in: the parent of its label. (The page viewer beside it is a zoom scroller.)
  const act = page.getByText("What the compiler read from this page", { exact: true }).first().locator("..");
  await expect(act).toBeVisible();
  // The region stepper, not the act-level "Next: <act>" control beside the rail (its name carries a colon).
  const next = page.getByRole("button", { name: /^Next →/ }).first();
  for (let step = 0; step < 16; step += 1) {
    const overflowing = await act.evaluate((root) => [root, ...root.querySelectorAll("*")].filter((node) => {
      const style = getComputedStyle(node);
      return style.display !== "inline" && style.display !== "none" && style.overflowX !== "hidden" && style.overflowX !== "clip"
        && node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1;
    }).map((node) => `${node.tagName} ${String(node.className)} ${node.scrollWidth}>${node.clientWidth}`));
    expect(overflowing, `step ${step}`).toEqual([]);
    if (!(await next.isVisible()) || !(await next.isEnabled())) break;
    await next.click();
  }
});

test("a filing says how much of itself is in the World", async ({ page }) => {
  /*
    §57 and program §24. All five filings are now compiled end to end -- the proxy's declared
    slice of pages 1-48 and 51 is gone -- and the source sheet still has to say which of the two
    scopes it is showing. "Curated slice" printed over a filing compiled whole understates the
    World; the reverse overstates it, and the reverse is the one this corpus could now produce
    by accident, so the assertion below is that no filing declares a slice at all.
  */
  test.skip(isNarrow(page));
  await enterWorld(page);
  await page.locator(`${STAGE} ${NODE}[data-node-kind="Document"]`).first().click();
  await page.getByRole("button", { name: "Open source evidence" }).click();
  const sheet = page.locator("[data-source-sheet]");
  await expect(
    sheet.getByText(/^(Full filing compiled · \d+ pages|Curated page slice · \d+ of \d+ pages compiled)$/),
  ).toBeVisible();

  await page.getByRole("button", { name: "Technical details" }).click();
  const drawer = page.getByRole("dialog", { name: "Technical details" });
  // Compiled pages against document pages, per filing, and no declared slice on any of the five.
  await expect(drawer.getByText(/\d+ of \d+ pages compiled/).first()).toBeVisible();
  await expect(drawer.getByText(/every page declared/)).toHaveCount(5);
  await expect(drawer.getByText(/declared pages /)).toHaveCount(0);
  // §24: what was compiled and what was sent are both printed, and they are not the same number.
  await expect(drawer.getByText("Sent to this browser")).toBeVisible();
  await expect(drawer.getByText(/\d+ objects · \d+ relations · \d+ regions/)).toBeVisible();
});

test("Act 3 reports the arriving filings with derived counts and claims no equivalence", async ({ page }) => {
  await page.goto("/explore?act=change");
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "change_compare");

  await expect(page.getByText("2025 FORM 10-K → 2025 FORM 10-K + FOUR 2026 FILINGS")).toBeVisible();
  await expect(page.getByText("FILINGS THAT ARRIVED", { exact: true })).toBeVisible();

  /*
    Four filings, each opened on a region of itself, each labelled a reference render because
    that is what the compiler read. Their order is their filing order, so the Act reads as a
    timeline rather than as a ranking.
  */
  const arrivals = page.locator("[data-arrival]");
  await expect(arrivals).toHaveCount(4);
  await expect(arrivals.getByText(/^Source page · reference render · /)).toHaveCount(4);
  const filed = await arrivals.locator("header b").allInnerTexts();
  expect(filed).toHaveLength(4);
  expect(filed.map((label) => label.replace(/^.*FILED /, ""))).toEqual(
    [...filed.map((label) => label.replace(/^.*FILED /, ""))].sort(),
  );
  await expect(page.locator("[data-change-breakdown]"))
    .toContainText(/\d+ source versions? added · \d+ removed · \d+ carried unchanged/);
  // `exact` because the caption above the figures uses the same words in a sentence; the
  // assertion is about the labelled figure, not about the prose that introduces it.
  await expect(page.getByText("Objects reached", { exact: true })).toBeVisible();
  await expect(page.getByText("Unchanged object identities", { exact: true })).toBeVisible();
  // 2026-11-09: added / rebuilt / removed are figures in the same row now, not a monospace line.
  const counts = page.locator("[data-change-counts]");
  for (const label of ["Added", "Rebuilt in place", "Removed"]) {
    await expect(counts.getByText(label, { exact: true })).toBeVisible();
  }

  // The world reports the diff honestly, including the identities the arrivals did not disturb.
  await expect(page.locator(`${NODE}[data-node-state="affected"]`).first()).toBeVisible();
  const unchangedCount = Number((await page.getByText("Unchanged object identities", { exact: true })
    .locator("xpath=following-sibling::dd").textContent())?.replace(/,/g, ""));
  if (unchangedCount === 0) await expect(page.locator(`${NODE}[data-node-state="dim"]`)).toHaveCount(0);

  /*
    §24's five steps, on the page rather than in a data file. Four steps for five Worlds, in
    filing order, each naming the World it produced and the filing that produced it.
  */
  const timeline = page.locator("[data-change-timeline]");
  await expect(timeline).toBeVisible();
  const steps = timeline.locator("li[data-step]");
  await expect(steps).toHaveCount(4);
  expect(await steps.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-step"))))
    .toEqual(["w1", "w2", "w3", "w4"]);
  await expect(steps.first()).toContainText(/ACCESSION \d{10}-\d{2}-\d{6}/);
  await expect(steps.first()).toContainText(/[\d,]+ OF [\d,]+ PAGES · [\d,]+ REGIONS/);
  await expect(steps.first().getByText("Rebuilt in place", { exact: true })).toBeVisible();
  /*
    The pair that stops a five-step temporal view from implying incremental compilation: a
    RECOMPILED figure that is the whole World, and the sentence that says why. Both are asserted
    on the rendered page rather than on the constant, because the page is what makes the claim.
  */
  await expect(steps.first().getByText("Recompiled", { exact: true })).toBeVisible();
  /*
     Reworded 2026-09-22. "A full compile of the corpus as it stood" denies incremental
     compilation as plainly as the sentence it replaces, and the denial is still asserted on the
     rendered caption rather than on the constant behind it.
  */
  await expect(timeline).toContainText("Each step is a full compile of the corpus as it stood");

  /*
    BA-028. The act used to close on a FULL-REBUILD EQUIVALENCE heading whose state read NOT
    ESTABLISHED IN THIS DEPLOYMENT, so the last sentence before the sign-up action was a named
    absence and an internal wiring state. The section is gone; the fact it protected is in the
    caption, positively, once. These assertions are the inverse of the ones they replace and are
    strictly narrower: the positive sentence must be on the page and neither the absence nor the
    equivalence vocabulary may be anywhere in the rendered body.
  */
  await expect(page.getByText(/Both snapshots are complete compiles of the corpus as it stood/))
    .toBeVisible();
  await expect(page.locator("body")).not.toContainText(/equivalen/i);
  await expect(page.locator("body")).not.toContainText(/NOT ESTABLISHED/i);
  await expect(page.locator("body")).not.toContainText(/this deployment/i);
  // BA-033: the reading leads on the figures, and one filing never reads as "1 filings".
  await expect(page.getByText(/^\d[\d,]* filings arrived\./)).toBeVisible();
  // No badge for a check that did not run.
  await expect(page.getByText("PASS", { exact: true })).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(/not_yet/i);
});

test("Ask quotes the source and its citation lands in the Evidence act", async ({ page }) => {
  test.skip(isNarrow(page));
  await enterWorld(page);
  await page.getByRole("button", { name: /^Prepared questions/ }).click();
  const panel = page.getByRole("dialog", { name: "Prepared questions" });
  await expect(panel).toBeVisible();

  // Supported prepared questions quote their complete selected evidence.
  await expect(panel.getByRole("button", { name: /\?$/ })).toHaveCount(3);
  await expect(panel).toContainText("Choose from the prepared questions above.");
  await panel.getByRole("button", { name: "What were operating expenses for research and development?" }).click();
  await expect(panel.locator("blockquote")).toContainText("Research and development 10,887");
  await panel.getByRole("button", { name: "What were Products and Services net sales for the three months ended in December?" }).click();
  await expect(panel.locator("blockquote")).toContainText("Net sales: Products $ 113,743");
  // The Company Background evidence exceeds the complete-answer limit. Since WO-ASK-0 it is quoted
  // as verbatim windows of its regions, each cut edge marked "…", with its source regions to open.
  await panel.getByRole("button", { name: "What products does Apple's Company Background say it designs and markets?" }).click();
  await expect(panel.locator("blockquote")).toContainText("designs, manufactures and markets smartphones");
  await expect(panel.locator("blockquote")).toContainText("…");
  await expect(panel).not.toContainText("EVIDENCE_EXCEEDS_ANSWER_LIMIT");
  await expect(panel.getByText(/^\d+ SOURCE REGIONS?$/)).toBeVisible();
  await expect(panel.getByRole("button", { name: /^apple-.*\.pdf/ }).first()).toBeVisible();
  // §49 keeps the relevance decimal off the stage.
  await expect(panel).not.toContainText(/relevance/i);

  await panel.getByRole("button", { name: /apple-2025-form-10-k\.pdf/ }).first().click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "evidence");
  await expect(page.locator("[data-active-region]")).toHaveCount(1);
  // E7. Opened from an answer, previous/next walk that answer's citations, and the line says so.
  await expect(page.getByRole("group", { name: "Source regions cited by this answer" })
    .getByText(/^Region \d+ of \d+ · cited by this answer$/)).toBeVisible();
});

test("the technical drawer holds everything the stage keeps out of the way", async ({ page }) => {
  await enterWorld(page);
  await expect(page.locator("body")).not.toContainText(/sha256:/);

  await page.getByRole("button", { name: "Technical details" }).click();
  const drawer = page.getByRole("dialog", { name: "Technical details" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText(/^sha256:[a-f0-9]{64}$/).first()).toBeVisible();
  await expect(drawer.getByText("Manifest digest")).toBeVisible();
  await expect(drawer.getByText("Evidence id")).toBeVisible();
  await expect(drawer.getByText("Bbox (per mille)")).toBeVisible();
  await expect(drawer.getByText(/tavonel-collection-compiler/)).toBeVisible();
  // §49 moved the entity qualifier here; it must still be legible somewhere.
  await expect(drawer.getByText(/capitalised-token heuristic, not by a resolver/)).toBeVisible();
  await expect(drawer.getByText(/3 of 16 baseline labels were true positives/)).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
});

test("the world is navigable from the keyboard and Escape steps back", async ({ page }) => {
  test.skip(isNarrow(page));
  await enterWorld(page);
  const first = page.locator(`${STAGE} ${NODE}`).first();
  await first.focus();
  await expect(first).toBeFocused();

  await page.keyboard.press("ArrowDown");
  const afterDown = await page.evaluate(() => document.activeElement?.getAttribute("data-node-id"));
  expect(afterDown, "ArrowDown moves within a source column").not.toBeNull();

  await page.keyboard.press("ArrowRight");
  const afterRight = await page.evaluate(() => document.activeElement?.getAttribute("data-node-id"));
  expect(afterRight, "ArrowRight moves to the next source").not.toBe(afterDown);

  await page.keyboard.press("Enter");
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "evidence");
  await page.keyboard.press("Escape");
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "world");
});

test("a phone walks World, Object, Source as steps rather than shrinking three panels", async ({ page }) => {
  test.skip(!isNarrow(page));
  await enterWorld(page);
  await page.locator(`${STAGE} ${NODE}[data-node-kind="Document"]`).first().click();
  await expect(page.locator(`${STAGE} ${NODE}[data-focus-dimmed="1"]`).first()).toBeVisible();
  await page.getByRole("button", { name: "Open source evidence" }).click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "object_focus");
  await expect(page.getByRole("link", { name: /Open the original PDF/ })).toBeHidden();

  await page.getByRole("button", { name: /Open the source region/ }).click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "evidence");
  const sheet = page.locator("[data-source-sheet]");
  await expect(sheet.locator("[data-original-source]")).toBeVisible();
  await expect(sheet.locator("[data-parsed-source-page]")).toBeVisible();

  await page.getByRole("button", { name: "Back to the World" }).click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "object_focus");

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, "the stage must not scroll sideways on a phone").toBeLessThanOrEqual(1);
});

test("reduced motion removes the transitions and none of the content", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "reduced-motion");
  /*
    The preference is set here as well as in the project.

    `playwright.config.ts` declares `use: { reducedMotion: "reduce" }` for this project and the
    resolved config carries it, but on this runner the context does not act on it: inside the
    project, `matchMedia("(prefers-reduced-motion: reduce)")` answers false until
    `page.emulateMedia` is called, so every reduced-motion reading taken without this line is a
    reading of the ordinary page. Asserting on that would be worse than not asserting at all --
    it would report a stillness nobody had checked. The project option is left alone; this makes
    the preference true for the one test that depends on it.
  */
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/explore?act=world");
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "world");
  /*
    The state swap is immediate; the objects are still all there.

    Read as a number, not as the string "0s". The eight reduced-motion blocks this site used to
    carry were consolidated into one (`app/tavonel.css`, "One reduced-motion block for the whole
    site"): it zeroes the duration tokens and then sweeps `animation-duration` and
    `transition-duration` to `0.01ms !important` -- the standard form, which keeps `transitionend`
    and `animationend` firing for anything that listens while leaving no frame a person can see.
    `getComputedStyle` reports that as `1e-05s`, so the reading is "nothing visibly moves".
  */
  const timings = await page.$$eval("[data-visual-node]", (elements) =>
    elements.map((element) => {
      const style = getComputedStyle(element);
      return [style.transitionDuration, style.animationDuration]
        .flatMap((value) => value.split(",").map((part) => parseFloat(part)));
    }));
  expect(timings.length, "the objects are still all there").toBeGreaterThanOrEqual(7);
  expect(Math.max(...timings.flat()), "a node still runs a visible transition").toBeLessThanOrEqual(0.00001);

  await page.goto("/explore?act=change");
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "change_compare");
  // BA-028 removed the equivalence section; the act's own timeline is the marker that it rendered.
  await expect(page.locator("[data-change-timeline]")).toBeVisible();
  await expect(page.locator(`${NODE}[data-node-state="affected"]`).first()).toBeVisible();
  const pulses = await page.$$eval('[data-node-state="affected"]', (elements) =>
    elements.map((element) => getComputedStyle(element).animationName));
  expect([...new Set(pulses)]).toEqual(["none"]);

  /*
    §20's parallel representation is also the no-canvas path, so a reader who asked for stillness
    arrives with it already open rather than having to find a disclosure first.
  */
  await expect(page.locator("[data-parallel-view]")).toHaveAttribute("open", "");
  await expect(page.locator("[data-parallel-object]").first()).toBeVisible();
});

test("the deep links land on the acts they name", async ({ page }) => {
  // §57 step 4. A link in an email is read by a person, and it has to arrive where it says.
  for (const [query, act] of [
    ["?act=world", "world"],
    ["?act=evidence", "evidence"],
    ["?act=change", "change_compare"],
    ["?act=constructor", "entry"],
    ["", "entry"],
  ] as const) {
    await page.goto(`/explore${query}`);
    const expected = act === "evidence" && isNarrow(page) ? "evidence" : act;
    await expect(page.locator(STAGE), query || "(no query)").toHaveAttribute("data-world-act", expected);
  }
  /*
    §28 P0's other half is a region, not an act. An id no compiled World holds cannot be honoured:
    Foundation 424 lands it on a deliberate unavailable state in the Evidence act, with generic
    copy that does not echo the id, and no other passage's source sheet stands in for it.
  */
  for (const id of ["region-that-never-existed", "constructor"]) {
    await page.goto(`/explore?evidence=${id}`);
    await expect(page.locator(STAGE), id).toHaveAttribute("data-world-act", "evidence");
    const unavailable = page.locator('[role="alert"][data-evidence-unavailable]');
    await expect(unavailable, id).toHaveCount(1);
    await expect(unavailable, id).toBeVisible();
    await expect(unavailable, id).toContainText("This passage is not available here");
    await expect(unavailable, id).not.toContainText(id);
    await expect(page.locator("[data-source-sheet]"), id).toHaveCount(0);
    await expect(page.locator("[data-active-region]:visible"), id).toHaveCount(0);
  }
});

test("a deep link lands on the exact region it names, not only on the act", async ({ page }) => {
  /*
    §28 P0. `?act=evidence` opens the act on whichever region the stage would have opened anyway,
    which is not a citation: a claim quoted somewhere else has to be linkable back to the one
    source region it was compiled from. This walks to a region that is deliberately *not* the
    default, then re-enters the page cold by that region's id.
  */
  test.skip(isNarrow(page));
  await enterWorld(page);
  await page.locator(`${STAGE} ${NODE}[data-node-kind="Document"]`).first().click();
  await page.getByRole("button", { name: "Open source evidence" }).click();
  const sheet = page.locator("[data-source-sheet]");
  const opening = await sheet.locator("[data-active-region]").getAttribute("data-region-id");
  expect(opening, "the source sheet publishes the id of the region it is showing").toBeTruthy();

  await page.getByRole("group", { name: "Source regions for this object" })
    .getByRole("button", { name: "Next →" }).click();
  const target = await sheet.locator("[data-active-region]").getAttribute("data-region-id");
  expect(target, "NEXT must reach a different region, or the link proves nothing").not.toBe(opening);

  await page.goto(`/explore?evidence=${target}`);
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "evidence");
  await expect(sheet.locator("[data-active-region]")).toHaveAttribute("data-region-id", target!);

  // A region link is an Evidence request whatever else the URL asks for; the act cannot win.
  await page.goto(`/explore?act=change&evidence=${target}`);
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "evidence");
  await expect(sheet.locator("[data-active-region]")).toHaveAttribute("data-region-id", target!);
});

test("the closing action offers the reader their own sources", async ({ page }) => {
  await page.goto("/explore");
  await expect(page.getByRole("heading", { name: "Try the same path with your own knowledge." })).toBeVisible();
  // G1-001 / SD-01: the primary action is ACCESS_CTA until checkout *and* customer data are open. The page
  // renders primaryCallToAction(); this runner carries the server's environment, so the same call names it.
  // Its label is the shell's "Create your World" (as in the site header above the stage); once the start is live it prints the allowance.
  const access = primaryCallToAction();
  const closing = page.locator('a[data-primary="1"]');
  await expect(closing).toBeVisible();
  await expect(closing).toHaveAttribute("href", access.href);
  await expect(closing).toContainText(access.href.startsWith("/login") ? "Start free" : "Create your World");
  await expect(page.getByRole("link", { name: "Connect a source" })).toBeVisible();
  /*
    BA-036. Three sibling buttons in one row is the arrangement 3.4 bars, so the reading action
    became the sentence it always was. This is the same case, tightened: the row is exactly two,
    and the guide has to still be reachable from here -- a dropped third action must not become a
    dropped destination.
  */
  const actions = page.locator("section", { has: page.getByRole("link", { name: "Connect a source" }) })
    .last().locator("div > a");
  await expect(actions).toHaveCount(2);
  await expect(page.getByRole("link", { name: "Knowledge Compiler guide" })).toBeVisible();
  // BA-029: the closing column names the filings the sample was compiled from, not nothing.
  const sources = page.getByRole("list", { name: /filings this sample is compiled from/i });
  await expect(sources.locator("li")).toHaveCount(5);
  await expect(sources.locator("li").first()).toContainText(/filed \d{4}-\d{2}-\d{2} · /);
});

/*
  PR-5.5. The two /world claim records open the proxy passage that states them, and the page's two
  Pricing links are counted. Appended last so a branch that edits the tests above does not collide.
*/
test("a /world record's bridge link opens its source passage, and a tampered id opens nothing", async ({ page }) => {
  // Imported here, not at the top of the file, so this addition stays a pure append.
  const { EXPLORE_BRIDGE, exploreHrefForRecord } = await import("../lib/v34/world-explore-bridge");
  await page.addInitScript(() => localStorage.setItem("tavonel.analytics-consent.v1", JSON.stringify({ allowed: false, expires: Date.now() + 86_400_000 })));
  for (const row of EXPLORE_BRIDGE) {
    const href = exploreHrefForRecord(row.recordId);
    expect(href, row.recordId).toBeTruthy();
    await page.goto(href!);
    await expect(page.locator(STAGE), row.recordId).toHaveAttribute("data-world-act", "evidence");
    await expect(page.locator("[data-evidence-unavailable]"), row.recordId).toHaveCount(0);
    const sheet = page.locator("[data-source-sheet]");
    await expect(sheet.locator("[data-active-region]").first(), row.recordId).toHaveAttribute("data-region-id", row.regionId);
    // The amounts are read off the page, not typed into the bridge; the passage states both.
    await expect(sheet, row.recordId).toContainText("$416.2 billion");
    await expect(sheet, row.recordId).toContainText("$133.1 billion");
  }
  // A record the sample holds no passage for has no link at all, so there is nothing to follow.
  expect(exploreHrefForRecord("sec26")).toBeNull();
  const tampered = new URL(exploreHrefForRecord("sales")!, "http://localhost");
  tampered.searchParams.set("evidence", `${EXPLORE_BRIDGE[0].regionId}x`);
  await page.goto(`${tampered.pathname}${tampered.search}`);
  const unavailable = page.locator('[role="alert"][data-evidence-unavailable]');
  await expect(unavailable).toHaveCount(1);
  await expect(unavailable).toContainText("This passage is not available here");
  await expect(unavailable).not.toContainText(EXPLORE_BRIDGE[0].regionId);
  await expect(page.locator("[data-source-sheet]")).toHaveCount(0);
});

test("the two Pricing links on /explore reach plain /pricing and are counted by position", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("tavonel.analytics-consent.v1", JSON.stringify({ allowed: false, expires: Date.now() + 86_400_000 })));
  const funnel = () => page.evaluate(() => JSON.parse(sessionStorage.getItem("tavonel.funnel-log") ?? "[]") as Array<Record<string, string>>);
  const pricing = (log: Array<Record<string, string>>) => log.filter((record) => record.event === "explore_to_pricing");
  for (const place of ["header", "end"] as const) {
    // The stage's own links are drawn only where the site header is a menu (1000px and under).
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/explore");
    const link = place === "header"
      ? page.locator('nav[aria-label="TAVONEL"] a[data-phone="pricing"]')
      : page.locator("aside", { has: page.locator("#explore-bridge-heading") }).getByRole("link", { name: /See pricing/ });
    await expect(link, place).toHaveCount(1);
    // A plain destination: no purchase parameter and no fragment. On /pricing a checkout or offer
    // parameter starts a purchase for a signed-in reader.
    await expect(link, place).toHaveAttribute("href", "/pricing");
    await link.scrollIntoViewIfNeeded();
    await link.click();
    await page.waitForURL(/\/pricing$/);
    expect(new URL(page.url()).search).toBe("");
    expect(pricing(await funnel()).at(-1), place).toEqual({ event: "explore_to_pricing", cta: place });
  }
  // The closing sentence is a sentence: the action row still holds exactly two buttons.
  await page.goto("/explore");
  const actions = page.locator("section", { has: page.getByRole("link", { name: "Connect a source" }) }).last().locator("div > a");
  await expect(actions).toHaveCount(2);
});

/*
  PR-5.5 L1. The /world claim panel links the passage a claim was read from, counts the click and not
  the render, and lands on the evidence view. Appended last, after the bridge tests above.
*/
test("a /world claim's panel link opens its passage in the sample, and is counted on the click only", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("tavonel.analytics-consent.v1", JSON.stringify({ allowed: false, expires: Date.now() + 86_400_000 })));
  const { exploreHrefForRecord } = await import("../lib/v34/world-explore-bridge");
  const funnel = () => page.evaluate(() => JSON.parse(sessionStorage.getItem("tavonel.funnel-log") ?? "[]") as Array<Record<string, string>>);
  await page.goto("/world");
  // The full-variant instrument loads by itself when it scrolls into view; its "Explore the layers" button is display:none (hero save-data and retry only).
  await expect(page.locator("[data-world-root]")).toHaveAttribute("data-ready", "true", { timeout: 20_000 });
  await page.getByLabel("Find a record").fill("FY2025 net sales");
  await page.locator("[data-world-select]").selectOption("sales");
  const link = page.locator("[data-claim-slot]").getByRole("link", { name: "Open the source passage in the compiled sample" });
  await expect(link).toHaveCount(1);
  await expect(link).toHaveAttribute("href", exploreHrefForRecord("sales")!);
  // Rendering the link counts nothing.
  expect((await funnel()).filter((record) => record.event === "world_to_explore")).toEqual([]);
  // A keyboard-focused link stays: the panel holds its 6 s cycle while focus is inside it.
  await link.focus();
  await expect(link).toBeFocused();
  await link.click();
  await page.waitForURL(/\/explore\?/);
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act", "evidence");
  await expect(page.locator("[data-evidence-unavailable]")).toHaveCount(0);
  expect((await funnel()).filter((record) => record.event === "world_to_explore")).toEqual([{ event: "world_to_explore", from: "claim" }]);
});
