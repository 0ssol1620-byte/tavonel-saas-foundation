import { expect, test } from "@playwright/test";

const STAGE = '[data-visual-world="explore"]';

test("entry offers real source evidence without requiring graph navigation", async ({ page }) => {
  await page.goto("/explore");
  const proof=page.getByLabel("Selected sample answer");
  await expect(proof).toBeVisible();
  await expect(proof.locator("blockquote")).not.toBeEmpty();
  await expect(proof.getByLabel("Source evidence")).toContainText(/Page \d+/);
  // E9. The selected citation lights its words in the answer and the same words in the source passage: one of each.
  await expect(proof.locator('[data-answer-segment][data-active="1"]')).toHaveCount(1);
  await expect(page.locator("[data-quoted]")).toHaveCount(1);
  await expect(proof).not.toContainText(/sha256:|100%|verified answer/);
  const inspect=proof.getByRole("button",{name:"Open full evidence inspector ↗"});
  expect((await inspect.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await inspect.click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act","evidence");
  // E7. The passage was opened from the answer, so previous/next walk that answer's citations.
  await expect(page.getByRole("group",{name:"Source regions cited by this answer"}).getByText(/^Region \d+ of \d+ · cited by this answer$/)).toBeVisible();
});

test("entry can jump directly into the existing filing comparison", async ({ page }) => {
  await page.goto("/explore");
  await page.getByRole("button",{name:"Changes ↗",exact:true}).click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act","change_compare");
});

test("sample questions retain the actual modal and return path", async ({ page }) => {
  await page.goto("/explore");
  await page.getByRole("button",{name:"Relations ↗",exact:true}).click();
  await page.locator("button[aria-expanded]").filter({hasText:/prepared questions/i}).first().click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act","ask");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act","world");
});

test("guided entry has no page overflow and keeps the main entry action reachable", async ({ page }) => {
  // Release 2: the consent card appears 8 s after mount and could cover a target mid-test; this spec is
  // not about consent, so it starts with a stored refusal.
  await page.addInitScript(() => localStorage.setItem("tavonel.analytics-consent.v1", JSON.stringify({ allowed: false, expires: Date.now() + 86_400_000 })));
  await page.goto("/explore");
  const no=page.getByRole("button",{name:"No thanks",exact:true});
  if(await no.isVisible()) await no.click();
  const enter=page.getByRole("button",{name:"Relations ↗",exact:true});
  await expect(enter).toBeInViewport();
  const bounds=await page.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth}));
  expect(bounds.scrollWidth).toBeLessThanOrEqual(bounds.width);
  await enter.click();
  await expect(page.locator(STAGE)).toHaveAttribute("data-world-act","world");
});
