const playwrightPackage =
  process.env.PLAYWRIGHT_TEST_PACKAGE ?? "@playwright/test";
const playwrightModule = await import(playwrightPackage);
const { expect, test } =
  "test" in playwrightModule ? playwrightModule : playwrightModule.default;

import { installFixtureSession } from "./fixtures/workspace-fixture";

/*
  The "Tools and settings" panel (the rail's More menu) must stand on top of whatever surface is
  behind it.

  On a phone the panel opens above the bottom bar and covers the Use with AI page. Ask's World
  picker draws a `.notice.static` ("This workspace has 2 active Worlds. Choose the one Ask should
  read."). That class is the toast's `.notice` with the position reset, but the toast's
  z-index: 70 was not reset with it, and a flex/grid item takes z-index whatever its position --
  so the notice painted above the panel (z-index 12) and its text printed through the menu.

  Each case opens the panel and samples a grid of points across it: every point must hit the
  panel or something inside it, never a page element behind it. The picker's notice is checked
  by name as well, since that was the element that got through. Fixture build only: every API is
  mocked. The seven width projects run it, so 390 and 1440 are both covered.
*/

type Locator = {
  click: () => Promise<void>;
  scrollIntoViewIfNeeded: () => Promise<void>;
  first: () => Locator;
};
type Page = {
  addInitScript: (fn: (arg: { accessToken: string }) => void, arg: { accessToken: string }) => Promise<void>;
  route: (url: string, handler: (route: { fulfill: (options: { json: unknown }) => Promise<void> }) => Promise<void>) => Promise<void>;
  goto: (url: string) => Promise<unknown>;
  locator: (selector: string, options?: { hasText?: string }) => Locator;
  getByText: (text: string) => Locator;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (options?: { fullPage?: boolean }) => Promise<Buffer>;
  viewportSize: () => { width: number; height: number } | null;
};
type TestInfo = { attach: (name: string, options: { body: Buffer; contentType: string }) => Promise<void> };

const first = `collection-${"a".repeat(32)}`;
const second = `collection-${"b".repeat(32)}`;

async function signedIn(page: Page) {
  await installFixtureSession(page as never);
  await page.route("**/api/access/bootstrap", (route) => route.fulfill({ json: { code: "ACCESS_READY", access: { source: "owner", accessPlan: "studio_access", billingExempt: true, expiresAt: null, limits: null, customerDataEnabled: true } } }));
  await page.route("**/api/compile-jobs", (route) => route.fulfill({ json: { code: "OK", jobs: [] } }));
  await page.route("**/api/documents", (route) => route.fulfill({ json: { documents: [] } }));
  await page.route("**/api/billing/status", (route) => route.fulfill({ json: { account: null } }));
  await page.route("**/api/v1/collections?**", (route) => route.fulfill({ json: { code: "COLLECTIONS_LISTED", collections: [
    { collectionId: first, manifestDigest: `sha256:${"a".repeat(64)}`, revision: 1, updatedAt: "2026-11-01T00:00:00.000Z" },
    { collectionId: second, manifestDigest: `sha256:${"b".repeat(64)}`, revision: 2, updatedAt: "2026-11-22T00:00:00.000Z" },
  ], page: { limit: 50, cursor: null, nextCursor: null } } }));
}

/** Points inside the open panel whose topmost element is NOT part of the panel. */
async function uncoveredPoints(page: Page) {
  return page.evaluate(() => {
    const panel = document.querySelector(".one-path-more-panel") as HTMLElement | null;
    if (!panel) return { found: false, panelBackground: "", escaped: [] as string[], samples: 0 };
    const rect = panel.getBoundingClientRect();
    const escaped: string[] = [];
    let samples = 0;
    for (let x = rect.left + 4; x < rect.right; x += 16) {
      for (let y = rect.top + 4; y < rect.bottom; y += 16) {
        // Only points that are actually on screen can be hit-tested.
        if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) continue;
        samples += 1;
        const hit = document.elementFromPoint(x, y);
        if (hit && !panel.contains(hit)) escaped.push(`${Math.round(x)},${Math.round(y)} ${hit.tagName}.${String(hit.className).slice(0, 40)}`);
      }
    }
    return { found: true, panelBackground: getComputedStyle(panel).backgroundColor, escaped: escaped.slice(0, 8), samples };
  });
}

async function openMore(page: Page) {
  const more = page.locator("summary[aria-label='More workspace tools']");
  await expect(more).toBeVisible({ timeout: 30_000 });
  await more.click();
  await expect(page.locator(".one-path-more-panel")).toBeVisible();
}

test("the More panel is opaque and above the Ask World picker", async ({ page }: { page: Page }, testInfo: TestInfo) => {
  await signedIn(page);
  await page.goto("/workspace");
  await expect(page.locator("summary[aria-label='More workspace tools']")).toBeVisible({ timeout: 30_000 });
  await page.locator("nav [data-rail-item]", { hasText: "Use with AI" }).first().click();
  const picker = page.getByText("Choose the one Ask should read.");
  await expect(picker).toBeVisible({ timeout: 30_000 });
  await picker.scrollIntoViewIfNeeded();
  await openMore(page);

  const result = await uncoveredPoints(page);
  await testInfo.attach(`more-panel-over-ask-${page.viewportSize()?.width}`, { body: await page.screenshot(), contentType: "image/png" });
  expect(result.found).toBe(true);
  expect(result.samples).toBeGreaterThan(20);
  expect(result.panelBackground).not.toMatch(/rgba\(.*,\s*0\)|transparent/);
  expect(result.escaped).toEqual([]);

  // The notice itself must not out-stack the rail it sits beside.
  const noticeZ = await page.evaluate(() => {
    const notice = document.querySelector(".workspace-content .notice.static") as HTMLElement | null;
    return notice ? getComputedStyle(notice).zIndex : "none";
  });
  expect(["auto", "none"]).toContain(noticeZ);
});

test("the More panel is above the Home surface", async ({ page }: { page: Page }, testInfo: TestInfo) => {
  await signedIn(page);
  await page.goto("/workspace");
  await openMore(page);
  const result = await uncoveredPoints(page);
  await testInfo.attach(`more-panel-over-home-${page.viewportSize()?.width}`, { body: await page.screenshot(), contentType: "image/png" });
  expect(result.found).toBe(true);
  expect(result.escaped).toEqual([]);
});
