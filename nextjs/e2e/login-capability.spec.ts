import { expect, test, type Page } from "@playwright/test";
import { activationPolicy } from "../lib/activation-policy";

const statusV2 = ({
  signIn = true,
  createAccount = false,
  compileCustomerDocuments = false,
  purchasePlan = false,
  commercialMode = "live" as "pilot" | "live",
} = {}) => ({
  schemaVersion: "tavonel.public_status.v2",
  service: { name: "TAVONEL", state: "not_assessed", commercialMode },
  availableActions: {
    readPublicWorld: { enabled: true, href: "/explore", reason: "Public World is available." },
    requestPilot: { enabled: true, href: "/contact", reason: "A pilot can be requested." },
    signIn: { enabled: signIn, href: signIn ? "/login" : "/contact", reason: "Sign-in state." },
    createAccount: { enabled: createAccount, href: createAccount ? "/login" : "/contact", reason: "Account state." },
    purchasePlan: { enabled: purchasePlan, href: purchasePlan ? "/pricing" : "/contact", reason: "Purchase state." },
    compileCustomerDocuments: {
      enabled: compileCustomerDocuments,
      href: compileCustomerDocuments ? "/workspace" : "/contact",
      reason: "Compilation state.",
    },
  },
  checkedAt: "2026-09-20T00:00:00.000Z",
  evidenceFreshness: { basis: "configuration_snapshot", operationalProbe: "not_included" },
});

test("sign-in explains the customer processing gate even when evaluation accounts are enabled", async ({ page }) => {
  await page.route("**/api/status/v2", route => route.fulfill({ json: statusV2() }));
  await page.goto("/login");
  await expect(page.getByText("Customer file processing is not open yet.")).toBeVisible();
  await expect(page.getByText("Signing in creates your workspace.")).toHaveCount(0);
  // BA-252 left one name for this destination and `EXPLORE_CTA` holds it; /login renders that
  // constant, so "Explore the public World" is one of the four names the vocabulary pass removed.
  // The contract is unchanged: the closed gate still offers the public sample, at a 44px target.
  const explore = page.getByRole("link", { name: "Explore a Compiled World" });
  await expect(explore).toHaveAttribute("href", "/explore");
  expect((await explore.boundingBox())!.height).toBeGreaterThanOrEqual(44);
});

