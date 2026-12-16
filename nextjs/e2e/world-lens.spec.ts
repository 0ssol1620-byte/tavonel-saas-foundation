const playwrightPackage =
  process.env.PLAYWRIGHT_TEST_PACKAGE ?? "@playwright/test";
const playwrightModule = await import(playwrightPackage);
const { expect, test } =
  "test" in playwrightModule ? playwrightModule : playwrightModule.default;

import type { Page } from "@playwright/test";
import { installFixtureSession, installWorkspaceRoutes } from "./fixtures/workspace-fixture";
import {
  LENS_COLLECTION_ID,
  LENS_CURRENT_MANIFEST,
  LENS_PAST_MANIFEST,
  lensObjectId,
  lensObjectLabel,
  worldLensModel,
  type WorldLensModelOptions,
} from "./fixtures/world-lens-model";

/*
  The workspace World lens (/workspace/world) at every width, from the keyboard, with the URL
  carrying its state. Everything is served from the labelled synthetic model in
  fixtures/world-lens-model.ts through a fixture session: no provider account, no customer World.
*/

const WORLD_URL = `/workspace/world?collection=${LENS_COLLECTION_ID}`;
// ADR A7 extras: run inside the 1440 project because a width project per phone would repeat every other spec.
const EXTRA_WIDTHS = [320, 412, 430] as const;

type Served = { current: WorldLensModelOptions; past?: WorldLensModelOptions; pastStatus?: number };

/* The routes a loaded World needs, on top of the shared workspace routes. */
async function serveWorld(page: Page, served: Served) {
  await installFixtureSession(page);
  await installWorkspaceRoutes(page);
  await page.route("**/api/v1/reviews**", route => route.fulfill({ json: { code: "OK", decisions: [] } }));
  await page.route("**/api/documents/*/source?**", route => route.fulfill({ status: 404, json: { code: "NOT_FOUND" } }));
  await page.route(`**/api/collections/${LENS_COLLECTION_ID}{,?*}`, route => {
    const manifest = new URL(route.request().url()).searchParams.get("manifest") ?? LENS_CURRENT_MANIFEST;
    return route.fulfill({
      json: {
        candidatePromotion: false,
        artifactKey: `immutable/lens-fixture/collections/${LENS_COLLECTION_ID}/${manifest.replace("sha256:", "")}/candidate-world.json`,
        artifact: {
          schemaVersion: "tavonel.collection_candidate.v1",
          collectionId: LENS_COLLECTION_ID,
          manifestDigest: manifest,
          lifecycle: "candidate",
          candidatePromotion: false,
          reviewReasons: [],
          sourceDocuments: [{ documentId: "doc-c0" }],
          coreExecution: { status: "completed", runtime: "tavonel-python-core-v2", worldStateId: "world-lens-fixture", receipt: { requestId: "request-lens", outputSha256: `sha256:${"d".repeat(64)}`, candidatePromotion: false } },
          directoryPlan: [],
          validation: { status: "passed", counts: { documents: 1, topics: 1, entities: 0, claims: 0, evidence: 1, relations: 1, packageFiles: 0 } },
          package: { roots: {}, files: ["ontology/knowledge.jsonld", "ontology/knowledge.ttl", "graph/nodes.csv", "graph/relationships.csv"].map(path => ({ path })) },
        },
      },
    });
  });
  await page.route(`**/api/collections/${LENS_COLLECTION_ID}/world`, route => route.fulfill({
    json: {
      code: "OK",
      activeWorld: { collectionId: LENS_COLLECTION_ID, manifestDigest: LENS_CURRENT_MANIFEST, revision: 2, updatedAt: "2026-11-16T12:00:00Z", worldStateId: "world-lens-fixture", candidateObjectKey: `immutable/lens-fixture/${"a".repeat(64)}/candidate-world.json`, coreOutputSha256: `sha256:${"c".repeat(64)}` },
      versions: [
        { manifest_digest: LENS_CURRENT_MANIFEST, world_state_id: "world-lens-fixture", lifecycle_status: "active", first_promoted_at: "2026-11-16T12:00:00Z", last_activated_at: "2026-11-16T12:00:00Z", activation_count: 1 },
        { manifest_digest: LENS_PAST_MANIFEST, world_state_id: "world-lens-past", lifecycle_status: "superseded", first_promoted_at: "2026-11-15T12:00:00Z", last_activated_at: "2026-11-15T12:00:00Z", activation_count: 1 },
      ],
    },
  }));
  await page.route(`**/api/v1/world/${LENS_COLLECTION_ID}?manifest=**`, route => {
    const manifest = new URL(route.request().url()).searchParams.get("manifest");
    if (manifest === LENS_PAST_MANIFEST) {
      if (served.pastStatus) return route.fulfill({ status: served.pastStatus, json: { code: "WORLD_UNAVAILABLE" } });
      return route.fulfill({ json: { model: { ...worldLensModel({ ...(served.past ?? served.current), manifest, status: "candidate" }), world: { id: LENS_COLLECTION_ID, manifestDigest: manifest, status: "candidate", revision: { state: "read", value: 1 } } } } });
    }
    return route.fulfill({ json: { model: worldLensModel({ ...served.current, manifest: manifest ?? LENS_CURRENT_MANIFEST }) } });
  });
}

