import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECT_CONSENT_TEXT_VERSION } from "./connect/consent";
import {
  BRIDGE_TOKEN_PATTERN, SOURCE_GRANT_STATUS, bridgeTokenSha256, decideDeviceLogin, listSourceGrants, mintBridgeToken, mintUserCode,
  normalizeUserCode, parseEnvelope, pollDeviceLogin, readBridgeCredential, revokeAllSourceGrants, revokeSourceGrant, startDeviceLogin,
  type EnvelopeInput,
} from "./source-grants";

/*
  WO-CN-05: the source-grant store (lib/source-grants.ts) against a fake store that answers the RPCs of migration 20261201000000 as the
  migration does. The SQL itself is proven by supabase/tests/source_grants.sql; here: what the TypeScript half sends (hashes, never a
  token or a code), what it refuses before asking, and how it reads every answer -- including the malformed ones.
*/

const WS = "pilot-1234567890abcdef";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const GRANT = "29d42924-a3cc-4a09-b92d-9c86b58901a1";
const NOW = new Date("2026-12-06T12:00:00.000Z");
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

type Call = { name: string; body: Record<string, unknown> };
let calls: Call[];
function store(answer: (name: string, body: Record<string, unknown>) => Response | Promise<Response>) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const name = String(input).split("/rest/v1/rpc/")[1] ?? String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ name, body });
    return answer(name, body);
  }));
}
const pgError = (message: string, status = 400) => Response.json({ code: "P0001", message }, { status });

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://source-grants-test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = `sb_secret_${"x".repeat(40)}`;
  calls = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

const envelope = (overrides: Partial<EnvelopeInput> = {}): EnvelopeInput => ({
  actions: ["list_metadata", "read_content_local", "upload_for_processing"], roots: ["root_1"], excludeProfiles: ["credentials"],
  maxFiles: 100, maxTotalBytes: 1_073_741_824, maxCredits: 1000, maxCreditsPerPlan: 500, validUntil: "2026-12-20T12:00:00.000Z",
  routePolicy: "cloud_allowed", shareWithAgent: "aggregates", autoApprovePlans: false, consentTextVersion: CONNECT_CONSENT_TEXT_VERSION, ...overrides,
});

describe("tokens and codes", () => {
  it("a Bridge token has its own form, and the hash is of the whole token", () => {
    const { token, prefix, sha256 } = mintBridgeToken();
    expect(token).toMatch(BRIDGE_TOKEN_PATTERN);
    expect(token.startsWith(`tvnl_brg_${prefix}_`)).toBe(true);
    expect(sha256).toBe(sha(token));
    expect(bridgeTokenSha256(token)).toBe(sha256);
    expect(mintBridgeToken().token).not.toBe(token);
  });

  it("refuses to hash anything that is not a Bridge token, so no other form is looked up", () => {
    for (const bad of ["", "tvnl_live_abcdefghijkl_" + "a".repeat(43), "tvnl_agt_abcdefghijkl_" + "a".repeat(43), "tvnl_brg_short", `tvnl_brg_abcdefghijkl_${"a".repeat(42)}`, `${mintBridgeToken().token}x`]) {
      expect(bridgeTokenSha256(bad), bad).toBeNull();
    }
  });

  it("a user code is eight symbols with no vowel and no look-alike, shown in two groups, and normalises back", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const code = mintUserCode();
      expect(code).toMatch(/^[BCDFGHJKMNPQRSTVWXZ2-9]{4}-[BCDFGHJKMNPQRSTVWXZ2-9]{4}$/);
      expect(normalizeUserCode(code)).toBe(code.replace("-", ""));
      seen.add(code);
    }
    expect(seen.size).toBeGreaterThan(190);
  });

  it("normalises what a person types, and refuses what is not a code", () => {
    expect(normalizeUserCode(" bcdf-ghjk ")).toBe("BCDFGHJK");
    expect(normalizeUserCode("bcdf ghjk")).toBe("BCDFGHJK");
    for (const bad of ["", "BCDFGHJ", "BCDFGHJKM", "AEIOUAEI", "0000-0000", "BCDF-GHJ1", 5, null, undefined, "x".repeat(40)]) expect(normalizeUserCode(bad), String(bad)).toBeNull();
  });
});