test("sign-in presents evaluation only when the customer processing gate is enabled", async ({ page }) => {
  await page.route("**/api/status/v2", route => route.fulfill({
    json: statusV2({ createAccount: true, compileCustomerDocuments: true }),
  }));
  await page.goto("/login");
  // Review PR201-R2: the evaluation is offered on the workspace being open, never as an upload behind sign-in.
  const evaluation = page.locator("p.notice", { hasText: "Signing in creates your workspace." });
  await expect(evaluation).toBeVisible();
  await expect(evaluation).toContainText("your workspace shows whether it is open. Once it is open, a free 7-day evaluation");
  await expect(page.getByText("Start with a free evaluation.")).toHaveCount(0);
  await expect(page.getByText("Customer file processing is not open yet.")).toHaveCount(0);
  /*
    The email door (`lib/email-sign-in.ts`) is an operator switch this deployment has not opened, so the
    control is absent rather than disabled: a field a reader cannot use reads as a broken product on the
    page that converts. Kept in this test rather than one of its own so the pinned Product QA test count
    the workflow asserts stays the number the count means -- one page state, one test.
  */
  await expect(page.getByLabel("Email address")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Email me a sign-in link" })).toHaveCount(0);
});

test("a partial v2 contract fails closed instead of enabling sign-in or customer processing", async ({ page }) => {
  const partial = statusV2({ createAccount: true, compileCustomerDocuments: true });
  delete (partial.availableActions as Partial<typeof partial.availableActions>).compileCustomerDocuments;
  await page.route("**/api/status/v2", route => route.fulfill({ json: partial }));
  await page.goto("/login");
  await expect(page.getByRole("button", { name: "Sign-in unavailable" })).toBeDisabled();
  await expect(page.getByText("Signing in creates your workspace.")).toHaveCount(0);
});

test("does not offer a broken sign-in when public auth readiness is false", async ({ page }) => {
  await page.route("**/api/status/v2", route => route.fulfill({
    json: statusV2({ signIn: false }),
  }));
  await page.goto("/login");
  await expect(page.getByRole("button", { name: "Sign-in unavailable" })).toBeDisabled();
  await expect(page.getByText("Sign-in is temporarily unavailable.")).toBeVisible();
});

/*
  M05 and M04, requested by the truth lane at integration (stage 2 C17) because e2e is not its
  file. Both are about what the SERVER sent, which is the half a visible-state assertion cannot
  see: by the time /api/status has been fetched and the component has re-rendered, a badge that
  was in the first paint is gone and every toBeVisible() check passes.
*/
test("never shows PRIVATE PILOT on a live deployment, not even for a frame", async ({ page }) => {
  await page.route("**/api/status/v2", (route) => route.fulfill({ json: statusV2() }));
  const html = await (await page.goto("/login"))!.text();
  expect(html, "the server payload must not carry the pilot badge").not.toContain("PRIVATE PILOT");
  await expect(page.locator("header .mode")).toHaveCount(0);
});

/*
  P2-10 (JOURNEY-MAP D-02, A2): a reader who reached sign-in with a plan is promised a checkout
  only where `purchasePlan` is open. The unit table (`lib/cta-truth.test.ts`) renders the notice
  itself; these three drive the page, which is where the status answer and its failure are read.
*/
const INTENT_URL = "/login?next=checkout&offer=personal";

test("a plan intent is not promised a checkout while no plan can be bought", async ({ page }) => {
  await page.route("**/api/status/v2", route => route.fulfill({ json: statusV2({ createAccount: true }) }));
  await page.goto(INTENT_URL);
  await expect(page.getByText("Personal is not sold online today.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Request Personal access" })).toHaveAttribute("href", "/contact?plan=Personal");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in to TAVONEL.");
  await expect(page.getByText("Checkout opens by itself", { exact: false })).toHaveCount(0);
});

/*
  Catalog v2 (WO-CAT-2 L1). /login's server page computes every offer's `planAvailability` -- the answer /pricing renders --
  and hands it to the client as data. Where `purchasePlan` is open, a plan the server computed as requested is told so, and
  the checkout sentence appears nowhere.
*/
test("a plan intent is not promised a checkout even where purchase is open", async ({ page }) => {
  await page.route("**/api/status/v2", route => route.fulfill({
    json: statusV2({ createAccount: true, compileCustomerDocuments: true, purchasePlan: true }),
  }));
  await page.goto(INTENT_URL);
  await expect(page.getByText("Personal is not sold online today.")).toBeVisible();
  await expect(page.getByText("is held for you.", { exact: false })).toHaveCount(0);
  await expect(page.getByText("Checkout opens by itself", { exact: false })).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in to TAVONEL.");
});

/*
  The purchasable case, through the test seam. Nothing is delivered yet, so this server computes no plan as purchasable,
  and no environment switch may open a sale. The seam is the browser's copy of the server's answer -- the same kind of
  seam as the `/api/status/v2` mock above: the document's serialized props for the sign-in client are rewritten from
  `request_access` to `purchasable` for Personal, and nothing else. The first paint does not depend on it (no intent
  and no status are read until after hydration), so the page hydrates cleanly and then reads the rewritten answer.
  A rewrite that finds nothing to replace fails the test rather than passing on the server's own answer.
*/
async function servePersonalAsPurchasable(page: Page) {
  await page.route("**/login?next=checkout&offer=personal", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    // The flight data is a JSON string inside a script, so its quotes may arrive escaped (\").
    const props = /(\\?"personal\\?":\\?")request_access(\\?")/g;
    const rewritten = body.replace(props, "$1purchasable$2");
    expect(rewritten, "the seam found the server's availability for Personal in the document").not.toBe(body);
    const headers = Object.fromEntries(Object.entries(response.headers()).filter(([name]) => !/^(content-length|content-encoding)$/i.test(name)));
    await route.fulfill({ status: response.status(), headers, body: rewritten });
  });
}

