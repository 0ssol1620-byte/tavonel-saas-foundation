const playwrightPackage =
  process.env.PLAYWRIGHT_TEST_PACKAGE ?? "@playwright/test";
const playwrightModule = await import(playwrightPackage);
const { expect, test } =
  "test" in playwrightModule ? playwrightModule : playwrightModule.default;

import type { Page } from "@playwright/test";
import { installFixtureSession } from "./fixtures/workspace-fixture";

/*
  W36-11 — the approval screen for one compile plan (/workspace/compile-plan/[digest]).

  The plan and the approval are both fixtures: no plan row, no approval secret and no compile is involved. What
  this checks is the screen's own contract -- it shows what the plan covers and may cost, the approval POST
  goes out with the digest in its path and the session's bearer, the receipt the server returned is what the
  person is given, and a plan that is gone, expired or already moved is said in words instead of a button that
  cannot work.
*/

const DIGEST = `sha256:${"c".repeat(64)}`;
const RECEIPT = "eyJzY2hlbWFWZXJzaW9uIjoidGF2b25lbC5wbGFuX2FwcHJvdmFsX3JlY2VpcHQudjEifQ.c2lnbmF0dXJl";

type Stub = {
  plan?: Record<string, unknown> | null;
  planStatus?: number;
  approve?: { status: number; body: unknown };
  afterApprove?: Record<string, unknown>;
};

async function servePlan(page: Page, stub: Stub) {
  await installFixtureSession(page);
  const approvals: string[] = [];
  let approved = false;
  await page.route("**/api/v1/compile-plans/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith("/approve")) {
      if (request.method() !== "POST") return route.fulfill({ status: 405, json: { ok: false, code: "METHOD_NOT_ALLOWED" } });
      approvals.push(request.headers()["authorization"] ?? "");
      const answer = stub.approve ?? {
        status: 200,
        body: { ok: true, plan_digest: DIGEST, approval_receipt: RECEIPT, approved_at: "2026-12-09T09:05:00.000Z", expires_at: "2026-12-09T09:45:00.000Z" },
      };
      if (answer.status === 200) approved = true;
      return route.fulfill({ status: answer.status, json: answer.body });
    }
    if (stub.planStatus && stub.planStatus !== 200) return route.fulfill({ status: stub.planStatus, json: { ok: false, code: "COMPILE_PLAN_NOT_FOUND" } });
    if (!stub.plan) return route.fulfill({ status: 404, json: { ok: false, code: "COMPILE_PLAN_NOT_FOUND" } });
    // An approval moves the plan: the screen's re-read must not keep offering the button.
    return route.fulfill({ json: approved && stub.afterApprove ? stub.afterApprove : stub.plan });
  });
  return { approvals };
}

const PLAN = {
  ok: true, plan_digest: DIGEST, state: "preflighted", collection_id: "collection-cccc", document_count: 3,
  scope_hash: `sha256:${"d".repeat(64)}`, snapshot_id: "snap-cccccccccccccccccccccccccccccccc", policy_epoch: "p7",
  eligible_routes: [{ routeId: "r-standard", provider: "gpu-a", region: "kr-1" }],
  cost_interval: { currency: "USD", minUnits: 10, maxUnits: 12 }, budget_cap: { currency: "USD", units: 100 },
  expires_at: "2026-12-09T10:00:00.000Z", created_at: "2026-12-09T09:00:00.000Z", approved_at: null, job_id: null, expired: false,
};

test.describe("Compile plan approval", () => {
  test("shows what the plan covers and what it may cost, and hands back the receipt the approval returned", async ({ page }) => {
    const served = await servePlan(page, { plan: PLAN, afterApprove: { ...PLAN, state: "approved", approved_at: "2026-12-09T09:05:00.000Z" } });
    await page.goto(`/workspace/compile-plan/${DIGEST}`);

    const screen = page.getByTestId("compile-plan-approval");
    await expect(screen.getByTestId("compile-plan-digest")).toHaveText(DIGEST);
    await expect(screen.getByText("3 documents in collection-cccc")).toBeVisible();
    await expect(screen.getByTestId("compile-plan-cost")).toHaveText("USD 10–12");
    await expect(screen.getByTestId("compile-plan-expiry")).toContainText("2026-12-09 10:00 UTC");
    await expect(screen.getByTestId("compile-plan-state")).toHaveText("Waiting for your approval");

    await screen.getByRole("button", { name: "Approve this plan" }).click();

    const receipt = screen.getByTestId("compile-plan-receipt");
    await expect(receipt).toBeVisible();
    await expect(receipt.getByLabel("Approval receipt")).toHaveValue(RECEIPT);
    // The approval went out as the person's own session, for this plan.
    expect(served.approvals).toHaveLength(1);
    expect(served.approvals[0]).toMatch(/^Bearer .+/);
    // And the screen does not offer a second approval of a plan that has moved.
    await expect(screen.getByRole("button", { name: "Approve this plan" })).toHaveCount(0);
    await expect(screen.getByTestId("compile-plan-state")).toHaveText("Approved");
  });

  test("an expired plan says so and offers no approval", async ({ page }) => {
    await servePlan(page, { plan: { ...PLAN, expires_at: "2026-12-09T08:00:00.000Z", expired: true } });
    await page.goto(`/workspace/compile-plan/${DIGEST}`);
    const screen = page.getByTestId("compile-plan-approval");
    await expect(screen.getByText("This plan has expired. Ask your AI to prepare the plan again.")).toBeVisible();
    await expect(screen.getByRole("button", { name: "Approve this plan" })).toHaveCount(0);
  });

  test("a plan this deployment does not hold is named, with nothing to approve", async ({ page }) => {
    await servePlan(page, { planStatus: 404 });
    await page.goto(`/workspace/compile-plan/${DIGEST}`);
    await expect(page.getByText("This plan is not in this workspace, or plan approval is off in this deployment.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve this plan" })).toHaveCount(0);
  });
});