describe("startDeviceLogin", () => {
  it("sends only hashes: neither the device code nor the user code leaves in the clear", async () => {
    store(() => Response.json({ loginId: GRANT, expiresAt: "2026-12-06T12:10:00+00:00" }));
    const started = await startDeviceLogin({ deviceLabel: "Work laptop" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const sent = JSON.stringify(calls[0]!.body);
    expect(sent).not.toContain(started.deviceCode);
    expect(sent).not.toContain(started.userCode);
    expect(sent).not.toContain(started.userCode.replace("-", ""));
    expect(calls[0]!.body.p_device_code_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(calls[0]!.body.p_user_code_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(calls[0]!.body.p_device_label).toBe("Work laptop");
    expect(started.deviceCode).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(started).toMatchObject({ verificationPath: "/connect/device", expiresInSeconds: 600, intervalSeconds: 5 });
  });

  it("refuses a label the store would refuse, without asking it", async () => {
    store(() => Response.json({}));
    for (const label of ["", " ", "x".repeat(60), undefined, 7, "‮\u0000​"]) {
      expect(await startDeviceLogin({ deviceLabel: label })).toEqual({ ok: false, code: "INPUT_INVALID" });
    }
    expect(calls).toEqual([]);
  });

  it("a full table of waiting codes is RATE_LIMITED, any other store failure is UNAVAILABLE, and a store that is not configured says so", async () => {
    store(() => pgError("device_login_busy"));
    expect(await startDeviceLogin({ deviceLabel: "a" })).toEqual({ ok: false, code: "RATE_LIMITED" });
    store(() => pgError("boom", 500));
    expect(await startDeviceLogin({ deviceLabel: "a" })).toEqual({ ok: false, code: "UNAVAILABLE" });
    store(() => new Response("<html>", { status: 200 }));
    expect(await startDeviceLogin({ deviceLabel: "a" })).toEqual({ ok: false, code: "UNAVAILABLE" });
    store(() => Response.json({ nothing: true }));
    expect(await startDeviceLogin({ deviceLabel: "a" })).toEqual({ ok: false, code: "UNAVAILABLE" });
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect(await startDeviceLogin({ deviceLabel: "a" })).toEqual({ ok: false, code: "UNAVAILABLE" });
  });
});

describe("pollDeviceLogin", () => {
  const code = "A".repeat(43);
  const approved = {
    status: "approved", grantId: GRANT, credentialId: GRANT, expiresAt: "2026-12-06T13:00:00+00:00", validUntil: "2026-12-20T12:00:00+00:00",
    actions: ["list_metadata", "upload_for_processing"], routePolicy: "cloud_allowed", shareWithAgent: "aggregates",
    maxFiles: 100, maxTotalBytes: 1000, maxCredits: 1000, maxCreditsPerPlan: 500,
  };

  it("an approved login returns the token it minted, and the store was given only its hash", async () => {
    store(() => Response.json(approved));
    const polled = await pollDeviceLogin({ deviceCode: code });
    expect(polled.ok && polled.status === "approved").toBe(true);
    if (!polled.ok || polled.status !== "approved") return;
    expect(polled.token).toMatch(BRIDGE_TOKEN_PATTERN);
    expect(calls[0]!.body.p_token_sha256).toBe(sha(polled.token));
    expect(JSON.stringify(calls[0]!.body)).not.toContain(polled.token);
    expect(JSON.stringify(calls[0]!.body)).not.toContain(code);
    expect(calls[0]!.body.p_device_code_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(polled.envelope).toEqual({ maxFiles: 100, maxTotalBytes: 1000, maxCredits: 1000, maxCreditsPerPlan: 500 });
  });

  it("pending and slow_down are answers, not failures; the rest map to the codes a person reads", async () => {
    for (const status of ["pending", "slow_down"]) {
      store(() => Response.json({ status }));
      expect(await pollDeviceLogin({ deviceCode: code })).toEqual({ ok: true, status, intervalSeconds: 5 });
    }
    const table: Array<[unknown, string]> = [
      [{ status: "denied" }, "DEVICE_LOGIN_DENIED"], [{ status: "expired" }, "DEVICE_CODE_EXPIRED"], [{ status: "revoked" }, "GRANT_REVOKED"],
      [{ status: "teapot" }, "UNAVAILABLE"], ["not an object", "UNAVAILABLE"], [{ ...approved, grantId: "nope" }, "UNAVAILABLE"],
      [{ ...approved, actions: ["delete_everything"] }, "UNAVAILABLE"], [{ ...approved, maxCredits: -1 }, "UNAVAILABLE"],
    ];
    for (const [body, code2] of table) {
      store(() => Response.json(body));
      expect(await pollDeviceLogin({ deviceCode: code }), JSON.stringify(body)).toEqual({ ok: false, code: code2 });
    }
  });

  it("a used code and an unknown code are told apart from a store failure; a malformed code never reaches the store", async () => {
    store(() => pgError("device_code_used"));
    expect(await pollDeviceLogin({ deviceCode: code })).toEqual({ ok: false, code: "DEVICE_CODE_USED" });
    store(() => pgError("device_code_invalid"));
    expect(await pollDeviceLogin({ deviceCode: code })).toEqual({ ok: false, code: "DEVICE_CODE_EXPIRED" });
    store(() => pgError("other", 500));
    expect(await pollDeviceLogin({ deviceCode: code })).toEqual({ ok: false, code: "UNAVAILABLE" });
    store(() => Response.json({}));
    for (const bad of [undefined, "", "short", "!".repeat(43), 5]) expect(await pollDeviceLogin({ deviceCode: bad })).toEqual({ ok: false, code: "INPUT_INVALID" });
    expect(calls).toEqual([]);
  });
});

describe("parseEnvelope", () => {
  it("accepts a valid envelope and records the consent text version, with a second record only when the assistant may see more", () => {
    const parsed = parseEnvelope(envelope(), false, NOW);
    expect(parsed).not.toBeNull();
    expect(parsed!.validUntil).toBe("2026-12-20T12:00:00.000Z");
    expect((parsed!.consent.records as unknown[]).length).toBe(1);
    const shared = parseEnvelope(envelope({ shareWithAgent: "names", shareConsent: true }), false, NOW);
    expect((shared!.consent.records as Array<{ kind: string }>).map((r) => r.kind)).toEqual(["bridge_login", "share_with_agent"]);
  });

  const refused: Array<[string, Partial<EnvelopeInput>, boolean?]> = [
    ["no action", { actions: [] }], ["unknown action", { actions: ["list_metadata", "delete"] }], ["duplicate action", { actions: ["list_metadata", "list_metadata"] }],
    ["a root that is a path", { roots: ["/home/x"] }], ["too many roots", { roots: Array.from({ length: 33 }, (_, i) => `r${i}`) }],
    ["a duplicate root", { roots: ["a", "a"] }], ["a bad profile", { excludeProfiles: ["Bad Profile"] }],
    ["zero files", { maxFiles: 0 }], ["files past the cap", { maxFiles: 100_001 }], ["fractional files", { maxFiles: 1.5 }], ["a string number", { maxFiles: "5" }],
    ["bytes past the cap", { maxTotalBytes: 2 ** 40 + 1 }], ["negative credits", { maxCredits: -1 }], ["per-plan above total", { maxCreditsPerPlan: 2000 }],
    ["an end date in the past", { validUntil: "2026-12-06T11:00:00.000Z" }], ["an end date in a minute", { validUntil: "2026-12-06T12:00:30.000Z" }],
    ["an end date past ninety days", { validUntil: "2027-03-10T12:00:00.000Z" }], ["an end date without an offset", { validUntil: "2026-12-20T12:00:00" }],
    ["an unknown route policy", { routePolicy: "everywhere" }], ["an unknown share level", { shareWithAgent: "everything" }],
    ["auto-approve as a string", { autoApprovePlans: "true" }], ["auto-approve true, which has no consent sentence to record", { autoApprovePlans: true }],
    ["no route policy", { routePolicy: undefined }], ["a null route policy", { routePolicy: null as never }], ["no share level", { shareWithAgent: undefined }],
    ["a consent text of another release", { consentTextVersion: `${CONNECT_CONSENT_TEXT_VERSION}-other` }], ["a consent text that is not a string", { consentTextVersion: 4 as never }], ["a stale consent text", { consentTextVersion: "connect-consent-v1" }],
    ["no consent text", { consentTextVersion: undefined }], ["names without the separate yes", { shareWithAgent: "names" }],
    ["names with a false yes", { shareWithAgent: "names", shareConsent: "true" }],
    ["local-only that still sends", { routePolicy: "local_only", maxCredits: 0, maxCreditsPerPlan: 0 }],
    ["local-only that still spends", { routePolicy: "local_only", actions: ["list_metadata"] }],
    ["credits with nothing to send them", { actions: ["list_metadata", "read_content_local"] }],
  ];
  for (const [name, overrides] of refused) {
    it(`refuses ${name}`, () => expect(parseEnvelope(envelope(overrides), false, NOW)).toBeNull());
  }

  it("a free evaluation can have the local-only grant and nothing that sends files", () => {
    expect(parseEnvelope(envelope(), true, NOW)).toBeNull();
    expect(parseEnvelope(envelope({ routePolicy: "local_only", actions: ["list_metadata", "read_content_local"], maxCredits: 0, maxCreditsPerPlan: 0 }), true, NOW)).not.toBeNull();
    expect(parseEnvelope(envelope({ routePolicy: "cloud_allowed", actions: ["list_metadata"], maxCredits: 0, maxCreditsPerPlan: 0 }), true, NOW)).toBeNull();
  });
});

describe("decideDeviceLogin", () => {
  const base = { workspaceKey: WS, userId: USER, authorizationRevision: 3, trial: false, userCode: "bcdf-ghjk", decision: "allow", envelope: envelope(), now: NOW };

  it("sends the person's envelope and the hash of the user code, and reads the grant it made", async () => {
    store(() => Response.json({ status: "approved", grantId: GRANT, validUntil: "2026-12-20T12:00:00+00:00" }));
    expect(await decideDeviceLogin(base)).toEqual({ ok: true, status: "approved", grantId: GRANT, validUntil: "2026-12-20T12:00:00+00:00" });
    const sent = calls[0]!.body;
    expect(sent).toMatchObject({
      p_workspace_key: WS, p_actor_user_id: USER, p_authorization_revision: 3, p_decision: "allow", p_trial: false, p_max_files: 100,
      p_max_credits: 1000, p_max_credits_per_plan: 500, p_route_policy: "cloud_allowed", p_share_with_agent: "aggregates", p_auto_approve: false,
    });
    expect(sent.p_user_code_sha256).toBe(sha("tvnl_user_code:BCDFGHJK"));
    expect(JSON.stringify(sent)).not.toContain("BCDFGHJK");
    expect((sent.p_consent as { textVersion: string }).textVersion).toBe(CONNECT_CONSENT_TEXT_VERSION);
  });

  it("a decline needs no envelope and creates nothing", async () => {
    store(() => Response.json({ status: "denied" }));
    expect(await decideDeviceLogin({ ...base, decision: "deny", envelope: undefined })).toEqual({ ok: true, status: "denied" });
    expect(calls[0]!.body.p_decision).toBe("deny");
  });

  it("refuses before asking the store: no envelope, a bad code, a bad decision, a bad person, a bad revision", async () => {
    store(() => Response.json({}));
    for (const bad of [{ envelope: undefined }, { userCode: "nope" }, { decision: "maybe" }, { userId: "x" }, { workspaceKey: "other" }, { authorizationRevision: 0 }, { envelope: envelope({ maxFiles: 0 }) }]) {
      expect(await decideDeviceLogin({ ...base, ...bad } as never), JSON.stringify(Object.keys(bad))).toEqual({ ok: false, code: "INPUT_INVALID" });
    }
    expect(calls).toEqual([]);
  });

  it("a free evaluation that asks to send files is told why, and the store is not asked", async () => {
    store(() => Response.json({}));
    expect(await decideDeviceLogin({ ...base, trial: true })).toEqual({ ok: false, code: "TRIAL_LOCAL_ONLY" });
    expect(calls).toEqual([]);
  });

  it("maps every refusal of the store to the code a person reads", async () => {
    const table: Array<[string, string]> = [
      ["device_code_used", "DEVICE_CODE_USED"], ["device_code_expired", "DEVICE_CODE_EXPIRED"], ["device_code_invalid", "DEVICE_CODE_EXPIRED"],
      ["api_key_authorization_changed", "AUTHORIZATION_CHANGED_RETRY"], ["source_grant_role_required", "CONNECTION_ROLE_REQUIRED"],
      ["source_grant_trial_local_only", "TRIAL_LOCAL_ONLY"], ["source_grant_limit", "GRANT_LIMIT_REACHED"], ["source_grant_request_invalid", "INPUT_INVALID"],
      ["something unexpected", "UNAVAILABLE"],
    ];
    for (const [message, code] of table) {
      store(() => pgError(message));
      expect(await decideDeviceLogin(base), message).toEqual({ ok: false, code });
    }
    store(() => Response.json({ status: "approved", grantId: "not-a-uuid", validUntil: "x" }));
    expect(await decideDeviceLogin(base)).toEqual({ ok: false, code: "UNAVAILABLE" });
  });

  it("every code has an HTTP status, and a refusal the person reads is never a 2xx", () => {
    for (const [code, status] of Object.entries(SOURCE_GRANT_STATUS)) expect(status, code).toBeGreaterThanOrEqual(400);
  });
});

describe("list, revoke, revoke-all", () => {
  const row = {
    grantId: GRANT, deviceLabel: "Work laptop", actions: ["list_metadata"], routePolicy: "local_only", shareWithAgent: "aggregates", autoApprovePlans: false,
    validUntil: "2026-12-20T12:00:00+00:00", maxFiles: 1, maxTotalBytes: 1, maxCredits: 0, maxCreditsPerPlan: 0, usedFiles: 0, usedTotalBytes: 0, usedCredits: 0,
    createdAt: "2026-12-06T12:00:00+00:00", revokedAt: null, lastUsedAt: null, live: true,
  };

  it("lists a person's own grants with limits and use, no key material, and reports a longer list as truncated", async () => {
    store(() => Response.json([row]));
    const listed = await listSourceGrants(WS, USER);
    expect(listed).toMatchObject({ ok: true, truncated: false });
    expect(JSON.stringify(listed)).not.toMatch(/token|hash|prefix|tvnl_/i);
    expect(calls[0]!.body).toEqual({ p_workspace_key: WS, p_user_id: USER, p_limit: 101 });
    store(() => Response.json(Array.from({ length: 101 }, (_, i) => ({ ...row, grantId: `29d42924-a3cc-4a09-b92d-9c86b58901${String(i % 100).padStart(2, "0")}` }))));
    const long = await listSourceGrants(WS, USER);
    expect(long.ok && long.grants.length).toBe(100);
    expect(long.ok && long.truncated).toBe(true);
    store(() => Response.json([{ ...row, actions: ["delete"] }]));
    expect(await listSourceGrants(WS, USER)).toEqual({ ok: false, code: "UNAVAILABLE" });
    store(() => Response.json({ not: "a list" }));
    expect(await listSourceGrants(WS, USER)).toEqual({ ok: false, code: "UNAVAILABLE" });
  });

  it("revoke: another person's, an absent and a malformed id are all NOT_FOUND; a store failure is not", async () => {
    store(() => pgError("source_grant_not_found"));
    expect(await revokeSourceGrant(WS, USER, GRANT)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await revokeSourceGrant(WS, USER, "not-an-id")).toEqual({ ok: false, code: "NOT_FOUND" });
    store(() => pgError("boom", 500));
    expect(await revokeSourceGrant(WS, USER, GRANT)).toEqual({ ok: false, code: "UNAVAILABLE" });
    store(() => Response.json({ revokedAt: "2026-12-06T12:00:00+00:00", credentialsRevoked: 1 }));
    expect(await revokeSourceGrant(WS, USER, GRANT)).toEqual({ ok: true, revokedAt: "2026-12-06T12:00:00+00:00", credentialsRevoked: 1 });
    store(() => Response.json({ revokedAt: "2026-12-06T12:00:00+00:00" }));
    expect(await revokeSourceGrant(WS, USER, GRANT)).toEqual({ ok: false, code: "UNAVAILABLE" });
  });

  it("the kill switch reports counts and fails visibly when the store does", async () => {
    store(() => Response.json({ grants: 3, credentials: 3, logins: 1 }));
    expect(await revokeAllSourceGrants()).toEqual({ ok: true, grants: 3, credentials: 3, logins: 1 });
    store(() => pgError("boom", 500));
    expect(await revokeAllSourceGrants()).toEqual({ ok: false, code: "UNAVAILABLE" });
    store(() => Response.json({ grants: "3" }));
    expect(await revokeAllSourceGrants()).toEqual({ ok: false, code: "UNAVAILABLE" });
  });
});

describe("readBridgeCredential", () => {
  const live = {
    ok: true, credentialId: GRANT, grantId: GRANT, workspaceKey: WS, userId: USER, authorizationRevision: 2, deviceLabel: "Work laptop",
    actions: ["list_metadata", "upload_for_processing"], routePolicy: "cloud_allowed", shareWithAgent: "aggregates", autoApprovePlans: false,
    validUntil: "2026-12-20T12:00:00+00:00", maxFiles: 10, maxTotalBytes: 100, maxCredits: 50, maxCreditsPerPlan: 20, usedFiles: 1, usedTotalBytes: 2, usedCredits: 3,
  };
  const { token } = mintBridgeToken();

  it("sends only the hash and reads the grant's envelope and use", async () => {
    store(() => Response.json(live));
    const read = await readBridgeCredential(token);
    expect(read.ok && read.row !== null && read.row.used).toEqual({ files: 1, totalBytes: 2, credits: 3 });
    expect(calls[0]!.body).toEqual({ p_token_sha256: sha(token) });
  });

  it("answers each refusal as itself, and an unknown or malformed token as invalid without asking for the malformed one", async () => {
    for (const reason of ["revoked", "expired", "authorization_changed"]) {
      store(() => Response.json({ ok: false, reason }));
      expect(await readBridgeCredential(token)).toEqual({ ok: true, row: null, reason });
    }
    store(() => Response.json(null));
    expect(await readBridgeCredential(token)).toEqual({ ok: true, row: null, reason: "invalid" });
    const before = calls.length;
    expect(await readBridgeCredential("tvnl_brg_nope")).toEqual({ ok: true, row: null, reason: "invalid" });
    expect(calls.length).toBe(before);
  });

  it("a store answer it cannot read is UNAVAILABLE, never a credential", async () => {
    for (const body of [{ ok: false, reason: "who knows" }, { ...live, workspaceKey: "elsewhere" }, { ...live, usedCredits: -1 }, { ...live, authorizationRevision: 0 }, { ...live, ok: "yes" }, "text"]) {
      store(() => Response.json(body));
      expect(await readBridgeCredential(token), JSON.stringify(body)).toEqual({ ok: false, code: "UNAVAILABLE" });
    }
    store(() => pgError("boom", 500));
    expect(await readBridgeCredential(token)).toEqual({ ok: false, code: "UNAVAILABLE" });
  });
});
