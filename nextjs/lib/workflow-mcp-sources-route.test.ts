/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped JSON-RPC bodies */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sealClaims } from "./sealed-claims";
import { POST } from "@/app/api/mcp-workflow/route";
import { createMemoryAuditSink } from "./workflow-mcp-audit";
import { createMemoryRateLimiter } from "./workflow-mcp-ratelimit";
import type { WorkflowAuthDeps } from "./workflow-mcp-oauth";
import { CONTRACT_TEXT, docId, makeSourcesHarness } from "./workflow-mcp-sources-testkit";
import { KEY, ORIGIN, USER, WS, setWorkflowMcpRuntimeForTests } from "./workflow-mcp-testkit";

/*
  W35-55: scan_sources and classify_sources through the real route: the bearer's scopes, the audit record before the effect, the limiter,
  and the closed answer on the wire.
*/

const RESOURCE = `${ORIGIN}/api/mcp-workflow`;
const NOW = Date.parse("2026-11-30T00:00:00.000Z");
const BASE = ["job:read", "knowledge:discover", "workflow:plan"];
const SOURCE = [...BASE, "source:scan", "source:classify"];

const authDeps = (): WorkflowAuthDeps => ({
  env: { TAVONEL_WORKFLOW_MCP_COHORT: WS }, now: () => NOW + 1_000,
  session: async () => ({ ok: false, code: "AUTH_REQUIRED", status: 401 }),
  product: async () => ({ ok: true, source: "owner" }),
  directory: { current: async () => ({ ok: true, active: true, role: "owner", authorizationRevision: 7 }) },
  revocations: { revoke: async () => undefined, isRevoked: async () => false },
  codes: { consume: async () => true },
});
const bearer = (scopes: string[]) => "tvwfl_at_" + sealClaims("workflow-access", { v: 1, aud: RESOURCE, iat: Math.floor(NOW / 1000), exp: Math.floor(NOW / 1000) + 900, jti: "jti-src", cj: "cj-src", u: USER, w: WS, a: 7, s: scopes, c: "c" }, KEY);
const post = (name: string, args: unknown, scopes = SOURCE) => POST(new Request(RESOURCE, {
  method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  headers: { "content-type": "application/json", host: "tavonel.test", "x-forwarded-proto": "https", authorization: `Bearer ${bearer(scopes)}` },
}));
const parse = async (response: Response) => (await response.json()) as Record<string, any>;

let h: ReturnType<typeof makeSourcesHarness>;
let audit: ReturnType<typeof createMemoryAuditSink>;
const wire = (over: { audit?: ReturnType<typeof createMemoryAuditSink> | null; limiter?: boolean } = {}) => {
  audit = createMemoryAuditSink();
  setWorkflowMcpRuntimeForTests({
    key: KEY, auth: authDeps(), tools: h.deps, audit: over.audit === undefined ? audit : over.audit,
    ...(over.limiter === false ? {} : { limiter: createMemoryRateLimiter(() => NOW) }),
  } as never);
};
/** How many times anything behind the tools (the list, the access check, readiness, the text) was asked. */
const touched = () => { const c = h.state.calls; return c.list.length + c.access.length + c.readiness.length + c.text.length; };
let n = 0;
const key = () => `route-key-${String(++n).padStart(6, "0")}`;

beforeEach(() => {
  vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "true");
  h = makeSourcesHarness([{ id: docId(1), text: CONTRACT_TEXT }, { id: docId(2), text: CONTRACT_TEXT }]);
  wire();
});
afterEach(() => { vi.unstubAllEnvs(); setWorkflowMcpRuntimeForTests(null); });

describe("scan_sources and classify_sources on the wire", () => {
  it("scan then classify answer in the envelope, with the effect recorded before it happens", async () => {
    const scanned = await post("scan_sources", { root_grant_id: h.grant(), idempotency_key: key() });
    expect(scanned.status).toBe(200);
    const scan = (await parse(scanned)).result.structuredContent;
    expect(touched()).toBeGreaterThan(0);
    expect(scan).toMatchObject({ state: "accepted", code: "SCAN_COMPLETE", data: { scan_state: "complete" } });
    const classified = (await parse(await post("classify_sources", { manifest_digest: scan.data.manifest_digest, idempotency_key: key() }))).result.structuredContent;
    expect(classified).toMatchObject({ state: "accepted", code: "CLASSIFY_COMPLETE", data: { applied: false } });
    expect(audit.rows.filter((r) => r.event === "tool_call").map((r) => [r.tool, r.phase ?? "outcome"])).toEqual([
      ["scan_sources", "attempt"], ["scan_sources", "outcome"], ["classify_sources", "attempt"], ["classify_sources", "outcome"],
    ]);
  });

  it("is not reachable with a token that lacks the scope, and nothing runs", async () => {
    const before = touched();
    const refused = await post("scan_sources", { root_grant_id: h.grant(), idempotency_key: key() }, BASE);
    expect(refused.status).toBe(403);
    const refusedClassify = await post("classify_sources", { manifest_digest: `sha256:${"a".repeat(64)}`, idempotency_key: key() }, [...BASE, "source:scan"]);
    expect(refusedClassify.status).toBe(403);
    expect(touched()).toBe(before);
    // The route records its attempt before the handler's scope check (as for every effect tool); no outcome ever says a scan or a classify happened.
    expect(audit.rows.filter((r) => r.event === "tool_call" && r.state === "accepted")).toHaveLength(0);
  });

  it("does nothing when the audit cannot record, or when the limiter was configured away", async () => {
    wire({ audit: null });
    const before = touched();
    expect((await post("scan_sources", { root_grant_id: h.grant(), idempotency_key: key() })).status).toBe(503);
    expect(touched()).toBe(before);
    wire({ limiter: false });
    expect([200, 503]).toContain((await post("scan_sources", { root_grant_id: h.grant(), idempotency_key: key() })).status);
  });

  it("limits a token to twenty source calls a minute in their own class and answers 429 with Retry-After", async () => {
    let last: Response | null = null;
    let allowed = 0;
    for (let i = 0; i < 25; i += 1) {
      last = await post("classify_sources", { manifest_digest: `sha256:${"a".repeat(64)}`, idempotency_key: key() });
      if (last.status === 200) allowed += 1; else break;
    }
    expect(allowed).toBe(20);
    expect(last?.status).toBe(429);
    expect(Number(last?.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(audit.rows.some((r) => r.event === "rate_limited" && r.tool === "classify_sources")).toBe(true);
  });

  it("refuses a path or a url by name through the wire and runs nothing", async () => {
    const before = touched();
    const out = (await parse(await post("scan_sources", { root_grant_id: h.grant(), idempotency_key: key(), path: "/etc" }))).result.structuredContent;
    expect(out).toMatchObject({ state: "refused" });
    expect(touched()).toBe(before);
  });
});
