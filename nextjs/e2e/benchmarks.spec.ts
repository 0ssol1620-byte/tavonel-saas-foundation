const playwrightPackage = process.env.PLAYWRIGHT_TEST_PACKAGE ?? "@playwright/test";
const playwrightModule = await import(playwrightPackage);
const { expect, test } = "test" in playwrightModule ? playwrightModule : playwrightModule.default;

const FAMILIES = [
  "Document reading",
  "Evidence",
  "Identity",
  "Knowledge",
  "Temporal",
  "Recompilation",
  "Ask",
  "Operations",
];

test("publishes the compilation protocol and GDP.pdf design", async ({ page }) => {
  await page.goto("/benchmarks");
  // The 2026-09-17 copy pass rewrote the imperative headline ("Measure the compile...") as a
  // statement. What this pins is unchanged: the H1 names the measurement, not a result.
  await expect(page.getByRole("heading", { level: 1 })).toContainText("How a compile is measured");

  for (const family of FAMILIES) {
    await expect(page.getByRole("heading", { name: family, exact: true })).toBeVisible();
  }
  await expect(page.locator(".tile")).toHaveCount(FAMILIES.length);

  // The receipt contract, as many rows as the registry declares fields. 24 since competitor
  // protocol AT-4 (P2-21) added the arm, the system under test and the vendor terms digest.
  await expect(page.locator("dl dt")).toHaveCount(24);
  await expect(page.locator("dl dt").filter({ hasText: "Corpus digest" })).toHaveCount(1);
  await expect(page.locator("dl dt").filter({ hasText: "Published failures" })).toHaveCount(1);

  await expect(page.getByRole("heading", { name: "Verified Fresh Knowledge Coverage" })).toBeVisible();

  /*
    BA-076 / BA-077. The page states what it is, rather than what it has not got.

    The sentence that used to be here announced, three paragraphs under a headline promising
    "Measure the compile", that no run carries every receipt field -- and the North Star label
    carried "NO VALUE PUBLISHED ON THIS DEPLOYMENT" beside the metric it defines. Both are gone;
    the table is still absent, which a reader can see without being told.

    Pinned in both directions: the protocol claim and the condition for a row arriving are
    required, and neither the old notice nor "this deployment" may come back.
  */
  const stated = page.locator("main");
  await expect(stated).toContainText("The qualification contract defines what a knowledge-compilation result has to carry");
  await expect(page.getByRole("heading", { name: "GDP.pdf evaluation design" })).toBeVisible();
  await expect(stated).toContainText("Fixed retrieval and adaptive routing remain unrun");
  // 2026-11-10 (founder direction): intended re-pin. The GDP.pdf run page stays at its URL, noindex, and is no longer linked from here.
  await expect(page.locator('main a[href="/benchmarks/gdp-pdf"]')).toHaveCount(0);
  for (const arm of ["Native PDF", "Compiled context", "Fixed retrieval", "Adaptive routing"]) {
    await expect(page.getByRole("heading", { name: arm, exact: true })).toBeVisible();
  }
  await expect(stated).not.toContainText("No run on this deployment");
  await expect(stated).not.toContainText("NO VALUE PUBLISHED");
  await expect(stated, "our operations vocabulary on a buyer's page").not.toContainText("this deployment");
  /*
    2026-11-10 public-copy cleanup (founder direction): intended re-pin. The internal
    document-reader board and its receipt tables left the page, so no table renders until a
    qualified record exists, and a table carrying a figure with no receipt is still the thing
    this test exists against.
  */
  /*
    2026-12-24: intended re-pin. Run results now print without a registry record, as boards that
    say so, each row with its own conditions. The one table left without a record is the archived
    LongMemEval-S retrieval count. Every other table is still the thing this test exists against,
    and every percentage sits inside a board, that archive figure or the GDP.pdf result line.
  */
  await expect(page.locator("figure[data-result-board]")).toHaveCount(6);
  await expect(stated).toContainText("none is yet a qualified result");
  await expect(stated).toContainText("Complete downloadable receipts are not yet available");
  // 2026-12-27 (U1): two links, the honesty note and the "Published misses" card.
  await expect(page.locator('main a[href="/benchmark-data/longmemeval-s-500q-misses.json"]')).toHaveCount(2);
  const archived = page.locator("figure[data-lme-retrieval]");
  await expect(archived).toHaveCount(1);
  await expect(archived).toContainText("This is not a benchmark registry record and has no downloadable receipt");
  expect(await archived.locator("table").count()).toBe(1);
  // 2026-12-27 (U1): intended re-pin. The sortable table at the top restates the board rows, with their conditions.
  await expect(page.locator("[data-leaderboard] table")).toHaveCount(1);
  await expect(page.locator("[data-kpis] > li")).toHaveCount(4);
  expect(
    await page.locator("table").count(),
    "no table renders without a qualified record, apart from the leaderboard and the archived retrieval figure",
  ).toBe(2);

  const body = (
    await page.locator("main").evaluate((main) => {
      const clone = main.cloneNode(true) as HTMLElement;
      clone
        .querySelectorAll("figure[data-result-board], figure[data-lme-retrieval], [data-gdp-result], [data-kpis], [data-leaderboard]")
        .forEach((node) => node.remove());
      return clone.innerText;
    })
  ).replace(/\s+/g, " ");
  expect(body).not.toMatch(/olmOCR|\b80\.6\b|\b53\.7\b|\b404 of 1,000\b/i);
  expect(body.match(/\d+(?:\.\d+)?\s*%/g) ?? [], "no loose percentage outside a receipted record").toEqual([]);
  for (const internal of ["Model Arena", "opus5_subscription", "ARENA_CONTRACT", "subscription surface", "Not supported", "scalar"]) {
    expect(body, `${internal} is internal material`).not.toContain(internal);
  }
  for (const vendor of ["Mistral", "Gemini", "GPT-", "Qwen"]) {
    expect(body, `${vendor} has no place outside the sourced result boards`).not.toContain(vendor);
  }
});

