import { expect, test, type Page } from "@playwright/test";
import { fixtureDocument, installFixtureSession, installWorkspaceRoutes } from "./fixtures/workspace-fixture";
import { PROCESSING_CEILING } from "../../shared/intakeCeiling";

/*
  INTAKE-1: the pre-upload inventory (hosted CI only; not run locally).

  The founder's report of 2026-11-10 was twelve of eighteen manuals refused AFTER upload. This holds
  the other half of that fix against fixtures: a chosen file that is past the per-file ceiling is
  named, with the limit it missed, before a single byte or capability call leaves the page; the
  upload is held until the person removes or skips it; and a skipped file stays on the screen.
*/

const USER = { id: "44444444-4444-4444-4444-444444444444", aud: "authenticated", role: "authenticated", email: "audit-e2e@example.invalid", app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z" };

/** A PDF whose page tree really has `pages` pages (no xref: pdf.js rebuilds it, which is all a page count needs). */
function pdfWithPages(pages: number): string {
  const kids = Array.from({ length: pages }, (_, index) => `${3 + index} 0 R`).join(" ");
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    `2 0 obj << /Type /Pages /Kids [${kids}] /Count ${pages} >> endobj`,
    ...Array.from({ length: pages }, (_, index) => `${3 + index} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj`),
  ];
  return `%PDF-1.4\n${objects.join("\n")}\ntrailer << /Root 1 0 R /Size ${3 + pages} >>\n%%EOF\n`;
}

async function dropFiles(page: Page, selector: string, files: { name: string; body: string }[]) {
  const transfer = await page.evaluateHandle((entries) => {
    const data = new DataTransfer();
    for (const entry of entries) data.items.add(new File([entry.body], entry.name, { type: "application/pdf" }));
    return data;
  }, files);
  await page.locator(selector).dispatchEvent("dragenter", { dataTransfer: transfer });
  await page.locator(selector).dispatchEvent("dragover", { dataTransfer: transfer });
  await page.locator(selector).dispatchEvent("drop", { dataTransfer: transfer });
}

