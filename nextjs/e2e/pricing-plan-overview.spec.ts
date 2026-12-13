import { expect, test } from "@playwright/test";
import { routeDesign } from "../lib/v34/route-design";

const ROUTES = ["/pricing"] as const;
/*
  The plans /pricing shows. Six since catalog v2 (price book PB-2026-11-V22: Free, Personal, Developer,
  Team, Business, Enterprise; lib/billing-catalog.ts), merged before WO-CI-5a; it was four. The count
  is pinned, not floored, as before. The compact-comparison budget below was re-derived for six (WO-CI-23).
*/
const PLANS = 6;

function overview(page: import("@playwright/test").Page, route: typeof ROUTES[number]) {
  return page.getByRole("navigation", { name: route === "/ko/pricing" ? "요금제 비교 및 상세 보기" : "Compare plans and jump to details", exact: true });
}

test("phone plan overview matches every detailed plan and jumps by keyboard without a purchase", async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 1440) > 700, "Phone comparison navigation.");
  for (const route of ROUTES) {
    await page.goto(route);
    const nav = overview(page, route);
    await expect(nav).toBeVisible();
    const links = nav.getByRole("link");
    await expect(links).toHaveCount(PLANS);
    for (let index = 0; index < PLANS; index++) {
      const link = links.nth(index);
      const target = page.locator(`#pricing-plan-${index}`);
      await expect(link).toHaveAttribute("href", `#pricing-plan-${index}`);
      const title = await target.getByRole("heading").innerText();
      const price = await target.locator(route === "/pricing" ? ".price" : 'p').first().innerText();
      await expect(link).toContainText(title);
      const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
      expect(normalize(await link.innerText())).toContain(normalize(price));
      if (route === "/pricing") await expect(link).toContainText(await target.locator(".price-period").innerText());
      await link.scrollIntoViewIfNeeded();
      const bounds = await link.boundingBox();
      expect(bounds!.width).toBeGreaterThanOrEqual(44);
      expect(bounds!.height).toBeGreaterThanOrEqual(44);
      expect(await link.evaluate(element => {
        const box = element.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return hit === element || (hit !== null && element.contains(hit));
      })).toBe(true);
      await link.focus();
      await expect(link).toBeFocused();
      await expect(link).toHaveCSS("outline-style", "solid");
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(url => url.pathname === route && url.hash === `#pricing-plan-${index}`);
      await expect(target).toBeFocused();
      await expect(target).toHaveCSS("outline-style", "solid");
      await expect.poll(async () => {
        return target.getByRole("heading").evaluate(heading => {
          const box = heading.getBoundingClientRect();
          const header = document.querySelector<HTMLElement>("[data-v34-header]");
          if (!header) throw new Error("Missing public header");
          return box.top >= Math.max(0, header.getBoundingClientRect().bottom) - 1 && box.bottom <= innerHeight;
        });
      }, { message: "the selected plan heading clears the public header" }).toBe(true);
    }
    await links.nth(1).click();
    await expect(page).toHaveURL(url => url.pathname === route && url.hash === "#pricing-plan-1");
    await expect(page.locator("#pricing-plan-1")).toBeFocused();
  }
});

