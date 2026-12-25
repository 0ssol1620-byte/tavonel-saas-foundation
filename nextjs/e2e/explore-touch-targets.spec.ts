import { expect, test, type Locator } from "@playwright/test";

async function visibleTargetHeights(locator: Locator) {
  return locator.evaluateAll(elements => elements.flatMap(element => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || rect.width === 0 || rect.height === 0) return [];
    return [{ text: (element.getAttribute("aria-label") ?? element.textContent ?? "").trim().replaceAll(/\s+/g, " ").slice(0, 100), height: rect.height }];
  }));
}

test("the mobile Explore controls keep a 44px touch floor across World, Ask and technical details", async ({ page }, testInfo) => {
  testInfo.skip(testInfo.project.name !== "390", "mobile touch geometry is asserted at the 390px product viewport");
  await page.goto("/explore?act=world");

  const headerTargets = await visibleTargetHeights(page.locator("header a, header button"));
  expect(headerTargets.length).toBeGreaterThanOrEqual(3);
  for (const target of headerTargets) expect(target.height, target.text).toBeGreaterThanOrEqual(44);

  const parallel = page.locator('details[class*="parallelList"]');
  await expect(parallel).toBeVisible();
  const worldTargets = await visibleTargetHeights(parallel.locator("summary, button"));
  expect(worldTargets.length).toBeGreaterThan(1);
  for (const target of worldTargets) expect(target.height, target.text).toBeGreaterThanOrEqual(44);

  await page.getByRole("button", { name: /Prepared questions/i }).click();
  const ask = page.getByRole("dialog", { name: "Prepared questions" });
  await expect(ask).toBeVisible();
  for (const target of await visibleTargetHeights(ask.locator("button"))) {
    expect(target.height, target.text).toBeGreaterThanOrEqual(44);
  }
  await ask.getByRole("button", { name: /Close prepared questions/i }).click();

  await page.getByRole("button", { name: /Technical details/i }).click();
  const drawer = page.getByRole("dialog", { name: /Technical details/i });
  await expect(drawer).toBeVisible();
  const close = drawer.getByRole("button", { name: /Close technical details/i });
  expect((await close.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
});

test("the World field pager stays focused and clear of the sticky header", async ({ page }, testInfo) => {
  test.skip(!["390", "768"].includes(testInfo.project.name), "stacked World layout");
  await page.goto("/explore");
  await page.getByRole("button", { name: /^Relations/ }).click();
  const card = page.getByRole("complementary", { name: "Selected object" });
  const count = card.locator('[class*="pagerCount"]');
  for (const name of ["Next field", "Next field", "Previous field"]) {
    const button = card.getByRole("button", { name });
    await button.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
    const before = await count.innerText();
    await button.click();
    await expect(count).not.toHaveText(before);
    await expect(button).toBeFocused();
    await expect(button).toBeInViewport({ ratio: 1 });
    await expect.poll(() => button.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + 1));
    })).toBe(true);
  }
});
