import { beforeEach, describe, expect, it, vi } from "vitest";

/*
  WO-CEILING-2: intake stage "1b", the bytes-only stage (25 MiB, 80 pages), at the capability route
  and at selection time. Intake ships at stage 0 (`shared/intakeCeiling.ts` INTAKE_CEILING_STAGE,
  pinned by intake-ceiling-cross-tree.test.ts); this file swaps in the module's own 1b surface,
  the exact values a flip to "1b" would export, and proves: 25 MiB is admitted, one byte more is
  refused with the typed 413 before any database call, the page ceiling and the compile's ocr.json
  read bound are still the stage-0 numbers, and the browser says so before anything is uploaded.
  The database is stubbed: the admission CHECK still says 5 MiB until migration
  20261206120000, which is a precondition of the flip, not of this file.
*/

vi.mock("../../shared/intakeCeiling", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../shared/intakeCeiling")>();
  return { ...real, ...real.intakeCeilingFor("1b"), INTAKE_CEILING_STAGE: "1b" };
});

const mocks = vi.hoisted(() => ({ calls: [] as string[], presign: vi.fn() }));

vi.mock("@/lib/supabase-admin", () => ({
  readSupabaseAdminConfig: () => ({ url: "https://project.supabase.co", serviceRoleKey: "s".repeat(40) }),
  supabaseAdminRequest: async (_config: unknown, path: string, init: RequestInit = {}) => {
    const name = path.replace(/^[/]rest[/]v1[/]rpc[/]/, "");
    mocks.calls.push(name);
    const p = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
    const soon = new Date(Date.now() + 5 * 60_000).toISOString();
    if (name === "reserve_foundation_intake_admission") {
      return Response.json({ documentId: p.p_document_id, objectKey: p.p_object_key, expiresAt: soon, idempotentReplay: false, confirmed: false });
    }
    if (name === "reserve_foundation_compute_v3") {
      return Response.json({
        reservationId: p.p_document_id, documentId: p.p_document_id, state: "reserved", expiresAt: soon,
        reservedCredits: p.p_reserved_credits, maximumCredits: p.p_maximum_credits, billingSource: "paid",
      });
    }
    return Response.json({ code: "PGRST202", message: `Could not find the function public.${name}` }, { status: 404 });
  },
}));
vi.mock("@/lib/developer-auth", () => ({
  authorizeFoundationRequest: async () => ({ ok: true, principal: {
    kind: "session", workspaceKey: "pilot-969dc192daa24119", userId: "969dc192-daa2-4119-a5d9-9a7621f171a1",
    authorizationRevision: 1, accessSource: "paid",
  } }),
}));
vi.mock("@/lib/activation-policy", () => ({ activationPolicy: { customerIntake: { enabled: true, reason: "open" } } }));
vi.mock("@/lib/customer-data-admission", () => ({ canAdmitCustomerSource: async () => true }));
vi.mock("@/lib/r2-presign", async (importOriginal) => ({
  ...await importOriginal<typeof import("./r2-presign")>(),
  presignFoundationQuarantinePut: mocks.presign,
}));
vi.mock("@/lib/r2-synthetic-canary", () => ({
  readR2SignerEnv: () => ({ accountId: "account", bucket: "bucket", accessKeyId: "key", secretAccessKey: "secret" }),
}));
vi.mock("@/lib/self-service-trial", () => ({
  authorizeFoundationSessionProduct: async () => ({ ok: true, access: { source: "paid" } }),
  checkTrialCompileCapacity: async () => ({ ok: true, allowed: true }),
}));
vi.mock("@/lib/trial-source-risk", () => ({ assessTrialSourceReuse: async () => ({ ok: true }) }));
vi.mock("@/lib/funnel-events", () => ({ recordServerFunnel: vi.fn() }));

import { FOUNDATION_INTAKE_MAX_BYTES } from "./r2-presign";
import { MAX_DERIVED_JSON_BYTES } from "./r2-objects";
import { POST as capabilityPost } from "../app/api/uploads/capability/route";
import { PROCESSING_CEILING } from "../../shared/intakeCeiling";
import { buildIntakeInventory } from "./intake/inventory";
import { COMPILE_LIMITS_NOTICE, PER_FILE_CEILING_PHRASE } from "./compile-limits";

