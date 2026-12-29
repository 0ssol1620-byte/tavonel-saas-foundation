import { expect, test } from "@playwright/test";
import { HERO } from "../components/v34/routes/home/home-content";

/*
  What the landing offers as evidence, after the founder's 2026-09-20 hero decision.

  This file has now been retargeted three times at the same question, and the question has not
  moved: what does the entry page hold up as proof, and does that proof open something that
  actually answers? The first answer was an interactive Apple SEC passage rendered on the landing
  (`#proof [data-proof-variant="canonical"]`); the founder moved it off on 2026-09-18 and three
  screenshots of the live /explore route took its place; Landing V2 put the real thing in the hero
  -- a committed render of a real filing page with the region it was read from drawn on it. The
  hero is a centered statement over the four locked compile films now. The compiler specimen is
  in Scene 02, and proof follows in Scene 03: three prepared questions this public World answers, each with the passage the
  retriever scored, the page and box it was read from, and a link into the Evidence act.

  So the subject moves and the standard does not. The page may make no proof-shaped claim of its
  own (`[data-proof-variant]` is still asserted absent, so the block cannot drift back onto the
  landing unnoticed), and every /explore link it does offer has to resolve -- checked against the
  server rather than by clicking, because a 404 behind a picture of the product is the failure
  this file exists to catch.

  The interactive block itself is still exercised where it lives: `e2e/explore.spec.ts` on
  /explore, and `e2e/public-composition.spec.ts` on the five solution pages.
*/

/*
  V34 Home (WO-CI-5b). The Landing V2 workbench (`#s2 article[data-case-status]`) is gone; the page's evidence is the
  public reference corpus, named as such, and its figures are computed from it. The standard has not moved: the page
  makes no proof-shaped claim of its own -- no customer proof, no certification, no figure outside the corpus.
*/
const HEADLINE = `${HERO.titleLead}${HERO.titleAccent}`;
const homeHeadline = async (page: import("@playwright/test").Page) =>
  (await page.locator("h1").innerText()).replace(/\s+/g, " ").trim();

test("the landing makes no proof-shaped claim of its own", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("h1")).toHaveCount(1);
  expect(await homeHeadline(page)).toBe(HEADLINE);
  await expect(page.locator("[data-proof-variant]")).toHaveCount(0);
  await expect(page.locator("[data-source-sheet]")).toHaveCount(0);
  // The evidence the page does offer is labelled for what it is.
  await expect(page.locator("#walkthrough")).toContainText("Public reference corpus");
  // Dark-theme stage 1: the hero's art is the product film; the World canvas lives on /world.
  await expect(page.locator("[data-world-instrument]")).toHaveCount(0);
  await expect(page.locator(`[aria-labelledby="v34-title"] [data-film-state]`)).toHaveCount(1);
  // The lineage graph marks each place it prints a filing figure; the mark admits the two Apple FY2025 ones only.
  const marked = await page.locator("[data-filing-figure]").allTextContents();
  expect(marked.length, "the graph marks its filing figures").toBeGreaterThan(0);
  for (const figure of marked) expect(["$416,161M", "$416.2B"]).toContain(figure);
  const claims = await page.locator("main").evaluate(main => {
    const copy = main.cloneNode(true) as HTMLElement;
    // The figures the corpus computes, and the measured results with their counts (lib/v34/home-benchmarks.ts), are the places a number may be printed.
    // The three hard cases quote a public filing and a public chat history (lib/hardest-cases.ts). Their figures are allowed;
    // the claim words below are still refused inside the block.
    // PR #363: the compile window prints the corpus counts it was given (records, relationships, the
    // layer rows) as the evidence block's figures -- the same allowance the walkthrough already had.
    copy.querySelectorAll("[data-world-instrument], dl, [aria-label=\"Record layers, source to change\"], [data-v34-walkthrough], [data-hero-window], [data-corpus-index], [data-proof-strip], [data-memory-chart], [data-hard-cases], [data-ontology] [data-filing-figure]").forEach(node => node.remove());
    return copy.innerText;
  });
  expect(claims, "a figure printed outside the corpus").not.toMatch(/\b\d{1,3}(?:,\d{3})+\b|\d\s?%|[$€£₩]\s?\d/);
  const refused = /trusted by|customer success|case stud(?:y|ies)|testimonial|certified|SOC ?2|ISO ?27001|guarantee/i;
  expect(claims).not.toMatch(refused);
  await expect(page.locator("[data-hard-cases]")).not.toContainText(refused);
});

test("every internal link on the landing opens a route that resolves", async ({ page, request }) => {
  await page.goto("/");
  const hrefs = await page.locator('main a[href^="/"]').evaluateAll((nodes) =>
    [...new Set(nodes.map((node) => node.getAttribute("href")!))],
  );
  // The hero's primary action, the World, the journal and the plans are on it.
  for (const path of ["/world", "/journal/compiler", "/pricing"]) expect(hrefs, `the landing offers ${path}`).toContain(path);
  expect(hrefs.length, "the landing is more than its hero").toBeGreaterThan(10);
  for (const href of hrefs) {
    const response = await request.get(href);
    expect(response.status(), `${href} does not resolve`).toBe(200);
  }
});

test("a /ko link lands on the English page it names (GX-02, global-only)", async ({ page }) => {
  for (const [from, to] of [["/ko", "/"], ["/ko/pricing", "/pricing"], ["/ko/contact", "/contact"], ["/ko/guide", "/guide"], ["/ko/evaluation", "/enterprise"]] as const) {
    const response = await page.request.get(from, { maxRedirects: 0 });
    expect(response.status(), from).toBe(307);
    expect(new URL(response.headers()["location"]!, "http://x").pathname, from).toBe(to);
  }
  await page.goto("/ko");
  expect(new URL(page.url()).pathname).toBe("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  expect(await homeHeadline(page)).toBe(HEADLINE);
  await expect(page.locator('a[hreflang="ko"], a[href="/ko"], a[href^="/ko/"]')).toHaveCount(0);
});

test("the English /guide offers no Korean caption track (GX-02, global-only)", async ({ page }) => {
  await page.goto("/guide");
  await expect(page.locator("video").first()).toBeAttached();
  await expect(page.locator('track[srclang="en"]').first()).toBeAttached();
  await expect(page.locator('track[srclang="ko"]')).toHaveCount(0);
});
