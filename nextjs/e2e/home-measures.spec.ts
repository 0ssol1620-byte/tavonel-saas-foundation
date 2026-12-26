import { expect, test } from "@playwright/test";

test("research notes land on the benchmark methodology", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "1440", "one width");
  const response = await page.goto("/research/notes");
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(/\/benchmarks#methodology$/);
  await expect(page.locator("#methodology")).toBeVisible();
});
