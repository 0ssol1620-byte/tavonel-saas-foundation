import { describe, expect, it } from "vitest";

import { approvalBlockers, buildApprovalRequest, EMPTY_APPROVAL_DRAFT, planFitsAsWhole, requiredConsentKeys, type ApprovalDraft } from "./approval";
import { bridgeReleaseFromChannel } from "./bridge-release";
import { connectAgentPageEnabled, connectDevicePageEnabled, connectUiFixtureEnabled } from "./agent-page-flag";
import { computerStatus, draftFromValues, endOfDayIso, offsetString, usedFraction, validateEnvelope, type EnvelopeDraft } from "./envelope";
import { FIXTURE_DEVICE_CODES, createFixturePort, parseFixtureScenario } from "./ui-fixture";
import { UPGRADE_PATHS } from "./plan-quote";
import { consentTextVersionFor } from "./consent-locale";
import { CONNECT_ERRORS } from "./error-codes";
import channel from "../../public/developer/channel.json";

const NOW = new Date("2026-12-06T00:00:00Z");
const clock = { now: NOW, timezoneOffsetMinutes: -540 };
const goodDraft: EnvelopeDraft = { maxFiles: "100", gigabytes: "2.5", maxCredits: "300", maxCreditsPerPlan: "100", validUntil: "2026-12-31" };

describe("page flags: exactly the string true, default off", () => {
  it("is off for unset, empty and every near-miss", () => {
    for (const value of [undefined, "", "TRUE", "True", "1", "yes", "true ", " true", "on", "false"]) {
      expect(connectAgentPageEnabled({ TAVONEL_CONNECT_AGENT_PAGE_ENABLED: value }), String(value)).toBe(false);
      expect(connectDevicePageEnabled({ TAVONEL_CONNECT_DEVICE_PAGE_ENABLED: value }), String(value)).toBe(false);
      expect(connectUiFixtureEnabled({ TAVONEL_CONNECT_UI_FIXTURE: value }), String(value)).toBe(false);
    }
    expect(connectAgentPageEnabled({})).toBe(false);
    expect(connectAgentPageEnabled({ TAVONEL_CONNECT_AGENT_PAGE_ENABLED: "true" })).toBe(true);
    expect(connectDevicePageEnabled({ TAVONEL_CONNECT_DEVICE_PAGE_ENABLED: "true" })).toBe(true);
  });
  it("the three switches are independent and the fixture never runs on a production deployment", () => {
    expect(connectAgentPageEnabled({ TAVONEL_CONNECT_DEVICE_PAGE_ENABLED: "true", TAVONEL_CONNECT_UI_FIXTURE: "true" })).toBe(false);
    expect(connectUiFixtureEnabled({ TAVONEL_CONNECT_UI_FIXTURE: "true", VERCEL_ENV: "production" })).toBe(false);
    expect(connectUiFixtureEnabled({ TAVONEL_CONNECT_UI_FIXTURE: "true", VERCEL_ENV: "preview" })).toBe(true);
    expect(connectUiFixtureEnabled({ TAVONEL_CONNECT_UI_FIXTURE: "true" })).toBe(true);
  });
});

