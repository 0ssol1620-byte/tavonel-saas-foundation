/**
 * V05 — what the product says when the network, the quota or the provider says no.
 *
 * `connection-sync-status.spec.ts` proved one screen this way already (connector sync, 503, lost
 * POST). This file takes the same `route.fulfill` / `route.abort` pattern to the four states the
 * audit named that nothing covered: an intake refusal over the ceiling, a compile whose start
 * request never lands, a quota refusal, and a compile that fails on the server after it started.
 *
 * The bar for every one of them is the same, and it is the audit's: the visitor sees a specific
 * sentence and a next action, never an indefinite spinner.
 *
 * On the fifth state the audit listed -- "/explore empty search result" -- the finding is that no
 * such state exists to test: the Explore stage deliberately offers three fixed questions instead
 * of a text field (`components/explore/ask-overlay.tsx:6-11`), so there is no query that can come
 * back empty. That is asserted below as the design it is, which makes adding a free-text box
 * without an empty state a failing test rather than a silent regression.
 */

import { test, expect } from "@playwright/test";
import {
  fixtureDocument,
  installFixtureSession,
  installWorkspaceRoutes,
  sseFrames,
} from "./fixtures/workspace-fixture";
import { INTAKE_APPROVAL_ROLLOUT_ENABLED } from "../lib/intake-approval-rollout";

const JOB_ID = `cjob-${"a".repeat(32)}`;

/** A PDF-named blob. Intake infers the type from the extension, so the bytes need not parse. */
const pdfFixture = (name = "audit-fixture.pdf") => ({
  name,
  mimeType: "application/pdf",
  buffer: Buffer.from("%PDF-1.7\n% audit fixture\n"),
});

type Page = import("@playwright/test").Page;

/**
 * Select the fixture and return the control that uploads it.
 *
 * With the approval lineage off (lib/intake-approval-rollout.ts) -- the production default -- that
 * is main dbe22b1e's single "Upload & compile", which uploads file by file through
 * /api/uploads/capability, and none of the source-review flow or its cost-approval wording renders
 * (review 2, FE-B2: those words are founder-only). With the lineage on, the source review opens; the
 * server's triage-disabled reply says whether the whole-set approval exists, and the panel falls back
 * to "Approve maximum & upload".
 */
async function openFallbackApproval(page: Page, approvalLineage: boolean) {
  if (!INTAKE_APPROVAL_ROLLOUT_ENABLED) {
    await page.goto("/workspace", { waitUntil: "domcontentloaded" });
    await expect(page.locator(".workspace-intake")).toHaveAttribute("data-inventory-state", "ready");
    await page.locator('input[type="file"][multiple]').first().setInputFiles(pdfFixture());
    const preflight = page.getByRole("region", { name: "Compile preflight" });
    await expect(preflight).toBeVisible();
    // The dead end this file found at integration (see below), on main's control.
    const upload = preflight.getByRole("button", { name: /Upload & compile/ });
    await expect(upload, "an uncounted set must still be uploadable -- the quote is information, not authorisation").toBeEnabled();
    return upload;
  }
  await page.route("**/api/v1/uploads/triage/stage", route => route.fulfill({
    status: 404,
    json: { code: "INTAKE_TRIAGE_DISABLED", intakeApproval: approvalLineage ? "enabled" : "disabled" },
  }));
  await page.goto("/workspace", { waitUntil: "domcontentloaded" });
  await expect(page.locator(".workspace-intake")).toHaveAttribute("data-inventory-state", "ready");
  await page.locator('input[type="file"][multiple]').first().setInputFiles(pdfFixture());

  const preflight = page.getByRole("region", { name: "Compile preflight" });
  await expect(preflight).toBeVisible();
  /*
    The dead end this file found at integration, kept as the regression test for it.

    This fixture is a PDF by name whose bytes carry no page tree, which is the same shape as a
    spreadsheet (counted after conversion) and as a PDF that does not parse. Once nothing is
    quoted from file size, that set has no estimate -- and the upload button was gated on the
    estimate existing, so the panel said "pages are counted while the documents are processed"
    above a control that could never be pressed. Enabled is the assertion; the refusal this file
    is about cannot even be reached without it.
  */
  const review = preflight.getByRole("button", { name: "Review sources before processing", exact: true });
  await expect(review, "an unknown-page set must still be reviewable").toBeEnabled();
  await review.click();
  const approve = preflight.getByRole("button", { name: "Approve maximum & upload", exact: true });
  await expect(approve, "an unknown-page set must still be explicitly approved at its full maximum").toBeEnabled();
  return approve;
}

