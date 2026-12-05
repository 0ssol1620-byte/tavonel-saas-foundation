import { expect, test, type Page } from "@playwright/test";

/*
  WO-CN-12A / WO-CN-08. Runs on the fixture build server with TAVONEL_CONNECT_AGENT_PAGE_ENABLED, TAVONEL_CONNECT_DEVICE_PAGE_ENABLED and
  TAVONEL_CONNECT_UI_FIXTURE set to "true" (playwright.config.ts webServer.env). Sample data only: no account, no provider, no key.
  Every width project and the reduced-motion project run it, so the phone widths (360-430), keyboard and no-overflow checks cover
  each of them. The flag-off 404 is held by the unit suite (exact-true, notFound) and by the V34 matrix's server-mode pass, not here.
*/

async function noHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, "the page scrolls sideways").toBeLessThanOrEqual(0);
}

test("the agent page: one h1, a card per app, no sideways scroll, and the bridge says what exists", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/connect/agent");
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  for (const host of ["ChatGPT", "Claude", "Claude Code", "Codex", "Cursor"]) {
    await expect(page.getByRole("heading", { level: 3, name: host, exact: true })).toBeVisible();
  }
  await expect(page.getByText("Checked 2026-11-30").first()).toBeVisible();
  await noHorizontalScroll(page);

  // The bridge is not in the download channel today: the page says so and offers what works.
  await expect(page.getByText("Not in the download channel yet")).toBeVisible();
  await expect(page.getByText("Windows only for now.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Upload files in your workspace" })).toBeVisible();
  await expect(page.locator('a[href$="tavonel-bridge.py"]')).toHaveCount(0);

  // Nothing that is not confirmed sits open on first view.
  for (const details of await page.locator("details").all()) {
    const summary = (await details.locator("summary").first().textContent()) ?? "";
    if (/not confirmed/i.test(summary)) expect(await details.getAttribute("open")).toBeNull();
  }
  expect(errors).toEqual([]);
});

test("the agent page in Korean: language marked, same page, a way back", async ({ page }) => {
  await page.goto("/connect/agent?lang=ko");
  await expect(page.locator('div[lang="ko"]').first()).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("내 World에 질문하세요");
  await expect(page.getByText("아직 다운로드 채널에 없음")).toBeVisible();
  await noHorizontalScroll(page);
  await page.getByRole("link", { name: "English" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Ask your World");
});

test("keyboard: the first stops are the language link and the page's own actions, in order, with a visible ring", async ({ page }) => {
  await page.goto("/connect/agent");
  const seen: string[] = [];
  for (let step = 0; step < 40 && seen.length < 3; step += 1) {
    await page.keyboard.press("Tab");
    const info = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      const style = getComputedStyle(el);
      return { text: (el.textContent ?? "").trim().slice(0, 40), outline: `${style.outlineStyle}:${style.outlineWidth}`, inMain: Boolean(el.closest("main")) };
    });
    if (info?.inMain) {
      seen.push(info.text);
      expect(info.outline, `focus ring on ${info.text}`).not.toMatch(/^none|:0px$/);
    }
  }
  expect(seen[0]).toBe("Choose your AI app");
});

test("This computer: limits are checked before they are sent, and a disconnect needs a second, explicit step", async ({ page }) => {
  await page.goto("/connect/agent?scenario=ready");
  const card = page.getByRole("region", { name: /Desk Laptop/ });
  await expect(card).toBeVisible();
  await noHorizontalScroll(page);
  await card.getByRole("button", { name: "Change limits" }).click();
  const files = card.getByLabel("Most files");
  await files.fill("");
  await card.getByRole("button", { name: "Save limits" }).click();
  await expect(card.getByText("Enter a value.")).toBeVisible();
  await expect(files).toBeFocused();
  await files.fill("4000");
  await card.getByRole("button", { name: "Save limits" }).click();
  await expect(card.getByText(/Limits saved/)).toBeVisible();

  await card.getByRole("button", { name: "Disconnect this computer" }).click();
  await expect(card.getByText("it stops working at once", { exact: false })).toBeVisible();
  await card.getByRole("button", { name: "Disconnect now" }).click();
  await expect(card.getByText("Disconnected").first()).toBeVisible();
  await expect(card.getByRole("button", { name: "Change limits" })).toHaveCount(0);
});

