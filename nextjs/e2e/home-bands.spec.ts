import { expect, test } from "@playwright/test";

/*
  The two bands under the home hero (the film slot and "How it works") and the /compare page,
  at every width project: nothing overflows sideways, the title frame is a 16:9 box inside the
  viewport, the band's tabs answer the arrow, Home and End keys and its body copy is never under 14px.
*/

const overflow = (page: import("@playwright/test").Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

/*
  The v13.9.2 hero film: the 28-second loop plays muted on repeat once hydrated, and the one control
  opens the 89-second film in a modal dialog. Under `prefers-reduced-motion: reduce` the loop never
  starts and none of its bytes are fetched; the dialog still opens when the visitor asks for it.
*/
test("the hero loop plays muted on repeat, and the full film opens in a modal dialog", async ({ page }, testInfo) => {
  const reduce = testInfo.project.name === "reduced-motion";
  // The project's `use.reducedMotion` is carried in the resolved config but not acted on by the
  // context on this runner (see explore.spec.ts): matchMedia answers no-preference until
  // `page.emulateMedia` is called, so the reduce project sets the preference itself.
  if (reduce) await page.emulateMedia({ reducedMotion: "reduce" });
  const loopFile = /\/media\/tavonel-hero-loop-v13-9-2-28s-en\.mp4$/;
  const requests: string[] = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  await page.goto("/");
  const slot = page.locator("[data-film-state]");
  if ((await slot.getAttribute("data-film-state")) !== "player") test.skip(true, "the loop file is not deployed in this build");
  const loop = slot.locator("video[data-hero-loop]");
  await expect(loop).toHaveCount(1);
  await expect(loop).toHaveAttribute("loop", "");
  if (reduce) {
    await expect.poll(() => loop.evaluate((video: HTMLVideoElement) => video.paused), "reduced motion keeps the loop still").toBe(true);
    await page.waitForTimeout(500);
    expect(requests.filter((path) => loopFile.test(path)), "reduced motion fetches no loop bytes").toEqual([]);
  } else {
    await expect.poll(() => loop.evaluate((video: HTMLVideoElement) => video.muted && !video.paused), "the loop plays muted").toBe(true);
    expect(requests.some((path) => loopFile.test(path)), "the loop is requested").toBe(true);
  }
  const dialog = slot.locator("dialog");
  await expect(dialog).toHaveJSProperty("open", false);
  await slot.getByRole("button", { name: /Watch the full film/ }).click();
  await expect(dialog).toHaveJSProperty("open", true);
  const film = slot.locator("video[data-full-film]");
  await expect(film.locator("source")).toHaveAttribute("src", /\/film\/tavonel-brand-film-v13-9-2-en\.mp4$/);
  await expect.poll(() => loop.evaluate((video: HTMLVideoElement) => video.paused), "the loop pauses while the full film is open").toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveJSProperty("open", false);
  await expect.poll(() => film.evaluate((video: HTMLVideoElement) => video.paused), "the full film stops on close").toBe(true);
  if (reduce) {
    expect(await loop.evaluate((video: HTMLVideoElement) => video.paused), "reduce keeps the loop still after close").toBe(true);
  } else {
    await expect.poll(() => loop.evaluate((video: HTMLVideoElement) => !video.paused), "the loop resumes on close").toBe(true);
  }
});

test("the hero film holds its 16:9 box from the first paint and shifts nothing when the loop starts", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __filmShift: number };
    w.__filmShift = 0;
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as unknown as { value: number; hadRecentInput: boolean; sources?: { node: Node | null }[] }[]) {
          const inFilm = (entry.sources ?? []).some((source) => source.node instanceof Element && source.node.closest("[data-film-state]"));
          if (!entry.hadRecentInput && inFilm) w.__filmShift += entry.value;
        }
      }).observe({ type: "layout-shift", buffered: true });
    } catch { /* layout-shift is Chromium only; the ratio check below still holds */ }
  });
  await page.goto("/");
  const slot = page.locator("[data-film-state]");
  const state = await slot.getAttribute("data-film-state");
  // The 16:9 box is the <video> in the player state, or the title frame div in the poster state;
  // the player's own wrapper <div> comes first in the DOM but also holds the control row below it.
  const box = await slot.locator(state === "player" ? "video" : "div").first().boundingBox();
  expect(box, "the film box is laid out").not.toBeNull();
  expect(box!.width / box!.height).toBeGreaterThanOrEqual(16 / 9 - 0.01);
  expect(box!.width / box!.height).toBeLessThanOrEqual(16 / 9 + 0.01);
  await page.waitForTimeout(1_000);
  expect(await page.evaluate(() => (window as unknown as { __filmShift: number }).__filmShift), "the film shifted while the loop started").toBeLessThan(0.01);
});