describe("bridge release: read from the channel record, never assumed", () => {
  it("the channel published today lists no bridge, so the page must say it is not released", () => {
    const release = bridgeReleaseFromChannel(channel as never);
    expect(release.released).toBe(false);
    expect(release.minimumPython).toBe(channel.minimumPython);
  });
  const sha = `sha256:${"a".repeat(64)}`;
  const base = { version: "2026.12.1", minimumPython: "3.12", assets: { bridge: { url: "https://tavonel.com/developer/tavonel-bridge.py", sha256: sha } } };
  it("is released only with the right address, a well-formed digest and a version", () => {
    expect(bridgeReleaseFromChannel(base)).toEqual({ released: true, version: "2026.12.1", minimumPython: "3.12", file: { url: base.assets.bridge.url, sha256: sha, name: "tavonel-bridge.py" } });
    const bad = [
      { ...base, assets: { bridge: { url: "https://evil.example/developer/tavonel-bridge.py", sha256: sha } } },
      { ...base, assets: { bridge: { url: "http://tavonel.com/developer/tavonel-bridge.py", sha256: sha } } },
      { ...base, assets: { bridge: { url: "https://tavonel.com/developer/other.py", sha256: sha } } },
      { ...base, assets: { bridge: { url: base.assets.bridge.url, sha256: "sha256:abc" } } },
      { ...base, assets: { bridge: { url: base.assets.bridge.url } } },
      { ...base, version: undefined },
      { ...base, assets: {} },
      {},
    ];
    for (const channelRecord of bad) expect(bridgeReleaseFromChannel(channelRecord as never).released).toBe(false);
  });
  it("a malformed minimum Python is not repeated to a customer", () => {
    expect(bridgeReleaseFromChannel({ minimumPython: "3.12; rm -rf" }).minimumPython).toBeNull();
  });
});

describe("envelope editor logic", () => {
  it("turns what was typed into the numbers the server takes, with the person's own offset", () => {
    const result = validateEnvelope(goodDraft, clock);
    expect(result).toEqual({ ok: true, values: { maxFiles: 100, maxTotalBytes: 2_500_000_000, maxCredits: 300, maxCreditsPerPlan: 100, validUntil: "2026-12-31T23:59:59+09:00" } });
  });
  it("names every wrong field and sends nothing", () => {
    const result = validateEnvelope({ maxFiles: "", gigabytes: "0", maxCredits: "1.5", maxCreditsPerPlan: "9", validUntil: "2026-02-30" }, clock);
    expect(result).toEqual({ ok: false, problems: { maxFiles: "required", gigabytes: "too_small", maxCredits: "not_whole", validUntil: "date_invalid" } });
    expect(validateEnvelope({ ...goodDraft, maxCreditsPerPlan: "301" }, clock)).toEqual({ ok: false, problems: { maxCreditsPerPlan: "per_plan_over_total" } });
    expect(validateEnvelope({ ...goodDraft, validUntil: "2026-12-06" }, { now: new Date("2026-12-07T00:30:00Z"), timezoneOffsetMinutes: 0 })).toEqual({ ok: false, problems: { validUntil: "date_past" } });
    expect(validateEnvelope({ ...goodDraft, maxFiles: "0" }, clock)).toEqual({ ok: false, problems: { maxFiles: "too_small" } });
  });
  it("refuses signs, exponents, separators, hex and absurd lengths instead of guessing", () => {
    for (const bad of ["-1", "+1", "1e3", "1,000", "0x10", " ", "9".repeat(16), "１２"]) {
      const result = validateEnvelope({ ...goodDraft, maxFiles: bad }, clock);
      expect(result.ok, bad).toBe(false);
    }
    expect(validateEnvelope({ ...goodDraft, gigabytes: "1.2345" }, clock).ok).toBe(false);
    expect(validateEnvelope({ ...goodDraft, gigabytes: "-2" }, clock).ok).toBe(false);
  });
  it("formats offsets and dates, and round-trips a grant's values into a form", () => {
    expect(offsetString(-540)).toBe("+09:00");
    expect(offsetString(0)).toBe("+00:00");
    expect(offsetString(300)).toBe("-05:00");
    expect(offsetString(-330)).toBe("+05:30");
    expect(endOfDayIso("2026-12-31", 0)).toBe("2026-12-31T23:59:59+00:00");
    expect(endOfDayIso("2026-13-01", 0)).toBeNull();
    const checked = validateEnvelope(goodDraft, clock);
    if (!checked.ok) throw new Error("fixture draft must be valid");
    expect(draftFromValues(checked.values, -540)).toEqual({ ...goodDraft, gigabytes: "2.5" });
  });
  it("status: a disconnected computer is disconnected even after its end date; usage never divides by zero", () => {
    expect(computerStatus({ revokedAt: null, validUntil: "2026-12-31T00:00:00Z" }, NOW)).toBe("active");
    expect(computerStatus({ revokedAt: null, validUntil: "2026-12-01T00:00:00Z" }, NOW)).toBe("expired");
    expect(computerStatus({ revokedAt: "2026-12-02T00:00:00Z", validUntil: "2026-12-01T00:00:00Z" }, NOW)).toBe("disconnected");
    expect(usedFraction(5, 0)).toBe(0);
    expect(usedFraction(0, 10)).toBe(0);
    expect(usedFraction(20, 10)).toBe(1);
    expect(usedFraction(5, 10)).toBe(0.5);
  });
});

