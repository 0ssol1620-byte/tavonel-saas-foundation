import { contactErrorCopy } from "../lib/contact-locale";

const playwrightPackage = process.env.PLAYWRIGHT_TEST_PACKAGE ?? "@playwright/test";
const playwrightModule = await import(playwrightPackage);
const { expect, test } = "test" in playwrightModule ? playwrightModule : playwrightModule.default;

/*
  P1-01 (2026-12-28 live audit): the consent prompt is a slim bar fixed to the foot of the screen. It is
  drawn as soon as the stored choice is read -- no scroll or timer -- takes no room in flow, so nothing
  shifts, and stays clear of the hero's words and actions on the first screen. GA still loads only after consent.
*/
const PANEL = { name: /^(Optional analytics|선택 분석)$/ };
async function revealConsent(page: import("@playwright/test").Page) {
  const panel = page.getByRole("region", PANEL);
  await expect(panel).toBeVisible();
  return panel;
}

type Box = { x: number; y: number; width: number; height: number };
const HERO = '[aria-labelledby="v34-title"]';
/* The hero's own words and actions: the things a prompt must never sit on. */
const HERO_TARGETS = [
  `${HERO} h1`,
  `${HERO} h1 + div`,
  '[data-analytics="hero-primary"]',
  '[data-analytics="hero-secondary"]',
] as const;
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
async function expectClearOf(page: import("@playwright/test").Page, box: Box, targets: readonly string[], when: string) {
  for (const target of targets) {
    const rect = await page.locator(target).first().boundingBox();
    expect(rect, `${target} is measured`).not.toBeNull();
    expect(overlaps(box, rect!), `${when}: the prompt covers ${target}`).toBe(false);
  }
}

test("walkthrough engagement is counted once and carries only the step it opens", async ({ page }) => {
  await page.addInitScript(() => {
    const target = window as Window & { __preparedEngagement: Record<string, unknown>[] };
    target.__preparedEngagement = [];
    window.addEventListener("tavonel:funnel", (event) => {
      target.__preparedEngagement.push((event as CustomEvent).detail);
    });
  });
  await page.goto("/");
  await revealConsent(page);
  await page.getByRole("button", { name: "No thanks", exact: true }).click();
  const tabs = page.locator("#walkthrough").getByRole("tab");
  await expect(tabs).toHaveCount(4);
  await tabs.nth(1).click();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await tabs.nth(2).click();
  await expect(tabs.nth(2)).toHaveAttribute("aria-selected", "true");
  const events = await page.evaluate(() =>
    (window as Window & { __preparedEngagement: Record<string, unknown>[] }).__preparedEngagement,
  );
  const engagement = events.filter((event) => event.event === "hero_demo_interact");
  expect(engagement, "two presses are one engagement").toHaveLength(1);
  // The one detail is the step index the first press opens (components/v34/routes/home/home-analytics.tsx):
  // no href, no label, no record id.
  expect(Object.keys(engagement[0]).filter((key) => !["event", "variant"].includes(key))).toEqual(["scene"]);
  expect(engagement[0].scene).toBe("1");
  expect(events.filter((event) => event.event === "source_open")).toEqual([]);
});