test("a plan the server computed as purchasable is promised its checkout, beside the request case", async ({ page }) => {
  await page.route("**/api/status/v2", route => route.fulfill({
    json: statusV2({ createAccount: true, compileCustomerDocuments: true, purchasePlan: true }),
  }));
  await servePersonalAsPurchasable(page);
  await page.goto(INTENT_URL);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("One step before checkout.");
  await expect(page.getByText("Personal is held for you.")).toBeVisible();
  // Conversion pass 2026-11-09: the notice carries the deal from the catalog, and names the step between sign-in and checkout.
  await expect(page.getByText("$29/month for 500 standard pages", { exact: false })).toBeVisible();
  await expect(page.getByText("Sign in and accept the processing terms, and checkout opens by itself.", { exact: false })).toBeVisible();
  await expect(page.getByText("not sold online today", { exact: false })).toHaveCount(0);

  // The same seam with purchase closed: the server's answer alone never makes the promise.
  await page.unroute("**/api/status/v2");
  await page.route("**/api/status/v2", route => route.fulfill({ json: statusV2({ createAccount: true }) }));
  await page.goto(INTENT_URL);
  await expect(page.getByText("Personal is not sold online today.")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in to TAVONEL.");
});

test("a plan intent fails closed when the deployment cannot be asked", async ({ page }) => {
  await page.route("**/api/status/v2", route => route.fulfill({ status: 503, body: "unavailable" }));
  await page.goto(INTENT_URL);
  // B-08: the page never read the sale state, so it states neither a promise nor a closure.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in to TAVONEL.");
  await expect(page.getByText("Sign-in is temporarily unavailable", { exact: false })).toBeVisible();
  await expect(page.getByText("Checkout opens by itself", { exact: false })).toHaveCount(0);
  await expect(page.getByText("not sold online today", { exact: false })).toHaveCount(0);
});

test("a retired plan's code in the address names no plan and offers the contact path", async ({ page }) => {
  // The 2026-09 plans are never sold again and their labels belong to their holders, not to a public page.
  await page.route("**/api/status/v2", route => route.fulfill({
    json: statusV2({ createAccount: true, compileCustomerDocuments: true, purchasePlan: true }),
  }));
  for (const code of ["observer_access", "studio_access"]) {
    await page.goto(`/login?next=checkout&offer=${code}`);
    await expect(page.getByText("That plan is not sold online.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Request access" })).toHaveAttribute("href", "/contact");
    await expect(page.getByText("2026-09 plan", { exact: false })).toHaveCount(0);
    await expect(page.getByText("Checkout opens by itself", { exact: false })).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in to TAVONEL.");
  }
});

/*
  D-12 (delegated decision 2026-11-09). No mock: the gate renders on the server from
  activationPolicy, so this asserts the shipped default rather than a fixture. With the switch on,
  /pricing states no closed customer-data gate row, and the old closed-gate sentence is nowhere on
  the page. Review PR201-R1 B3: the purchase aside states the staged-opening sentence, open or closed,
  so a reader learns how a workspace gets in before choosing a plan.
*/
test("/pricing states no closed customer-data gate once the switch is on, server-side", async ({ page }) => {
  expect(activationPolicy.customerData.enabled).toBe(true);
  const html = await (await page.goto("/pricing"))!.text();
  expect(html).not.toContain('data-purchase-gate="customerData"');
  await expect(page.locator('[data-purchase-gate="customerData"]')).toHaveCount(0);
  expect(html).not.toContain("Compiling your own sources is set up with us");
  await expect(page.locator(".paper-purchase-boundary")).toContainText(activationPolicy.customerData.reason);
  // ADR 0008 (intentionally new): the staged-opening sentence is gone with the canary.
  await expect(page.locator(".paper-purchase-boundary")).toContainText("Signing in creates your workspace, and uploading and compiling your own sources open for it once its owner accepts the processing terms.");
});

