import { beforeEach, describe, expect, it, vi } from "vitest";

/*
  An uncounted PDF is held at the processing ceiling, which is more than a free evaluation has and
  more than a low paid balance has: both were refused every time. Real route, compute-reservation and
  fit modules; only PostgREST is a fake, and it refuses on the same sums
  `reserve_foundation_compute_v3` does.
*/

const WORKSPACE = "pilot-969dc192daa24119";
const USER = "969dc192-daa2-4119-a5d9-9a7621f171a1";

type Hold = {
  reservation_id: string; document_id: string; state: string; billing_source: string;
  reserved_credits: number; settled_credits: number | null; expires_at: string;
};

const mocks = vi.hoisted(() => ({
  source: "trial" as "trial" | "paid",
  balance: 0,
  holds: [] as unknown[],
  reserved: [] as number[],
  readsFail: false,
  onBalanceRead: null as null | (() => void),
}));
const holds = () => mocks.holds as Hold[];
const soon = () => new Date(Date.now() + 5 * 60_000).toISOString();

function reserve(body: Record<string, unknown>) {
  const units = body.p_reserved_credits as number;
  mocks.reserved.push(units);
  const refuse = (message: string) => Response.json({ code: "P0001", message }, { status: 400 });
  const receipt = (hold: Hold) => Response.json({ reservationId: hold.reservation_id, documentId: hold.document_id,
    state: hold.state, expiresAt: hold.expires_at, reservedCredits: hold.reserved_credits,
    maximumCredits: hold.reserved_credits * 1.5, billingSource: hold.billing_source });
  const existing = holds().find((hold) => hold.document_id === body.p_document_id);
  if (existing) return existing.reserved_credits === units ? receipt(existing) : refuse("foundation_compute_idempotency_conflict");
  const lapsed = holds().filter((hold) => hold.state === "reserved" && Date.parse(hold.expires_at) <= Date.now());
  const returned = lapsed.reduce((sum, hold) => sum + hold.reserved_credits, 0);
  if (mocks.source === "paid") {
    if (mocks.balance + returned < units) return refuse("foundation_credits_required");
    mocks.balance += returned - units;
  } else {
    const used = holds().reduce((sum, hold) => sum + (hold.state === "settled" ? hold.settled_credits!
      : hold.state === "reserved" && !lapsed.includes(hold) ? hold.reserved_credits : 0), 0);
    if (used + units > 200) return refuse("foundation_trial_page_limit_exceeded");
  }
  for (const hold of lapsed) hold.state = "expired";
  const hold: Hold = { reservation_id: crypto.randomUUID(), document_id: String(body.p_document_id), state: "reserved",
    billing_source: mocks.source, reserved_credits: units, settled_credits: null, expires_at: soon() };
  holds().push(hold);
  return receipt(hold);
}

vi.mock("@/lib/supabase-admin", () => ({
  readSupabaseAdminConfig: () => ({ url: "https://project.supabase.co", serviceRoleKey: "s".repeat(40) }),
  supabaseAdminRequest: async (_config: unknown, path: string, init: RequestInit = {}) => {
    const [name, query] = path.replace(/^\/rest\/v1\/(rpc\/)?/, "").split("?");
    const params = new URLSearchParams(query);
    const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
    if (name === "reserve_foundation_intake_admission") {
      return Response.json({ documentId: body.p_document_id, objectKey: body.p_object_key, expiresAt: soon(),
        idempotentReplay: false, confirmed: false });
    }
    if (name === "refuse_foundation_intake_admission") {
      return Response.json({ status: "refused", documentId: body.p_document_id, state: "rejected" });
    }
    if (name === "reserve_foundation_compute_v3") return reserve(body);
    if (mocks.readsFail) return Response.json({}, { status: 500 });
    if (name === "foundation_trial_policy") return Response.json([{ page_limit: 50 }]);
    if (name === "foundation_billing_accounts") {
      const balance = mocks.balance;
      mocks.onBalanceRead?.();
      return Response.json([{ credit_balance: balance }]);
    }
    if (name === "foundation_compute_reservations") {
      const document = params.get("document_id");
      return Response.json(structuredClone(holds().filter((hold) => !document
        || (`eq.${hold.document_id}` === document && hold.state === "reserved"))));
    }
    return Response.json({ code: "PGRST202" }, { status: 404 });
  },
}));
vi.mock("@/lib/developer-auth", () => ({
  authorizeFoundationRequest: async () => ({ ok: true, principal: {
    kind: "session", workspaceKey: "pilot-969dc192daa24119", userId: "969dc192-daa2-4119-a5d9-9a7621f171a1",
    authorizationRevision: 1, accessSource: mocks.source, workspaceRole: "owner",
  } }),
}));
vi.mock("@/lib/activation-policy", () => ({ activationPolicy: { customerIntake: { enabled: true, reason: "open" } } }));
vi.mock("@/lib/customer-data-admission", () => ({ canAdmitCustomerSource: async () => true }));
vi.mock("@/lib/r2-presign", async (importOriginal) => ({
  ...await importOriginal<typeof import("./r2-presign")>(),
  presignFoundationQuarantinePut: () => ({ ok: true, uploadUrl: "https://upload.invalid/signed" }),
}));
vi.mock("@/lib/r2-synthetic-canary", () => ({
  readR2SignerEnv: () => ({ accountId: "account", bucket: "bucket", accessKeyId: "key", secretAccessKey: "secret" }),
  headFoundationQuarantineObject: vi.fn(),
}));
vi.mock("@/lib/operations-alert-triggers", () => ({ ocrSpendStop: async () => null }));

