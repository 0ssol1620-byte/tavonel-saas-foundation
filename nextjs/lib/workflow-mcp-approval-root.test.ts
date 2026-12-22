import { describe, expect, it } from "vitest";
import { createApprovalService, ROOT_GRANT_TTL_OPTIONS_SECONDS } from "./workflow-mcp-approval";
import type { ApprovalSession } from "./workflow-mcp-approval";
import { createMemoryAuditSink, type AuditSink } from "./workflow-mcp-audit";
import { createMemoryRateLimiter } from "./workflow-mcp-ratelimit";
import { openRootGrant } from "./workflow-mcp-root-grant";
import { KEY, OTHER_USER, USER, WORKSPACE_EPOCH, WS, makeEpochSource } from "./workflow-mcp-testkit";
import { everySource } from "./workflow-mcp-durable-testkit";

/*
  W35-55: the trusted screen's "allow an agent to look at my sources" step (ApprovalService.grantRoot). It makes a sealed handle and an
  audit row; it stores nothing else (no ledger, no tombstone), so these tests need no database.
*/

const session = (over: Partial<ApprovalSession> = {}): ApprovalSession => ({ userId: USER, workspaceKey: WS, role: "owner", authorizationRevision: 7, accessSource: "paid", ...over });

function make(env: Record<string, string | undefined>, over: { audit?: AuditSink | null; epochs?: ReturnType<typeof makeEpochSource> } = {}) {
  let clock = Date.parse("2026-12-01T00:00:00.000Z");
  const epochs = over.epochs ?? makeEpochSource({ [WS]: WORKSPACE_EPOCH });
  const audit = createMemoryAuditSink();
  const sink = over.audit === undefined ? audit : over.audit;
  const service = createApprovalService({
    key: KEY, now: () => clock, ledger: {} as never, tombstones: {} as never, audit: sink, limiter: createMemoryRateLimiter(() => clock), sources: everySource, env, policyEpoch: epochs.reader,
  });
  return { service, audit, epochs, advance: (ms: number) => { clock += ms; }, now: () => clock };
}
const ON = { TAVONEL_WORKFLOW_MCP_COHORT: WS, TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED: "true" };
const csrfOf = async (m: ReturnType<typeof make>, who = session()) => {
  const s = await m.service.session(who);
  if (!s.ok) throw new Error(s.code);
  return s.csrf;
};

