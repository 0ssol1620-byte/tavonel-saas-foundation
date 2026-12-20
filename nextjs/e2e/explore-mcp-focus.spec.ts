import { expect, test } from "@playwright/test";

test("MCP packet traps Tab and returns focus on Escape and Close", async ({ page }) => {
  await page.goto("/explore?act=world");
  await expect(page.locator('[data-world-act="world"]')).toBeVisible({ timeout: 20_000 });
  const trigger = page.getByRole("button", { name: "MCP", exact: true });
  const dialog = page.getByRole("dialog", { name: "Recorded MCP exchange" });
  const close = dialog.getByRole("button", { name: "Close MCP packet" });

  await trigger.press("Enter");
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.locator("pre:visible").last()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  await trigger.press("Enter");
  await expect(close).toBeFocused();
  await close.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});