test("the film band is a 16:9 frame that stays inside the viewport", async ({ page }) => {
  await page.goto("/");
  const slot = page.locator("[data-film-state]");
  await expect(slot).toHaveCount(1);
  const state = await slot.getAttribute("data-film-state");
  expect(["player", "poster"]).toContain(state);
  const box = await slot.locator(state === "player" ? "video" : "div").first().boundingBox();
  const width = page.viewportSize()!.width;
  expect(box, "the frame is laid out").not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(-1);
  expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
  expect(box!.width / box!.height).toBeGreaterThanOrEqual(16 / 9 - 0.02);
  expect(await overflow(page), "no horizontal overflow").toBeLessThanOrEqual(1);
  if (state === "poster") {
    await expect(page.locator("video")).toHaveCount(0);
    await expect(slot.getByText("28 seconds")).toBeVisible();
  }
});

test("the How it works tabs follow the arrow, Home and End keys and show one step at a time", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("[data-v34-walkthrough][data-ready]")).toBeAttached();
  const tabs = page.locator('#walkthrough [role="tab"]');
  await expect(tabs).toHaveCount(4);
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await tabs.first().focus();
  await page.keyboard.press("ArrowRight");
  await expect(tabs.nth(1)).toBeFocused();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("End");
  await expect(tabs.nth(3)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowRight");
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowLeft");
  await expect(tabs.nth(3)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Home");
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('#walkthrough [role="tabpanel"]:not([hidden])')).toHaveCount(1);
});

test("the How it works band keeps its text readable and its targets reachable", async ({ page }) => {
  await page.goto("/");
  // The tab strip is display:none and every panel is stacked until the band hydrates (data-ready); measure after.
  await expect(page.locator("[data-v34-walkthrough][data-ready]")).toBeAttached();
  const body = page.locator('#walkthrough [role="tabpanel"]:not([hidden]) p').nth(1);
  const size = await body.evaluate((node) => Number.parseFloat(getComputedStyle(node).fontSize));
  expect(size).toBeGreaterThanOrEqual(14);
  const tab = await page.locator('#walkthrough [role="tab"]').first().boundingBox();
  expect(tab!.height).toBeGreaterThanOrEqual(44);
  for (const hook of ["how-explore", "how-pricing", "how-compare"]) {
    const box = await page.locator(`[data-analytics="${hook}"]`).boundingBox();
    expect(box!.height, hook).toBeGreaterThanOrEqual(44);
  }
  expect(await overflow(page), "no horizontal overflow").toBeLessThanOrEqual(1);
});

test("/compare lays the comparison out without sideways scroll", async ({ page }) => {
  await page.goto("/compare");
  await expect(page.locator("h1")).toHaveCount(1);
  // The comparison table's rows; the benchmark tables below carry their own row headers.
  await expect(page.getByRole("table", { name: /compared, one row per question/ }).getByRole("rowheader")).toHaveCount(6);
  expect(await overflow(page), "no horizontal overflow").toBeLessThanOrEqual(1);
  const width = page.viewportSize()!.width;
  const cells = await page.locator('[role="cell"]').evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().right));
  for (const right of cells) expect(right).toBeLessThanOrEqual(width + 1);
});