test("carries no empty structural cell and never overflows its viewport", async ({ page }) => {
  await page.goto("/benchmarks");
  const result = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    width: window.innerWidth,
    empty: Array.from(document.querySelectorAll(".tile, .link, dl > div, li"))
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 100 && rect.height > 40 && (element.textContent ?? "").trim().length === 0;
      }).length,
  }));
  expect(result.overflow, `/benchmarks overflows at ${result.width}px`).toBeLessThanOrEqual(1);
  expect(result.empty, "/benchmarks contains an empty structural cell").toBe(0);
});

/*
  BA-086 / BA-088 changed how /research gets a reader here, not whether it does.

  It used to be a "Benchmark protocol" ghost, one of three equal ghosts sitting directly above a
  TrustNext that rendered the page's only filled button -- so a reader saw three equivalent
  choices and then a fourth, more prominent one. The row went; the destination is in the closing
  cross-link row, named the same word the page is called everywhere else.

  So what is asserted is reachability rather than a button: /research links here, and so does the
  hub. A page that loses its way in fails; a page that changes the shape of the link does not.
*/
test("is reachable from research", async ({ page }) => {
  // V34: /research is the research record (components/v34/routes/research). The page body, not the
  // footer's Trust column that every page carries, has to offer the way in.
  await page.goto("/research");
  await expect(page.locator('main a[href="/benchmarks"]').first()).toBeVisible();
  // /research names the destination the way the page is titled everywhere else on the site.
  await expect(page.locator('main a[href="/benchmarks"]').first()).toHaveText("Benchmarks");
  // And the ghost row it replaced does not come back beside the page's single next step.
  await expect(page.locator("main .actions .btn.ghost")).toHaveCount(0);
});

// /resources answers 308 to /journal (V34_REDIRECTS); the hub's body names the destination.
test("is reachable from the resources hub, which is the journal now", async ({ page }) => {
  await page.goto("/resources");
  await expect(page).toHaveURL(/\/journal$/);
  await expect(page.locator('main a[href="/benchmarks"]').first()).toBeVisible();
  await expect(page.locator('main a[href="/benchmarks"]').first()).toHaveText("Benchmarks");
});