describe("plan approval gating", () => {
  const fixedNow = new Date("2026-12-06T00:00:00Z");
  const fresh = (scenario: "ready" | "short" | "stale") => {
    const port = createFixturePort(scenario, () => fixedNow);
    return port.getPlan("sample-plan-1").then((r) => { if (!r.ok) throw new Error("fixture plan"); return r.value; });
  };
  const allTicked: ApprovalDraft = { ticked: { cloud_native: true, cloud_ocr: true, local_only_items: true }, scope: null };

  it("needs one agreement per route, and says which", async () => {
    const detail = await fresh("ready");
    expect(requiredConsentKeys(detail.quote!)).toEqual(["cloud_native", "cloud_ocr", "local_only_items"]);
    const blockers = approvalBlockers(detail, { ...allTicked, ticked: { cloud_native: true, cloud_ocr: false, local_only_items: false } }, fixedNow);
    expect(blockers).toContainEqual({ kind: "consent_missing", route: "cloud_ocr" });
    expect(blockers).toContainEqual({ kind: "consent_missing", route: "local_only_items" });
    expect(blockers).not.toContainEqual({ kind: "consent_missing", route: "cloud_native" });
  });

  it("a tick on a route the quote left out asks for a new quote before approval is possible", async () => {
    const detail = await fresh("ready");
    const ticked = approvalBlockers(detail, allTicked, fixedNow);
    expect(ticked).toContainEqual({ kind: "requote_needed" });
  });

  it("after a new quote that counts the agreements, a whole plan inside the allowance can be approved as a whole", async () => {
    const port = createFixturePort("ready", () => fixedNow);
    const requoted = await port.requote("sample-plan-1", { textVersion: "t", cloud_native: true, cloud_ocr: true, local_only_items: true });
    if (!requoted.ok) throw new Error("requote");
    expect(approvalBlockers(requoted.value, allTicked, fixedNow)).toEqual([]);
    const built = buildApprovalRequest(requoted.value, allTicked, fixedNow, consentTextVersionFor("ko"));
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.approve).toEqual({ mode: "all" });
    expect(built.request.consents).toEqual({ textVersion: "connect-consent-v3.ko-1", cloud_native: true, cloud_ocr: true, local_only_items: true });
    expect(built.request.quoteDigest).toBe(requoted.value.quote!.digest);
    const approved = await port.approvePlan(built.request);
    expect(approved.ok && approved.value.plan.state).toBe("approved");
    // a second approval of the same plan with the now-used quote is not offered by the screen: the plan is no longer open
    if (approved.ok) expect(approvalBlockers(approved.value, allTicked, fixedNow)).toContainEqual({ kind: "plan_not_open", state: "approved" });
  });

  it("when the allowance is short the only approval offered is the covered part, and it is a separate choice", async () => {
    const port = createFixturePort("short", () => fixedNow);
    const requoted = await port.requote("sample-plan-1", { textVersion: "t", cloud_native: true, cloud_ocr: true, local_only_items: true });
    if (!requoted.ok) throw new Error("requote");
    const detail = requoted.value;
    expect(planFitsAsWhole(detail.quote!)).toBe(false);
    expect(approvalBlockers(detail, allTicked, fixedNow)).toEqual([{ kind: "choose_scope" }]);
    expect(approvalBlockers(detail, { ...allTicked, scope: "all" }, fixedNow)).toEqual([{ kind: "scope_not_allowed" }]);
    const built = buildApprovalRequest(detail, { ...allTicked, scope: "covered_now" }, fixedNow, "connect-consent-v3");
    expect(built.ok && built.request.approve).toEqual({ mode: "subset", itemIds: detail.quote!.fit.coveredNow.itemIds });
    // the server refuses a whole approval past the allowance too
    const forced = await port.approvePlan({ planId: "sample-plan-1", quoteDigest: detail.quote!.digest, approve: { mode: "all" }, consents: { textVersion: "t", cloud_native: true, cloud_ocr: true, local_only_items: true } });
    expect(forced).toEqual({ ok: false, code: "NEEDS_ALLOWANCE" });
    // the upgrade link on a short quote is one the quote module itself allows
    expect(UPGRADE_PATHS).toContain(detail.quote!.allowance.upgradeUrl);
  });

  it("an expired quote cannot be approved, by the screen or by the server", async () => {
    const detail = await fresh("stale");
    expect(approvalBlockers(detail, allTicked, fixedNow)).toContainEqual({ kind: "quote_expired" });
    const built = buildApprovalRequest(detail, allTicked, fixedNow, "connect-consent-v3");
    expect(built.ok).toBe(false);
    const port = createFixturePort("stale", () => fixedNow);
    const refused = await port.approvePlan({ planId: "sample-plan-1", quoteDigest: detail.quote!.digest, approve: { mode: "all" }, consents: { textVersion: "t", cloud_native: true, cloud_ocr: true, local_only_items: true } });
    expect(refused).toEqual({ ok: false, code: "QUOTE_STALE" });
  });

  it("nothing is ticked, selected or approved on the person's behalf", async () => {
    const detail = await fresh("ready");
    const blockers = approvalBlockers(detail, EMPTY_APPROVAL_DRAFT, fixedNow);
    expect(blockers.filter((b) => b.kind === "consent_missing")).toHaveLength(3);
    const built = buildApprovalRequest(detail, EMPTY_APPROVAL_DRAFT, fixedNow, "connect-consent-v3");
    expect(built.ok).toBe(false);
  });

  it("the server refuses a digest it did not issue and a plan whose agreements are missing", async () => {
    const port = createFixturePort("ready", () => fixedNow);
    const detail = await port.getPlan("sample-plan-1");
    if (!detail.ok) throw new Error("plan");
    const consents = { textVersion: "t", cloud_native: true, cloud_ocr: true, local_only_items: true };
    expect(await port.approvePlan({ planId: "sample-plan-1", quoteDigest: "sha256:" + "0".repeat(64), approve: { mode: "all" }, consents })).toEqual({ ok: false, code: "PROPOSAL_PREVIEW_CHANGED" });
    expect(await port.approvePlan({ planId: "sample-plan-1", quoteDigest: detail.value.quote!.digest, approve: { mode: "all" }, consents })).toEqual({ ok: false, code: "CONSENT_ROUTE_MISSING" });
    expect(await port.approvePlan({ planId: "nope", quoteDigest: "x", approve: { mode: "all" }, consents })).toEqual({ ok: false, code: "PLAN_NOT_FOUND" });
  });
});

