import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  REMOTE_MCP_ALERT_RULES, REMOTE_MCP_AUDIT_OUTCOMES, REMOTE_MCP_DASHBOARD, REMOTE_MCP_LOG_EVENTS, REMOTE_MCP_SLO,
  evaluateRemoteMcpAlerts, outcomeCountsFromSummary, remoteMcpErrorBudget, type WindowCounts,
} from "./remote-mcp-observability";

const counts = (outcomes: WindowCounts["outcomes"], logEvents: WindowCounts["logEvents"] = {}): ((minutes: number) => WindowCounts) => () => ({ outcomes, logEvents });

const runbook = readFileSync(resolve(import.meta.dirname, "../../docs/runbooks/REMOTE_MCP_OPERATIONS.md"), "utf8");
const headings = [...runbook.matchAll(/^#{2,3} (.+)$/gm)].map((match) => match[1]!.trim().toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-"));

describe("the rules", () => {
  it("are unique, have a runbook anchor that exists in the runbook and read only outcomes and events the endpoint writes", () => {
    const ids = REMOTE_MCP_ALERT_RULES.map((rule) => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const rule of REMOTE_MCP_ALERT_RULES) {
      expect(rule.runbook).toMatch(/^docs\/runbooks\/REMOTE_MCP_OPERATIONS\.md#[a-z-]+$/);
      expect(headings).toContain(rule.runbook.split("#")[1]);
      expect(rule.windowMinutes).toBeGreaterThan(0);
      expect(rule.threshold).toBeGreaterThan(0);
      if (rule.kind === "ratio") for (const name of rule.numerator) expect(REMOTE_MCP_AUDIT_OUTCOMES).toContain(name);
      if (rule.kind === "outcome_count") for (const name of rule.outcomes) expect(REMOTE_MCP_AUDIT_OUTCOMES).toContain(name);
      if (rule.kind === "log_count") expect(REMOTE_MCP_LOG_EVENTS).toContain(rule.event);
    }
    expect(REMOTE_MCP_AUDIT_OUTCOMES).toHaveLength(14);
  });

  it("fire a store failure at once and stay quiet on a healthy window", () => {
    expect(evaluateRemoteMcpAlerts(counts({ ok: 500, tool_error: 20 }))).toEqual([]);
    const firing = evaluateRemoteMcpAlerts(counts({ ok: 10 }, { remote_mcp_limiter_degraded: 1, remote_mcp_audit_store_failed: 5 }));
    expect(firing.map((entry) => entry.id).sort()).toEqual(["audit_store_failed", "limiter_degraded"]);
    expect(firing.every((entry) => entry.severity === "page")).toBe(true);
  });

  it("fire the server-error ratio only past the call floor, so three failures of four calls are not an incident", () => {
    expect(evaluateRemoteMcpAlerts(counts({ ok: 1, upstream_error: 3 })).map((entry) => entry.id)).not.toContain("server_error_ratio");
    const calls = REMOTE_MCP_SLO.minCallsForRatio;
    const firing = evaluateRemoteMcpAlerts(counts({ ok: calls, upstream_error: calls }));
    expect(firing.find((entry) => entry.id === "server_error_ratio")).toMatchObject({ observed: 0.5, threshold: 0.05, severity: "page" });
    expect(evaluateRemoteMcpAlerts(counts({ ok: 1000, upstream_error: 10 })).map((entry) => entry.id)).not.toContain("server_error_ratio");
  });

  it("fire the count rules at their thresholds and not below", () => {
    expect(evaluateRemoteMcpAlerts(counts({ not_configured: 1 })).map((entry) => entry.id)).toContain("not_configured");
    expect(evaluateRemoteMcpAlerts(counts({ rate_limited: 99 })).map((entry) => entry.id)).not.toContain("rate_limited_spike");
    expect(evaluateRemoteMcpAlerts(counts({ rate_limited: 100 })).map((entry) => entry.id)).toContain("rate_limited_spike");
    expect(evaluateRemoteMcpAlerts(counts({ unauthenticated: 150, token_invalid: 100, token_expired: 50 })).map((entry) => entry.id)).toContain("auth_failure_spike");
    expect(evaluateRemoteMcpAlerts(counts({ origin_refused: 50 })).map((entry) => entry.id)).toContain("origin_refused_spike");
  });

  it("ask the caller for each rule's own window", () => {
    const asked: number[] = [];
    evaluateRemoteMcpAlerts((minutes) => { asked.push(minutes); return { outcomes: {}, logEvents: {} }; });
    expect(asked).toHaveLength(REMOTE_MCP_ALERT_RULES.length);
    expect(new Set(asked)).toEqual(new Set(REMOTE_MCP_ALERT_RULES.map((rule) => rule.windowMinutes)));
  });
});

describe("the audit window semantics", () => {
  it("is documented where the rules are, and every audit rule's window is a whole number of five-minute buckets", () => {
    for (const rule of REMOTE_MCP_ALERT_RULES) if (rule.kind !== "log_count") expect(rule.windowMinutes % 5).toBe(0);
    expect(readFileSync(resolve(import.meta.dirname, "remote-mcp-observability.ts"), "utf8")).toContain("a count never exceeds its window");
  });
});

describe("the error budget", () => {
  it("is arithmetic over the objective, never a measurement of an empty window", () => {
    expect(remoteMcpErrorBudget(10_000, 20)).toEqual({ calls: 10_000, failures: 20, allowedFailures: 50, remainingFailures: 30, failureRatio: 0.002, burn: 0.4 });
    expect(remoteMcpErrorBudget(10_000, 80)).toMatchObject({ remainingFailures: -30, burn: 1.6 });
    expect(remoteMcpErrorBudget(0, 0)).toMatchObject({ failureRatio: null, burn: null });
    expect(remoteMcpErrorBudget(100, 1).burn).toBe(Number.POSITIVE_INFINITY);
    expect(remoteMcpErrorBudget(100, 0).burn).toBeNull();
  });

  it("refuses an impossible input", () => {
    expect(() => remoteMcpErrorBudget(10, 11)).toThrow("REMOTE_MCP_BUDGET_INPUT_INVALID");
    expect(() => remoteMcpErrorBudget(-1, 0)).toThrow(RangeError);
    expect(() => remoteMcpErrorBudget(1.5, 0)).toThrow(RangeError);
    expect(() => remoteMcpErrorBudget(10, 1, 1)).toThrow(RangeError);
    expect(() => remoteMcpErrorBudget(10, 1, 0)).toThrow(RangeError);
  });
});

describe("outcomeCountsFromSummary", () => {
  it("sums calls per outcome over tools, reads bigint strings and drops what is not in the closed set", () => {
    expect(outcomeCountsFromSummary([
      { outcome: "ok", tool: "get_world", calls: 3 }, { outcome: "ok", tool: "fetch", calls: "4" }, { outcome: "rate_limited", tool: "", calls: 2 },
      { outcome: "made_up", tool: "x", calls: 9 }, { outcome: "ok", tool: "x", calls: -1 }, { outcome: "ok", tool: "x", calls: "1e3" }, { outcome: "__proto__", calls: 1 }, null,
    ] as unknown[])).toEqual({ ok: 7, rate_limited: 2 });
    expect(outcomeCountsFromSummary(null)).toEqual({});
    expect(outcomeCountsFromSummary("x")).toEqual({});
  });
});

describe("the dashboard", () => {
  it("has uniquely named panels, each with a source and a query", () => {
    const ids = REMOTE_MCP_DASHBOARD.panels.map((panel) => panel.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const panel of REMOTE_MCP_DASHBOARD.panels) {
      expect(["audit", "log"]).toContain(panel.source);
      expect(panel.query.length).toBeGreaterThan(10);
    }
    expect(Object.isFrozen(REMOTE_MCP_DASHBOARD)).toBe(true);
  });
});