import { POST as capabilityPost } from "../app/api/uploads/capability/route";

async function upload(extra: Record<string, unknown> = {}, idempotencyKey?: string) {
  const text = JSON.stringify({ requestedBytes: 2048, originalFilename: "a.pdf", declaredMimeType: "application/pdf", ...extra });
  const response = await capabilityPost(new Request("https://tavonel.com/api/uploads/capability", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(text.length),
      ...(idempotencyKey ? { "x-tavonel-source-idempotency-key": idempotencyKey } : {}) },
    body: text,
  }));
  const body = await response.json() as { code: string; computeReservation?: { reservedCredits: number } };
  return { status: response.status, code: body.code, held: body.computeReservation?.reservedCredits };
}

function hold(state: string, units: number, expiresAt = soon()): Hold {
  return { reservation_id: crypto.randomUUID(), document_id: crypto.randomUUID(), state, billing_source: mocks.source,
    reserved_credits: units, settled_credits: state === "settled" ? units : null, expires_at: expiresAt };
}

beforeEach(() => {
  mocks.source = "trial";
  mocks.balance = 0;
  mocks.holds.length = 0;
  mocks.reserved.length = 0;
  mocks.readsFail = false;
  mocks.onBalanceRead = null;
});

describe("free evaluation", () => {
  it("uploads a one-page PDF, holding every page it has left", async () => {
    expect(await upload({ estimatedPages: 1 })).toMatchObject({ status: 200, held: 200 });
    expect(mocks.reserved).toEqual([800, 200]);
  });

  it("uploads without any page count, and after pages were already read", async () => {
    mocks.holds.push(hold("settled", 80));
    expect(await upload()).toMatchObject({ status: 200, held: 120 });
  });

  it("refuses a counted source longer than what is left, and one with nothing left", async () => {
    expect(await upload({ estimatedPages: 51 })).toMatchObject({ status: 402, code: "TRIAL_PAGE_LIMIT_EXCEEDED" });
    mocks.holds.push(hold("settled", 200));
    expect(await upload({ estimatedPages: 1 })).toMatchObject({ status: 402, code: "TRIAL_PAGE_LIMIT_EXCEEDED" });
  });
});

describe("paid balance under the 200-page ceiling", () => {
  beforeEach(() => { mocks.source = "paid"; mocks.balance = 40; });

  it("uploads a one-page PDF, holding the whole balance", async () => {
    expect(await upload({ estimatedPages: 1 })).toMatchObject({ status: 200, held: 40 });
    expect(mocks.balance).toBe(0);
  });

  it("counts the lapsed holds the reservation sweeps back, so they cannot shrink the next hold", async () => {
    mocks.balance = 4;
    mocks.holds.push(hold("reserved", 400, new Date(Date.now() - 1_000).toISOString()));
    expect(await upload({ estimatedPages: 1 })).toMatchObject({ status: 200, held: 404 });
  });

  it("refuses under one page", async () => {
    mocks.balance = 3;
    expect(await upload()).toMatchObject({ status: 402, code: "GPU_CREDITS_REQUIRED" });
  });
});

describe("a spoofed low page count", () => {
  it("never sizes the hold: an ample balance holds the full ceiling", async () => {
    mocks.source = "paid";
    mocks.balance = 2000;
    expect(await upload({ estimatedPages: 1 })).toMatchObject({ status: 200, held: 800 });
  });

  it("takes no small hold beside one in flight, whose money would come back", async () => {
    mocks.source = "paid";
    mocks.balance = 4;
    mocks.holds.push(hold("reserved", 800));
    expect(await upload({ estimatedPages: 1 })).toMatchObject({ status: 402, code: "GPU_CREDITS_REQUIRED" });
    expect(mocks.reserved).toEqual([800]);
  });

  it("takes none when a hold opens and closes around the balance read", async () => {
    mocks.source = "paid";
    mocks.balance = 4;
    mocks.onBalanceRead = () => { mocks.holds.push(hold("released", 800)); mocks.balance = 804; };
    expect(await upload({ estimatedPages: 1 })).toMatchObject({ status: 402 });
    expect(mocks.reserved).toEqual([800]);
  });

  it("takes no small trial hold beside one in flight", async () => {
    mocks.holds.push(hold("reserved", 196));
    expect(await upload({ estimatedPages: 1 })).toMatchObject({ status: 402, code: "TRIAL_PAGE_LIMIT_EXCEEDED" });
    expect(mocks.reserved).toEqual([800]);
  });
});

describe("the original refusal stands", () => {
  it("when what is left cannot be read", async () => {
    mocks.readsFail = true;
    expect(await upload({ estimatedPages: 1 })).toMatchObject({ status: 402, code: "TRIAL_PAGE_LIMIT_EXCEEDED" });
    expect(mocks.reserved).toEqual([800]);
  });
});

describe("a retried request", () => {
  it("replays the fitted hold instead of conflicting with it", async () => {
    const key = "a".repeat(64);
    expect(await upload({ estimatedPages: 1 }, key)).toMatchObject({ status: 200, held: 200 });
    expect(await upload({ estimatedPages: 1 }, key)).toMatchObject({ status: 200, held: 200 });
    expect(mocks.holds).toHaveLength(1);
  });
});
