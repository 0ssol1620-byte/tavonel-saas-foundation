import { expect, test, type Page } from "@playwright/test";

/*
  The World act's decorative loops repaint every frame they play. Pause, a few idle seconds,
  scrolling the atlas away, opening a modal over it and hiding the tab must each leave none of
  them running -- counted from the browser's own animation list, so a loop added later is caught
  without naming it here.

  Desktop only: below 820px the globe and the relation lines are not drawn at all.
*/

const loops = (page: Page) => page.evaluate(() =>
  document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getTiming().iterations === Infinity).length);

const atlas = (page: Page) => page.locator('[data-world-globe-stage="1"]');

async function openWorld(page: Page) {
  await page.goto("/explore?act=world");
  await expect(atlas(page)).toBeVisible();
  await atlas(page).hover();
  await expect.poll(() => loops(page)).toBeGreaterThan(0);
}

test.beforeEach(async ({}, testInfo) => {
  testInfo.skip(testInfo.project.name !== "1440", "asserted once, at the desktop width");
});

test("Pause motion stops every World loop, and Resume starts them again", async ({ page }) => {
  await openWorld(page);
  await page.getByRole("button", { name: "Pause motion" }).click();
  await expect.poll(() => loops(page)).toBe(0);
  // Activity alone must not undo an explicit pause.
  await atlas(page).hover();
  expect(await loops(page)).toBe(0);
  await page.getByRole("button", { name: "Resume motion" }).click();
  await expect.poll(() => loops(page)).toBeGreaterThan(0);
});

test("an idle World comes to rest and wakes on the next activity", async ({ page }) => {
  await openWorld(page);
  await expect.poll(() => loops(page), { timeout: 12_000 }).toBe(0);
  await page.getByRole("button", { name: "Next field" }).click();
  await expect.poll(() => loops(page)).toBeGreaterThan(0);
});

test("a World scrolled out of view does not animate", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 600 });
  await openWorld(page);
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
  await expect(atlas(page)).not.toBeInViewport();
  // Shorter than the idle window, so it is the scroll that stopped them.
  await expect.poll(() => loops(page), { timeout: 2_000 }).toBe(0);
  await atlas(page).scrollIntoViewIfNeeded();
  await expect.poll(() => loops(page)).toBeGreaterThan(0);
});

test("a modal over the World rests the loops behind it", async ({ page }) => {
  await openWorld(page);
  await page.getByRole("button", { name: /^Prepared questions/ }).click();
  await expect(page.getByRole("dialog", { name: "Prepared questions" })).toBeVisible();
  await expect.poll(() => loops(page)).toBe(0);
  await page.getByRole("button", { name: "Close prepared questions" }).click();
  await expect.poll(() => loops(page)).toBeGreaterThan(0);
});

test("a hidden tab rests the loops and showing it again resumes them", async ({ page }) => {
  await openWorld(page);
  const setVisibility = (state: "hidden" | "visible") => page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
  await setVisibility("hidden");
  await expect.poll(() => loops(page)).toBe(0);
  await setVisibility("visible");
  await expect.poll(() => loops(page)).toBeGreaterThan(0);
});
