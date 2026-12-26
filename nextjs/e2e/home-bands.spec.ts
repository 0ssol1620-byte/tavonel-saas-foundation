import { expect, test } from "@playwright/test";

/*
  The two bands under the home hero (the film slot and "How it works") and the /compare page,
  at every width project: nothing overflows sideways, the title frame is a 16:9 box inside the
  viewport, the band's tabs answer the arrow, Home and End keys and its body copy is never under 14px.
*/

const overflow = (page: import("@playwright/test").Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

test("the film band is a 16:9 frame that stays inside the viewport", async ({ page }) => {
  await page.goto("/");
  const slot = page.locator("[data-film-state]");
  await expect(slot).toHaveCount(1);
  const state = await slot.getAttribute("data-film-state");
  expect(["player", "poster"]).toContain(state);
  const box = await slot.locator(state === "player" ? "video" : "div").first().boundingBox();
  const width = page.viewportSize()!.width;
  expect(box, "the frame is laid out").not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(-1);
  expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
  expect(box!.width / box!.height).toBeGreaterThanOrEqual(16 / 9 - 0.02);
  expect(await overflow(page), "no horizontal overflow").toBeLessThanOrEqual(1);
  if (state === "poster") {
    await expect(page.locator("video")).toHaveCount(0);
    await expect(slot.getByText("40 seconds")).toBeVisible();
  }
});

test("the How it works tabs follow the arrow, Home and End keys and show one step at a time", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("[data-v34-walkthrough][data-ready]")).toBeAttached();
  const tabs = page.locator('#walkthrough [role="tab"]');
  await expect(tabs).toHaveCount(4);
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await tabs.first().focus();
  await page.keyboard.press("ArrowRight");
  await expect(tabs.nth(1)).toBeFocused();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("End");
  await expect(tabs.nth(3)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowRight");
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowLeft");
  await expect(tabs.nth(3)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Home");
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('#walkthrough [role="tabpanel"]:not([hidden])')).toHaveCount(1);
});

test("the How it works band keeps its text readable and its targets reachable", async ({ page }) => {
  await page.goto("/");
  // The tab strip is display:none and every panel is stacked until the band hydrates (data-ready); measure after.
  await expect(page.locator("[data-v34-walkthrough][data-ready]")).toBeAttached();
  const body = page.locator('#walkthrough [role="tabpanel"]:not([hidden]) p').nth(1);
  const size = await body.evaluate((node) => Number.parseFloat(getComputedStyle(node).fontSize));
  expect(size).toBeGreaterThanOrEqual(14);
  const tab = await page.locator('#walkthrough [role="tab"]').first().boundingBox();
  expect(tab!.height).toBeGreaterThanOrEqual(44);
  for (const hook of ["how-explore", "how-pricing", "how-compare"]) {
    const box = await page.locator(`[data-analytics="${hook}"]`).boundingBox();
    expect(box!.height, hook).toBeGreaterThanOrEqual(44);
  }
  expect(await overflow(page), "no horizontal overflow").toBeLessThanOrEqual(1);
});

test("/compare lays the comparison out without sideways scroll", async ({ page }) => {
  await page.goto("/compare");
  await expect(page.locator("h1")).toHaveCount(1);
  // The comparison table's rows; the benchmark tables below carry their own row headers.
  await expect(page.getByRole("table", { name: /compared, one row per question/ }).getByRole("rowheader")).toHaveCount(6);
  expect(await overflow(page), "no horizontal overflow").toBeLessThanOrEqual(1);
  const width = page.viewportSize()!.width;
  const cells = await page.locator('[role="cell"]').evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().right));
  for (const right of cells) expect(right).toBeLessThanOrEqual(width + 1);
});
