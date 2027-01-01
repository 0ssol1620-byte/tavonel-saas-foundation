import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("./account-grants", () => ({
  getFoundationAccountGrant: vi.fn(async () => ({ ok: true, grant: null })),
  getFoundationSelfServiceTrial: vi.fn(async () => ({ ok: true, trial: null })),
}));
vi.mock("./billing-product-access", () => ({
  billingProductDecision: () => ({ ok: false, code: "SUBSCRIPTION_REQUIRED", status: 402 }),
  resolveWorkspaceEntitlement: async () => ({ ok: true, grant: null, account: {}, member: false }),
}));
vi.mock("./foundation-pilot", () => ({ readAccessMode: () => "self_service" }));
vi.mock("./supabase-admin", () => ({ readSupabaseAdminConfig: () => ({}), supabaseAdminRequest: request }));

import { bootstrapFoundationSelfServiceTrial } from "./self-service-trial";

const user = { id: "969dc192-daa2-4119-969d-c192daa24119", app_metadata: { provider: "google" } };
const live = new Date(Date.now() + 600_000).toISOString();
const lapsed = new Date(Date.now() - 600_000).toISOString();

async function limitsWith(rows: unknown, status = 200) {
  request.mockImplementation(async (_config: unknown, path: string) => path.includes("/rpc/")
    ? Response.json({ status: "trial", expiresAt: live, fileLimit: 50, pageLimit: 50, worldLimit: 1 })
    : Response.json(rows, { status }));
  const result = await bootstrapFoundationSelfServiceTrial(
    new Request("https://tavonel.test/api/access/bootstrap"), user, "pilot-969dc192daa24119",
  );
  return result.ok ? result.limits : null;
}

// Four standard units a page, summed as the database guard (migration 0046) sums them.
const row = (state: string, reserved: number, settled: number | null = null, expires = lapsed) =>
  ({ state, reserved_credits: reserved, settled_credits: settled, expires_at: expires });

describe("free-evaluation pages left", () => {
  beforeEach(() => { vi.stubEnv("FOUNDATION_BILLING_HMAC", "billing-secret-that-is-at-least-32-characters"); });
  afterEach(() => { vi.unstubAllEnvs(); request.mockReset(); });

  it("takes settled and lapsed holds off the total and gives released ones back", async () => {
    await expect(limitsWith([row("settled", 800, 40), row("expired", 8, 0), row("released", 800, 0)]))
      .resolves.toEqual({ files: 50, pages: 50, worlds: 1, pagesLeft: 38 });
    await expect(limitsWith([row("settled", 400, 400)])).resolves.toMatchObject({ pagesLeft: 0 });
  });

  it("states no figure while a hold is in flight or when the read fails", async () => {
    await expect(limitsWith([row("reserved", 200, null, live)])).resolves.toEqual({ files: 50, pages: 50, worlds: 1 });
    await expect(limitsWith({ message: "no" }, 500)).resolves.toEqual({ files: 50, pages: 50, worlds: 1 });
  });
});