/** Drive the intake to a refusal issued by `/api/uploads/capability` (approval lineage off). */
async function refuseIntake(page: Page, code: string, status = 400, extra: Record<string, unknown> = {}) {
  await installFixtureSession(page);
  await installWorkspaceRoutes(page);
  // The server enforces the byte and page ceilings, so the refusal is mocked at the boundary it
  // is issued from rather than by pushing a 5 MiB fixture through the browser.
  let capabilityCalls = 0;
  await page.route("**/api/uploads/capability", route => {
    capabilityCalls += 1;
    return route.fulfill({ status, json: { code, ...extra } });
  });
  // With the lineage off nothing may ask for a whole-set approval.
  let approvalCalls = 0;
  await page.route("**/api/uploads/approval**", route => {
    approvalCalls += 1;
    return route.fulfill({ status: 404, json: { code: "INTAKE_APPROVAL_DISABLED" } });
  });
  await (await openFallbackApproval(page, false)).click();
  return () => ({ capability: capabilityCalls, approval: approvalCalls });
}

/** Drive the intake to a refusal issued while approving the complete set (approval lineage on). */
async function refuseApproval(page: Page, code: string, status = 400, extra: Record<string, unknown> = {}) {
  await installFixtureSession(page);
  await installWorkspaceRoutes(page);
  // The server validates the full manifest and current quote before any capability or bytes move.
  let approvalCalls = 0;
  await page.route("**/api/uploads/approval", route => {
    approvalCalls += 1;
    return route.fulfill({ status, json: { code, ...extra } });
  });
  await (await openFallbackApproval(page, true)).click();
  return () => approvalCalls;
}

test("a refused intake ends in a sentence and a usable control, not a spinner", async ({ page }) => {
  const calls = await refuseIntake(page, "INTAKE_FILE_TOO_LARGE");
  const notice = page.locator("p.notice");
  await expect(notice).toContainText("0 of 1 files uploaded");
  // Honest about state: nothing was retried behind the visitor's back.
  await expect(notice).toContainText("nothing was retried automatically");
  expect(calls(), "the refusal was never requested").toEqual({ capability: 1, approval: 0 });
  // Not a spinner: the intake's own control is back, at every width. The header's Upload button
  // is not asserted here -- the topbar collapses below the desktop breakpoint and this check is
  // about the state the intake is left in, not about which chrome renders it.
  await expect(page.getByRole("button", { name: "Choose files", exact: true })).toBeEnabled();
  await expect(page.getByText("Uploading & compiling…")).toHaveCount(0);
});

test("production stages with main's single control and none of the cost-approval wording", async ({ page }) => {
  /*
    Review 2 (FE-B2). Merging deploys production with the approval lineage off; the source review,
    "Approve maximum & upload" and the customer-charge / operator-cost paragraphs are founder-only
    wording and must not reach it. main dbe22b1e's staged panel is what ships.
  */
  test.skip(INTAKE_APPROVAL_ROLLOUT_ENABLED, "asserts the switch-off posture");
  await installFixtureSession(page);
  await installWorkspaceRoutes(page);
  await openFallbackApproval(page, false);
  const preflight = page.getByRole("region", { name: "Compile preflight" });
  await expect(preflight.locator(".workspace-staged-summary")).toContainText("1 file staged. Nothing has been uploaded yet. Review the estimate, then upload and compile.");
  await expect(page.locator("p.notice")).toContainText("1 supported file ready for preflight. Nothing has been uploaded or processed yet.");
  await expect(preflight.getByRole("button", { name: "Review sources before processing" })).toHaveCount(0);
  await expect(preflight.getByRole("button", { name: /Approve maximum/ })).toHaveCount(0);
  for (const words of ["Customer page charge", "Operator infrastructure cost", "Full-scope legacy approval", "separate approvals"]) {
    await expect(page.locator("body")).not.toContainText(words);
  }
});

test("a refused intake says why", async ({ page }) => {
  /*
    Fixed at integration (stage 2 C7): the batch summary carries the per-file reasons, deduped,
    so the sentence that survives says why and not only how many.
  */
  await refuseIntake(page, "INTAKE_FILE_TOO_LARGE");
  await expect(page.locator("p.notice")).toContainText("INTAKE_FILE_TOO_LARGE", { timeout: 10_000 });
});