test("analytics remains optional, persists refusal, and fits the viewport", async ({ page }, testInfo) => {
  const googleRequests: string[] = [];
  page.on("request", request => {
    if (/google-analytics\.com|googletagmanager\.com/.test(request.url())) googleRequests.push(request.url());
  });
  const serverResponse = await page.request.get("/");
  expect(await serverResponse.text(), "the prompt is not on the first paint")
    .not.toContain("data-marketing-consent-panel");
  await page.goto("/");
  // At scroll 0, with no scroll and no wait for a timer.
  const panel = await revealConsent(page);
  const bounds = (await panel.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await expect(panel).toHaveCSS("position", "fixed");
  expect(bounds.y + bounds.height, "the bar sits on the foot of the screen").toBeCloseTo(page.viewportSize()!.height, 0);
  expect(bounds.height, "one line from 900px, two rows below").toBeLessThanOrEqual(page.viewportSize()!.width < 900 ? 96 : 56);
  await testInfo.attach("analytics-choice", { body: await page.screenshot(), contentType: "image/png" });
  await page.getByRole("button", { name: "No thanks", exact: true }).click();
  await page.reload();
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Analytics preferences" })).toBeVisible();
  expect(googleRequests).toEqual([]);
  await page.getByRole("button", { name: "Analytics preferences" }).click();
  await expect(panel).toBeVisible();
});

test("the consent bar covers no header, hero heading or hero action, and takes no room in the page", async ({ page }, testInfo) => {
  for (const route of ["/", "/pricing"]) {
    await page.goto(route);
    const panel = await revealConsent(page);
    await page.evaluate(() => document.fonts.ready);
    const targets = ["[data-v34-header]", "main h1", ...(route === "/" ? HERO_TARGETS : [])];
    await expectClearOf(page, (await panel.boundingBox())!, targets, `${route} at rest`);
    await testInfo.attach(`consent${route.replace("/", "-")}`, { body: await page.screenshot(), contentType: "image/png" });
    // CLS: the page sits where it sits with or without the bar.
    const tops = () => page.evaluate(() => ["[data-v34-header]", "main", "main h1"].map(selector => document.querySelector(selector)!.getBoundingClientRect().top + window.scrollY));
    const withBar = await tops();
    await panel.getByRole("button", { name: "No thanks", exact: true }).click();
    await expect(panel).toHaveCount(0);
    expect(await tops(), `${route}: the bar takes no room`).toEqual(withBar);
    await page.evaluate(() => localStorage.clear());
  }
});

test("on a phone the reopened bar leaves the footer control it was opened from uncovered", async ({ page }) => {
  for (const viewport of [{ width: 360, height: 640 }, { width: 375, height: 667 }]) {
    await page.setViewportSize(viewport);
    await page.goto("/pricing");
    const panel = await revealConsent(page);
    await panel.getByRole("button", { name: "No thanks", exact: true }).click();
    const control = page.getByRole("button", { name: "Analytics preferences" });
    await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
    await control.click();
    await expect(panel).toBeVisible();
    await expect.poll(async () => {
      const [link, bar] = [await control.boundingBox(), await panel.boundingBox()];
      return link!.y + link!.height <= bar!.y;
    }, { message: `${viewport.width}px: the bar covers the control` }).toBe(true);
    await page.evaluate(() => localStorage.clear());
  }
});

/*
  The card reads as its own surface. Text >= 4.5:1 on the card, and the two answers' borders >= 3:1 (WCAG 1.4.11)
  against the card; its edge rule >= 3:1 against the card and against the ground behind it (the legacy failure was a row
  the colour of the page with a 1.31:1 rule). A bordered card is not enough: the border has to be visible.
*/
test("on Home from 900px the consent bar reads as its own surface", async ({ page }, testInfo) => {
  test.skip(!["1920", "1440", "1280", "1024"].includes(testInfo.project.name), "the card is the desktop placement");
  await page.goto("/");
  const panel = await revealConsent(page);
  const contrast = await panel.evaluate(element => {
    const rgb = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
    const over = (fg: number[], bg: number[]) => [0, 1, 2].map(i => fg[i]! * (fg[3] ?? 1) + bg[i]! * (1 - (fg[3] ?? 1)));
    const lum = (c: number[]) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!); };
    const ratio = (a: number[], b: number[]) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x! + 0.05) / (y! + 0.05); };
    const style = getComputedStyle(element);
    const card = rgb(style.backgroundColor).slice(0, 3);
    const button = getComputedStyle(element.querySelector("button")!);
    // The ground behind the card: the first element under its centre that is not the card itself.
    const box = element.getBoundingClientRect();
    const behind = document.elementsFromPoint(box.x + box.width / 2, box.y + box.height / 2).find(node => !element.contains(node));
    let ground = [255, 255, 255];
    for (let node: Element | null = behind ?? null; node; node = node.parentElement) {
      const value = rgb(getComputedStyle(node).backgroundColor);
      if (value.length >= 3 && (value[3] ?? 1) > 0) { ground = value.slice(0, 3); break; }
    }
    return {
      text: ratio(over(rgb(getComputedStyle(element.querySelector("p")!).color), card), card),
      answer: ratio(over(rgb(button.color), card), card),
      answerBorder: ratio(over(rgb(button.borderTopColor), card), card),
      borderWidth: parseFloat(style.borderTopWidth),
      borderOnCard: ratio(over(rgb(style.borderTopColor), card), card),
      borderOnGround: ratio(over(rgb(style.borderTopColor), ground), ground),
    };
  });
  await testInfo.attach("home-card-contrast", { body: JSON.stringify(contrast, null, 2), contentType: "application/json" });
  expect(contrast.text).toBeGreaterThanOrEqual(4.5);
  expect(contrast.answer).toBeGreaterThanOrEqual(4.5);
  expect(contrast.answerBorder).toBeGreaterThanOrEqual(3);
  // The legacy bar (WCAG 1.4.11, fix round 3): the panel's edge rule is >= 3:1 against the panel and against the ground behind it.
  expect(contrast.borderWidth).toBeGreaterThanOrEqual(1);
  expect(contrast.borderOnCard, "the card's edge against the card").toBeGreaterThanOrEqual(3);
  expect(contrast.borderOnGround, "the card's edge against the ground behind it").toBeGreaterThanOrEqual(3);
});