/*
  The route is a page, is in the sitemap, and is now offered to crawlers.

  The 2026-09-05 adjudication put `/benchmarks` back in the robots disallow list until somebody
  audited the claims on it, which left the site advertising a URL in `sitemap.xml` and `llms.txt`
  that `robots.txt` withheld. The GTM lane ran that audit: no measured figure is published here,
  the North Star metric is stamped DEFINITION - NO VALUE PUBLISHED, the results table has no rows,
  and `validateBenchmarkReceipt` throws at build rather than rendering an unreceipted one. So the
  token came out, and this expectation flipped with it -- as the note it replaces said it would.

  `lib/seo-surface.test.ts` is the standing guard; this one checks the three files as served.
*/
test("is a real page, in the sitemap, and offered to crawlers", async ({ page }) => {
  const sitemap = await page.request.get("/sitemap.xml");
  expect(sitemap.ok()).toBe(true);
  expect(await sitemap.text()).toContain("https://tavonel.com/benchmarks");

  const robots = await page.request.get("/robots.txt");
  const robotsText = await robots.text();
  expect(robotsText).not.toContain("Disallow: /benchmarks");
  expect(robotsText).not.toContain("Disallow: /product/continuous-knowledge");
  /*
    Named search crawlers are declared, and the training block is no longer silence.

    This asserted that no training token appeared at all, which was right while the policy was
    undecided -- naming one would have been deciding it in a commit about SEO. FD-61 decided it
    (a delegated decision, 2026-09-11, reversible by the founder; the reasoning is in
    `docs/policy/CRAWLER_POLICY.md`), so the assertion is inverted rather than dropped, and it
    now pins the served file to the whole list *and* its refusal -- which a single negative on one
    token could not do. `lib/seo-surface.test.ts` holds the same rule on the source.
  */
  expect(robotsText).toContain("User-Agent: OAI-SearchBot");
  expect(robotsText).toContain("User-Agent: PerplexityBot");
  /*
    GX-01 (2026-11-09, docs/policy/DECISION_LOG_2026-11-09.md) reversed FD-61 for these seven tokens:
    each is now allowed on the public surface with exactly the private list the search crawlers get.
    Bytespider alone is still refused at the root.
  */
  for (const token of [
    "GPTBot", "Google-Extended", "anthropic-ai", "Claude-SearchBot",
    "CCBot", "Applebot-Extended", "Meta-ExternalAgent",
  ]) {
    expect(robotsText, `${token} is allowed like the search crawlers`).toContain(
      `User-Agent: ${token}\nAllow: /\nAllow: /api/opengraph-image\nDisallow: /api/\n`,
    );
    expect(robotsText, `${token} is not refused at the root`).not.toContain(`User-Agent: ${token}\nDisallow: /\n`);
  }
  expect(robotsText, "Bytespider must be refused at the root").toContain("User-Agent: Bytespider\nDisallow: /\n");
  // A fetch a person asked for is a visit, not a corpus crawl: those tokens are not in the block
  // at all, so they fall to `*`, which allows them. A copy-paste into the list would remove a
  // reader's own assistant from the site, and this is what notices.
  /*
    SD-05 (2026-09-16, docs/policy/DECISION_LOG_2026-09-16.md): ClaudeBot is a fetch-time agent,
    not a training crawler, so it moved from the refusal block to the same allow-list as
    OAI-SearchBot and PerplexityBot. GX-01 later allowed the AI tokens above as well.
  */
  expect(robotsText, "ClaudeBot is allowed like the other answer-engine fetchers").toContain("User-Agent: ClaudeBot\nAllow: /\n");
  for (const token of ["Claude-User", "ChatGPT-User"]) {
    expect(robotsText, `${token} is a person's own fetch, not a training crawl`).not.toContain(`User-Agent: ${token}\n`);
  }
  // Private surfaces are still withheld from every named search crawler and from `*`:
  // `*`, OAI-SearchBot, PerplexityBot, ClaudeBot (SD-05), the Google block and, since GX-01, the seven AI crawlers.
  expect(robotsText.match(/Disallow: \/workspace/g)?.length).toBe(12);

  await page.goto("/benchmarks");
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", "https://tavonel.com/benchmarks");
});