describe("fixture port: the failure paths the screens must render", () => {
  it("scenario parsing: anything unknown is the ready scenario", () => {
    expect(parseFixtureScenario("short")).toBe("short");
    expect(parseFixtureScenario(["revoked"])).toBe("revoked");
    for (const value of [undefined, "", "SHORT", "__proto__", 1]) expect(parseFixtureScenario(value)).toBe("ready");
  });

  it("no computer, and a disconnected one that refuses every change", async () => {
    expect(await createFixturePort("none").thisComputers()).toEqual({ ok: true, value: [] });
    const revoked = createFixturePort("revoked");
    const list = await revoked.thisComputers();
    if (!list.ok) throw new Error("list");
    expect(computerStatus(list.value[0]!.grant, new Date())).toBe("disconnected");
    const values = { maxFiles: 1, maxTotalBytes: 1, maxCredits: 2, maxCreditsPerPlan: 1, validUntil: new Date(Date.now() + 1e9).toISOString() };
    expect(await revoked.updateEnvelope("sample-grant-1", values)).toEqual({ ok: false, code: "GRANT_REVOKED" });
    expect(await revoked.updateGrantSettings("sample-grant-1", { shareWithAgent: "names" })).toEqual({ ok: false, code: "GRANT_REVOKED" });
  });

  it("an envelope change is refused when it makes no sense, and applied (with a new revision) when it does", async () => {
    const port = createFixturePort("ready");
    const base = { maxFiles: 10, maxTotalBytes: 1e9, maxCredits: 50, maxCreditsPerPlan: 20, validUntil: new Date(Date.now() + 1e9).toISOString() };
    expect(await port.updateEnvelope("sample-grant-1", { ...base, maxCreditsPerPlan: 51 })).toEqual({ ok: false, code: "INPUT_INVALID" });
    expect(await port.updateEnvelope("other", base)).toEqual({ ok: false, code: "NOT_FOUND" });
    const changed = await port.updateEnvelope("sample-grant-1", base);
    expect(changed.ok && changed.value.grant.maxCredits).toBe(50);
    expect(changed.ok && changed.value.grant.authorizationRevision).toBeGreaterThan(1);
    expect(changed.ok && changed.value.grant.autoApprovePlans).toBe(false);
  });

  it("names come back only once the person lets the assistant see names", async () => {
    const port = createFixturePort("ready");
    const before = await port.getPlan("sample-plan-1");
    expect(before.ok && before.value.items.every((item) => item.displayName === null && /^file-[0-9]{3}\.[a-z0-9]{1,8}$/.test(item.quoteName))).toBe(true);
    await port.updateGrantSettings("sample-grant-1", { shareWithAgent: "names" });
    const after = await port.getPlan("sample-plan-1");
    expect(after.ok && after.value.items.some((item) => item.displayName !== null)).toBe(true);
  });

  it("disconnect ends the computer, and later changes are refused", async () => {
    const port = createFixturePort("ready");
    const done = await port.disconnect("sample-grant-1");
    expect(done.ok && done.value.grant.revokedAt).not.toBeNull();
    expect(await port.requote("sample-plan-1", null)).toEqual({ ok: false, code: "GRANT_REVOKED" });
  });

  it("device codes: a good one, a used one, an expired one and an unknown one each get their own answer", async () => {
    const port = createFixturePort("ready");
    const good = await port.lookupDevice(` ${FIXTURE_DEVICE_CODES.ok.toLowerCase()} `);
    expect(good.ok && good.value.deviceLabel).toBe("Desk Laptop");
    expect(await port.lookupDevice(FIXTURE_DEVICE_CODES.used)).toEqual({ ok: false, code: "DEVICE_CODE_USED" });
    expect(await port.lookupDevice(FIXTURE_DEVICE_CODES.expired)).toEqual({ ok: false, code: "DEVICE_CODE_EXPIRED" });
    expect(await port.lookupDevice("ZZZZ-ZZZZ")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await port.decideDevice(FIXTURE_DEVICE_CODES.ok, { decision: "deny" })).toEqual({ ok: false, code: "DEVICE_LOGIN_DENIED" });
    expect(await port.decideDevice("ZZZZ-ZZZZ", { decision: "deny" })).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("every error code a port can return has a customer sentence and a next step", async () => {
    for (const code of ["GRANT_REVOKED", "NOT_FOUND", "INPUT_INVALID", "PLAN_NOT_FOUND", "QUOTE_STALE", "PROPOSAL_PREVIEW_CHANGED", "CONSENT_ROUTE_MISSING", "NEEDS_ALLOWANCE", "DEVICE_CODE_USED", "DEVICE_CODE_EXPIRED", "DEVICE_LOGIN_DENIED"] as const) {
      expect(CONNECT_ERRORS[code].message.length).toBeGreaterThan(10);
      expect(CONNECT_ERRORS[code].next.length).toBeGreaterThan(10);
    }
  });
});
