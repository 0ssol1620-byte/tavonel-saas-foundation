import { expect, test } from "@playwright/test";

test("research notes keep the evaluation and verification paths", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "1440", "one width");
  const response = await page.goto("/research/notes");
  expect(response?.status()).toBe(200);
  const main = page.locator("main");
  await expect(main.getByRole("heading", { level: 1 })).toHaveText("How we evaluate knowledge compilation.");
  await expect(main.getByRole("link", { name: "See the benchmark protocol" })).toHaveAttribute("href", "/benchmarks");
  await expect(main.getByRole("link", { name: "Rerun a published sample" })).toHaveAttribute("href", "/reproducibility");
  await expect(main.locator('a[href^="/research/receipts/"]')).toHaveCount(0);
  await expect(main).not.toContainText(/olmOCR|\b80\.6\b|\b53\.7\b|\b404 of 1,000\b/i);
});
