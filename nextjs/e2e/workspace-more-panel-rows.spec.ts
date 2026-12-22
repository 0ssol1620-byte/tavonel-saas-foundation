const playwrightPackage =
  process.env.PLAYWRIGHT_TEST_PACKAGE ?? "@playwright/test";
const playwrightModule = await import(playwrightPackage);
const { expect, test } =
  "test" in playwrightModule ? playwrightModule : playwrightModule.default;

import { installFixtureSession } from "./fixtures/workspace-fixture";

/*
  The rows of the "Tools and settings" panel (the rail's More menu) are one line each: icon, label,
  left aligned. They sit inside <nav>, and below 1280px `.nav button` stacks an icon over a centred
  label for the icon rail and the bottom bar. The panel's own row rules live in a CSS layer that an
  unlayered `.nav button` rule beats, so on a phone every row was centred with its icon above its
  label. The seven width projects run this, so 390 (bottom bar), 1024 (icon rail) and 1440 (full
  rail) are all covered. Fixture build only: every API is mocked.
*/

type Locator = { click: () => Promise<void> };
type Page = {
  goto: (url: string) => Promise<unknown>;
  route: (url: string, handler: (route: { fulfill: (options: { json: unknown }) => Promise<void> }) => Promise<void>) => Promise<void>;
  locator: (selector: string) => Locator;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (options?: { fullPage?: boolean }) => Promise<Buffer>;
  viewportSize: () => { width: number; height: number } | null;
};
type TestInfo = { attach: (name: string, options: { body: Buffer; contentType: string }) => Promise<void> };

async function signedIn(page: Page) {
  await installFixtureSession(page as never);
  await page.route("**/api/access/bootstrap", (route) => route.fulfill({ json: { code: "ACCESS_READY", access: { source: "owner", accessPlan: "studio_access", billingExempt: true, expiresAt: null, limits: null, customerDataEnabled: true } } }));
  await page.route("**/api/compile-jobs", (route) => route.fulfill({ json: { code: "OK", jobs: [] } }));
  await page.route("**/api/documents", (route) => route.fulfill({ json: { documents: [] } }));
  await page.route("**/api/billing/status", (route) => route.fulfill({ json: { account: null } }));
}

/** How each More-panel row lays out its icon and label. */
async function measureRows(page: Page) {
  return page.evaluate(() => {
    const panel = document.querySelector(".one-path-more-panel") as HTMLElement;
    const panelRect = panel.getBoundingClientRect();
    const rows = Array.from(panel.querySelectorAll("button")).map((button) => {
      const style = getComputedStyle(button);
      const icon = button.querySelector("svg")!.getBoundingClientRect();
      const label = button.querySelector("span")!.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      return {
        text: button.textContent?.trim() ?? "",
        textAlign: style.textAlign,
        iconRight: icon.right,
        labelLeft: label.left,
        iconMidY: icon.top + icon.height / 2,
        labelMidY: label.top + label.height / 2,
        height: box.height,
        width: box.width,
        panelWidth: panelRect.width,
        flexDirection: style.display === "flex" ? style.flexDirection : "n/a",
      };
    });
    return { rows };
  });
}

for (const surface of ["home"] as const) {
  test(`More panel rows are single left-aligned lines (${surface})`, async ({ page }: { page: Page }, testInfo: TestInfo) => {
    await signedIn(page);
    await page.goto("/workspace");
    const more = page.locator("summary[aria-label='More workspace tools']");
    await expect(more as never).toBeVisible({ timeout: 30_000 });
    const width = page.viewportSize()?.width ?? 0;
    // Measure the bottom bar / icon rail before the panel opens over it.
    const before = await railButtonStacked(page);
    await more.click();
    await expect(page.locator(".one-path-more-panel") as never).toBeVisible();

    const { rows } = await measureRows(page);
    await testInfo.attach(`more-panel-rows-${width}`, { body: await page.screenshot(), contentType: "image/png" });

    expect(rows.length).toBeGreaterThanOrEqual(5);
    for (const row of rows) {
      // One line: the label starts after the icon and shares its vertical centre.
      expect(row.labelLeft, `${row.text}: label sits right of the icon`).toBeGreaterThan(row.iconRight);
      expect(Math.abs(row.labelMidY - row.iconMidY), `${row.text}: icon and label share a line`).toBeLessThanOrEqual(4);
      expect(row.textAlign, `${row.text}: left aligned`).toMatch(/^(left|start)$/);
      expect(row.height, `${row.text}: a single row, not a stack`).toBeLessThan(60);
      expect(row.height, `${row.text}: tap target`).toBeGreaterThanOrEqual(44);
      expect(row.width, `${row.text}: fills the panel`).toBeGreaterThan(row.panelWidth * 0.8);
      expect(row.flexDirection).not.toBe("column");
    }
    // The fix must not un-stack the bottom bar / icon rail it was leaking from.
    if (width < 1280 && before.barStacked !== null) expect(before.barStacked, "rail buttons keep icon above label").toBe(true);
  });
}

/** Whether the rail's own first button still draws its label under its icon. */
async function railButtonStacked(page: Page) {
  return page.evaluate(() => {
    const bar = document.querySelector("nav > div[data-mobile-rail] > button") as HTMLElement | null;
    if (!bar) return { barStacked: null as boolean | null };
    const icon = bar.querySelector("svg")!.getBoundingClientRect();
    const label = bar.querySelector("span")!.getBoundingClientRect();
    return { barStacked: (label.top >= icon.bottom - 1) as boolean | null };
  });
}