test("closed intake offers a working public evaluation and an Enterprise conversation", async ({ page }) => {
  await page.goto("/pricing");
  const schemaBlocks = await page.locator('script[type="application/ld+json"]').allTextContents();
  const pricingSchema = JSON.parse(schemaBlocks.find((block) => block.includes("FAQPage")) ?? "{}") as {
    "@graph"?: Array<{ "@type": string; mainEntity?: Array<{ name: string; acceptedAnswer: { text: string } }> }>;
  };
  const setupAnswer = pricingSchema["@graph"]?.find((entry) => entry["@type"] === "FAQPage")
    ?.mainEntity?.find((entry) => entry.name === "How much setup is required?")?.acceptedAnswer.text;
  expect(setupAnswer).toContain("Explore the public World");
  const exportAnswer = pricingSchema["@graph"]?.find((entry) => entry["@type"] === "FAQPage")
    ?.mainEntity?.find((entry) => entry.name === "Can I export?")?.acceptedAnswer.text;
  expect(exportAnswer).toContain("digest-bound public sample World");
  expect(exportAnswer).not.toContain("signed export of the public World");
  const evaluation = page.locator("article.plan").filter({ has: page.getByRole("heading", { name: "Evaluation" }) });
  await expect(evaluation).toContainText("No card or file upload required");
  await expect(evaluation).toContainText("Digest-bound sample World download");
  await expect(evaluation).not.toContainText("Signed export of the public World");
  await expect(evaluation).not.toContainText("Up to 3 files and 50 standard pages");
  await expect(evaluation.getByRole("link", { name: "Explore a Compiled World" })).toHaveAttribute("href", "/explore");
  await expect(evaluation.getByRole("link", { name: "Discuss your sources" })).toHaveAttribute("href", "/contact");

  const enterprise = page.locator("article.plan").filter({ has: page.getByRole("heading", { name: "Enterprise" }) });
  await expect(enterprise.getByRole("link", { name: "Scope an Enterprise pilot" })).toHaveAttribute("href", "/contact?plan=Enterprise");
  // Catalog v2: Team is told apart by what it delivers, and what is not sold yet stays folded under Plan limits.
  const team = page.locator("article.plan").filter({ has: page.getByRole("heading", { name: "Team", exact: true }) });
  // WO-REL-4: every plan reaches the review queue and version history, so Team's card no longer sells them as its own.
  await expect(team.getByText("Everything in Developer", { exact: true })).toBeVisible();
  await expect(team).not.toContainText("Review queue and version history");
  await expect(team).not.toContainText(/single-member|guided corpus onboarding/i);
  await expect(team.getByText("Per-member source permissions")).not.toBeVisible();
  await team.getByText("Plan limits").click();
  await expect(team.getByText("Per-member source permissions")).toBeVisible();
  // A retired plan's label is on no public card.
  await expect(page.getByRole("heading", { name: /2026-09 plan/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /^Buy / })).toHaveCount(0);
  const quote = page.locator("#enterprise-pricing");
  await expect(quote.getByRole("link", { name: "Scope an Enterprise pilot" })).toBeVisible();
  await expect(quote.getByRole("heading", { name: "What moves the quote" })).not.toBeVisible();
  await quote.getByText("How the quote is built").click();
  await expect(quote.getByRole("heading", { name: "What moves the quote" })).toBeVisible();
  await quote.getByRole("link", { name: "Scope an Enterprise pilot" }).click();
  await expect(page).toHaveURL(/\/contact\?plan=Enterprise$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});
