import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({ done: [] as Array<() => void>, outside: false }));
vi.mock("next/server", () => ({
  after: (task: () => void) => {
    if (hoisted.outside) throw new Error("outside a request scope");
    hoisted.done.push(task);
  },
}));

import { REMOTE_MCP_WATCHDOG_MS, watchRemoteMcpCall } from "./remote-mcp-call-watchdog";
import { checkAuthenticatedLimit } from "./remote-mcp-limits";

describe("the /api/mcp timeout watchdog", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const lines = () => error.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
  beforeEach(() => { vi.useFakeTimers(); error.mockClear(); hoisted.done = []; hoisted.outside = false; });
  afterEach(() => { vi.useRealTimers(); });

  it("names the tool and the time spent of a call that is still running, and nothing else", () => {
    watchRemoteMcpCall("ask_world");
    vi.advanceTimersByTime(REMOTE_MCP_WATCHDOG_MS - 1);
    expect(lines()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(lines()).toEqual([{ event: "remote_mcp_call_near_timeout", tool: "ask_world", elapsedMs: expect.any(Number), limitMs: 60_000 }]);
    expect(REMOTE_MCP_WATCHDOG_MS).toBeLessThan(60_000);
  });

  it("says nothing about a call that finished", () => {
    watchRemoteMcpCall("search_world");
    for (const task of hoisted.done) task();
    vi.advanceTimersByTime(60_000);
    expect(lines()).toEqual([]);
  });

  it("writes no client-chosen text and arms nothing outside a request", () => {
    watchRemoteMcpCall("Bearer tvnl_live_secret");
    vi.advanceTimersByTime(REMOTE_MCP_WATCHDOG_MS);
    expect(lines()[0]!.tool).toBe("unknown");
    hoisted.outside = true;
    watchRemoteMcpCall("ask_world");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is armed by the limiter check every authenticated call passes, with the limits off", async () => {
    expect(await checkAuthenticatedLimit({ workspaceKey: "pilot-a", tool: "download_package" }, {})).toEqual({ allowed: true });
    vi.advanceTimersByTime(REMOTE_MCP_WATCHDOG_MS);
    expect(lines().map((line) => line.tool)).toEqual(["download_package"]);
  });
});