test("a plan: nothing is ticked for the person, approval waits for every route and a quote that counts them", async ({ page }) => {
  await page.goto("/connect/agent?scenario=ready");
  const card = page.getByRole("region", { name: /Desk Laptop/ });
  await card.getByRole("button", { name: "Review plan" }).click();
  const approve = card.getByRole("button", { name: "Approve plan" });
  await expect(approve).toBeDisabled();
  const boxes = card.getByRole("checkbox");
  await expect(boxes).toHaveCount(3);
  for (const box of await boxes.all()) await expect(box).not.toBeChecked();
  for (const box of await boxes.all()) await box.check();
  await expect(card.getByText(/Get a new quote that counts it/)).toBeVisible();
  await expect(approve).toBeDisabled();
  await card.getByRole("button", { name: "Get a new quote" }).first().click();
  await expect(approve).toBeEnabled();
  await noHorizontalScroll(page);
  await approve.click();
  await expect(card.getByText(/Approved\./)).toBeVisible();
});

test("a plan the allowance cannot cover offers the covered part as a separate choice, never as the default", async ({ page }) => {
  await page.goto("/connect/agent?scenario=short");
  const card = page.getByRole("region", { name: /Desk Laptop/ });
  await card.getByRole("button", { name: "Review plan" }).click();
  for (const box of await card.getByRole("checkbox").all()) await box.check();
  await card.getByRole("button", { name: "Get a new quote" }).first().click();
  const approve = card.getByRole("button", { name: "Approve plan" });
  await expect(approve).toBeDisabled();
  await expect(card.getByText("Part of this plan does not fit. Choose what to approve.")).toBeVisible();
  await expect(card.getByText("Buying extra pages is not available yet.")).toBeVisible();
  await expect(card.getByRole("link", { name: "See plans" })).toHaveAttribute("href", "/billing");
  await card.getByRole("radio", { name: /Only the .* files that fit now/ }).check();
  await expect(approve).toBeEnabled();
});

test("device sign-in: a code is checked first, the sentences follow, a used code is explained", async ({ page }) => {
  await page.goto("/connect/device");
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  await expect(page.getByText("is asking to connect")).toHaveCount(0);
  await page.getByLabel("Code shown on the computer").fill("USED-0001");
  await page.getByRole("button", { name: "Check code" }).click();
  await expect(page.getByRole("alert")).toContainText("already used");
  await page.getByLabel("Code shown on the computer").fill("ABCD-EFGH");
  await page.getByRole("button", { name: "Check code" }).click();
  await expect(page.getByText("is asking to connect to your TAVONEL account")).toBeVisible();
  await expect(page.getByText("TAVONEL has not verified it", { exact: false })).toBeVisible();
  await noHorizontalScroll(page);
  const allow = page.getByRole("button", { name: "Allow this computer" });
  await expect(allow).toBeDisabled();
  await expect(page.getByText("Choose where files can go before you allow this computer.")).toBeVisible();
  await page.getByRole("radio", { name: /Keep every file on this computer/ }).check();
  await expect(allow).toBeEnabled();
  await allow.click();
  await expect(page.getByText("This computer is connected.")).toBeVisible();
});

test("device sign-in in Korean: the same steps, in Korean", async ({ page }) => {
  await page.goto("/connect/device?lang=ko&code=ABCD-EFGH");
  await page.getByRole("button", { name: "코드 확인" }).click();
  await expect(page.getByText("컴퓨터가 스스로 붙인 이름").or(page.getByText("이 이름은 컴퓨터가 정한 것이며"))).toBeVisible();
  await page.getByRole("button", { name: "허용하지 않음" }).click();
  await expect(page.getByText("거절했습니다")).toBeVisible();
});