test("all plan prices fit in the compact phone comparison before detailed plan content", async ({ browser }) => {
  test.skip(test.info().project.name !== "1440", "Run the explicit width matrix once.");
  const profiles = [320, 360, 390, 768, 1440].map(width => ({ width, height: 844, deviceScaleFactor: 1 }));
  // Existing audit convention: 1280 physical pixels at 200% = 640 CSS pixels at DPR 2.
  profiles.push({ width: 640, height: 450, deviceScaleFactor: 2 });
  for (const profile of profiles) {
    const context = await browser.newContext({ viewport: { width: profile.width, height: profile.height }, deviceScaleFactor: profile.deviceScaleFactor });
    const checked = await context.newPage();
    try {
      for (const route of ROUTES) {
        await checked.goto(route);
        if (route === "/pricing") {
          // Release 2: the consent card appears after a 200px scroll (or 8 s), not on the first paint.
          await checked.evaluate(() => window.scrollTo(0, 300));
          const consent = checked.getByRole("region", { name: "Optional analytics", exact: true });
          await expect(consent).toBeVisible();
          await consent.getByRole("button", { name: "No thanks", exact: true }).click();
          await expect(consent).toBeHidden();
          await checked.evaluate(() => window.scrollTo(0, 0));
        }
        const nav = overview(checked, route);
        if (profile.width > 700) {
          await expect(nav).toBeHidden();
        } else {
          await expect(nav).toBeVisible();
          await nav.scrollIntoViewIfNeeded();
          const layout = await nav.evaluate(element => {
            const bounds = element.getBoundingClientRect();
            const firstPlan = document.querySelector<HTMLElement>("#pricing-plan-0")!.getBoundingClientRect();
            const links = [...element.querySelectorAll("a")].map(link => {
              const box = link.getBoundingClientRect();
              const style = getComputedStyle(link);
              const range = document.createRange(); range.selectNodeContents(link);
              const text = range.getBoundingClientRect();
              return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height, textLeft: text.left, textRight: text.right, textBottom: text.bottom, clipped: link.scrollHeight > link.clientHeight + 1, color: style.color };
            });
            return { top: bounds.top, bottom: bounds.bottom, height: bounds.height, firstPlanTop: firstPlan.top, viewportWidth: innerWidth, viewportHeight: innerHeight, links };
          });
          expect(layout.links).toHaveLength(PLANS);
          /*
            Re-derived from a measurement, not raised to go green (WO-CI-23, lead decision 8, 2026-11-17).
            280px was set in 203d14c6 for four plans in two rows of two. Catalog v2 (PB-2026-11-V22,
            245f05cb) shows six, three rows of two. Measured on the WO-CI-23 Product QA build (head 94ddb866
            plus this lane's CSS; receipts/WO-CI-23/pricing-measure.json): 347.4px at 320x844, 327.9px at
            360 and 390, 308.4px at 640 (DPR 2); hidden at 768 and 1440. Budget = the measured maximum x 1.04,
            rounded up (the footer's Release 2 margin): 362px, so a fourth row of plans still fails here.
          */
          expect(layout.height, "all plan prices form a compact comparison").toBeLessThanOrEqual(362);
          expect(layout.bottom).toBeLessThanOrEqual(layout.firstPlanTop);
          for (const link of layout.links) {
            expect(link.width).toBeGreaterThanOrEqual(44);
            expect(link.height).toBeGreaterThanOrEqual(44);
            expect(link.left).toBeGreaterThanOrEqual(-1);
            expect(link.right).toBeLessThanOrEqual(layout.viewportWidth + 1);
            expect(link.clipped).toBe(false);
            expect(link.textLeft).toBeGreaterThanOrEqual(link.left - 1);
            expect(link.textRight).toBeLessThanOrEqual(link.right + 1);
            expect(link.textBottom).toBeLessThanOrEqual(link.bottom + 1);
            // The row's ink on its own ground: --v34-d-ink (#f7f8f8) on the deep ground (dark-theme stage 2.3), the paper ink otherwise.
            expect(link.color).toBe(routeDesign("/pricing")?.ground === "deep" ? "rgb(247, 248, 248)" : "rgb(23, 28, 32)");
          }
          // Scroll to the start of the plan overview: all four choices fit in that phone viewport.
          await nav.evaluate(element => element.scrollIntoView({ block: "start", behavior: "instant" }));
          const comparison = await nav.evaluate(element => {
            const box = element.getBoundingClientRect();
            const header = document.querySelector<HTMLElement>("[data-v34-header]");
            if (!header) throw new Error("Missing public header");
            return { top: box.top, bottom: box.bottom, headerBottom: header.getBoundingClientRect().bottom, viewportHeight: innerHeight };
          });
          expect(comparison.bottom).toBeLessThanOrEqual(comparison.viewportHeight);
          expect(comparison.top).toBeGreaterThanOrEqual(Math.max(0, comparison.headerBottom) - 1);

        }
        expect(await checked.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
        if (profile.deviceScaleFactor === 1 && [390, 1440].includes(profile.width)) {
          const captureName = `pricing-overview-${route === "/pricing" ? "en" : "ko"}-${profile.width}`;
          const capturePath = test.info().outputPath(captureName + ".png");
          await checked.screenshot({ path: capturePath, animations: "disabled" });
          await test.info().attach(captureName, { path: capturePath, contentType: "image/png" });
        }
      }
    } finally {
      await context.close();
    }
  }
});