const SMALL: WorldLensModelOptions = { clusters: 3, perCluster: 6 };

async function bodyOverflow(page: Page) {
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
}

/* The listing reading is reachable at every width; the picture is wide-only by default. */
async function openTable(page: Page) {
  const table = page.getByRole("table", { name: /Compiled objects and the relations/ });
  // At narrow or reduced-motion settings the view flips to the table after mount, so retry instead of reading count() once.
  await expect(async () => {
    if (await table.count() === 0) await page.getByRole("button", { name: "Table", exact: true }).click({ timeout: 1_000 });
    await expect(table).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  return table;
}

async function openGraphLens(page: Page) {
  await page.getByRole("tab", { name: "Graph", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search" })).toBeVisible();
}

/*
  Move to another workspace surface the way a person does: by the rail row's exact label. Only
  Home, Knowledge and Use with AI sit on the rail itself; Review, Knowledge graph and the rest are
  inside the closed "More" disclosure, so open it when the row is not already showing. An exact
  label that matches nothing fails here instead of a pattern quietly matching the wrong row.
*/
async function goToSurface(page: Page, label: string) {
  const nav = page.getByRole("complementary", { name: "Workspace navigation" });
  const row = nav.getByRole("button", { name: label, exact: true });
  if (!(await row.isVisible())) await nav.locator('summary[aria-label="More workspace tools"]').click();
  await row.click();
}

/*
  An absence is only evidence once the thing that would contain it has finished loading. On the
  Versions lens of the older version the comparison reads the other manifest first ("Reading the
  other version…"), and while it does no rollback button is drawn whatever the guard says. Wait for
  the settled, non-identical comparison (the rollback offer needs both) before asserting it is absent.
*/
async function expectPastComparisonSettled(page: Page) {
  const pair = `${LENS_CURRENT_MANIFEST.slice(7, 19)} → ${LENS_PAST_MANIFEST.slice(7, 19)}`;
  await expect(page.getByText(new RegExp(`^${pair} · [0-9]+ changes?$`))).toBeVisible();
}

/* The lens at this viewport: fits, shows a graph or its table, and the inspector is a Tab away. */
async function expectLensUsable(page: Page) {
  await page.goto(WORLD_URL);
  await openGraphLens(page);
  const picture = page.getByRole("group", { name: /Compiled world graph/ });
  const table = page.getByRole("table", { name: /Compiled objects and the relations/ });
  await expect(picture.or(table)).toBeVisible();
  expect(await bodyOverflow(page)).toBeLessThanOrEqual(0);

  await (await openTable(page)).getByRole("button", { name: lensObjectLabel(0, 0), exact: true }).click();
  const inspector = page.getByRole("complementary", { name: "World selection inspector" });
  await expect(inspector).toContainText("Selected object");
  let reached = false;
  for (let presses = 0; presses < 400 && !reached; presses += 1) {
    await page.keyboard.press("Tab");
    reached = await inspector.evaluate(element => element.contains(document.activeElement));
  }
  expect(reached, "Tab reaches the inspector").toBe(true);
  expect(await bodyOverflow(page)).toBeLessThanOrEqual(0);
}

test.describe("World lens", () => {
  // Tab through a listing of every object, and 3,000 rows, outlast the 30 s default on a shared machine.
  test.describe.configure({ timeout: 120_000 });
  test("fits the viewport, shows the graph or its table, and the inspector is reachable with Tab", async ({ page }, testInfo) => {
    const pageErrors: string[] = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    await serveWorld(page, { current: SMALL });
    await expectLensUsable(page);

    // The extra phone widths run once, inside the 1440 project.
    if (testInfo.project.name === "1440") {
      for (const width of EXTRA_WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await expectLensUsable(page);
      }
    }
    expect(pageErrors).toEqual([]);
  });

  test("the ontology question card says recording is off and stays inert when the route answers 404", async ({ page }) => {
    await serveWorld(page, { current: SMALL });
    await page.goto(WORLD_URL);
    await page.getByRole("tab", { name: "Ontology", exact: true }).click();
    const card = page.getByTestId("ontology-question-card");
    await expect(card).toBeVisible();
    // W36-11: the card reads /api/v1/ontology/questions, which is 404 while its flag is off -- the state a
    // install without TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED is in. It says so instead of asking.
    await expect(card).toContainText("Code");
    await expect(card.getByTestId("ontology-question-off")).toContainText("Question recording is not switched on");
    await expect(card.getByRole("button", { name: "Accept" })).toBeDisabled();
    await expect(card.getByRole("button", { name: "Defer" })).toBeDisabled();
    expect(await bodyOverflow(page)).toBeLessThanOrEqual(0);
  });

  test("an open question is listed and the person's answer is posted with their session", async ({ page }) => {
    await serveWorld(page, { current: SMALL });
    const questionId = "9b9b9b9b-9b9b-4b9b-8b9b-9b9b9b9b9b9b";
    const posted: Array<{ path: string; body: Record<string, unknown> }> = [];
    await page.route("**/api/v1/ontology/questions**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST") {
        posted.push({ path, body: (request.postDataJSON() ?? {}) as Record<string, unknown> });
        return path.endsWith("/answers")
          ? route.fulfill({ status: 201, json: { ok: true, id: "aaaa", question_id: questionId, state: "unknown", recorded_at: "2026-12-09T09:05:00.000Z", defer_until: null } })
          : route.fulfill({ status: 201, json: { ok: true, id: questionId, state: "open", asked_by: "person", asked_at: "2026-12-09T09:04:00.000Z" } });
      }
      return route.fulfill({ json: { ok: true, questions: [{
        id: questionId, collection_id: LENS_COLLECTION_ID, basis_digest: LENS_CURRENT_MANIFEST,
        question: "Is a Supplier the same class as a Vendor?", asked_by: "agent",
        asked_at: "2026-12-09T09:04:00.000Z", evidence_ids: [], state: "open",
      }] } });
    });
    await page.goto(WORLD_URL);
    await page.getByRole("tab", { name: "Ontology", exact: true }).click();
    const card = page.getByTestId("ontology-question-card");
    await expect(card.getByTestId("ontology-question-row")).toHaveCount(1);
    await expect(card).toContainText("Is a Supplier the same class as a Vendor?");
    await expect(card).toContainText("Asked by your AI");

    await card.getByRole("button", { name: "Unknown", exact: true }).click();
    await expect.poll(() => posted.length).toBe(1);
    expect(posted[0]!.path).toBe(`/api/v1/ontology/questions/${questionId}/answers`);
    expect(posted[0]!.body).toEqual({ state: "unknown" });
    await expect(card.getByText("Answer recorded.")).toBeVisible();

    // And the person's own question goes to the collection and basis the World is showing.
    await card.getByLabel("Ask about this World's ontology").fill("Should a Vendor be a subclass of Organization?");
    await card.getByRole("button", { name: "Ask", exact: true }).click();
    await expect.poll(() => posted.length).toBe(2);
    expect(posted[1]!.path).toBe("/api/v1/ontology/questions");
    expect(posted[1]!.body).toEqual({ collectionId: LENS_COLLECTION_ID, basisDigest: LENS_CURRENT_MANIFEST, question: "Should a Vendor be a subclass of Organization?" });
  });

  test("a reload keeps the lens and the selected object", async ({ page }) => {
    await serveWorld(page, { current: SMALL });
    await page.goto(WORLD_URL);
    await openGraphLens(page);
    await (await openTable(page)).getByRole("button", { name: lensObjectLabel(1, 0), exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`lens=graph.*object=${lensObjectId(1, 0)}|object=${lensObjectId(1, 0)}.*lens=graph`));

    await page.reload();
    await expect(page.getByRole("tab", { name: "Graph", exact: true })).toHaveAttribute("aria-selected", "true");
    const inspector = page.getByRole("complementary", { name: "World selection inspector" });
    await expect(inspector).toContainText("Selected object");
    await expect(inspector).toContainText(lensObjectLabel(1, 0));

    // Back: leave for another surface (pushState), come back, and the remounted lens reads its URL again.
    await goToSurface(page, "Review");
    await expect(page).toHaveURL(/\/workspace\/review/);
    await page.goBack();
    await expect(page).toHaveURL(/\/workspace\/world/);
    await expect(page.getByRole("tab", { name: "Graph", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("complementary", { name: "World selection inspector" })).toContainText(lensObjectLabel(1, 0));
  });

  test("an older version is read-only and says so, and an evidence pin it lacks is named as missing", async ({ page }) => {
    // The past version carries no evidence at all; the current one pins ev-c0.
    await serveWorld(page, { current: SMALL, past: { ...SMALL, evidenceClusters: 0 } });
    await page.goto(WORLD_URL);
    await page.getByLabel("View as of").selectOption(LENS_PAST_MANIFEST);
    await expect(page.getByRole("status").filter({ hasText: "Viewing version 1 · not the current World" })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`asof=${encodeURIComponent(LENS_PAST_MANIFEST)}`));
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await expectPastComparisonSettled(page);
    await expect(page.getByRole("button", { name: "Roll back to this version" })).toHaveCount(0);

    await page.goto(`${WORLD_URL}&lens=evidence&evidence=ev-c0&asof=${encodeURIComponent(LENS_PAST_MANIFEST)}`);
    const inspector = page.getByRole("complementary", { name: "World selection inspector" });
    await expect(inspector).toContainText("Evidence not in this revision");
  });

  test("an older version never offers the rollback of the current World, even when a reason is on file", async ({ page }) => {
    await serveWorld(page, { current: SMALL, past: { ...SMALL, evidenceClusters: 0 } });
    // The reason box lives on Review; page state survives the client-side move to World.
    await page.goto(`/workspace/review?collection=${LENS_COLLECTION_ID}`);
    await page.getByLabel("Rollback reason").fill("Reviewed the diff and the older version is correct.");
    await goToSurface(page, "Knowledge graph");
    await expect(page).toHaveURL(/\/workspace\/world/);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    const rollback = page.getByRole("button", { name: "Roll back to this version" });
    // Positive control: with a reason on file the current version's lens does offer it.
    await expect(rollback).toBeVisible();

    await page.getByLabel("View as of").selectOption(LENS_PAST_MANIFEST);
    await expect(page.getByRole("status").filter({ hasText: "Viewing version 1 · not the current World" })).toBeVisible();
    await expectPastComparisonSettled(page);
    await expect(rollback).toHaveCount(0);
  });

  test("a version that cannot be read leaves the current World on screen with an error and no asof", async ({ page }) => {
    await serveWorld(page, { current: SMALL, pastStatus: 503 });
    await page.goto(WORLD_URL);
    await page.getByLabel("View as of").selectOption(LENS_PAST_MANIFEST);
    await expect(page.getByText("That version could not be read. The current World is shown.")).toBeVisible();
    await expect(page.getByText("not the current World")).toHaveCount(0);
    await expect(page.getByLabel("View as of")).toHaveValue(LENS_CURRENT_MANIFEST);
    await expect.poll(() => new URL(page.url()).searchParams.has("asof")).toBe(false);
  });

  test("3,000 objects collapse clusters, Enter on an aggregate expands it, and the table lists every row", async ({ page }) => {
    await serveWorld(page, { current: { clusters: 100, perCluster: 30 } });
    await page.goto(WORLD_URL);
    await openGraphLens(page);
    // The picture is the reduced-motion and phone default's other half: ask for it.
    // The table is the first reading on a phone or for reduced motion, but only after mount; click waits for its Graph button.
    if (await page.evaluate(() => matchMedia("(max-width: 820px), (prefers-reduced-motion: reduce)").matches)) await page.getByRole("button", { name: "Graph", exact: true }).click();
    const summary = page.getByText(/clusters collapsed/);
    await expect(summary).toBeVisible();
    const collapsed = async () => Number(/(\d+) clusters collapsed/.exec(await summary.innerText())![1]);
    const before = await collapsed();
    expect(before).toBeGreaterThan(0);

    const aggregate = page.locator("[data-cluster-id]").first();
    await aggregate.focus();
    await page.keyboard.press("Enter");
    await expect.poll(collapsed).toBeLessThan(before);

    await page.getByRole("button", { name: "Table", exact: true }).click();
    await expect(page.getByRole("table", { name: /Compiled objects and the relations/ }).locator("tbody tr")).toHaveCount(3000);
  });
});
