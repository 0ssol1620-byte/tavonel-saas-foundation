import { test, expect } from "@playwright/test";

/*
  s56 PR-G (2026-12-26). /evaluation answers 301 to the evaluation scope on /enterprise. The inquiry form it
  rendered is the /contact form, which its own specs hold.
*/
test("/evaluation answers 301 to the evaluation scope", async ({ page }) => {
  const response = await page.request.get("/evaluation", { maxRedirects: 0 });
  expect(response.status()).toBe(301);
  expect(response.headers()["location"]).toBe("/enterprise#evaluation-scope");
  await page.goto("/evaluation");
  await expect(page.locator("#evaluation-scope")).toBeVisible();
});

test("the other thin pages answer 301 and each anchor exists where they land", async ({ page }) => {
  for (const [from, to] of [["/docs/changelog", "/changelog"], ["/billing", "/pricing#credits"], ["/research/notes", "/benchmarks#methodology"], ["/methods", "/compiler"], ["/studio", "/demo#walkthrough"]] as const) {
    const response = await page.request.get(from, { maxRedirects: 0 });
    expect(response.status(), from).toBe(301);
    expect(response.headers()["location"], from).toBe(to);
    await page.goto(from);
    const anchor = to.split("#")[1];
    if (anchor) await expect(page.locator(`#${anchor}`), to).toBeAttached();
  }
});