test("Escape inside the consent card refuses, persists, and loads no analytics", async ({ page }) => {
  const googleRequests: string[] = [];
  page.on("request", request => {
    if (/google-analytics\.com|googletagmanager\.com/.test(request.url())) googleRequests.push(request.url());
  });
  await page.goto("/");
  const panel = await revealConsent(page);
  await panel.getByRole("button", { name: "No thanks", exact: true }).focus();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await page.reload();
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Analytics preferences" })).toBeVisible();
  expect(googleRequests).toEqual([]);
});

test("consented measurement sanitizes URLs and excludes private events and routes", async ({ page, baseURL }) => {
  // Serve the local build at the production origin, with the vendor script stubbed.
  // This checks the production-only gate without sending synthetic visits to Google.
  await page.route("https://tavonel.com/**", async route => {
    const url = new URL(route.request().url());
    const response = await route.fetch({ url: `${baseURL}${url.pathname}${url.search}` });
    await route.fulfill({ response });
  });
  let tagRequests = 0;
  await page.route("https://www.googletagmanager.com/**", async route => {
    tagRequests++;
    await route.fulfill({ contentType: "application/javascript", body: "/* vendor intentionally stubbed */" });
  });
  await page.goto("https://tavonel.com/?email=private@example.com");
  await expect(page.getByRole("button", { name: "Allow analytics" })).toBeVisible();
  expect(tagRequests).toBe(0);
  await page.getByRole("button", { name: "Allow analytics" }).click();
  await expect.poll(() => tagRequests).toBe(1);
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("tavonel:funnel", { detail: { event: "hero_start_clicked", filename: "secret.pdf" } }));
    window.dispatchEvent(new CustomEvent("tavonel:funnel", { detail: { event: "workspace_question", text: "secret question" } }));
  });
  const queue = await page.evaluate(() => Array.from((window as unknown as { dataLayer: IArguments[] }).dataLayer, call => Array.from(call)));
  expect(JSON.stringify(queue)).not.toMatch(/private@example|secret|workspace_question/);
  expect(queue).toContainEqual(["event", "page_view", { page_location: "https://tavonel.com/", page_title: "TAVONEL" }]);
  expect(queue).toContainEqual(["event", "hero_start_clicked", { page_location: "https://tavonel.com/", page_title: "TAVONEL" }]);
  await page.getByRole("button", { name: "Analytics preferences" }).click();
  await page.getByRole("button", { name: "No thanks" }).click();
  await expect(page.getByRole("button", { name: "Analytics preferences" })).toBeVisible();
  expect(tagRequests).toBe(1);
  // Login checks its auth configuration after hydration; finish those mocked requests
  // before closing the context instead of removing routes while handlers are running.
  await page.goto("https://tavonel.com/login", { waitUntil: "networkidle" });
  await expect(page.getByRole("region", { name: "Optional analytics" })).toHaveCount(0);
  expect(tagRequests).toBe(1);
});

test("only successful commercial inquiries produce a lead event", async ({ page }) => {
  await page.clock.install();
  let success = false;
  await page.route("**/api/contact", route => route.fulfill({ status: success ? 200 : 503, contentType: "application/json", body: success ? "{}" : '{"error":"Unavailable"}' }));
  await page.goto("/contact");
  await page.getByRole("button", { name: "No thanks" }).click();
  await page.getByRole("textbox", { name: /^Name\b/ }).fill("Test Visitor");
  await page.getByRole("textbox", { name: "Work email" }).fill("test@example.com");
  await page.getByRole("textbox", { name: /^What are you trying to do\?/ }).fill("Test inquiry with no production delivery.");
  await page.clock.fastForward(2_000);
  await page.getByRole("button", { name: "Send inquiry" }).click();
  // UX06: the status picks the public copy; the server's `error` string is never shown.
  const failure = page.locator('form [aria-live="polite"] [data-state="error"]');
  await expect(failure).toContainText(contactErrorCopy(503).message);
  await expect(failure).not.toContainText("Unavailable");
  const records = () => page.evaluate(() => JSON.parse(sessionStorage.getItem("tavonel.funnel-log") ?? "[]"));
  expect(await records()).not.toContainEqual({ event: "generate_lead" });
  success = true;
  await page.getByRole("button", { name: "Send inquiry" }).click();
  await expect(page.locator('[data-state="sent"]')).toBeVisible();
  expect(await records()).toContainEqual({ event: "generate_lead" });
  expect(JSON.stringify(await records())).not.toMatch(/test@example|Test Visitor|production delivery/);
});