const STAGE_1B_BYTES = 25 * 1024 * 1024;

function capability(requestedBytes: number, estimatedPages?: number) {
  const text = JSON.stringify({
    originalFilename: "report.pdf", declaredMimeType: "application/pdf", requestedBytes,
    ...(estimatedPages === undefined ? {} : { estimatedPages }),
  });
  return capabilityPost(new Request("https://tavonel.com/api/uploads/capability", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(text.length), authorization: "Bearer session" },
    body: text,
  }));
}

beforeEach(() => {
  vi.stubEnv("TAVONEL_CUSTOMER_DATA_GATE_VERSION", "");
  mocks.calls.length = 0;
  mocks.presign.mockReset().mockReturnValue({ ok: true, uploadUrl: "https://upload.invalid/signed", expiresAt: new Date(Date.now() + 300_000).toISOString() });
});

describe("intake at the stage-1b ceiling (25 MiB, 80 pages)", () => {
  it("derives every intake bound from the stage, and keeps the page-bound ones at stage 0", () => {
    expect(FOUNDATION_INTAKE_MAX_BYTES).toBe(STAGE_1B_BYTES);
    // 24 MiB per 80 pages: the page ceiling did not move, so neither did the compile's read bound.
    expect(MAX_DERIVED_JSON_BYTES).toBe(24 * 1024 * 1024);
    expect(PROCESSING_CEILING).toEqual({ maxSourceBytes: STAGE_1B_BYTES, maxSourcePages: 80 });
  });

  it("admits a source at exactly 25 MiB and 80 pages", async () => {
    const response = await capability(STAGE_1B_BYTES, 80);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ code: "QUALIFIED", uploadUrl: "https://upload.invalid/signed" });
    expect(mocks.calls).toEqual(["reserve_foundation_intake_admission", "reserve_foundation_compute_v3"]);
  });

  it("refuses 25 MiB + 1 byte with SOURCE_EXCEEDS_PROCESSING_CEILING and the 1b numbers, before any database call", async () => {
    const response = await capability(STAGE_1B_BYTES + 1, 1);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      code: "SOURCE_EXCEEDS_PROCESSING_CEILING",
      maxBytes: STAGE_1B_BYTES,
      maxPages: 80,
      limit: "TAVONEL processes sources up to 25 MB and 80 pages.",
    });
    expect(mocks.calls).toEqual([]);
  });

  it("refuses a PDF claiming 81 pages before any database call: 200 pages is not a 1b source", async () => {
    const response = await capability(1024, 81);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ code: "SOURCE_EXCEEDS_PROCESSING_CEILING", maxPages: 80 });
    expect(mocks.calls).toEqual([]);
  });

  it("says so at selection time: 25 MiB + 1 is held in the inventory with the named limit, 25 MiB is not", () => {
    const pdf = "application/pdf";
    const measured = { pages: 10 } as never;
    const over = buildIntakeInventory([{ id: "a.pdf", name: "a.pdf", mime: pdf, bytes: STAGE_1B_BYTES + 1, measured }]).rows[0];
    expect(over.verdict).toBe("too_large");
    expect(over.holds).toBe(true);
    expect(over.sentence).toContain("25 MB and 80 pages");
    expect(over.sentence).toContain((STAGE_1B_BYTES + 1).toLocaleString("en-US"));
    const at = buildIntakeInventory([{ id: "b.pdf", name: "b.pdf", mime: pdf, bytes: STAGE_1B_BYTES, measured }]).rows[0];
    expect(at.verdict).not.toBe("too_large");
    expect(at.holds).toBe(false);
  });

  it("prints the 1b limit in the drop-box notice from the same constants", () => {
    expect(PER_FILE_CEILING_PHRASE).toBe("25 MB and 80 pages");
    expect(COMPILE_LIMITS_NOTICE).toContain("Each file up to 25 MB and 80 pages");
  });
});