describe("grantRoot", () => {
  it("makes a handle for this person, workspace and epoch, records it before returning it, and says when it ends", async () => {
    const m = make(ON);
    const out = await m.service.grantRoot(session(), { kind: "library", ttlSeconds: 3600, csrf: await csrfOf(m) });
    if (!out.ok) throw new Error(out.code);
    expect(out).toMatchObject({ kind: "library", policyEpoch: WORKSPACE_EPOCH, expiresAt: new Date(m.now() + 3600_000).toISOString() });
    expect(out.rootGrantId).toMatch(/^wfrg_/);
    expect(await openRootGrant({ grantId: out.rootGrantId, key: KEY, now: m.now(), workspaceKey: WS, userId: USER, policyEpoch: m.epochs.reader })).toMatchObject({ ok: true });
    const events = m.audit.rows.filter((r) => r.event === "source_root_granted");
    expect(events.map((r) => r.phase ?? "outcome")).toEqual(["attempt", "outcome"]);
    expect(JSON.stringify(m.audit.rows)).not.toContain(out.rootGrantId);
  });

  it("does not exist while the sources flag is off", async () => {
    for (const env of [{ TAVONEL_WORKFLOW_MCP_COHORT: WS }, { ...ON, TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED: "1" }, { ...ON, TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED: "TRUE" }]) {
      const m = make(env);
      expect(await m.service.grantRoot(session(), { kind: "library", ttlSeconds: 3600, csrf: await csrfOf(m) })).toMatchObject({ ok: false, status: 404 });
      expect(m.audit.rows.filter((r) => r.event === "source_root_granted")).toHaveLength(0);
    }
  });

  it("needs the session's CSRF token (another person's, a plan's and an empty one are refused) and writes nothing when refused", async () => {
    const m = make(ON);
    const other = await csrfOf(m, session({ userId: OTHER_USER }));
    for (const csrf of [other, "", "wfcsrf_x", 7, null]) {
      expect(await m.service.grantRoot(session(), { kind: "library", ttlSeconds: 3600, csrf }), String(csrf)).toMatchObject({ ok: false, status: 403, code: "CSRF_INVALID" });
    }
    expect(m.audit.rows.filter((r) => r.event === "source_root_granted")).toHaveLength(0);
  });

  it("takes only the offered kinds and lifetimes: no path, no other kind, no free-form seconds", async () => {
    const m = make(ON);
    const csrf = await csrfOf(m);
    expect([...ROOT_GRANT_TTL_OPTIONS_SECONDS]).toEqual([900, 3600, 14400]);
    for (const kind of ["connector", "folder", "/home/x", "", 7, null, undefined]) {
      expect(await m.service.grantRoot(session(), { kind, ttlSeconds: 3600, csrf }), String(kind)).toMatchObject({ ok: false, status: 400, code: "ROOT_KIND_INVALID" });
    }
    for (const ttlSeconds of [0, 60, 7200, 86400, -1, "3600", null, Infinity, NaN]) {
      expect(await m.service.grantRoot(session(), { kind: "library", ttlSeconds, csrf }), String(ttlSeconds)).toMatchObject({ ok: false, status: 400, code: "ROOT_TTL_INVALID" });
    }
    for (const ttl of ROOT_GRANT_TTL_OPTIONS_SECONDS) expect(await m.service.grantRoot(session(), { kind: "library", ttlSeconds: ttl, csrf })).toMatchObject({ ok: true });
  });

  it("is for an owner or admin on a paid plan in the cohort, like every other approval", async () => {
    const m = make(ON);
    const csrf = await csrfOf(m);
    expect(await m.service.grantRoot(session({ role: "member" }), { kind: "library", ttlSeconds: 900, csrf })).toMatchObject({ ok: false, status: 403 });
    expect(await m.service.grantRoot(session({ accessSource: "trial" }), { kind: "library", ttlSeconds: 900, csrf })).toMatchObject({ ok: false, status: 402 });
    expect(await m.service.grantRoot(session({ workspaceKey: "pilot-other" }), { kind: "library", ttlSeconds: 900, csrf })).toMatchObject({ ok: false, status: 404 });
    expect(await m.service.grantRoot(session({ role: "admin" }), { kind: "library", ttlSeconds: 900, csrf })).toMatchObject({ ok: true });
  });

  it("gives nothing when the workspace's epoch cannot be read, and nothing when the audit cannot record", async () => {
    const down = make(ON);
    const csrf = await csrfOf(down);
    down.epochs.state.down = true;
    expect(await down.service.grantRoot(session(), { kind: "library", ttlSeconds: 900, csrf })).toMatchObject({ ok: false, status: 503, code: "AUTHORITY_UNAVAILABLE" });

    const noAudit = make(ON, { audit: null });
    expect(await noAudit.service.grantRoot(session(), { kind: "library", ttlSeconds: 900, csrf: await csrfOf(noAudit) })).toMatchObject({ ok: false, status: 503, code: "WORKFLOW_AUDIT_UNAVAILABLE" });

    const broken = make(ON, { audit: { async record() { throw new Error("sink down"); } } });
    expect(await broken.service.grantRoot(session(), { kind: "library", ttlSeconds: 900, csrf: await csrfOf(broken) })).toMatchObject({ ok: false, status: 503, code: "WORKFLOW_AUDIT_UNAVAILABLE" });
  });

  it("a grant dies with the next change of the workspace's policy epoch and with its own lifetime", async () => {
    const m = make(ON);
    const out = await m.service.grantRoot(session(), { kind: "library", ttlSeconds: 900, csrf: await csrfOf(m) });
    if (!out.ok) throw new Error(out.code);
    const use = (at = m.now()) => openRootGrant({ grantId: out.rootGrantId, key: KEY, now: at, workspaceKey: WS, userId: USER, policyEpoch: m.epochs.reader });
    expect(await use()).toMatchObject({ ok: true });
    expect(await use(m.now() + 900_000)).toEqual({ ok: false, code: "ROOT_GRANT_INVALID" });
    m.epochs.state.values[WS] = WORKSPACE_EPOCH + 1;
    expect(await use()).toEqual({ ok: false, code: "POLICY_EPOCH_CHANGED" });
  });
});