test("a file past the ceiling is named before upload, holds the upload, and stays listed once skipped", async ({ page, baseURL }, testInfo) => {
  test.skip(testInfo.project.name !== "1440" && testInfo.project.name !== "390", "1440 and 390");
  if (!baseURL || !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname)) throw Error("Workspace fixtures require a loopback-only test server.");
  await page.route("https://test.supabase.co/**", (route) => route.fulfill({ json: USER }));
  await installFixtureSession(page);
  await installWorkspaceRoutes(page, { documents: [fixtureDocument("returning-source-0", "a")] });
  const uploadCalls: string[] = [];
  page.on("request", (request) => { if (/\/api\/uploads\//.test(request.url())) uploadCalls.push(request.url()); });
  await page.goto("/workspace");
  await expect(page.locator(".workspace-intake")).toBeVisible({ timeout: 20_000 });

  const tooLong = PROCESSING_CEILING.maxSourcePages + 1;
  await dropFiles(page, ".workspace-intake", [
    { name: "short.pdf", body: pdfWithPages(2) },
    { name: "manual.pdf", body: pdfWithPages(tooLong) },
  ]);

  const inventory = page.getByTestId("intake-inventory");
  await expect(inventory).toBeVisible({ timeout: 20_000 });
  // Counting finishes in the browser; the verdicts are then final.
  await expect(inventory.locator("li[data-status='fits']")).toHaveCount(1, { timeout: 20_000 });
  const refused = inventory.locator("li[data-status='too_large']");
  await expect(refused).toHaveCount(1);
  await expect(refused).toContainText("manual.pdf");
  await expect(refused).toContainText(`${tooLong} pages`);
  await expect(refused).toContainText("too long for now");
  await expect(page.getByTestId("intake-inventory-headline")).toHaveText("1 file will be processed · 1 needs a decision before anything is uploaded.");
  // The hold is stated, and nothing has left the page.
  await expect(page.locator(".workspace-preflight-blocked")).toContainText("needs a decision");
  expect(uploadCalls, "no upload call before the person decides").toEqual([]);

  await page.getByRole("button", { name: "Skip these files", exact: true }).click();
  const skipped = page.getByTestId("intake-skipped");
  await expect(skipped).toContainText("manual.pdf");
  await expect(page.getByTestId("intake-inventory").locator("li")).toHaveCount(1);
  await expect(page.locator(".workspace-preflight-blocked")).toHaveCount(0);
  await expect(page.getByTestId("intake-inventory-headline")).toHaveText("1 file will be processed · 1 skipped.");
  expect(uploadCalls, "skipping uploads nothing").toEqual([]);
  await page.screenshot({ path: testInfo.outputPath(`intake-inventory-${testInfo.project.name}.png`) });
});

test("a run of more than one compile says it becomes separate Worlds, never one merged World", async ({ page, baseURL }, testInfo) => {
  test.skip(testInfo.project.name !== "1440", "once");
  if (!baseURL || !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname)) throw Error("Workspace fixtures require a loopback-only test server.");
  await page.route("https://test.supabase.co/**", (route) => route.fulfill({ json: USER }));
  await installFixtureSession(page);
  await installWorkspaceRoutes(page, { documents: [fixtureDocument("returning-source-0", "a")] });
  await page.goto("/workspace");
  await expect(page.locator(".workspace-intake")).toBeVisible({ timeout: 20_000 });
  // Thirteen distinct one-page files: one more than a compile carries.
  await dropFiles(page, ".workspace-intake", Array.from({ length: 13 }, (_, index) => ({ name: `part-${index}.pdf`, body: pdfWithPages(1) + `% ${index}\n` })));
  const batches = page.getByTestId("intake-inventory-batches");
  await expect(batches).toBeVisible({ timeout: 20_000 });
  await expect(batches).toContainText("13 files, processed in 2 batches");
  await expect(batches).toContainText("2 separate Worlds");
  await expect(batches).toContainText("not merged");
  await expect(page.locator(".workspace-preflight")).not.toContainText(/merge into one World/i);
});

test("removing an earlier file never gives the later PDF another file's page count, and Compile waits for counts", async ({ page, baseURL }, testInfo) => {
  test.skip(testInfo.project.name !== "1440", "once");
  if (!baseURL || !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname)) throw Error("Workspace fixtures require a loopback-only test server.");
  await page.route("https://test.supabase.co/**", (route) => route.fulfill({ json: USER }));
  await installFixtureSession(page);
  await installWorkspaceRoutes(page, { documents: [fixtureDocument("returning-source-0", "a")] });
  const uploadCalls: string[] = [];
  page.on("request", (request) => { if (/\/api\/uploads\//.test(request.url())) uploadCalls.push(request.url()); });
  await page.goto("/workspace");
  await expect(page.locator(".workspace-intake")).toBeVisible({ timeout: 20_000 });

  // First: over the byte ceiling, 2 pages. Second: within bytes, over the page ceiling. Both are held.
  const tooLong = PROCESSING_CEILING.maxSourcePages + 20;
  const padding = `% ${"x".repeat(PROCESSING_CEILING.maxSourceBytes + 1024)}\n`;
  await dropFiles(page, ".workspace-intake", [
    { name: "aaa-heavy.pdf", body: pdfWithPages(2) + padding },
    { name: "bbb-long.pdf", body: pdfWithPages(tooLong) },
  ]);
  const inventory = page.getByTestId("intake-inventory");
  await expect(inventory.locator("li[data-status='too_large']")).toHaveCount(2, { timeout: 20_000 });

  // Remove the first row only. From this moment the second row must never read "Fits", and Compile must not be enabled.
  const compile = page.getByRole("button", { name: "Upload & compile", exact: true });
  await inventory.locator("li").first().getByRole("button", { name: "Remove", exact: true }).click();
  await expect(inventory.locator("li")).toHaveCount(1);
  await expect(inventory.locator("li[data-status='fits']")).toHaveCount(0);
  await expect(inventory.locator("li").first()).toContainText("bbb-long.pdf");
  await expect(inventory.locator("li").first()).toContainText(`${tooLong} pages`);
  await expect(compile).toBeDisabled();
  await expect(page.getByTestId("intake-inventory-announcement")).toContainText("aaa-heavy.pdf removed");
  // Focus went to the next row's own button, not to the page body.
  await expect(inventory.locator("li").first().getByRole("button", { name: "Remove", exact: true })).toBeFocused();
  expect(uploadCalls, "nothing uploads while a file is held").toEqual([]);
});