test("a processing-ceiling refusal names the limit and the next step", async ({ page }) => {
  const limit = "TAVONEL processes sources up to 50 MB and 80 pages.";
  const calls = await refuseIntake(page, "SOURCE_EXCEEDS_PROCESSING_CEILING", 413, { maxBytes: 52_428_800, maxPages: 80, limit });
  const notice = page.locator("p.notice");
  await expect(notice).toContainText("0 of 1 files uploaded", { timeout: 10_000 });
  /*
    WO-CEILING: this refusal used to reach the notice as a bare "(Reference
    SOURCE_EXCEEDS_PROCESSING_CEILING.)". It now carries the ceiling's own numbers and the next step,
    and the rule that holds for every mapped refusal sentence applies here too: the sentence never
    repeats its own code, while the route's own limit sentence is still shown beside it.
  */
  await expect(notice).toContainText("Split it into shorter files first");
  await expect(notice).not.toContainText("SOURCE_EXCEEDS_PROCESSING_CEILING");
  await expect(notice).toContainText(limit);
  expect(calls()).toEqual({ capability: 1, approval: 0 });
  await expect(page.getByRole("button", { name: "Choose files", exact: true })).toBeEnabled();
  // REVIEW-R1 B-1: the empty workspace's first intake control keeps a readable label under the pointer. Its hover
  // painted #fff behind a --ground label, and --ground is the white sheet in the light workspace.
  const choose = page.getByRole("button", { name: "Choose files", exact: true });
  await choose.hover();
  const contrast = await choose.evaluate((element) => {
    const style = getComputedStyle(element);
    const luminance = (value: string) => {
      const [r, g, b] = (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number).map((channel) => {
        const c = channel / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const [hi, lo] = [luminance(style.color), luminance(style.backgroundColor)].sort((a, b) => b - a);
    return (hi + 0.05) / (lo + 0.05);
  });
  expect(contrast, "the hovered label meets 4.5:1 against its own fill").toBeGreaterThanOrEqual(4.5);
});

test("a refused whole-set approval ends in a sentence and a usable control, not a spinner", async ({ page }) => {
  test.skip(!INTAKE_APPROVAL_ROLLOUT_ENABLED, "whole-set approval UI ships only with INTAKE_APPROVAL_ROLLOUT_ENABLED (off in production)");
  const calls = await refuseApproval(page, "INTAKE_PRICE_STALE", 409);
  const notice = page.locator("p.notice");
  await expect(notice).toContainText("Pricing changed since this estimate");
  await expect(notice).toContainText("Nothing was uploaded");
  expect(calls(), "the approval refusal was never requested").toBe(1);
  await expect(page.getByRole("button", { name: "Choose files", exact: true })).toBeEnabled();
  await expect(page.getByText("Uploading & compiling…")).toHaveCount(0);
});

test("a processing-ceiling refusal keeps the complete set out and leaves a retry", async ({ page }) => {
  test.skip(!INTAKE_APPROVAL_ROLLOUT_ENABLED, "whole-set approval UI ships only with INTAKE_APPROVAL_ROLLOUT_ENABLED (off in production)");
  /*
    The approval endpoint uses SOURCE_EXCEEDS_PROCESSING_CEILING (413) when a selected file is
    above the processor's supported byte/page ceiling. Keep this distinct from stale pricing.
  */
  const limit = "TAVONEL processes sources up to 50 MB and 80 pages.";
  const calls = await refuseApproval(page, "SOURCE_EXCEEDS_PROCESSING_CEILING", 413, { index: 0, maxBytes: 52_428_800, maxPages: 80, limit });
  const notice = page.locator("p.notice");
  await expect(notice).toContainText("This approval request for the complete set was rejected.", { timeout: 10_000 });
  await expect(notice).toContainText("Nothing was uploaded.");
  await expect(notice).toContainText("Review the reason and retry the complete set.");
  await expect(notice).toContainText("SOURCE_EXCEEDS_PROCESSING_CEILING");
  await expect(notice).toContainText(limit);
  expect(calls(), "the ceiling refusal was never returned by approval").toBe(1);
  await expect(page.getByRole("button", { name: "Choose files", exact: true })).toBeEnabled();
});

test("native fetch sends capability and reads approval state after a lost capability reply", async ({ page }) => {
  test.skip(!INTAKE_APPROVAL_ROLLOUT_ENABLED, "whole-set approval UI ships only with INTAKE_APPROVAL_ROLLOUT_ENABLED (off in production)");
  await installFixtureSession(page);
  await installWorkspaceRoutes(page);

  type IntakeBody = {
    attemptKey: string;
    clientManifestDigest: string;
    pricingFingerprint: string;
    files: Array<{ fileKey: string; contentSha256: string; byteLength: number; mimeType: string }>;
  };
  let intakeBody: IntakeBody | null = null;
  let approvalPosts = 0;
  let approvalReads = 0;
  let reservationCommitted = false;
  const statusAttemptKeys: string[] = [];
  const idempotencyKeys: string[] = [];
  let confirmCalls = 0;
  let compilePosts = 0;

  const approval = (reserved: boolean) => {
    const body = intakeBody!;
    const file = body.files[0]!;
    const reservationExpiresAt = reserved ? new Date(Date.now() + 60_000).toISOString() : null;
    return {
      approvalId: "11111111-1111-4111-8111-111111111111",
      attemptKey: body.attemptKey,
      clientManifestDigest: body.clientManifestDigest,
      scopeDigest: `sha256:${"b".repeat(64)}`,
      pricingFingerprint: body.pricingFingerprint,
      state: "approved",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      expired: false,
      fileCount: 1,
      aggregateMaximumPages: 80,
      aggregateReservedCredits: 320,
      aggregateMaximumCredits: 480,
      compilable: false,
      idempotentReplay: false,
      files: [{
        fileKey: file.fileKey,
        documentId: "22222222-2222-4222-8222-222222222222",
        fileState: reserved ? "reserved" : "approved",
        contentSha256: file.contentSha256,
        byteLength: file.byteLength,
        mimeType: file.mimeType,
        pageBasis: "unknown",
        approvedMaxPages: 80,
        approvedReservedCredits: 320,
        approvedMaximumCredits: 480,
        reservationId: reserved ? "33333333-3333-4333-8333-333333333333" : null,
        reservationState: reserved ? "reserved" : null,
        reservationExpiresAt,
      }],
    };
  };

  await page.route("**/api/uploads/approval**", async route => {
    const request = route.request();
    if (request.method() === "POST") {
      approvalPosts += 1;
      intakeBody = request.postDataJSON() as IntakeBody;
      return route.fulfill({ status: 200, json: { code: "INTAKE_APPROVAL_CREATED", approval: approval(false) } });
    }
    if (request.method() === "GET" && intakeBody) {
      approvalReads += 1;
      const attempt = new URL(request.url()).searchParams.get("attemptKey");
      statusAttemptKeys.push(attempt ?? "");
      return route.fulfill({ status: 200, json: { code: "OK", approval: approval(reservationCommitted) } });
    }
    return route.fulfill({ status: 400, json: { code: "UNEXPECTED_APPROVAL_REQUEST" } });
  });
  await page.route("**/api/uploads/capability", async route => {
    idempotencyKeys.push(route.request().headers()["x-tavonel-source-idempotency-key"] ?? "");
    // Model a committed reservation whose capability reply was lost in transit.
    reservationCommitted = true;
    await route.abort("failed");
  });
  await page.route("**/api/uploads/confirm", route => {
    confirmCalls += 1;
    return route.fulfill({ status: 500, json: { code: "UNEXPECTED_CONFIRM" } });
  });
  await page.route("**/api/compile-jobs", route => {
    if (route.request().method() === "POST") {
      compilePosts += 1;
      return route.fulfill({ status: 500, json: { code: "UNEXPECTED_COMPILE" } });
    }
    return route.fallback();
  });

  await (await openFallbackApproval(page, true)).click();

  await expect(page.locator("p.notice")).toContainText("Intake outcome is uncertain. Reselect the exact same files to recover status.", { timeout: 15_000 });
  expect(approvalPosts).toBe(1);
  expect(idempotencyKeys.length).toBeGreaterThan(0);
  expect(idempotencyKeys.every(Boolean)).toBe(true);
  expect(new Set(idempotencyKeys).size).toBe(1);
  expect(approvalReads).toBe(1);
  expect(statusAttemptKeys).toEqual([intakeBody!.attemptKey]);
  expect(confirmCalls).toBe(0);
  expect(compilePosts).toBe(0);
});

test.describe("a compile that cannot start", () => {
  test.beforeEach(async ({ page }) => {
    await installFixtureSession(page);
    await installWorkspaceRoutes(page, { documents: [fixtureDocument()] });
  });

  async function selectAndCompile(page: import("@playwright/test").Page) {
    await page.goto("/workspace/sources", { waitUntil: "domcontentloaded" });
    // The board names each tick box after the source it ticks: "Include <filename> in the next
    // candidate". The fixed string this used matches none of them.
    await page.getByRole("checkbox", { name: /^Include .+ in the next candidate$/ }).first().check();
    await page.getByRole("button", { name: "Compile selected documents" }).click();
  }

  test("says so when the quota refuses it, and offers the way out", async ({ page }) => {
    await page.route("**/api/compile-jobs", route => route.request().method() === "POST"
      ? route.fulfill({ status: 402, json: { code: "TRIAL_WORLD_LIMIT_REACHED" } })
      : route.fulfill({ json: { code: "OK", jobs: [] } }));

    await selectAndCompile(page);
    const notice = page.locator("p.notice");
    // FUNNEL-SIGNED-IN #1: the code became a sentence, and the way out is a link to the plans beside it.
    await expect(notice).toContainText("Your free evaluation has already used its one World.");
    await expect(notice).not.toContainText("TRIAL_WORLD_LIMIT_REACHED");
    await expect(notice).toContainText("could not be started");
    await expect(notice.getByRole("link", { name: "See plans" })).toHaveAttribute("href", "/pricing");
    await expect(page.getByRole("button", { name: "Compile selected documents" })).toBeEnabled();
  });

  test("says so when the request never lands", async ({ page }) => {
    /*
      Fixed at integration (stage 2 C8): the POST and the reply that follows it are both caught,
      and the notice says a run may already have started and to refresh -- it does not claim
      nothing happened, because from the browser this is indistinguishable from a lost reply.
    */
    await page.route("**/api/compile-jobs", route => route.request().method() === "POST"
      ? route.abort("failed")
      : route.fulfill({ json: { code: "OK", jobs: [] } }));

    await selectAndCompile(page);
    await expect(page.locator("p.notice")).toContainText(/compile|network|not start/i, { timeout: 10_000 });
  });
});

test("a compile that fails on the server names the failure and where to look", async ({ page }) => {
  await installFixtureSession(page);
  await installWorkspaceRoutes(page, { documents: [fixtureDocument()] });
  // The job the URL carries is followed on load; the stream answers with a run that died on the
  // server side rather than in this browser. Operational failure, named as itself.
  await page.route(`**/api/compile-jobs/${JOB_ID}/events**`, route => route.fulfill({
    status: 200,
    contentType: "text/event-stream",
    headers: { "cache-control": "no-store" },
    body: sseFrames([
      { sequence: 1, eventType: "progressed", state: "running", documentsTotal: 1, documentsReady: 0, errorCode: null },
      { sequence: 2, eventType: "state_changed", state: "failed", documentsTotal: 1, documentsReady: 0, errorCode: "COMPILE_CORE_UNAVAILABLE" },
    ]),
  }));

  await page.goto(`/workspace?job=${JOB_ID}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "The last compile stopped." })).toBeVisible();
  // The state hero itself, by the id its own heading carries -- an ancestor `section` filter also
  // catches the attention queue, which offers the same action for the same reason.
  const hero = page.locator('section[aria-labelledby="workspace-state-title"]');
  await expect(hero).toContainText("COMPILE_CORE_UNAVAILABLE");
  // A next action, not a dead end -- and an enabled one. Scoped to the hero: the attention queue
  // offers the same action, which is the point, but this assertion is about the hero's own.
  await expect(hero.getByRole("button", { name: "Open activity" })).toBeEnabled();
});

test("the prepared-question filter has an honest empty state and a usable reset", async ({ page }) => {
  // Release 2: the consent card appears 8 s after mount and could cover a target mid-test; this spec is
  // not about consent, so it starts with a stored refusal.
  await page.addInitScript(() => localStorage.setItem("tavonel.analytics-consent.v1", JSON.stringify({ allowed: false, expires: Date.now() + 86_400_000 })));
  await page.goto("/explore");
  await expect(page.getByText("Typing your own question is not available", { exact: false })).toBeVisible();
  await page.getByLabel("Find a sample question").fill("a question outside this prepared sample");
  await expect(page.getByText("No sample question matches.", { exact: false })).toBeVisible();
  const questions = page.getByRole("group", { name: "Sample questions" }).locator("button[aria-pressed]");
  await expect(questions).toHaveCount(0);
  await page.getByRole("button", { name: "Show all questions" }).click();
  await expect(page.getByLabel("Find a sample question")).toHaveValue("");
  expect(await questions.count()).toBeGreaterThan(0);
  // Every offered answer retains a route to evidence; filtering cannot invent an AI answer.
  for (let index = 0; index < await questions.count(); index += 1) {
    await questions.nth(index).click();
    await expect(page.getByLabel("Selected sample answer")).not.toBeEmpty();
    await expect(page.getByLabel("Selected sample answer").getByRole("link")).toHaveCount(1);
  }
});
